/** Finds the fields of a tool call that a model wrote into the text of the field before them. */

/**
 * `{ summary: 'Done.</summary>\n<parameter name="commits">["1234567"]' }` becomes
 * `{ summary: "Done.", commits: ["1234567"] }`. The model does not see what it did: it hears that a field
 * is missing, and sends the same again. fields: the names that the tool has. A field that was sent is never
 * replaced. So a text that only talks about such markup stays, unless it names a missing field where one can begin.
 */
export function withSwallowed(args: unknown, fields: string[]): unknown {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
	const found: Record<string, unknown> = { ...args };
	for (const [name, value] of Object.entries(args)) {
		if (typeof value !== "string" || !fields.includes(name)) continue;
		const marks = marksIn(value, name, (field) => fields.includes(field) && !(field in found));
		if (!marks.length) continue;
		found[name] = valueOf(value.slice(0, value.lastIndexOf(`</${name}>`, marks[0].from)));
		marks.forEach(({ field, to }, i) => {
			const written = value.slice(to, marks[i + 1]?.from);
			found[field] = valueOf(written.replace(new RegExp(`\\s*(</(parameter|invoke|${field})>\\s*)*$`), ""));
		});
	}
	return found;
}

type Mark = { field: string; from: number; to: number };

/**
 * The tags in the text of `name` that begin a missing field. The first one follows `</name>`, a later one any
 * closing tag or a line break. Any other one is part of the text around it.
 */
function marksIn(value: string, name: string, missing: (field: string) => boolean): Mark[] {
	const marks: Mark[] = [];
	for (const { 0: tag, 1: field, index } of value.matchAll(/<parameter name="(\w+)">/g)) {
		const before = marks.length ? /(<\/\w+>|\n)\s*$/ : new RegExp(`</${name}>\\s*$`);
		if (!before.test(value.slice(0, index)) || !missing(field) || marks.some((m) => m.field === field)) continue;
		marks.push({ field, from: index, to: index + tag.length });
	}
	return marks;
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
