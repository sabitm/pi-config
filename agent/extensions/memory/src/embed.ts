// Embedding providers. The runtime provider calls an OpenAI-compatible /embeddings endpoint, which
// an Ollama server, a TEI server, a hosted API, and most local routers all expose. Pi has no
// embedding API of its own, so the endpoint is the integration point. No Pi imports.
import { createHash } from "node:crypto";

export interface Embedder {
	readonly name: string;
	// Undefined until the first response, for providers that report their own dimension.
	readonly dimensions: number | undefined;
	embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]>;
}

export interface EmbedConfig {
	url: string;
	model: string;
	apiKey?: string;
	dimensions?: number;
	queryPrefix: string;
	passagePrefix: string;
	// Inputs longer than this many characters are truncated before the prefix is added. Small
	// BERT-family models reject inputs over 512 tokens with an HTTP 400, which would fail the
	// whole embedding sync for one long line.
	maxInputChars?: number;
}

// Reads MEMORY_EMBED_URL and its companions. No URL means no embedder: semantic search stays off
// and keyword search keeps working. The default model name is the recommended same-size model; the
// server must actually serve it, and a mismatch shows up as an endpoint error at sync time.
export interface LlamaEmbedConfig {
	// A GGUF file path, or an hf: or https: model URI that the managed server downloads and caches.
	model: string;
	threads?: number;
	dimensions?: number;
}

// MEMORY_EMBED_LOCAL=1 selects the default local model, MEMORY_EMBED_LOCAL=light selects the
// lightweight model. Any other value is a GGUF path or URI. Both presets are served by the managed
// llama-server in server.ts. The quantization is a property of the GGUF file, so no dtype setting
// exists.
//
// The default is EmbeddingGemma 2 in the Unsloth UD-Q6_K_XL quantization (Apache 2.0).
// Benchmarked against the other quantizations on 2026-12-09: fidelity 0.99902 against BF16 with
// retrieval intact.
export const defaultLlamaModel = "hf:unsloth/embeddinggemma-2-GGUF/embeddinggemma-2-UD-Q6_K_XL.gguf";

// The lightweight preset is granite-embedding-107m-multilingual in Q8_0 (Apache 2.0, 384
// dimensions). Benchmarked 2027-01-01 against the default on an EN/ID/code corpus: batch-16 about
// 6x faster, half the download, about 130 MB less server RSS, and cross-lingual retrieval intact.
// bge-small-en-v1.5 is smaller still but English-only, and multilingual-e5-small GGUF conversions
// do not work in llama.cpp b13056.
export const lightLlamaModel = "hf:bartowski/granite-embedding-107m-multilingual-GGUF/granite-embedding-107m-multilingual-Q8_0.gguf";

// The museMemory settings block from agent/settings.json, parsed in settings.ts. Settings make
// local embeddings work without launcher environment variables. The MEMORY_* variables stay as
// explicit overrides and win over settings, field by field.
export interface MuseMemorySettings {
	// Same values as MEMORY_EMBED_LOCAL: "light", "1"/"true", or a GGUF path or hf:/https: URI.
	embedLocal?: string;
	// llama-server thread count, same meaning as MEMORY_EMBED_THREADS.
	embedThreads?: number;
}

export function llamaConfigFromEnv(
	env: Record<string, string | undefined>,
	settings: MuseMemorySettings = {},
): LlamaEmbedConfig | null {
	const value = env.MEMORY_EMBED_LOCAL?.trim() || settings.embedLocal;
	if (!value) return null;
	const dimensionsRaw = env.MEMORY_EMBED_DIMENSIONS?.trim();
	let dimensions: number | undefined;
	if (dimensionsRaw) {
		dimensions = Number(dimensionsRaw);
		if (!Number.isInteger(dimensions) || dimensions <= 0) throw new Error(`MEMORY_EMBED_DIMENSIONS must be a positive integer, got "${dimensionsRaw}".`);
	}
	const threadsRaw = env.MEMORY_EMBED_THREADS?.trim();
	let threads = settings.embedThreads;
	if (threadsRaw) {
		threads = Number(threadsRaw);
		if (!Number.isInteger(threads) || threads <= 0) throw new Error(`MEMORY_EMBED_THREADS must be a positive integer, got "${threadsRaw}".`);
	}
	const lower = value.toLowerCase();
	return {
		model: value === "1" || lower === "true" ? defaultLlamaModel : lower === "light" ? lightLlamaModel : value,
		threads,
		dimensions,
	};
}

type ModelFamily = "embeddinggemma" | "bge" | "granite" | "other";

// The family follows from the model name in the path or URI. It decides the prompt prefixes, the
// pooling mode, and the input cap. An unknown model gets no prefix, no pooling flag, and no cap.
function modelFamily(model: string): ModelFamily {
	const name = model.toLowerCase();
	if (name.includes("embeddinggemma")) return "embeddinggemma";
	if (name.includes("bge")) return "bge";
	if (name.includes("granite")) return "granite";
	return "other";
}

// The prompt prefixes from each model card. Granite needs none. Other models get no prefix unless
// MEMORY_EMBED_QUERY_PREFIX and MEMORY_EMBED_PASSAGE_PREFIX are set.
export function localPrefixes(model: string, env: Record<string, string | undefined>): { queryPrefix: string; passagePrefix: string } {
	switch (modelFamily(model)) {
		case "embeddinggemma":
			return { queryPrefix: "task: search result | query: ", passagePrefix: "title: none | text: " };
		case "bge":
			return { queryPrefix: "Represent this sentence for searching relevant passages: ", passagePrefix: "" };
		case "granite":
			return { queryPrefix: "", passagePrefix: "" };
		default:
			return { queryPrefix: env.MEMORY_EMBED_QUERY_PREFIX ?? "", passagePrefix: env.MEMORY_EMBED_PASSAGE_PREFIX ?? "" };
	}
}

