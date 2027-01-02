import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { mergeHits, type Claim, type SearchHit } from "../src/db.ts";
import { renderClaim } from "../src/render.ts";
import { salienceOf } from "../src/salience.ts";
import { openStore, remember, type MemoryStore } from "../src/store.ts";
import { expect } from "./expect.ts";

function withStore(run: (store: MemoryStore, root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "memory-salience-"));
	const store = openStore(root);
	try {
		run(store, root);
	} finally {
		store.db.close();
		rmSync(root, { recursive: true, force: true });
	}
}

const claim = (overrides: Partial<Claim>): Claim => ({
	id: "a".repeat(32),
	text: "A durable fact.",
	kind: "fact",
	section: "Facts",
	status: "active",
	confidence: 1,
	sourceQuote: null,
	quoteVerified: null,
	sourceSession: null,
	firstSeen: "2027-01-01T00:00:00.000Z",
	lastSeen: "2027-01-01T00:00:00.000Z",
	replaces: null,
	replacedBy: null,
	memoryPath: "MEMORY.md",
	memoryLine: 1,
	pagePath: null,
	reinforceCount: 0,
	...overrides,
});

const now = new Date("2027-01-01T00:00:00.000Z");

describe("salience score", () => {
	test("kind order: commitment above preference above fact above note", () => {
		const scores = (["commitment", "decision", "preference", "relationship", "fact", "note"] as const).map((kind) =>
			salienceOf(claim({ kind }), now),
		);
		for (let i = 1; i < scores.length; i++) expect(scores[i - 1] > scores[i]).toBe(true);
	});

	test("recency decays toward a floor and never reaches zero", () => {
		const fresh = salienceOf(claim({}), now);
		const ninetyDays = salienceOf(claim({ lastSeen: "2026-10-03T00:00:00.000Z" }), now);
		const ancient = salienceOf(claim({ lastSeen: "2020-01-01T00:00:00.000Z" }), now);
		expect(fresh > ninetyDays).toBe(true);
		expect(ninetyDays > ancient).toBe(true);
		expect(ancient > 0).toBe(true);
	});

	test("confidence and reinforcement raise the score, reinforcement caps", () => {
		expect(salienceOf(claim({ confidence: 1 }), now) > salienceOf(claim({ confidence: 0.2 }), now)).toBe(true);
		expect(salienceOf(claim({ reinforceCount: 3 }), now) > salienceOf(claim({ reinforceCount: 0 }), now)).toBe(true);
		expect(salienceOf(claim({ reinforceCount: 50 }), now)).toBe(salienceOf(claim({ reinforceCount: 10 }), now));
	});
});

describe("salience ranking", () => {
	const hit = (path: string, salience: number | null): SearchHit => ({
		path,
		line: 1,
		content: path,
		score: 1,
		claimId: salience === null ? null : "b".repeat(32),
		claimStatus: salience === null ? null : "active",
		salience,
	});

	test("a more salient hit wins between comparable ranks", () => {
		// Adjacent keyword ranks: the second hit is far more salient and moves first.
		const merged = mergeHits([hit("a.md", 0.1), hit("b.md", 1.4)], [], 2);
		expect(merged.map((item) => item.path)).toEqual(["b.md", "a.md"]);
	});

	test("salience does not override a clearly better match", () => {
		// Ten rank positions apart: even maximum salience cannot close the gap.
		const pool = [hit("best.md", 0.1), ...Array.from({ length: 9 }, (_, i) => hit(`mid-${i}.md`, 0.5)), hit("salient.md", 1.5)];
		const merged = mergeHits(pool, [], 11);
		expect(merged[0].path).toBe("best.md");
		expect(merged.findIndex((item) => item.path === "salient.md") > 5).toBe(true);
	});

	test("search hits carry salience and explain shows it", () => {
		withStore((store) => {
			const saved = remember(store, { text: "User will ship the relay fix.", kind: "commitment" }).claim;
			remember(store, { text: "User will ship the relay fix.", kind: "commitment" });
			const stored = store.db.getClaim(saved.id)!;
			expect(stored.reinforceCount).toBe(1);
			const hits = store.db.search(["ship relay fix"], 6);
			expect(hits.length > 0).toBe(true);
			expect(hits[0].salience !== null && hits[0].salience > 0).toBe(true);
			const rendered = renderClaim(stored, null, new Map());
			expect(rendered).toContain("Salience:");
			expect(rendered).toContain("1 reinforcement");
		});
	});

	test("a database from before v0.10.0 gains reinforce_count", () => {
		const root = mkdtempSync(join(tmpdir(), "memory-salience-old-"));
		try {
			const db = new DatabaseSync(join(root, "memory.sqlite"));
			db.exec(
				"CREATE TABLE claims (id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL, section TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', confidence REAL NOT NULL DEFAULT 1, source_quote TEXT, quote_verified INTEGER, source_session TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, replaces TEXT, replaced_by TEXT, memory_path TEXT, memory_line INTEGER, page_path TEXT)",
			);
			db.close();
			const store = openStore(root);
			try {
				const saved = remember(store, { text: "User wants a memory system for Pi." }).claim;
				expect(store.db.getClaim(saved.id)!.reinforceCount).toBe(0);
			} finally {
				store.db.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
