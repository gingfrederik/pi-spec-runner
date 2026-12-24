import assert from "node:assert/strict";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { type Order, orderProblems } from "../core/after.ts";
import { outcome } from "../core/outcome.ts";
import { reportText } from "../core/report.ts";
import type { RunState } from "../core/state.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";

type Options = ConstructorParameters<typeof Host>[0];

const over = ["ask finish", "write_report"];
const lost = { status: "failed" as const };
const started = (opts: Partial<Options> = {}) => {
	const h = new Host({ plans: [draft("a")], ...opts });
	h.go();
	return h;
};
/** Reports these steps in turn; what followed from the last one. */
const reports = (h: Host, ...steps: string[]) => steps.map((step) => h.report(step)).at(-1)!;
const merge = (h: Host, n: number) => reports(h, `p${n}-plan`, `p${n}-execute`, `p${n}-review1`);
const merged = (opts: Partial<Options> = {}) => {
	const h = started(opts);
	merge(h, 1);
	return h;
};
const twoLanes = () => started({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c")] });
const statuses = (h: Host) => h.state.plans.map((p) => p.status);
const says = (h: Host, met: boolean) => {
	h.answer = (d) => (d.kind === "stop_check" ? { kind: "stop_check", met, evidence: "read it" } : h.answerDefault(d));
};

test("a ruling lets the stopped step begin anew in its plan", () => {
	const h = started({ plans: [draft("a"), draft("b", { depends_on: [1] })] });
	h.report("p1-plan");
	assert.deepEqual(h.report("p1-execute", stopAt("stop when slow")), over);
	const ended = h.state.ended;
	assert.deepEqual(h.rule("slow is fine"), ["p1-execute-2"]);
	const { halt, opening, notes, resumed } = h.state;
	assert.deepEqual([halt, opening, notes], [null, null, ["The owner ruled on the stop point “stop when slow”: slow is fine"]]);
	assert.deepEqual(resumed, [{ ended, at: resumed[0].at, by: "ruling", text: "slow is fine" }]);
	assert.ok(ended! < resumed[0].at);
	assert.deepEqual(h.plan(1).steps.map((s) => [s.name, s.ruling]), [["p1-plan", null], ["p1-execute", "slow is fine"], ["p1-execute-2", null]]);
	assert.deepEqual(h.state.plans.map((p) => [p.status, p.why]), [["running", null], ["pending", null]]);
	assert.deepEqual(h.report("p1-execute-2"), ["p1-review1"]);
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "merge p1", "ask revise p1", "start p2 lane 0", "verify p2 start", "p2-plan"]);
	merge(h, 2);
	assert.deepEqual([h.report("audit1"), outcome(h.state).result], [over, "complete"]);
});

test("a stop that the orchestrator found to be met takes the same ruling, also without words", () => {
	const h = started();
	says(h, true);
	h.report("p1-plan", { status: "stop", summary: "too slow" });
	assert.deepEqual(h.rule(), ["p1-plan-2"]);
	assert.deepEqual(h.state.notes, ["The owner ruled on the halt: go on"]);
});

test("a step that stops again halts the run again, and its next one gets the next number", () => {
	const h = started();
	h.report("p1-plan", stopAt("x"));
	h.rule("first");
	assert.deepEqual(h.report("p1-plan-2", stopAt("x")), over);
	assert.deepEqual(h.rule("second"), ["p1-plan-3"]);
	assert.deepEqual(h.plan(1).steps.map((s) => s.ruling), ["first", "second", null]);
	assert.deepEqual(h.state.resumed.map((r) => r.text), ["first", "second"]);
});

test("a repeated step that did not open is opened again under its name", () => {
	const h = started();
	h.report("p1-plan", stopAt("x"));
	h.rule();
	h.send({ type: "launch_failed", step: "p1-plan-2", reason: "no window" });
	assert.deepEqual([h.go(), h.plan(1).steps.length], [["p1-plan-2"], 2]);
});

