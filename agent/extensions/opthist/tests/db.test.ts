import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { deleteSession, History, listSessions, resolveSession, sessionDetails, sessionItem, sessionOverviews } from "../src/db.ts";
import type { Entry } from "../src/render.ts";
import { expect } from "./expect.ts";

const message = (id: string, parentId: string | null, role: string, content: unknown, extra = {}): Entry => ({
	type: "message",
	id,
	parentId,
	timestamp: "2026-11-20T10:00:00.000Z",
	message: { role, content, ...extra },
});
const text = (value: string) => [{ type: "text", text: value }];

// Active branch: u1 a1 t1 u2 a2 e1 u3. x1 is an abandoned branch after a1. e1 edits a2.
function entries(): Entry[] {
	return [
		message("u1", null, "user", "first request"),
		message("a1", "u1", "assistant", [...text("looking"), { type: "toolCall", name: "history_page", arguments: {} }]),
		message("t1", "a1", "toolResult", text("old rows"), { toolName: "history_page" }),
		message("x1", "a1", "user", "other branch"),
		message("u2", "t1", "user", "second request"),
		message("a2", "u2", "assistant", text("original answer")),
		{ type: "context_edit", id: "e1", parentId: "a2", targetId: "a2", replacement: { content: text("edited answer") } },
		message("u3", "e1", "user", "third request"),
	];
}

function history(leaf = "u3"): History {
	const result = new History(":memory:");
	result.sync(entries(), leaf);
	return result;
}

