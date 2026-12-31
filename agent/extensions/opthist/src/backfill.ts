// Arguments and model choice of /opthist-backfill. No Pi imports, so the tests run without Pi.
export const backfillUsage = "usage: /opthist-backfill [--limit N] [--model provider/id]";

export function parseBackfillArgs(args: string): { limit?: number; model?: string } {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const options: { limit?: number; model?: string } = {};
	for (let i = 0; i < tokens.length; i += 2) {
		const value = tokens[i + 1];
		const n = Number(value);
		if (tokens[i] === "--limit" && Number.isInteger(n) && n >= 1) options.limit = n;
		else if (tokens[i] === "--model" && value && !value.startsWith("--")) options.model = value;
		else throw new Error(backfillUsage);
	}
	return options;
}

interface Registry<T> {
	find(provider: string, id: string): T | undefined;
	hasConfiguredAuth(model: T): boolean;
}

// A model ID can contain "/" (for example on OpenRouter), so only the first one separates the provider.
export function findModel<T>(registry: Registry<T>, spec: string): T {
	const slash = spec.indexOf("/");
	const model = slash > 0 ? registry.find(spec.slice(0, slash), spec.slice(slash + 1)) : undefined;
	if (!model) throw new Error(`model "${spec}" does not exist. Use provider/id, for example from the --model completion.`);
	if (!registry.hasConfiguredAuth(model)) throw new Error(`no credentials for model "${spec}".`);
	return model;
}

// Pi replaces the whole argument text with the chosen value, so each value repeats the text before the model.
export function completeModel(prefix: string, models: { provider: string; id: string }[]): { value: string; label: string }[] | null {
	const match = /^(|.*\s)(--model\s+)(\S*)$/s.exec(prefix);
	if (!match) return null;
	const typed = match[3].toLowerCase();
	const items = models
		.map((model) => `${model.provider}/${model.id}`)
		.filter((name) => name.toLowerCase().includes(typed))
		.map((name) => ({ value: `${match[1]}${match[2]}${name}`, label: name }));
	return items.length > 0 ? items : null;
}