test("a repeated review is the same round, and what the stopped one filed is answered", () => {
	const h = started();
	reports(h, "p1-plan", "p1-execute");
	h.report("p1-review1", { ...stopAt("x"), ...blockers(1) });
	assert.deepEqual(h.rule(), ["p1-review1-2"]);
	assert.equal(h.plan(1).steps.at(-1)!.round, 1);
	assert.deepEqual(h.report("p1-review1-2"), ["p1-fix1"]);
	assert.deepEqual(h.report("p1-fix1"), ["p1-review2"]);
	assert.equal(h.report("p1-review2", { ...stopAt("x"), ...blockers(1) }).at(-1), "write_report");
	assert.deepEqual(h.rule(), ["p1-review2-2"]);
	assert.deepEqual(h.report("p1-review2-2"), ["p1-fix2"]);
	assert.deepEqual(h.report("p1-fix2"), ["p1-review3"]);
	assert.deepEqual(h.report("p1-review3", blockers(1)), ["p1-fix3"]);
	assert.equal(h.report("p1-fix3")[0], "verify p1 merge");
});

test("a repeated fix answers what the stopped one had left open", () => {
	const h = started();
	reports(h, "p1-plan", "p1-execute");
	h.report("p1-review1", blockers(2));
	h.report("p1-fix1", { ...stopAt("x"), answers: [{ id: "F1", result: "fixed", detail: "abc" }] });
	assert.deepEqual(h.rule(), ["p1-fix1-2"]);
	assert.deepEqual(h.plan(1).findings.map((f) => f.answer), [null, null]);
	assert.deepEqual(h.report("p1-fix1-2"), ["p1-review2"]);
});

test("a blocking finding that a stopped fix or redfix filed brings a round, also when the repeated step has answered it", () => {
	const fix = started();
	reports(fix, "p1-plan", "p1-execute");
	fix.report("p1-review1", blockers(0, 1)); // alone it brings no round
	fix.report("p1-fix1", { ...stopAt("x"), ...blockers(1) });
	fix.rule();
	assert.deepEqual(fix.report("p1-fix1-2"), ["p1-review2"]);

	for (const result of ["fixed", "rejected"] as const) {
		const redfix = started();
		redfix.red["p1 merge"] = ["test"];
		reports(redfix, "p1-plan", "p1-execute", "p1-review1");
		redfix.report("p1-redfix", { ...stopAt("x"), ...blockers(1) });
		redfix.rule();
		assert.deepEqual(redfix.report("p1-redfix-2", { answers: [{ id: "F1", result, detail: "abc" }] }), ["p1-review2"]);
		assert.deepEqual(redfix.report("p1-review2").slice(0, 2), ["verify p1 merge", "merge p1"]);
	}
});

test("what a repeated redfix answers for a red check brings no round: the check runs again", () => {
	const h = started({ prompts: ["look"] });
	reports(h, "p1-plan", "p1-execute", "p1-review1");
	assert.deepEqual(h.report("p1-check1", blockers(1)), ["p1-redfix"]);
	h.report("p1-redfix", stopAt("x"));
	h.rule();
	assert.deepEqual(h.report("p1-redfix-2"), ["verify p1 merge", "p1-check2"]);
});

test("a repeated redfix is no second one", () => {
	const h = started();
	h.alwaysRed["p1 merge"] = ["test"];
	reports(h, "p1-plan", "p1-execute");
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "p1-redfix"]);
	h.report("p1-redfix", stopAt("x"));
	assert.deepEqual(h.rule(), ["p1-redfix-2"]);
	assert.equal(h.report("p1-redfix-2")[0], "verify p1 merge");
	assert.deepEqual(h.plan(1).why, { by: "checks", reason: "still red after redfix: test" });
});

test("a check that stopped its plan is done again under its next number, and the others keep their results", () => {
	const h = started({ prompts: ["look", "call"] });
	reports(h, "p1-plan", "p1-execute", "p1-review1", "p1-check1");
	h.report("p1-check2", stopAt("x"));
	assert.deepEqual(h.rule(), ["p1-check3"]);
	assert.equal(h.plan(1).steps.at(-1)!.check, "call");
	assert.equal(h.report("p1-check3")[0], "merge p1");
});

