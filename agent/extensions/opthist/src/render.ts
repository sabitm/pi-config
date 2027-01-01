// Message text, row parts, and the compaction note. No Pi imports.

export const rowSummaryToolName = "row_summary";
export const pageToolName = "history_page";
export const openToolName = "history_open";
export const searchToolName = "history_search";
export const sessionsToolName = "history_sessions";
export const summaryMaxChars = 1500;
export const rowSummaryContent = `Write: the request, what you did, the results, exact values (paths, versions, numbers, names), and decisions with their reasons. At most ${summaryMaxChars} characters.`;
export const rowSummaryGuideline = `Before you write your last message of the turn, call ${rowSummaryToolName} once. Then write the message. Do this also when the message is a plan, a question, or a choice for the user. ${rowSummaryContent}`;
// The result tells the model to write its message after the call: a message written before the call and repeated after it
// shows twice.
export const rowSummarySaved = (row: number | undefined) =>
	`Saved the summary of row #${row}. Now write your message to the user. If you already wrote it, do not repeat it.`;
const historyTools = new Set([pageToolName, openToolName, searchToolName]);

export type Part = { type: string; text?: string; name?: string; arguments?: unknown };
export type Message = {
	role: string;
	content?: string | Part[];
	toolName?: string;
	command?: string;
	output?: string;
	summary?: string;
	customType?: string;
	nestedCalls?: { calls?: { name?: string; arguments?: unknown }[] };
};

export interface Entry {
	type: string;
	id: string;
	parentId: string | null;
	timestamp?: string;
	[key: string]: unknown;
}

export interface FileOp {
	path: string;
	modified: boolean;
}

function fileOp(name: string | undefined, args: unknown): FileOp | undefined {
	const path = (args as { path?: unknown } | undefined)?.path;
	if (typeof path !== "string" || !path) return undefined;
	if (name === "read") return { path, modified: false };
	if (name === "write" || name === "edit") return { path, modified: true };
	return undefined;
}

// Same rule as Pi's default compaction: read, write, and edit tool calls, including calls from codemode scripts.
export function fileOpsOf(message: Message): FileOp[] {
	let calls: { name?: string; arguments?: unknown }[] = [];
	if (message.role === "assistant" && Array.isArray(message.content)) calls = message.content.filter((part) => part.type === "toolCall");
	else if (message.role === "toolResult") calls = message.nestedCalls?.calls ?? [];
	return calls.map((call) => fileOp(call.name, call.arguments)).filter((op): op is FileOp => op !== undefined);
}

function partsText(content: string | Part[] | undefined): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part.type === "text" ? (part.text ?? "") : part.type === "image" ? "[image]" : ""))
		.filter(Boolean)
		.join("\n");
}

// A cut between the two halves of a surrogate pair (an emoji, for example) moves before the pair.
function cutAt(text: string, index: number): number {
	const isPair = /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(Math.max(0, index - 1), index + 1));
	return isPair ? index - 1 : index;
}

export const head = (text: string, max: number) => text.slice(0, cutAt(text, max));
const tail = (text: string, max: number) => text.slice(cutAt(text, text.length - max));

function clip(text: string, max: number | undefined): string {
	if (max === undefined || text.length <= max) return text;
	return `${head(text, max)}\n[... ${text.length - max} more characters]`;
}

export const userPrefix = "[User]: ";

export function clipMiddle(text: string, max: number): string {
	if (text.length <= max) return text;
	const half = Math.floor(max / 2);
	return `${head(text, half)}\n[...]\n${tail(text, half)}`;
}

export const itemMaxChars = 1000;

// An item is the arguments of one tool call, or one tool result. The callback returns the text to show for it.
export type ShowItem = (label: string, text: string) => string;

// The end stays because errors and totals are often there.
export function cutItem(text: string, item: number): string {
	if (text.length <= itemMaxChars) return text;
	const half = itemMaxChars / 2;
	const cut = (text.length - itemMaxChars).toLocaleString("en-US");
	return `${head(text, half)}\n[... ${cut} characters cut. Use item ${item} to see all ...]\n${tail(text, half)}`;
}

