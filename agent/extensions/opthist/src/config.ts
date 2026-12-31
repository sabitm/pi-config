// The summary mode, kept in config.json for all sessions.
//   main: the main model writes summaries with row_summary
//   auto: the tool is hidden, and another model writes the summary after each turn
//   off:  the tool is hidden, and only /opthist-backfill writes summaries
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const summaryModes = ["main", "auto", "off"] as const;
export type SummaryMode = (typeof summaryModes)[number];
export interface SummaryConfig {
	mode: SummaryMode;
	// Used in auto mode. Undefined means the default model.
	model?: string;
}

const isMode = (value: unknown): value is SummaryMode => summaryModes.includes(value as SummaryMode);

// A broken file gives main, the mode that needs no setup, and a warning.
export function readConfig(path: string): SummaryConfig & { warning?: string } {
	if (!existsSync(path)) return { mode: "main" };
	try {
		const { mode, model } = JSON.parse(readFileSync(path, "utf8"));
		if (!isMode(mode) || (model !== undefined && typeof model !== "string")) throw new Error(`mode must be ${summaryModes.join(", ")}, and model must be text`);
		return model ? { mode, model } : { mode };
	} catch (error) {
		return { mode: "main", warning: `${path} is not valid (${error instanceof Error ? error.message : String(error)}). The mode is main.` };
	}
}

export function writeConfig(path: string, config: SummaryConfig) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

export const summaryUsage = "usage: /opthist-summary [main | auto [--model provider/id] | off]";

// Undefined for no arguments: the command then only shows the mode.
export function parseSummaryArgs(args: string): SummaryConfig | undefined {
	const [mode, flag, model, ...rest] = args.trim().split(/\s+/).filter(Boolean);
	if (mode === undefined) return undefined;
	if (!isMode(mode) || rest.length > 0) throw new Error(summaryUsage);
	if (flag === undefined) return { mode };
	if (mode !== "auto" || flag !== "--model" || !model || model.startsWith("--")) throw new Error(summaryUsage);
	return { mode, model };
}

export function describeConfig({ mode, model }: SummaryConfig, defaultModel: string): string {
	if (mode === "main") return "mode main: the main model writes the summaries.";
	if (mode === "auto") return `mode auto: ${model ?? defaultModel} writes a summary after each turn.`;
	return "mode off: no summaries are written. Use /opthist-backfill.";
}
