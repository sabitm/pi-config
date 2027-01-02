// The memory store: file layout, initialization, remember, forget, and the line-level reads that
// memory_get and memory_explain use. The store root holds MEMORY.md, daily notes, people and group
// pages, and the SQLite spine from db.ts. No Pi imports, so tests can use this file directly.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { type Claim, type ClaimKind, MemoryDb } from "./db.ts";
import type { Embedder } from "./embed.ts";
import { findSecret } from "./secrets.ts";

export { findSecret } from "./secrets.ts";

export const memoryFileName = "MEMORY.md";
export const synthesisFileName = "SYNTHESIS.md";
export const databaseFileName = "memory.sqlite";
export const claimMarker = (id: string) => `<!-- claim:${id} -->`;

export const defaultSections = ["Facts", "Preferences", "Decisions", "Commitments"];

const memoryTemplate = [
	"# MEMORY.md",
	"",
	"Curated long-term memory: durable facts, preferences, decisions, and commitments.",
	"Routine progress and tool output do not belong here. Edit this file by hand or with memory_remember.",
	"",
	...defaultSections.flatMap((section) => [`## ${section}`, ""]),
].join("\n");

const indexTemplate = (title: string) => `# ${title} Index\n\nNo entries yet.\n`;

export interface MemoryStore {
	root: string;
	db: MemoryDb;
}

export function storePaths(root: string) {
	return {
		root,
		memoryFile: join(root, memoryFileName),
		databaseFile: join(root, databaseFileName),
		dailyDir: join(root, "daily"),
		peopleDir: join(root, "people"),
		groupsDir: join(root, "groups"),
	};
}

// Creates the layout and template files when they are missing. Existing files stay unchanged.
export function initStore(root: string): void {
	const paths = storePaths(root);
	for (const dir of [root, paths.dailyDir, paths.peopleDir, paths.groupsDir]) mkdirSync(dir, { recursive: true });
	if (!existsSync(paths.memoryFile)) writeFileSync(paths.memoryFile, memoryTemplate);
	if (!existsSync(join(paths.peopleDir, "INDEX.md"))) writeFileSync(join(paths.peopleDir, "INDEX.md"), indexTemplate("People"));
	if (!existsSync(join(paths.groupsDir, "INDEX.md"))) writeFileSync(join(paths.groupsDir, "INDEX.md"), indexTemplate("Groups"));
}

export interface IndexResult {
	people: number;
	groups: number;
	changed: boolean;
}

function regenerateIndex(dir: string, title: string): { pages: number; changed: boolean } {
	mkdirSync(dir, { recursive: true });
	const pages = readdirSync(dir)
		.filter((name) => name.endsWith(".md") && name !== "INDEX.md")
		.sort();
	const lines = pages.map((name) => {
		const text = readFileSync(join(dir, name), "utf-8");
		const heading = text.split("\n").find((line) => line.startsWith("# "));
		const first = text.split("\n").find((line) => line.trim() !== "" && !line.startsWith("#"));
		const summary = (heading ? heading.slice(2) : (first ?? name.replace(/\.md$/, ""))).trim().slice(0, 120);
		return `- [${name.replace(/\.md$/, "")}](${name}) - ${summary}`;
	});
	const content = lines.length > 0 ? `# ${title} Index\n\n${lines.join("\n")}\n` : `# ${title} Index\n\nNo entries yet.\n`;
	const indexPath = join(dir, "INDEX.md");
	const current = existsSync(indexPath) ? readFileSync(indexPath, "utf-8") : null;
	if (current === content) return { pages: pages.length, changed: false };
	writeFileSync(indexPath, content);
	return { pages: pages.length, changed: true };
}

// Rebuilds the people and group indexes from the pages on disk. A page is one Markdown file. The
// index line carries the page heading, or its first text line when it has no heading. This lives in
// the store, not tidy, because remember regenerates the index the moment a page is created.
export function regenerateIndexes(root: string): IndexResult {
	const paths = storePaths(root);
	const people = regenerateIndex(paths.peopleDir, "People");
	const groups = regenerateIndex(paths.groupsDir, "Groups");
	return { people: people.pages, groups: groups.pages, changed: people.changed || groups.changed };
}

export function openStore(root: string, options: { vecExtensionPath?: string | null } = {}): MemoryStore {
	initStore(root);
	return { root, db: new MemoryDb(storePaths(root).databaseFile, options) };
}