test("with two lanes the plan that the halt blocked goes on after its last step", () => {
	const h = twoLanes();
	h.report("p1-plan", stopAt("x"));
	h.report("p2-plan");
	assert.deepEqual(statuses(h), ["blocked", "blocked", "skipped"]);
	assert.deepEqual(h.rule(), ["p1-plan-2", "p2-execute"]);
	assert.deepEqual(h.state.plans.map((p) => [p.status, p.why, p.lane]), [["running", null, 0], ["running", null, 1], ["pending", null, null]]);
});

test("the plan that was between its review and its merge goes on there, before the other one begins that", () => {
	const h = twoLanes();
	reports(h, "p1-plan", "p2-plan", "p2-execute");
	h.send({ type: "reported", step: "p1-execute", report: {
		step: "p1-execute", status: "done", summary: "", commits: [], decisions: [], manual_checks: [], notes: "",
	} });
	h.report("p2-review1", { ...stopAt("x"), ...blockers(1) });
	assert.equal(h.state.integrating, null);
	assert.deepEqual([h.rule(), h.state.integrating], [["p2-review1-2"], 2]);
	assert.deepEqual(h.report("p2-review1-2"), ["p2-fix1"]);
	h.report("p2-fix1");
	assert.ok(h.report("p2-review2").includes("p1-review1"));
});

test("a stop that nobody had looked at is asked about after the ruling", () => {
	for (const met of [true, false]) {
		const h = twoLanes();
		const step = "p1-plan";
		h.send({ type: "reported", step, report: {
			step, status: "stop", summary: "", commits: [], decisions: [], manual_checks: [], notes: "", stop: { words: "slow", evidence: "seen", in_spec: false },
		} });
		h.report("p2-plan", stopAt("x"));
		says(h, met);
		assert.deepEqual(h.rule().slice(0, 1), ["ask stop_check p1"]);
		assert.deepEqual([h.plan(1).steps[0].ruling, h.plan(1).why?.by], [null, met ? "stop" : "step"]);
		assert.equal(h.state.halt?.plan, met ? 1 : undefined);
	}
});

test("a ruling holds for the same stop point in the other plan, and not for another one", () => {
	const halted = (words: string) => {
		const h = twoLanes();
		h.report("p1-plan", stopAt("x"));
		h.report("p2-plan", stopAt(words));
		return h;
	};
	assert.deepEqual(halted("x").rule(), ["p1-plan-2", "p2-plan-2"]);
	const h = halted("y");
	assert.deepEqual(h.rule("x is fine"), over);
	assert.deepEqual([h.state.halt?.plan, h.state.halt?.words, h.state.halt?.evidence, h.plan(2).steps[0].ruling], [2, "y", "y: seen", null]);
	assert.deepEqual(h.rule("y too"), ["p1-plan-2", "p2-plan-2"]);
	assert.deepEqual(h.state.plans.slice(0, 2).map((p) => p.steps[0].ruling), ["x is fine", "y too"]);
});

test("a ruling on a merged plan's stop point goes to the notes, and the rest goes on", () => {
	const h = started({ plans: [draft("a", { stop_point: "stop when big" }), draft("b", { depends_on: [1] })] });
	says(h, true);
	assert.deepEqual(merge(h, 1).slice(-3), ["ask stop_check p1", ...over]);
	assert.deepEqual(statuses(h), ["merged", "skipped"]);
	assert.deepEqual(h.rule("big is fine"), ["ask revise p1", "start p2 lane 0", "verify p2 start", "p2-plan"]);
	assert.deepEqual(h.state.notes, ["The owner ruled on the stop point “stop when big”: big is fine"]);
	assert.ok(h.plan(1).steps.every((s) => s.ruling === null));
	assert.deepEqual(merge(h, 2).at(-1), "audit1");
});

