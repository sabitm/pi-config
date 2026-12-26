import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionHandler,
	ExtensionUIContext,
	NormalizedBuildSystemPromptOptions,
	RegisteredCommand,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import agentsPath from "../index";

type ContextFiles = NormalizedBuildSystemPromptOptions["contextFiles"];
type SessionIdentity = { id: string; file?: string };

function setup(cwd: string, loadedFiles: ContextFiles, session: SessionIdentity = {
	id: "first-session",
	file: join(root, "first-session.jsonl"),
}, hasUI = true) {
	const notifications: Array<{ message: string; level: string | undefined }> = [];
	const dialogs: Array<{ title: string; options: string[] }> = [];
	let choice: string | undefined;
	let command!: RegisteredCommand["handler"];
	let sessionStart!: ExtensionHandler<SessionStartEvent>;
	let beforeAgentStart!: ExtensionHandler<BeforeAgentStartEvent>;
	const ctx = {
		cwd,
		hasUI,
		getSystemPromptOptions: () => ({ contextFiles: loadedFiles }),
		sessionManager: {
			getSessionFile: () => session.file,
			getSessionId: () => session.id,
		},
		ui: {
			notify: (message, level) => notifications.push({ message, level }),
			select: async (title, options) => {
				dialogs.push({ title, options });
				return choice;
			},
		} satisfies Pick<ExtensionUIContext, "notify" | "select">,
	} as ExtensionCommandContext;

	agentsPath({
		registerCommand(name: string, opts: Pick<RegisteredCommand, "handler">) {
			expect(name).toBe("agents-path");
			command = opts.handler;
		},
		on(event: string, handler: unknown) {
			if (event === "session_start") sessionStart = handler as typeof sessionStart;
			if (event === "before_agent_start") beforeAgentStart = handler as typeof beforeAgentStart;
		},
	} as unknown as ExtensionAPI);

	return {
		notifications,
		dialogs,
		runCommand: (args: string) => command(args, ctx),
		async runPicker(selection?: string) {
			choice = selection;
			await command("", ctx);
		},
		startSession: (reason: SessionStartEvent["reason"]) => sessionStart({ type: "session_start", reason }, ctx),
		async startTurn(files = loadedFiles) {
			const options: NormalizedBuildSystemPromptOptions = {
				cwd,
				contextFiles: files.map((file) => ({ ...file })),
				customPrompt: "Base system prompt",
				selectedTools: ["read"],
				hiddenTools: [],
				toolSnippets: {},
				toolGuidelines: {},
				promptGuidelines: [],
				appendSystemPrompt: "Appended instructions",
				sections: {},
				skills: [],
			};
			await beforeAgentStart({
				type: "before_agent_start",
				messageType: "user",
				prompt: "Test",
				systemPrompt: "",
				systemPromptOptions: options,
			}, ctx);
			return options;
		},
	};
}

let root: string;
let cwd: string;
let alternate: string;
let presetDir: string;
let loadedFiles: ContextFiles;
let previousAgentDir: string | undefined;

beforeEach(async () => {
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	root = await mkdtemp(join(tmpdir(), "pi-agents-path-"));
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	presetDir = join(root, "agent", "agents-path");
	cwd = join(root, "project", "child");
	await mkdir(cwd, { recursive: true });
	alternate = join(cwd, "alternate instructions.md");
	await writeFile(alternate, "\uFEFFAlternate instructions");
	loadedFiles = [
		{ path: join(root, "agent", "AGENTS.md"), content: "Global instructions" },
		{ path: join(root, "project", "AGENTS.md"), content: "Project instructions" },
		{ path: join(cwd, "AGENTS.md"), content: "Child instructions" },
	];
});

afterEach(async () => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await rm(root, { recursive: true, force: true });
});

test("replaces only the global context entry and reports the selected path", async () => {
	const pi = setup(cwd, loadedFiles);
	await pi.runCommand("status");
	expect(pi.notifications.at(-1)?.message).toContain(loadedFiles[0].path);
	const defaults = await pi.startTurn();

	await pi.runCommand('"alternate instructions.md"');
	await pi.runCommand("status");
	expect(pi.notifications.at(-1)?.message).toContain(alternate);
	expect(await pi.startTurn()).toEqual({
		...defaults,
		contextFiles: [{ path: alternate, content: "Alternate instructions" }, ...loadedFiles.slice(1)],
	});

	await pi.runCommand("reset");
	expect(await pi.startTurn()).toEqual(defaults);
});

