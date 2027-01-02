// Credential patterns shared by the save refusal and excerpt redaction. A claim must never hold a
// credential: a matched value stops the save so the user sees the refusal and can rephrase. A
// transcript excerpt cannot refuse, so the same patterns redact the matched span instead.
const secretPatterns: { label: string; pattern: RegExp }[] = [
	{ label: "private key block", pattern: /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/ },
	{ label: "password assignment", pattern: /\b(pass(word)?|passwd|pwd)\s*[:=]\s*\S+/i },
	{ label: "API key or token assignment", pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key)\s*[:=]\s*\S+/i },
	{ label: "bearer token", pattern: /\bBearer\s+[A-Za-z0-9._-]{16,}/ },
	{ label: "OpenAI-style key", pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
	{ label: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
	{ label: "AWS access key", pattern: /\bAKIA[A-Z0-9]{16}\b/ },
	{ label: "session cookie value", pattern: /\b(SPC_EC|SPC_ST|sessionid|connect\.sid)\s*=\s*[^\s;]+/i },
];

export function findSecret(text: string): string | null {
	for (const { label, pattern } of secretPatterns) {
		if (pattern.test(text)) return label;
	}
	return null;
}

// Replaces every credential-shaped span with [redacted]. The surrounding text stays readable, so a
// review excerpt keeps its meaning without carrying the secret into another prompt.
export function redactSecrets(text: string): string {
	let out = text;
	for (const { pattern } of secretPatterns) {
		out = out.replace(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`), "[redacted]");
	}
	return out;
}
