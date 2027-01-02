// The catch-up review: past sessions that ended without a memory review are offered to the model
// in a dedicated review turn, so durable facts are saved even when the model in that session did
// not save them. The review is manual by default (/memory review). A separate startup review turn
// runs only when MEMORY_AUTO_REVIEW=1 is set. Excerpts never enter a normal task prompt.
//
// Only sessions recorded inside the current scope are offered, and only their user and assistant
// text, with secrets redacted (see history.ts). Reviewed session IDs are recorded in the store.
// The caller marks a session reviewed only after the review turn settles successfully, so an
// aborted or failed review stays pending.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listSessions, readSessionText } from "./history.ts";
import { cwdInScope } from "./scope.ts";

export const reviewStateFileName = "review-state.json";

const maxSessionsPerReview = 3;
const maxReviewedKept = 100;

interface ReviewState {
	reviewed: string[];
}

function loadState(root: string): ReviewState | null {
	const path = join(root, reviewStateFileName);
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<ReviewState>;
		return { reviewed: Array.isArray(parsed.reviewed) ? parsed.reviewed.filter((id) => typeof id === "string") : [] };
	} catch {
		return { reviewed: [] };
	}
}

export function markReviewed(root: string, sessionIds: string[]): void {
	mkdirSync(root, { recursive: true });
	const state = loadState(root) ?? { reviewed: [] };
	const merged = [...new Set([...state.reviewed, ...sessionIds])].slice(-maxReviewedKept);
	writeFileSync(join(root, reviewStateFileName), `${JSON.stringify({ reviewed: merged }, null, 2)}\n`);
}

export interface PendingReview {
	block: string;
	sessionIds: string[];
}

const reviewInstruction = [
	"## Memory review",
	"",
	"Past sessions ended without a memory review. The excerpts follow. Save each durable fact, preference, decision, or commitment with memory_remember before your final message. Pass the old claim ID as supersedes when a fact replaces a saved claim. When a relationship fact names a person or a group, pass person or group with the name the user stated. Do not infer a relationship the user did not state. When a commitment finished or was dropped, close it with memory_close_commitment. Do not save routine progress, tool output, or credentials. If nothing is durable, save nothing.",
].join("\n");

// Builds the review block for the newest unreviewed past sessions in scope, or null when there is
// nothing to review. With ignoreState, the newest past session in scope is offered again for a
// manual re-run. A null scopeRoot is global mode and offers sessions from every cwd. Sessions with
// an unknown cwd are offered only in global mode.
export function pendingReview(
	root: string,
	opthistDir: string,
	currentSessionId: string | null,
	options: { ignoreState?: boolean; totalChars?: number; perSessionChars?: number; scopeRoot?: string | null } = {},
): PendingReview | null {
	const totalChars = options.totalChars ?? 12000;
	const perSessionChars = options.perSessionChars ?? 6000;
	const scopeRoot = options.scopeRoot ?? null;
	const state = loadState(root);
	const reviewed = new Set(state?.reviewed ?? []);
	const past = listSessions(opthistDir).filter(
		(info) => info.session !== currentSessionId && (scopeRoot === null || cwdInScope(info.cwd, scopeRoot)),
	);
	const candidates = options.ignoreState ? past.slice(0, 1) : past.filter((info) => !reviewed.has(info.session));
	if (candidates.length === 0) return null;
	const offered = candidates.slice(0, maxSessionsPerReview);
	const sections: string[] = [];
	const sessionIds: string[] = [];
	let used = 0;
	for (const info of offered) {
		const budget = Math.min(perSessionChars, totalChars - used);
		if (budget < 500) break;
		const text = readSessionText(info.path, budget);
		if (!text) continue;
		sections.push(`### Session ${info.session}\n\n${text}`);
		sessionIds.push(info.session);
		used += text.length;
	}
	if (sections.length === 0) return null;
	const remaining = candidates.length - sessionIds.length;
	const tail = remaining > 0 ? `\n\n${remaining} older session${remaining === 1 ? "" : "s"} still await review in a later session.` : "";
	return { block: `${reviewInstruction}\n\n${sections.join("\n\n")}${tail}`, sessionIds };
}