test("lists only top-level Markdown files, shows the current path, and saves the chosen preset", async () => {
	await mkdir(join(presetDir, "nested.md"), { recursive: true });
	const preset = join(presetDir, "Alpha instructions.MD");
	await writeFile(join(presetDir, "zeta.md"), "Zeta instructions");
	await writeFile(preset, "Alpha instructions");
	await writeFile(join(presetDir, "notes.txt"), "Not a preset");
	await writeFile(join(presetDir, "nested.md", "inner.md"), "Not a top-level preset");

	const pi = setup(cwd, loadedFiles);
	await pi.runPicker("Alpha instructions.MD");
	expect(pi.dialogs).toEqual([{
		title: `Select global instructions\nCurrent global instructions: ${loadedFiles[0].path}`,
		options: ["Alpha instructions.MD", "zeta.md", "Use Pi's default"],
	}]);
	expect((await pi.startTurn()).contextFiles).toEqual([
		{ path: preset, content: "Alpha instructions" },
		...loadedFiles.slice(1),
	]);

	const reopened = setup(cwd, loadedFiles);
	await reopened.startSession("resume");
	await reopened.runPicker();
	expect(reopened.dialogs[0].title).toContain(`Current global instructions: ${preset}`);
	expect((await reopened.startTurn()).contextFiles[0].path).toBe(preset);
});

test("ignores cancellation or unlisted choices and saves a reset made in the picker", async () => {
	await mkdir(presetDir, { recursive: true });
	await writeFile(join(presetDir, "preset.md"), "Preset instructions");
	const pi = setup(cwd, loadedFiles);
	await pi.runCommand(alternate);

	await pi.runPicker();
	await pi.runPicker(alternate);
	expect((await pi.startTurn()).contextFiles[0].path).toBe(alternate);

	await pi.runPicker("Use Pi's default");
	const reopened = setup(cwd, loadedFiles);
	await reopened.startSession("startup");
	expect((await reopened.startTurn()).contextFiles).toEqual(loadedFiles);
});

test("shows where to add presets when the directory is missing or empty", async () => {
	const pi = setup(cwd, loadedFiles);
	const expected = `Current global instructions: ${loadedFiles[0].path}\nNo presets found. Add Markdown files to ${presetDir}/.`;
	await pi.runPicker();
	expect(pi.notifications.at(-1)?.message).toBe(expected);

	await mkdir(presetDir, { recursive: true });
	await pi.runPicker();
	expect(pi.notifications.at(-1)?.message).toBe(expected);
	expect(pi.dialogs).toEqual([]);
});

test("shows the default path when the selected file is no longer readable", async () => {
	await mkdir(presetDir, { recursive: true });
	await writeFile(join(presetDir, "preset.md"), "Preset instructions");
	const pi = setup(cwd, loadedFiles);
	await pi.runCommand(alternate);
	await rm(alternate);
	await pi.runPicker();
	expect(pi.dialogs[0].title).toContain(`Current global instructions: ${loadedFiles[0].path}\nUnavailable selection: ${alternate}`);
});

test("reports status without opening a picker when requested or when no UI is available", async () => {
	await mkdir(presetDir, { recursive: true });
	await writeFile(join(presetDir, "preset.md"), "Preset instructions");
	const pi = setup(cwd, loadedFiles);
	await pi.runCommand("status");
	expect(pi.notifications.at(-1)?.message).toContain(loadedFiles[0].path);
	expect(pi.dialogs).toEqual([]);

	const noUI = setup(cwd, loadedFiles, undefined, false);
	await noUI.runPicker();
	expect(noUI.notifications.at(-1)?.message).toContain(loadedFiles[0].path);
	expect(noUI.dialogs).toEqual([]);
});

test.each(["startup", "reload", "resume"] as const)(
	"restores the saved path for the same session on %s",
	async (reason) => {
		const pi = setup(cwd, loadedFiles);
		await pi.runCommand(alternate);

		const reopened = setup(cwd, loadedFiles);
		await reopened.startSession(reason);
		await reopened.runCommand("status");
		expect(reopened.notifications.at(-1)?.message).toContain(alternate);
		expect((await reopened.startTurn()).contextFiles[0].path).toBe(alternate);
	},
);

