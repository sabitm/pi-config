import { describe, test } from "node:test";
import { clipMiddle, cutItem, head, oneLine, paginate, addNote, entryText, noteText, rowSummaryGuideline, rowSummaryPrompt, rowSummarySaved, serializeMessage } from "../src/render.ts";
import { expect } from "./expect.ts";

describe("serializeMessage", () => {
	test("leaves out history tool output and keeps other tool output", () => {
		const result = (toolName: string) => ({ role: "toolResult", toolName, content: [{ type: "text", text: "rows" }] });
		expect(serializeMessage(result("history_page"))).toBe("[Tool result history_page]: [history output omitted]");
		expect(serializeMessage(result("history_search"))).toBe("[Tool result history_search]: [history output omitted]");
		expect(serializeMessage(result("history_open"))).toBe("[Tool result history_open]: [history output omitted]");
		expect(serializeMessage(result("bash"))).toBe("[Tool result bash]: rows");
	});
});

describe("entryText", () => {
	test("writes compaction summaries and messages, and nothing for other entries", () => {
		expect(entryText({ type: "compaction", id: "c", parentId: null, summary: "S" })).toBe("[Compaction summary]: S");
		expect(entryText({ type: "message", id: "u", parentId: null, message: { role: "user", content: "hi" } })).toBe("[User]: hi");
		expect(entryText({ type: "model_change", id: "m", parentId: null })).toBe("");
	});
});

describe("addNote", () => {
	test("returns undefined when there is no compaction summary", () => {
		expect(addNote([{ role: "user", content: "hi" }], "/db")).toBeUndefined();
	});

	test("adds the note to the summary without changing the input", () => {
		const messages = [{ role: "compactionSummary", summary: "S" }, { role: "user" }];
		const result = addNote(messages, "/db")!;
		expect((result[0] as { summary: string }).summary).toBe(`S\n\n${noteText("/db")}`);
		expect(result[1]).toBe(messages[1]);
		expect(messages[0].summary).toBe("S");
		expect(noteText("/db")).toContain("sqlite3 /db");
		expect(noteText("/db")).toContain("history_search finds rows by keyword");
		expect(noteText("/db")).toContain("Read page 1, then page 2 and later");
		expect(noteText("/db")).toContain("Before your first query, read the schema: SELECT name, sql FROM sqlite_master");
	});

	test("names the folder of other sessions only when it is given", () => {
		const other = "- Other sessions have their own databases: /dir/<session ID>.sqlite. Read them with the session parameter of history_page and history_open";
		expect(noteText("/dir/a.sqlite", "/dir")).toContain(other);
		expect(noteText("/dir/a.sqlite", "/dir").indexOf(other) < noteText("/dir/a.sqlite", "/dir").indexOf("- If these tools")).toBe(true);
		expect(noteText("/dir/a.sqlite")).not.toContain("Other sessions");
		expect((addNote([{ role: "compactionSummary", summary: "S" }], "/dir/a.sqlite", "/dir")![0] as { summary: string }).summary).toContain(other);
	});
});

describe("row summary prompts", () => {
	test("the backfill prompt has the content rules but no tool call", () => {
		const prompt = rowSummaryPrompt("[User]: hi");
		expect(prompt).toContain("Write: the request, what you did");
		expect(prompt).not.toContain("row_summary");
	});

	test("the live guideline still tells the model to call row_summary", () => {
		expect(rowSummaryGuideline).toContain("Before you write your last message of the turn, call row_summary once. Then write the message. Do this also when the message is a plan, a question, or a choice for the user. Write: the request");
		expect(rowSummarySaved(3)).toBe("Saved the summary of row #3. Now write your message to the user. If you already wrote it, do not repeat it.");
	});
});

describe("text cuts", () => {
	test("never split a surrogate pair", () => {
		const isWhole = (text: string) => text.isWellFormed();
		const emoji = "\u{1F600}".repeat(3000);
		for (const shift of ["", "x"]) {
			const text = shift + emoji;
			expect(paginate(text, 1001).every(isWhole)).toBe(true);
			expect(paginate(text, 1001).join("")).toBe(text);
			expect(isWhole(cutItem(text, 1))).toBe(true);
			expect(isWhole(clipMiddle(text, 1002))).toBe(true);
			expect(isWhole(head(text, 301))).toBe(true);
		}
	});
});

describe("oneLine", () => {
	test("removes colors, control characters, and line breaks", () => {
		expect(oneLine("\x1b[31mred\x1b[0m\x07 a\r\n  b\tc ")).toBe("red a b\tc");
	});
});
