// Project scoping. Saved memory and transcript history belong to one checkout by default: the
// scope root is the canonical Git checkout root of the session cwd, so subdirectories share a
// scope and unrelated checkouts stay separate. Each scope owns a store partition under the base
// root. MEMORY_SCOPE=global is the explicit opt-in to one shared store at the base root, and
// MEMORY_ROOT moves the base root itself, which is how disposable tests stay out of the real
// store. The default base root is <agentDir>/memory-muse, separate from the agent/memory
// directory another memory plugin uses, so the two stores never index or write each other's data.
// No Pi imports, so tests can use this file directly.
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export function baseRootFor(agentDir: string, env: Record<string, string | undefined>): string {
	const override = env.MEMORY_ROOT?.trim();
	return override ? resolve(override) : join(agentDir, "memory-muse");
}

export function isGlobalScope(env: Record<string, string | undefined>): boolean {
	return env.MEMORY_SCOPE?.trim().toLowerCase() === "global";
}

function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

// The checkout root of a cwd: the nearest ancestor that holds a .git entry, as a directory for a
// normal clone or a file for a linked worktree. A worktree is its own checkout and its own scope.
// The cwd is canonicalized first, so a symlink into a checkout resolves to that checkout instead
// of forming a scope of its own. Outside any checkout the canonical cwd itself is the scope root.
export function scopeRootFor(cwd: string): string {
	const start = canonical(cwd);
	let dir = start;
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return start;
		dir = parent;
	}
}

export interface StoreLocation {
	// The store directory for this session.
	dir: string;
	// The canonical checkout root, or null in global mode.
	scopeRoot: string | null;
}

export function storeLocationFor(baseRoot: string, cwd: string, env: Record<string, string | undefined>): StoreLocation {
	if (isGlobalScope(env)) return { dir: baseRoot, scopeRoot: null };
	const scopeRoot = scopeRootFor(cwd);
	const hash = createHash("sha256").update(scopeRoot).digest("hex").slice(0, 8);
	const name = `${basename(scopeRoot) || "root"}-${hash}`;
	return { dir: join(baseRoot, "projects", name), scopeRoot };
}

// Whether a recorded session cwd belongs to a scope. The comparison is checkout identity, not
// directory containment: a nested checkout inside the scope root is a different scope, and its
// transcripts stay out of the outer scope. An unknown cwd belongs to no scope. A recorded
// directory that no longer exists also belongs to no scope, even when a Git ancestor survives:
// the walk upward cannot prove which checkout the session ran in.
export function cwdInScope(cwd: string | null, scopeRoot: string): boolean {
	if (!cwd || !existsSync(cwd)) return false;
	return scopeRootFor(cwd) === scopeRoot;
}
