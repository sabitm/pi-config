// Output formatting for the memory tools and the /memory command. No Pi imports.
import type { Claim, SearchHit } from "./db.ts";
import { salienceOf } from "./salience.ts";
import type { HistoryHit } from "./history.ts";
import { claimMarker, memoryFileName } from "./store.ts";
import type { IndexResult, TidyReport } from "./tidy.ts";

export const searchToolName = "memory_search";
export const getToolName = "memory_get";
export const explainToolName = "memory_explain";
export const rememberToolName = "memory_remember";
export const closeToolName = "memory_close_commitment";
export const synthesisToolName = "memory_write_synthesis";

export const memoryUri = (path: string, line: number) => `memory://md:${path}:${line}`;
export const claimUri = (id: string) => `memory://claim/${id}`;
export const citation = (path: string, line: number) => `${path}#L${line}`;

const oneLine = (text: string, max = 300) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}...` : flat;
};

// The claim marker is storage metadata. Search output shows the bullet text without it.
export const displayLine = (content: string) =>
	content.replace(/\s*<!-- claim:[0-9a-f]+ -->/g, "").replace(/^\s*- \[claim:[0-9a-f]+\]\s*/, "- ").trim();

export function renderSearch(hits: SearchHit[], historyHits: HistoryHit[], queries: string[], semanticNote?: string): string {
	const parts = [`Memory search: ${queries.map((query) => `"${query}"`).join(", ")}`];
	if (semanticNote) parts.push(semanticNote);
	if (hits.length === 0) {
		parts.push("## Memories\n\nNo matching memory lines. An empty result does not prove that nothing is saved: the index can lag a recent write. If a recent save may not be indexed yet, check MEMORY.md with memory_get.");
	} else {
		const lines = hits.map((hit) => {
			const status = hit.claimStatus ?? "unclaimed";
			const claim = hit.claimId ? `\nClaim: ${hit.claimId} (${claimUri(hit.claimId)})` : "";
			const salience = hit.salience !== null ? `\n- Salience: ${hit.salience.toFixed(2)}` : "";
			return `### ${citation(hit.path, hit.line)}\n- Memory URI: \`${memoryUri(hit.path, hit.line)}\`\n- Status: ${status}${salience}${claim}\n\n${displayLine(hit.content)}`;
		});
		parts.push(`## Memories\n\n${lines.join("\n\n")}`);
	}
	if (historyHits.length > 0) {
		const lines = historyHits.map(
			(hit) => `### Session ${hit.session}\n- Entry: ${hit.entryId}${hit.timestamp ? `\n- Time: ${hit.timestamp.slice(0, 16).replace("T", " ")}` : ""}\n\n${oneLine(hit.excerpt)}`,
		);
		parts.push(`## Past conversations\n\nHits come from the opthist databases. A past statement records what was said then. It does not prove that the statement is still true now.\n\n${lines.join("\n\n")}`);
	}
	parts.push(`Use ${getToolName} only if a hit lacks context you need. Check a claim’s source or replacement with ${explainToolName} if needed.`);
	return parts.join("\n\n");
}

export function renderClaim(claim: Claim, lineText: string | null, linked: Map<string, Claim>): string {
	const lines = [
		`# Memory explained: \`${claim.id}\``,
		"",
		`- Claim URI: \`${claimUri(claim.id)}\``,
		`- Status: ${claim.status}`,
		`- Kind: ${claim.kind}`,
		`- Confidence: ${claim.confidence}`,
		`- Salience: ${salienceOf(claim).toFixed(2)} (kind, confidence, recency, ${claim.reinforceCount} reinforcement${claim.reinforceCount === 1 ? "" : "s"})`,
		`- First learned: ${claim.firstSeen}`,
		`- Last reinforced: ${claim.lastSeen}`,
		`- Source session: ${claim.sourceSession ?? "not recorded"}`,
		`- Source quote: ${claim.sourceQuote ? `"${claim.sourceQuote}" (${claim.quoteVerified === true ? "verified against the source session" : claim.quoteVerified === false ? "unverified: not found in the source session" : "unverified: no check was possible"})` : "not recorded"}`,
	];
	if (claim.pagePath) {
		for (const page of claim.pagePath.split(",")) lines.push(`- Page: \`${page}\``);
	}
	lines.push("", `Claim: ${claim.text}`);
	if (claim.memoryPath && claim.memoryLine) {
		lines.push("", `## Indexed line`, "", `\`${citation(claim.memoryPath, claim.memoryLine)}\``, "", lineText ?? "The line is not in the current file. The file changed after the claim was saved.");
	}
	for (const [label, id] of [["Replaces", claim.replaces], ["Replaced by", claim.replacedBy]] as const) {
		if (!id) continue;
		const other = linked.get(id);
		lines.push("", `## ${label}`, "", other ? `${id} (${other.status}): ${other.text}` : `${id} (not in the database)`);
	}
	return lines.join("\n");
}

