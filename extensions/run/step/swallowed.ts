/** Finds the fields of a tool call that a model wrote into the text of the field before them. */

/**
 * `{ summary: 'Done.</summary>\n<parameter name="commits">["1234567"]' }` becomes
 * `{ summary: "Done.", commits: ["1234567"] }`. The model does not see what it did: it hears that a field
 * is missing, and sends the same again. fields: the names that the tool has. A text that only talks
 * about such markup stays: the field has to end there, and the ones after it must be missing.
 */
export function withSwallowed(args: unknown, fields: string[]): unknown {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
	const found: Record<string, unknown> = { ...args };
	for (const [name, value] of Object.entries(args)) {
		if (typeof value !== "string" || !value.includes(`</${name}>`)) continue;
		// The names are in the pattern's group, so they come between the texts.
		const [text, ...rest] = value.split(/<\/\w+>\s*<parameter name="(\w+)">/);
		const names = rest.filter((_, i) => i % 2 === 0);
		const ends = names.length > 0 && value.startsWith(`</${name}>`, text.length);
		if (!ends || names.some((other) => !fields.includes(other) || other in found)) continue;
		found[name] = text;
		names.forEach((other, i) => {
			found[other] = valueOf(rest[2 * i + 1].replace(/<\/\w+>\s*$/, ""));
		});
	}
	return found;
}

/** A list or an object is written as JSON, a text as it is. */
function valueOf(written: string): unknown {
	if (!/^\s*[[{]/.test(written)) return written;
	try {
		return JSON.parse(written);
	} catch {
		return written;
	}
}
