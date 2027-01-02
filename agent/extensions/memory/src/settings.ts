// Native Pi settings for Muse Memory, read from the museMemory block in agent/settings.json
// through Pi's effective settings (global and trusted project settings merged). Settings make
// local embeddings work without launcher environment variables. The MEMORY_* variables stay as
// explicit overrides and win over settings (see llamaConfigFromEnv in embed.ts), so a one-off run
// can change the model or thread count without editing settings. No Pi imports: the caller
// passes the raw settings object from Pi's effective settings.
import type { MuseMemorySettings } from "./embed.ts";

export function parseMuseMemorySettings(settings: unknown): MuseMemorySettings {
	if (!settings || typeof settings !== "object") return {};
	const block = (settings as Record<string, unknown>).museMemory;
	if (block === undefined) return {};
	if (!block || typeof block !== "object" || Array.isArray(block)) {
		throw new Error("The museMemory setting must be an object, for example { \"embedLocal\": \"light\", \"embedThreads\": 2 }.");
	}
	const raw = block as Record<string, unknown>;
	const parsed: MuseMemorySettings = {};
	if (raw.embedLocal !== undefined) {
		if (typeof raw.embedLocal !== "string" || !raw.embedLocal.trim()) {
			throw new Error("The museMemory.embedLocal setting must be a non-empty string: \"light\", \"1\", or a GGUF path or URI.");
		}
		parsed.embedLocal = raw.embedLocal.trim();
	}
	if (raw.embedThreads !== undefined) {
		if (!Number.isInteger(raw.embedThreads) || (raw.embedThreads as number) <= 0) {
			throw new Error(`The museMemory.embedThreads setting must be a positive integer, got ${JSON.stringify(raw.embedThreads)}.`);
		}
		parsed.embedThreads = raw.embedThreads as number;
	}
	return parsed;
}

