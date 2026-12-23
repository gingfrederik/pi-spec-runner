import assert from "node:assert/strict";
import { test } from "node:test";
import { withSwallowed } from "../step/swallowed.ts";

const FIELDS = ["status", "summary", "commits", "decisions", "notes", "answers"];
const F1 = { id: "F1", result: "fixed", detail: "in efccbfa" };

test("a field that ended up in the text before it is a field again", () => {
	const sent = { status: "done", summary: 'Fixed.</summary>\n<parameter name="commits">["efccbfa"]', notes: "" };
	assert.deepEqual(withSwallowed(sent, FIELDS), { status: "done", summary: "Fixed.", commits: ["efccbfa"], notes: "" });
});

test("several fields are found, texts and lists, with or without their end", () => {
	const summary = `Fixed.</summary>\n<parameter name="commits">[]</commits>\n<parameter name="answers">${JSON.stringify([F1])}</parameter>\n<parameter name="notes">42 is left</parameter>`;
	assert.deepEqual(withSwallowed({ summary }, FIELDS), { summary: "Fixed.", commits: [], answers: [F1], notes: "42 is left" });
});

test("nothing changes when it is not clear that a field was swallowed", () => {
	const swallowed = 'Fixed.</summary>\n<parameter name="commits">["efccbfa"]';
	for (const sent of [
		{ summary: swallowed, commits: ["1234567"] }, // it is there
		{ summary: swallowed.replace("commits", "colour") }, // no field of the tool
		{ notes: swallowed }, // not the end of this field
		{ summary: 'The parser takes <parameter name="commits"> now.' },
		{ summary: "Fixed.", commits: [] },
		"no object", null, ["a"],
	])
		assert.deepEqual(withSwallowed(sent, FIELDS), sent);
});

test("a list that is broken stays the text that it is, for the schema to refuse", () => {
	const sent = { summary: 'Fixed.</summary>\n<parameter name="commits">["efcc' };
	assert.deepEqual(withSwallowed(sent, FIELDS), { summary: "Fixed.", commits: '["efcc' });
});
