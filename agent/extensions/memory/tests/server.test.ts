import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { localPrefixes } from "../src/embed.ts";
import { ManagedServerEmbedder, modelCachePath, modelDownloadUrl, serverAsset, type SpawnedChild } from "../src/server.ts";
import { expect } from "./expect.ts";

interface FakeChild extends SpawnedChild {
	killedWith: string[];
	fireExit: () => void;
}

function fakeChild(pid: number): FakeChild {
	let exitListener: ((code: number | null) => void) | null = null;
	const child: FakeChild = {
		pid,
		killedWith: [],
		kill(signal?: string) {
			child.killedWith.push(signal ?? "");
			return true;
		},
		once(_event: "exit", listener: (code: number | null) => void) {
			exitListener = listener;
			return child;
		},
		fireExit() {
			exitListener?.(1);
		},
	};
	return child;
}

// A stand-in llama-server: health plus an embeddings endpoint that echoes a fixed vector and
// records the request bodies, so prefix handling is visible.
function startEndpoint(): Promise<{ server: Server; port: number; bodies: string[] }> {
	const bodies: string[] = [];
	const server = createServer((request, response) => {
		if (request.url === "/health") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ status: "ok" }));
			return;
		}
		if (request.url === "/v1/embeddings") {
			let body = "";
			request.on("data", (chunk) => (body += chunk));
			request.on("end", () => {
				bodies.push(body);
				const parsed = JSON.parse(body) as { input: string[] };
				response.writeHead(200, { "content-type": "application/json" });
				response.end(
					JSON.stringify({ data: parsed.input.map((_, index) => ({ index, embedding: [3, 4] })) }),
				);
			});
			return;
		}
		response.writeHead(404);
		response.end();
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			resolve({ server, port: typeof address === "object" && address ? address.port : 0, bodies });
		});
	});
}

interface Harness {
	embedder: ManagedServerEmbedder;
	children: FakeChild[];
	spawnArgs: string[][];
	killedPids: number[];
	bodies: string[];
	stateFile: string;
	cleanup: () => Promise<void>;
}

async function makeHarness(modelName = "model.gguf"): Promise<Harness> {
	const root = mkdtempSync(join(tmpdir(), "memory-server-"));
	const binDir = join(root, "bin");
	const modelsDir = join(root, "models");
	const stateFile = join(root, "llama-server.json");
	const endpoint = await startEndpoint();
	writeFileSync(join(root, modelName), "fake");
	const children: FakeChild[] = [];
	const spawnArgs: string[][] = [];
	const killedPids: number[] = [];
	let nextPid = 4200;
	const embedder = new ManagedServerEmbedder(
		{ model: join(root, modelName) },
		localPrefixes("embeddinggemma", {}),
		{ binDir, modelsDir, stateFile },
		{ MEMORY_LLAMA_SERVER_PATH: "/fake/llama-server" },
		{
			spawnFn: (_command, args) => {
				spawnArgs.push(args);
				const child = fakeChild(nextPid++);
				children.push(child);
				return child;
			},
			freePortFn: async () => endpoint.port,
			killPidFn: (pid) => killedPids.push(pid),
			sleepFn: async () => {},
		},
	);
	return {
		embedder,
		children,
		spawnArgs,
		killedPids,
		bodies: endpoint.bodies,
		stateFile,
		cleanup: async () => {
			endpoint.server.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

describe("server provisioning helpers", () => {
	test("asset names per platform, and null where no prebuilt exists", () => {
		expect(serverAsset("linux", "x64")!.archive).toBe("llama-b13056-bin-ubuntu-x64.tar.gz");
		expect(serverAsset("darwin", "arm64")!.binaryName).toBe("llama-server");
		expect(serverAsset("win32", "x64")!.binaryName).toBe("llama-server.exe");
		expect(serverAsset("freebsd", "x64")).toBeNull();
	});

	test("hf: URIs map to a cache path and a resolve URL", () => {
		const spec = "hf:unsloth/embeddinggemma-2-GGUF/embeddinggemma-2-UD-Q6_K_XL.gguf";
		expect(modelCachePath("/models", spec)).toBe("/models/embeddinggemma-2-UD-Q6_K_XL.gguf");
		expect(modelDownloadUrl(spec)).toBe("https://huggingface.co/unsloth/embeddinggemma-2-GGUF/resolve/main/embeddinggemma-2-UD-Q6_K_XL.gguf");
	});
});

describe("managed server embedder", () => {
	test("spawns once, embeds through HTTP with prefixes, writes state, and stops cleanly", async () => {
		const harness = await makeHarness();
		try {
			const [vector] = await harness.embedder.embed(["red planet"], "query");
			expect(Math.abs(vector[0] - 0.6) < 1e-6).toBe(true);
			expect(harness.bodies[0]).toContain("task: search result | query: red planet");
			expect(harness.embedder.dimensions).toBe(2);
			expect(harness.embedder.name).toBe("llama-server:model.gguf");
			expect(harness.spawnArgs.length).toBe(1);
			const args = harness.spawnArgs[0];
			expect(args.includes("--embeddings")).toBe(true);
			expect(args.includes("--pooling")).toBe(false);
			expect(args[args.indexOf("-m") + 1]).toBe(join(harness.stateFile, "..", "model.gguf"));
			expect(existsSync(harness.stateFile)).toBe(true);
			await harness.embedder.embed(["mars"], "passage");
			expect(harness.spawnArgs.length).toBe(1);
			await harness.embedder.stop();
			expect(harness.children[0].killedWith).toEqual(["SIGTERM"]);
			expect(existsSync(harness.stateFile)).toBe(false);
		} finally {
			await harness.cleanup();
		}
	});

	test("a granite model spawns with CLS pooling", async () => {
		const harness = await makeHarness("granite-embedding-107m-multilingual-Q8_0.gguf");
		try {
			await harness.embedder.embed(["red planet"], "query");
			const args = harness.spawnArgs[0];
			expect(args[args.indexOf("--pooling") + 1]).toBe("cls");
			expect(harness.embedder.name).toBe("llama-server:granite-embedding-107m-multilingual-Q8_0.gguf");
		} finally {
			await harness.cleanup();
		}
	});

	test("a stale server from the state file is reaped before startup", async () => {
		const harness = await makeHarness();
		try {
			writeFileSync(harness.stateFile, JSON.stringify({ pid: 999999, port: 1 }));
			await harness.embedder.embed(["x"], "passage");
			expect(harness.killedPids).toEqual([999999]);
		} finally {
			await harness.cleanup();
		}
	});

	test("a server that exits between calls is respawned once", async () => {
		const harness = await makeHarness();
		try {
			await harness.embedder.embed(["x"], "passage");
			harness.children[0].fireExit();
			const [vector] = await harness.embedder.embed(["y"], "passage");
			expect(vector.length).toBe(2);
			expect(harness.spawnArgs.length).toBe(2);
		} finally {
			await harness.cleanup();
		}
	});
});
