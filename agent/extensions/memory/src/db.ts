// The claim spine and the search index. The Markdown files under the memory root are the human-readable
// projection. This database records where each durable fact came from and what replaced it.
// No Pi imports, so tests can use this file directly.
import { DatabaseSync } from "node:sqlite";
import { salienceOf } from "./salience.ts";
import { loadVec } from "./vec.ts";

// done and cancelled are closed commitments. The outcome is a superseding claim, linked both ways.
export type ClaimStatus = "active" | "superseded" | "retracted" | "done" | "cancelled";
export type ClaimKind = "fact" | "preference" | "decision" | "commitment" | "relationship" | "note";

export interface Claim {
	id: string;
	text: string;
	kind: ClaimKind;
	section: string;
	status: ClaimStatus;
	confidence: number;
	sourceQuote: string | null;
	// True when the quote was found in the source session transcript, false when it was checked and
	// not found, null when no check was possible. An unverified quote never blocks a save.
	quoteVerified: boolean | null;
	sourceSession: string | null;
	firstSeen: string;
	lastSeen: string;
	replaces: string | null;
	replacedBy: string | null;
	memoryPath: string | null;
	memoryLine: number | null;
	// The people or group page that also carries this claim, relative to the root, for example
	// people/ada.md. A claim saved with both a person and a group holds both paths, comma-joined.
	// Generated page paths never contain a comma, so the join stays parseable.
	pagePath: string | null;
	// How many times the same text was saved again after the first save.
	reinforceCount: number;
}

export interface SearchHit {
	path: string;
	line: number;
	content: string;
	score: number;
	claimId: string | null;
	claimStatus: ClaimStatus | null;
	// Salience of the claim behind the line, or null for an unclaimed line.
	salience: number | null;
}

const schema = `
CREATE TABLE IF NOT EXISTS claims (
	id TEXT PRIMARY KEY,
	text TEXT NOT NULL,
	kind TEXT NOT NULL,
	section TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'active',
	confidence REAL NOT NULL DEFAULT 1,
	source_quote TEXT,
	quote_verified INTEGER,
	source_session TEXT,
	first_seen TEXT NOT NULL,
	last_seen TEXT NOT NULL,
	replaces TEXT,
	replaced_by TEXT,
	memory_path TEXT,
	memory_line INTEGER,
	page_path TEXT,
	reinforce_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS entries (
	path TEXT NOT NULL,
	line INTEGER NOT NULL,
	content TEXT NOT NULL,
	PRIMARY KEY (path, line)
);
CREATE TABLE IF NOT EXISTS entry_embeddings (
	path TEXT NOT NULL,
	line INTEGER NOT NULL,
	model TEXT NOT NULL,
	dim INTEGER NOT NULL,
	hash TEXT NOT NULL,
	embedding BLOB NOT NULL,
	PRIMARY KEY (path, line, model)
);
CREATE TABLE IF NOT EXISTS vec_state (
	key TEXT PRIMARY KEY,
	value TEXT
);
`;

interface ClaimRow {
	[key: string]: unknown;
}

const toClaim = (row: ClaimRow): Claim => ({
	id: String(row.id),
	text: String(row.text),
	kind: String(row.kind) as ClaimKind,
	section: String(row.section),
	status: String(row.status) as ClaimStatus,
	confidence: Number(row.confidence),
	sourceQuote: row.source_quote == null ? null : String(row.source_quote),
	quoteVerified: row.quote_verified == null ? null : Number(row.quote_verified) !== 0,
	sourceSession: row.source_session == null ? null : String(row.source_session),
	firstSeen: String(row.first_seen),
	lastSeen: String(row.last_seen),
	replaces: row.replaces == null ? null : String(row.replaces),
	replacedBy: row.replaced_by == null ? null : String(row.replaced_by),
	memoryPath: row.memory_path == null ? null : String(row.memory_path),
	memoryLine: row.memory_line == null ? null : Number(row.memory_line),
	pagePath: row.page_path == null ? null : String(row.page_path),
	reinforceCount: row.reinforce_count == null ? 0 : Number(row.reinforce_count),
});

// Search terms: lowercase alphanumeric tokens of length 2 or more. One shared rule for the FTS path and
// the fallback path, so both paths rank the same lines first for the same query.
export function queryTerms(query: string): string[] {
	const seen = new Set<string>();
	for (const token of query.toLowerCase().split(/[^a-z0-9_]+/)) {
		if (token.length >= 2) seen.add(token);
	}
	return [...seen];
}

