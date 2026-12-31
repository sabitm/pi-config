import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const EDIT_ENTRY = "codemode-scripts.edit";
const FUNCTION_ENTRY = "codemode-scripts.function";
const REPLAY_PREFIX = /^\s*\/\/[ \t]*@replay\b/;
const REPLAY = /^\/\/[ \t]*@replay[ \t]+([a-zA-Z0-9-]+:[1-9][0-9]*)$/;
const USE_PREFIX = /^\/\/[ \t]*@use(?=[ \t]|$)/;
const FUNCTION_NAME = /^[a-z][a-z0-9_]{0,47}$/;
const SHOW_CHARS = 8000;

interface Script {
	id: string;
	code: string;
	from?: string;
	name?: string;
}

function* scripts(branch: SessionEntry[], currentCallId: string): Generator<Script> {
	let skippedCurrent = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === EDIT_ENTRY) {
			const data = entry.data as { code?: unknown; from?: unknown } | undefined;
			if (typeof data?.code === "string" && typeof data.from === "string") {
				yield { id: `${entry.id}:1`, code: data.code, from: data.from };
			}
		}
		if (entry.type === "custom" && entry.customType === FUNCTION_ENTRY) {
			const data = entry.data as { code?: unknown; name?: unknown; from?: unknown } | undefined;
			if (typeof data?.code === "string" && typeof data.name === "string" && FUNCTION_NAME.test(data.name)) {
				yield {
					id: `${entry.id}:1`, code: data.code, name: data.name,
					from: typeof data.from === "string" ? data.from : undefined,
				};
			}
		}
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const { content } = entry.message;
		// Skip the current assistant message, including sibling calls that may not have run yet.
		if (!skippedCurrent && content.some((part) => part.type === "toolCall" && part.id === currentCallId)) {
			skippedCurrent = true;
			continue;
		}
		for (let j = content.length - 1; j >= 0; j--) {
			const part = content[j];
			if (part.type !== "toolCall" || part.name !== "codemode") continue;
			const code = part.arguments?.code;
			if (typeof code !== "string" || !code.trim() || REPLAY_PREFIX.test(code)) continue;
			yield { id: `${entry.id}:${j + 1}`, code };
		}
	}
}

function findScript(branch: SessionEntry[], callId: string, ref: string, named = false) {
	for (const script of scripts(branch, callId)) {
		if (named && !script.name) continue;
		if (script.id === ref || (named && script.name === ref)) return script;
	}
}

function bindFunctions(code: string, branch: SessionEntry[], callId: string) {
	const lines = code.split("\n");
	const index = lines[0].trimStart().startsWith("// @options:") ? 1 : 0;
	const header = lines[index]?.trim();
	if (!header || !USE_PREFIX.test(header)) return code;

	const refs = header.replace(USE_PREFIX, "").trim();
	if (!refs) throw new Error("Use // @use <name-or-version-id> [more names or IDs].");
	const functions = new Map<string, string>();
	for (const ref of refs.split(/\s+/)) {
		const fn = findScript(branch, callId, ref, true);
		if (!fn?.name) throw new Error(`Function ${ref} was not found on the active branch.`);
		if (functions.has(fn.name)) throw new Error(`Import only one version of ${fn.name} per call.`);
		functions.set(fn.name, fn.code);
	}
	// Compile the quoted bodies inside the current QuickJS VM, sharing its tool hooks and deadline.
	lines[index] = `const saved = (() => {
		const compile = Object.getPrototypeOf(async function () {}).constructor;
		const functions = Object.create(null);
		for (const [name, source] of ${JSON.stringify(Array.from(functions))}) {
			const body = compile("input", "saved", source);
			functions[name] = (input = {}) => body(input, functions);
		}
		return Object.freeze(functions);
	})();`;
	return lines.join("\n");
}

