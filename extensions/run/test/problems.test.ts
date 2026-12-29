import assert from "node:assert/strict";
import { test } from "node:test";
import {
	aboutStep, addProblem, allowed, isHeld, lastProblem, openProblems, problemOf, reopen, resolve, toReopen, tries, whereOf,
} from "../core/problems.ts";
import type { Resolve, RunState } from "../core/state.ts";
import { draft, Host } from "./host.ts";

const AT = "2026-01-02T00:00:00Z";
const AT2 = "2026-01-03T00:00:00Z";
const checks = { plan: 1, kind: "checks", step: null, what: "red before its merge: test" } as const;
const baseline = { plan: null, kind: "baseline", step: null, what: "npm ci failed" } as const;

/** Plan 1 is running, and plan 2 waits for it. */
function two(): RunState {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })] });
	h.go();
	return structuredClone(h.state);
}

test("a run.json from before has no list: nothing is open, and the first problem makes it", () => {
	const s = two();
	delete s.problems;
	assert.deepEqual([openProblems(s), lastProblem(s, 1), isHeld(s, null), toReopen(s), aboutStep(s, "p1-plan")], [[], null, false, [], null]);
	assert.deepEqual(addProblem(s, checks, AT), { id: "P1", at: AT, ...checks, resolution: null });
});

test("problems are numbered, and an open one holds its plan and no other", () => {
	const s = two();
	assert.deepEqual(s.problems, []);
	const first = addProblem(s, checks, AT);
	assert.deepEqual([isHeld(s, 1), isHeld(s, 2), isHeld(s, null)], [true, false, false]);
	const second = addProblem(s, baseline, AT);
	assert.equal(second.id, "P2");
	assert.deepEqual(openProblems(s), [first, second]);
	assert.deepEqual([problemOf(s, "P2"), lastProblem(s, 1), lastProblem(s, null), problemOf(s, "P3")], [second, first, second, undefined]);
	const step = addProblem(s, { plan: 1, kind: "step", step: "p1-plan", what: "it failed" }, AT);
	assert.deepEqual([aboutStep(s, "p1-plan"), aboutStep(s, "p1-execute")], [step, null]);
});

test("again and repair are taken 3 times for one plan and kind, counted anew after a ruling", () => {
	const s = two();
	for (const answer of ["again", "repair", "again"] as const) resolve(s, addProblem(s, checks, AT).id, { do: answer, why: "w" }, AT);
	const fourth = addProblem(s, checks, AT);
	assert.deepEqual([tries(s, fourth), allowed(s, fourth)], [3, ["drop", "halt"]]);
	assert.deepEqual([tries(s, { plan: 1, kind: "merge" }), tries(s, { plan: 2, kind: "checks" })], [0, 0]);
	s.resumed.push({ ended: AT, at: "2026-01-03T00:00:00Z", by: "ruling", text: "go on" });
	assert.equal(tries(s, fourth), 0);
	resolve(s, addProblem(s, checks, AT).id, { do: "again", why: "w" }, "2026-01-03T12:00:00Z");
	s.resumed.push({ ended: AT, at: "2026-01-04T00:00:00Z", by: "feedback", text: "blue" }); // feedback starts no new count
	assert.equal(tries(s, fourth), 1);
});

test("which answers each kind of problem takes", () => {
	const s = two();
	const of = (kind: "baseline" | "start" | "checks" | "merge" | "step") =>
		allowed(s, addProblem(s, { plan: kind === "baseline" ? null : 1, kind, step: null, what: "w" }, AT));
	assert.deepEqual(of("baseline"), ["again", "accept", "halt"]);
	s.baseline = null;
	assert.deepEqual(of("baseline"), ["again", "halt"]);
	assert.deepEqual(of("start"), ["again", "drop", "halt"]);
	for (const kind of ["checks", "merge", "step"] as const) assert.deepEqual(of(kind), ["again", "repair", "drop", "halt"]);
});

test("what each answer does", () => {
	const answered = (x: Parameters<typeof addProblem>[1], answer: { do: Resolve; why?: string; note?: string; instructions?: string }) => {
		const s = two();
		const { id } = addProblem(s, x, AT);
		resolve(s, id, { why: "w", ...answer }, AT);
		return { s, resolution: problemOf(s, id)!.resolution };
	};

	const dropped = answered(checks, { do: "drop" });
	assert.deepEqual(dropped.resolution, { do: "drop", why: "w", at: AT });
	assert.deepEqual(dropped.s.choices.at(-1), { choice: "Problem P1, the checks of plan 1: drop.", reason: "w", alternatives: [] });
	assert.deepEqual(dropped.s.plans.map((p) => [p.status, p.why]), [
		["blocked", { by: "checks", reason: "red before its merge: test" }],
		["skipped", { by: "dependency", reason: "plan 1 is blocked" }],
	]);
	const long = answered({ ...checks, what: "red before its merge: test\nnpm test, exit 1" }, { do: "drop" });
	assert.equal(long.s.plans[0].why!.reason, "red before its merge: test");

	const halted = answered(checks, { do: "halt", why: "the disk is full" });
	assert.deepEqual(halted.resolution, { do: "halt", why: "the disk is full", at: AT });
	assert.deepEqual(halted.s.halt, { why: "problem", plan: 1, words: null, evidence: "the disk is full", at: AT });

	const again = answered(baseline, { do: "again", note: "use node 24", instructions: " " });
	assert.deepEqual(again.resolution, { do: "again", why: "w", at: AT, note: "use node 24" });
	assert.equal(again.s.baseline, null);

	const accepted = answered(baseline, { do: "accept", note: "" });
	assert.deepEqual(accepted.resolution, { do: "accept", why: "w", at: AT });
	assert.notEqual(accepted.s.baseline, null);

	const repaired = answered(checks, { do: "repair", instructions: "pin the version", note: "  " });
	assert.deepEqual(repaired.resolution, { do: "repair", why: "w", at: AT, instructions: "pin the version" });
	assert.deepEqual([repaired.s.plans[0].status, repaired.s.halt], ["running", null]);

	assert.deepEqual(
		([
			baseline,
			{ plan: 2, kind: "start" },
			{ plan: 2, kind: "checks" },
			{ plan: 2, kind: "merge" },
			{ plan: 2, kind: "step", step: "p2-execute" },
		] as const).map((x) => whereOf(addProblem(two(), { step: null, what: "w", ...x }, AT))),
		["the baseline", "the start of plan 2", "the checks of plan 2", "the merge of plan 2", "step `p2-execute` of plan 2"],
	);
});

test("reopening keeps what ended, and adds an open copy that points at it", () => {
	const s = two();
	resolve(s, addProblem(s, checks, AT).id, { do: "drop", why: "w" }, AT);
	resolve(s, addProblem(s, baseline, AT).id, { do: "halt", why: "w" }, AT);
	resolve(s, addProblem(s, { ...checks, kind: "merge" }, AT).id, { do: "again", why: "w" }, AT);
	assert.deepEqual(toReopen(s).map((p) => p.id), ["P1", "P2"]);
	assert.deepEqual(reopen(s, AT2), [
		{ id: "P4", at: AT2, ...checks, resolution: null, reopens: "P1" },
		{ id: "P5", at: AT2, ...baseline, resolution: null, reopens: "P2" },
	]);
	assert.equal(problemOf(s, "P1")!.resolution!.do, "drop");
	assert.deepEqual(toReopen(s), []);
});
