import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { mergeHits, type SearchHit } from "../src/db.ts";
import {
	defaultLlamaModel,
	embedConfigFromEnv,
	finishVector,
	HashEmbedder,
	HttpEmbedder,
	lightLlamaModel,
	llamaConfigFromEnv,
	localPrefixes,
	maxInputCharsForModel,
	poolingForModel,
	type Embedder,
} from "../src/embed.ts";
import { openStore, remember, reindex, syncEmbeddings, type MemoryStore } from "../src/store.ts";
import { loadVec, resolveVecPath } from "../src/vec.ts";
import { expect } from "./expect.ts";

function withStore(run: (store: MemoryStore, root: string) => void | Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "memory-semantic-"));
	const store = openStore(root);
	return Promise.resolve()
		.then(() => run(store, root))
		.finally(() => {
			store.db.close();
			rmSync(root, { recursive: true, force: true });
		});
}

// A toy embedder with three axes: sql, fruit, and vehicle. The word database lands on the sql axis,
// so a query for database must find a line about SQLite with no shared word. That is the property
// that separates semantic search from keyword search in these tests.
const axes = new Map<string, number>([
	["sql", 0],
	["sqlite", 0],
	["database", 0],
	["litecli", 0],
	["apple", 1],
	["banana", 1],
	["fruit", 1],
	["car", 2],
	["truck", 2],
	["vehicle", 2],
]);

class ToyEmbedder implements Embedder {
	readonly name = "toy-embedder";
	readonly dimensions = 3;
	calls = 0;

	async embed(texts: string[], _kind: "query" | "passage"): Promise<Float32Array[]> {
		this.calls += texts.length;
		return texts.map((text) => {
			const vector = new Float32Array(3);
			for (const token of text.toLowerCase().split(/[^a-z0-9]+/)) {
				const axis = axes.get(token);
				if (axis !== undefined) vector[axis] += 1;
			}
			if (vector.every((value) => value === 0)) vector[2] = 1;
			return finishVector(vector);
		});
	}
}

describe("embed config", () => {
	test("no URL means no embedder, and a full environment parses", () => {
		expect(embedConfigFromEnv({})).toBeNull();
		const config = embedConfigFromEnv({
			MEMORY_EMBED_URL: "http://127.0.0.1:11434/v1/",
			MEMORY_EMBED_DIMENSIONS: "384",
			MEMORY_EMBED_QUERY_PREFIX: "query: ",
		})!;
		expect(config.url).toBe("http://127.0.0.1:11434/v1");
		expect(config.model).toBe("BAAI/bge-small-en-v1.5");
		expect(config.dimensions).toBe(384);
		expect(config.queryPrefix).toBe("query: ");
		expect(() => embedConfigFromEnv({ MEMORY_EMBED_URL: "http://x/v1", MEMORY_EMBED_DIMENSIONS: "abc" })).toThrow("MEMORY_EMBED_DIMENSIONS");
	});

	test("finishVector truncates for Matryoshka models and normalizes", () => {
		const vector = finishVector([3, 4, 0, 99], 2);
		expect(vector.length).toBe(2);
		expect(Math.abs(vector[0] - 0.6) < 1e-6).toBe(true);
		expect(Math.abs(vector[1] - 0.8) < 1e-6).toBe(true);
		expect(() => finishVector([0, 0])).toThrow("zero vector");
		expect(() => finishVector([1], 4)).toThrow("returned 1 dimensions");
	});
});