// Every indexable Markdown file under the root, as paths relative to the root with forward slashes.
export function markdownFiles(root: string): string[] {
	const found: string[] = [];
	const walk = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".md")) found.push(relative(root, full).split(sep).join("/"));
		}
	};
	walk(root);
	return found.sort();
}

export function readLines(root: string, path: string): string[] {
	return readFileSync(join(root, path), "utf-8").split("\n");
}

// Every non-empty line of every Markdown file in the store, with its 1-based line number.
export function indexedLines(root: string): { path: string; line: number; content: string }[] {
	const lines: { path: string; line: number; content: string }[] = [];
	for (const path of markdownFiles(root)) {
		// The synthesis is a derived summary, not a source. It stays out of search and embeddings,
		// so a stale synthesis cannot supply a corrected or forgotten fact through recall.
		if (path === synthesisFileName) continue;
		readLines(root, path).forEach((content, index) => {
			if (content.trim() !== "") lines.push({ path, line: index + 1, content });
		});
	}
	return lines;
}

// Rebuilds the search index from the current files. Line numbers in claims that point into MEMORY.md
// are refreshed first, because edits and forget change them. A claim whose bullet is gone keeps its
// last known position and is reported by memory_explain as an unlocated line.
export function reindex(store: MemoryStore): void {
	const lines = indexedLines(store.root);
	const memoryLines = readLines(store.root, memoryFileName);
	for (const claim of store.db.allClaims()) {
		if (claim.memoryPath !== memoryFileName || claim.status === "retracted") continue;
		const at = memoryLines.findIndex((line) => line.includes(claimMarker(claim.id)));
		if (at !== -1 && at + 1 !== claim.memoryLine) {
			claim.memoryLine = at + 1;
			store.db.updateClaim(claim);
		}
	}
	store.db.rebuildIndex(lines);
}

export function claimIdFor(text: string): string {
	return createHash("sha256").update(text.trim().toLowerCase().replace(/\s+/g, " ")).digest("hex").slice(0, 32);
}

export interface RememberInput {
	text: string;
	kind?: ClaimKind;
	section?: string;
	confidence?: number;
	sourceQuote?: string;
	// Result of checking sourceQuote against the source session transcript. Null or absent means
	// the check was not possible. The label is stored and shown by memory_explain.
	quoteVerified?: boolean | null;
	sourceSession?: string;
	supersedes?: string;
	// The person or group a relationship fact is about, named as the user stated it. The claim also
	// lands on that page under people/ or groups/, and the index regenerates at once.
	person?: string;
	group?: string;
	// The claim ID of an open commitment this fact closes. The fact is the outcome, recorded as a
	// superseding claim. The commitment leaves MEMORY.md with status done, or cancelled when
	// resolution says so.
	closes?: string;
	resolution?: "done" | "cancelled";
	now?: Date;
}

export interface RememberResult {
	claim: Claim;
	reinforced: boolean;
	// The commitment this save closed, when closes was given.
	closed?: Claim;
}

// Inserts the bullet for a claim at the end of its section in MEMORY.md and returns the 1-based line.
// A missing section is created at the end of the file.
function insertBullet(root: string, section: string, bullet: string): number {
	const path = storePaths(root).memoryFile;
	const lines = readFileSync(path, "utf-8").split("\n");
	const heading = `## ${section}`;
	let headingAt = lines.findIndex((line) => line.trim() === heading);
	if (headingAt === -1) {
		if (lines[lines.length - 1] !== "") lines.push("");
		lines.push(heading, "");
		headingAt = lines.length - 2;
	}
	let insertAt = lines.length;
	for (let i = headingAt + 1; i < lines.length; i++) {
		if (lines[i].startsWith("## ")) {
			insertAt = i;
			break;
		}
	}
	// Trailing blank lines of the section stay after the new bullet.
	while (insertAt > headingAt + 1 && lines[insertAt - 1].trim() === "") insertAt--;
	lines.splice(insertAt, 0, bullet);
	writeFileSync(path, lines.join("\n"));
	return insertAt + 1;
}

const dayOf = (date: Date) => date.toISOString().slice(0, 10);