describe("sync", () => {
	test("skips entries that are already stored", () => {
		const h = history();
		h.sync(entries(), "u3");
		expect(Number(h.db.prepare("SELECT COUNT(*) AS n FROM entries").get()!.n)).toBe(8);
	});

	test("keeps entries after reopening a database file", () => {
		const dir = mkdtempSync(join(tmpdir(), "opthist-"));
		try {
			const path = join(dir, "h.sqlite");
			const first = new History(path);
			first.sync(entries(), "u3");
			first.close();
			const second = new History(path);
			second.sync(entries(), "u3");
			expect(second.rowCount()).toBe(3);
			expect(Number(second.db.prepare("SELECT COUNT(*) AS n FROM entries").get()!.n)).toBe(8);
			second.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("rows", () => {
	test("has one row for each user message on the current branch", () => {
		const rows = history().db.prepare("SELECT row, user_entry_id, first_seq, last_seq, request FROM rows").all();
		expect(rows.map((r) => [r.row, r.user_entry_id, r.request])).toEqual([
			[1, "u1", "first request"],
			[2, "u2", "second request"],
			[3, "u3", "third request"],
		]);
		const seqOf = (id: string) => history().db.prepare("SELECT seq FROM entries WHERE id = ?").get(id)!.seq;
		expect(rows.map((r) => [r.first_seq, r.last_seq])).toEqual([
			[seqOf("u1"), seqOf("t1")],
			[seqOf("u2"), seqOf("e1")],
			[seqOf("u3"), seqOf("u3")],
		]);
	});

	test("follows the leaf to another branch", () => {
		const rows = history("x1").db.prepare("SELECT user_entry_id FROM rows").all();
		expect(rows.map((r) => r.user_entry_id)).toEqual(["u1", "x1"]);
	});
});

describe("page", () => {
	test("shows summaries and marks rows without one", () => {
		const h = history();
		h.setSummary("u1", "did the first thing");
		h.setSummary("u1", "did the first thing, version 2");
		const page = h.page();
		expect(page).toContain("Page 1 of 1 (newest and oldest): rows #3 to #1, newest first. No older rows.");
		expect(page).toContain("#1 (2026-11-20 10:00)\nRequest: first request\nSummary: did the first thing, version 2");
		expect(page).toContain("#2 (2026-11-20 10:00)\nRequest: second request\nSummary: (no summary)");
		expect(h.rowOf("u2")).toBe(2);
	});

	test("splits rows into pages of 20, with page 1 the newest, and shows page 1 by default", () => {
		const h = new History(":memory:");
		const list: Entry[] = [];
		for (let i = 1; i <= 45; i++) list.push(message(`u${i}`, i === 1 ? null : `u${i - 1}`, "user", i === 45 ? "x".repeat(400) : `request ${i}`));
		h.sync(list, "u45");
		const first = h.page();
		expect(first).toContain("Page 1 of 3 (newest): rows #45 to #26, newest first. Older rows: page 2.");
		expect(first).toContain(`Request: ${"x".repeat(300)}...`);
		expect(first.indexOf("\n#45 (") < first.indexOf("\n#26 (")).toBe(true);
		expect(first).not.toContain("\n#25 (");
		expect(h.page(2)).toContain("Page 2 of 3: rows #25 to #6, newest first. Older rows: page 3.");
		expect(h.page(3)).toContain("Page 3 of 3 (oldest): rows #5 to #1, newest first. No older rows.");
		expect(() => h.page(4)).toThrow("Pages: 1 (newest) to 3 (oldest).");
	});
});

describe("open", () => {
	test("applies context edits and leaves out history output", () => {
		const h = history();
		expect(h.open(2)).toBe("#2 raw messages, part 1 of 1.\n\n[User]: second request\n\n[Assistant]: edited answer");
		expect(h.open(1)).toContain("[Tool result history_page]: [history output omitted]");
		expect(() => h.open(9)).toThrow("Row #9 does not exist. Rows: #1 to #3.");
	});

	test("splits a large row into parts", () => {
		const h = new History(":memory:");
		h.sync([message("u1", null, "user", "go"), message("a1", "u1", "assistant", text("y".repeat(50000)))], "a1");
		expect(h.open(1)).toContain("part 1 of 3. Call history_open with part 2 for more.");
		expect(() => h.open(1, 4)).toThrow("#1 has 3 parts.");
	});

	test("cuts long tool calls and results, and shows one of them in full with item", () => {
		const h = new History(":memory:");
		const call = (value: string) => ({ type: "toolCall", name: "tool", arguments: { value } });
		const result = `start${"r".repeat(24990)}total`;
		h.sync(
			[
				message("u1", null, "user", "q".repeat(3000)),
				message("a1", "u1", "assistant", [...text("w".repeat(3000)), call("short"), call("v".repeat(2000))]),
				message("t1", "a1", "toolResult", text("k".repeat(1000)), { toolName: "tool" }),
				message("t2", "t1", "toolResult", text(result), { toolName: "tool" }),
				{ type: "message", id: "b1", parentId: "t2", message: { role: "bashExecution", command: "ls", output: "o".repeat(1001) } },
			],
			"b1",
		);
		const shown = h.open(1);
		expect(shown).toContain("q".repeat(3000));
		expect(shown).toContain("w".repeat(3000));
		expect(shown).toContain('tool({"value":"short"}); tool({"value":"vvv');
		expect(shown).toContain("[... 1,012 characters cut. Use item 2 to see all ...]");
		expect(shown).toContain(`[Tool result tool]: ${"k".repeat(1000)}\n\n`);
		expect(shown).toContain(`${"r".repeat(495)}\n[... 24,000 characters cut. Use item 4 to see all ...]\n${"r".repeat(495)}total`);
		expect(h.open(1, 1, 2)).toBe(`#1 item 2 of 5, part 1 of 1.\n\n[Tool call tool]: {"value":"${"v".repeat(2000)}"}`);
		expect(h.open(1, 1, 4)).toContain("#1 item 4 of 5, part 1 of 2. Call history_open with item 4 and part 2 for more.\n\n[Tool result tool]: start");
		expect(h.open(1, 2, 4)).toContain("rtotal");
		expect(() => h.open(1, 3, 4)).toThrow("#1 item 4 has 2 parts.");
		expect(() => h.open(1, 1, 9)).toThrow("#1 has 5 items.");
		expect(shown).toContain(`[User bash]: ls\n${"o".repeat(500)}\n[... 1 characters cut. Use item 5 to see all ...]`);
		expect(h.open(1, 1, 5)).toBe(`#1 item 5 of 5, part 1 of 1.\n\n[User bash]: ls\n${"o".repeat(1001)}`);
	});
});

describe("query", () => {
	test("returns rows as JSON lines and refuses writes after readOnly", () => {
		const h = history();
		h.readOnly();
		expect(h.query("SELECT row, request FROM rows WHERE row = 2")).toBe('1 rows.\n{"row":2,"request":"second request"}');
		expect(() => h.query("DELETE FROM entries")).toThrow("readonly");
	});
});

describe("backfill support", () => {
	test("rowsWithoutSummary lists rows newest first and skips the newest row and summarized rows", () => {
		const h = history();
		expect(h.rowsWithoutSummary()).toEqual([
			{ row: 2, userEntryId: "u2" },
			{ row: 1, userEntryId: "u1" },
		]);
		h.setSummary("u2", "done", "backfill");
		expect(h.rowsWithoutSummary()).toEqual([{ row: 1, userEntryId: "u1" }]);
		expect(h.db.prepare("SELECT source FROM row_summaries WHERE user_entry_id = 'u2'").get()!.source).toBe("backfill");
	});

	test("rowText applies context edits, cuts tool results and long rows, and leaves out history output", () => {
		const h = new History(":memory:");
		h.sync(
			[
				message("u1", null, "user", "go"),
				message("t1", "u1", "toolResult", text("z".repeat(50)), { toolName: "bash" }),
				message("t2", "t1", "toolResult", text("rows"), { toolName: "history_open" }),
				message("a1", "t2", "assistant", text("original")),
				{ type: "context_edit", id: "e1", parentId: "a1", targetId: "a1", replacement: { content: text("edited") } },
			],
			"e1",
		);
		expect(h.rowText(1, 10, 1000)).toBe(
			`[User]: go\n\n[Tool result bash]: ${"z".repeat(10)}\n[... 40 more characters]\n\n[Tool result history_open]: [history output omitted]\n\n[Assistant]: edited`,
		);
		expect(h.rowText(1, 10, 20)).toBe("[User]: go\n[...]\nt]: edited");
	});

	test("adds the source column to a database that has none, and keeps old summaries as model", () => {
		const dir = mkdtempSync(join(tmpdir(), "opthist-"));
		try {
			const path = join(dir, "old.sqlite");
			const old = new DatabaseSync(path);
			old.exec("CREATE TABLE row_summaries (user_entry_id TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at TEXT NOT NULL)");
			old.exec("INSERT INTO row_summaries VALUES ('u1', 'old summary', 't')");
			old.close();
			const h = new History(path);
			expect(h.db.prepare("SELECT source FROM row_summaries WHERE user_entry_id = 'u1'").get()!.source).toBe("model");
			h.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("other sessions", () => {
	const withDir = (run: (dir: string) => void) => {
		const dir = mkdtempSync(join(tmpdir(), "opthist-"));
		try {
			run(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	test("resolveSession finds a full ID, a unique start, and paths, and treats the current session as empty", () => {
		withDir((dir) => {
			for (const name of ["01a1dd45-aaaa.sqlite", "01a20065-bbbb.sqlite", "notes.txt"]) writeFileSync(join(dir, name), "");
			const current = { id: "01a20065-bbbb", path: join(dir, "01a20065-bbbb.sqlite") };
			expect(resolveSession(undefined, current, dir, "/proj")).toBeUndefined();
			expect(resolveSession(" ", current, dir, "/proj")).toBeUndefined();
			expect(resolveSession("01a20065-bbbb", current, dir, "/proj")).toBeUndefined();
			expect(resolveSession("01a20065", current, dir, "/proj")).toBeUndefined();
			expect(resolveSession("01a1dd45-aaaa", current, dir, "/proj")).toBe(join(dir, "01a1dd45-aaaa.sqlite"));
			expect(resolveSession("01a1d", current, dir, "/proj")).toBe(join(dir, "01a1dd45-aaaa.sqlite"));
			expect(() => resolveSession("01a", current, dir, "/proj")).toThrow("matches several databases: 01a1dd45-aaaa, 01a20065-bbbb");
			expect(() => resolveSession("ffff", current, dir, "/proj")).toThrow('No opthist database for session "ffff"');
			expect(resolveSession("01a1dd45-aaaa.sqlite", current, dir, dir)).toBe(join(dir, "01a1dd45-aaaa.sqlite"));
			expect(resolveSession(join(dir, "01a1dd45-aaaa.sqlite"), current, dir, "/proj")).toBe(join(dir, "01a1dd45-aaaa.sqlite"));
			expect(() => resolveSession("./missing.sqlite", current, dir, dir)).toThrow(`${join(dir, "missing.sqlite")} does not exist.`);
			expect(() => resolveSession("~/opthist-surely-missing.sqlite", current, dir, "/proj")).toThrow(`${join(homedir(), "opthist-surely-missing.sqlite")} does not exist.`);
		});
	});

	test("opens another database read-only, shows its session line, and refuses writes", () => {
		withDir((dir) => {
			const path = join(dir, "other.sqlite");
			const owner = new History(path);
			owner.sync(entries(), "u3", { session_id: "other-id", cwd: "/other/project" });
			owner.setSummary("u1", "first summary");
			owner.close();
			const other = new History(path, { readOnly: true });
			expect(other.sessionLine()).toBe("Session other-id (cwd: /other/project)");
			expect(other.page()).toContain("Summary: first summary");
			expect(other.open(2)).toContain("[Assistant]: edited answer");
			expect(() => other.setSummary("u2", "x")).toThrow("readonly");
			other.close();
		});
	});

	test("refuses a file that is not an opthist database", () => {
		withDir((dir) => {
			const path = join(dir, "plain.sqlite");
			const plain = new DatabaseSync(path);
			plain.exec("CREATE TABLE t (x)");
			plain.close();
			expect(() => new History(path, { readOnly: true })).toThrow(`${path} is not an opthist database.`);
		});
	});

	const closedDatabase = (path: string, id: string, first = "first request") => {
		const h = new History(path);
		h.sync([message("u1", null, "user", first), message("a1", "u1", "assistant", text("done"))], "a1", { session_id: id, cwd: `/p/${id}` });
		h.close();
	};

	test("history_sessions lists this session first, then the others by last change, and does not add files", () => {
		withDir((dir) => {
			const current = new History(join(dir, "cur.sqlite"));
			current.sync(entries(), "u3", { session_id: "cur-id", cwd: "/p/cur" });
			closedDatabase(join(dir, "old.sqlite"), "old-id");
			closedDatabase(join(dir, "new.sqlite"), "new-id", `long ${"x".repeat(200)}`);
			writeFileSync(join(dir, "broken.sqlite"), "not a database");
			writeFileSync(join(dir, "notes.txt"), "");
			utimesSync(join(dir, "broken.sqlite"), 500, 500);
			utimesSync(join(dir, "old.sqlite"), 1000, 1000);
			utimesSync(join(dir, "new.sqlite"), 2000, 2000);
			const lines = listSessions(dir, current).split("\n");
			expect(lines[0]).toBe("Page 1 of 1 (newest and oldest): sessions 1 to 4 of 4, this session first, then by last change. No older sessions.");
			expect(lines[1]).toBe(`Databases: ${join(dir, "<session ID>.sqlite")}. Use a session ID as the session parameter of history_page and history_open.`);
			expect(lines[3]).toBe('cur-id (this session) | cwd: /p/cur | 3 rows | last: 2026-11-20 10:00 | first request: "first request"');
			expect(lines[4]).toBe(`new-id | cwd: /p/new-id | 1 rows | last: 2026-11-20 10:00 | first request: "long ${"x".repeat(145)}..."`);
			expect(lines[5]).toBe('old-id | cwd: /p/old-id | 1 rows | last: 2026-11-20 10:00 | first request: "first request"');
			expect(lines[6]).toContain(`${join(dir, "broken.sqlite")} | cannot read: `);
			expect(lines.length).toBe(7);
			for (const name of ["old", "new"]) for (const end of ["-wal", "-shm"]) expect(existsSync(join(dir, `${name}.sqlite${end}`))).toBe(false);
			current.close();
		});
	});

	test("history_sessions pages 20 sessions at a time", () => {
		withDir((dir) => {
			for (let i = 0; i < 21; i++) {
				closedDatabase(join(dir, `s${i}.sqlite`), `s${i}`);
				utimesSync(join(dir, `s${i}.sqlite`), 1000 + i, 1000 + i);
			}
			const current = new History(":memory:");
			expect(listSessions(dir, current)).toContain("sessions 1 to 20 of 22, this session first, then by last change. Older sessions: page 2.");
			const second = listSessions(dir, current, 2).split("\n");
			expect(second[0]).toBe("Page 2 of 2 (oldest): sessions 21 to 22 of 22, this session first, then by last change. No older sessions.");
			expect(second.slice(3).map((line) => line.split(" ")[0])).toEqual(["s1", "s0"]);
			expect(() => listSessions(dir, current, 3)).toThrow("Page 3 does not exist. Pages: 1 (newest) to 2 (oldest).");
			current.close();
		});
	});

	test("history_sessions works without a database directory and with an empty session", () => {
		const current = new History(":memory:");
		const lines = listSessions(join(tmpdir(), "opthist-surely-missing-dir"), current).split("\n");
		expect(lines[3]).toBe(":memory: (this session) | cwd: unknown | 0 rows | last: unknown | no rows");
		current.close();
	});
});

describe("opthist-sessions", () => {
	const withDir = (run: (dir: string) => void) => {
		const dir = mkdtempSync(join(tmpdir(), "opthist-"));
		try {
			run(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	const closed = (path: string, id: string, cwd: string) => {
		const h = new History(path);
		h.sync([message("u1", null, "user", "first\nrequest"), message("a1", "u1", "assistant", text("done"))], "a1", { session_id: id, cwd });
		h.close();
	};

	test("sessionOverviews puts this session first, then the others by last change, and keeps unreadable files", () => {
		withDir((dir) => {
			const current = new History(join(dir, "cur.sqlite"));
			current.sync(entries(), "u3", { session_id: "01a206fc-c00a-75fe-9b64-67aceb1d306a", cwd: "/p/airouter" });
			closed(join(dir, "old.sqlite"), "old-id", "/p/old");
			closed(join(dir, "new.sqlite"), "new-id", "/p/new");
			writeFileSync(join(dir, "broken.sqlite"), "not a database");
			utimesSync(join(dir, "broken.sqlite"), 500, 500);
			utimesSync(join(dir, "old.sqlite"), 1000, 1000);
			utimesSync(join(dir, "new.sqlite"), 2000, 2000);
			const list = sessionOverviews(dir, current);
			expect(list.map((o) => [o.current, o.info?.id ?? "error"])).toEqual([
				[true, "01a206fc-c00a-75fe-9b64-67aceb1d306a"],
				[false, "new-id"],
				[false, "old-id"],
				[false, "error"],
			]);
			expect(sessionItem(list[0])).toEqual({
				label: "01a206fc-c00a  2026-11-20 10:00     3 rows  airouter (this session)",
				description: "first request",
			});
			expect(sessionItem(list[1])).toEqual({ label: "new-id         2026-11-20 10:00     1 rows  new", description: "first request" });
			expect(sessionItem(list[3]).label).toBe("broken.sqlite");
			expect(sessionItem(list[3]).description).toContain("cannot read: ");
			expect(sessionDetails(list[1])).toBe(
				`Session: new-id\nDatabase: ${join(dir, "new.sqlite")}\ncwd: /p/new\nRows: 1\nLast entry: 2026-11-20 10:00 UTC\nFirst request: first request`,
			);
			current.close();
		});
	});

	test("sessionItem marks a session with no rows", () => {
		const current = new History(":memory:");
		expect(sessionItem(sessionOverviews("/opthist-surely-missing-dir", current)[0])).toEqual({
			label: ":memory:       unknown              0 rows  unknown (this session)",
			description: "(no rows)",
		});
		current.close();
	});

	test("deleteSession deletes the database with its -wal and -shm files", () => {
		withDir((dir) => {
			const path = join(dir, "s.sqlite");
			for (const end of ["", "-wal", "-shm"]) writeFileSync(`${path}${end}`, "");
			writeFileSync(join(dir, "keep.sqlite"), "");
			expect(deleteSession(path)).toEqual([path, `${path}-wal`, `${path}-shm`]);
			for (const end of ["", "-wal", "-shm"]) expect(existsSync(`${path}${end}`)).toBe(false);
			expect(existsSync(join(dir, "keep.sqlite"))).toBe(true);
			writeFileSync(path, "");
			expect(deleteSession(path)).toEqual([path]);
		});
	});
});

describe("parent loops", () => {
	const withDir = (run: (dir: string) => void) => {
		const dir = mkdtempSync(join(tmpdir(), "opthist-"));
		try {
			run(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	// b -> x -> u -> b, as an older adapter stored a continued session. The stored views are the old UNION ALL ones.
	function loopDatabase(path: string) {
		const h = new History(path);
		h.sync([message("b", "x", "assistant", text("boundary")), message("u", "b", "user", "request"), message("x", "u", "assistant", text("copied"))], "x");
		for (const name of ["branch", "rows"]) {
			const sql = String(h.db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name)!.sql);
			h.db.exec(`DROP VIEW ${name}`);
			h.db.exec(sql.replace(/\bUNION\b(?! ALL)/, "UNION ALL"));
		}
		h.close();
	}

	test("a read-only open reads an unrepaired database through loop-safe views", () => {
		withDir((dir) => {
			const path = join(dir, "loop.sqlite");
			loopDatabase(path);
			const other = new History(path, { readOnly: true, immutable: true });
			expect(other.rowCount()).toBe(1);
			other.close();
		});
	});

	test("a writable open rebuilds the views with UNION", () => {
		withDir((dir) => {
			const path = join(dir, "loop.sqlite");
			loopDatabase(path);
			const h = new History(path);
			expect(String(h.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'branch'").get()!.sql)).not.toContain("UNION ALL");
			expect(h.rowCount()).toBe(1);
			h.close();
		});
	});
});

describe("search", () => {
	const tool = (name: string, args: unknown) => ({ type: "toolCall", name, arguments: args });
	const build = () => {
		const h = new History(":memory:");
		h.sync(
			[
				message("u1", null, "user", "why does login fail"),
				message("a1", "u1", "assistant", [...text("The WWW-Authenticate header is missing."), tool("history_page", { page: 1 }), tool("run", { command: "curl example" })]),
				message("t0", "a1", "toolResult", text("copied zebra rows"), { toolName: "history_page" }),
				message("t1", "t0", "toolResult", text(`${"x ".repeat(2000)}zebra found`), { toolName: "run" }),
				message("a2", "t1", "assistant", [tool("row_summary", { summary: "giraffe" })]),
				message("u2", "a2", "user", "opening the zebra pane"),
				message("a3", "u2", "assistant", text("done")),
				message("u3", "a3", "user", "find the zebra"),
			],
			"u3",
		);
		h.setSummary("u1", "Fixed the login header", "model");
		return h;
	};

	test("shows row and item numbers that history_open accepts", () => {
		const h = build();
		const found = h.search("zebra", true);
		expect(found).toContain("2 rows have at least one of the words, best first. Use history_open");
		expect(found).toContain("  item 3, Tool result run: ...");
		expect(found).toContain("zebra found");
		expect(found).toContain("  User: opening the zebra pane");
		expect(h.open(1, 1, 3)).toContain("zebra found");
		expect(found).not.toContain("copied");
		expect(found).not.toContain("find the zebra");
		expect(h.search("zebra")).toContain("#3");
	});

	test("matches any word, word forms, summaries, and quoted phrases, and leaves out row_summary calls", () => {
		const h = build();
		expect(h.search("opened panes elephant")).toContain("#2");
		expect(h.search("fixing")).toContain("  Summary: Fixed the login header");
		expect(h.search("www-authenticate")).toContain("  Assistant: The WWW-Authenticate header");
		expect(h.search('"header is missing"')).toContain("#1");
		expect(h.search('"missing is header"')).toContain("No row matches.");
		expect(h.search("giraffe")).toContain("No row matches.");
		expect(h.search('AND (zebra* OR "')).toContain("#2");
		expect(() => h.search(' " * ')).toThrow("The query has no words.");
	});

	test("shows at most 10 rows and 3 matches for each row", () => {
		const h = new History(":memory:");
		const entries = Array.from({ length: 60 }, (_, i) => message(`e${i}`, i ? `e${i - 1}` : null, i % 5 ? "assistant" : "user", i % 5 ? text("zebra") : "zebra"));
		h.sync(entries, "e59");
		const found = h.search("zebra");
		expect(found).toContain("12 rows have at least one of the words, best 10 shown");
		expect(found.match(/^#/gm)!.length).toBe(10);
		expect(found.match(/^  /gm)!.length).toBe(30);
	});

	test("finds words at the start of a line in tool arguments", () => {
		const h = new History(":memory:");
		h.sync([message("u1", null, "user", "a"), message("a1", "u1", "assistant", [tool("run", { command: "cd /x\nterraform \"apply\"" })])], "a1");
		expect(h.search("terraform")).toContain('cd /x terraform "apply"');
	});

	test("says that the newest row is not searched", () => {
		const h = build();
		expect(h.search("giraffe", true)).toContain("The newest row #3 is not searched.");
		expect(h.search("giraffe")).not.toContain("is not searched");
	});

	test("finds a compaction summary as an item that open shows, and entries before the first user message", () => {
		const h = new History(":memory:");
		h.sync([{ type: "custom_message", id: "c0", parentId: null, customType: "note", content: "zebra" }, message("u1", "c0", "user", "a"), { type: "compaction", id: "k", parentId: "u1", summary: "quokka" }, message("u2", "k", "user", "b")], "u2");
		expect(h.search("quokka")).toContain("item 1, Compaction summary: quokka");
		expect(h.open(1, 1, 1)).toContain("[Compaction summary]: quokka");
		expect(h.rowText(1, 100, 1000)).not.toContain("quokka");
		expect(h.search("zebra")).toContain("#1");
		expect(h.open(1)).toContain("[Message note]: zebra");
	});
});

describe("previousRow", () => {
	test("returns the request and the last assistant text of the row before", () => {
		const h = new History(":memory:");
		h.sync(
			[
				message("u1", null, "user", "add a button"),
				message("a1", "u1", "assistant", text("first text")),
				message("a2", "a1", "assistant", [...text("The plan."), { type: "toolCall", name: "run", arguments: {} }]),
				message("a3", "a2", "assistant", [{ type: "toolCall", name: "run", arguments: {} }]),
				message("t1", "a3", "toolResult", text("output"), { toolName: "run" }),
				message("u2", "t1", "user", "approved"),
			],
			"u2",
		);
		expect(h.previousRow(1, 100)).toBeUndefined();
		expect(h.previousRow(2, 100)).toBe("[User]: add a button\n\n[Assistant]: The plan.");
		expect(h.previousRow(2, 10)).toBe("[User\n[...]\nutton\n\n[Assi\n[...]\nplan.");
	});
});

describe("auto summaries", () => {
	test("cover the newest row and a missing row before it, and replace only their own", () => {
		const h = new History(":memory:");
		h.sync([message("u1", null, "user", "a"), message("u2", "u1", "user", "b"), message("u3", "u2", "user", "c")], "u3");
		expect(h.autoRows().map((r) => r.row)).toEqual([3, 2]);
		expect(h.setAutoSummary("u3", "one")).toBe(true);
		expect(h.setAutoSummary("u2", "two")).toBe(true);
		expect(h.autoRows().map((r) => r.row)).toEqual([3]);
		expect(h.setAutoSummary("u3", "again")).toBe(true);
		h.setSummary("u3", "from main", "model");
		expect(h.setAutoSummary("u3", "late")).toBe(false);
		expect(h.autoRows()).toEqual([]);
		expect(h.page()).toContain("Summary: from main");
	});

	test("do not count a system message as the end of a row", () => {
		const h = new History(":memory:");
		const entries = [message("u1", null, "user", "a"), message("a1", "u1", "assistant", text("done")), message("s1", "a1", "system", "new prompt"), message("u2", "s1", "user", "b")];
		h.sync(entries.slice(0, 2), "a1");
		h.setAutoSummary("u1", "all", h.lastMessageSeq(1));
		h.sync(entries, "u2");
		expect(h.autoRows().map((r) => r.row)).toEqual([2]);
	});

	test("write the row before again after a rewind cut it", () => {
		const h = new History(":memory:");
		const entries = [message("u1", null, "user", "a"), message("a1", "u1", "assistant", text("step")), message("t1", "a1", "toolResult", text("x")), message("a2", "t1", "assistant", text("done"))];
		h.sync(entries, "a2");
		h.setAutoSummary("u1", "all", h.lastMessageSeq(1));
		h.sync([message("u2", "t1", "user", "b")], "u2");
		expect(h.autoRows().map((r) => r.row)).toEqual([2, 1]);
	});

	test("write the row before again when its summary misses the last messages", () => {
		const h = new History(":memory:");
		const entries = [message("u1", null, "user", "a"), message("a1", "u1", "assistant", text("step")), message("a2", "a1", "assistant", text("done")), message("u2", "a2", "user", "b")];
		h.sync(entries.slice(0, 2), "a1");
		const through = h.lastMessageSeq(1);
		h.sync(entries, "u2");
		h.setAutoSummary("u1", "partial", through);
		expect(h.autoRows().map((r) => r.row)).toEqual([2, 1]);
		h.setAutoSummary("u1", "complete", h.lastMessageSeq(1));
		expect(h.autoRows().map((r) => r.row)).toEqual([2]);
	});
});