export function renderUnclaimedLine(path: string, line: number, content: string): string {
	return [
		`# Memory explained: \`${memoryUri(path, line)}\``,
		"",
		"No verified claim stands behind this memory. The line was indexed from the file without a claim record.",
		"",
		"## Indexed line",
		"",
		`\`${citation(path, line)}\``,
		"",
		content,
	].join("\n");
}

export function renderRemembered(claim: Claim, reinforced: boolean, closed?: Claim): string {
	const pages = claim.pagePath ? ` Also on ${claim.pagePath.split(",").join(" and ")}.` : "";
	const closedNote = closed ? ` Closed commitment ${closed.id} (${closed.status}).` : "";
	const quoteNote = claim.sourceQuote
		? claim.quoteVerified === true
			? " Source quote verified."
			: " Source quote unverified."
		: "";
	if (reinforced) {
		return `Reinforced claim ${claim.id} at ${citation(memoryFileName, claim.memoryLine ?? 0)}. Last reinforced: ${claim.lastSeen}.${pages}${closedNote}${quoteNote}`;
	}
	const place = claim.memoryPath && claim.memoryLine ? citation(claim.memoryPath, claim.memoryLine) : memoryFileName;
	return `Saved claim ${claim.id} (${claim.kind}, section ${claim.section}) at ${place}. Claim URI: ${claimUri(claim.id)}.${pages}${closedNote}${quoteNote}`;
}

export function renderForget(retracted: Claim[], bulletsRemoved: number, dailyLinesRemoved: number, pageLinesRemoved = 0): string {
	const pages = pageLinesRemoved > 0 ? ` and ${pageLinesRemoved} people or group page line${pageLinesRemoved === 1 ? "" : "s"}` : "";
	return [
		`Retracted ${retracted.length} claim${retracted.length === 1 ? "" : "s"}: ${retracted.map((claim) => claim.id).join(", ")}.`,
		`Removed ${bulletsRemoved} bullet${bulletsRemoved === 1 ? "" : "s"} from MEMORY.md, ${dailyLinesRemoved} daily note line${dailyLinesRemoved === 1 ? "" : "s"}${pages}.`,
		"The claim rows stay in the database with status retracted. memory_explain can still show what was removed.",
	].join(" ");
}

// The marker text of a claim line, for tests and for callers that match lines by claim ID.
export const markerOf = claimMarker;

export function renderTidy(report: TidyReport, indexes: IndexResult): string {
	const parts = [
		`Memory tidy: ${report.activeClaims} active claims, ${report.claimsChecked} checked by ${report.method} (threshold ${report.threshold}).${report.truncated ? " Only the most recently seen claims were checked." : ""}`,
	];
	if (report.duplicates.length === 0) {
		parts.push("## Possible duplicates\n\nNone found.");
	} else {
		const lines = report.duplicates.map(
			(pair) => `- ${pair.similarity.toFixed(2)}: ${pair.a.id} "${oneLine(pair.a.text, 160)}" / ${pair.b.id} "${oneLine(pair.b.text, 160)}"`,
		);
		parts.push(
			`## Possible duplicates (${report.duplicates.length})\n\n${lines.join("\n")}\n\nMerge a pair with ${rememberToolName}: save the better text and pass the other claim ID as supersedes. Delete a claim only with /memory forget <claim ID>, which asks the user to confirm.`,
		);
	}
	if (report.staleCommitments.length === 0) {
		parts.push("## Stale commitments\n\nNone. Every active commitment was seen in the last 30 days.");
	} else {
		const lines = report.staleCommitments.map(
			(claim) => `- ${claim.id} (last seen ${claim.lastSeen.slice(0, 10)}): ${oneLine(claim.text, 200)}`,
		);
		parts.push(
			`## Stale commitments (${report.staleCommitments.length})\n\n${lines.join("\n")}\n\nAsk the user whether each commitment is still open. Close a finished or dropped commitment with ${closeToolName}: pass the commitment claim ID and the outcome text, with resolution cancelled when it was dropped. Delete a commitment only with /memory forget <claim ID>.`,
		);
	}
	if (report.recentlyClosed.length > 0) {
		const lines = report.recentlyClosed.map(({ commitment, outcome }) => {
			const outcomeText = outcome ? ` Outcome: ${oneLine(outcome.text, 160)}` : "";
			return `- ${commitment.id} (${commitment.status} ${commitment.lastSeen.slice(0, 10)}): ${oneLine(commitment.text, 160)}${outcomeText}`;
		});
		parts.push(
			`## Recently closed commitments (${report.recentlyClosed.length})\n\nClosed in the last 30 days. This work is finished. Do not treat it as open.\n\n${lines.join("\n")}`,
		);
	}
	parts.push(`People index: ${indexes.people} pages. Groups index: ${indexes.groups} pages.${indexes.changed ? " The indexes were regenerated." : ""}`);
	return parts.join("\n\n");
}
