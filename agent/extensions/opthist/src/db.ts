// The SQLite history: every session entry, the row summaries, and the views that read the current branch.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { clipMiddle, contextEdits, cutItem, type Entry, entryMessage, entryText, head, type Message, oneLine, openToolName, pageToolName, paginate, type Part, searchDocs, serializeMessage, type ShowItem, userPrefix } from "./render.ts";

export const pageRows = 20;
export const partChars = 20000;
const searchRows = 10;
const searchHits = 3;
const searchRequestChars = 150;
const snippetTokens = 32;
const snippetChars = 300;
const requestChars = 300;
const firstRequestChars = 150;
// Session IDs have the form 01a206fc-c00a-75fe-...: 13 characters keep the first two groups.
const sessionIdChars = 13;
// Subagents and a second Pi process can write the same database.
const busyTimeoutMs = 5000;
const queryMaxRows = 100;
const queryMaxChars = 20000;

// branch: the parent chain of meta.leaf_id. Ordering by seq is chain order only because Pi appends a child after
// its parent, so sync must insert entries in file order.
// rows: one line for each user message on the branch. A row ends just before the next user message. Row 1 also has the
// entries before its user message, so that the tools can reach them.
// request skips the "[User]: " prefix that entryText writes.
// through_seq: the newest message that a summary of auto mode includes.
const schema = `
CREATE TABLE IF NOT EXISTS entries (
	seq INTEGER PRIMARY KEY,
	id TEXT NOT NULL UNIQUE,
	parent_id TEXT,
	type TEXT NOT NULL,
	role TEXT,
	timestamp TEXT,
	text TEXT NOT NULL,
	json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS row_summaries (
	user_entry_id TEXT PRIMARY KEY,
	summary TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT 'model',
	through_seq INTEGER
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

// UNION, not UNION ALL: a parent loop in stored data ends after one round instead of running forever.
// temp: a read-only connection cannot change the stored views, so it reads through temporary ones, which SQLite
// finds first. Databases from before this change still have UNION ALL views.
const viewSql = (temp: boolean) => {
	const kind = temp ? "TEMP VIEW" : "VIEW";
	return {
		branch: `CREATE ${kind} branch AS
WITH RECURSIVE chain(id) AS (
	SELECT value FROM meta WHERE key = 'leaf_id'
	UNION
	SELECT e.parent_id FROM entries e JOIN chain c ON e.id = c.id WHERE e.parent_id IS NOT NULL
)
SELECT e.* FROM entries e JOIN chain c ON e.id = c.id ORDER BY e.seq`,
		rows: `CREATE ${kind} rows AS
WITH b AS (SELECT seq, id, type, role, timestamp, text, LAG(seq) OVER (ORDER BY seq) AS prev_seq FROM branch),
starts AS (
	SELECT seq, id, timestamp, text, ROW_NUMBER() OVER (ORDER BY seq) AS row, LEAD(prev_seq) OVER (ORDER BY seq) AS end_seq
	FROM b WHERE type = 'message' AND role = 'user'
)
SELECT s.row, s.id AS user_entry_id, s.timestamp, CASE s.row WHEN 1 THEN (SELECT MIN(seq) FROM b) ELSE s.seq END AS first_seq,
	COALESCE(s.end_seq, (SELECT MAX(seq) FROM b)) AS last_seq,
	substr(s.text, ${userPrefix.length + 1}, ${requestChars}) AS request, r.summary
