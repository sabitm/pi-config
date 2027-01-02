// Long-term memory for Pi: a curated MEMORY.md, dated notes, people and group pages, a claim spine
// with provenance and supersession, and search over the saved files and the opthist session databases.
//
// Saved memory belongs to one checkout by default. The store for a session is the partition for its
// canonical Git checkout root under the base root (see scope.ts). MEMORY_SCOPE=global selects one
// shared store at the base root. MEMORY_ROOT moves the base root. Transcript history and review
// read only sessions recorded inside the current checkout. The data directories are runtime data
// and stay out of git.
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mergeHits, type Claim } from "./src/db.ts";
import { embedConfigFromEnv, HttpEmbedder, llamaConfigFromEnv, localPrefixes, type Embedder } from "./src/embed.ts";
import { ManagedServerEmbedder } from "./src/server.ts";
import { parseMuseMemorySettings } from "./src/settings.ts";
import { searchHistory, sessionTextById } from "./src/history.ts";
import { renderClaim, renderForget, renderRemembered, renderSearch, renderTidy, renderUnclaimedLine } from "./src/render.ts";
import { markReviewed, pendingReview } from "./src/review.ts";
import { baseRootFor, storeLocationFor, type StoreLocation } from "./src/scope.ts";
import { synthesisExists, synthesisPrompt, synthesisStale, writeSynthesis } from "./src/synthesis.ts";
import { analyzeTidy, regenerateIndexes, staleCommitments } from "./src/tidy.ts";
import {
	forget,
	getLines,
	injectionText,
	memoryFileName,
	openStore,
	parseCitation,
	readLines,
	remember,
	reindex,
	resolveInside,
	syncEmbeddings,
	type MemoryStore,
} from "./src/store.ts";
import { closeTool, explainTool, getTool, rememberTool, searchTool, synthesisTool } from "./src/tools.ts";
import { resolveVecPath } from "./src/vec.ts";

const extensionDir = dirname(fileURLToPath(import.meta.url));

const baseRoot = (): string => baseRootFor(getAgentDir(), process.env);

const opthistDir = (): string => {
	const override = process.env.MEMORY_OPTHIST_DIR?.trim();
	return override ? resolve(override) : join(getAgentDir(), "opthist");
};

const locationFor = (cwd: string): StoreLocation => storeLocationFor(baseRoot(), cwd, process.env);

let vecCache: { root: string; path: string | null } | null = null;
function vecExtensionPath(): string | null {
	const root = baseRoot();
	if (!vecCache || vecCache.root !== root) {
		vecCache = { root, path: resolveVecPath(extensionDir, root, process.env) };
	}
	return vecCache.path;
}

const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

// One open store per call. The database file is small and WAL mode allows concurrent sessions.
function withStore<T>(cwd: string, run: (store: MemoryStore, location: StoreLocation) => T): T {
	const location = locationFor(cwd);
	const store = openStore(location.dir, { vecExtensionPath: vecExtensionPath() });
	try {
		return run(store, location);
	} finally {
		store.db.close();
	}
}

async function withStoreAsync<T>(cwd: string, run: (store: MemoryStore, location: StoreLocation) => Promise<T>): Promise<T> {
	const location = locationFor(cwd);
	const store = openStore(location.dir, { vecExtensionPath: vecExtensionPath() });
	try {
		return await run(store, location);
	} finally {
		store.db.close();
	}
}

// The embedder comes from the environment and the museMemory settings block. An HTTP endpoint
// wins over a local model, and MEMORY_* variables override settings. The
// result is cached for the process: a local model loads once, not once per search. A bad
// configuration is reported once per call site instead of breaking the extension load. The managed
// server assets live at the base root, shared by every scope: they hold no project data.
let embedderCache: { embedder: Embedder | null; error: string | null } | null = null;
let managedServer: ManagedServerEmbedder | null = null;
// Set by the extension entry point to Pi's effective settings. Null outside Pi (tests that drive
// the module directly), where only the environment configures the embedder.
let settingsProvider: () => unknown = () => null;

