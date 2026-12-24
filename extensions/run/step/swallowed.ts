/** Finds the fields of a tool call that a model wrote into the text of the field before them. */

/**
 * `{ summary: 'Done.</summary>\n<parameter name="commits">["1234567"]' }` becomes
 * `{ summary: "Done.", commits: ["1234567"] }`. The model does not see what it did: it hears that a field
 * is missing, and sends the same again. fields: the names that the tool has. A field that was sent is never
 * replaced. So a text that only talks about such markup stays, unless it names a field that was left out.
 */
export function withSwallowed(args: unknown, fields: string[]): unknown {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
	const found: Record<string, unknown> = { ...args };
	for (const [name, value] of Object.entries(args)) {
		if (typeof value !== "string" || !fields.includes(name)) continue;
		const end = value.search(new RegExp(`</${name}>\\s*<parameter name="\\w+">`));
		if (end < 0) continue;
		// The names are in the pattern's group, so they come between the texts.
		const [, ...parts] = value.slice(end).split(/<parameter name="(\w+)">/);
		const others = parts.flatMap((other, i) => (i % 2 ? [] : [{ other, written: parts[i + 1] }]));
		if (others.some(({ other }) => !fields.includes(other) || other in found)) continue;
		found[name] = valueOf(value.slice(0, end));
		for (const { other, written } of others) found[other] = valueOf(written.replace(new RegExp(`\\s*(</(parameter|${other})>\\s*)?$`), ""));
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