function appendDaily(root: string, date: Date, line: string): void {
	const path = join(storePaths(root).dailyDir, `${dayOf(date)}.md`);
	if (!existsSync(path)) writeFileSync(path, `# ${dayOf(date)}\n\n`);
	const current = readFileSync(path, "utf-8");
	writeFileSync(path, `${current.endsWith("\n") ? current : `${current}\n`}${line}\n`);
}

export function pageSlug(name: string): string {
	const slug = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "unnamed";
}

const normalizeName = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

// Finds the page for a person or group name, or the free path for a new page. A page belongs to a
// name when its heading matches the name, so a hand-written page is found too. Two different names
// can slug to the same file name. A taken slug with a different heading moves to slug-2, slug-3,
// and so on, so one person never lands on another person's page.
function pagePathFor(root: string, kind: "people" | "groups", name: string): string {
	const paths = storePaths(root);
	const dir = kind === "people" ? paths.peopleDir : paths.groupsDir;
	mkdirSync(dir, { recursive: true });
	const wanted = normalizeName(name);
	for (const file of readdirSync(dir)
		.filter((entry) => entry.endsWith(".md") && entry !== "INDEX.md")
		.sort()) {
		const heading = readFileSync(join(dir, file), "utf-8")
			.split("\n")
			.find((line) => line.startsWith("# "));
		if (heading && normalizeName(heading.slice(2)) === wanted) return `${kind}/${file}`;
	}
	const base = pageSlug(name);
	let candidate = `${base}.md`;
	for (let n = 2; existsSync(join(dir, candidate)); n++) candidate = `${base}-${n}.md`;
	return `${kind}/${candidate}`;
}

// Appends the dated claim line to a page, creating the page with a stub header on first use.
// Returns false when the page already carries this claim, so a reinforcement adds no duplicate line.
function appendToPage(root: string, pagePath: string, name: string, date: Date, claim: Claim): boolean {
	const full = join(root, pagePath);
	if (!existsSync(full)) writeFileSync(full, `# ${name.trim().replace(/\s+/g, " ")}\n\n`);
	const current = readFileSync(full, "utf-8");
	if (current.includes(claimMarker(claim.id))) return false;
	const line = `- ${dayOf(date)}: ${claim.text} ${claimMarker(claim.id)}`;
	writeFileSync(full, `${current.endsWith("\n") ? current : `${current}\n`}${line}\n`);
	return true;
}

// Appends the claim to the named person and group pages and records the page paths on the claim.
// The indexes regenerate at once, so a new page is listed before the next tidy or session start.
// Returns true when a page file changed. The caller persists the claim and reindexes.
function attachPages(store: MemoryStore, claim: Claim, input: RememberInput, now: Date): boolean {
	const paths = new Set(claim.pagePath ? claim.pagePath.split(",") : []);
	let touched = false;
	for (const [kind, name] of [
		["people", input.person],
		["groups", input.group],
	] as const) {
		if (!name?.trim()) continue;
		const pagePath = pagePathFor(store.root, kind, name);
		if (appendToPage(store.root, pagePath, name, now, claim)) touched = true;
		paths.add(pagePath);
	}
	if (paths.size > 0) claim.pagePath = [...paths].join(",");
	if (touched) regenerateIndexes(store.root);
	return touched;
}

// Closes an open commitment: the outcome claim supersedes it, the commitment keeps its row with
// status done or cancelled, and its bullet leaves MEMORY.md. Provenance stays in the chain.
function closeCommitment(store: MemoryStore, closing: Claim, outcome: Claim, input: RememberInput, stamp: string): void {
	closing.status = input.resolution ?? "done";
	closing.replacedBy = outcome.id;
	closing.lastSeen = stamp;
	store.db.updateClaim(closing);
	removeBullet(store.root, closing);
	if (!outcome.replaces) outcome.replaces = closing.id;
}

