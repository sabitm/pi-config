import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	getAgentDir,
	type BuildSystemPromptOptions,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type ContextFile = NonNullable<BuildSystemPromptOptions["contextFiles"]>[number];

function resolveSelection(arg: string, cwd: string): string {
	const unquoted = arg.replace(/^("|')(.+)\1$/, "$2");
	return unquoted.startsWith("~/") ? resolve(homedir(), unquoted.slice(2)) : resolve(cwd, unquoted);
}

async function readInstructions(path: string): Promise<string> {
	if (!(await stat(path)).isFile()) throw new Error("Not a regular file");
	return (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
}

function selectionFile(agentDir: string, ctx: ExtensionContext): string | undefined {
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) return;
	// An imported copy can retain the original session ID. Bind the local selection to its file location too.
	const identity = JSON.stringify([ctx.sessionManager.getSessionId(), resolve(sessionFile)]);
	const key = createHash("sha256").update(identity).digest("hex");
	return join(agentDir, "agents-path-state", `${key}.json`);
}

function writeSelection(file: string, path: string | undefined): void {
	if (path === undefined) {
		rmSync(file, { force: true });
		return;
	}

	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(path)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, file);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

export default function agentsPath(pi: ExtensionAPI) {
	const agentDir = resolve(getAgentDir());
	const presetDir = join(agentDir, "agents-path");
	let selectedPath: string | undefined;

	// Pi loads the global context directly from the agent directory, before project files.
	const globalIndex = (files: ContextFile[]) => files.findIndex((file) => dirname(file.path) === agentDir);

	function updateSelection(ctx: ExtensionContext, path?: string): boolean {
		const file = selectionFile(agentDir, ctx);
		try {
			if (file) writeSelection(file, path);
		} catch (error) {
			ctx.ui.notify(`Cannot update the saved global context path: ${(error as Error).message}`, "error");
			return false;
		}
		selectedPath = path;
		return true;
	}

	function restoreDefault(ctx: ExtensionContext): void {
		if (updateSelection(ctx)) {
			ctx.ui.notify("Restored Pi's default global context for the next turn.", "info");
		}
	}

	async function selectPath(ctx: ExtensionContext, path: string): Promise<void> {
		try {
			await readInstructions(path);
		} catch (error) {
			ctx.ui.notify(`Cannot read ${path}: ${(error as Error).message}`, "error");
			return;
		}
		if (updateSelection(ctx, path)) {
			ctx.ui.notify(`Global context for the next turn: ${path}`, "info");
		}
	}

	async function pickPreset(ctx: ExtensionContext, defaultPath: string): Promise<void> {
		let status = `Current global instructions: ${defaultPath}`;
		const path = selectedPath;
		if (path) {
			try {
				await readInstructions(path);
				status = `Current global instructions: ${path}`;
			} catch {
				status += `\nUnavailable selection: ${path}`;
			}
		}

		let names: string[];
		try {
			const entries = await readdir(presetDir, { withFileTypes: true });
			names = entries
				.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
				.map((entry) => entry.name)
				.sort((a, b) => a.localeCompare(b));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				ctx.ui.notify(`${status}\nCannot list ${presetDir}: ${(error as Error).message}`, "error");
				return;
			}
			names = [];
		}
		if (names.length === 0) {
			ctx.ui.notify(`${status}\nNo presets found. Add Markdown files to ${presetDir}/.`, "info");
			return;
		}

		const defaultChoice = "Use Pi's default";
		const choice = await ctx.ui.select(`Select global instructions\n${status}`, [...names, defaultChoice]);
		if (choice === defaultChoice) restoreDefault(ctx);
		else if (choice !== undefined && names.includes(choice)) await selectPath(ctx, join(presetDir, choice));
	}

	pi.on("session_start", (_event, ctx) => {
		selectedPath = undefined;
		const file = selectionFile(agentDir, ctx);
		if (!file) return;
		try {
			const path: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Expected an absolute path");
			selectedPath = path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				ctx.ui.notify("Cannot load the saved global context path. This session uses Pi's default.", "warning");
			}
		}
	});

	pi.registerCommand("agents-path", {
		description: "Pick a global context file for this session, or use <path>, status, or reset",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "reset") {
				restoreDefault(ctx);
				return;
			}

			const files = ctx.getSystemPromptOptions().contextFiles ?? [];
			const defaultFile = files[globalIndex(files)];
			if (arg === "status" || (!arg && !ctx.hasUI)) {
				const status = selectedPath
					? `Selected global context for this session: ${selectedPath}`
					: defaultFile
						? `Default global context: ${defaultFile.path}`
						: "Pi did not load a global context file.";
				ctx.ui.notify(status, "info");
				return;
			}
			if (!defaultFile) {
				ctx.ui.notify("Pi did not load a global context file to replace.", "warning");
				return;
			}

			if (!arg) await pickPreset(ctx, defaultFile.path);
			else await selectPath(ctx, resolveSelection(arg, ctx.cwd));
		},
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const path = selectedPath;
		if (!path) return;
		const files = event.systemPromptOptions.contextFiles;
		const index = globalIndex(files);
		if (index === -1) return;

		try {
			const content = await readInstructions(path);
			// A selected project file already has a place in the prompt. Do not add it twice.
			if (files.some((file, i) => i !== index && file.path === path)) files.splice(index, 1);
			else files[index] = { path, content };
		} catch {
			ctx.ui.notify(`Cannot read ${path}. This turn uses Pi's default global context.`, "warning");
		}
	});
}
