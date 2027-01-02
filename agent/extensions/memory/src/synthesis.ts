// The alignment synthesis: a short derived file that states who the user is, how they work, and
// how to act for them. The model writes it through the memory_write_synthesis tool. The extension
// tracks staleness and injects the file at session start. MEMORY.md stays the source of truth.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findSecret, memoryContentHash, synthesisFileName, synthesisStateFileName } from "./store.ts";

export { synthesisStateFileName } from "./store.ts";
export const synthesisMaxChars = 6000;

const minClaimsForSynthesis = 5;
const staleClaimDelta = 10;
const staleAgeDays = 7;

interface SynthesisState {
	memoryHash: string;
	claimCount: number;
	generatedAt: string;
}

function loadState(root: string): SynthesisState | null {
	const path = join(root, synthesisStateFileName);
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<SynthesisState>;
		if (typeof parsed.memoryHash !== "string" || typeof parsed.generatedAt !== "string") return null;
		return { memoryHash: parsed.memoryHash, claimCount: Number(parsed.claimCount) || 0, generatedAt: parsed.generatedAt };
	} catch {
		return null;
	}
}

export function synthesisExists(root: string): boolean {
	const path = join(root, synthesisFileName);
	return existsSync(path) && readFileSync(path, "utf-8").trim() !== "";
}

// Stale means the synthesis no longer matches MEMORY.md and enough changed to justify a rewrite.
// A store with too few claims never reports stale, so a new store does not nag.
export function synthesisStale(root: string, activeClaims: number, now = new Date()): boolean {
	if (activeClaims < minClaimsForSynthesis) return false;
	if (!synthesisExists(root)) return true;
	const state = loadState(root);
	if (!state) return true;
	if (state.memoryHash === memoryContentHash(root)) return false;
	const ageDays = (now.getTime() - Date.parse(state.generatedAt)) / (24 * 60 * 60 * 1000);
	return activeClaims - state.claimCount >= staleClaimDelta || ageDays >= staleAgeDays;
}

export function writeSynthesis(root: string, content: string, activeClaims: number, now = new Date()): void {
	const text = content.trim();
	if (!text) throw new Error("The synthesis content is empty.");
	if (text.length > synthesisMaxChars) {
		throw new Error(`The synthesis is ${text.length} characters. The limit is ${synthesisMaxChars}. Write a shorter synthesis.`);
	}
	const secret = findSecret(text);
	if (secret) throw new Error(`Refused: the synthesis contains a ${secret}. Memory never stores credentials.`);
	writeFileSync(join(root, synthesisFileName), `${text}\n`);
	const state: SynthesisState = { memoryHash: memoryContentHash(root), claimCount: activeClaims, generatedAt: now.toISOString() };
	writeFileSync(join(root, synthesisStateFileName), `${JSON.stringify(state, null, 2)}\n`);
}

export const synthesisPrompt = [
	"Write the alignment synthesis for long-term memory now.",
	"",
	"Read the injected long-term memory, the people and group indexes, and recent daily notes with memory_get when you need them. Then call memory_write_synthesis one time with the full synthesis text. Do not write the file with any other tool.",
	"",
	"The synthesis is a derived summary. MEMORY.md stays the source of truth. Cover these topics in order:",
	"- Who the user is and what they work on.",
	"- How the user works: tools, habits, and decision style.",
	"- Current projects and open commitments. Name recently closed commitments as closed, so finished work is not treated as open.",
	"- Preferences and boundaries that change how you act.",
	"- How to act for this user in the next session.",
	"",
	"Write brief, plain sentences. State only what the saved memory supports. Mark an uncertain point as uncertain. Keep the full text under 6000 characters. Do not include credentials, routine progress, or tool output.",
].join("\n");