test("does not share the setting with new, forked, or copied sessions", async () => {
	const original = { id: "original", file: join(root, "original.jsonl") };
	await setup(cwd, loadedFiles, original).runCommand(alternate);

	const cases = [
		{ reason: "new", id: "new", file: join(root, "new.jsonl") },
		{ reason: "fork", id: "fork", file: join(root, "fork.jsonl") },
		{ reason: "resume", id: original.id, file: join(root, "imported-copy.jsonl") },
		{ reason: "startup", id: "replacement", file: original.file },
	] as const;
	for (const { reason, id, file } of cases) {
		const other = setup(cwd, loadedFiles, { id, file });
		await other.startSession(reason);
		expect((await other.startTurn()).contextFiles).toEqual(loadedFiles);
	}

	const reopened = setup(cwd, loadedFiles, original);
	await reopened.startSession("resume");
	expect((await reopened.startTurn()).contextFiles[0].path).toBe(alternate);
});

test("reset stays in effect when the same session is reopened", async () => {
	await setup(cwd, loadedFiles).runCommand(alternate);
	const resumed = setup(cwd, loadedFiles);
	await resumed.startSession("resume");
	await resumed.runCommand("reset");

	const reopened = setup(cwd, loadedFiles);
	await reopened.startSession("startup");
	expect((await reopened.startTurn()).contextFiles).toEqual(loadedFiles);
});

test("an ephemeral session uses the selection without saving it", async () => {
	const session = { id: "ephemeral" };
	const pi = setup(cwd, loadedFiles, session);
	await pi.runCommand(alternate);
	expect((await pi.startTurn()).contextFiles[0].path).toBe(alternate);
	expect(existsSync(join(root, "agent", "agents-path-state"))).toBe(false);

	const reloaded = setup(cwd, loadedFiles, session);
	await reloaded.startSession("reload");
	expect((await reloaded.startTurn()).contextFiles).toEqual(loadedFiles);
});

test("reports read and write errors for saved state without changing the global context", async () => {
	const stateDir = join(root, "agent", "agents-path-state");
	await setup(cwd, loadedFiles).runCommand(alternate);
	const [entry] = await readdir(stateDir);
	await writeFile(join(stateDir, entry), "invalid JSON");

	const pi = setup(cwd, loadedFiles);
	await pi.startSession("startup");
	expect(pi.notifications.at(-1)?.level).toBe("warning");
	expect((await pi.startTurn()).contextFiles).toEqual(loadedFiles);

	await rm(stateDir, { recursive: true });
	await writeFile(stateDir, "not a directory");
	await pi.runCommand(alternate);
	expect(pi.notifications.at(-1)?.level).toBe("error");
	expect((await pi.startTurn()).contextFiles).toEqual(loadedFiles);
});

test("rejects missing files and directories without changing the previous selection", async () => {
	const pi = setup(cwd, loadedFiles);
	await pi.runCommand(alternate);

	for (const arg of ["missing.md", "."]) {
		await pi.runCommand(arg);
		expect(pi.notifications.at(-1)?.level).toBe("error");
		expect((await pi.startTurn()).contextFiles[0].path).toBe(alternate);
	}
});

test("reads edits on the next turn and falls back if the selected file disappears", async () => {
	const pi = setup(cwd, loadedFiles);
	await pi.runCommand(alternate);
	await writeFile(alternate, "Updated instructions");
	expect((await pi.startTurn()).contextFiles[0].content).toBe("Updated instructions");

	await rm(alternate);
	expect((await pi.startTurn()).contextFiles).toEqual(loadedFiles);
	expect(pi.notifications.at(-1)).toEqual({
		message: `Cannot read ${alternate}. This turn uses Pi's default global context.`,
		level: "warning",
	});
});

test("does not inject context when Pi did not load a global file", async () => {
	for (const files of [[], loadedFiles.slice(1)]) {
		const pi = setup(cwd, files);
		await pi.runCommand(alternate);
		expect(pi.notifications.at(-1)?.level).toBe("warning");
		await pi.runPicker();
		expect(pi.dialogs).toEqual([]);
		expect((await pi.startTurn()).contextFiles).toEqual(files);
	}
});

test("retains a selected project file only in its original place", async () => {
	const pi = setup(cwd, loadedFiles);
	const child = loadedFiles[2];
	await writeFile(child.path, child.content);
	await pi.runCommand(child.path);
	expect((await pi.startTurn()).contextFiles).toEqual(loadedFiles.slice(1));
});