function configuredEmbedder(): { embedder: Embedder | null; error: string | null } {
	if (embedderCache) return embedderCache;
	try {
		const config = embedConfigFromEnv(process.env);
		if (config) embedderCache = { embedder: new HttpEmbedder(config), error: null };
		else {
			const local = llamaConfigFromEnv(process.env, parseMuseMemorySettings(settingsProvider()));
			if (local) {
				const root = baseRoot();
				managedServer = new ManagedServerEmbedder(local, localPrefixes(local.model, process.env), {
					binDir: join(root, "bin"),
					modelsDir: join(root, "models"),
					// Multiple Pi processes share the model cache, not ownership of the server.
					stateFile: join(root, `llama-server-${randomUUID()}.json`),
				});
				embedderCache = { embedder: managedServer, error: null };
			} else {
				embedderCache = { embedder: null, error: null };
			}
		}
	} catch (error) {
		embedderCache = { embedder: null, error: error instanceof Error ? error.message : String(error) };
	}
	return embedderCache;
}

function lineTextOf(store: MemoryStore, claim: Claim): string | null {
	if (!claim.memoryPath || !claim.memoryLine) return null;
	try {
		const lines = readLines(store.root, claim.memoryPath);
		return lines[claim.memoryLine - 1] ?? null;
	} catch {
		return null;
	}
}

// Target resolution order: a claim URI, then a citation with a line, then a claim ID or its unique start.
function explain(cwd: string, target: string): string {
	return withStore(cwd, (store) => {
		const trimmed = target.trim();
		const claimUriMatch = trimmed.match(/^memory:\/\/claim\/([0-9a-f]+)$/i);
		if (!claimUriMatch) {
			const citation = parseCitation(trimmed);
			if (citation.line !== null && citation.path.endsWith(".md")) {
				const { relativePath } = resolveInside(store.root, citation.path);
				const claim = store.db.claimAt(relativePath, citation.line);
				if (!claim) {
					const lines = readLines(store.root, relativePath);
					const content = lines[citation.line - 1];
					if (content === undefined) throw new Error(`Line ${citation.line} does not exist. ${relativePath} has ${lines.length} lines.`);
					return renderUnclaimedLine(relativePath, citation.line, content);
				}
				const linked = new Map(store.db.chainOf(claim.id).map((item) => [item.id, item]));
				return renderClaim(claim, lineTextOf(store, claim), linked);
			}
		}
		const claim = store.db.resolveClaim(claimUriMatch ? claimUriMatch[1] : trimmed);
		const linked = new Map(store.db.chainOf(claim.id).map((item) => [item.id, item]));
		return renderClaim(claim, lineTextOf(store, claim), linked);
	});
}

async function runSearch(cwd: string, queries: string[], maxResults: number, historical = false): Promise<string> {
	const location = locationFor(cwd);
	// A pool twice the result size lets salience reorder comparable hits before the cut.
	const keywordHits = withStore(cwd, (store) => {
		reindex(store);
		return store.db.search(queries, maxResults * 2, { historical });
	});
	let hits = mergeHits(keywordHits, [], maxResults);
	let semanticNote: string | undefined;
	const { embedder, error } = configuredEmbedder();
	if (error) {
		semanticNote = `Semantic search is off: ${error}`;
	} else if (embedder) {
		try {
			const semanticHits = await withStoreAsync(cwd, async (store) => {
				await syncEmbeddings(store, embedder);
				const vectors = await embedder.embed(queries, "query");
				const merged = new Map<string, (typeof keywordHits)[number]>();
				for (const vector of vectors) {
					for (const hit of store.db.semanticSearch(vector, embedder.name, maxResults * 2, 0.3, historical)) {
						const key = `${hit.path}:${hit.line}`;
						const existing = merged.get(key);
						if (!existing || hit.score > existing.score) merged.set(key, hit);
					}
				}
				return { list: [...merged.values()].sort((a, b) => b.score - a.score), vecActive: store.db.hasVec };
			});
			if (semanticHits.list.length > 0) hits = mergeHits(keywordHits, semanticHits.list, maxResults);
			semanticNote = `Semantic search: ${embedder.name} via ${semanticHits.vecActive ? "sqlite-vec (vec0)" : "brute-force cosine (sqlite-vec not loaded)"}, merged with keyword results by rank fusion.`;
		} catch (embedError) {
			semanticNote = `Semantic search failed and keyword results are shown alone: ${embedError instanceof Error ? embedError.message : String(embedError)}`;
		}
	}
	const historyHits = searchHistory(opthistDir(), queries, maxResults, location.scopeRoot);
	return renderSearch(hits, historyHits, queries, semanticNote);
}

// Checks a source quote against the user and assistant text of its session. True when found,
// false when the session text exists and the quote is not in it, null when no check is possible.
// The comparison ignores case and whitespace runs. The result is a label only: an unverified
// quote never blocks a save.
function verifyQuote(quote: string | undefined, sessionId: string | null): boolean | null {
	if (!quote?.trim() || !sessionId) return null;
	const text = sessionTextById(opthistDir(), sessionId);
	if (!text) return null;
	const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
	return normalize(text).includes(normalize(quote));
}

