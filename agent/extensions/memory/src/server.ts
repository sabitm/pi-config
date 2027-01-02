// A managed llama-server child process. The server holds the model in a lean native process with
// flat memory use, which the in-process bindings did not achieve. The extension downloads the
// binary and the model on first use, spawns the server on a free localhost port, and stops it on
// shutdown. To the rest of the extension it is an ordinary Embedder served over HTTP.
import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { HttpEmbedder, maxInputCharsForModel, poolingForModel, type Embedder, type LlamaEmbedConfig } from "./embed.ts";

const execFileAsync = promisify(execFile);

// The pinned llama.cpp release for the managed binary. Prebuilt CPU builds only.
const releaseTag = "b13056";
const releaseBase = `https://github.com/ggml-org/llama.cpp/releases/download/${releaseTag}`;

export interface ServerAsset {
	archive: string;
	binaryName: string;
}

// Null when llama.cpp publishes no prebuilt CPU binary for the platform. The caller then reports
// the MEMORY_LLAMA_SERVER_PATH override instead of failing with a download error.
export function serverAsset(platform: string, arch: string): ServerAsset | null {
	const binaryName = platform === "win32" ? "llama-server.exe" : "llama-server";
	const names: Record<string, string> = {
		"linux/x64": `llama-${releaseTag}-bin-ubuntu-x64.tar.gz`,
		"linux/arm64": `llama-${releaseTag}-bin-ubuntu-arm64.tar.gz`,
		"darwin/arm64": `llama-${releaseTag}-bin-macos-arm64.tar.gz`,
		"darwin/x64": `llama-${releaseTag}-bin-macos-x64.tar.gz`,
		"win32/x64": `llama-${releaseTag}-bin-win-cpu-x64.zip`,
	};
	const archive = names[`${platform}/${arch}`];
	return archive ? { archive, binaryName } : null;
}

// The cache path of a model specification inside the models directory. A plain path keeps its own
// location and never reaches this function.
export function modelCachePath(modelsDir: string, spec: string): string {
	if (spec.startsWith("hf:")) return join(modelsDir, basename(spec));
	return join(modelsDir, basename(new URL(spec).pathname));
}

export function modelDownloadUrl(spec: string): string {
	if (spec.startsWith("hf:")) {
		const parts = spec.slice(3).split("/");
		const file = parts.pop()!;
		return `https://huggingface.co/${parts.join("/")}/resolve/main/${file}`;
	}
	return spec;
}

export interface SpawnedChild {
	pid?: number;
	kill(signal?: string): boolean;
	once(event: "exit", listener: (code: number | null) => void): unknown;
}

export interface ServerDeps {
	spawnFn: (command: string, args: string[]) => SpawnedChild;
	fetchFn: (url: string, init?: { method?: string }) => Promise<{ ok: boolean; status: number; body: unknown }>;
	downloadFn: (url: string, destination: string) => Promise<void>;
	extractFn: (archive: string, directory: string) => Promise<void>;
	freePortFn: () => Promise<number>;
	killPidFn: (pid: number) => void;
	platform: string;
	arch: string;
	sleepFn: (ms: number) => Promise<void>;
}

const defaultDeps: ServerDeps = {
	spawnFn: (command, args) => {
		const child: ChildProcess = spawn(command, args, { stdio: "ignore" });
		return {
			pid: child.pid,
			kill: (signal?: string) => child.kill(signal as NodeJS.Signals | undefined),
			once: (event: "exit", listener: (code: number | null) => void) => child.once(event, listener),
		};
	},
	fetchFn: (url, init) => fetch(url, init) as ReturnType<ServerDeps["fetchFn"]>,
	downloadFn: async (url, destination) => {
		const response = await fetch(url);
		if (!response.ok || !response.body) throw new Error(`Download of ${url} failed with status ${response.status}.`);
		const partial = `${destination}.part`;
		await pipeline(Readable.fromWeb(response.body as never), createWriteStream(partial));
		await rename(partial, destination);
	},
	extractFn: async (archive, directory) => {
		await mkdir(directory, { recursive: true });
		// --no-same-owner: without it, tar exits nonzero in restricted environments when it cannot
		// restore the archive ownership, even though the files extracted.
		await execFileAsync("tar", ["--no-same-owner", "-xf", archive, "-C", directory]);
	},
	freePortFn: () =>
		new Promise((resolve, reject) => {
			const server = createServer();
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				const port = typeof address === "object" && address ? address.port : 0;
				server.close(() => resolve(port));
			});
		}),
	killPidFn: (pid) => process.kill(pid, "SIGTERM"),
	platform: process.platform,
	arch: process.arch,
	sleepFn: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface ServerDirs {
	binDir: string;
	modelsDir: string;
	stateFile: string;
}

export class ManagedServerEmbedder implements Embedder {
	readonly name: string;
	private readonly config: LlamaEmbedConfig;
	private readonly prefixes: { queryPrefix: string; passagePrefix: string };
	private readonly dirs: ServerDirs;
	private readonly env: Record<string, string | undefined>;
	private readonly deps: ServerDeps;
	private child: SpawnedChild | null = null;
	private http: HttpEmbedder | null = null;
	private starting: Promise<void> | null = null;
	private exitHookRegistered = false;

	constructor(
		config: LlamaEmbedConfig,
		prefixes: { queryPrefix: string; passagePrefix: string },
		dirs: ServerDirs,
		env: Record<string, string | undefined> = process.env,
		deps: Partial<ServerDeps> = {},
	) {
		this.config = config;
		this.prefixes = prefixes;
		this.dirs = dirs;
		this.env = env;
		this.deps = { ...defaultDeps, ...deps };
		this.name = `llama-server:${basename(config.model)}`;
	}