// The llama-server pooling mode for the model, or null for the server default. The BERT-family
// models pool the CLS token. Without the flag the server default gives weaker vectors.
export function poolingForModel(model: string): string | null {
	const family = modelFamily(model);
	return family === "bge" || family === "granite" ? "cls" : null;
}

// The input character cap for the model, or undefined for no cap. The BERT-family models accept
// at most 512 tokens and reject longer inputs, so their cap keeps every input under that limit.
export function maxInputCharsForModel(model: string): number | undefined {
	const family = modelFamily(model);
	return family === "bge" || family === "granite" ? 1500 : undefined;
}

export function embedConfigFromEnv(env: Record<string, string | undefined>): EmbedConfig | null {
	const url = env.MEMORY_EMBED_URL?.trim();
	if (!url) return null;
	const dimensions = env.MEMORY_EMBED_DIMENSIONS ? Number(env.MEMORY_EMBED_DIMENSIONS) : undefined;
	if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 8)) {
		throw new Error(`MEMORY_EMBED_DIMENSIONS must be an integer of at least 8. Got "${env.MEMORY_EMBED_DIMENSIONS}".`);
	}
	return {
		url: url.replace(/\/+$/, ""),
		model: env.MEMORY_EMBED_MODEL?.trim() || "BAAI/bge-small-en-v1.5",
		apiKey: env.MEMORY_EMBED_API_KEY?.trim() || undefined,
		dimensions,
		queryPrefix: env.MEMORY_EMBED_QUERY_PREFIX ?? "",
		passagePrefix: env.MEMORY_EMBED_PASSAGE_PREFIX ?? "",
	};
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
	text(): Promise<string>;
}>;

const globalFetch: FetchFn = (url, init) => fetch(url, init) as ReturnType<FetchFn>;

// Truncation supports Matryoshka models: keep the first N components, then renormalize, which is
// the documented way to shrink Qwen3 and EmbeddingGemma vectors. A no-dimension vector is only
// normalized, so cosine distance in the index matches cosine similarity at query time.
export function finishVector(vector: ArrayLike<number>, dimensions?: number): Float32Array {
	const length = dimensions ?? vector.length;
	if (vector.length < length) throw new Error(`The embedding endpoint returned ${vector.length} dimensions. The configured dimension is ${length}.`);
	const out = new Float32Array(length);
	let norm = 0;
	for (let i = 0; i < length; i++) {
		out[i] = Number(vector[i]);
		norm += out[i] * out[i];
	}
	norm = Math.sqrt(norm);
	if (norm === 0) throw new Error("The embedding endpoint returned a zero vector.");
	for (let i = 0; i < length; i++) out[i] /= norm;
	return out;
}

interface EmbeddingResponseItem {
	index: number;
	embedding: number[];
}

export class HttpEmbedder implements Embedder {
	readonly name: string;
	dimensions: number | undefined;
	private readonly config: EmbedConfig;
	private readonly fetchFn: FetchFn;

	constructor(config: EmbedConfig, fetchFn: FetchFn = globalFetch) {
		this.config = config;
		this.name = config.model;
		this.dimensions = config.dimensions;
		this.fetchFn = fetchFn;
	}

	async embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]> {
		if (texts.length === 0) return [];
		const prefix = kind === "query" ? this.config.queryPrefix : this.config.passagePrefix;
		const cap = this.config.maxInputChars;
		const inputs = texts.map((text) => prefix + (cap !== undefined && text.length > cap ? text.slice(0, cap) : text));
		const response = await this.fetchFn(`${this.config.url}/embeddings`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
			},
			body: JSON.stringify({ model: this.config.model, input: inputs }),
		});
		if (!response.ok) {
			throw new Error(`Embedding endpoint ${this.config.url} answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
		}
		const body = (await response.json()) as { data?: EmbeddingResponseItem[] };
		if (!Array.isArray(body.data) || body.data.length !== texts.length) {
			throw new Error(`Embedding endpoint returned ${Array.isArray(body.data) ? body.data.length : "no"} vectors for ${texts.length} texts.`);
		}
		const ordered = [...body.data].sort((a, b) => a.index - b.index);
		const vectors = ordered.map((item) => finishVector(item.embedding, this.config.dimensions));
		this.dimensions = vectors[0].length;
		return vectors;
	}
}

// Deterministic word-hash vectors for tests and offline plumbing checks. Overlap in words gives
// overlap in vectors, and nothing more: this embedder has no semantic knowledge and the extension
// never selects it at runtime.
export class HashEmbedder implements Embedder {
	readonly name = "hash-test-embedder";
	readonly dimensions: number;

	constructor(dimensions = 64) {
		this.dimensions = dimensions;
	}

	async embed(texts: string[], _kind: "query" | "passage"): Promise<Float32Array[]> {
		return texts.map((text) => {
			const vector = new Float32Array(this.dimensions);
			for (const token of text.toLowerCase().split(/[^a-z0-9_]+/)) {
				if (token.length < 2) continue;
				const digest = createHash("sha256").update(token).digest();
				vector[digest[0] % this.dimensions] += 1;
				vector[digest[1] % this.dimensions] += 0.5;
			}
			return finishVector(vector);
		});
	}
}
