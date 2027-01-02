import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const upstreamSha256 = "27931f249a79f8cb2890868e930058ea0c26ed90d04e11efed8a4b181f1b0835";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

const shutdown = `  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason === "quit" && (ctx.mode === "print" || ctx.mode === "json")) {
      await background?.dispose();
      await closeJobs();
      await (pending ?? capture(ctx));
      store?.close();
      store = undefined;
      return;
    }

    controller?.abort();
    // Preserve pending evidence and let any in-progress disk commit finish before closing the store.
    const cleanup = Promise.allSettled([pending, background?.dispose(), closeJobs()]).then(() => {
      store?.close();
      store = undefined;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([cleanup, new Promise<void>(resolve => { timer = setTimeout(resolve, 750); })]);
    } finally {
      clearTimeout(timer);
    }
  });
`;

export default async function memoryFastExit(pi: ExtensionAPI): Promise<void> {
  const dir = join(getAgentDir(), "npm", "node_modules", "@nothumanwork", "pi-memory");
  const original = await readFile(join(dir, "index.ts"), "utf8");
  if (digest(original) !== upstreamSha256) {
    throw new Error("pi-memory fast-exit patch requires the original @nothumanwork/pi-memory@0.3.0 entry point");
  }
  const start = original.indexOf('  pi.on("session_shutdown",');
  const end = original.indexOf('  pi.on("input",', start);
  if (start < 0 || end < 0) throw new Error("pi-memory shutdown handler not found");
  const patched = original.slice(0, start) + shutdown + original.slice(end);
  // Keep relative imports in the installed package. Generate the patched entry without modifying upstream files.
  const entry = join(dir, `.pi-fast-exit-${digest(patched).slice(0, 16)}.ts`);
  if (await readFile(entry, "utf8").catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }) !== patched) {
    const temp = `${entry}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, patched, { flag: "wx", mode: 0o600 });
      await rename(temp, entry);
    } finally {
      await rm(temp, { force: true });
    }
  }
  const { default: activate } = await import(pathToFileURL(entry).href);
  await activate(pi);
}
