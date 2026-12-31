import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parseSummaryArgs, readConfig, writeConfig } from "../src/config.ts";
import { expect } from "./expect.ts";

describe("summary mode", () => {
	test("reads the arguments of /opthist-summary", () => {
		expect(parseSummaryArgs(" ")).toBeUndefined();
		expect(parseSummaryArgs("off")).toEqual({ mode: "off" });
		expect(parseSummaryArgs("auto --model a/b")).toEqual({ mode: "auto", model: "a/b" });
		for (const bad of ["on", "main --model x", "auto --model", "auto x", "auto --model a b"]) expect(() => parseSummaryArgs(bad)).toThrow("usage: /opthist-summary");
	});

	test("is main without a file and with a broken file, and keeps what was written", () => {
		const dir = mkdtempSync(join(tmpdir(), "opthist-"));
		try {
			const path = join(dir, "new", "config.json");
			expect(readConfig(path)).toEqual({ mode: "main" });
			writeConfig(path, { mode: "auto", model: "m" });
			expect(readConfig(path)).toEqual({ mode: "auto", model: "m" });
			for (const broken of ["{", '{"mode":"x"}', "null", '{"mode":"auto","model":1}']) {
				writeFileSync(path, broken);
				expect(readConfig(path).mode).toBe("main");
				expect(readConfig(path).warning).toContain("is not valid");
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
