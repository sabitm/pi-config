import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { renderTidy } from "../src/render.ts";
import { memoryFileName, openStore, remember, type MemoryStore } from "../src/store.ts";
import { analyzeTidy, regenerateIndexes, staleCommitments } from "../src/tidy.ts";
import { expect } from "./expect.ts";

function withStore(run: (store: MemoryStore, root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "memory-tidy-"));
	const store = openStore(root);
	try {
		run(store, root);
	} finally {
		store.db.close();
		rmSync(root, { recursive: true, force: true });
	}
}

describe("tidy analysis", () => {
	test("embedding duplicates are found above the threshold and unrelated claims are not", () => {
		withStore((store) => {
			const a = remember(store, { text: "User uses litecli for SQLite work." }).claim;
			const b = remember(store, { text: "For SQLite, the user uses litecli." }).claim;
			const c = remember(store, { text: "User eats an apple every day." }).claim;
			const model = "test-model";
			store.db.upsertEmbedding(memoryFileName, a.memoryLine!, model, "h", new Float32Array([1, 0]));
			store.db.upsertEmbedding(memoryFileName, b.memoryLine!, model, "h", new Float32Array([0.99, 0.14]));
			store.db.upsertEmbedding(memoryFileName, c.memoryLine!, model, "h", new Float32Array([0, 1]));
			const report = analyzeTidy(store, model);
			expect(report.method).toBe("embeddings");
			expect(report.duplicates.length).toBe(1);
			expect(report.duplicates[0].similarity > 0.92).toBe(true);
			const strict = analyzeTidy(store, model, { MEMORY_TIDY_THRESHOLD: "0.999" });
			expect(strict.duplicates.length).toBe(0);
		});
	});

	test("without embeddings the text fallback finds near-identical claims", () => {
		withStore((store) => {
			remember(store, { text: "User prefers the Linux command line for development work." });
			remember(store, { text: "User prefers the Linux command line for development tasks." });
			remember(store, { text: "User drinks coffee in the morning." });
			const report = analyzeTidy(store, null);
			expect(report.method).toBe("text");
			expect(report.duplicates.length).toBe(1);
		});
	});

	test("stale commitments are active commitments untouched for 30 days", () => {
		withStore((store) => {
			remember(store, { text: "User will test the Shopee CLI on their own network.", kind: "commitment", now: new Date("2026-10-01T10:00:00Z") });
			remember(store, { text: "User will review the tidy report.", kind: "commitment", now: new Date("2026-12-10T10:00:00Z") });
			remember(store, { text: "User uses litecli.", now: new Date("2026-10-01T10:00:00Z") });
			const stale = staleCommitments(store, new Date("2026-12-11T10:00:00Z"));
			expect(stale.length).toBe(1);
			expect(stale[0].text).toContain("Shopee");
		});
	});

	test("indexes regenerate from pages and stay stable on a second run", () => {
		withStore((_store, root) => {
			writeFileSync(join(root, "people", "ada.md"), "# Ada\n\nPlay group member.\n");
			writeFileSync(join(root, "groups", "play-group.md"), "The 8-10 player group.\n");
			const first = regenerateIndexes(root);
			expect(first.people).toBe(1);
			expect(first.groups).toBe(1);
			expect(first.changed).toBe(true);
			expect(readFileSync(join(root, "people", "INDEX.md"), "utf-8")).toContain("[ada](ada.md) - Ada");
			expect(readFileSync(join(root, "groups", "INDEX.md"), "utf-8")).toContain("The 8-10 player group.");
			expect(regenerateIndexes(root).changed).toBe(false);
		});
	});

	test("the tidy report names pairs, stale commitments, and the merge path", () => {
		withStore((store, root) => {
			remember(store, { text: "User will test the Shopee CLI.", kind: "commitment", now: new Date("2026-10-01T10:00:00Z") });
			const report = analyzeTidy(store, null, {}, new Date("2026-12-11T10:00:00Z"));
			const rendered = renderTidy(report, regenerateIndexes(root));
			expect(rendered).toContain("Memory tidy:");
			expect(rendered).toContain("## Stale commitments (1)");
			expect(rendered).toContain("/memory forget");
			expect(rendered).toContain("People index: 0 pages.");
		});
	});
});
