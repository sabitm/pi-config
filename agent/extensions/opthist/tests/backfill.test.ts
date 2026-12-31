import { describe, test } from "node:test";
import { completeModel, findModel, parseBackfillArgs } from "../src/backfill.ts";
import { expect } from "./expect.ts";

describe("opthist-backfill arguments", () => {
	test("reads --limit and --model in any order", () => {
		expect(parseBackfillArgs("")).toEqual({});
		expect(parseBackfillArgs(" --model a/b/c  --limit 5 ")).toEqual({ model: "a/b/c", limit: 5 });
		for (const bad of ["--limit", "--limit 0", "--limit x", "--model", "--model --limit", "5", "--other 1"]) {
			expect(() => parseBackfillArgs(bad)).toThrow("usage: /opthist-backfill");
		}
	});

	test("finds a model whose ID contains a slash, and rejects unknown models and missing credentials", () => {
		const registry = {
			find: (provider: string, id: string) => (["r a/b", "r locked"].includes(`${provider} ${id}`) ? { provider, id } : undefined),
			hasConfiguredAuth: (model: { id: string }) => model.id !== "locked",
		};
		expect(findModel(registry, "r/a/b")).toEqual({ provider: "r", id: "a/b" });
		expect(() => findModel(registry, "r/nope")).toThrow('model "r/nope" does not exist');
		expect(() => findModel(registry, "nope")).toThrow('model "nope" does not exist');
		expect(() => findModel(registry, "r/locked")).toThrow("no credentials");
	});

	test("completes only the model and keeps the text before it", () => {
		const models = [{ provider: "x", id: "Haiku" }, { provider: "y", id: "opus" }];
		expect(completeModel("--limit 5 --model hai", models)).toEqual([{ value: "--limit 5 --model x/Haiku", label: "x/Haiku" }]);
		expect(completeModel("--model ", models)!.length).toBe(2);
		expect(completeModel("--limit 5", models)).toBeNull();
		expect(completeModel("--model zzz", models)).toBeNull();
	});
});