// Saves one durable fact. The same normalized text reinforces the existing claim instead of creating
// a duplicate. A supersedes value retires the named claim and links both claims to each other. A
// person or group value also appends the claim to that page. A closes value ends an open commitment
// with this fact as its outcome.
export function remember(store: MemoryStore, rawInput: RememberInput): RememberResult {
	// Empty optional fields mean absent. Some models pad every optional field on every call, and a
	// padded call must still save. A resolution without closes is ignored for the same reason: the
	// close tool owns closing, and a stray resolution must not block an ordinary save.
	const clean = (value: string | undefined): string | undefined => {
		const trimmed = value?.trim();
		return trimmed ? trimmed : undefined;
	};
	const input: RememberInput = {
		...rawInput,
		supersedes: clean(rawInput.supersedes),
		person: clean(rawInput.person),
		group: clean(rawInput.group),
		sourceQuote: clean(rawInput.sourceQuote),
		closes: clean(rawInput.closes),
	};
	if (!input.closes) input.resolution = undefined;
	const text = input.text.trim();
	if (!text) throw new Error("The memory text is empty.");
	if (input.closes && input.supersedes) {
		throw new Error("Pass closes or supersedes, not both. closes ends a commitment with its outcome. supersedes replaces a claim with a corrected fact.");
	}
	const secret =
		findSecret(text) ??
		(input.sourceQuote ? findSecret(input.sourceQuote) : null) ??
		(input.person ? findSecret(input.person) : null) ??
		(input.group ? findSecret(input.group) : null);
	if (secret) throw new Error(`Refused: the text contains a ${secret}. Memory never stores credentials. Rephrase the fact without the secret value.`);
	const now = input.now ?? new Date();
	const stamp = now.toISOString();
	const id = claimIdFor(text);
	// The commitment resolves first, so a bad closes value fails before anything is written.
	let closing: Claim | undefined;
	if (input.closes) {
		closing = store.db.resolveClaim(input.closes);
		if (closing.id === id) throw new Error("The outcome text is the same as the commitment. State what happened, not the commitment again.");
		if (closing.kind !== "commitment") {
			throw new Error(`Claim ${closing.id} is a ${closing.kind}, not a commitment. Only a commitment can be closed. Use supersedes to replace another claim.`);
		}
		if (closing.status !== "active") throw new Error(`Commitment ${closing.id} is already ${closing.status}. Only an open commitment can be closed.`);
	}
	const existing = store.db.getClaim(id);
	// An outcome that already replaces a different claim belongs to that claim's provenance chain.
	// Closing with it would merge the two chains, so forgetting the commitment would retract the
	// unrelated claim too. Refuse before anything is written; a rephrased outcome closes cleanly.
	if (closing && existing?.replaces && existing.replaces !== closing.id) {
		throw new Error(
			`The outcome text already replaces claim ${existing.replaces}, so it cannot also close commitment ${closing.id}. Rephrase the outcome so it is its own claim.`,
		);
	}
	if (existing && existing.status === "active") {
		existing.lastSeen = stamp;
		existing.reinforceCount += 1;
		if (input.sourceQuote) {
			existing.sourceQuote = input.sourceQuote;
			existing.quoteVerified = input.quoteVerified ?? null;
		}
		if (input.sourceSession) existing.sourceSession = input.sourceSession;
		// The outcome was saved as its own fact before. It still closes the commitment and links to it.
		if (closing) closeCommitment(store, closing, existing, input, stamp);
		const touched = attachPages(store, existing, input, now);
		store.db.updateClaim(existing);
		if (closing) {
			appendDaily(store.root, now, `- [claim:${id}] ${text} (closes ${closing.id}, ${closing.status})`);
			reindex(store);
			return { claim: existing, reinforced: true, closed: closing };
		}
		if (touched) reindex(store);
		return { claim: existing, reinforced: true };
	}
	let replaced: Claim | undefined;
	if (input.supersedes) {
		replaced = store.db.resolveClaim(input.supersedes);
		if (replaced.status !== "active") throw new Error(`Claim ${replaced.id} is ${replaced.status}. Only an active claim can be superseded.`);
	}
	const section = input.section?.trim() || (input.kind === "preference" ? "Preferences" : input.kind === "decision" ? "Decisions" : input.kind === "commitment" ? "Commitments" : "Facts");
	const claim: Claim = {
		id,
		text,
		kind: input.kind ?? "fact",
		section,
		status: "active",
		confidence: input.confidence ?? 1,
		sourceQuote: input.sourceQuote ?? null,
		quoteVerified: input.sourceQuote ? (input.quoteVerified ?? null) : null,
		sourceSession: input.sourceSession ?? null,
		firstSeen: stamp,
		lastSeen: stamp,
		replaces: replaced?.id ?? closing?.id ?? null,
		replacedBy: null,
		memoryPath: memoryFileName,
		memoryLine: null,
		pagePath: existing?.pagePath ?? null,
		reinforceCount: existing?.reinforceCount ?? 0,
	};
	if (existing && existing.status === "superseded" && replaced && existing.replacedBy === replaced.id) {
		// An explicit restore: the superseded text supersedes its own replacement. The row keeps
		// its ID and first-seen date, and the chain gains a new link instead of merging.
		claim.firstSeen = existing.firstSeen;
		store.db.updateClaim(claim);
	} else if (existing) {
		// The same text exists with a non-active status. It does not silently re-enter recall.
		// Forget is final for identical text, and a superseded text returns only as an explicit
		// correction that supersedes the current claim.
		if (existing.status === "retracted") {
			throw new Error(`Claim ${existing.id} was forgotten and stays retracted. Do not save the same text again.`);
		}
		if (existing.status === "superseded") {
			throw new Error(
				`Claim ${existing.id} was superseded by ${existing.replacedBy}. To restore this text, save it with supersedes set to ${existing.replacedBy}.`,
			);
		}
		throw new Error(
			`Claim ${existing.id} is a closed commitment (${existing.status}). Save a new commitment with new wording to reopen the work.`,
		);
	} else {
		store.db.insertClaim(claim);
	}
	if (replaced) {
		replaced.status = "superseded";
		replaced.replacedBy = id;
		replaced.lastSeen = stamp;
		store.db.updateClaim(replaced);
		removeBullet(store.root, replaced);
	}
	if (closing) closeCommitment(store, closing, claim, input, stamp);
	claim.memoryLine = insertBullet(store.root, section, `- ${text} ${claimMarker(id)}`);
	attachPages(store, claim, input, now);
	store.db.updateClaim(claim);
	const note = replaced ? ` (supersedes ${replaced.id})` : closing ? ` (closes ${closing.id}, ${closing.status})` : "";
	appendDaily(store.root, now, `- [claim:${id}] ${text}${note}`);
	reindex(store);
	return { claim, reinforced: false, closed: closing };
}

