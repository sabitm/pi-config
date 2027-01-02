// Builds genuine opthist session databases with the opthist extension's own writer, so scope
// filtering is verified against the real schema and entry text format, not a synthetic copy.
import { mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { History } from "../../opthist/src/db.ts";

export interface FixtureEntry {
	role: string;
	text: string;
	type?: string;
}

export function makeOpthistSession(
	opthistDir: string,
	session: string,
	cwd: string | null,
	entries: FixtureEntry[],
	mtime?: Date,
): string {
	mkdirSync(opthistDir, { recursive: true });
	const path = join(opthistDir, `${session}.sqlite`);
	const history = new History(path);
	const rows = entries.map((entry, index) => ({
		id: `e${index + 1}`,
		parentId: index === 0 ? null : `e${index}`,
		type: entry.type ?? "message",
		timestamp: `2026-12-0${(index % 9) + 1}T10:00:00.000Z`,
		message: { role: entry.role, content: entry.text, ...(entry.role === "toolResult" ? { toolName: "bash" } : {}) },
	}));
	history.sync(rows, rows.length > 0 ? rows[rows.length - 1].id : null, {
		session_id: session,
		...(cwd ? { cwd } : {}),
	});
	history.db.close();
	if (mtime) utimesSync(path, mtime, mtime);
	return path;
}
