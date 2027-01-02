import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { renderRemembered, renderTidy } from "../src/render.ts";
import { forget, initStore, memoryFileName, openStore, remember, type MemoryStore } from "../src/store.ts";
import { analyzeTidy, recentlyClosedCommitments, regenerateIndexes, staleCommitments } from "../src/tidy.ts";
import { expect } from "./expect.ts";

function withStore(run: (store: MemoryStore, root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "memory-commitments-"));
	const store = openStore(root);
	try {
		run(store, root);
	} finally {
		store.db.close();
		rmSync(root, { recursive: true, force: true });
	}
}

const memoryText = (root: string) => readFileSync(join(root, memoryFileName), "utf-8");

describe("commitment lifecycle", () => {
	test("closing records the outcome as a superseding claim and the commitment leaves the open list", () => {
		withStore((store, root) => {
			const commitment = remember(store, {
				text: "User will test the Shopee CLI with a real cookie on their own network.",
				kind: "commitment",
				now: new Date("2026-12-02T10:00:00.000Z"),
			}).claim;
			expect(commitment.section).toBe("Commitments");
			const result = remember(store, {
				text: "The Shopee CLI cookie test passed on the user network and search returned results.",
				closes: commitment.id,
				now: new Date("2026-12-13T10:00:00.000Z"),
			});
			expect(result.reinforced).toBe(false);
			expect(result.closed!.id).toBe(commitment.id);
			expect(result.closed!.status).toBe("done");
			const outcome = result.claim;
			expect(outcome.status).toBe("active");
			expect(outcome.kind).toBe("fact");
			expect(outcome.section).toBe("Facts");
			expect(outcome.replaces).toBe(commitment.id);
			const closed = store.db.getClaim(commitment.id)!;
			expect(closed.status).toBe("done");
			expect(closed.replacedBy).toBe(outcome.id);
			expect(closed.lastSeen).toBe("2026-12-13T10:00:00.000Z");
			expect(memoryText(root)).not.toContain("will test the Shopee CLI");
			expect(memoryText(root)).toContain("cookie test passed");
			expect(store.db.chainOf(outcome.id).map((claim) => claim.id)).toEqual([commitment.id, outcome.id]);
			expect(store.db.countByStatus("done")).toBe(1);
			expect(staleCommitments(store, new Date("2027-02-01T10:00:00.000Z")).length).toBe(0);
			const daily = readFileSync(join(root, "daily", "2026-12-13.md"), "utf-8");
			expect(daily).toContain(`(closes ${commitment.id}, done)`);
			expect(renderRemembered(outcome, false, result.closed)).toContain(`Closed commitment ${commitment.id} (done).`);
		});
	});

	test("resolution cancelled marks the commitment cancelled", () => {
		withStore((store) => {
			const commitment = remember(store, { text: "User will build a Telegram channel filter bot.", kind: "commitment" }).claim;
			const result = remember(store, {
				text: "The Telegram bot idea was dropped. The userbot route covers the need.",
				closes: commitment.id,
				resolution: "cancelled",
			});
			expect(result.closed!.status).toBe("cancelled");
			expect(store.db.getClaim(commitment.id)!.status).toBe("cancelled");
			expect(store.db.countByStatus("cancelled")).toBe(1);
		});
	});

	test("closing a nonexistent or already-closed commitment errors cleanly and saves nothing", () => {
		withStore((store) => {
			expect(() => remember(store, { text: "An outcome with no commitment.", closes: "ffffffff" })).toThrow("No claim matches");
			const commitment = remember(store, { text: "User will ship the game.", kind: "commitment" }).claim;
			remember(store, { text: "The game shipped.", closes: commitment.id });
			expect(() => remember(store, { text: "The game shipped again.", closes: commitment.id })).toThrow("already done");
			expect(store.db.countByStatus("active")).toBe(1);
			expect(store.db.search(["again"], 6).length).toBe(0);
		});
	});

	test("only a commitment can be closed, and closes does not combine with supersedes", () => {
		withStore((store) => {
			const fact = remember(store, { text: "User uses litecli for SQLite." }).claim;
			expect(() => remember(store, { text: "Litecli use ended.", closes: fact.id })).toThrow("not a commitment");
			const commitment = remember(store, { text: "User will review the plan.", kind: "commitment" }).claim;
			expect(() => remember(store, { text: "The plan was reviewed.", closes: commitment.id, supersedes: fact.id })).toThrow(
				"Pass closes or supersedes, not both",
			);
			// A stray resolution without closes is ignored. The save succeeds.
			const loose = remember(store, { text: "A loose resolution.", resolution: "done" });
			expect(loose.claim.status).toBe("active");
			expect(() => remember(store, { text: "User will review the plan.", closes: commitment.id })).toThrow(
				"The outcome text is the same as the commitment",
			);
			expect(store.db.getClaim(commitment.id)!.status).toBe("active");
		});
	});

	test("an outcome saved earlier as a fact still closes the commitment", () => {
		withStore((store, root) => {
			const commitment = remember(store, { text: "User will deploy Hot Durian for the weekend.", kind: "commitment" }).claim;
			const outcome = remember(store, { text: "Hot Durian was deployed and the group played it on Saturday." }).claim;
			const result = remember(store, { text: "Hot Durian was deployed and the group played it on Saturday.", closes: commitment.id });
			expect(result.reinforced).toBe(true);
			expect(result.claim.id).toBe(outcome.id);
			expect(result.claim.replaces).toBe(commitment.id);
			expect(result.closed!.status).toBe("done");
			expect(memoryText(root)).not.toContain("will deploy Hot Durian");
			expect(memoryText(root).split("\n").filter((line) => line.includes("was deployed")).length).toBe(1);
		});
	});

	test("forgetting a closed commitment retracts the outcome with it", () => {
		withStore((store) => {
			const commitment = remember(store, { text: "User will test the relay.", kind: "commitment" }).claim;
			const outcome = remember(store, { text: "The relay test passed.", closes: commitment.id }).claim;
			const result = forget(store, commitment.id);
			expect(result.retracted.map((claim) => claim.id)).toEqual([commitment.id, outcome.id]);
			expect(store.db.countByStatus("done")).toBe(0);
			expect(store.db.countByStatus("retracted")).toBe(2);
		});
	});

	test("tidy splits stale open commitments from recently closed ones", () => {
		withStore((store, root) => {
			remember(store, { text: "User will test the Shopee CLI.", kind: "commitment", now: new Date("2026-10-01T10:00:00.000Z") });
			const recent = remember(store, { text: "User will commit the extension.", kind: "commitment", now: new Date("2026-10-01T10:00:00.000Z") }).claim;
			remember(store, { text: "The extension was committed as a78c535.", closes: recent.id, now: new Date("2026-12-10T10:00:00.000Z") });
			const old = remember(store, { text: "User will try WhoDB.", kind: "commitment", now: new Date("2026-09-01T10:00:00.000Z") }).claim;
			remember(store, {
				text: "WhoDB was tested and dropped for its size.",
				closes: old.id,
				resolution: "cancelled",
				now: new Date("2026-10-05T10:00:00.000Z"),
			});
			const now = new Date("2026-12-11T10:00:00.000Z");
			const report = analyzeTidy(store, null, {}, now);
			expect(report.staleCommitments.length).toBe(1);
			expect(report.staleCommitments[0].text).toContain("Shopee");
			expect(report.recentlyClosed.length).toBe(1);
			expect(report.recentlyClosed[0].commitment.id).toBe(recent.id);
			expect(report.recentlyClosed[0].outcome!.text).toContain("a78c535");
			expect(recentlyClosedCommitments(store, now).length).toBe(1);
			const rendered = renderTidy(report, regenerateIndexes(root));
			expect(rendered).toContain("## Stale commitments (1)");
			expect(rendered).toContain("## Recently closed commitments (1)");
			expect(rendered).toContain("Do not treat it as open");
			expect(rendered).toContain("memory_close_commitment");
		});
	});

	test("closing with an outcome that already replaces another claim is refused and saves nothing", () => {
		withStore((store) => {
			const old = remember(store, { text: "User runs the relay on port 8765." }).claim;
			const outcome = remember(store, {
				text: "The relay test passed on port 8766.",
				supersedes: old.id,
			}).claim;
			const commitment = remember(store, { text: "User will test the relay.", kind: "commitment" }).claim;
			expect(() =>
				remember(store, { text: "The relay test passed on port 8766.", closes: commitment.id }),
			).toThrow("already replaces claim");
			expect(store.db.getClaim(commitment.id)!.status).toBe("active");
			expect(store.db.getClaim(commitment.id)!.replacedBy).toBeNull();
			expect(store.db.getClaim(outcome.id)!.replaces).toBe(old.id);
			expect(store.db.countByStatus("done")).toBe(0);
			// A rephrased outcome is its own claim and closes the commitment cleanly.
			const result = remember(store, { text: "Relay testing finished with a pass.", closes: commitment.id });
			expect(result.closed!.status).toBe("done");
			expect(store.db.chainOf(result.claim.id).map((claim) => claim.id)).toEqual([commitment.id, result.claim.id]);
		});
	});

	test("recently closed commitments report the corrected outcome, not superseded wording", () => {
		withStore((store) => {
			const commitment = remember(store, {
				text: "User will commit the extension.",
				kind: "commitment",
				now: new Date("2026-12-01T10:00:00.000Z"),
			}).claim;
			const outcome = remember(store, {
				text: "The extension was committed as a78c535.",
				closes: commitment.id,
				now: new Date("2026-12-10T10:00:00.000Z"),
			}).claim;
			const corrected = remember(store, {
				text: "The extension was committed as 48cbe2a.",
				supersedes: outcome.id,
				now: new Date("2026-12-11T10:00:00.000Z"),
			}).claim;
			const closed = recentlyClosedCommitments(store, new Date("2026-12-12T10:00:00.000Z"));
			expect(closed.length).toBe(1);
			expect(closed[0].outcome!.id).toBe(corrected.id);
			expect(closed[0].outcome!.text).toContain("48cbe2a");
		});
	});

	test("a database from before v0.7.0 gains the page_path column on open", () => {
		const root = mkdtempSync(join(tmpdir(), "memory-migrate-"));
		try {
			initStore(root);
			const legacy = new DatabaseSync(join(root, "memory.sqlite"));
			legacy.exec(`CREATE TABLE claims (
				id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL, section TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active', confidence REAL NOT NULL DEFAULT 1,
				source_quote TEXT, source_session TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
				replaces TEXT, replaced_by TEXT, memory_path TEXT, memory_line INTEGER
			)`);
			legacy
				.prepare(
					"INSERT INTO claims (id, text, kind, section, status, confidence, first_seen, last_seen, memory_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run("a".repeat(32), "A claim from before v0.7.0.", "fact", "Facts", "active", 1, "2026-12-01T10:00:00.000Z", "2026-12-01T10:00:00.000Z", memoryFileName);
			legacy.close();
			const store = openStore(root);
			try {
				expect(store.db.getClaim("a".repeat(32))!.pagePath).toBeNull();
				const { claim } = remember(store, { text: "Ada hosts the Friday session.", kind: "relationship", person: "Ada" });
				expect(claim.pagePath).toBe("people/ada.md");
				expect(store.db.countByStatus("active")).toBe(2);
			} finally {
				store.db.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("save loop tolerance", () => {
	test("a padded call with empty optionals and a stray resolution saves on the first call", () => {
		withStore((store) => {
			// The airouter/default failure shape: resolution done with an empty closes field, repeated.
			// The first call must save. No retry loop is possible.
			const result = remember(store, {
				text: "User prefers the granite embedder for speed.",
				kind: "preference",
				supersedes: "",
				person: "",
				group: "  ",
				sourceQuote: "",
				closes: "",
				resolution: "done",
			});
			expect(result.claim.status).toBe("active");
			expect(result.closed).toBeUndefined();
			expect(store.db.countByStatus("active")).toBe(1);
		});
	});

});
