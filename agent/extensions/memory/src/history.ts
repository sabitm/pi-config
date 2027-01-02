// Past-conversation search over the opthist databases. Each opthist database holds one session in an
// entries table (type, role, timestamp, text) and a meta table with the session cwd. Databases open
// read-only and close in the same call. A missing opthist directory, a file that is not an opthist
// database, and a locked file each yield no hits for that file instead of an error, so memory_search
// still works without opthist.
//
// Scope rule: with a scope root, only sessions whose recorded cwd is inside that checkout take part.
// A session with an unknown cwd takes part in no scope. Only user and assistant message entries are
// read. Tool results and other entry types never enter an excerpt, and excerpts pass through secret
// redaction before they reach a prompt.
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { queryTerms } from "./db.ts";
import { cwdInScope } from "./scope.ts";
import { redactSecrets } from "./secrets.ts";

export interface HistoryHit {
	session: string;
	entryId: string;
	timestamp: string | null;
	excerpt: string;
	score: number;
}

const maxDatabases = 20;
const excerptChars = 240;

function excerptAround(text: string, terms: string[]): { excerpt: string; score: number } | null {
	const lower = text.toLowerCase();
	let score = 0;
	let firstAt = -1;
	for (const term of terms) {
		let at = lower.indexOf(term);
		if (at === -1) continue;
		if (firstAt === -1 || at < firstAt) firstAt = at;
		while (at !== -1) {
			score++;
			at = lower.indexOf(term, at + term.length);
		}
	}
	if (score === 0 || firstAt === -1) return null;
	const start = Math.max(0, firstAt - Math.floor(excerptChars / 3));
	const slice = text.replace(/\s+/g, " ").slice(start, start + excerptChars).trim();
	return { excerpt: redactSecrets(`${start > 0 ? "..." : ""}${slice}${start + excerptChars < text.length ? "..." : ""}`), score };
}

// The recorded cwd of one opthist session, or null when the database has no meta table, no cwd
// value, or cannot be read. Null means unknown, and unknown belongs to no scope.
export function sessionCwd(path: string): string | null {
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").all();
		if (tables.length === 0) return null;
		const row = db.prepare("SELECT value FROM meta WHERE key = 'cwd'").get();
		const value = row?.value == null ? "" : String(row.value).trim();
		return value === "" ? null : value;
	} catch {
		return null;
	} finally {
		try {
			db?.close();
		} catch {
			// A read-only close failure leaves no state behind.
		}
	}
}

// True when the entries table can prove which rows are user and assistant messages. A database
// without type and role columns cannot prove that, so its rows stay out of every excerpt.
function hasMessageColumns(db: DatabaseSync): boolean {
	const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entries'").all();
	if (tables.length === 0) return false;
	const columns = db.prepare("PRAGMA table_info(entries)").all().map((row) => String(row.name));
	return columns.includes("text") && columns.includes("type") && columns.includes("role");
}

const messageFilter = "type = 'message' AND role IN ('user', 'assistant')";

