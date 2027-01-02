// Tool definitions shared by the extension and the tests.
import { Type } from "typebox";
import { closeToolName, explainToolName, getToolName, rememberToolName, searchToolName, synthesisToolName } from "./render.ts";

export const searchTool = {
	name: searchToolName,
	label: "Memory search",
	description:
		"Search saved memory and past conversations. Memories come from MEMORY.md, the daily notes, and the people and group pages in the memory store. Keyword results merge with semantic (embedding) results when an embedder is configured through MEMORY_EMBED_URL. Past conversations come from the opthist databases when they exist. Normal search returns active claims and unclaimed lines only. Superseded and closed claims stay out unless historical is true, and then they are labeled with their status. Retracted claims never return. Results give a file path and line, a memory:// URI, a status, and a claim ID when the line holds a claim.",
	promptSnippet: "Search saved memory and past conversations for facts, preferences, and decisions",
	promptGuidelines: [
		`Use ${searchToolName} only when a relevant saved fact, preference, decision, or commitment is missing, uncertain, or needs verification. Use the current conversation and loaded memory first. Do not repeat a search if a prior result still answers the question. Pass one to three queries: keep the first close to the user wording and use short specific names or terms in the others.`,
		"A past statement records what was said then. It does not prove that the statement is still true now.",
		"An empty result does not prove that nothing is saved. The index can lag a recent write.",
	],
	parameters: Type.Object({
		queries: Type.Array(Type.String({ description: "One search query." }), { minItems: 1, maxItems: 3, description: "One to three queries." }),
		maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Maximum hits per section. Default 6." })),
		historical: Type.Optional(Type.Boolean({ description: "Include superseded and closed claims, labeled with their status. Only when the user asks about past or replaced facts. Default false." })),
	}),
};

export const getTool = {
	name: getToolName,
	label: "Memory get",
	description: "Read a window of lines from one file in the memory store. The target is a path, a citation such as MEMORY.md#L35, or a memory:// URI from memory_search.",
	promptSnippet: "Read lines from a memory file by path or citation",
	promptGuidelines: [`Use ${getToolName} if a search hit lacks context you need, or if the user asks to read a saved entry.`],
	parameters: Type.Object({
		path: Type.String({ description: "A path in the memory store, a citation such as MEMORY.md#L35, or a memory:// URI." }),
		from: Type.Optional(Type.Integer({ minimum: 1, description: "First line to read. Overrides the line in a citation." })),
		lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Number of lines to read. Default 20." })),
	}),
};

export const explainTool = {
	name: explainToolName,
	label: "Memory explain",
	description:
		"Show where one memory came from and what replaced it. The target is a claim ID or a unique start of one, a memory:// URI, or a citation such as MEMORY.md#L35. The result shows the claim, its status and confidence, the source quote and session, the first and last dates, and the supersession links.",
	promptSnippet: "Show the provenance of one memory claim",
	promptGuidelines: [`Use ${explainToolName} when the user asks how you know a saved fact, or when a memory needs a check or a correction.`],
	parameters: Type.Object({
		target: Type.String({ description: "A claim ID, a memory:// URI, or a citation such as MEMORY.md#L35." }),
	}),
};

export const rememberTool = {
	name: rememberToolName,
	label: "Memory remember",
	description:
		"Save one durable fact, preference, decision, commitment, or relationship fact to long-term memory. The save writes a dated note, promotes the fact to MEMORY.md, and records a claim with its source. The same text reinforces the existing claim. A supersedes value retires an older claim and links the two. A person or group value also appends the fact to that page under people/ or groups/ and regenerates the index. To end an open commitment, use memory_close_commitment instead. Credentials are refused.",
	promptSnippet: "Save a durable fact or preference to long-term memory",
	promptGuidelines: [
		`Use ${rememberToolName} when you learn a durable fact, preference, decision, or commitment that will matter in a later conversation. Save it before your final message of the turn.`,
		"Memory is not a transcript or a task log. Do not save routine progress, tool output, or temporary state.",
		"Never save a password, API key, token, session cookie, or other credential. Save only where the credential is stored, never its value.",
		"When a new fact replaces an old claim, pass the old claim ID as supersedes so the old claim does not stay active.",
		"When a relationship fact names a person or a group, pass person or group with the name the user stated. Do not infer a relationship the user did not state.",
		`When a commitment finishes or is dropped, close it with ${closeToolName}. Do not save the outcome with ${rememberToolName}.`,
	],
	parameters: Type.Object({
		text: Type.String({ description: "The durable fact, in one or two complete sentences." }),
		kind: Type.Optional(Type.Union([Type.Literal("fact"), Type.Literal("preference"), Type.Literal("decision"), Type.Literal("commitment"), Type.Literal("relationship"), Type.Literal("note")], { description: "The kind of fact. Default fact." })),
		section: Type.Optional(Type.String({ description: "The MEMORY.md section heading. Default follows the kind: Facts, Preferences, Decisions, or Commitments." })),
		confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "Confidence from 0 to 1. Default 1." })),
		sourceQuote: Type.Optional(Type.String({ description: "The exact user words the fact rests on, when available." })),
		supersedes: Type.Optional(Type.String({ description: "The claim ID that this fact replaces." })),
		person: Type.Optional(Type.String({ description: "The person this fact is about, named as the user stated it. The fact also lands on their page under people/." })),
		group: Type.Optional(Type.String({ description: "The group this fact is about, named as the user stated it. The fact also lands on its page under groups/." })),
	}),
};

export const closeTool = {
	name: closeToolName,
	label: "Memory close commitment",
	description:
		"Close one open commitment in long-term memory. The outcome text is saved as a superseding claim linked to the commitment, the commitment bullet leaves MEMORY.md, and the commitment is marked done, or cancelled with resolution. The claim ID comes from memory_search or memory_explain. Credentials are refused.",
	promptSnippet: "Close a finished or dropped commitment in long-term memory",
	promptGuidelines: [
		`Use ${closeToolName} when a saved commitment finishes or is dropped. Pass the commitment claim ID and state what happened as the outcome.`,
		"Pass resolution cancelled when the commitment was dropped instead of done.",
	],
	parameters: Type.Object({
		claimId: Type.String({ description: "The claim ID of the open commitment to close." }),
		outcome: Type.String({ description: "What happened, in one or two complete sentences." }),
		resolution: Type.Optional(Type.Union([Type.Literal("done"), Type.Literal("cancelled")], { description: "How the commitment ended. Default done." })),
		sourceQuote: Type.Optional(Type.String({ description: "The exact user words the outcome rests on, when available." })),
	}),
};

export const synthesisTool = {
	name: synthesisToolName,
	label: "Memory write synthesis",
	description:
		"Write the alignment synthesis: a short derived summary of who the user is, how they work, current projects and open commitments, preferences and boundaries, and how to act for them. The text replaces SYNTHESIS.md in the memory store and is injected at session start. MEMORY.md stays the source of truth. Credentials are refused.",
	promptSnippet: "Write the alignment synthesis to SYNTHESIS.md",
	promptGuidelines: [
		`Use ${synthesisToolName} when the user runs /memory synthesize or asks for a synthesis update. Read the saved memory first. State only what the saved memory supports.`,
	],
	parameters: Type.Object({
		content: Type.String({ description: "The full synthesis text in Markdown. Maximum 6000 characters." }),
	}),
};