const SLOW = "Stop and report when the first frame takes over 50 ms.";
const quotes = { all: SLOW, "a part": "the first  frame takes\nover 50 ms", more: `Phase 1. ${SLOW} Then phase 2.` };
for (const [how, words] of Object.entries(quotes))
	test(`a ruling on a stop that quotes ${how} of the plan's own stop point settles that one: nobody is asked after the merge`, () => {
		const h = started({ plans: [draft("a", { stop_point: SLOW })] });
		h.report("p1-plan");
		h.report("p1-execute", stopAt(words));
		h.rule();
		assert.equal(h.plan(1).stop_met, true);
		assert.deepEqual(reports(h, "p1-execute-2", "p1-review1"), ["verify p1 merge", "merge p1", "audit1"]);
		assert.equal(h.state.halt, null);
	});

test("a ruling on a stop without words, or at another stop point, leaves the plan's own one to be looked at", () => {
	const other = stopAt("Stop when the bundle grows by more than 10 %.");
	for (const stop of [other, { status: "stop" as const, summary: "too slow" }]) {
		const h = started({ plans: [draft("a", { stop_point: SLOW })] });
		says(h, true);
		h.report("p1-plan", stop);
		h.rule();
		assert.equal(h.plan(1).stop_met, null);
		assert.deepEqual(reports(h, "p1-plan-2", "p1-execute", "p1-review1"), ["verify p1 merge", "merge p1", "ask stop_check p1", ...over]);
	}
});

