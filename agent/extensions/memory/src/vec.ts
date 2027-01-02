// sqlite-vec loading. The extension is a prebuilt binary, one per platform. Resolution order:
// MEMORY_SQLITE_VEC_PATH, then the sqlite-vec npm package installed in the extension directory,
// then a vec0 binary placed in the memory root. Every failure is a null result, never an exception:
// semantic search then falls back to brute-force cosine over the stored vectors, and keyword
// search is unaffected. No Pi imports.
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const binaryName = process.platform === "win32" ? "vec0.dll" : process.platform === "darwin" ? "vec0.dylib" : "vec0.so";

export function resolveVecPath(extensionDir: string, memoryRoot: string, env: Record<string, string | undefined>): string | null {
	const fromEnv = env.MEMORY_SQLITE_VEC_PATH?.trim();
	if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
	try {
		// The sqlite-vec package resolves its own per-platform binary package.
		const require = createRequire(join(extensionDir, "package.json"));
		const sqliteVec = require("sqlite-vec") as { getLoadablePath(): string };
		const path = sqliteVec.getLoadablePath();
		if (existsSync(path)) return path;
	} catch {
		// The package is not installed in the extension directory.
	}
	const local = join(memoryRoot, binaryName);
	return existsSync(local) ? local : null;
}

// Loads the extension into an open database. The database must have been created with
// allowExtension: true; a database created without it refuses loadExtension, and that refusal is
// reported as a null version like every other load failure.
export function loadVec(db: DatabaseSync, path: string | null): string | null {
	if (!path) return null;
	try {
		db.loadExtension(path);
		const row = db.prepare("SELECT vec_version() AS v").get();
		return row ? String(row.v) : null;
	} catch {
		return null;
	}
}
