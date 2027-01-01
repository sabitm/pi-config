// Copies every session entry into one SQLite database per session, the single source of truth for the history.
// Pi's own compaction stays. The context event adds a note to the compaction summary that points to the database.
// The main model saves one summary per row with row_summary, and reads history back with history_page,
// history_search, and history_open. Rows are not merged.
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { uuidv7 } from "@earendil-works/pi-ai";
import { DynamicBorder, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Key, matchesKey, type SelectItem, SelectList, Text } from "@earendil-works/pi-tui";
import { describeConfig, parseSummaryArgs, readConfig, type SummaryConfig, summaryModes, writeConfig } from "./src/config.ts";
import { deleteSession, History, listSessions, resolveSession, type SessionOverview, sessionDetails, sessionItem, sessionOverviews } from "./src/db.ts";
import { cleanupChoice, deleteOrphans, findOrphans, sessionFileFinder, sessionIdOfFile } from "./src/cleanup.ts";
import { completeModel, findModel, parseBackfillArgs } from "./src/backfill.ts";
import { addNote, type Entry, isUserStart, rowSummaryPrompt, rowSummarySaved, rowSummarySystemPrompt } from "./src/render.ts";
import { openTool, pageTool, rowSummaryTool, searchTool, sessionsTool } from "./src/tools.ts";

const databaseDir = join(getAgentDir(), "opthist");
const configPath = join(databaseDir, "config.json");
const backfillToolResultChars = 2000;
const backfillMaxChars = 200000;
const backfillMaxTokens = 4000;
const previousMaxChars = 8000;

const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

type Registry = ExtensionContext["modelRegistry"];

// Undefined when the row is no longer on the current branch. through is the newest message that the prompt includes.
async function askSummary(registry: Registry, model: NonNullable<ExtensionContext["model"]>, target: History, userEntryId: string): Promise<{ summary: string; through?: number } | undefined> {
	// By entry ID: after tree navigation, the row number can belong to another request.
	const row = target.rowOf(userEntryId);
	if (row === undefined) return undefined;
	const through = target.lastMessageSeq(row);
	// Half of the context window, at 4 characters for each token.
	const maxChars = Math.min(backfillMaxChars, (model.contextWindow || backfillMaxChars) * 2);
	const user = rowSummaryPrompt(target.rowText(row, backfillToolResultChars, maxChars), target.previousRow(row, previousMaxChars));
	const response = await registry.complete(
		model,
		{ systemPrompt: rowSummarySystemPrompt, messages: [{ role: "user", content: [{ type: "text", text: user }], timestamp: Date.now() }] },
		{ maxTokens: backfillMaxTokens, cacheRetention: "none", sessionId: uuidv7() },
	);
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		throw new Error(response.errorMessage || `model stopped with ${response.stopReason}`);
	}
	const summary = response.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
	if (!summary) throw new Error("empty summary");
	return { summary, through };
}

type SessionChoice = { action: "delete" | "details"; index: number } | null;

// The /opthist-sessions list. Enter shows details, Ctrl-D asks to delete, Esc closes.
function chooseSession(ctx: ExtensionContext, sessions: SessionOverview[], selected: number): Promise<SessionChoice> {
	return ctx.ui.custom<SessionChoice>((tui, theme, _keybindings, done) => {
		const items: SelectItem[] = sessions.map((session, index) => ({ value: String(index), ...sessionItem(session) }));
		const labelWidth = Math.min(80, Math.max(...items.map((item) => item.label.length)) + 2);
		const list = new SelectList(
			items,
			Math.min(items.length, 15),
			{
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("warning", text),
			},
			{ minPrimaryColumnWidth: labelWidth, maxPrimaryColumnWidth: labelWidth },
		);
		list.setSelectedIndex(Math.min(selected, items.length - 1));
		list.onSelect = (item) => done({ action: "details", index: Number(item.value) });
		list.onCancel = () => done(null);
		const container = new Container();
		container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
		container.addChild(new Text(theme.fg("accent", theme.bold(`opthist sessions (${sessions.length})`))));
		container.addChild(list);
		container.addChild(new Text(theme.fg("dim", "up/down move, enter details, ctrl+d delete, esc close")));
		container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
		return {
			capturesViewportInput: list.capturesViewportInput,
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput(data: string) {
				if (matchesKey(data, Key.ctrl("d"))) {
					const item = list.getSelectedItem();
					if (item) done({ action: "delete", index: Number(item.value) });
					return;
				}
				list.handleInput(data);
				tui.requestRender();
			},
		};
	});
}