function searchDatabase(path: string, terms: string[], limit: number): HistoryHit[] {
	const session = basename(path).replace(/\.sqlite$/, "");
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		if (!hasMessageColumns(db)) return [];
		const columns = db.prepare("PRAGMA table_info(entries)").all().map((row) => String(row.name));
		const hits: HistoryHit[] = [];
		// One LIKE per term keeps the candidate set small. Scoring and excerpting run in code.
		const like = terms.map(() => "text LIKE ? ESCAPE '\\'").join(" OR ");
		const params = terms.map((term) => `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
		const idColumn = columns.includes("id") ? "id" : "rowid AS id";
		const timeColumn = columns.includes("timestamp") ? "timestamp" : "NULL AS timestamp";
		for (const row of db.prepare(`SELECT ${idColumn}, ${timeColumn}, text FROM entries WHERE ${messageFilter} AND (${like})`).all(...params)) {
			const found = excerptAround(String(row.text), terms);
			if (found) hits.push({ session, entryId: String(row.id), timestamp: row.timestamp == null ? null : String(row.timestamp), ...found });
		}
		return hits.sort((a, b) => b.score - a.score).slice(0, limit);
	} catch {
		return [];
	} finally {
		try {
			db?.close();
		} catch {
			// A read-only close failure leaves no state behind.
		}
	}
}

// Searches the newest opthist databases for all queries and returns the best hits, deduplicated by
// session and entry. With a scope root, only sessions recorded inside that checkout are searched.
// A null scope root is global mode and searches every session. The current session database is
// included: its entries hold the same text the session file holds, and a hit names its session so
// the reader can tell it apart.
export function searchHistory(opthistDir: string, queries: string[], maxResults: number, scopeRoot: string | null = null): HistoryHit[] {
	if (!existsSync(opthistDir)) return [];
	const terms = [...new Set(queries.flatMap((query) => queryTerms(query)))];
	if (terms.length === 0) return [];
	const files = readdirSync(opthistDir)
		.filter((name) => name.endsWith(".sqlite"))
		.map((name) => join(opthistDir, name))
		.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
		.filter((path) => scopeRoot === null || cwdInScope(sessionCwd(path), scopeRoot))
		.slice(0, maxDatabases);
	const byKey = new Map<string, HistoryHit>();
	for (const file of files) {
		for (const hit of searchDatabase(file, terms, maxResults)) {
			const key = `${hit.session}:${hit.entryId}`;
			const existing = byKey.get(key);
			if (!existing || hit.score > existing.score) byKey.set(key, hit);
		}
	}
	return [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, maxResults);
}

export interface SessionInfo {
	session: string;
	path: string;
	mtimeMs: number;
	cwd: string | null;
}

// Every opthist session database, newest first, with its recorded cwd. A missing directory yields
// an empty list.
export function listSessions(opthistDir: string): SessionInfo[] {
	if (!existsSync(opthistDir)) return [];
	return readdirSync(opthistDir)
		.filter((name) => name.endsWith(".sqlite"))
		.map((name) => {
			const path = join(opthistDir, name);
			return { session: name.replace(/\.sqlite$/, ""), path, mtimeMs: statSync(path).mtimeMs, cwd: sessionCwd(path) };
		})
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const maxEntryChars = 2000;

// The user and assistant text of one session, oldest entry first, capped to the newest maxChars
// characters, with secrets redacted. Each entry is capped on its own so one long message cannot
// crowd out the conversation. A file that is not an opthist database, or a session with no user or
// assistant text, yields null.
export function readSessionText(path: string, maxChars: number): string | null {
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		if (!hasMessageColumns(db)) return null;
		const columns = db.prepare("PRAGMA table_info(entries)").all().map((row) => String(row.name));
		const order = columns.includes("seq") ? "seq" : columns.includes("timestamp") ? "timestamp" : "rowid";
		const parts: string[] = [];
		for (const row of db.prepare(`SELECT text FROM entries WHERE ${messageFilter} ORDER BY ${order}`).all()) {
			const text = String(row.text ?? "").trim();
			if (text) parts.push(text.length > maxEntryChars ? `${text.slice(0, maxEntryChars)}...` : text);
		}
		if (parts.length === 0) return null;
		const joined = redactSecrets(parts.join("\n\n"));
		return joined.length > maxChars ? `...${joined.slice(joined.length - maxChars)}` : joined;
	} catch {
		return null;
	} finally {
		try {
			db?.close();
		} catch {
			// A read-only close failure leaves no state behind.
		}
	}
}

// The full user and assistant text of one session by session ID, for source-quote verification.
// Null when the session database does not exist or holds no such text. The text is not redacted:
// verification compares against what the session actually said, and the result never leaves the
// process except as a verified or unverified label.
export function sessionTextById(opthistDir: string, sessionId: string): string | null {
	if (!sessionId || sessionId.includes("/") || sessionId.includes("\\")) return null;
	const path = join(opthistDir, `${sessionId}.sqlite`);
	if (!existsSync(path)) return null;
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		if (!hasMessageColumns(db)) return null;
		const parts: string[] = [];
		for (const row of db.prepare(`SELECT text FROM entries WHERE ${messageFilter}`).all()) {
			const text = String(row.text ?? "").trim();
			if (text) parts.push(text);
		}
		return parts.length > 0 ? parts.join("\n\n") : null;
	} catch {
		return null;
	} finally {
		try {
			db?.close();
		} catch {
			// A read-only close failure leaves no state behind.
		}
	}
}