FROM starts s LEFT JOIN row_summaries r ON r.user_entry_id = s.id`,
	};
};

const views = (temp: boolean) => Object.values(viewSql(temp)).map((sql) => `${sql};`).join("\n");

// Changed only when needed: a changed view makes every other connection read the schema again.
function updateViews(db: DatabaseSync) {
	const stored = new Map(db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'view'").all().map((row) => [String(row.name), String(row.sql)]));
	if (Object.entries(viewSql(false)).every(([name, sql]) => stored.get(name) === sql)) return;
	db.exec("DROP VIEW IF EXISTS rows; DROP VIEW IF EXISTS branch;");
	db.exec(views(false));
}

// busy_timeout does not cover this statement when two processes create the same database at the same moment.
function useWal(db: DatabaseSync) {
	const end = Date.now() + busyTimeoutMs;
	for (;;) {
		try {
			db.exec("PRAGMA journal_mode = WAL");
			return;
		} catch (error) {
			if (!(error instanceof Error && error.message.includes("locked")) || Date.now() > end) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
}

// Databases created before the through_seq column existed.
function addThroughSeq(db: DatabaseSync) {
	const columns = db.prepare("PRAGMA table_info(row_summaries)").all();
	if (!columns.some((column) => column.name === "through_seq")) db.exec("ALTER TABLE row_summaries ADD COLUMN through_seq INTEGER");
}

const roleOf = (entry: Entry): string | null => {
	if (entry.type === "message") return (entry.message as { role?: string } | undefined)?.role ?? null;
	if (entry.type === "custom_message") return "custom";
	return null;
};

export type SummarySource = "model" | "backfill" | "copied";

// A compaction summary is shown as an item of its row, but it is left out of the text for a row summary: it is about
// older rows.
const compactionMessage = (entry: Entry): Message | undefined => (entry.type === "compaction" ? { role: "compaction", content: String(entry.summary ?? "") } : undefined);

const requiredObjects = ["table:entries", "table:row_summaries", "table:meta", "view:branch", "view:rows"];

// Returns the database path that a session value names, or undefined for the current session.
// A value with "/", a leading "~", or a ".sqlite" end is a path. Otherwise it is a session ID or a unique start of one.
export function resolveSession(value: string | undefined, current: { id: string; path: string }, databaseDir: string, cwd: string): string | undefined {
	const v = value?.trim() ?? "";
	if (!v || v === current.id) return undefined;
	let path: string;
	if (v.includes("/") || v.startsWith("~") || v.endsWith(".sqlite")) {
		path = resolve(cwd, v.startsWith("~") ? join(homedir(), v.slice(1)) : v);
		if (!existsSync(path)) throw new Error(`${path} does not exist.`);
	} else {
		const names = existsSync(databaseDir) ? readdirSync(databaseDir).filter((name) => name.endsWith(".sqlite")) : [];
		const matches = names.includes(`${v}.sqlite`) ? [`${v}.sqlite`] : names.filter((name) => name.startsWith(v));
		if (matches.length === 0) throw new Error(`No opthist database for session "${v}" in ${databaseDir}.`);
		if (matches.length > 1) {
			throw new Error(`Session "${v}" matches several databases: ${matches.map((name) => name.slice(0, -".sqlite".length)).join(", ")}. Give more characters.`);
		}
		path = join(databaseDir, matches[0]);
	}
	return resolve(path) === resolve(current.path) ? undefined : path;
}

// A reader can leave an empty -wal file, which is not a change.
export const changedAt = (path: string): number =>
	Math.max(
		statSync(path).mtimeMs,
		...[`${path}-wal`]
			.filter(existsSync)
			.map((file) => statSync(file))
			.filter((file) => file.size > 0)
			.map((file) => file.mtimeMs),
	);

export interface SessionInfo {
	id: string;
	cwd: string;
	rows: number;
	last: string;
	// The first request on one line, up to the rows view's request length. Undefined when the session has no rows.
	firstRequest?: string;
}

export type SessionOverview = { path: string; current: boolean } & ({ info: SessionInfo; error?: undefined } | { info?: undefined; error: string });

function otherSessionPaths(dir: string, current: History): string[] {
	const currentPath = resolve(current.path);
	return (existsSync(dir) ? readdirSync(dir) : [])
		.filter((name) => name.endsWith(".sqlite"))
		.map((name) => join(dir, name))
		.filter((path) => resolve(path) !== currentPath)
		.map((path) => ({ path, changed: changedAt(path) }))
		.sort((a, b) => b.changed - a.changed)
		.map(({ path }) => path);
}

function otherSession(path: string): SessionOverview {
	try {
		// A -wal file means a running Pi process, or one that stopped without a checkpoint: rows can be in it.
		const other = new History(path, { readOnly: true, immutable: !existsSync(`${path}-wal`) });
		try {
			return { path, current: false, info: other.info() };
		} finally {
			other.close();
		}
	} catch (error) {
		return { path, current: false, error: error instanceof Error ? error.message : String(error) };
	}
}

// The current session first, then the other databases in dir by last change, newest first. It opens every database.
export function sessionOverviews(dir: string, current: History): SessionOverview[] {
	return [{ path: current.path, current: true, info: current.info() }, ...otherSessionPaths(dir, current).map(otherSession)];
}

function overviewLine(overview: SessionOverview): string {
	if (!overview.info) return `${overview.path} | cannot read: ${overview.error}`;
	const { id, cwd, rows, last, firstRequest } = overview.info;
	return [
		`${id}${overview.current ? " (this session)" : ""}`,
		`cwd: ${cwd}`,
		`${rows} rows`,
		`last: ${last || "unknown"}`,
		firstRequest === undefined
			? "no rows"
			: `first request: "${firstRequest.length > firstRequestChars ? `${firstRequest.slice(0, firstRequestChars)}...` : firstRequest}"`,
	].join(" | ");
}

// /opthist-sessions list: a label column, and the first request as the description column.
export function sessionItem(overview: SessionOverview): { label: string; description: string } {
	if (!overview.info) return { label: basename(overview.path).slice(0, sessionIdChars), description: `cannot read: ${overview.error}` };
	const { id, cwd, rows, last, firstRequest } = overview.info;
	return {
		label: `${id.slice(0, sessionIdChars).padEnd(sessionIdChars)}  ${(last || "unknown").padEnd(16)}  ${String(rows).padStart(4)} rows  ${basename(cwd)}${overview.current ? " (this session)" : ""}`,
		description: firstRequest ?? "(no rows)",
	};
}

export function sessionDetails(overview: SessionOverview): string {
	if (!overview.info) return [`Database: ${overview.path}`, `Cannot read: ${overview.error}`].join("\n");
	const { id, cwd, rows, last, firstRequest } = overview.info;
	return [
		`Session: ${id}${overview.current ? " (this session)" : ""}`,
		`Database: ${overview.path}`,
		`cwd: ${cwd}`,
		`Rows: ${rows}`,
		`Last entry: ${last ? `${last} UTC` : "unknown"}`,
		`First request: ${firstRequest ?? "(no rows)"}`,
	].join("\n");
}

// Deletes a database and its -wal and -shm files. Returns the files it deleted.
export function deleteSession(path: string): string[] {
	const files = [path, `${path}-wal`, `${path}-shm`].filter(existsSync);
	for (const file of files) rmSync(file);
	return files;
}

// history_sessions: the current session first, then the other databases in dir by last change, newest first.
// Only the databases on the requested page are opened.
export function listSessions(dir: string, current: History, p = 1): string {
	const others = otherSessionPaths(dir, current);
	const count = others.length + 1;
	const pages = Math.ceil(count / pageRows);
	if (!Number.isInteger(p) || p < 1 || p > pages) throw new Error(`Page ${p} does not exist. Pages: 1 (newest) to ${pages} (oldest).`);
	const start = (p - 1) * pageRows;
	const lines: string[] = [];
	for (let i = start; i < Math.min(count, start + pageRows); i++) {
		lines.push(overviewLine(i === 0 ? { path: current.path, current: true, info: current.info() } : otherSession(others[i - 1])));
	}
	const label = [...(p === 1 ? ["newest"] : []), ...(p === pages ? ["oldest"] : [])].join(" and ");
	const older = p < pages ? `Older sessions: page ${p + 1}.` : "No older sessions.";
	return [
		`Page ${p} of ${pages}${label ? ` (${label})` : ""}: sessions ${start + 1} to ${start + lines.length} of ${count}, this session first, then by last change. ${older}`,
		`Databases: ${join(dir, "<session ID>.sqlite")}. Use a session ID as the session parameter of ${pageToolName} and ${openToolName}.`,
		"",
		...lines,
	].join("\n");
}

const timeOf = (timestamp: unknown) => (typeof timestamp === "string" ? timestamp.slice(0, 16).replace("T", " ") : "");

export class History {
	readonly db: DatabaseSync;
	readonly path: string;
	private known = new Set<string>();

	// readOnly is for another session's database: it may belong to a running Pi process, so it is never changed.
	// immutable is for a database that no process writes: SQLite then creates no -wal and -shm files, but it also
	// ignores an existing -wal file and fails or reads wrong data if the file changes during the read.
	constructor(path: string, options: { readOnly?: boolean; immutable?: boolean } = {}) {
		this.path = path;
		if (options.readOnly) {
			let source: string | URL = path;
			if (options.immutable) {
				source = pathToFileURL(resolve(path));
				source.searchParams.set("immutable", "1");
			}
			this.db = new DatabaseSync(source, { readOnly: true });
			this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
			const found = new Set(this.db.prepare("SELECT type || ':' || name AS object FROM sqlite_master").all().map((row) => String(row.object)));
			if (requiredObjects.some((object) => !found.has(object))) {
				this.db.close();
				throw new Error(`${path} is not an opthist database.`);
			}
			this.db.exec(views(true));
			return;
		}
		this.db = new DatabaseSync(path);
		this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
		// WAL lets sqlite3 read while Pi writes.
		if (path !== ":memory:") useWal(this.db);
		// One transaction, because another Pi process can open the database at the same moment.
		this.db.exec("BEGIN IMMEDIATE");
		this.db.exec(schema);
		// Databases created before the source column existed. Their summaries came from row_summary.
		const columns = this.db.prepare("PRAGMA table_info(row_summaries)").all();
		if (!columns.some((column) => column.name === "source")) this.db.exec("ALTER TABLE row_summaries ADD COLUMN source TEXT NOT NULL DEFAULT 'model'");
		addThroughSeq(this.db);
		updateViews(this.db);
		this.db.exec("COMMIT");
		for (const row of this.db.prepare("SELECT id FROM entries").all()) this.known.add(row.id as string);
	}

	// Entries must come in file order (see the schema comment). Entries already stored are skipped.
	sync(entries: Entry[], leafId: string | null, meta: Record<string, string> = {}) {
		const insert = this.db.prepare("INSERT OR IGNORE INTO entries (id, parent_id, type, role, timestamp, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
		const setMeta = this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
		const added: string[] = [];
		this.db.exec("BEGIN IMMEDIATE");
		try {
			for (const entry of entries) {
				if (this.known.has(entry.id)) continue;
				insert.run(entry.id, entry.parentId ?? null, entry.type, roleOf(entry), entry.timestamp ?? null, entryText(entry), JSON.stringify(entry));
				added.push(entry.id);
			}
			for (const [key, value] of Object.entries({ ...meta, leaf_id: leafId ?? "" })) setMeta.run(key, value);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		for (const id of added) this.known.add(id);
	}

	metaValue(key: string): string | undefined {
		const found = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
		return found ? String(found.value) : undefined;
	}

	setSummary(userEntryId: string, summary: string, source: SummarySource = "model") {
		this.db
			.prepare(
				"INSERT INTO row_summaries (user_entry_id, summary, updated_at, source) VALUES (?, ?, ?, ?) ON CONFLICT(user_entry_id) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at, source = excluded.source",
			)
			.run(userEntryId, summary, new Date().toISOString(), source);
	}

	// A fork has the parent's entries with the same IDs, but not their summaries. A summary this session wrote itself wins.
	copySummaries(parentPath: string) {
		const parent = new History(parentPath, { readOnly: true, immutable: !existsSync(`${parentPath}-wal`) });
		let found: Record<string, unknown>[];
		try {
			found = parent.db.prepare("SELECT user_entry_id, summary FROM row_summaries").all();
		} finally {
			parent.close();
		}
		const own = new Set(this.db.prepare("SELECT user_entry_id FROM row_summaries").all().map((row) => row.user_entry_id));
		for (const row of found) {
			const id = String(row.user_entry_id);
			if (this.known.has(id) && !own.has(id)) this.setSummary(id, String(row.summary), "copied");
		}
	}

	// Rows that auto mode writes after a turn: the newest one, unless another writer did it, and the one before it if it
	// has no summary (its call failed, or the session ended first) or one that ends at another message than the row
	// (it was written while the row still ran, or a rewind cut the row). A row can have several turns, so its own summary of the newest row is written again, also
	// one that a fork copied from its parent.
	autoRows(): { row: number; userEntryId: string }[] {
		return this.db
			.prepare("SELECT r.row, r.user_entry_id, r.last_seq, s.source, s.through_seq FROM rows r LEFT JOIN row_summaries s ON s.user_entry_id = r.user_entry_id ORDER BY r.row DESC LIMIT 2")
			.all()
			.filter((r, i) => {
				if (r.source === null) return true;
				if (i === 0) return r.source === "auto" || r.source === "copied";
				return r.source === "auto" && r.through_seq !== null && Number(r.through_seq) !== this.lastMessageSeq(Number(r.row));
			})
			.map((r) => ({ row: Number(r.row), userEntryId: String(r.user_entry_id) }));
	}

	// Pi writes a changed system prompt before the next user message, so it would count as the end of the row before.
	lastMessageSeq(row: number): number | undefined {
		const found = this.db.prepare("SELECT MAX(b.seq) AS seq FROM rows r JOIN branch b ON b.seq BETWEEN r.first_seq AND r.last_seq WHERE r.row = ? AND b.type = 'message' AND b.role IS NOT 'system'").get(row);
		return found?.seq == null ? undefined : Number(found.seq);
	}

	// Replaces only a summary that auto mode wrote or that a fork copied. throughSeq is the lastMessageSeq from when the
	// row was read for the summary.
	setAutoSummary(userEntryId: string, summary: string, throughSeq?: number): boolean {
		const result = this.db
			.prepare(
				"INSERT INTO row_summaries (user_entry_id, summary, updated_at, source, through_seq) VALUES (?, ?, ?, 'auto', ?) ON CONFLICT(user_entry_id) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at, source = excluded.source, through_seq = excluded.through_seq WHERE source IN ('auto', 'copied')",
			)
			.run(userEntryId, summary, new Date().toISOString(), throughSeq ?? null);
		return Number(result.changes) > 0;
	}

	// Newest first. The newest row is left out: the main model writes its summary when it answers.
	rowsWithoutSummary(): { row: number; userEntryId: string }[] {
		return this.db
			.prepare("SELECT row, user_entry_id FROM rows WHERE summary IS NULL AND row < (SELECT MAX(row) FROM rows) ORDER BY row DESC")
			.all()
			.map((r) => ({ row: Number(r.row), userEntryId: String(r.user_entry_id) }));
	}

	// The first line of results from another session's database, so the reader knows which session it is.
	sessionLine(): string {
		const meta = new Map(this.db.prepare("SELECT key, value FROM meta").all().map((row) => [String(row.key), String(row.value)]));
		return `Session ${meta.get("session_id") ?? this.path} (cwd: ${meta.get("cwd") ?? "unknown"})`;
	}

	info(): SessionInfo {
		const meta = new Map(this.db.prepare("SELECT key, value FROM meta").all().map((row) => [String(row.key), String(row.value)]));
		const last = this.db.prepare("SELECT MAX(timestamp) AS t FROM entries").get()?.t;
		const first = this.db.prepare("SELECT request FROM rows WHERE row = 1").get();
		return {
			id: meta.get("session_id") ?? this.path,
			cwd: meta.get("cwd") ?? "unknown",
			rows: this.rowCount(),
			last: timeOf(last),
			firstRequest: first ? oneLine(String(first.request ?? "")) : undefined,
		};
	}

	rowCount(): number {
		return Number(this.db.prepare("SELECT COUNT(*) AS n FROM rows").get()!.n);
	}

	rowOf(userEntryId: string): number | undefined {
		const found = this.db.prepare("SELECT row FROM rows WHERE user_entry_id = ?").get(userEntryId);
		return found ? Number(found.row) : undefined;
	}

	// Page 1 holds the newest rows, so page contents move when a row is added. Row numbers do not move.
	page(p = 1): string {
		const count = this.rowCount();
		if (count === 0) return "The history has no rows yet.";
		const pages = Math.ceil(count / pageRows);
		if (!Number.isInteger(p) || p < 1 || p > pages) throw new Error(`Page ${p} does not exist. Pages: 1 (newest) to ${pages} (oldest).`);
		const hi = count - (p - 1) * pageRows;
		const lo = Math.max(1, hi - pageRows + 1);
		const rows = this.db
			.prepare(
				`SELECT r.row, r.timestamp, r.request, r.summary, length(e.text) - ${userPrefix.length} > ${requestChars} AS clipped
				FROM rows r JOIN entries e ON e.id = r.user_entry_id WHERE r.row BETWEEN ? AND ? ORDER BY r.row DESC`,
			)
			.all(lo, hi);
		const label = [...(p === 1 ? ["newest"] : []), ...(p === pages ? ["oldest"] : [])].join(" and ");
		const older = p < pages ? `Older rows: page ${p + 1}.` : "No older rows.";
		return [
			`Page ${p} of ${pages}${label ? ` (${label})` : ""}: rows #${hi} to #${lo}, newest first. ${older} Use ${openToolName} with a row number for its raw messages.`,
			...rows.map((row) =>
				[
					`#${row.row} (${timeOf(row.timestamp)})`,
					`Request: ${oneLine(String(row.request ?? ""))}${row.clipped ? "..." : ""}`,
					`Summary: ${row.summary ? oneLine(String(row.summary)) : "(no summary)"}`,
				].join("\n"),
			),
		].join("\n\n");
	}

	private messagesOf(row: number): Message[] {
		const found = this.db.prepare("SELECT first_seq, last_seq FROM rows WHERE row = ?").get(row);
		if (!found) throw new Error(`Row #${row} does not exist. Rows: #1 to #${this.rowCount()}. Use ${pageToolName} to see them.`);
		const parse = (rows: Record<string, unknown>[]) => rows.map((r) => JSON.parse(String(r.json)) as Entry);
		const edits = contextEdits(parse(this.db.prepare("SELECT json FROM branch WHERE type = 'context_edit'").all()));
		return parse(this.db.prepare("SELECT json FROM branch WHERE seq BETWEEN ? AND ?").all(found.first_seq, found.last_seq))
			.map((entry) => compactionMessage(entry) ?? entryMessage(entry, edits))
			.filter((message) => message !== undefined);
	}

	private rowMessages(row: number, toolResultMax?: number, showItem?: ShowItem): string {
		return this.messagesOf(row)
			.filter((message) => showItem || message.role !== "compaction")
			.map((message) => serializeMessage(message, toolResultMax, showItem))
			.filter(Boolean)
			.join("\n\n");
	}

	// For a backfill summary: the request of the row before, and the last assistant text in it, which is often the plan
	// or question that this row answers. Each is cut in the middle to maxChars.
	previousRow(row: number, maxChars: number): string | undefined {
		if (row <= 1) return undefined;
		const messages = this.messagesOf(row - 1);
		const user = messages.find((message) => message.role === "user");
		const answer = messages
			.filter((message) => message.role === "assistant" && Array.isArray(message.content))
			.map((message) => serializeMessage({ ...message, content: (message.content as Part[]).filter((part) => part.type === "text") }))
			.findLast(Boolean);
		return [user ? serializeMessage(user) : "", answer ?? ""].filter(Boolean).map((text) => clipMiddle(text, maxChars)).join("\n\n");
	}


	// The best rows for a query, by keyword rank (FTS5 bm25). Any word can match, so a row does not need all of them.
	// The index is built in memory for each call: a read-only database cannot store one.
	search(query: string, skipNewest = false): string {
		const terms = [...query.matchAll(/"([^"]+)"|[^\s"]+/g)].map((match) => match[1] ?? match[0]).filter((term) => /[\p{L}\p{N}]/u.test(term));
		if (terms.length === 0) throw new Error("The query has no words.");
		const rows = this.db.prepare("SELECT row, timestamp, first_seq, last_seq, request, summary FROM rows ORDER BY row").all();
		const skipped = skipNewest ? rows.pop() : undefined;
		const note = skipped ? ` The newest row #${skipped.row} is not searched. Use ${openToolName} to read it.` : "";
		const entries = this.db.prepare("SELECT seq, json FROM branch").all();
		const edits = contextEdits(this.db.prepare("SELECT json FROM branch WHERE type = 'context_edit'").all().map((r) => JSON.parse(String(r.json)) as Entry));
		const index = new DatabaseSync(":memory:");
		try {
			index.exec("CREATE VIRTUAL TABLE docs USING fts5(text, kind UNINDEXED, item UNINDEXED, row UNINDEXED, tokenize = 'porter unicode61'); BEGIN");
			const insert = index.prepare("INSERT INTO docs (text, kind, item, row) VALUES (?, ?, ?, ?)");
			let at = 0;
			for (const row of rows) {
				if (row.summary) insert.run(String(row.summary), "Summary", null, row.row);
				let nextItem = 1;
				while (at < entries.length && Number(entries[at].seq) < Number(row.first_seq)) at++;
				for (; at < entries.length && Number(entries[at].seq) <= Number(row.last_seq); at++) {
					const entry = JSON.parse(String(entries[at].json)) as Entry;
					const message = compactionMessage(entry) ?? entryMessage(entry, edits);
					if (!message) continue;
					const found = searchDocs(message, nextItem);
					nextItem = found.nextItem;
					for (const doc of found.docs) insert.run(doc.text, doc.kind, doc.item, row.row);
				}
			}
			index.exec("COMMIT");
			const match = terms.map((term) => `"${term}"`).join(" OR ");
			const total = Number(index.prepare("SELECT COUNT(DISTINCT row) AS n FROM docs WHERE docs MATCH ?").get(match)!.n);
			if (total === 0) return `No row matches. Try other words, for example synonyms. Parts of words do not match.${note}`;
			const hits = new Map<number, string[]>();
			for (const hit of index.prepare(`SELECT row, kind, item, snippet(docs, 0, '', '', '...', ${snippetTokens}) AS part FROM docs WHERE docs MATCH ? ORDER BY rank`).iterate(match)) {
				const row = Number(hit.row);
				const lines = hits.get(row) ?? [];
				if (lines.length === 0) {
					if (hits.size === searchRows) continue;
					hits.set(row, lines);
				}
				if (lines.length < searchHits) lines.push(`  ${hit.item === null ? "" : `item ${hit.item}, `}${hit.kind}: ${head(oneLine(String(hit.part)), snippetChars)}`);
				if (hits.size === searchRows && [...hits.values()].every((found) => found.length === searchHits)) break;
			}
			const byRow = new Map(rows.map((row) => [Number(row.row), row]));
			return [
				`${total} rows have at least one of the words${total > hits.size ? `, best ${hits.size} shown` : ""}, best first. Use ${openToolName} with row, and with item when a line has one, for the full text.${note}`,
				...[...hits].map(([row, lines]) => {
					const { timestamp, request } = byRow.get(row)!;
					return [`#${row} (${timeOf(timestamp)}) Request: ${head(oneLine(String(request ?? "")), searchRequestChars)}`, ...lines].join("\n");
				}),
			].join("\n\n");
		} finally {
			index.close();
		}
	}

	// Long items are cut. item shows one of them in full. The numbers follow the order in the row.
	open(row: number, part = 1, item?: number): string {
		const items: string[] = [];
		const text = this.rowMessages(row, undefined, (label, full) => {
			items.push(`${label}${full}`);
			return cutItem(full, items.length);
		});
		if (item !== undefined && (!Number.isInteger(item) || item < 1 || item > items.length)) throw new Error(`#${row} has ${items.length} items.`);
		const name = item === undefined ? `#${row}` : `#${row} item ${item}`;
		const parts = paginate(item === undefined ? text : items[item - 1], partChars);
		if (!Number.isInteger(part) || part < 1 || part > parts.length) throw new Error(`${name} has ${parts.length} parts.`);
		const more = part < parts.length ? ` Call ${openToolName} with ${item === undefined ? "" : `item ${item} and `}part ${part + 1} for more.` : "";
		return `${name} ${item === undefined ? "raw messages" : `of ${items.length}`}, part ${part} of ${parts.length}.${more}\n\n${parts[part - 1]}`;
	}

	// Input for a backfill summary: tool results cut to toolResultMax, the whole row cut in the middle to maxChars.
	rowText(row: number, toolResultMax: number, maxChars: number): string {
		return clipMiddle(this.rowMessages(row, toolResultMax), maxChars);
	}

	// For the eval's sql tool. Call readOnly first, so a query cannot change the database.
	query(sql: string): string {
		const rows = this.db.prepare(sql).all();
		const lines: string[] = [];
		let used = 0;
		for (const row of rows.slice(0, queryMaxRows)) {
			const line = JSON.stringify(row);
			if (lines.length > 0 && used + line.length > queryMaxChars) break;
			lines.push(line);
			used += line.length;
		}
		const rest = rows.length - lines.length;
		return [`${rows.length} rows.`, ...lines, ...(rest > 0 ? [`${rest} more rows are not shown. Use LIMIT, WHERE, or substr().`] : [])].join("\n");
	}

	readOnly() {
		this.db.exec("PRAGMA query_only = ON");
	}

	close() {
		this.db.close();
	}
}