// The /opthist-cleanup question. Any other key than s, a, n, and Esc does nothing.
function chooseCleanup(ctx: ExtensionContext, title: string, lines: string[], hasSmall: boolean): Promise<"small" | "all" | null> {
	return ctx.ui.custom<"small" | "all" | null>((_tui, theme, _keybindings, done) => {
		const border = () => new DynamicBorder((text) => theme.fg("warning", text));
		return {
			render: (width: number) => {
				const container = new Container();
				container.addChild(border());
				container.addChild(new Text(theme.bold(title)));
				for (const line of lines) container.addChild(new Text(line.slice(0, Math.max(0, width - 4)), 1, 0));
				container.addChild(new Text(theme.fg("dim", `${hasSmall ? "s delete the small ones, " : ""}a delete all, n cancel`)));
				container.addChild(border());
				return container.render(width);
			},
			invalidate: () => {},
			handleInput(data: string) {
				if (matchesKey(data, "s") && hasSmall) done("small");
				else if (matchesKey(data, "a")) done("all");
				else if (matchesKey(data, "n") || matchesKey(data, Key.escape)) done(null);
			},
		};
	});
}

export default function opthist(pi: ExtensionAPI) {
	let history: History | undefined;
	let sessionId: string | undefined;
	// Command completion gets no context, so it uses the registry of the last session start.
	let modelRegistry: ExtensionContext["modelRegistry"] | undefined;
	let config: SummaryConfig = { mode: "main" };
	// Auto summaries run one after the other, so two calls never write the same row at once.
	let autoQueue: Promise<void> = Promise.resolve();

	// The database of the session that this one was forked from, until its summaries are copied.
	let parentPath: string | undefined;
	// What the last sync stored, to see whether the session changed since then.
	let syncedState: string | undefined;
	const stateOf = ({ sessionManager }: ExtensionContext) => `${sessionManager.getLeafId()} ${sessionManager.getEntries().length}`;

	// In memory for a session without a file (--no-session), and until the first user message. Pi writes the session file
	// late, and /opthist-cleanup in another process deletes databases that have no session file.
	const open = (ctx: ExtensionContext): History => {
		const manager = ctx.sessionManager;
		const isSame = sessionId === manager.getSessionId();
		if (history && isSame && history.path !== ":memory:") return history;
		const isStored = manager.getSessionFile() !== undefined && manager.getEntries().some((entry) => isUserStart(entry as unknown as Entry));
		if (history && isSame && !isStored) return history;
		history?.close();
		history = undefined;
		sessionId = manager.getSessionId();
		parentPath = undefined;
		syncedState = undefined;
		let path = ":memory:";
		if (isStored) {
			mkdirSync(databaseDir, { recursive: true });
			path = join(databaseDir, `${sessionId}.sqlite`);
			const parent = manager.getHeader()?.parentSession;
			if (parent) parentPath = join(databaseDir, `${sessionIdOfFile(parent)}.sqlite`);
		}
		history = new History(path);
		return history;
	};

	const sync = (ctx: ExtensionContext): History => {
		const manager = ctx.sessionManager;
		const target = open(ctx);
		const file = manager.getSessionFile();
		target.sync(manager.getEntries() as unknown as Entry[], manager.getLeafId(), { session_id: manager.getSessionId(), cwd: manager.getCwd(), ...(file ? { session_file: file } : {}) });
		syncedState = stateOf(ctx);
		if (parentPath) {
			const path = parentPath;
			parentPath = undefined;
			if (existsSync(path)) target.copySummaries(path);
		}
		return target;
	};

	const syncQuietly = (ctx: ExtensionContext) => {
		try {
			sync(ctx);
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`opthist: sync failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	};

	pi.on("session_start", (_event, ctx) => {
		modelRegistry = ctx.modelRegistry;
		const { warning, ...saved } = readConfig(configPath);
		config = saved;
		if (warning && ctx.hasUI) ctx.ui.notify(`opthist: ${warning}`, "warning");
		showRowSummaryTool(config.mode === "main");
		syncQuietly(ctx);
	});
	// Pi restores the tools that the chosen branch recorded, which can turn row_summary on or off.
	pi.on("session_tree", (_event, ctx) => {
		showRowSummaryTool(config.mode === "main");
		syncQuietly(ctx);
	});
	pi.on("session_compact", (_event, ctx) => syncQuietly(ctx));
	pi.on("turn_end", (_event, ctx) => syncQuietly(ctx));
	pi.on("agent_end", (_event, ctx) => syncQuietly(ctx));
	const showRowSummaryTool = (shown: boolean) => {
		const active = pi.getActiveTools();
		if (active.includes(rowSummaryTool.name) === shown) return;
		const others = active.filter((name) => name !== rowSummaryTool.name);
		pi.setActiveTools(shown ? [...others, rowSummaryTool.name] : others);
	};

	const writeAutoSummaries = async (ctx: ExtensionContext, target: History, registry: Registry, active: ExtensionContext["model"]) => {
		try {
			if (history !== target) return;
			const model = config.model === undefined ? active : findModel(registry, config.model);
			if (!model) throw new Error("no active model");
			for (const { userEntryId } of target.autoRows()) {
				const asked = await askSummary(registry, model, target, userEntryId);
				// session_shutdown or a session switch closes the database.
				if (history !== target) return;
				if (asked) target.setAutoSummary(userEntryId, asked.summary, asked.through);
			}
		} catch (error) {
			if (history === target && ctx.hasUI) ctx.ui.notify(`opthist: no summary: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	};

	pi.on("agent_settled", async (_event, ctx) => {
		syncQuietly(ctx);
		// Without a session file the database ends with the process.
		if (config.mode !== "auto" || !ctx.sessionManager.getSessionFile()) return;
		const target = open(ctx);
		const { modelRegistry: registry, model } = ctx;
		autoQueue = autoQueue.then(() => writeAutoSummaries(ctx, target, registry, model));
		// Without a UI, Pi exits after this handler. With one, the user does not wait.
		if (!ctx.hasUI) await autoQueue;
	});
	pi.on("session_shutdown", (_event, ctx) => {
		// Entries can follow the last turn: a user bash command, a model change, or a label.
		// Without such entries nothing is stored: another Pi process can have continued this session, and a sync would set
		// the current branch back.
		if (syncedState !== stateOf(ctx)) syncQuietly(ctx);
		history?.close();
		history = undefined;
		sessionId = undefined;
	});

	pi.on("context", (event, ctx) => {
		const messages = addNote(event.messages, open(ctx).path, databaseDir);
		return messages ? { messages } : undefined;
	});

	pi.registerTool({
		...rowSummaryTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const target = sync(ctx);
			const user = ctx.sessionManager.getBranch().findLast((entry) => isUserStart(entry as unknown as Entry));
			if (!user) throw new Error("This branch has no user message.");
			const summary = params.summary.trim();
			if (!summary) throw new Error("The summary is empty.");
			target.setSummary(user.id, summary);
			return textResult(rowSummarySaved(target.rowOf(user.id)));
		},
	});

	// Another session's database opens read-only for one call and closes after it.
	const readHistory = (ctx: ExtensionContext, session: string | undefined, read: (target: History) => string): string => {
		const current = sync(ctx);
		const manager = ctx.sessionManager;
		const path = resolveSession(session, { id: manager.getSessionId(), path: current.path }, databaseDir, manager.getCwd());
		if (!path) return read(current);
		const other = new History(path, { readOnly: true, immutable: !existsSync(`${path}-wal`) });
		try {
			return `${other.sessionLine()}\n\n${read(other)}`;
		} finally {
			other.close();
		}
	};

	pi.registerTool({
		...pageTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return textResult(readHistory(ctx, params.session, (target) => target.page(params.page)));
		},
	});

	pi.registerTool({
		...openTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return textResult(readHistory(ctx, params.session, (target) => target.open(params.row, params.part ?? 1, params.item)));
		},
	});

	pi.registerTool({
		...searchTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// The newest row of this session holds the request that led to the search.
			return textResult(readHistory(ctx, params.session, (target) => target.search(params.query, target === history)));
		},
	});

	pi.registerTool({
		...sessionsTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return textResult(listSessions(databaseDir, sync(ctx), params.page));
		},
	});

	pi.registerCommand("opthist-sessions", {
		description: "List the opthist session databases. Enter shows details, Ctrl-D deletes one.",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			try {
				let selected = 0;
				for (;;) {
					const sessions = sessionOverviews(databaseDir, sync(ctx));
					const choice = await chooseSession(ctx, sessions, selected);
					if (!choice) return;
					selected = choice.index;
					const session = sessions[choice.index];
					if (choice.action === "details") {
						ctx.ui.notify(sessionDetails(session), "info");
						continue;
					}
					if (session.current) {
						ctx.ui.notify("opthist-sessions: this session uses that database. It cannot be deleted here.", "warning");
						continue;
					}
					// A reader can leave an empty -wal file.
					const running = (statSync(`${session.path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0
						? "\n\nThe -wal file is not empty: another Pi process may still use this session. Its later writes will be lost."
						: "";
					const confirmed = await ctx.ui.confirm("Delete opthist database", `${sessionDetails(session)}${running}\n\nThis cannot be undone.`);
					if (!confirmed) continue;
					const files = deleteSession(session.path);
					ctx.ui.notify(`opthist-sessions: deleted ${files.join(", ")}`, "info");
				}
			} catch (error) {
				ctx.ui.notify(`opthist-sessions: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("opthist-cleanup", {
		description: "Delete the opthist databases whose Pi session no longer exists, also those of subagents. Asks first.",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			try {
				const { path } = sync(ctx);
				const find = () => findOrphans(databaseDir, path, sessionFileFinder(join(getAgentDir(), "sessions")));
				const choice = cleanupChoice(find());
				if (!choice) {
					ctx.ui.notify("opthist-cleanup: nothing to delete.", "info");
					return;
				}
				const answer = await chooseCleanup(ctx, choice.title, choice.lines, choice.small.length > 0);
				if (answer) ctx.ui.notify(`opthist-cleanup: ${deleteOrphans(choice[answer], find)}`, "info");
			} catch (error) {
				ctx.ui.notify(`opthist-cleanup: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("opthist-summary", {
		description: "Show or set who writes row summaries: /opthist-summary [main | auto [--model provider/id] | off]",
		getArgumentCompletions: (prefix) =>
			completeModel(prefix, modelRegistry?.getAvailable() ?? []) ?? summaryModes.filter((mode) => mode.startsWith(prefix)).map((mode) => ({ value: mode, label: mode })),
		handler: async (args, ctx) => {
			try {
				const chosen = parseSummaryArgs(args);
				if (chosen) {
					if (chosen.model) findModel(ctx.modelRegistry, chosen.model);
					writeConfig(configPath, chosen);
					config = chosen;
					showRowSummaryTool(chosen.mode === "main");
				}
				const text = describeConfig(config, "the active model");
				ctx.ui.notify(`opthist-summary: ${text}${chosen ? " Other running sessions use it after a restart." : ""}`, "info");
			} catch (error) {
				ctx.ui.notify(`opthist-summary: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerCommand("opthist-backfill", {
		description: "Write the missing row summaries of this session, newest first, with the current model or another one: /opthist-backfill [--limit N] [--model provider/id]",
		getArgumentCompletions: (prefix) => completeModel(prefix, modelRegistry?.getAvailable() ?? []),
		handler: async (args, ctx) => {
			try {
				const { limit, model: spec } = parseBackfillArgs(args);
				if (!ctx.isIdle()) throw new Error("The agent is working. Run the command when it is idle.");
				const model = spec === undefined ? ctx.model : findModel(ctx.modelRegistry, spec);
				if (!model) throw new Error("no active model");
				const target = sync(ctx);
				const rows = target.rowsWithoutSummary().slice(0, limit);
				if (rows.length === 0) {
					ctx.ui.notify("opthist-backfill: no row needs a summary.", "info");
					return;
				}
				const name = `${model.provider}/${model.id}`;
				const confirmed = await ctx.ui.confirm(
					"opthist backfill",
					`${rows.length} rows have no summary. Write them with ${name}? This makes ${rows.length} model calls.`,
				);
				if (!confirmed) return;
				const failed: string[] = [];
				let written = 0;
				try {
					for (const [k, { row, userEntryId }] of rows.entries()) {
						ctx.ui.setStatus("opthist", `opthist backfill: ${k + 1} of ${rows.length}`);
						try {
							const asked = await askSummary(ctx.modelRegistry, model, target, userEntryId);
							// A session switch closed the database and made ctx stale: each use of ctx throws.
							if (history !== target) return;
							if (!asked) throw new Error("not on the current branch any more");
							target.setSummary(userEntryId, asked.summary, "backfill");
							written++;
						} catch (error) {
							if (history !== target) return;
							failed.push(`#${row} (${error instanceof Error ? error.message : String(error)})`);
						}
					}
				} finally {
					if (history === target) ctx.ui.setStatus("opthist", undefined);
				}
				const parts = [`opthist-backfill: wrote ${written} of ${rows.length} summaries.`];
				if (failed.length > 0) parts.push(`${failed.length} failed: ${failed.join(", ")}.`);
				ctx.ui.notify(parts.join(" "), failed.length > 0 ? "warning" : "info");
			} catch (error) {
				ctx.ui.notify(`opthist-backfill: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