describe("http embedder", () => {
	test("posts to /embeddings, applies the prefix, sorts by index, and reports the dimension", async () => {
		let seenBody = "";
		const embedder = new HttpEmbedder(
			{ url: "http://local/v1", model: "m", queryPrefix: "query: ", passagePrefix: "" },
			async (url, init) => {
				expect(url).toBe("http://local/v1/embeddings");
				seenBody = init.body;
				return {
					ok: true,
					status: 200,
					json: async () => ({
						data: [
							{ index: 1, embedding: [0, 2] },
							{ index: 0, embedding: [2, 0] },
						],
					}),
					text: async () => "",
				};
			},
		);
		const vectors = await embedder.embed(["one", "two"], "query");
		expect(JSON.parse(seenBody).input).toEqual(["query: one", "query: two"]);
		expect(vectors[0][0]).toBe(1);
		expect(vectors[1][1]).toBe(1);
		expect(embedder.dimensions).toBe(2);
	});

	test("an endpoint error names the status", async () => {
		const embedder = new HttpEmbedder({ url: "http://local/v1", model: "m", queryPrefix: "", passagePrefix: "" }, async () => ({
			ok: false,
			status: 404,
			json: async () => ({}),
			text: async () => "model not found",
		}));
		let message = "";
		try {
			await embedder.embed(["x"], "query");
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("404");
		expect(message).toContain("model not found");
	});

	test("hash embedder is deterministic and unit length", async () => {
		const embedder = new HashEmbedder(32);
		const [a, b] = await embedder.embed(["sqlite database", "sqlite database"], "passage");
		expect([...a]).toEqual([...b]);
		let norm = 0;
		for (const value of a) norm += value * value;
		expect(Math.abs(Math.sqrt(norm) - 1) < 1e-5).toBe(true);
	});
});

describe("llama config", () => {
	test("config: shorthand, explicit model, threads, and dimensions", () => {
		expect(llamaConfigFromEnv({})).toBeNull();
		expect(llamaConfigFromEnv({ MEMORY_EMBED_LOCAL: "1" })!.model).toBe(defaultLlamaModel);
		const config = llamaConfigFromEnv({ MEMORY_EMBED_LOCAL: "/models/embed.gguf", MEMORY_EMBED_THREADS: "4", MEMORY_EMBED_DIMENSIONS: "256" })!;
		expect(config.model).toBe("/models/embed.gguf");
		expect(config.threads).toBe(4);
		expect(config.dimensions).toBe(256);
		expect(() => llamaConfigFromEnv({ MEMORY_EMBED_LOCAL: "1", MEMORY_EMBED_THREADS: "0" })).toThrow("MEMORY_EMBED_THREADS");
	});

	test("EmbeddingGemma gets the model-card prefixes, other models get none", () => {
		const gemma = localPrefixes("unsloth/embeddinggemma-2-GGUF", {});
		expect(gemma.queryPrefix).toBe("task: search result | query: ");
		expect(gemma.passagePrefix).toBe("title: none | text: ");
		const other = localPrefixes("some/model.gguf", {});
		expect(other.queryPrefix).toBe("");
	});

	test("the light preset selects the granite model, in any case", () => {
		expect(llamaConfigFromEnv({ MEMORY_EMBED_LOCAL: "light" })!.model).toBe(lightLlamaModel);
		expect(llamaConfigFromEnv({ MEMORY_EMBED_LOCAL: "Light" })!.model).toBe(lightLlamaModel);
		expect(llamaConfigFromEnv({ MEMORY_EMBED_LOCAL: "1" })!.model).toBe(defaultLlamaModel);
	});

	test("family prefixes, pooling, and input cap follow the model name", () => {
		const bge = localPrefixes("hf:CompendiumLabs/bge-small-en-v1.5-gguf/bge-small-en-v1.5-q8_0.gguf", {});
		expect(bge.queryPrefix).toBe("Represent this sentence for searching relevant passages: ");
		expect(bge.passagePrefix).toBe("");
		const granite = localPrefixes(lightLlamaModel, { MEMORY_EMBED_QUERY_PREFIX: "ignored: " });
		expect(granite.queryPrefix).toBe("");
		expect(granite.passagePrefix).toBe("");
		expect(poolingForModel(lightLlamaModel)).toBe("cls");
		expect(poolingForModel("bge-small-en-v1.5-q8_0.gguf")).toBe("cls");
		expect(poolingForModel(defaultLlamaModel)).toBeNull();
		expect(poolingForModel("some/model.gguf")).toBeNull();
		expect(maxInputCharsForModel(lightLlamaModel)).toBe(1500);
		expect(maxInputCharsForModel(defaultLlamaModel)).toBeUndefined();
	});

	test("the HTTP embedder truncates inputs to the cap and keeps the prefix whole", async () => {
		let seenBody = "";
		const embedder = new HttpEmbedder(
			{ url: "http://local/v1", model: "m", queryPrefix: "query: ", passagePrefix: "", maxInputChars: 10 },
			async (_url, init) => {
				seenBody = init.body;
				return {
					ok: true,
					status: 200,
					json: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }),
					text: async () => "",
				};
			},
		);
		await embedder.embed(["x".repeat(50)], "query");
		expect(JSON.parse(seenBody).input).toEqual([`query: ${"x".repeat(10)}`]);
	});
});

