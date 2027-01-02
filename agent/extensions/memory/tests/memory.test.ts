import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { searchHistory } from "../src/history.ts";
import { renderClaim, renderSearch, renderUnclaimedLine } from "../src/render.ts";
import {
	claimIdFor,
	findSecret,
	forget,
	getLines,
	initStore,
	injectionText,
	memoryFileName,
	openStore,
	parseCitation,
	remember,
	reindex,
	type MemoryStore,
} from "../src/store.ts";
import { writeSynthesis } from "../src/synthesis.ts";
import { expect } from "./expect.ts";
import { makeOpthistSession } from "./opthist-fixture.ts";

function withStore(run: (store: MemoryStore, root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "memory-"));
	const store = openStore(root);
	try {
		run(store, root);
	} finally {
		store.db.close();
		rmSync(root, { recursive: true, force: true });
	}
}

const memoryText = (root: string) => readFileSync(join(root, memoryFileName), "utf-8");

describe("init", () => {
	test("creates the layout and templates, and a second init changes nothing", () => {
		const root = mkdtempSync(join(tmpdir(), "memory-"));
		try {
			initStore(root);
			expect(existsSync(join(root, memoryFileName))).toBe(true);
			expect(existsSync(join(root, "people", "INDEX.md"))).toBe(true);
			expect(existsSync(join(root, "groups", "INDEX.md"))).toBe(true);
			expect(existsSync(join(root, "daily"))).toBe(true);
			const before = memoryText(root);
			initStore(root);
			expect(memoryText(root)).toBe(before);
			expect(before).toContain("## Facts");
			expect(before).toContain("## Preferences");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an empty store injects the discipline block alone", () => {
		withStore((_store, root) => {
			const text = injectionText(root);
			expect(text).toContain("## Memory discipline");
			expect(text).toContain("memory_remember");
			expect(text).not.toContain("## Long-term memory");
		});
	});
});

describe("secret guard", () => {
	test("finds credential shapes and leaves plain facts alone", () => {
		expect(findSecret("the password is stored in the vault")).toBeNull();
		expect(findSecret("password: hunter2")).toBe("password assignment");
		expect(findSecret("api_key = abc123")).toBe("API key or token assignment");
		expect(findSecret("SPC_EC=xyz; SPC_ST=abc")).toBe("session cookie value");
		expect(findSecret("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBe("bearer token");
	});

	test("remember refuses a credential and saves nothing", () => {
		withStore((store, root) => {
			expect(() => remember(store, { text: "User database password: hunter2" })).toThrow("Memory never stores credentials");
			expect(store.db.countByStatus("active")).toBe(0);
			expect(memoryText(root)).not.toContain("hunter2");
		});
	});
});

describe("remember", () => {
	test("saves a claim, a bullet with a marker, and a daily note, and search finds the claim", () => {
		withStore((store, root) => {
			const now = new Date("2026-12-05T10:00:00.000Z");
			const { claim, reinforced } = remember(store, {
				text: "User prefers CLI tooling over GUI tools.",
				kind: "preference",
				sourceQuote: "I prefer CLI tooling",
				sourceSession: "session-1",
				now,
			});
			expect(reinforced).toBe(false);
			expect(claim.id).toBe(claimIdFor("User prefers CLI tooling over GUI tools."));
			expect(claim.section).toBe("Preferences");
			expect(claim.memoryPath).toBe(memoryFileName);
			const lines = memoryText(root).split("\n");
			expect(lines[claim.memoryLine! - 1]).toContain("User prefers CLI tooling over GUI tools.");
			expect(lines[claim.memoryLine! - 1]).toContain(`<!-- claim:${claim.id} -->`);
			const daily = readFileSync(join(root, "daily", "2026-12-05.md"), "utf-8");
			expect(daily).toContain(`[claim:${claim.id}]`);
			const hits = store.db.search(["CLI tooling preference"], 6);
			const memoryHit = hits.find((hit) => hit.path === memoryFileName);
			expect(memoryHit === undefined).toBe(false);
			expect(memoryHit!.claimId).toBe(claim.id);
			expect(memoryHit!.claimStatus).toBe("active");
			expect(hits.some((hit) => hit.path === "daily/2026-12-05.md")).toBe(true);
		});
	});

	test("the same text reinforces instead of duplicating", () => {
		withStore((store, root) => {
			const first = remember(store, { text: "User builds an AI router.", now: new Date("2026-12-01T10:00:00.000Z") });
			const second = remember(store, { text: "User builds an AI router.", now: new Date("2026-12-05T10:00:00.000Z") });
			expect(second.reinforced).toBe(true);
			expect(second.claim.id).toBe(first.claim.id);
			expect(second.claim.firstSeen).toBe("2026-12-01T10:00:00.000Z");
			expect(second.claim.lastSeen).toBe("2026-12-05T10:00:00.000Z");
			expect(memoryText(root).split("\n").filter((line) => line.includes("AI router")).length).toBe(1);
			expect(store.db.countByStatus("active")).toBe(1);
		});
	});

	test("a section follows the kind by default and an explicit section wins", () => {
		withStore((store) => {
			expect(remember(store, { text: "Chose the userbot route.", kind: "decision" }).claim.section).toBe("Decisions");
			expect(remember(store, { text: "Will ship on Friday.", kind: "commitment" }).claim.section).toBe("Commitments");
			expect(remember(store, { text: "A custom placed fact.", section: "Projects" }).claim.section).toBe("Projects");
		});
	});
});

describe("supersession and explain", () => {
	test("superseding retires the old bullet, links both claims, and the chain has both", () => {
		withStore((store, root) => {
			const oldClaim = remember(store, { text: "User uses DBeaver for SQL." }).claim;
			const next = remember(store, { text: "User uses litecli for SQLite work.", supersedes: oldClaim.id }).claim;
			const retired = store.db.getClaim(oldClaim.id)!;
			expect(retired.status).toBe("superseded");
			expect(retired.replacedBy).toBe(next.id);
			expect(next.replaces).toBe(oldClaim.id);
			expect(memoryText(root)).not.toContain("DBeaver for SQL");
			expect(memoryText(root)).toContain("litecli for SQLite");
			expect(store.db.chainOf(next.id).map((claim) => claim.id)).toEqual([oldClaim.id, next.id]);
			const linked = new Map(store.db.chainOf(next.id).map((claim) => [claim.id, claim]));
			const rendered = renderClaim(next, null, linked);
			expect(rendered).toContain("## Replaces");
			expect(rendered).toContain(oldClaim.id);
			expect(rendered).toContain("Source quote: not recorded");
		});
	});

	test("only an active claim can be superseded", () => {
		withStore((store) => {
			const oldClaim = remember(store, { text: "First version of a fact." }).claim;
			remember(store, { text: "Second version of a fact.", supersedes: oldClaim.id });
			expect(() => remember(store, { text: "Third version.", supersedes: oldClaim.id })).toThrow("Only an active claim can be superseded");
		});
	});

	test("resolveClaim accepts a unique start and reports ambiguity", () => {
		withStore((store) => {
			const claim = remember(store, { text: "A resolvable fact." }).claim;
			expect(store.db.resolveClaim(claim.id.slice(0, 8)).id).toBe(claim.id);
			expect(() => store.db.resolveClaim("ffffffff")).toThrow("No claim matches");
		});
	});

	test("a line without a claim renders as unclaimed", () => {
		const rendered = renderUnclaimedLine("daily/2026-12-05.md", 3, "- a plain note");
		expect(rendered).toContain("No verified claim stands behind this memory");
		expect(rendered).toContain("daily/2026-12-05.md#L3");
	});
});

describe("forget", () => {
	test("retracts the whole chain and removes bullets, daily lines, and search hits", () => {
		withStore((store, root) => {
			const oldClaim = remember(store, { text: "User plays tennis on Sundays." }).claim;
			const next = remember(store, { text: "User plays badminton on Sundays.", supersedes: oldClaim.id }).claim;
			const result = forget(store, next.id);
			expect(result.retracted.map((claim) => claim.id)).toEqual([oldClaim.id, next.id]);
			expect(result.bulletsRemoved).toBe(1);
			expect(result.dailyLinesRemoved).toBe(2);
			expect(store.db.getClaim(next.id)!.status).toBe("retracted");
			expect(store.db.getClaim(oldClaim.id)!.status).toBe("retracted");
			expect(memoryText(root)).not.toContain("badminton");
			expect(store.db.search(["badminton Sundays"], 6).length).toBe(0);
			expect(() => forget(store, next.id)).toThrow("already retracted");
		});
	});
});

describe("get and citations", () => {
	test("parseCitation reads the common forms", () => {
		expect(parseCitation("MEMORY.md#L35")).toEqual({ path: "MEMORY.md", line: 35 });
		expect(parseCitation("daily/2026-12-05.md:3")).toEqual({ path: "daily/2026-12-05.md", line: 3 });
		expect(parseCitation("memory://md:MEMORY.md:35")).toEqual({ path: "MEMORY.md", line: 35 });
		expect(parseCitation("people/sam.md")).toEqual({ path: "people/sam.md", line: null });
	});

	test("getLines returns a numbered window and refuses a path outside the store", () => {
		withStore((store, root) => {
			remember(store, { text: "A fact for the window test." });
			const out = getLines(root, "MEMORY.md#L1", undefined, 3);
			expect(out).toContain("MEMORY.md lines 1 to 3 of");
			expect(out).toContain("1: # MEMORY.md");
			expect(() => getLines(root, "../outside.md")).toThrow("outside the memory store");
			expect(() => getLines(root, "missing.md")).toThrow("does not exist");
		});
	});
});

describe("search rendering and injection", () => {
	test("renderSearch shows both sections and the claim ID", () => {
		withStore((store) => {
			const { claim } = remember(store, { text: "User wants a memory system for Pi." });
			const hits = store.db.search(["memory system Pi"], 6);
			const rendered = renderSearch(hits, [], ["memory system Pi"]);
			expect(rendered).toContain("## Memories");
			expect(rendered).toContain(claim.id);
			expect(rendered).toContain(`memory://md:${memoryFileName}:${claim.memoryLine}`);
			expect(rendered).not.toContain("## Past conversations");
		});
	});

	test("injection includes MEMORY.md content after a save and respects the cap", () => {
		withStore((store, root) => {
			remember(store, { text: "User wants a memory system for Pi." });
			const text = injectionText(root);
			expect(text).toContain("## Long-term memory");
			expect(text).toContain("User wants a memory system for Pi.");
			expect(text).toContain("memory_search");
			const capped = injectionText(root, { memory: 50, index: 10 });
			expect(capped.length < text.length).toBe(true);
		});
	});

	test("injection includes the synthesis when the file exists, with its cap", () => {
		withStore((store, root) => {
			remember(store, { text: "User wants a memory system for Pi." });
			writeSynthesis(root, `# Synthesis\n\n${"Works from the Linux CLI. ".repeat(200)}`, 1);
			const text = injectionText(root);
			expect(text).toContain("## Synthesis");
			expect(text).toContain("Works from the Linux CLI.");
			const capped = injectionText(root, { synthesis: 40 });
			expect(capped.length < text.length).toBe(true);
		});
	});

	test("a hand-written daily line is searchable and has no claim", () => {
		withStore((store, root) => {
			writeFileSync(join(root, "daily", "2026-12-05.md"), "# 2026-12-05\n\n- bought a new keyboard\n");
			reindex(store);
			const hits = store.db.search(["new keyboard"], 6);
			expect(hits.length).toBe(1);
			expect(hits[0].claimId).toBeNull();
			expect(hits[0].path).toBe("daily/2026-12-05.md");
			expect(hits[0].line).toBe(3);
		});
	});
});

describe("past conversations", () => {
	test("searches a fixture opthist database and ignores other files", () => {
		const dir = mkdtempSync(join(tmpdir(), "opthist-"));
		try {
			makeOpthistSession(dir, "session-a", "/repo", [
				{ role: "user", text: "let us build a memory system for Pi" },
				{ role: "assistant", text: "unrelated text" },
			]);
			writeFileSync(join(dir, "notes.txt"), "memory system");
			writeFileSync(join(dir, "broken.sqlite"), "not a database");
			const hits = searchHistory(dir, ["memory system"], 6);
			expect(hits.length).toBe(1);
			expect(hits[0].session).toBe("session-a");
			expect(hits[0].entryId).toBe("e1");
			expect(hits[0].excerpt).toContain("memory system for Pi");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a missing opthist directory gives no hits", () => {
		expect(searchHistory(join(tmpdir(), "opthist-surely-missing"), ["memory"], 6)).toEqual([]);
	});
});

describe("corrections and provenance", () => {
	test("a superseded daily copy stays out of normal search and returns labeled in historical search", () => {
		withStore((store) => {
			const old = remember(store, { text: "User deploys the relay on Friday." }).claim;
			remember(store, { text: "User deploys the relay on Monday.", supersedes: old.id });
			const normal = store.db.search(["deploys relay"], 10);
			expect(normal.some((hit) => hit.claimId === old.id)).toBe(false);
			expect(normal.every((hit) => hit.claimStatus === "active" || hit.claimStatus === null)).toBe(true);
			const historical = store.db.search(["deploys relay"], 10, { historical: true });
			const oldHits = historical.filter((hit) => hit.claimId === old.id);
			expect(oldHits.length > 0).toBe(true);
			expect(oldHits.every((hit) => hit.claimStatus === "superseded")).toBe(true);
			const rendered = renderSearch(historical, [], ["deploys relay"]);
			expect(rendered).toContain("Status: superseded");
		});
	});

	test("retracted claims never return, even in historical search, and identical text cannot re-save", () => {
		withStore((store) => {
			const claim = remember(store, { text: "User keeps a spare key under the mat." }).claim;
			forget(store, claim.id);
			expect(store.db.search(["spare key"], 10)).toEqual([]);
			expect(store.db.search(["spare key"], 10, { historical: true })).toEqual([]);
			expect(() => remember(store, { text: "User keeps a spare key under the mat." })).toThrow("was forgotten");
		});
	});

	test("re-saving superseded text points at the current claim instead of reactivating", () => {
		withStore((store) => {
			const old = remember(store, { text: "User runs the relay on port 8765." }).claim;
			const current = remember(store, { text: "User runs the relay on port 8766.", supersedes: old.id }).claim;
			expect(() => remember(store, { text: "User runs the relay on port 8765." })).toThrow(current.id);
			const restored = remember(store, { text: "User runs the relay on port 8765.", supersedes: current.id });
			expect(restored.claim.status).toBe("active");
		});
	});

	test("an unclaimed line is labeled unclaimed, not active", () => {
		withStore((store, root) => {
			writeFileSync(join(root, "daily", "2026-12-05.md"), "# 2026-12-05\n\n- bought a new keyboard\n");
			reindex(store);
			const rendered = renderSearch(store.db.search(["new keyboard"], 6), [], ["new keyboard"]);
			expect(rendered).toContain("Status: unclaimed");
		});
	});

	test("quote verification flag is stored and rendered", () => {
		withStore((store) => {
			const verified = remember(store, {
				text: "User wants a memory system for Pi.",
				sourceQuote: "build me a memory system",
				quoteVerified: true,
				sourceSession: "s1",
			}).claim;
			expect(store.db.getClaim(verified.id)!.quoteVerified).toBe(true);
			const unverified = remember(store, {
				text: "User wants a faster embedder.",
				sourceQuote: "words never said",
				quoteVerified: false,
				sourceSession: "s1",
			}).claim;
			expect(store.db.getClaim(unverified.id)!.quoteVerified).toBe(false);
			const rendered = renderClaim(unverified, null, new Map());
			expect(rendered).toContain("unverified: not found in the source session");
		});
	});
});