// Every indexed copy of a claim carries its ID: MEMORY.md bullets and people/group page lines use
// an HTML comment marker, daily notes use a [claim:id] prefix. Search resolves the claim from the
// marker, so a copy never reports a status the claim no longer has.
export function claimIdInLine(content: string): string | null {
	const match = content.match(/<!-- claim:([0-9a-f]{32}) -->/) ?? content.match(/\[claim:([0-9a-f]{32})\]/);
	return match ? match[1] : null;
}

// Normal recall shows active claims and unclaimed lines only. Superseded and closed claims appear
// in explicit historical lookup, labeled with their status. Retracted claims never re-enter recall.
export function statusVisible(status: ClaimStatus | null, historical: boolean): boolean {
	if (status === null || status === "active") return true;
	if (status === "retracted") return false;
	return historical;
}

function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	let at = haystack.indexOf(needle);
	while (at !== -1) {
		count++;
		at = haystack.indexOf(needle, at + needle.length);
	}
	return count;
}

export interface StoredEmbedding {
	path: string;
	line: number;
	hash: string;
	vector: Float32Array;
}

const toVector = (blob: unknown): Float32Array => {
	const bytes = blob as Uint8Array;
	const copy = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(copy).set(bytes);
	return new Float32Array(copy);
};

const toBlob = (vector: Float32Array): Buffer => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);

export class MemoryDb {
	readonly db: DatabaseSync;
	readonly path: string;
	readonly hasFts: boolean;
	// The sqlite-vec version string, for example v0.1.9, or null when the extension did not load.
	readonly vecVersion: string | null;
	private vecDim: number | null = null;

	constructor(path: string, options: { vecExtensionPath?: string | null } = {}) {
		this.path = path;
		// allowExtension only permits loadExtension. It loads nothing by itself.
		this.db = new DatabaseSync(path, { allowExtension: true });
		if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec(schema);
		// A database from before v0.7.0 has no page_path column. The CREATE TABLE above only covers
		// a fresh database, so an existing claims table gains the column here.
		const columns = this.db.prepare("PRAGMA table_info(claims)").all().map((row) => String(row.name));
		if (!columns.includes("page_path")) this.db.exec("ALTER TABLE claims ADD COLUMN page_path TEXT");
		if (!columns.includes("quote_verified")) this.db.exec("ALTER TABLE claims ADD COLUMN quote_verified INTEGER");
		if (!columns.includes("reinforce_count")) this.db.exec("ALTER TABLE claims ADD COLUMN reinforce_count INTEGER NOT NULL DEFAULT 0");
		this.vecVersion = loadVec(this.db, options.vecExtensionPath ?? null);
		let hasFts = false;
		try {
			this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(path UNINDEXED, line UNINDEXED, content)");
			hasFts = true;
		} catch {
			// A Node build without FTS5 keeps the plain entries table. search() then scores lines in code.
			hasFts = false;
		}
		this.hasFts = hasFts;
		const dim = this.db.prepare("SELECT value FROM vec_state WHERE key = 'vec_dim'").get();
		if (dim && this.vecVersion) this.vecDim = Number(dim.value);
	}

	close(): void {
		this.db.close();
	}

