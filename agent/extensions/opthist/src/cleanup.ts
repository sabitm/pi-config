// /opthist-cleanup: databases whose original session no longer exists.
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { changedAt, deleteSession, History, type SessionInfo } from "./db.ts";

const smallRows = 3;
const largeShown = 15;
const headerBytes = 64 * 1024;
// A database that changed lately can belong to a running session.
const recentMs = 24 * 60 * 60 * 1000;

export type SessionExists = (id: string, savedPath: string | undefined) => boolean;

// Session files are named <time>_<ID>.jsonl. The saved path covers sessions outside sessionsDir; databases from before
// it was saved do not have one.
export function sessionFileFinder(sessionsDir: string): SessionExists {
	const ids = new Set<string>();
	for (const name of existsSync(sessionsDir) ? readdirSync(sessionsDir, { recursive: true, encoding: "utf8" }) : []) {
		if (!name.endsWith(".jsonl")) continue;
		const base = basename(name, ".jsonl");
		ids.add(base).add(base.slice(base.indexOf("_") + 1));
	}
	if (ids.size === 0) throw new Error(`No sessions found in ${sessionsDir}. Nothing was deleted.`);
	return (id, savedPath) => ids.has(id) || (savedPath !== undefined && existsSync(savedPath));
}

// The header is the first line. A session opened from a file with another name keeps that name, so the name is only used
// when the file is gone or not readable.
export function sessionIdOfFile(path: string): string {
	try {
		const buffer = Buffer.alloc(headerBytes);
		const fd = openSync(path, "r");
		let length: number;
		try {
			length = readSync(fd, buffer, 0, headerBytes, 0);
		} finally {
			closeSync(fd);
		}
		const header = JSON.parse(buffer.toString("utf8", 0, length).split("\n", 1)[0]);
		if (typeof header.id === "string") return header.id;
	} catch {
		// The name is used.
	}
	return basename(path, ".jsonl").replace(/^[^_]*_/, "");
}

export interface Orphan {
	path: string;
	bytes: number;
	info: SessionInfo;
}

const size = (path: string) => [path, `${path}-wal`, `${path}-shm`].filter(existsSync).reduce((total, file) => total + statSync(file).size, 0);

export function findOrphans(databaseDir: string, currentPath: string, sessionExists: SessionExists, now = Date.now()): { orphans: Orphan[]; unreadable: number } {
	const orphans: Orphan[] = [];
	let unreadable = 0;
	for (const name of existsSync(databaseDir) ? readdirSync(databaseDir) : []) {
		const path = join(databaseDir, name);
		if (!name.endsWith(".sqlite") || resolve(path) === resolve(currentPath) || now - changedAt(path) < recentMs) continue;
		try {
			const history = new History(path, { readOnly: true, immutable: !existsSync(`${path}-wal`) });
			try {
				const id = basename(path, ".sqlite");
				if (!sessionExists(id, history.metaValue("session_file"))) orphans.push({ path, bytes: size(path), info: { ...history.info(), id } });
			} finally {
				history.close();
			}
		} catch {
			unreadable++;
		}
	}
	return { orphans: orphans.sort((a, b) => b.info.rows - a.info.rows), unreadable };
}

const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

// Undefined when there is nothing to delete.
export function cleanupChoice({ orphans, unreadable }: ReturnType<typeof findOrphans>): { title: string; lines: string[]; small: string[]; all: string[] } | undefined {
	if (orphans.length === 0) return undefined;
	const small = orphans.filter(({ info }) => info.rows <= smallRows);
	const large = orphans.filter(({ info }) => info.rows > smallRows);
	return {
		title: `${orphans.length} databases have no session (${megabytes(orphans.reduce((total, { bytes }) => total + bytes, 0))}). Deleted databases cannot be restored.`,
		lines: [
			`${small.length} small: ${smallRows} rows or fewer`,
			`${large.length} large: more than ${smallRows} rows`,
			...large
				.slice(0, largeShown)
				.map(({ info }) => `  ${info.id.slice(0, 13)}  ${info.last.slice(0, 10)}  ${String(info.rows).padStart(4)} rows  ${basename(info.cwd)}  ${info.firstRequest ?? ""}`),
			...(large.length > largeShown ? [`  and ${large.length - largeShown} more large ones`] : []),
			...(unreadable > 0 ? [`${unreadable} databases cannot be read. They are kept.`] : []),
		],
		small: small.map(({ path }) => path),
		all: orphans.map(({ path }) => path),
	};
}

// Finds the orphans again, so a session that came back or started since the question keeps its database.
export function deleteOrphans(paths: string[], find: () => ReturnType<typeof findOrphans>): string {
	const chosen = new Set(paths);
	let deleted = 0;
	let bytes = 0;
	for (const orphan of find().orphans) {
		if (!chosen.has(orphan.path)) continue;
		deleteSession(orphan.path);
		deleted++;
		bytes += orphan.bytes;
	}
	const kept = chosen.size - deleted;
	return `deleted ${deleted} databases, ${megabytes(bytes)}.${kept > 0 ? ` Kept ${kept} that changed.` : ""}`;
}
