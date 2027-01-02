import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { searchHistory } from "../src/history.ts";
import { baseRootFor, cwdInScope, scopeRootFor, storeLocationFor } from "../src/scope.ts";
import { redactSecrets } from "../src/secrets.ts";
import { injectionText, openStore, reindex, remember } from "../src/store.ts";
import { expect } from "./expect.ts";
import { makeOpthistSession } from "./opthist-fixture.ts";

function withBase(run: (base: string) => void): void {
	const base = mkdtempSync(join(tmpdir(), "memory-scope-"));
	try {
		run(base);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

function makeRepo(base: string, name: string): string {
	const repo = join(base, name);
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(join(repo, "src", "deep"), { recursive: true });
	return repo;
}

describe("scope resolution", () => {
	test("subdirectories share the checkout root scope", () => {
		withBase((base) => {
			const repo = makeRepo(base, "repo-a");
			expect(scopeRootFor(join(repo, "src", "deep"))).toBe(scopeRootFor(repo));
			const fromRoot = storeLocationFor(join(base, "root"), repo, {});
			const fromDeep = storeLocationFor(join(base, "root"), join(repo, "src", "deep"), {});
			expect(fromDeep.dir).toBe(fromRoot.dir);
			expect(fromRoot.dir).toContain(join("projects", "repo-a-"));
		});
	});

	test("unrelated checkouts get separate partitions, a worktree is its own scope", () => {
		withBase((base) => {
			const a = makeRepo(base, "repo-a");
			const b = makeRepo(base, "repo-b");
			const worktree = join(base, "repo-a-wt");
			mkdirSync(worktree, { recursive: true });
			writeFileSync(join(worktree, ".git"), `gitdir: ${join(a, ".git", "worktrees", "wt")}\n`);
			const root = join(base, "root");
			const dirs = [a, b, worktree].map((cwd) => storeLocationFor(root, cwd, {}).dir);
			expect(new Set(dirs).size).toBe(3);
		});
	});

	test("a symlinked cwd resolves to the canonical checkout", () => {
		withBase((base) => {
			const repo = makeRepo(base, "repo-a");
			const link = join(base, "link-a");
			symlinkSync(repo, link);
			expect(scopeRootFor(join(link, "src"))).toBe(scopeRootFor(repo));
		});
	});

	test("outside a checkout the cwd itself is the scope", () => {
		withBase((base) => {
			const plain = join(base, "plain");
			mkdirSync(join(plain, "sub"), { recursive: true });
			expect(scopeRootFor(plain)).not.toBe(scopeRootFor(join(plain, "sub")));
		});
	});

	test("global mode is explicit and MEMORY_ROOT moves the base root", () => {
		withBase((base) => {
			const repo = makeRepo(base, "repo-a");
			const global = storeLocationFor(join(base, "root"), repo, { MEMORY_SCOPE: "global" });
			expect(global.dir).toBe(join(base, "root"));
			expect(global.scopeRoot).toBeNull();
			expect(baseRootFor("/agent", { MEMORY_ROOT: join(base, "disposable") })).toBe(join(base, "disposable"));
			expect(baseRootFor("/agent", {})).toBe(join("/agent", "memory-muse"));
		});
	});

	test("cwdInScope accepts the root and children, rejects siblings and unknown", () => {
		withBase((base) => {
			const repo = makeRepo(base, "repo-a");
			const scopeRoot = scopeRootFor(repo);
			expect(cwdInScope(repo, scopeRoot)).toBe(true);
			expect(cwdInScope(join(repo, "src"), scopeRoot)).toBe(true);
			expect(cwdInScope(join(base, "repo-a-other"), scopeRoot)).toBe(false);
			expect(cwdInScope(null, scopeRoot)).toBe(false);
		});
	});
});

describe("two-repo isolation", () => {
	test("a fact and a transcript from repo A do not reach repo B", () => {
		withBase((base) => {
			const repoA = makeRepo(base, "repo-a");
			const repoB = makeRepo(base, "repo-b");
			const root = join(base, "root");
			const opthistDir = join(base, "opthist");
			const locA = storeLocationFor(root, repoA, {});
			const locB = storeLocationFor(root, join(repoB, "src"), {});
			const storeA = openStore(locA.dir);
			try {
				remember(storeA, { text: "Repo A deploys on Friday." });
			} finally {
				storeA.db.close();
			}
			makeOpthistSession(opthistDir, "session-a", repoA, [{ role: "user", text: "Repo A deploys on Friday." }]);
			// Injection and search in repo B see nothing from repo A.
			expect(injectionText(locB.dir)).not.toContain("Repo A deploys");
			const storeB = openStore(locB.dir);
			try {
				reindex(storeB);
				expect(storeB.db.search(["deploys Friday"], 6)).toEqual([]);
			} finally {
				storeB.db.close();
			}
			expect(searchHistory(opthistDir, ["deploys Friday"], 6, locB.scopeRoot)).toEqual([]);
			// Repo A still sees its own fact and transcript.
			expect(injectionText(locA.dir)).toContain("Repo A deploys on Friday.");
			expect(searchHistory(opthistDir, ["deploys Friday"], 6, locA.scopeRoot).length).toBe(1);
		});
	});
});

describe("redaction", () => {
	test("credential-shaped spans are replaced, plain text stays", () => {
		expect(redactSecrets("password: hunter2 and api_key = abc123")).toBe("[redacted] and [redacted]");
		expect(redactSecrets("the password is stored in the vault")).toBe("the password is stored in the vault");
		expect(redactSecrets("SPC_EC=xyz; SPC_ST=abc")).toBe("[redacted]; [redacted]");
	});
});

describe("checkout identity", () => {
	test("a nested checkout is a different scope in both directions", () => {
		withBase((base) => {
			const outer = makeRepo(base, "outer");
			const nested = join(outer, "nested");
			mkdirSync(join(nested, ".git"), { recursive: true });
			mkdirSync(join(nested, "src"), { recursive: true });
			const outerScope = scopeRootFor(outer);
			const nestedScope = scopeRootFor(nested);
			expect(nestedScope).not.toBe(outerScope);
			expect(cwdInScope(nested, outerScope)).toBe(false);
			expect(cwdInScope(join(nested, "src"), outerScope)).toBe(false);
			expect(cwdInScope(outer, nestedScope)).toBe(false);
			expect(cwdInScope(join(nested, "src"), nestedScope)).toBe(true);
			// Ordinary subdirectories of the outer checkout still share its scope.
			expect(cwdInScope(join(outer, "src", "deep"), outerScope)).toBe(true);
			const root = join(base, "root");
			expect(storeLocationFor(root, nested, {}).dir).not.toBe(storeLocationFor(root, outer, {}).dir);
		});
	});

	test("a symlink to a subdirectory shares the checkout scope and partition", () => {
		withBase((base) => {
			const repo = makeRepo(base, "repo-a");
			const link = join(base, "link-to-src");
			symlinkSync(join(repo, "src"), link);
			expect(scopeRootFor(link)).toBe(scopeRootFor(repo));
			expect(cwdInScope(link, scopeRootFor(repo))).toBe(true);
			const root = join(base, "root");
			expect(storeLocationFor(root, link, {}).dir).toBe(storeLocationFor(root, repo, {}).dir);
		});
	});

	test("a deleted recorded directory belongs to no scope, even with a Git ancestor", () => {
		withBase((base) => {
			const repo = makeRepo(base, "repo-a");
			const gone = join(repo, "src", "deleted-session-dir");
			expect(cwdInScope(gone, scopeRootFor(repo))).toBe(false);
		});
	});
});