// toolResultMax undefined keeps tool results in full. Thinking blocks and history tool output are always left out.
export function serializeMessage(message: Message, toolResultMax?: number, showItem: ShowItem = (_label, text) => text): string {
	const resultText = (label: string, text: string) => `${label}${showItem(label, clip(text, toolResultMax))}`;
	switch (message.role) {
		case "user":
			return `${userPrefix}${partsText(message.content)}`;
		case "assistant": {
			const parts = Array.isArray(message.content) ? message.content : [];
			const lines: string[] = [];
			const text = partsText(parts.filter((part) => part.type === "text"));
			if (text) lines.push(`[Assistant]: ${text}`);
			const calls = parts
				.filter((part) => part.type === "toolCall")
				.map((part) => `${part.name}(${showItem(`[Tool call ${part.name}]: `, JSON.stringify(part.arguments ?? {}))})`);
			if (calls.length > 0) lines.push(`[Assistant tool calls]: ${calls.join("; ")}`);
			return lines.join("\n");
		}
		case "toolResult":
			// History tool output is a copy of older rows, which stay in the database. Keeping it would make
			// history_open show the same messages twice.
			if (historyTools.has(message.toolName ?? "")) return `[Tool result ${message.toolName}]: [history output omitted]`;
			return resultText(`[Tool result ${message.toolName ?? ""}]: `, partsText(message.content));
		case "bashExecution":
			return resultText(`[User bash]: ${message.command ?? ""}\n`, message.output ?? "");
		case "custom":
			return `[Message ${message.customType ?? ""}]: ${partsText(message.content)}`;
		case "branchSummary":
			return `[Branch summary]: ${message.summary ?? ""}`;
		case "compaction":
			return resultText("[Compaction summary]: ", partsText(message.content));
		default:
			return "";
	}
}

// Tool arguments are JSON. Its escapes would join a word to the letter before it: "\\nimport" would be indexed as "nimport".
const unescapeJson = (text: string) => text.replace(/\\(?:([nrtbf])|u[0-9a-f]{4}|(.))/g, (_match, space?: string, char?: string) => (space ? " " : (char ?? " ")));

export type SearchDoc = { kind: string; item: number | null; text: string };

// Copies of other rows. In search results they would push out the original text.
const unsearchedTools = new Set([...historyTools, rowSummaryToolName, sessionsToolName]);

// The searchable texts of one message. firstItem is the number of its first item: the numbers must match history_open.
export function searchDocs(message: Message, firstItem: number): { docs: SearchDoc[]; nextItem: number } {
	const docs: SearchDoc[] = [];
	const add = (labelled: string, item: number | null) => {
		const match = /^\[([^\]]*)\]: ([\s\S]*)$/.exec(labelled);
		if (match?.[2].trim()) docs.push({ kind: match[1], item, text: match[2] });
	};
	let nextItem = firstItem;
	const rest = serializeMessage(message, undefined, (label, text) => {
		const item = nextItem++;
		const tool = /^\[Tool (?:call|result) (.*)\]: $/.exec(label)?.[1];
		if (tool === undefined || !unsearchedTools.has(tool)) add(`${label}${label.startsWith("[Tool call ") ? unescapeJson(text) : text}`, item);
		return "";
	});
	if (message.role === "assistant") {
		add(serializeMessage({ ...message, content: Array.isArray(message.content) ? message.content.filter((part) => part.type !== "toolCall") : [] }), null);
	} else if (message.role !== "toolResult" && message.role !== "bashExecution") add(rest, null);
	return { docs, nextItem };
}

export type Edits = Map<string, { content: unknown } | null>;

export function contextEdits(entries: Entry[]): Edits {
	const edits: Edits = new Map();
	for (const entry of entries) if (entry.type === "context_edit") edits.set(entry.targetId as string, entry.replacement as { content: unknown } | null);
	return edits;
}

// Applies context_edit entries the same way Pi builds model context: null omits, a value replaces content.
export function entryMessage(entry: Entry, edits: Edits): Message | undefined {
	let message: Message;
	if (entry.type === "message") message = entry.message as Message;
	else if (entry.type === "custom_message") message = { role: "custom", customType: entry.customType as string, content: entry.content as Message["content"] };
	else if (entry.type === "branch_summary") message = { role: "branchSummary", summary: entry.summary as string };
	else return undefined;
	if (message.role === "system") return undefined;
	const edit = edits.get(entry.id);
	if (edit === null) return undefined;
	return edit ? { ...message, content: edit.content as Message["content"] } : message;
}