	// One rebuild replaces the whole index. Callers pass every indexable line of every Markdown file.
	// A full rebuild is simple and stays correct after edits, forget, and supersession change line numbers.
	rebuildIndex(lines: { path: string; line: number; content: string }[]): void {
		this.db.exec("BEGIN");
		try {
			this.db.exec("DELETE FROM entries");
			if (this.hasFts) this.db.exec("DELETE FROM entries_fts");
			const insert = this.db.prepare("INSERT INTO entries (path, line, content) VALUES (?, ?, ?)");
			const insertFts = this.hasFts ? this.db.prepare("INSERT INTO entries_fts (path, line, content) VALUES (?, ?, ?)") : null;
			for (const entry of lines) {
				insert.run(entry.path, entry.line, entry.content);
				insertFts?.run(entry.path, entry.line, entry.content);
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	// Best hits across all queries, deduplicated by path and line. Score is a rank value where higher is
	// better: FTS5 bm25 returns lower for better, so the sign flips. The fallback path uses term counts.
	search(queries: string[], maxResults: number, options: { historical?: boolean } = {}): SearchHit[] {
		const historical = options.historical ?? false;
		const byKey = new Map<string, SearchHit>();
		const claimsById = new Map<string, Claim>();
		const claimsByLine = new Map<string, Claim>();
		for (const claim of this.db.prepare("SELECT * FROM claims").all()) {
			const c = toClaim(claim as ClaimRow);
			claimsById.set(c.id, c);
			if (c.memoryPath && c.memoryLine) claimsByLine.set(`${c.memoryPath}:${c.memoryLine}`, c);
		}
		const add = (path: string, line: number, content: string, score: number) => {
			const key = `${path}:${line}`;
			const markerId = claimIdInLine(content);
			const claim = (markerId ? claimsById.get(markerId) : undefined) ?? claimsByLine.get(key);
			if (!statusVisible(claim?.status ?? null, historical)) return;
			const hit: SearchHit = { path, line, content, score, claimId: claim?.id ?? null, claimStatus: claim?.status ?? null, salience: claim ? salienceOf(claim) : null };
			const existing = byKey.get(key);
			if (!existing || hit.score > existing.score) byKey.set(key, hit);
		};
		for (const query of queries) {
			const terms = queryTerms(query);
			if (terms.length === 0) continue;
			if (this.hasFts) {
				const match = terms.map((term) => `"${term}"`).join(" OR ");
				try {
					const rows = this.db
						.prepare("SELECT path, line, content, bm25(entries_fts) AS rank FROM entries_fts WHERE entries_fts MATCH ? ORDER BY rank LIMIT ?")
						.all(match, maxResults * 8);
					for (const row of rows) add(String(row.path), Number(row.line), String(row.content), -Number(row.rank));
					continue;
				} catch {
					// Fall through to the scoring path for this query.
				}
			}
			for (const row of this.db.prepare("SELECT path, line, content FROM entries").all()) {
				const content = String(row.content).toLowerCase();
				let score = 0;
				for (const term of terms) score += countOccurrences(content, term);
				if (score > 0) add(String(row.path), Number(row.line), String(row.content), score);
			}
		}
		return [...byKey.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line).slice(0, maxResults);
	}

	getClaim(id: string): Claim | undefined {
		const row = this.db.prepare("SELECT * FROM claims WHERE id = ?").get(id);
		return row ? toClaim(row as ClaimRow) : undefined;
	}

	// A full ID, or a unique start of one. Several matches return an error that names the candidates.
	resolveClaim(target: string): Claim {
		const exact = this.getClaim(target);
		if (exact) return exact;
		const rows = this.db.prepare("SELECT * FROM claims WHERE id LIKE ? ORDER BY first_seen").all(`${target}%`);
		if (rows.length === 0) throw new Error(`No claim matches "${target}".`);
		if (rows.length > 1) {
			throw new Error(`"${target}" matches several claims: ${rows.map((row) => String(row.id)).join(", ")}. Give more characters.`);
		}
		return toClaim(rows[0] as ClaimRow);
	}

	claimAt(path: string, line: number): Claim | undefined {
		const row = this.db.prepare("SELECT * FROM claims WHERE memory_path = ? AND memory_line = ?").get(path, line);
		return row ? toClaim(row as ClaimRow) : undefined;
	}

	insertClaim(claim: Claim): void {
		this.db
			.prepare(
				"INSERT INTO claims (id, text, kind, section, status, confidence, source_quote, quote_verified, source_session, first_seen, last_seen, replaces, replaced_by, memory_path, memory_line, page_path, reinforce_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				claim.id,
				claim.text,
				claim.kind,
				claim.section,
				claim.status,
				claim.confidence,
				claim.sourceQuote,
				claim.quoteVerified === null ? null : claim.quoteVerified ? 1 : 0,
				claim.sourceSession,
				claim.firstSeen,
				claim.lastSeen,
				claim.replaces,
				claim.replacedBy,
				claim.memoryPath,
				claim.memoryLine,
				claim.pagePath,
				claim.reinforceCount,
			);
	}

	updateClaim(claim: Claim): void {
		this.db
			.prepare(
				"UPDATE claims SET text = ?, kind = ?, section = ?, status = ?, confidence = ?, source_quote = ?, quote_verified = ?, source_session = ?, first_seen = ?, last_seen = ?, replaces = ?, replaced_by = ?, memory_path = ?, memory_line = ?, page_path = ?, reinforce_count = ? WHERE id = ?",
			)
			.run(
				claim.text,
				claim.kind,
				claim.section,
				claim.status,
				claim.confidence,
				claim.sourceQuote,
				claim.quoteVerified === null ? null : claim.quoteVerified ? 1 : 0,
				claim.sourceSession,
				claim.firstSeen,
				claim.lastSeen,
				claim.replaces,
				claim.replacedBy,
				claim.memoryPath,
				claim.memoryLine,
				claim.pagePath,
				claim.reinforceCount,
				claim.id,
			);
	}

	allClaims(): Claim[] {
		return this.db.prepare("SELECT * FROM claims ORDER BY first_seen").all().map((row) => toClaim(row as ClaimRow));
	}

	countByStatus(status: ClaimStatus): number {
		return Number(this.db.prepare("SELECT COUNT(*) AS n FROM claims WHERE status = ?").get(status)!.n);
	}

	// The full linked chain of a claim: follow replaces and replaced_by in both directions.
	// Forget retracts the whole chain, because a superseded copy still holds the same information.
	chainOf(id: string): Claim[] {
		const byId = new Map(this.allClaims().map((claim) => [claim.id, claim]));
		const start = byId.get(id);
		if (!start) return [];
		const found = new Map<string, Claim>();
		const queue = [start];
		while (queue.length > 0) {
			const current = queue.pop()!;
			if (found.has(current.id)) continue;
			found.set(current.id, current);
			for (const linked of [current.replaces, current.replacedBy]) {
				const next = linked ? byId.get(linked) : undefined;
				if (next && !found.has(next.id)) queue.push(next);
			}
		}
		// Order the chain from the oldest claim forward: start at the claim that replaces nothing in
		// the chain, then follow replacedBy links. firstSeen alone cannot order claims saved in the
		// same millisecond.
		const chain = [...found.values()];
		const inChain = new Set(chain.map((claim) => claim.id));
		const ordered: Claim[] = [];
		const placed = new Set<string>();
		let current = chain.find((claim) => !claim.replaces || !inChain.has(claim.replaces));
		while (current && !placed.has(current.id)) {
			ordered.push(current);
			placed.add(current.id);
			current = current.replacedBy ? found.get(current.replacedBy) : undefined;
		}
		for (const claim of chain) if (!placed.has(claim.id)) ordered.push(claim);
		return ordered;
	}

	// --- Embeddings and semantic search ---

	upsertEmbedding(path: string, line: number, model: string, hash: string, vector: Float32Array): void {
		this.db
			.prepare(
				"INSERT INTO entry_embeddings (path, line, model, dim, hash, embedding) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(path, line, model) DO UPDATE SET dim = excluded.dim, hash = excluded.hash, embedding = excluded.embedding",
			)
			.run(path, line, model, vector.length, hash, toBlob(vector));
	}

	storedEmbeddings(model: string): StoredEmbedding[] {
		return this.db
			.prepare("SELECT path, line, hash, embedding FROM entry_embeddings WHERE model = ?")
			.all(model)
			.map((row) => ({ path: String(row.path), line: Number(row.line), hash: String(row.hash), vector: toVector(row.embedding) }));
	}

	// Removes embeddings for the model whose path and line are not in validKeys ("path:line").
	// Returns the number removed.
	pruneEmbeddings(model: string, validKeys: Set<string>): number {
		const rows = this.db.prepare("SELECT path, line FROM entry_embeddings WHERE model = ?").all(model);
		const remove = this.db.prepare("DELETE FROM entry_embeddings WHERE path = ? AND line = ? AND model = ?");
		let removed = 0;
		for (const row of rows) {
			if (!validKeys.has(`${String(row.path)}:${Number(row.line)}`)) {
				remove.run(String(row.path), Number(row.line), model);
				removed++;
			}
		}
		return removed;
	}

	embeddingCount(model: string): number {
		return Number(this.db.prepare("SELECT COUNT(*) AS n FROM entry_embeddings WHERE model = ?").get(model)!.n);
	}

	get hasVec(): boolean {
		return this.vecVersion !== null && this.vecDim !== null;
	}

	// Creates the vec0 table for the dimension, or recreates it when the dimension changed.
	// A no-op without sqlite-vec: the stored BLOB vectors still serve brute-force search.
	ensureVecTable(dimensions: number): void {
		if (!this.vecVersion) return;
		if (this.vecDim === dimensions) return;
		this.db.exec("DROP TABLE IF EXISTS entries_vec");
		this.db.exec(`CREATE VIRTUAL TABLE entries_vec USING vec0(embedding float[${dimensions}] distance_metric=cosine)`);
		this.db.prepare("INSERT INTO vec_state (key, value) VALUES ('vec_dim', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(dimensions));
		this.vecDim = dimensions;
	}

	// Rebuilds the vec0 mirror from the stored embeddings of one model. The vec0 rowid is the
	// entry_embeddings rowid, so a KNN result joins back without a mapping table.
	syncVecTable(model: string): void {
		if (!this.hasVec) return;
		this.db.exec("BEGIN");
		try {
			this.db.exec("DELETE FROM entries_vec");
			if (model) this.db.prepare("INSERT INTO entries_vec (rowid, embedding) SELECT rowid, embedding FROM entry_embeddings WHERE model = ?").run(model);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private contentOf(path: string, line: number): string {
		const row = this.db.prepare("SELECT content FROM entries WHERE path = ? AND line = ?").get(path, line);
		return row ? String(row.content) : "";
	}

	// Cosine search over one model. vec0 answers when it is loaded and synced; otherwise the stored
	// vectors are scored in code, which is fast enough for a personal memory store. The score of a
	// hit is cosine similarity, from -1 to 1. Hits below minScore are dropped.
	semanticSearch(vector: Float32Array, model: string, maxResults: number, minScore = 0.3, historical = false): SearchHit[] {
		const claimsById = new Map<string, Claim>();
		const claimsByLine = new Map<string, Claim>();
		for (const claim of this.db.prepare("SELECT * FROM claims").all()) {
			const c = toClaim(claim as ClaimRow);
			claimsById.set(c.id, c);
			if (c.memoryPath && c.memoryLine) claimsByLine.set(`${c.memoryPath}:${c.memoryLine}`, c);
		}
		const hits: SearchHit[] = [];
		const push = (path: string, line: number, score: number) => {
			if (score < minScore) return;
			const content = this.contentOf(path, line);
			const markerId = claimIdInLine(content);
			const claim = (markerId ? claimsById.get(markerId) : undefined) ?? claimsByLine.get(`${path}:${line}`);
			if (!statusVisible(claim?.status ?? null, historical)) return;
			hits.push({ path, line, content, score, claimId: claim?.id ?? null, claimStatus: claim?.status ?? null, salience: claim ? salienceOf(claim) : null });
		};
		if (this.hasVec && vector.length === this.vecDim) {
			try {
				const rows = this.db.prepare("SELECT rowid, distance FROM entries_vec WHERE embedding MATCH ? AND k = ?").all(vector, maxResults * 4);
				const lookup = this.db.prepare("SELECT path, line FROM entry_embeddings WHERE rowid = ?");
				for (const row of rows) {
					const entry = lookup.get(Number(row.rowid));
					if (entry) push(String(entry.path), Number(entry.line), 1 - Number(row.distance));
				}
				return hits.sort((a, b) => b.score - a.score).slice(0, maxResults);
			} catch {
				// Fall through to brute force when the vec0 table is missing or out of sync.
			}
		}
		for (const stored of this.storedEmbeddings(model)) {
			if (stored.vector.length !== vector.length) continue;
			let dot = 0;
			for (let i = 0; i < vector.length; i++) dot += vector[i] * stored.vector[i];
			push(stored.path, stored.line, dot);
		}
		return hits.sort((a, b) => b.score - a.score).slice(0, maxResults);
	}
}

// Merges keyword and semantic hits with reciprocal rank fusion. A hit present in both lists ranks
// above a hit present in one, without mixing the two score scales. Order inside each input list is
// its rank. Salience adds a small bonus, worth about two rank positions at most, so a more salient
// claim wins between comparable hits and never overrides a clearly better match. The returned
// score is the fusion value, for display order only.
export function mergeHits(keyword: SearchHit[], semantic: SearchHit[], maxResults: number): SearchHit[] {
	const byKey = new Map<string, { hit: SearchHit; fusion: number }>();
	const add = (hits: SearchHit[]) => {
		hits.forEach((hit, index) => {
			const key = `${hit.path}:${hit.line}`;
			const existing = byKey.get(key);
			const entry = existing ?? { hit, fusion: 0 };
			entry.fusion += 1 / (60 + index + 1) + (existing ? 0 : 0.0005 * (hit.salience ?? 0));
			if (hit.claimId && !entry.hit.claimId) entry.hit = hit;
			byKey.set(key, entry);
		});
	};
	add(keyword);
	add(semantic);
	return [...byKey.values()]
		.sort((a, b) => b.fusion - a.fusion)
		.slice(0, maxResults)
		.map(({ hit, fusion }) => ({ ...hit, score: fusion }));
}