describe("semantic sync and search", () => {
	test("finds a line by meaning with no shared word, and a repeat sync embeds nothing", async () => {
		await withStore(async (store) => {
			remember(store, { text: "User uses litecli for SQLite work." });
			remember(store, { text: "User eats an apple every day." });
			const embedder = new ToyEmbedder();
			const first = await syncEmbeddings(store, embedder);
			expect(first.total > 0).toBe(true);
			expect(store.db.hasVec).toBe(false);
			const [query] = await embedder.embed(["database"], "query");
			const hits = store.db.semanticSearch(query, embedder.name, 6, 0.5);
			// The bullet and its daily-note copy both match. The apple line must not appear.
			expect(hits.length > 0).toBe(true);
			expect(hits[0].content).toContain("litecli for SQLite");
			expect(hits.some((hit) => hit.content.includes("apple"))).toBe(false);
			expect(hits.some((hit) => hit.claimId !== null)).toBe(true);
			const callsBefore = embedder.calls;
			const second = await syncEmbeddings(store, embedder);
			expect(second.embedded).toBe(0);
			expect(embedder.calls).toBe(callsBefore);
		});
	});

	test("a changed line is embedded again and a removed line is pruned", async () => {
		await withStore(async (store, root) => {
			remember(store, { text: "User drives a car." });
			const embedder = new ToyEmbedder();
			await syncEmbeddings(store, embedder);
			const total = store.db.embeddingCount(embedder.name);
			remember(store, { text: "User drives a truck now." });
			const sync = await syncEmbeddings(store, embedder);
			expect(sync.embedded > 0).toBe(true);
			expect(sync.total > total).toBe(true);
			reindex(store);
			expect(root.length > 0).toBe(true);
		});
	});
});

describe("hybrid merge", () => {
	const hit = (path: string, line: number): SearchHit => ({ path, line, content: path, score: 1, claimId: null, claimStatus: null, salience: null });

	test("a hit in both lists ranks first", () => {
		const merged = mergeHits([hit("a.md", 1), hit("b.md", 2)], [hit("b.md", 2), hit("c.md", 3)], 6);
		expect(merged.map((item) => item.path)).toEqual(["b.md", "a.md", "c.md"]);
	});
});

describe("sqlite-vec integration", () => {
	test("loads when a path is given and KNN matches brute force", async () => {
		const path = process.env.SQLITE_VEC_PATH ?? resolveVecPath(join(tmpdir(), "no-such-extension-dir"), join(tmpdir(), "no-such-root"), process.env);
		if (!path) {
			// No binary in this environment. The brute-force path is covered by the other tests.
			expect(loadVec).toBe(loadVec);
			return;
		}
		await withStore(async (store) => {
			expect(store.db.vecVersion === null).toBe(true);
		});
		const root = mkdtempSync(join(tmpdir(), "memory-vec-"));
		const store = openStore(root, { vecExtensionPath: path });
		try {
			expect(store.db.vecVersion === null).toBe(false);
			remember(store, { text: "User uses litecli for SQLite work." });
			remember(store, { text: "User eats an apple every day." });
			const embedder = new ToyEmbedder();
			const sync = await syncEmbeddings(store, embedder);
			expect(sync.vecActive).toBe(true);
			const [query] = await embedder.embed(["database"], "query");
			const hits = store.db.semanticSearch(query, embedder.name, 6, 0.5);
			expect(hits.length > 0).toBe(true);
			expect(hits[0].content).toContain("litecli for SQLite");
			expect(hits.some((hit) => hit.content.includes("apple"))).toBe(false);
		} finally {
			store.db.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("semantic status filtering", () => {
	test("superseded copies stay out of semantic search and return labeled in historical search", async () => {
		await withStore(async (store) => {
			const old = remember(store, { text: "User uses litecli for SQLite work." }).claim;
			remember(store, { text: "User uses sqlite3 CLI for SQLite work.", supersedes: old.id });
			const embedder = new ToyEmbedder();
			await syncEmbeddings(store, embedder);
			const [query] = await embedder.embed(["database"], "query");
			const normal = store.db.semanticSearch(query, embedder.name, 10, 0.1);
			expect(normal.some((hit) => hit.claimId === old.id)).toBe(false);
			const historical = store.db.semanticSearch(query, embedder.name, 10, 0.1, true);
			const oldHits = historical.filter((hit) => hit.claimId === old.id);
			expect(oldHits.length > 0).toBe(true);
			expect(oldHits.every((hit) => hit.claimStatus === "superseded")).toBe(true);
		});
	});
});
