import { describe, test } from "node:test";
import { defaultLlamaModel, lightLlamaModel, llamaConfigFromEnv } from "../src/embed.ts";
import { parseMuseMemorySettings } from "../src/settings.ts";
import { expect } from "./expect.ts";

describe("museMemory settings", () => {
	test("parses the intended block and ignores unrelated settings", () => {
		const settings = parseMuseMemorySettings({ theme: "dark", museMemory: { embedLocal: "light", embedThreads: 2 } });
		expect(settings).toEqual({ embedLocal: "light", embedThreads: 2 });
		expect(parseMuseMemorySettings({ theme: "dark" })).toEqual({});
		expect(parseMuseMemorySettings(null)).toEqual({});
		expect(parseMuseMemorySettings(undefined)).toEqual({});
	});

	test("rejects malformed blocks with a clear error", () => {
		expect(() => parseMuseMemorySettings({ museMemory: "light" })).toThrow("museMemory");
		expect(() => parseMuseMemorySettings({ museMemory: { embedLocal: 2 } })).toThrow("embedLocal");
		expect(() => parseMuseMemorySettings({ museMemory: { embedLocal: "  " } })).toThrow("embedLocal");
		expect(() => parseMuseMemorySettings({ museMemory: { embedThreads: 0 } })).toThrow("embedThreads");
		expect(() => parseMuseMemorySettings({ museMemory: { embedThreads: 1.5 } })).toThrow("embedThreads");
	});

	test("settings alone configure the light preset with two threads", () => {
		const config = llamaConfigFromEnv({}, { embedLocal: "light", embedThreads: 2 })!;
		expect(config.model).toBe(lightLlamaModel);
		expect(config.threads).toBe(2);
		expect(llamaConfigFromEnv({}, {})).toBeNull();
	});

	test("environment overrides settings field by field", () => {
		const settings = { embedLocal: "light", embedThreads: 2 };
		const modelOverride = llamaConfigFromEnv({ MEMORY_EMBED_LOCAL: "1" }, settings)!;
		expect(modelOverride.model).toBe(defaultLlamaModel);
		expect(modelOverride.threads).toBe(2);
		const threadsOverride = llamaConfigFromEnv({ MEMORY_EMBED_THREADS: "8" }, settings)!;
		expect(threadsOverride.model).toBe(lightLlamaModel);
		expect(threadsOverride.threads).toBe(8);
		const pathOverride = llamaConfigFromEnv({ MEMORY_EMBED_LOCAL: "/models/embed.gguf" }, settings)!;
		expect(pathOverride.model).toBe("/models/embed.gguf");
	});
});
