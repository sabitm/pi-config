import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { cleanupChoice, deleteOrphans, findOrphans, sessionFileFinder, sessionIdOfFile } from "../src/cleanup.ts";
import { History } from "../src/db.ts";
import { expect } from "./expect.ts";

const old = new Date(Date.now() - 48 * 60 * 60 * 1000);

function withFolders(run: (dir: string, sessions: string, add: (id: string, rows: number, savedPath?: string) => string) => void) {
	const root = mkdtempSync(join(tmpdir(), "opthist-"));
	try {
		const dir = join(root, "dbs");
		const sessions = join(root, "sessions");
		mkdirSync(dir);
		mkdirSync(join(sessions, "proj"), { recursive: true });
		run(dir, sessions, (id, rows, savedPath) => {
			const path = join(dir, `${id}.sqlite`);
			const h = new History(path);
			const entries = Array.from({ length: rows }, (_, i) => ({ type: "message", id: `u${i}`, parentId: i ? `u${i - 1}` : null, message: { role: "user", content: `request ${i}` } }));
			h.sync(entries, rows ? `u${rows - 1}` : null, { session_id: id, cwd: "/work/app", ...(savedPath ? { session_file: savedPath } : {}) });
			h.close();
			utimesSync(path, old, old);
			return path;
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("opthist-cleanup", () => {
	test("finds only databases without a session, and keeps current, recent, and unreadable ones", () => {
		withFolders((dir, sessions, add) => {
			writeFileSync(join(sessions, "proj", "2026_alive.jsonl"), "");
			const saved = join(sessions, "elsewhere.txt");
			writeFileSync(saved, "");
			add("alive", 5);
			add("saved", 5, saved);
			const current = add("current", 5);
			const recent = add("recent", 5);
			utimesSync(recent, new Date(), new Date());
			const small = add("small", 3, join(sessions, "gone.jsonl"));
			const large = add("large", 4);
			writeFileSync(`${large}-wal`, "");
			const broken = join(dir, "broken.sqlite");
			writeFileSync(broken, "not a database");
			utimesSync(broken, old, old);
			writeFileSync(join(dir, "config.json"), "{}");

			const find = () => findOrphans(dir, current, sessionFileFinder(sessions));
			const choice = cleanupChoice(find())!;
			expect(choice.small).toEqual([small]);
			expect(choice.all).toEqual([large, small]);
			expect(choice.title).toContain("2 databases have no session");
			expect(choice.lines.join("\n")).toContain("4 rows  app  request 0");
			expect(choice.lines.join("\n")).toContain("1 databases cannot be read");

			// The session of "large" is used again before the answer.
			utimesSync(large, new Date(), new Date());
			expect(deleteOrphans([...choice.all, current], find)).toContain("deleted 1 databases");
			expect([small, large, current, recent, broken].map(existsSync)).toEqual([false, true, true, true, true]);
			utimesSync(large, old, old);
			deleteOrphans([large], find);
			expect(cleanupChoice(find())).toBeUndefined();
		});
	});

	test("stops when the sessions folder is missing or empty", () => {
		withFolders((_dir, sessions) => {
			expect(() => sessionFileFinder(sessions)).toThrow("No sessions found");
			expect(() => sessionFileFinder(join(sessions, "missing"))).toThrow("No sessions found");
		});
	});
});

describe("sessionIdOfFile", () => {
	test("reads the header, and uses the file name when the file is gone", () => {
		withFolders((dir) => {
			const path = join(dir, "my_session.jsonl");
			writeFileSync(path, `${JSON.stringify({ type: "session", id: "abc" })}\n{"type":"message"}\n`);
			expect(sessionIdOfFile(path)).toBe("abc");
			expect(sessionIdOfFile(join(dir, "2027-01-01T00-00-00-000Z_def.jsonl"))).toBe("def");
		});
	});
});
