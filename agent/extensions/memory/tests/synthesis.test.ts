import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { forget, injectionText, openStore, reindex, remember, synthesisFileName, type MemoryStore } from "../src/store.ts";
import { synthesisExists, synthesisStale, writeSynthesis } from "../src/synthesis.ts";
import { expect } from "./expect.ts";

function withStore(run: (store: MemoryStore, root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "memory-synthesis-"));
	const store = openStore(root);
	try {
		run(store, root);
	} finally {
		store.db.close();
		rmSync(root, { recursive: true, force: true });
	}
}

function seedClaims(store: MemoryStore, count: number, offset = 0): void {
	for (let i = 0; i < count; i++) remember(store, { text: `Durable fact number ${offset + i} about the user.` });
}

describe("synthesis", () => {
	test("a small store never reports stale, a grown store without a synthesis does", () => {
		withStore((store, root) => {
			expect(synthesisExists(root)).toBe(false);
			expect(synthesisStale(root, 0)).toBe(false);
			seedClaims(store, 6);
			expect(synthesisStale(root, store.db.countByStatus("active"))).toBe(true);
		});
	});

	test("write then fresh, stale after enough new claims, fresh again after rewrite", () => {
		withStore((store, root) => {
			seedClaims(store, 6);
			writeSynthesis(root, "# Synthesis\n\nWorks from the Linux CLI.", 6, new Date("2026-12-11T10:00:00Z"));
			expect(synthesisExists(root)).toBe(true);
			expect(readFileSync(join(root, synthesisFileName), "utf-8")).toContain("Works from the Linux CLI.");
			expect(synthesisStale(root, 6, new Date("2026-12-12T10:00:00Z"))).toBe(false);
			seedClaims(store, 10, 100);
			const active = store.db.countByStatus("active");
			expect(synthesisStale(root, active, new Date("2026-12-12T10:00:00Z"))).toBe(true);
			writeSynthesis(root, "# Synthesis\n\nUpdated.", active, new Date("2026-12-12T10:00:00Z"));
			expect(synthesisStale(root, active, new Date("2026-12-12T11:00:00Z"))).toBe(false);
		});
	});

	test("a changed MEMORY.md with few new claims goes stale after seven days", () => {
		withStore((store, root) => {
			seedClaims(store, 6);
			writeSynthesis(root, "# Synthesis\n\nWorks from the Linux CLI.", 6, new Date("2026-12-01T10:00:00Z"));
			remember(store, { text: "One more durable fact." });
			expect(synthesisStale(root, 7, new Date("2026-12-03T10:00:00Z"))).toBe(false);
			expect(synthesisStale(root, 7, new Date("2026-12-09T10:00:00Z"))).toBe(true);
		});
	});

	test("oversized and credential content is refused", () => {
		withStore((_store, root) => {
			expect(() => writeSynthesis(root, "x".repeat(6001), 6)).toThrow("limit is 6000");
			expect(() => writeSynthesis(root, "The api_key = abc123 for the router.", 6)).toThrow("Refused");
			expect(() => writeSynthesis(root, "   ", 6)).toThrow("empty");
			expect(synthesisExists(root)).toBe(false);
		});
	});
});

describe("synthesis injection gate", () => {
	test("a correction stops synthesis injection at once", () => {
		withStore((store, root) => {
			const old = remember(store, { text: "User deploys the relay on Friday." }).claim;
			writeSynthesis(root, "# Synthesis\n\nDeploys happen on Friday.", 1);
			expect(injectionText(root)).toContain("Deploys happen on Friday.");
			remember(store, { text: "User deploys the relay on Monday.", supersedes: old.id });
			expect(injectionText(root)).not.toContain("Deploys happen on Friday.");
			expect(injectionText(root)).toContain("deploys the relay on Monday");
		});
	});

	test("a forget stops synthesis injection at once", () => {
		withStore((store, root) => {
			const claim = remember(store, { text: "User keeps a spare key under the mat." }).claim;
			writeSynthesis(root, "# Synthesis\n\nA spare key sits under the mat.", 1);
			expect(injectionText(root)).toContain("spare key sits under the mat");
			forget(store, claim.id);
			expect(injectionText(root)).not.toContain("spare key");
		});
	});

	test("the synthesis file is not in the search index", () => {
		withStore((store, root) => {
			remember(store, { text: "User wants a memory system for Pi." });
			writeSynthesis(root, "# Synthesis\n\nZebra quorum synthesis only.", 1);
			reindex(store);
			expect(store.db.search(["zebra quorum"], 6)).toEqual([]);
			expect(store.db.search(["zebra quorum"], 6, { historical: true })).toEqual([]);
		});
	});
});
