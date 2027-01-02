import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { renderClaim, renderForget, renderRemembered } from "../src/render.ts";
import { forget, injectionText, memoryFileName, openStore, pageSlug, remember, type MemoryStore } from "../src/store.ts";
import { expect } from "./expect.ts";

function withStore(run: (store: MemoryStore, root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "memory-people-"));
	const store = openStore(root);
	try {
		run(store, root);
	} finally {
		store.db.close();
		rmSync(root, { recursive: true, force: true });
	}
}

const pageText = (root: string, path: string) => readFileSync(join(root, path), "utf-8");
const peopleIndex = (root: string) => readFileSync(join(root, "people", "INDEX.md"), "utf-8");
const groupsIndex = (root: string) => readFileSync(join(root, "groups", "INDEX.md"), "utf-8");

describe("people and group pages", () => {
	test("remembering with a person creates the page, the index entry, and the spine path", () => {
		withStore((store, root) => {
			const { claim } = remember(store, {
				text: "Ada is in the play group and hosts the Friday session.",
				kind: "relationship",
				person: "Ada",
				now: new Date("2026-12-13T10:00:00.000Z"),
			});
			expect(claim.pagePath).toBe("people/ada.md");
			expect(store.db.getClaim(claim.id)!.pagePath).toBe("people/ada.md");
			const page = pageText(root, "people/ada.md");
			expect(page).toContain("# Ada");
			expect(page).toContain(`- 2026-12-13: Ada is in the play group and hosts the Friday session. <!-- claim:${claim.id} -->`);
			expect(peopleIndex(root)).toContain("[ada](ada.md) - Ada");
			expect(peopleIndex(root)).not.toContain("No entries yet.");
			// The claim still lands in MEMORY.md and the index injects at the next session start.
			expect(pageText(root, memoryFileName)).toContain("hosts the Friday session");
			expect(injectionText(root)).toContain("## People index");
			const rendered = renderClaim(claim, null, new Map());
			expect(rendered).toContain("- Page: `people/ada.md`");
			expect(renderRemembered(claim, false)).toContain("Also on people/ada.md.");
		});
	});

	test("a second fact for the same person appends to the one page", () => {
		withStore((store, root) => {
			remember(store, { text: "Ada hosts the Friday session.", kind: "relationship", person: "Ada" });
			const second = remember(store, { text: "Ada prefers cooperative games.", kind: "relationship", person: "ada" }).claim;
			expect(second.pagePath).toBe("people/ada.md");
			expect(readdirSync(join(root, "people")).filter((name) => name !== "INDEX.md")).toEqual(["ada.md"]);
			const page = pageText(root, "people/ada.md");
			expect(page).toContain("Ada hosts the Friday session.");
			expect(page).toContain("Ada prefers cooperative games.");
			expect(peopleIndex(root).split("\n").filter((line) => line.startsWith("- [")).length).toBe(1);
		});
	});

	test("remembering with a group creates and appends to the group page", () => {
		withStore((store, root) => {
			const first = remember(store, {
				text: "The play group has 8 to 10 players.",
				kind: "relationship",
				group: "Play group",
				now: new Date("2026-12-13T10:00:00.000Z"),
			}).claim;
			expect(first.pagePath).toBe("groups/play-group.md");
			expect(pageText(root, "groups/play-group.md")).toContain("# Play group");
			expect(pageText(root, "groups/play-group.md")).toContain("- 2026-12-13: The play group has 8 to 10 players.");
			expect(groupsIndex(root)).toContain("[play-group](play-group.md) - Play group");
			const second = remember(store, { text: "The play group meets on Friday evenings.", kind: "relationship", group: "Play group" }).claim;
			expect(second.pagePath).toBe("groups/play-group.md");
			expect(readdirSync(join(root, "groups")).filter((name) => name !== "INDEX.md")).toEqual(["play-group.md"]);
			expect(pageText(root, "groups/play-group.md")).toContain("meets on Friday evenings");
		});
	});

	test("a fact with both a person and a group lands on both pages", () => {
		withStore((store, root) => {
			const { claim } = remember(store, {
				text: "Ada joined the play group in November.",
				kind: "relationship",
				person: "Ada",
				group: "Play group",
			});
			expect(claim.pagePath).toBe("people/ada.md,groups/play-group.md");
			expect(pageText(root, "people/ada.md")).toContain("Ada joined the play group");
			expect(pageText(root, "groups/play-group.md")).toContain("Ada joined the play group");
			expect(renderClaim(claim, null, new Map())).toContain("- Page: `groups/play-group.md`");
		});
	});

	test("slug collisions give the second name its own page, and name variants reuse a page", () => {
		withStore((store, root) => {
			const first = remember(store, { text: "Ada Lovelace wrote the first algorithm.", person: "Ada Lovelace" }).claim;
			const second = remember(store, { text: "Ada-Lovelace is a different person in this test.", person: "Ada-Lovelace" }).claim;
			expect(first.pagePath).toBe("people/ada-lovelace.md");
			expect(second.pagePath).toBe("people/ada-lovelace-2.md");
			expect(pageText(root, "people/ada-lovelace.md")).toContain("# Ada Lovelace");
			expect(pageText(root, "people/ada-lovelace-2.md")).toContain("# Ada-Lovelace");
			const again = remember(store, { text: "Ada Lovelace also wrote notes on the Analytical Engine.", person: "ada  lovelace" }).claim;
			expect(again.pagePath).toBe("people/ada-lovelace.md");
			expect(peopleIndex(root)).toContain("[ada-lovelace-2](ada-lovelace-2.md)");
		});
	});

	test("a hand-written page is found by its heading", () => {
		withStore((store, root) => {
			writeFileSync(join(root, "people", "sam.md"), "# Sam\n\nMet at the Linux meetup.\n");
			const { claim } = remember(store, { text: "Sam maintains the group game server.", kind: "relationship", person: "Sam" });
			expect(claim.pagePath).toBe("people/sam.md");
			const page = pageText(root, "people/sam.md");
			expect(page).toContain("Met at the Linux meetup.");
			expect(page).toContain("Sam maintains the group game server.");
			expect(peopleIndex(root)).toContain("[sam](sam.md) - Sam");
		});
	});

	test("reinforcing a claim with a person adds the page line once", () => {
		withStore((store, root) => {
			const first = remember(store, { text: "Ada hosts the Friday session." }).claim;
			expect(first.pagePath).toBeNull();
			const second = remember(store, { text: "Ada hosts the Friday session.", person: "Ada" });
			expect(second.reinforced).toBe(true);
			expect(second.claim.pagePath).toBe("people/ada.md");
			const third = remember(store, { text: "Ada hosts the Friday session.", person: "Ada" });
			expect(third.reinforced).toBe(true);
			const lines = pageText(root, "people/ada.md").split("\n").filter((line) => line.includes(first.id));
			expect(lines.length).toBe(1);
			expect(store.db.search(["Friday session Ada"], 6).some((hit) => hit.path === "people/ada.md")).toBe(true);
		});
	});

	test("forget removes the page line and keeps the page", () => {
		withStore((store, root) => {
			const { claim } = remember(store, { text: "Ada hosts the Friday session.", kind: "relationship", person: "Ada" });
			remember(store, { text: "Ada prefers cooperative games.", kind: "relationship", person: "Ada" });
			const result = forget(store, claim.id);
			expect(result.pageLinesRemoved).toBe(1);
			expect(existsSync(join(root, "people", "ada.md"))).toBe(true);
			const page = pageText(root, "people/ada.md");
			expect(page).not.toContain("hosts the Friday session");
			expect(page).toContain("prefers cooperative games");
			expect(store.db.getClaim(claim.id)!.pagePath).toBeNull();
			expect(peopleIndex(root)).toContain("[ada](ada.md) - Ada");
			expect(renderForget(result.retracted, result.bulletsRemoved, result.dailyLinesRemoved, result.pageLinesRemoved)).toContain(
				"1 people or group page line",
			);
			expect(store.db.search(["Friday session"], 6).length).toBe(0);
		});
	});

	test("pageSlug folds accents and punctuation and never returns empty", () => {
		expect(pageSlug("Play group")).toBe("play-group");
		expect(pageSlug("Renée O'Neil")).toBe("renee-o-neil");
		expect(pageSlug("  --  ")).toBe("unnamed");
	});
});