// Removes the bullet line of one claim from MEMORY.md. Returns false when the bullet is not there.
export function removeBullet(root: string, claim: Claim): boolean {
	const path = storePaths(root).memoryFile;
	if (!existsSync(path)) return false;
	const lines = readFileSync(path, "utf-8").split("\n");
	const at = lines.findIndex((line) => line.includes(claimMarker(claim.id)));
	if (at === -1) return false;
	lines.splice(at, 1);
	writeFileSync(path, lines.join("\n"));
	return true;
}

// Removes every daily-note line that carries one of the given claim IDs.
function removeDailyLines(root: string, ids: Set<string>): number {
	const paths = storePaths(root);
	let removed = 0;
	if (!existsSync(paths.dailyDir)) return 0;
	for (const name of readdirSync(paths.dailyDir)) {
		if (!name.endsWith(".md")) continue;
		const path = join(paths.dailyDir, name);
		const lines = readFileSync(path, "utf-8").split("\n");
		const kept = lines.filter((line) => {
			const match = line.match(/\[claim:([0-9a-f]{32})\]/);
			if (match && ids.has(match[1])) {
				removed++;
				return false;
			}
			return true;
		});
		if (kept.length !== lines.length) writeFileSync(path, kept.join("\n"));
	}
	return removed;
}

// Removes every people or group page line that carries one of the given claim IDs. The page file
// itself stays, even when its last claim line leaves. The user deletes pages by hand.
function removePageLines(root: string, ids: Set<string>): number {
	const paths = storePaths(root);
	let removed = 0;
	for (const dir of [paths.peopleDir, paths.groupsDir]) {
		if (!existsSync(dir)) continue;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".md") || name === "INDEX.md") continue;
			const path = join(dir, name);
			const lines = readFileSync(path, "utf-8").split("\n");
			const kept = lines.filter((line) => {
				const match = line.match(/<!-- claim:([0-9a-f]{32}) -->/);
				if (match && ids.has(match[1])) {
					removed++;
					return false;
				}
				return true;
			});
			if (kept.length !== lines.length) writeFileSync(path, kept.join("\n"));
		}
	}
	return removed;
}

export interface ForgetResult {
	retracted: Claim[];
	bulletsRemoved: number;
	dailyLinesRemoved: number;
	pageLinesRemoved: number;
}