function validateBody(code: string) {
	if (!code.trim() || REPLAY_PREFIX.test(code)) throw new Error("Save a nonempty function body, not a replay directive.");
	// Constructing the function validates body syntax without executing it on the host.
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
	try {
		new AsyncFunction("input", "saved", code);
	} catch (error) {
		throw new Error(`Invalid function body: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function preview(code: string) {
	const line = code.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("// @options:")) ?? "";
	return line.length > 100 ? `${line.slice(0, 100)}...` : line;
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

export default function (pi: ExtensionAPI) {
	function saveFunction(ctx: ExtensionContext, name: string, code: string, from?: string) {
		validateBody(code);
		pi.appendEntry(FUNCTION_ENTRY, { name, code, from });
		const entry = ctx.sessionManager.getLeafEntry();
		if (entry?.type !== "custom" || entry.customType !== FUNCTION_ENTRY) throw new Error("Could not find the saved function.");
		return textResult(`Saved ${name} as ${entry.id}:1. Import it with // @use ${name}, then call await saved.${name}(input).`);
	}

	pi.registerTool({
		name: "codemode_scripts",
		label: "Codemode scripts",
		exposure: "model-only",
		description: "Manage Codemode scripts in the active session. Only the current conversation history is visible. list finds earlier scripts and versions. show reads exact source by ID or function name. edit replaces unique text in a raw script or the latest version of a named function. save_function names a script by id, with optional full code to parameterize it, or creates one from code. replace_function saves a full new body under an existing name. list_functions shows each current version. Bodies are async Codemode statements with input and saved bindings. To call, start Codemode with // @use <name-or-version-id> [more ...] (after // @options: if present), then await saved.<name>({ ... }). The caller sets options and imports any dependencies. To rerun a raw script by ID, pass only // @replay <id>. Execution can repeat side effects.",
		promptSnippet: "Find scripts and save, edit, or call session-scoped Codemode functions",
		parameters: Type.Object({
			action: StringEnum(["list", "show", "edit", "save_function", "replace_function", "list_functions"] as const),
			id: Type.Optional(Type.String({ description: "Source or version ID for show, edit, or save_function. A named edit by ID requires the current version." })),
			name: Type.Optional(Type.String({ description: "Function name for show, edit, save_function, or replace_function. Use lowercase letters, digits, and underscores, starting with a letter." })),
			code: Type.Optional(Type.String({ description: "Full async Codemode body for save_function or replace_function. Read arguments from input and return the result." })),
			query: Type.Optional(Type.String({ description: "Filter list results by case-insensitive literal text in the source or function name." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: "Maximum list entries (default 10)." })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based list index or show character offset from the previous page." })),
			oldText: Type.Optional(Type.String({ minLength: 1, description: "Exact text to replace. Must occur once in the source." })),
			newText: Type.Optional(Type.String({ description: "Replacement text. Use an empty string to delete oldText." })),
		}, { additionalProperties: false }),
		async execute(callId, params, _signal, _onUpdate, ctx) {
			const branch = ctx.sessionManager.getBranch();
			const offset = params.offset ?? 0;
			if (params.action === "list" || params.action === "list_functions") {
				const query = params.query?.trim().toLowerCase();
				const limit = params.limit ?? 10;
				const rows: string[] = [];
				const names = new Set<string>();
				let matched = 0;
				for (const script of scripts(branch, callId)) {
					if (params.action === "list_functions") {
						if (!script.name || names.has(script.name)) continue;
						names.add(script.name);
					}
					if (query && !script.name?.includes(query) && !script.code.toLowerCase().includes(query)) continue;
					if (matched++ < offset) continue;
					if (rows.length === limit) {
						rows.push(`Next offset: ${offset + limit}`);
						break;
					}
					const name = script.name ? ` [${script.name}]` : "";
					const from = script.from ? ` (${script.name ? "from" : "edit of"} ${script.from})` : "";
					rows.push(`${script.id}${name}${from}  ${preview(script.code)}`);
				}
				const kind = params.action === "list_functions" ? "functions" : "scripts";
				return textResult(rows.join("\n") || `No matching Codemode ${kind}.`);
			}

			if (params.action === "save_function" || params.action === "replace_function") {
				const { name, id } = params;
				if (!name || !FUNCTION_NAME.test(name)) {
					throw new Error("Use a function name of 1 to 48 lowercase letters, digits, or underscores, starting with a letter.");
				}
				const current = findScript(branch, callId, name, true);
				let from: Script | undefined;
				if (params.action === "replace_function") {
					if (!current) throw new Error(`Function ${name} was not found on the active branch.`);
					if (id || params.code === undefined) throw new Error("replace_function requires the name and full code.");
					from = current;
				} else {
					if (current) throw new Error(`Function ${name} already exists. Use replace_function to save a new version.`);
					if (id) {
						from = findScript(branch, callId, id);
						if (!from) throw new Error(`Script ${id} was not found on the active branch.`);
					}
				}
				const code = params.code ?? from?.code;
				if (code === undefined) throw new Error("save_function requires a source ID or full code.");
				if (code === current?.code) throw new Error("The replacement makes no changes.");
				return saveFunction(ctx, name, code, from?.id);
			}

			const ref = params.id || params.name;
			if (!ref) throw new Error(`${params.action} requires a script ID or function name.`);
			const script = findScript(branch, callId, ref, !params.id);
			if (!script) throw new Error(`Script ${ref} was not found on the active branch.`);
			if (params.action === "show") {
				if (offset >= script.code.length) throw new Error("Offset is outside the source.");
				const end = offset + SHOW_CHARS;
				const next = end < script.code.length ? `Next offset: ${end}\n\n` : "";
				return textResult(next + script.code.slice(offset, end));
			}

			if (params.name && params.name !== script.name) throw new Error(`Script ${ref} does not match function ${params.name}.`);
			if (script.name && params.id) {
				const current = findScript(branch, callId, script.name, true);
				if (current?.id !== script.id) throw new Error(`Edit the current version of ${script.name} (${current?.id}).`);
			}
			const { oldText, newText } = params;
			if (!oldText || newText === undefined) throw new Error("edit requires oldText and newText.");
			const start = script.code.indexOf(oldText);
			if (start === -1 || start !== script.code.lastIndexOf(oldText)) {
				throw new Error("oldText must occur exactly once in the script.");
			}
			if (oldText === newText) throw new Error("The edit makes no changes.");
			const code = script.code.slice(0, start) + newText + script.code.slice(start + oldText.length);
			if (script.name) return saveFunction(ctx, script.name, code, script.id);
			if (!code.trim() || REPLAY_PREFIX.test(code)) throw new Error("Save a nonempty script, not a replay directive.");
			pi.appendEntry(EDIT_ENTRY, { code, from: script.id });
			const entry = ctx.sessionManager.getLeafEntry();
			if (entry?.type !== "custom" || entry.customType !== EDIT_ENTRY) throw new Error("Could not find the saved edit.");
			return textResult(`Saved ${entry.id}:1 (edit of ${script.id}).`);
		},
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "codemode" || typeof event.input.code !== "string") return;
		let code = event.input.code;
		if (!REPLAY_PREFIX.test(code) && !/^[ \t]*\/\/[ \t]*@use(?=[ \t\r\n]|$)/m.test(code)) return;
		const branch = ctx.sessionManager.getBranch();
		if (REPLAY_PREFIX.test(code)) {
			const id = REPLAY.exec(code.trim())?.[1];
			if (!id) return { block: true, reason: "Use only // @replay <id> as the Codemode source." };
			const script = findScript(branch, event.toolCallId, id);
			if (!script) return { block: true, reason: `Script ${id} was not found on the active branch.` };
			if (script.name) return { block: true, reason: `Import ${id} with // @use, then call saved.${script.name}(input).` };
			code = script.code;
		}
		try {
			event.input.code = bindFunctions(code, branch, event.toolCallId);
		} catch (error) {
			return { block: true, reason: error instanceof Error ? error.message : String(error) };
		}
	});
}