// Text for the entries.text column. It ignores context edits, so direct SQL sees the original content.
export function entryText(entry: Entry): string {
	if (entry.type === "compaction") return `[Compaction summary]: ${entry.summary ?? ""}`;
	const message = entryMessage(entry, new Map());
	return message ? serializeMessage(message) : "";
}

export const isUserStart = (entry: Entry) => entry.type === "message" && (entry.message as { role?: string } | undefined)?.role === "user";

export function paginate(text: string, pageChars: number): string[] {
	if (text.length === 0) return [""];
	const pages: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(start + pageChars, text.length);
		// Prefer to cut at a line break in the last quarter of the page.
		if (end < text.length) {
			const newline = text.lastIndexOf("\n", end);
			end = newline > start + pageChars * 0.75 ? newline + 1 : cutAt(text, end);
		}
		pages.push(text.slice(start, end));
		start = end;
	}
	return pages;
}

// Terminal colors and other control characters break the lists that show this text.
export const oneLine = (text: string) =>
	text
		.replace(/\x1b\[[0-9;]*[A-Za-z]|[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, "")
		.replace(/\s*[\r\n\v\f]\s*/g, " ")
		.trim();

// The text has no counts, so it stays the same for the whole session and does not break the prompt cache.
// databaseDir is undefined in the eval, whose tools have no session parameter.
export function noteText(path: string, databaseDir?: string): string {
	return [
		"## Full history",
		`Your full history is in ${path === ":memory:" ? "an SQLite database in memory" : `the SQLite database ${path}`}. It is the single source of truth: it has every message of this session, also the messages before this summary. The summary above is incomplete.`,
		`- ${pageToolName} shows row summaries, 20 rows per page, newest first. A row is one user request and the work done for it. Read page 1, then page 2 and later, until you have what you need. Use row numbers (#N) to refer to rows: page contents move when new rows arrive.`,
		`- ${openToolName} shows the raw messages of one row. Use it when a summary is not enough.`,
		`- ${searchToolName} finds rows by keyword. Use it when you know a word but not the row.`,
		...(databaseDir
			? [
					`- Other sessions have their own databases: ${databaseDir}/<session ID>.sqlite. Read them with the session parameter of ${pageToolName} and ${openToolName}, or with sqlite3 on that path. Do not look for another session's rows in this database.`,
				]
			: []),
		// An in-memory database (--no-session) has no path that another program can open.
		...(path === ":memory:" ? [] : [`- If these tools are not enough, query the database directly, for example: sqlite3 ${path} "SELECT ...". Tables: entries, row_summaries. Views: branch (entries on the current branch), rows (one line for each row, with its summary). Before your first query, read the schema: SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'view')`]),
	].join("\n");
}

// Adds the note to every compaction summary message. Returns undefined when there is none, so Pi keeps the messages.
export function addNote<T extends { role: string }>(messages: T[], path: string, databaseDir?: string): T[] | undefined {
	if (!messages.some((message) => message.role === "compactionSummary")) return undefined;
	const note = noteText(path, databaseDir);
	return messages.map((message) => {
		if (message.role !== "compactionSummary") return message;
		const summary = (message as { summary?: string }).summary ?? "";
		return { ...message, summary: `${summary}\n\n${note}` };
	});
}

// Backfill and the eval write summaries after the fact from one raw row. The live main model also sees the
// earlier conversation, so its summaries can differ.
export const rowSummarySystemPrompt =
	"You are an AI coding agent. The messages below are one user request and the work you did for it. Output only the summary text, with no preamble.";

export function rowSummaryPrompt(row: string, previous?: string): string {
	const context = previous
		? ["<previous_row>", previous, "</previous_row>", "", "The previous row is context only: use it to understand what the user answers or approves. Summarize only the row below.", ""]
		: [];
	// Only the content rules: the call instruction makes a model without tools write the call as text.
	return [...context, "<row>", row, "</row>", "", rowSummaryContent].join("\n");
}