// Retracts the whole linked chain of the target claim and removes its active copies from MEMORY.md,
// the daily notes, and the people and group pages. The claim rows stay in the database with status
// retracted, so memory_explain can still show what was removed and when. The search index is
// rebuilt without the removed lines.
export function forget(store: MemoryStore, target: string): ForgetResult {
	const claim = store.db.resolveClaim(target);
	const chain = store.db.chainOf(claim.id).filter((item) => item.status !== "retracted");
	if (chain.length === 0) throw new Error(`Claim ${claim.id} is already retracted.`);
	let bulletsRemoved = 0;
	for (const item of chain) {
		if (removeBullet(store.root, item)) bulletsRemoved++;
	}
	const ids = new Set(chain.map((item) => item.id));
	const dailyLinesRemoved = removeDailyLines(store.root, ids);
	const pageLinesRemoved = removePageLines(store.root, ids);
	if (pageLinesRemoved > 0) regenerateIndexes(store.root);
	const stamp = new Date().toISOString();
	for (const item of chain) {
		item.status = "retracted";
		item.lastSeen = stamp;
		item.pagePath = null;
		store.db.updateClaim(item);
	}
	reindex(store);
	return { retracted: chain, bulletsRemoved, dailyLinesRemoved, pageLinesRemoved };
}

