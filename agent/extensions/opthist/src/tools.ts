// Tool definitions shared by the extension and the eval.
import { Type } from "typebox";
import { itemMaxChars, openToolName, pageToolName, rowSummaryGuideline, rowSummaryToolName, searchToolName, sessionsToolName, summaryMaxChars } from "./render.ts";

const sessionParameter = Type.Optional(
	Type.String({ description: "Session ID, a unique start of one, or a path to an opthist .sqlite file. Leave empty for this session." }),
);
const sessionGuideline = "Use session only when the user names another session or database.";

export const rowSummaryTool = {
	name: rowSummaryToolName,
	label: "Row summary",
	description: `Save the summary of the current row (the current user request and the work done for it) in the history database. A second call replaces the first. At most ${summaryMaxChars} characters.`,
	promptSnippet: "Save the summary of the current user request in the history database",
	promptGuidelines: [rowSummaryGuideline],
	parameters: Type.Object({ summary: Type.String({ description: "The row summary." }) }),
};

export const pageTool = {
	name: pageToolName,
	label: "History page",
	description:
		"Show one page of row summaries from the history database, 20 rows per page, newest first. A row is one user request and the work done for it. Page 1 is the newest. Higher pages are older.",
	promptSnippet: "Read row summaries from the history database, one page at a time",
	promptGuidelines: [
		`Use ${pageToolName} when you need earlier context that you cannot see, for example after a compaction. Read page 1 first, then higher pages for older rows.`,
		sessionGuideline,
	],
	parameters: Type.Object({
		page: Type.Optional(Type.Integer({ minimum: 1, description: "Page number. 1 is the newest. Higher pages are older. Default 1." })),
		session: sessionParameter,
	}),
};

export const sessionsTool = {
	name: sessionsToolName,
	label: "History sessions",
	description:
		"List the session history databases, 20 sessions per page: this session first, then the others by last change, newest first. Each line has the session ID, cwd, row count, time of the last entry, and the first user request.",
	promptSnippet: "List the session history databases, this session first",
	promptGuidelines: [`Use ${sessionsToolName} to find a session ID for the session parameter, or to see the ID of this session.`],
	parameters: Type.Object({
		page: Type.Optional(Type.Integer({ minimum: 1, description: "Page number. 1 is the newest. Higher pages are older. Default 1." })),
	}),
};

export const openTool = {
	name: openToolName,
	label: "History open",
	description: `Show the raw messages of one row from the history database, in parts of 20,000 characters. Tool call arguments and tool results over ${itemMaxChars.toLocaleString("en-US")} characters are cut in the middle. Use item to see one of them in full.`,
	promptSnippet: "Read the raw messages of one row from the history database",
	promptGuidelines: [`Use ${openToolName} with a row number from ${pageToolName} when the row summary is not enough.`, sessionGuideline],
	parameters: Type.Object({
		row: Type.Integer({ minimum: 1, description: "Row number, for example 12 for #12." }),
		item: Type.Optional(Type.Integer({ minimum: 1, description: "Item number from a cut text. Shows only that tool call or tool result, in full." })),
		part: Type.Optional(Type.Integer({ minimum: 1, description: "Part number. Default 1." })),
		session: sessionParameter,
	}),
};

export const searchTool = {
	name: searchToolName,
	label: "History search",
	description: "Search the messages, summaries, tool calls, and tool results of a session by keyword. Shows the best 10 rows, with row and item numbers for history_open. Rows that match more words rank higher. It finds words, not parts of words or meaning: add synonyms. Put a phrase in double quotes.",
	promptSnippet: "Find rows in the history database by keyword",
	promptGuidelines: [
		`Use ${searchToolName} when you know a word but not the row, for example when the user says "you said earlier". Query the database with SQL only when the history tools are not enough.`,
		sessionGuideline,
	],
	parameters: Type.Object({
		query: Type.String({ description: "Words to find, for example: WWW-Authenticate browser client." }),
		session: sessionParameter,
	}),
};
