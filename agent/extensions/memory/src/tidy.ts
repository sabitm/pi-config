// Consolidation analysis for /memory tidy: near-duplicate active claims, stale commitments, and
// recently closed commitments. The analysis is report-only. Merges go through the existing
// memory_remember supersedes path, and deletions stay with the user through /memory forget.
import type { Claim } from "./db.ts";
import type { MemoryStore } from "./store.ts";

// Index regeneration lives in the store, because remember regenerates the people and group
// indexes the moment a page is created. Re-exported here for the tidy callers.
export { regenerateIndexes, type IndexResult } from "./store.ts";

export interface DuplicatePair {
	a: Claim;
	b: Claim;
	similarity: number;
}

export interface ClosedCommitment {
	commitment: Claim;
	outcome: Claim | null;
}

export interface TidyReport {
	activeClaims: number;
	method: "embeddings" | "text";
	threshold: number;
	duplicates: DuplicatePair[];
	staleCommitments: Claim[];
	recentlyClosed: ClosedCommitment[];
	claimsChecked: number;
	truncated: boolean;
}

const maxClaimsChecked = 1500;
const maxPairsReported = 20;
export const staleCommitmentDays = 30;

export function tidyThreshold(env: Record<string, string | undefined> = process.env): number {
	const parsed = Number(env.MEMORY_TIDY_THRESHOLD);
	return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : 0.92;
}

export function staleCommitments(store: MemoryStore, now = new Date()): Claim[] {
	const cutoff = now.getTime() - staleCommitmentDays * 24 * 60 * 60 * 1000;
	return store.db
		.allClaims()
		.filter((claim) => claim.status === "active" && claim.kind === "commitment" && Date.parse(claim.lastSeen) < cutoff);
}

// Commitments closed in the last 30 days, newest first, with their outcome claims. The tidy report
// and the synthesis use this list so finished work stops being treated as open. A closed commitment
// is never stale: staleCommitments only takes active claims.
export function recentlyClosedCommitments(store: MemoryStore, now = new Date()): ClosedCommitment[] {
	const cutoff = now.getTime() - staleCommitmentDays * 24 * 60 * 60 * 1000;
	const all = store.db.allClaims();
	const byId = new Map(all.map((claim) => [claim.id, claim]));
	return all
		.filter(
			(claim) =>
				claim.kind === "commitment" &&
				(claim.status === "done" || claim.status === "cancelled") &&
				Date.parse(claim.lastSeen) >= cutoff,
		)
		.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
		.map((commitment) => {
			// Follow corrections to the current outcome, so tidy and synthesis never quote
			// superseded wording. The provenance links themselves stay untouched.
			let outcome = commitment.replacedBy ? (byId.get(commitment.replacedBy) ?? null) : null;
			const seen = new Set<string>();
			while (outcome?.replacedBy && !seen.has(outcome.id)) {
				seen.add(outcome.id);
				outcome = byId.get(outcome.replacedBy) ?? outcome;
				if (!outcome.replacedBy || seen.has(outcome.id)) break;
			}
			if (outcome?.status === "retracted") outcome = null;
			return { commitment, outcome };
		});
}

const cosine = (a: Float32Array, b: Float32Array): number => {
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		dot += a[i] * b[i];
		normA += a[i] * a[i];
		normB += b[i] * b[i];
	}
	return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
};

const tokenSet = (text: string): Set<string> => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);

const jaccard = (a: Set<string>, b: Set<string>): number => {
	if (a.size === 0 || b.size === 0) return 0;
	let shared = 0;
	for (const token of a) if (b.has(token)) shared++;
	return shared / (a.size + b.size - shared);
};

// Pairs already linked by a supersession chain are one fact with a history, not a duplicate.
const linked = (a: Claim, b: Claim): boolean => a.replaces === b.id || b.replaces === a.id;

export function analyzeTidy(
	store: MemoryStore,
	embedderName: string | null,
	env: Record<string, string | undefined> = process.env,
	now = new Date(),
): TidyReport {
	const threshold = tidyThreshold(env);
	const active = store.db.allClaims().filter((claim) => claim.status === "active");
	const checked = [...active].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)).slice(0, maxClaimsChecked);
	const vectors = new Map<string, Float32Array>();
	if (embedderName) {
		for (const stored of store.db.storedEmbeddings(embedderName)) {
			vectors.set(`${stored.path}:${stored.line}`, stored.vector);
		}
	}
	const withVector = checked.filter(
		(claim) => claim.memoryPath && claim.memoryLine && vectors.has(`${claim.memoryPath}:${claim.memoryLine}`),
	);
	const useEmbeddings = withVector.length >= 2;
	const pool = useEmbeddings ? withVector : checked;
	const tokens = new Map(pool.map((claim) => [claim.id, tokenSet(claim.text)]));
	const duplicates: DuplicatePair[] = [];
	for (let i = 0; i < pool.length; i++) {
		for (let j = i + 1; j < pool.length; j++) {
			const a = pool[i];
			const b = pool[j];
			if (linked(a, b)) continue;
			const similarity = useEmbeddings
				? cosine(vectors.get(`${a.memoryPath}:${a.memoryLine}`)!, vectors.get(`${b.memoryPath}:${b.memoryLine}`)!)
				: jaccard(tokens.get(a.id)!, tokens.get(b.id)!);
			const bar = useEmbeddings ? threshold : 0.8;
			if (similarity >= bar) duplicates.push({ a, b, similarity });
		}
	}
	duplicates.sort((x, y) => y.similarity - x.similarity);
	return {
		activeClaims: active.length,
		method: useEmbeddings ? "embeddings" : "text",
		threshold: useEmbeddings ? threshold : 0.8,
		duplicates: duplicates.slice(0, maxPairsReported),
		staleCommitments: staleCommitments(store, now),
		recentlyClosed: recentlyClosedCommitments(store, now),
		claimsChecked: pool.length,
		truncated: active.length > checked.length,
	};
}
