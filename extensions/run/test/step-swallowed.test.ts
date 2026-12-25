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

test("a text keeps the markup at its end that is its own", () => {
	const summary = 'Fixed <b>it</b></summary>\n<parameter name="notes">see <b>a</b>\n<parameter name="status">done</parameter>';
	assert.deepEqual(withSwallowed({ summary }, FIELDS), { summary: "Fixed <b>it</b>", notes: "see <b>a</b>", status: "done" });
	const last = 'Fixed.</summary>\n<parameter name="notes">see <b>a</b>';
	assert.deepEqual(withSwallowed({ summary: last }, FIELDS), { summary: "Fixed.", notes: "see <b>a</b>" });
});

test("a list that held the other fields is a list again", () => {
	const decisions = '["a"]</decisions>\n<parameter name="commits">["efccbfa"]';
	assert.deepEqual(withSwallowed({ decisions }, FIELDS), { decisions: ["a"], commits: ["efccbfa"] });
});

test("the end of the call that followed the last field is not part of it", () => {
	const notes = 'see</notes>\n<parameter name="commits">["efccbfa"]</parameter>\n</invoke>';
	assert.deepEqual(withSwallowed({ notes }, FIELDS), { notes: "see", commits: ["efccbfa"] });
	const summary = 'Fixed.</summary>\n<parameter name="notes">42 is left</parameter>\n</invoke>\n';
	assert.deepEqual(withSwallowed({ summary }, FIELDS), { summary: "Fixed.", notes: "42 is left" });
	const only_talks = { summary: "The call ends with </parameter>\n</invoke>" };
	assert.deepEqual(withSwallowed(only_talks, FIELDS), only_talks);
});

test("markup that is only quoted inside a swallowed field stays in it", () => {
	const summary = 'Fixed.</summary>\n<parameter name="notes">The text `<parameter name="commits">` is kept.';
	assert.deepEqual(withSwallowed({ summary }, FIELDS), { summary: "Fixed.", notes: 'The text `<parameter name="commits">` is kept.' });
	// No field of the tool, and a field that was found already: both stay text, also at the start of a line.
	for (const name of ["colour", "notes"]) {
		const notes = `see\n<parameter name="${name}">x`;
		const sent = { summary: `Fixed.</summary>\n<parameter name="notes">${notes}\n<parameter name="commits">[]` };
		assert.deepEqual(withSwallowed(sent, FIELDS), { summary: "Fixed.", notes, commits: [] });
	}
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