export default function memory(pi: ExtensionAPI) {
	settingsProvider = () => pi.getSettings();
	// The managed llama-server stops with the session. The embedder also kills it on process exit,
	// which covers paths that never reach this event.
	pi.on("session_shutdown", async () => {
		await managedServer?.stop();
	});

	// A review turn that has started and not settled yet. The watermark is written only when that
	// turn settles without abort or error. Starting Pi and exiting, or aborting the review, leaves
	// the sessions pending.
	let awaitingReview: { root: string; sessionIds: string[] } | null = null;
	let lastRunFailed = false;

	// Starts a dedicated review turn for the pending sessions in scope. With ignoreState, the newest
	// past session is offered again. Returns false when there is nothing to review.
	function startReview(ctx: ExtensionContext, ignoreState: boolean): boolean {
		const location = locationFor(ctx.cwd);
		const pending = pendingReview(location.dir, opthistDir(), ctx.sessionManager.getSessionId(), {
			ignoreState,
			scopeRoot: location.scopeRoot,
		});
		if (!pending) return false;
		awaitingReview = { root: location.dir, sessionIds: pending.sessionIds };
		lastRunFailed = false;
		pi.sendMessage({ customType: "memory", content: pending.block, display: true }, { triggerTurn: true });
		return true;
	}

	pi.on("agent_end", (event) => {
		if (!awaitingReview) return;
		const messages = (event as { messages?: { role?: string; stopReason?: string }[] }).messages ?? [];
		const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
		lastRunFailed = lastAssistant?.stopReason === "error" || lastAssistant?.stopReason === "aborted";
	});

	pi.on("agent_settled", (event) => {
		if (!awaitingReview) return;
		const { root, sessionIds } = awaitingReview;
		awaitingReview = null;
		if (!event.aborted && !lastRunFailed) {
			try {
				markReviewed(root, sessionIds);
			} catch {
				// A failed watermark write leaves the sessions pending for the next review.
			}
		}
		lastRunFailed = false;
	});

	pi.on("session_start", async (event, ctx) => {
		const location = locationFor(ctx.cwd);
		try {
			const { embedder } = configuredEmbedder();
			if (embedder) {
				await withStoreAsync(ctx.cwd, async (store) => {
					reindex(store);
					await syncEmbeddings(store, embedder);
				});
			} else {
				withStore(ctx.cwd, (store) => reindex(store));
			}
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`memory: init failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
		// Maintenance checks. Each failure is silent: maintenance must not block the session. The
		// user sees at most one notify, and only when something needs attention.
		try {
			regenerateIndexes(location.dir);
			const notes: string[] = [];
			const check = withStore(ctx.cwd, (store) => ({
				active: store.db.countByStatus("active"),
				stale: staleCommitments(store).length,
			}));
			if (check.stale > 0) notes.push(`${check.stale} stale commitment${check.stale === 1 ? "" : "s"}. Run /memory tidy.`);
			if (synthesisStale(location.dir, check.active)) notes.push("The synthesis is stale. Run /memory synthesize.");
			if (notes.length > 0 && ctx.hasUI) ctx.ui.notify(`memory: ${notes.join(" ")}`, "info");
			// Transcript review is manual by default. A separate startup review turn runs only when
			// MEMORY_AUTO_REVIEW=1 is set. Excerpts never enter a normal task prompt.
			if (event.reason !== "reload" && process.env.MEMORY_AUTO_REVIEW === "1") {
				startReview(ctx, false);
			}
		} catch {
			// Maintenance is best effort. The commands report errors when the user runs them.
		}
	});

	// The injection is stable while MEMORY.md does not change, so the prompt cache holds across turns.
	pi.on("before_agent_start", (event, ctx) => {
		try {
			const text = injectionText(locationFor(ctx.cwd).dir);
			return { systemPrompt: `${event.systemPrompt}\n\n${text}` };
		} catch {
			// A broken store must not block the run. The tools report the error when they are used.
		}
		return undefined;
	});

	pi.registerTool({
		...searchTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const queries = params.queries.map((query) => query.trim()).filter(Boolean);
			if (queries.length === 0) throw new Error("At least one non-empty query is required.");
			return textResult(await runSearch(ctx.cwd, queries, params.maxResults ?? 6, params.historical ?? false));
		},
	});

	pi.registerTool({
		...getTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			return textResult(withStore(ctx.cwd, (_store, location) => getLines(location.dir, params.path, params.from, params.lines)));
		},
	});

	pi.registerTool({
		...explainTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			return textResult(explain(ctx.cwd, params.target));
		},
	});

	pi.registerTool({
		...rememberTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			// Tolerate closing fields from an older schema or a model that pads optionals. A real
			// closes value still closes the commitment. An empty closes value and a stray resolution
			// are ignored, so the save succeeds on the first call.
			const extras = params as { closes?: string; resolution?: "done" | "cancelled" };
			const result = withStore(ctx.cwd, (store) =>
				remember(store, {
					text: params.text,
					kind: params.kind,
					section: params.section,
					confidence: params.confidence,
					sourceQuote: params.sourceQuote,
					quoteVerified: verifyQuote(params.sourceQuote, ctx.sessionManager.getSessionId()),
					supersedes: params.supersedes,
					person: params.person,
					group: params.group,
					closes: extras.closes,
					resolution: extras.resolution,
					sourceSession: ctx.sessionManager.getSessionId(),
				}),
			);
			let text = renderRemembered(result.claim, result.reinforced, result.closed);
			const { embedder } = configuredEmbedder();
			if (embedder) {
				try {
					const sync = await withStoreAsync(ctx.cwd, (store) => syncEmbeddings(store, embedder));
					text += ` Semantic index: ${sync.total} lines embedded with ${embedder.name} (${sync.vecActive ? "vec0" : "brute-force fallback"}).`;
				} catch (error) {
					text += ` Semantic index update failed: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			return textResult(text);
		},
	});

	pi.registerTool({
		...closeTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const result = withStore(ctx.cwd, (store) =>
				remember(store, {
					text: params.outcome,
					closes: params.claimId,
					resolution: params.resolution,
					sourceQuote: params.sourceQuote,
					quoteVerified: verifyQuote(params.sourceQuote, ctx.sessionManager.getSessionId()),
					sourceSession: ctx.sessionManager.getSessionId(),
				}),
			);
			let text = renderRemembered(result.claim, result.reinforced, result.closed);
			const { embedder } = configuredEmbedder();
			if (embedder) {
				try {
					const sync = await withStoreAsync(ctx.cwd, (store) => syncEmbeddings(store, embedder));
					text += ` Semantic index: ${sync.total} lines embedded with ${embedder.name} (${sync.vecActive ? "vec0" : "brute-force fallback"}).`;
				} catch (error) {
					text += ` Semantic index update failed: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			return textResult(text);
		},
	});

	pi.registerTool({
		...synthesisTool,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const location = locationFor(ctx.cwd);
			const active = withStore(ctx.cwd, (store) => store.db.countByStatus("active"));
			writeSynthesis(location.dir, params.content, active);
			return textResult(`Synthesis written to SYNTHESIS.md (${params.content.trim().length} characters, ${active} active claims). It is injected at the next session start.`);
		},
	});

	pi.registerCommand("memory", {
		description: "Long-term memory: /memory status, /memory search <query>, /memory embed, /memory forget <claim ID>, /memory review, /memory tidy, /memory synthesize",
		getArgumentCompletions: (prefix: string) => {
			const candidates = ["status", "search ", "embed", "forget ", "review", "tidy", "synthesize"];
			return candidates.filter((candidate) => candidate.startsWith(prefix)).map((candidate) => ({ value: candidate, label: candidate.trim() }));
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const [command, ...rest] = trimmed.split(/\s+/).filter(Boolean);
			const location = locationFor(ctx.cwd);
			try {
				if (!command || command === "status") {
					const { embedder, error } = configuredEmbedder();
					const status = withStore(ctx.cwd, (store) => ({
						active: store.db.countByStatus("active"),
						superseded: store.db.countByStatus("superseded"),
						retracted: store.db.countByStatus("retracted"),
						closed: store.db.countByStatus("done") + store.db.countByStatus("cancelled"),
						vecVersion: store.db.vecVersion,
						embedded: embedder ? store.db.embeddingCount(embedder.name) : 0,
					}));
					const semantic = error
						? `Semantic search: configuration error: ${error}`
						: embedder
							? `Semantic search: ${embedder.name}, ${status.embedded} lines embedded, index ${status.vecVersion ? `sqlite-vec ${status.vecVersion}` : "brute-force cosine (sqlite-vec not loaded; run npm install in the extension directory to enable vec0)"}.`
							: "Semantic search: off. Set museMemory.embedLocal in settings.json (\"light\" for the granite model, \"1\" for EmbeddingGemma), or MEMORY_EMBED_URL / MEMORY_EMBED_LOCAL in the environment.";
					const synthesis = !synthesisExists(location.dir)
						? "Synthesis: none yet. Run /memory synthesize."
						: synthesisStale(location.dir, status.active)
							? "Synthesis: stale. Run /memory synthesize."
							: "Synthesis: current.";
					const scope = location.scopeRoot ? `Scope: ${location.scopeRoot} (project partition).` : "Scope: global (MEMORY_SCOPE=global).";
					ctx.ui.notify(
						`Memory store: ${location.dir}\n${scope}\nClaims: ${status.active} active, ${status.superseded} superseded, ${status.retracted} retracted, ${status.closed} closed commitments. Curated file: ${memoryFileName}.\n${semantic}\n${synthesis}`,
						"info",
					);
					return;
				}
				if (command === "search") {
					const query = rest.join(" ");
					if (!query) throw new Error("Usage: /memory search <query>");
					pi.sendMessage({ customType: "memory", content: await runSearch(ctx.cwd, [query], 6), display: true });
					return;
				}
				if (command === "embed") {
					const { embedder, error } = configuredEmbedder();
					if (error) throw new Error(error);
					if (!embedder) throw new Error("No embedder is configured. Set museMemory.embedLocal in settings.json, or MEMORY_EMBED_URL / MEMORY_EMBED_LOCAL in the environment, first.");
					const sync = await withStoreAsync(ctx.cwd, (store) => {
						reindex(store);
						return syncEmbeddings(store, embedder);
					});
					ctx.ui.notify(
						`Semantic index: ${sync.embedded} lines embedded or updated, ${sync.removed} removed, ${sync.total} total with ${embedder.name}. Index: ${sync.vecActive ? "sqlite-vec vec0" : "brute-force cosine (sqlite-vec not loaded)"}.`,
						"info",
					);
					return;
				}
				if (command === "forget") {
					const target = rest.join(" ");
					if (!target) throw new Error("Usage: /memory forget <claim ID>");
					if (!ctx.hasUI) throw new Error("Forget needs the interactive UI for its confirmation.");
					const plan = withStore(ctx.cwd, (store) => {
						const claim = store.db.resolveClaim(target);
						return { claim, chain: store.db.chainOf(claim.id).filter((item) => item.status !== "retracted") };
					});
					if (plan.chain.length === 0) throw new Error(`Claim ${plan.claim.id} is already retracted.`);
					const ok = await ctx.ui.confirm(
						"Forget this memory?",
						`Retract ${plan.chain.length} linked claim${plan.chain.length === 1 ? "" : "s"}:\n${plan.chain.map((item) => `- ${item.id} (${item.status}): ${item.text}`).join("\n")}\n\nThe bullets leave MEMORY.md, the daily notes, and the people and group pages. The claim rows stay as retracted records.`,
					);
					if (!ok) return;
					const result = withStore(ctx.cwd, (store) => forget(store, plan.claim.id));
					const text = renderForget(result.retracted, result.bulletsRemoved, result.dailyLinesRemoved, result.pageLinesRemoved);
					ctx.ui.notify(text, "info");
					pi.sendMessage({ customType: "memory", content: text, display: true });
					return;
				}
				if (command === "review") {
					// Manual review offers the pending sessions first. With none pending, it offers the
					// newest past session again for a re-run.
					if (!startReview(ctx, false) && !startReview(ctx, true)) {
						ctx.ui.notify("memory: no past session to review in this scope.", "info");
					}
					return;
				}
				if (command === "tidy") {
					const { embedder } = configuredEmbedder();
					if (embedder) {
						await withStoreAsync(ctx.cwd, async (store) => {
							reindex(store);
							await syncEmbeddings(store, embedder);
						});
					}
					const report = withStore(ctx.cwd, (store) => analyzeTidy(store, embedder?.name ?? null));
					const indexes = regenerateIndexes(location.dir);
					pi.sendMessage({ customType: "memory", content: renderTidy(report, indexes), display: true });
					return;
				}
				if (command === "synthesize") {
					pi.sendMessage({ customType: "memory", content: synthesisPrompt, display: true }, { triggerTurn: true });
					return;
				}
				ctx.ui.notify("Usage: /memory [status|search <query>|embed|forget <claim ID>|review|tidy|synthesize]", "warning");
			} catch (error) {
				ctx.ui.notify(`memory: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
