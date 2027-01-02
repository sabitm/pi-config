import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { searchHistory } from "../src/history.ts";
import { markReviewed, pendingReview } from "../src/review.ts";
import { scopeRootFor } from "../src/scope.ts";
import { expect } from "./expect.ts";
import { makeOpthistSession } from "./opthist-fixture.ts";

interface Dirs {
	base: string;
	root: string;
	opthistDir: string;
	repoA: string;
	repoB: string;
}

function withDirs(run: (dirs: Dirs) => void): void {
	const base = mkdtempSync(join(tmpdir(), "memory-review-"));
	const dirs: Dirs = {
		base,
		root: join(base, "memory"),
		opthistDir: join(base, "opthist"),
		repoA: join(base, "repo-a"),
		repoB: join(base, "repo-b"),
	};
	for (const dir of [dirs.root, dirs.opthistDir, join(dirs.repoA, ".git"), join(dirs.repoB, ".git")]) {
		mkdirSync(dir, { recursive: true });
	}
	try {
		run(dirs);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

const user = (text: string) => ({ role: "user", text });

describe("catch-up review", () => {
	test("no opthist sessions means no review", () => {
		withDirs(({ root, opthistDir, repoA }) => {
			expect(pendingReview(root, opthistDir, "current", { scopeRoot: scopeRootFor(repoA) })).toBeNull();
			expect(pendingReview(root, join(opthistDir, "missing"), "current", { scopeRoot: scopeRootFor(repoA) })).toBeNull();
		});
	});

	test("offers unreviewed sessions in scope, newest first, and marks nothing by itself", () => {
		withDirs(({ root, opthistDir, repoA }) => {
			makeOpthistSession(opthistDir, "old", repoA, [user("User likes tea.")], new Date("2026-12-01T10:00:00Z"));
			makeOpthistSession(opthistDir, "newer", repoA, [user("User switched to coffee.")], new Date("2026-12-02T10:00:00Z"));
			makeOpthistSession(opthistDir, "current", repoA, [user("Current session text.")], new Date("2026-12-03T10:00:00Z"));
			const scopeRoot = scopeRootFor(repoA);
			const pending = pendingReview(root, opthistDir, "current", { scopeRoot })!;
			expect(pending.sessionIds).toEqual(["newer", "old"]);
			expect(pending.block).toContain("## Memory review");
			expect(pending.block).toContain("User switched to coffee.");
			expect(pending.block).not.toContain("Current session text.");
			// Building the block writes no watermark. Only a settled review marks sessions.
			expect(pendingReview(root, opthistDir, "current", { scopeRoot })!.sessionIds).toEqual(["newer", "old"]);
			markReviewed(root, pending.sessionIds);
			expect(pendingReview(root, opthistDir, "current", { scopeRoot })).toBeNull();
		});
	});

	test("later runs offer up to three unreviewed sessions, newest first", () => {
		withDirs(({ root, opthistDir, repoA }) => {
			for (let i = 1; i <= 4; i++) {
				makeOpthistSession(opthistDir, `s${i}`, repoA, [user(`Fact number ${i}.`)], new Date(`2026-12-0${i}T10:00:00Z`));
			}
			const scopeRoot = scopeRootFor(repoA);
			const pending = pendingReview(root, opthistDir, "current", { scopeRoot })!;
			expect(pending.sessionIds).toEqual(["s4", "s3", "s2"]);
			expect(pending.block).toContain("1 older session still await review");
			markReviewed(root, pending.sessionIds);
			const next = pendingReview(root, opthistDir, "current", { scopeRoot })!;
			expect(next.sessionIds).toEqual(["s1"]);
		});
	});

	test("ignoreState offers the newest past session again for a manual run", () => {
		withDirs(({ root, opthistDir, repoA }) => {
			makeOpthistSession(opthistDir, "past", repoA, [user("User likes tea.")], new Date("2026-12-01T10:00:00Z"));
			markReviewed(root, ["past"]);
			const scopeRoot = scopeRootFor(repoA);
			expect(pendingReview(root, opthistDir, "current", { scopeRoot })).toBeNull();
			const pending = pendingReview(root, opthistDir, "current", { ignoreState: true, scopeRoot })!;
			expect(pending.sessionIds).toEqual(["past"]);
		});
	});

	test("the block respects the character cap", () => {
		withDirs(({ root, opthistDir, repoA }) => {
			makeOpthistSession(opthistDir, "big", repoA, [user("x".repeat(5000)), user("y".repeat(5000))], new Date("2026-12-01T10:00:00Z"));
			const pending = pendingReview(root, opthistDir, "current", { totalChars: 2000, perSessionChars: 2000, scopeRoot: scopeRootFor(repoA) })!;
			expect(pending.block.length < 3000).toBe(true);
		});
	});

	test("sessions from another checkout and unknown-cwd sessions stay out of scope", () => {
		withDirs(({ root, opthistDir, repoA, repoB }) => {
			mkdirSync(join(repoA, "src"), { recursive: true });
			makeOpthistSession(opthistDir, "in-a", join(repoA, "src"), [user("Fact from repo A.")], new Date("2026-12-01T10:00:00Z"));
			makeOpthistSession(opthistDir, "in-b", repoB, [user("Fact from repo B.")], new Date("2026-12-02T10:00:00Z"));
			makeOpthistSession(opthistDir, "unknown", null, [user("Fact from nowhere.")], new Date("2026-12-03T10:00:00Z"));
			const pending = pendingReview(root, opthistDir, "current", { scopeRoot: scopeRootFor(repoA) })!;
			expect(pending.sessionIds).toEqual(["in-a"]);
			expect(pending.block).toContain("Fact from repo A.");
			expect(pending.block).not.toContain("Fact from repo B.");
			expect(pending.block).not.toContain("Fact from nowhere.");
			// Global mode offers every session.
			const global = pendingReview(root, opthistDir, "current", { scopeRoot: null })!;
			expect(global.sessionIds).toEqual(["unknown", "in-b", "in-a"]);
		});
	});

	test("tool output stays out of the excerpt and secrets are redacted", () => {
		withDirs(({ root, opthistDir, repoA }) => {
			makeOpthistSession(
				opthistDir,
				"past",
				repoA,
				[
					user("The staging password: hunter2-synthetic. Remember the deploy window is Friday."),
					{ role: "toolResult", text: "config dump password: tool-secret-value api_key = abc123secret" },
					{ role: "assistant", text: "Noted. The deploy window is Friday." },
				],
				new Date("2026-12-01T10:00:00Z"),
			);
			const pending = pendingReview(root, opthistDir, "current", { scopeRoot: scopeRootFor(repoA) })!;
			expect(pending.block).toContain("deploy window is Friday");
			expect(pending.block).not.toContain("hunter2-synthetic");
			expect(pending.block).not.toContain("tool-secret-value");
			expect(pending.block).not.toContain("abc123secret");
			expect(pending.block).toContain("[redacted]");
		});
	});
});

describe("history search scope", () => {
	test("search returns only in-scope user and assistant hits, redacted", () => {
		withDirs(({ opthistDir, repoA, repoB }) => {
			makeOpthistSession(opthistDir, "in-a", repoA, [user("The deploy window is Friday. password: hunter2-synthetic")]);
			makeOpthistSession(opthistDir, "in-b", repoB, [user("The deploy window is Monday.")]);
			makeOpthistSession(opthistDir, "unknown", null, [user("The deploy window is unknown.")]);
			makeOpthistSession(opthistDir, "tools", repoA, [{ role: "toolResult", text: "deploy window from tool output" }]);
			const hits = searchHistory(opthistDir, ["deploy window"], 6, scopeRootFor(repoA));
			expect(hits.map((hit) => hit.session)).toEqual(["in-a"]);
			expect(hits[0].excerpt).not.toContain("hunter2-synthetic");
			expect(hits[0].excerpt).toContain("[redacted]");
			const global = searchHistory(opthistDir, ["deploy window"], 6, null);
			expect(global.map((hit) => hit.session).sort()).toEqual(["in-a", "in-b", "unknown"]);
		});
	});
});

describe("nested checkout isolation", () => {
	test("outer search and review exclude nested sessions, nested scope keeps its own", () => {
		withDirs(({ root, opthistDir, repoA }) => {
			const nested = join(repoA, "nested");
			mkdirSync(join(nested, ".git"), { recursive: true });
			makeOpthistSession(opthistDir, "outer-session", repoA, [user("Outer deploy window is Friday.")], new Date("2026-12-01T10:00:00Z"));
			makeOpthistSession(opthistDir, "nested-session", nested, [user("Nested deploy window is Monday.")], new Date("2026-12-02T10:00:00Z"));
			makeOpthistSession(opthistDir, "deleted-session", join(repoA, "src", "gone"), [user("Deleted deploy window is Sunday.")], new Date("2026-12-03T10:00:00Z"));
			const outerScope = scopeRootFor(repoA);
			const hits = searchHistory(opthistDir, ["deploy window"], 6, outerScope);
			expect(hits.map((hit) => hit.session)).toEqual(["outer-session"]);
			const pending = pendingReview(root, opthistDir, "current", { scopeRoot: outerScope })!;
			expect(pending.sessionIds).toEqual(["outer-session"]);
			expect(pending.block).not.toContain("Nested deploy window");
			expect(pending.block).not.toContain("Deleted deploy window");
			const nestedScope = scopeRootFor(nested);
			expect(searchHistory(opthistDir, ["deploy window"], 6, nestedScope).map((hit) => hit.session)).toEqual(["nested-session"]);
			// Global mode still sees every session, including the deleted directory.
			const global = searchHistory(opthistDir, ["deploy window"], 6, null);
			expect(global.map((hit) => hit.session).sort()).toEqual(["deleted-session", "nested-session", "outer-session"]);
		});
	});
});