test("a plan that waits for a blocked one stays skipped after a ruling", () => {
	const h = started({ plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c"), draft("d")] });
	h.report("p1-plan", lost);
	h.report("p3-plan", stopAt("x"));
	h.rule();
	assert.deepEqual(statuses(h), ["blocked", "skipped", "running", "pending"]);
	assert.deepEqual(h.plan(2).why, { by: "dependency", reason: "plan 1 is blocked" });
});

test("a ruling on an audit's stop repeats the audit, and that does not use up its second try", () => {
	const h = merged({ endChecks: ["load"] });
	assert.deepEqual(h.report("audit1", stopAt("x")), over);
	assert.deepEqual(h.rule(), ["audit1-2"]);
	assert.deepEqual(h.report("audit1-2", lost), ["audit1-3"]);
	assert.equal(h.state.audits[0].incomplete, false);
	assert.deepEqual(h.report("audit1-3", lost), ["verify end", ...over]);
	assert.deepEqual([h.state.audits.length, h.state.audits[0].incomplete], [1, true]);

	const second = merged();
	second.report("audit1", lost);
	second.report("audit1-2", stopAt("x"));
	assert.deepEqual(second.rule(), ["audit1-3"]);
	assert.deepEqual([second.report("audit1-3"), outcome(second.state).result], [over, "complete"]);
});

test("a ruling on an end check's stop repeats that session, and keeps the audit and the results", () => {
	const h = merged({ endChecks: ["load"], endPrompts: ["look", "call"] });
	reports(h, "audit1", "end1-check1");
	assert.deepEqual(h.report("end1-check2", stopAt("x")), over);
	assert.deepEqual(h.rule(), ["end1-check3"]);
	const { gaps, checks, steps } = h.state.audits[0];
	assert.deepEqual([gaps, checks!.results.map((r) => r.check), steps.at(-1)!.check], [[], ["load", "look"], "call"]);
	assert.deepEqual(h.report("end1-check3", lost), ["end1-check4"]);
	assert.deepEqual([h.report("end1-check4"), outcome(h.state).result, h.state.audits.length], [over, "complete", 1]);
});

test("a run that could not start tries again after a ruling", () => {
	const none = new Host({ plans: [draft("a")] });
	none.answer = () => "none";
	none.go();
	assert.equal(none.state.halt?.why, "setup");
	none.answer = (d) => none.answerDefault(d);
	assert.deepEqual(none.rule(), ["ask setup", "baseline", "ask split", "start p1 lane 0", "verify p1 start", "p1-plan"]);

	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c")] });
	h.send({ type: "decided", decision: { kind: "setup" }, answer: h.answerDefault({ kind: "setup" }) });
	h.send({ type: "intended", work: { do: "baseline" }, session_id: null });
	h.send({ type: "baseline_failed", reason: "npm ci failed" });
	h.startFails[1] = { reason: "demo-1 has 3 commits", leftover: true };
	h.go();
	assert.deepEqual(h.rule("the registry is back"), ["baseline", "ask split", "start p1 lane 0", ...over]);
	assert.deepEqual(h.state.notes, ["The owner ruled on the halt: the registry is back"]);
	assert.deepEqual(statuses(h), ["blocked", "skipped", "skipped"]);
	h.startFails = {};
	assert.deepEqual(h.rule("I moved the branch"), ["start p1 lane 0", "verify p1 start", "p1-plan"]);
	assert.deepEqual(h.state.plans.map((p) => [p.status, p.why]), [["running", null], ["pending", null], ["pending", null]]);
});

test("feedback is a plan with reviews, checks, a new audit and a new report", () => {
	const h = merged({ prompts: ["look"], lanes: 2, plans: [draft("a", { paths: ["a"] })] });
	reports(h, "p1-check1", "audit1");
	const { ended } = h.state;
	assert.deepEqual(h.feedBack("make it blue", ["app"]), ["start p2 lane 0", "verify p2 start", "p2-plan"]);
	const { kind, slug, scope, depends_on, paths, stop_point } = h.plan(2);
	assert.deepEqual([kind, slug, scope, depends_on, paths, stop_point], ["feedback", "feedback-1", "make it blue", [], ["app"], null]);
	assert.deepEqual([h.state.notes, h.state.opening, h.state.ended], [["make it blue"], null, null]);
	assert.deepEqual(h.state.resumed, [{ ended, at: h.state.resumed[0].at, by: "feedback", text: "make it blue" }]);
	assert.deepEqual(merge(h, 2), ["verify p2 merge", "p2-check1"]);
	assert.deepEqual(h.report("p2-check1"), ["merge p2", "audit2"]);
	assert.deepEqual([h.report("audit2"), outcome(h.state).result], [over, "complete"]);
	h.feedBack("and round");
	assert.deepEqual([h.plan(3).slug, h.state.notes], ["feedback-2", ["make it blue", "and round"]]);
});

test("after feedback two more gap plans are possible", () => {
	const h = started();
	const gaps = { gaps: ["x"] };
	h.finish({ audit1: gaps, audit2: gaps, audit3: gaps });
	assert.deepEqual([h.state.plans.length, h.state.gap_plans_left], [3, 0]);
	h.feedBack();
	h.finish({ audit4: gaps, audit5: gaps, audit6: gaps });
	assert.deepEqual(h.state.plans.map((p) => p.kind), ["split", "gap", "gap", "feedback", "gap", "gap"]);
	assert.deepEqual([h.state.audits.length, h.state.gap_plans_left], [6, 0]);
});

test("feedback that is blocked ends in a report without an audit", () => {
	const h = merged();
	h.report("audit1");
	h.feedBack();
	assert.deepEqual(h.report("p2-plan", { status: "blocked" }), over);
	assert.equal(h.state.audits.length, 1);
});

test("an order ends an outage: the model has just passed it on", () => {
	const h = merged();
	h.send({ type: "reported", step: "audit1", report: {
		step: "audit1", status: "done", summary: "", commits: [], decisions: [], manual_checks: [], notes: "", audit_file: "/a.md", gaps: [],
	} });
	const decision = { kind: "finish" } as const;
	h.send({ type: "asked_model", decision });
	h.send({ type: "turn_ended", decision, ending: "outage" });
	h.send({ type: "fell_back", decision });
	h.go();
	assert.ok(h.state.ended && h.state.outage);
	h.feedBack();
	assert.equal(h.state.outage, null);
});

test("the summary of a repeated execution is the last one's", () => {
	const h = started();
	h.report("p1-plan");
	h.report("p1-execute", { ...stopAt("x"), summary: "half of it" });
	h.rule();
	h.report("p1-execute-2", { summary: "all of it" });
	assert.match(reportText(h.state, { head: null, diff_stat: null, report_dir: "/runs/demo" }), /\| 1 \| a \| running \| all of it \|/);
});

const runs = {
	running: started().state,
	complete: (() => {
		const h = merged({ lanes: 2 });
		h.report("audit1");
		return h.state;
	})(),
	halted: (() => {
		const h = started();
		h.report("p1-plan", stopAt("x"));
		return h.state;
	})(),
} satisfies Record<string, RunState>;
const oneLane = { ...runs.complete, setup: { ...runs.complete.setup!, lane_env: [{}] } };
const rule: Order = { do: "rule", ruling: "go on" };
const feedback: Order = { do: "feedback", scope: "blue", paths: ["src/app"] };
const orders: [string, RunState, Order, RegExp | null][] = [
	["a ruling on a running run", runs.running, rule, /^The run has not ended yet\.$/],
	["feedback on a running run", runs.running, feedback, /^The run has not ended yet\.$/],
	["a merge of a running run", runs.running, { do: "integrate" }, /^The run has not ended yet\.$/],
	["a ruling without a halt", runs.complete, rule, /did not halt/],
	["a ruling on a halt", runs.halted, rule, null],
	["an empty ruling", runs.halted, { do: "rule", ruling: " \n" }, /ruling is empty/],
	["feedback on a halted run", runs.halted, feedback, /^Record the owner's ruling first\.$/],
	["feedback", runs.complete, feedback, null],
	["feedback without paths", runs.complete, { ...feedback, paths: [] }, null],
	["empty feedback", runs.complete, { ...feedback, scope: "" }, /scope is empty/],
	["a pattern as a path, with two lanes", runs.complete, { ...feedback, paths: ["src", "app/*.ts"] }, /^The path "app\/\*\.ts" cannot be compared/],
	["a pattern as a path, with one lane", oneLane, { ...feedback, paths: ["app/*.ts"] }, null],
];
for (const [name, state, order, problem] of orders)
	test(`an order at the wrong time: ${name} is ${problem ? "refused" : "taken"}`, () => {
		const problems = orderProblems(state, order);
		assert.equal(problems.length, problem ? 1 : 0);
		if (problem) assert.match(problems[0], problem);
		if (order.do === "integrate") return;
		const at = "2026-02-01T00:00:00Z";
		const event = order.do === "rule"
			? { at, type: "ruled" as const, ruling: order.ruling, choices: [] }
			: { at, type: "fed_back" as const, scope: order.scope, paths: order.paths, choices: [] };
		const next = apply(state, event);
		assert.equal(next === state, problem !== null);
		assert.equal(apply(next, event), next); // the same order twice
	});

test("after the end only an order of the owner counts, and its choices are kept", () => {
	const at = "2026-02-01T00:00:00Z";
	assert.equal(apply(runs.complete, { at, type: "noted", notes: ["x"], changes: [], choices: [] }), runs.complete);
	assert.equal(apply(runs.complete, { at, type: "warned", text: "x" }), runs.complete);
	const choice = { choice: "c", reason: "r", alternatives: [] };
	assert.deepEqual(apply(runs.halted, { at, type: "ruled", ruling: "go on", choices: [choice] }).choices, [choice]);
	assert.deepEqual(apply(runs.complete, { at, type: "fed_back", scope: "blue", paths: [], choices: [choice] }).choices, [choice]);
});

test("the report of a step that a ruling left behind changes nothing", () => {
	const h = started();
	h.report("p1-plan", stopAt("x"));
	h.rule();
	const report = h.plan(1).steps[0].report!;
	assert.equal(apply(h.state, { at: h.now(), type: "reported", step: "p1-plan", report: { ...report, status: "done" } }), h.state);
});