	// The configured truncation when set, otherwise the dimension the server reports after the
	// first embedding response.
	get dimensions(): number | undefined {
		return this.http?.dimensions ?? this.config.dimensions;
	}

	private async ensureBinary(): Promise<string> {
		const override = this.env.MEMORY_LLAMA_SERVER_PATH?.trim();
		if (override) return override;
		const asset = serverAsset(this.deps.platform, this.deps.arch);
		if (!asset) {
			throw new Error(
				`llama.cpp publishes no prebuilt binary for ${this.deps.platform}/${this.deps.arch}. Set MEMORY_LLAMA_SERVER_PATH to a llama-server binary.`,
			);
		}
		const found = await this.findBinary(this.dirs.binDir, asset.binaryName);
		if (found) return found;
		await mkdir(this.dirs.binDir, { recursive: true });
		const archivePath = join(this.dirs.binDir, asset.archive);
		if (!existsSync(archivePath)) await this.deps.downloadFn(`${releaseBase}/${asset.archive}`, archivePath);
		await this.deps.extractFn(archivePath, this.dirs.binDir);
		const extracted = await this.findBinary(this.dirs.binDir, asset.binaryName);
		if (!extracted) throw new Error(`The llama.cpp archive ${asset.archive} did not contain ${asset.binaryName}.`);
		return extracted;
	}

	private async findBinary(dir: string, binaryName: string): Promise<string | null> {
		if (existsSync(join(dir, binaryName))) return join(dir, binaryName);
		let entries: string[] = [];
		try {
			entries = await readdir(dir);
		} catch {
			return null;
		}
		for (const entry of entries) {
			const candidate = join(dir, entry, binaryName);
			if (existsSync(candidate)) return candidate;
		}
		return null;
	}

	private async ensureModel(): Promise<string> {
		const spec = this.config.model;
		if (!spec.startsWith("hf:") && !spec.startsWith("https:")) return spec;
		const cached = modelCachePath(this.dirs.modelsDir, spec);
		if (existsSync(cached)) return cached;
		await mkdir(this.dirs.modelsDir, { recursive: true });
		await this.deps.downloadFn(modelDownloadUrl(spec), cached);
		return cached;
	}

	// A server recorded by an earlier process of this extension is stopped before a new one starts.
	// The state file lives in the extension's own runtime directory, so the pid is one it recorded.
	private async reapStaleServer(): Promise<void> {
		try {
			const state = JSON.parse(await readFile(this.dirs.stateFile, "utf8")) as { pid?: number };
			if (typeof state.pid === "number" && state.pid !== this.child?.pid) {
				try {
					this.deps.killPidFn(state.pid);
				} catch {
					// The recorded process is already gone.
				}
			}
		} catch {
			// No state file, or it is unreadable. Nothing to reap.
		}
		await rm(this.dirs.stateFile, { force: true });
	}

	private async start(): Promise<void> {
		if (this.http) return;
		if (this.starting) return this.starting;
		this.starting = (async () => {
			await this.reapStaleServer();
			const [binary, modelPath] = await Promise.all([this.ensureBinary(), this.ensureModel()]);
			const port = await this.deps.freePortFn();
			// The batch sizes match the context size because EmbeddingGemma is non-causal: llama.cpp
			// needs the whole sequence in one micro-batch, or long inputs return garbage vectors.
			// BERT-family models clamp the context to their 512-token limit on their own.
			const pooling = poolingForModel(this.config.model);
			const args = [
				"-m", modelPath,
				"--embeddings",
				"--host", "127.0.0.1",
				"--port", String(port),
				"-c", "2048",
				"-b", "2048",
				"-ub", "2048",
				...(pooling ? ["--pooling", pooling] : []),
				...(this.config.threads ? ["-t", String(this.config.threads)] : []),
			];
			const child = this.deps.spawnFn(binary, args);
			this.child = child;
			child.once("exit", () => {
				if (this.child === child) {
					this.child = null;
					this.http = null;
				}
			});
			await mkdir(dirname(this.dirs.stateFile), { recursive: true });
			await writeFile(this.dirs.stateFile, JSON.stringify({ pid: child.pid, port, model: modelPath }));
			const deadline = Date.now() + 60_000;
			for (;;) {
				try {
					const health = await this.deps.fetchFn(`http://127.0.0.1:${port}/health`);
					if (health.ok) break;
				} catch {
					// The server is not up yet.
				}
				if (this.child !== child) throw new Error("The managed llama-server exited during startup.");
				if (Date.now() > deadline) throw new Error("The managed llama-server did not become ready within 60 seconds.");
				await this.deps.sleepFn(200);
			}
			this.http = new HttpEmbedder({
				url: `http://127.0.0.1:${port}/v1`,
				model: basename(modelPath),
				dimensions: this.config.dimensions,
				queryPrefix: this.prefixes.queryPrefix,
				passagePrefix: this.prefixes.passagePrefix,
				maxInputChars: maxInputCharsForModel(this.config.model),
			});
			if (!this.exitHookRegistered) {
				this.exitHookRegistered = true;
				process.once("exit", () => this.child?.kill("SIGTERM"));
			}
		})();
		try {
			await this.starting;
		} finally {
			this.starting = null;
		}
	}

	async embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]> {
		if (texts.length === 0) return [];
		await this.start();
		try {
			return await this.http!.embed(texts, kind);
		} catch (error) {
			// One respawn covers a server that died between calls. A second failure is reported.
			if (this.http) throw error;
			await this.start();
			return await this.http!.embed(texts, kind);
		}
	}

	async stop(): Promise<void> {
		this.child?.kill("SIGTERM");
		this.child = null;
		this.http = null;
		await rm(this.dirs.stateFile, { force: true });
	}
}