// Resolves a user-given path against the store root and refuses a path outside the root.
export function resolveInside(root: string, path: string): { relativePath: string; fullPath: string } {
	const clean = path.replace(/^~\//, "");
	const fullPath = resolve(root, clean);
	const relativePath = relative(root, fullPath).split(sep).join("/");
	if (relativePath.startsWith("..") || relativePath === "") throw new Error(`Path "${path}" is outside the memory store.`);
	return { relativePath, fullPath };
}

export interface Citation {
	path: string;
	line: number | null;
}

// Parses "MEMORY.md#L35", "MEMORY.md:35", a memory:// URI, or a plain path.
export function parseCitation(target: string): Citation {
	const trimmed = target.trim();
	const uri = trimmed.match(/^memory:\/\/md:(.+):(\d+)$/);
	if (uri) return { path: uri[1], line: Number(uri[2]) };
	const hash = trimmed.match(/^(.+?)#L(\d+)$/);
	if (hash) return { path: hash[1], line: Number(hash[2]) };
	const colon = trimmed.match(/^(.+?\.md):(\d+)$/);
	if (colon) return { path: colon[1], line: Number(colon[2]) };
	return { path: trimmed, line: null };
}

export function getLines(root: string, target: string, fromLine?: number, lineCount?: number): string {
	const citation = parseCitation(target);
	const { relativePath, fullPath } = resolveInside(root, citation.path);
	if (!existsSync(fullPath)) throw new Error(`${relativePath} does not exist in the memory store.`);
	const lines = readFileSync(fullPath, "utf-8").split("\n");
	const start = fromLine ?? citation.line ?? 1;
	if (!Number.isInteger(start) || start < 1 || start > lines.length) throw new Error(`Line ${start} does not exist. ${relativePath} has ${lines.length} lines.`);
	const count = lineCount ?? 20;
	const end = Math.min(lines.length, start + count - 1);
	const body = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n");
	return `${relativePath} lines ${start} to ${end} of ${lines.length}.\n\n${body}`;
}

// The discipline block is injected even when the store is empty. A fresh store must still teach
// the model to save the first fact.
export const disciplineText = [
	"## Memory discipline",
	"",
	"Use the current conversation and loaded memory first. Use memory_search only when relevant saved information is missing, uncertain, or needs verification. Do not repeat a lookup if a previous result still answers the question. Use memory_get only when a search hit lacks context you need.",
	"Save each durable fact, preference, decision, commitment, or relationship fact with memory_remember before your final message of the turn. When a new fact replaces a saved claim, pass the old claim ID as supersedes. When a relationship fact names a person or a group, pass person or group with the name the user stated. Do not infer a relationship the user did not state. When a commitment finishes or is dropped, close it with memory_close_commitment: pass the commitment claim ID and the outcome text. Do not save routine progress, tool output, temporary state, or any credential.",
].join("\n");

// The content that before_agent_start injects: MEMORY.md, the synthesis, the people and group
// indexes, and the discipline block. Each part has a character cap. A store with no bullet in
// MEMORY.md injects the discipline block alone.
export const synthesisStateFileName = "synthesis-state.json";

export function memoryContentHash(root: string): string {
	const path = storePaths(root).memoryFile;
	return createHash("sha256").update(existsSync(path) ? readFileSync(path, "utf-8") : "").digest("hex");
}

// The synthesis injects only while MEMORY.md is byte-identical to the file it was derived from.
// Any correction, forget, or new save changes the hash and stops injection at once, until the
// synthesis is rewritten. A missing state file means the synthesis cannot be proven current.
export function synthesisIsCurrent(root: string): boolean {
	const statePath = join(root, synthesisStateFileName);
	if (!existsSync(statePath) || !existsSync(join(root, synthesisFileName))) return false;
	try {
		const state = JSON.parse(readFileSync(statePath, "utf-8")) as { memoryHash?: unknown };
		return typeof state.memoryHash === "string" && state.memoryHash === memoryContentHash(root);
	} catch {
		return false;
	}
}

export function injectionText(root: string, caps: Partial<{ memory: number; synthesis: number; index: number }> = {}): string {
	const limits = { memory: 8000, synthesis: 3000, index: 1200, ...caps };
	const paths = storePaths(root);
	const parts: string[] = [];
	if (existsSync(paths.memoryFile)) {
		const memory = readFileSync(paths.memoryFile, "utf-8");
		if (memory.split("\n").some((line) => line.startsWith("- "))) {
			parts.push(`## Long-term memory\n\n${memory.slice(0, limits.memory).trim()}`);
		}
	}
	const synthesisFile = join(root, synthesisFileName);
	if (existsSync(synthesisFile) && synthesisIsCurrent(root)) {
		const synthesis = readFileSync(synthesisFile, "utf-8").trim();
		if (synthesis) parts.push(`## Synthesis\n\n${synthesis.slice(0, limits.synthesis)}`);
	}
	for (const [label, file] of [["People", join(paths.peopleDir, "INDEX.md")], ["Groups", join(paths.groupsDir, "INDEX.md")]] as const) {
		if (!existsSync(file)) continue;
		const text = readFileSync(file, "utf-8").trim();
		if (text && !text.includes("No entries yet.")) parts.push(`## ${label} index\n\n${text.slice(0, limits.index)}`);
	}
	parts.push(disciplineText);
	return parts.join("\n\n");
}

export interface EmbedSyncResult {
	embedded: number;
	removed: number;
	total: number;
	vecActive: boolean;
}

const contentHash = (content: string) => createHash("sha256").update(content).digest("hex");

// Brings the stored embeddings in line with the current indexed lines. A line is embedded only
// when its content hash changed, so a repeat sync costs no endpoint calls. Embeddings for lines
// that left the index are removed. The vec0 mirror is rebuilt at the end when sqlite-vec is loaded.
export async function syncEmbeddings(store: MemoryStore, embedder: Embedder): Promise<EmbedSyncResult> {
	const lines = indexedLines(store.root);
	const stored = new Map(store.db.storedEmbeddings(embedder.name).map((item) => [`${item.path}:${item.line}`, item.hash]));
	const validKeys = new Set(lines.map((line) => `${line.path}:${line.line}`));
	const removed = store.db.pruneEmbeddings(embedder.name, validKeys);
	const pending = lines.filter((line) => stored.get(`${line.path}:${line.line}`) !== contentHash(line.content));
	const batchSize = 64;
	for (let start = 0; start < pending.length; start += batchSize) {
		const batch = pending.slice(start, start + batchSize);
		const vectors = await embedder.embed(batch.map((line) => line.content), "passage");
		if (embedder.dimensions) store.db.ensureVecTable(embedder.dimensions);
		batch.forEach((line, index) => store.db.upsertEmbedding(line.path, line.line, embedder.name, contentHash(line.content), vectors[index]));
	}
	if (embedder.dimensions) {
		store.db.ensureVecTable(embedder.dimensions);
		store.db.syncVecTable(embedder.name);
	}
	return { embedded: pending.length, removed, total: store.db.embeddingCount(embedder.name), vecActive: store.db.hasVec };
}

export function storeStatus(root: string): { files: number; claims: Record<string, number> } {
	const store = openStore(root);
	try {
		return {
			files: markdownFiles(root).length,
			claims: {
				active: store.db.countByStatus("active"),
				superseded: store.db.countByStatus("superseded"),
				retracted: store.db.countByStatus("retracted"),
				done: store.db.countByStatus("done"),
				cancelled: store.db.countByStatus("cancelled"),
			},
		};
	} finally {
		store.db.close();
	}
}
