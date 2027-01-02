// Claim salience: how much a saved claim should weigh when search results are otherwise
// comparable. The score blends the claim kind, its confidence, recency of last reinforcement, and
// how often the same fact was saved again. Salience nudges ranking inside rank fusion. It never
// overrides a clearly better keyword or semantic match, and it never hides a claim: an old,
// low-confidence note still returns, only later. The weights are calibrated guesses, shown in
// memory_explain so a buried fact can be traced to the weight that buried it.
import type { Claim, ClaimKind } from "./db.ts";

const kindWeights: Record<ClaimKind, number> = {
	commitment: 1.0,
	decision: 0.9,
	preference: 0.85,
	relationship: 0.8,
	fact: 0.6,
	note: 0.4,
};

// Recency decays with a 90-day half-life toward a floor, so age alone never zeroes a claim.
const recencyHalfLifeDays = 90;
const recencyFloor = 0.4;

// Each reinforcement adds weight up to a cap. A fact saved ten times is established, not noise.
const reinforcementStep = 0.05;
const reinforcementCap = 10;

export function salienceOf(claim: Claim, now = new Date()): number {
	const kind = kindWeights[claim.kind] ?? kindWeights.fact;
	const confidence = 0.5 + 0.5 * Math.min(1, Math.max(0, claim.confidence));
	const ageDays = Math.max(0, (now.getTime() - Date.parse(claim.lastSeen)) / (24 * 60 * 60 * 1000));
	const recency = recencyFloor + (1 - recencyFloor) * Math.pow(0.5, ageDays / recencyHalfLifeDays);
	const reinforcement = 1 + Math.min(claim.reinforceCount, reinforcementCap) * reinforcementStep;
	return kind * confidence * recency * reinforcement;
}
