import assert from "node:assert/strict";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { deliveryWork, type Order, orderProblems } from "../core/after.ts";
import { outcome } from "../core/outcome.ts";
import { stepOf } from "../core/plans.ts";
import { reportText } from "../core/report.ts";
import type { RunEvent } from "../core/protocol.ts";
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

test("a blocking finding that a stopped fix or repair filed brings a round, also when the repeated step has answered it", () => {
	const fix = started();
	reports(fix, "p1-plan", "p1-execute");
	fix.report("p1-review1", blockers(0, 1)); // alone it brings no round
	fix.report("p1-fix1", { ...stopAt("x"), ...blockers(1) });
	fix.rule();
	assert.deepEqual(fix.report("p1-fix1-2"), ["p1-review2"]);

	for (const result of ["fixed", "rejected"] as const) {
		const repair = started();
		repair.red["p1 merge"] = ["test"];
		reports(repair, "p1-plan", "p1-execute", "p1-review1");
		repair.report("p1-repair", { ...stopAt("x"), ...blockers(1) });
		repair.rule();
		assert.deepEqual(repair.report("p1-repair-2", { answers: [{ id: "F1", result, detail: "abc" }] }), ["p1-review2"]);
		assert.deepEqual(repair.report("p1-review2").slice(0, 2), ["verify p1 merge", "merge p1"]);
	}
});

test("what a repeated repair answers for a red check brings no round: the check runs again", () => {
	const h = started({ prompts: ["look"] });
	reports(h, "p1-plan", "p1-execute", "p1-review1");
	assert.deepEqual(h.report("p1-check1", blockers(1)), ["ask problem", "p1-repair"]);
	h.report("p1-repair", stopAt("x"));
	h.rule();
	assert.deepEqual(h.report("p1-repair-2"), ["verify p1 merge", "p1-check2"]);
});

test("a repeated repair is about the same problem, and red checks after it are the next one", () => {
	const h = started();
	h.alwaysRed["p1 merge"] = ["test"];
	reports(h, "p1-plan", "p1-execute");
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask problem", "p1-repair"]);
	h.report("p1-repair", stopAt("x"));
	assert.deepEqual(h.rule(), ["p1-repair-2"]);
	assert.deepEqual(h.report("p1-repair-2").slice(0, 2), ["verify p1 merge", "ask problem"]);
	assert.deepEqual(h.state.problems!.map((p) => [p.id, p.resolution!.do]), [["P1", "repair"], ["P2", "drop"]]);
	assert.deepEqual(h.plan(1).why, { by: "checks", reason: "red before its merge: test" });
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

test("a plan that waits for a dropped one is skipped again when that one is dropped again after a ruling", () => {
	const h = started({ plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c"), draft("d")] });
	h.report("p1-plan", lost);
	h.report("p3-plan", stopAt("x"));
	h.rule();
	assert.deepEqual(h.state.problems!.map((p) => [p.plan, p.resolution!.do, p.reopens]), [[1, "drop", undefined], [1, "drop", "P1"]]);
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

const LEFT = { reason: "it has 3 commits", leftover: true };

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
	h.startFails[1] = LEFT;
	h.go();
	h.holdProblems();
	assert.deepEqual(h.rule("the registry is back"), ["ask problem"]);
	assert.deepEqual(h.resolve("again"), ["baseline", "ask split", "start p1 lane 0", "ask problem"]);
	assert.deepEqual(h.state.notes, ["The owner ruled on the halt: the registry is back"]);
	assert.deepEqual(h.resolve("halt"), over);
	assert.deepEqual(statuses(h), ["blocked", "skipped", "skipped"]);
	h.startFails = {};
	assert.deepEqual(h.rule("I moved the branch"), ["ask problem"]);
	assert.deepEqual(h.resolve("again"), ["start p1 lane 0", "verify p1 start", "p1-plan"]);
	assert.deepEqual(h.state.plans.map((p) => [p.status, p.why]), [["running", null], ["pending", null], ["pending", null]]);
});

/** Both plans could not start, and only the problem of plan 1 is answered: with `halt`. */
const neitherStarts = () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })] });
	h.startFails = { 1: LEFT, 2: LEFT };
	h.holdProblems();
	h.go();
	h.resolve("halt");
	h.startFails = {};
	return h;
};

test("after a ruling every plan whose branch had commits is asked about, not only the one that halted the run", () => {
	const h = neitherStarts();
	assert.deepEqual([statuses(h), h.state.halt!.plan], [["blocked", "blocked"], 1]);
	assert.deepEqual(h.rule("I moved the branches"), ["ask problem"]);
	const did = [...h.resolve("again"), ...h.resolve("again")];
	assert.deepEqual(did.filter((x) => x.startsWith("start")).sort(), ["start p1 lane 0", "start p2 lane 1"]);
});

test("after a ruling on a stop the plan whose branch had commits is asked about too, and starts again", () => {
	const plans = [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { paths: ["c"], depends_on: [2] }), draft("d", { depends_on: [3] })];
	const h = started({ lanes: 2, plans });
	const perform = h.perform.bind(h);
	h.perform = (action) => {
		if (action.do !== "start_plan" || action.plan !== 3) return perform(action);
		h.perform = perform;
		h.send({ type: "intended", work: action, session_id: null });
		h.report("p1-plan", stopAt("stop when slow")); // the first halt, while git is at work for the other lane
		h.send({ type: "start_failed", plan: 3, ...LEFT });
	};
	merge(h, 2);
	assert.deepEqual([statuses(h), h.state.halt!.words], [["blocked", "merged", "blocked", "skipped"], "stop when slow"]);

	h.holdProblems();
	assert.deepEqual(h.rule("slow is fine"), ["ask problem", "p1-plan-2"]);
	assert.deepEqual(h.state.problems!.map((p) => [p.kind, p.plan, p.what]), [["start", 3, LEFT.reason]]);
	assert.equal(h.resolve("again")[0], "start p3 lane 1");
	assert.deepEqual(statuses(h), ["running", "merged", "running", "pending"]);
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
	h.feedBack("and round", ["app"]);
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
	assert.deepEqual(h.report("p2-plan", { status: "blocked" }), ["ask problem", ...over]);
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
	assert.match(reportText(h.state, { head: "c1", diff_stat: null, report_dir: "/runs/demo", report_of: (step) => step }), /\| 1 \| a \| running \| all of it \|/);
});

/** A complete run. */
function ended(opts: Partial<Options> = {}): Host {
	const h = started(opts);
	h.finish();
	return h;
}
/** The first plan has merged, and the second one stopped. */
function haltedAfterOne(opts: Partial<Options> = {}): Host {
	const h = started({ plans: [draft("a"), draft("b")], ...opts });
	h.finish({ "p2-plan": stopAt("x") });
	return h;
}
const lastDelivery = (h: Host) => h.state.deliveries.at(-1)!;
const refusal = (h: Host) => {
	const { result } = lastDelivery(h);
	return result && "refused" in result ? result.refused : null;
};
const merging = ["verify main", "merge_main", "write_report"];

test("merge it: sync, checks, merge, report", () => {
	const h = ended({ endChecks: ["load"], prompts: ["look"] });
	const { opening, ended: before, head, outage } = h.state;
	assert.deepEqual(h.integrate(), ["sync_main", ...merging]);
	const [delivery] = h.state.deliveries;
	assert.deepEqual({ ...delivery, checks: null }, {
		d: 1, moved: false, conflict: null, steps: [], checks: null, result: { commit: "main1", at: delivery.result && "at" in delivery.result && delivery.result.at, stayed: [] },
	});
	const { stage, results, prompts, after } = delivery.checks!;
	assert.deepEqual([stage, results.map((x) => x.check), prompts, after], ["main", ["test", "load"], [], null]);
	assert.deepEqual([h.state.opening, h.state.head, h.state.outage], [opening, head, outage]);
	assert.deepEqual(h.state.resumed, [{ ended: before, at: h.state.resumed[0].at, by: "merge", text: "" }]);
	assert.ok(h.state.ended! > before!);
});

test("merge it: a conflict with the main branch gets a session", () => {
	const h = ended();
	h.syncs = [{ conflict: "a.txt" }, { moved: true }];
	assert.deepEqual(h.integrate(), ["sync_main", "main1-sync"]);
	assert.deepEqual(h.state.doing[0].work, { do: "launch", step: "main1-sync", kind: "sync", plan: null, round: 1 });
	assert.deepEqual([lastDelivery(h).conflict, lastDelivery(h).moved, h.state.audits[0].steps.length], ["a.txt", null, 1]);
	const found = stepOf(h.state, "main1-sync")!;
	assert.deepEqual([found.plan, found.audit, found.delivery, found.step.name], [null, null, lastDelivery(h), "main1-sync"]);
	assert.equal(stepOf(h.state, "audit1")!.delivery, null);
	assert.deepEqual(h.report("main1-sync"), ["sync_main", ...merging]);
	assert.equal(lastDelivery(h).checks!.after, "main1-sync");
});

test("merge it: the second conflict refuses it", () => {
	const h = ended();
	h.syncs = [{ conflict: "a.txt" }, { conflict: "b.txt" }];
	h.integrate();
	assert.deepEqual(h.report("main1-sync"), ["sync_main", "write_report"]);
	assert.equal(refusal(h), "still a conflict after main1-sync: b.txt");
});

test("merge it: a result counts once, and only while its work is under way", () => {
	const h = ended();
	const conflict = { type: "sync_conflict", reason: "a.txt" } as const;
	const refused = { type: "refused", reason: "x" } as const;
	const late = (...events: Parameters<Host["send"]>[0][]) => {
		const before = h.state;
		for (const event of events) h.send(event);
		assert.equal(h.state, before);
	};
	late(refused);
	h.send({ type: "ordered" });
	late(conflict, { type: "synced", moved: true }, refused, { type: "delivered", commit: "c", stayed: [] });
	h.syncs = [{ conflict: "a.txt" }];
	h.perform(h.decide()[0]);
	late(conflict);
	h.go();
	late(conflict, { type: "synced", moved: true }, refused);
	h.report("main1-sync");
	late({ type: "delivered", commit: "c", stayed: [] }, refused);
});

for (const [when, x] of [["the first sync", { syncs: [{ reason: "no checkout" }] }], ["the merge", { mainFails: "no checkout" }]] as const)
	test(`merge it: an error of ${when} refuses it`, () => {
		const h = Object.assign(ended(), structuredClone(x));
		assert.deepEqual(h.integrate(), when === "the merge" ? ["sync_main", "verify main", "merge_main", "write_report"] : ["sync_main", "write_report"]);
		assert.equal(refusal(h), "no checkout");
	});

test("merge it: an error of the checks refuses it", () => {
	const h = ended();
	const work = h.work.bind(h);
	h.work = (w) => (w.do === "verify" ? h.send({ type: "refused", reason: "git failed" }) : work(w));
	assert.deepEqual([h.integrate(), refusal(h)], [["sync_main", "verify main", "write_report"], "git failed"]);
});

test("merge it: the prompt checks run again when the main branch had moved", () => {
	const h = ended({ prompts: ["look", "call"] });
	h.syncs = [{ moved: true }];
	assert.deepEqual(h.integrate(), ["sync_main", "verify main", "main1-check1"]);
	assert.deepEqual(h.state.doing[0].work, { do: "launch", step: "main1-check1", kind: "check", plan: null, round: 1, check: "look" });
	assert.deepEqual(h.report("main1-check1", blockers(0, 1)), ["main1-check2"]);
	assert.deepEqual(h.report("main1-check2"), ["merge_main", "write_report"]);
	assert.deepEqual(lastDelivery(h).checks!.results.map((x) => [x.check, x.ok, x.step]), [
		["test", true, undefined], ["look", true, "main1-check1"], ["call", true, "main1-check2"],
	]);
	assert.deepEqual([h.state.audits.length, h.state.audits[0].steps.length], [1, 1]);
});

test("merge it: a red check refuses it, and the owner can order it again", () => {
	const h = ended({ prompts: ["look"], checks: ["test", "lint"] });
	h.red.main = ["lint"];
	h.syncs = [{ moved: true }, { conflict: "a.txt" }, { moved: true }];
	assert.deepEqual([h.integrate(), refusal(h)], [["sync_main", "verify main", "write_report"], "red: lint"]);
	const [first] = h.state.deliveries;
	assert.deepEqual(h.integrate(), ["sync_main", "main2-sync"]);
	assert.deepEqual(h.report("main2-sync"), ["sync_main", "verify main", "main2-check1"]);
	assert.deepEqual(h.report("main2-check1"), ["merge_main", "write_report"]);
	assert.deepEqual([h.state.deliveries[0], h.state.deliveries.length], [first, 2]);
	assert.ok(lastDelivery(h).result && "commit" in lastDelivery(h).result!);
	assert.deepEqual(h.state.resumed.map((x) => x.by), ["merge", "merge"]);
});

test("merge it: red prompt checks refuse it together", () => {
	const h = ended({ prompts: ["look", "call"] });
	h.syncs = [{ moved: true }];
	h.integrate();
	assert.deepEqual(h.report("main1-check1", blockers(1)), ["main1-check2"]);
	assert.deepEqual([h.report("main1-check2", blockers(1)), refusal(h)], [["write_report"], "red: look, call"]);
});

for (const report of [lost, { status: "blocked" as const }, { findings: undefined }])
	test(`merge it: a check session that brings no result (${JSON.stringify(report)}) is repeated once, then it refuses it`, () => {
		const h = ended({ prompts: ["look"] });
		h.syncs = [{ moved: true }];
		h.integrate();
		assert.deepEqual(h.report("main1-check1", report), ["main1-check2"]);
		assert.deepEqual([h.report("main1-check2", report), refusal(h)], [["write_report"], "did not finish: look"]);
	});

test("merge it: a check that did not finish does not hide a red one", () => {
	const h = ended({ prompts: ["look", "call"] });
	h.syncs = [{ moved: true }];
	h.integrate();
	h.report("main1-check1");
	h.report("main1-check2", lost);
	h.report("main1-check3", lost);
	assert.equal(refusal(h), "did not finish: call");
	h.syncs = [{ moved: true }];
	h.integrate();
	h.report("main2-check1", blockers(1));
	h.report("main2-check2", lost);
	h.report("main2-check3", lost);
	assert.equal(refusal(h), "red: look; did not finish: call");
});

test("merge it: a sync session that is not done, or finds what must not merge, refuses it", () => {
	const refusedBy = (report: Parameters<Host["report"]>[1]) => {
		const h = ended();
		h.syncs = [{ conflict: "a.txt" }];
		h.integrate();
		assert.deepEqual(h.report("main1-sync", report), ["write_report"]);
		return refusal(h);
	};
	assert.equal(refusedBy({ status: "blocked", summary: "both changed it" }), "main1-sync blocked: both changed it");
	assert.equal(refusedBy({ status: "failed", summary: "gone" }), "main1-sync failed: gone");
	assert.equal(refusedBy(blockers(2, 1)), "main1-sync found: f0; f1");
	const h = ended();
	h.syncs = [{ conflict: "a.txt" }];
	h.integrate();
	assert.deepEqual(h.report("main1-sync", blockers(0, 1)), ["sync_main", ...merging]);
});

for (const [how, report, said] of [
	["found what must not merge", blockers(1), "main1-sync found: f0"],
	["failed", { status: "failed", summary: "gone" }, "main1-sync failed: gone"],
	["stopped", stopAt("stop when slow"), "main1-sync stopped: stop when slow: seen"],
] as const)
	test(`merge it: after a sync session that ${how}, the next order has another one look at that merge, also when git has nothing left to do`, () => {
		const h = ended();
		h.syncs = [{ conflict: "a.txt" }];
		h.integrate();
		h.report("main1-sync", report);
		assert.equal(refusal(h), said);
		h.feedBack(); // whether that has repaired it nobody knows
		h.finish();
		h.syncs = [{ moved: true }];
		assert.deepEqual(h.integrate(), ["sync_main", "main2-sync"]);
		assert.deepEqual(h.report("main2-sync", blockers(1)), ["write_report"]);
		assert.equal(refusal(h), "main2-sync found: f0");

		h.syncs = [{ moved: true }, { moved: true }];
		h.red.main = ["test"];
		h.integrate();
		assert.deepEqual(h.report("main3-sync", blockers(0, 1)), ["sync_main", "verify main", "write_report"]);
		assert.equal(refusal(h), "red: test");
		assert.deepEqual(h.integrate(), ["sync_main", ...merging]); // the last session ended well
	});

test("merge it: a stop of its steps refuses it, and halts nothing", () => {
	for (const in_spec of [true, false])
		for (const [step, sync] of [["main1-sync", { conflict: "a.txt" }], ["main1-check1", { moved: true }]] as const) {
			const h = ended({ prompts: ["look"] });
			h.syncs = [sync];
			h.integrate();
			assert.deepEqual(h.report(step, stopAt("stop when slow", in_spec)), ["write_report"]);
			assert.equal(refusal(h), `${step} stopped: stop when slow: seen`);
			// What a sync session left can be in the integration branch. A check changes nothing.
			const result = step === "main1-sync" ? "complete with open items" : "complete";
			assert.deepEqual([h.state.halt, statuses(h), outcome(h.state).result], [null, ["merged"], result]);
		}
});

test("merge it: a session that did not open is opened again under its name", () => {
	const h = ended({ prompts: ["look"] });
	h.syncs = [{ conflict: "a.txt" }, { moved: true }];
	h.integrate();
	const noWindow = (step: string) => {
		h.send({ type: "launch_failed", step, reason: "no window" });
		return h.go();
	};
	assert.deepEqual(noWindow("main1-sync"), ["main1-sync"]);
	h.report("main1-sync");
	assert.deepEqual(noWindow("main1-check1"), ["main1-check1"]);
	assert.deepEqual(lastDelivery(h).steps.map((x) => [x.name, x.check]), [["main1-sync", null], ["main1-check1", "look"]]);
});

test("merge it: a sync session that opens twice in vain refuses it", () => {
	const h = ended();
	h.syncs = [{ conflict: "a.txt" }];
	h.work = ((work) => (w) => (w.do === "launch" ? h.send({ type: "launch_failed", step: w.step, reason: "no window" }) : work(w)))(h.work.bind(h));
	assert.deepEqual([h.integrate(), refusal(h)], [["sync_main", "main1-sync", "main1-sync", "write_report"], "main1-sync failed: no window"]);
});

test("merge it: its steps can ask, and are opened again", () => {
	const h = haltedAfterOne();
	h.syncs = [{ conflict: "a.txt" }];
	h.integrate();
	h.send({ type: "asked", id: "q1", step: "main1-sync", text: "?" });
	assert.deepEqual(h.go(), ["ask answer", "write_answer q1"]);
	h.send({ type: "reopening", step: "main1-sync", counts: true, why: "gone" });
	const { handle, reopened } = lastDelivery(h).steps[0];
	assert.deepEqual([handle, reopened], [null, 1]);
	h.send({ type: "launched", step: "main1-sync", handle: "@9" });
	assert.equal(lastDelivery(h).steps[0].handle, "@9");
	assert.deepEqual(h.report("main1-sync"), ["sync_main", ...merging]);
});

for (const halted of [false, true])
	test(`merge it: red for the same reason as before the run does not refuse it, ${halted ? "also in a halted run" : "and a new reason does"}`, () => {
		const h = (halted ? haltedAfterOne : ended)({ baselineRed: ["test"], prompts: ["look"] });
		h.alwaysRed.main = ["test"];
		h.syncs = [{ moved: true }];
		let asked: unknown;
		h.answer = (d) => {
			if (d.kind === "compare") asked = [d, h.next()];
			return h.answerDefault(d);
		};
		assert.deepEqual(h.integrate(), ["sync_main", "verify main", "ask compare pmain", "main1-check1"]);
		assert.deepEqual(asked, [{ kind: "compare", plan: "main", run: 1, check: "test" }, []]);
		if (halted) return assert.deepEqual(h.report("main1-check1"), ["merge_main", "write_report"]);
		h.report("main1-check1", blockers(1));
		h.answer = (d) => (d.kind === "compare" ? "none" : h.answerDefault(d));
		assert.equal(h.integrate().at(-1), "write_report");
		assert.equal(refusal(h), "red: test");
		assert.equal(lastDelivery(h).checks!.compared[0].new_reason, true);
	});

test("merge it: a red check waits for the one that has to be compared, so that the reason names both", () => {
	const h = ended({ checks: ["test", "lint"], baselineRed: ["lint"] });
	h.red.main = ["test", "lint"];
	h.answer = (d) => (d.kind === "compare" ? { kind: "compare", new_reason: true, why: "w" } : h.answerDefault(d));
	assert.deepEqual(h.integrate(), ["sync_main", "verify main", "ask compare pmain", "write_report"]);
	assert.equal(refusal(h), "red: test, lint");
});

test("merge it: only green checks bring the merge", () => {
	const h = ended();
	h.integrate();
	const [done] = h.state.deliveries;
	const work = (ok: boolean) => {
		const checks = { ...done.checks!, results: done.checks!.results.map((x) => ({ ...x, ok })) };
		return deliveryWork({ ...h.state, deliveries: [{ ...done, checks, result: null }] });
	};
	assert.deepEqual([work(true), work(false)], [{ do: "merge_main" }, null]);
});

test("merge it: a halted run can be merged, and stays halted", () => {
	const h = haltedAfterOne();
	const { halt } = h.state;
	assert.deepEqual(h.integrate(), ["sync_main", ...merging]);
	assert.deepEqual([h.state.halt, statuses(h), outcome(h.state).result], [halt, ["merged", "blocked"], "halted"]);
});

test("merge it: after a refusal the halted run takes a ruling, and the other one feedback", () => {
	const halted = haltedAfterOne();
	halted.red.main = ["test"];
	halted.integrate();
	assert.deepEqual(halted.rule(), ["p2-plan-2"]);
	const h = ended();
	h.red.main = ["test"];
	h.integrate();
	assert.equal(h.feedBack("make test green").at(-1), "p2-plan");
	assert.equal(merge(h, 2).at(-1), "audit2");
	assert.deepEqual(h.report("audit2"), over);
	assert.deepEqual(h.integrate(), ["sync_main", ...merging]);
	assert.equal(lastDelivery(h).d, 2);
});

test("merge it: a plan that a ruling opens after a refusal begins although the main branch's commits made a check red", () => {
	const h = haltedAfterOne({ plans: [draft("a"), draft("b"), draft("c")] });
	h.syncs = [{ moved: true }];
	h.red = { main: ["test"], "p3 start": ["test"] };
	h.integrate();
	assert.deepEqual(h.rule(), ["p2-plan-2"]);
	assert.equal(reports(h, "p2-plan-2", "p2-execute", "p2-review1").at(-1), "p3-plan");
	assert.equal(h.plan(3).status, "running");
});

/** Plan 1 merged. Plan 2 stopped in this review, the merge brought the main branch's commits and was refused, and the owner ruled. */
const ruledBehind = (round: number, opts: Partial<Options> = {}) => {
	const h = started({ plans: [draft("a"), draft("b")], ...opts });
	merge(h, 1);
	if (opts.prompts) h.report("p1-check1");
	reports(h, "p2-plan", "p2-execute");
	for (let k = 1; k < round; k++) {
		h.report(`p2-review${k}`, blockers(1));
		h.report(`p2-fix${k}`);
	}
	h.report(`p2-review${round}`, stopAt("x"));
	h.syncs = [{ moved: true }];
	h.red.main = ["test"];
	h.integrate();
	assert.equal(refusal(h), "red: test");
	h.facts.behind = [2];
	assert.deepEqual(h.rule(), [`p2-review${round}-2`]);
	return h;
};

test("merge it: after a refusal, a plan that lacks the main branch's commits syncs before it merges, and that is reviewed", () => {
	const h = ruledBehind(1);
	assert.deepEqual(h.report("p2-review1-2"), ["verify p2 merge", "p2-sync"]);
	h.facts.behind = [];
	assert.deepEqual(h.report("p2-sync", blockers(1)), ["p2-review2"]); // its finding is not lost
	assert.deepEqual(h.report("p2-review2"), ["p2-fix2"]);
	assert.deepEqual(h.report("p2-fix2"), ["p2-review3"]);
	assert.deepEqual(h.report("p2-review3").slice(0, 2), ["verify p2 merge", "merge p2"]);
});

test("merge it: a late sync after the last review round is followed by the checks, and its name counts on", () => {
	const h = ruledBehind(3);
	assert.deepEqual(h.report("p2-review3-2"), ["verify p2 merge", "p2-sync"]);
	h.report("p2-sync", stopAt("y"));
	assert.deepEqual(h.rule(), ["p2-sync-2"]);
	h.facts.behind = [];
	assert.deepEqual(h.report("p2-sync-2").slice(0, 2), ["verify p2 merge", "merge p2"]);
});

test("merge it: a late sync takes the prompt checks and a repair along", () => {
	const h = ruledBehind(1, { prompts: ["look"] });
	h.report("p2-review1-2");
	assert.deepEqual(h.report("p2-check1"), ["p2-sync"]);
	h.facts.behind = [];
	h.report("p2-sync");
	h.red["p2 merge"] = ["test"];
	assert.deepEqual(h.report("p2-review2"), ["verify p2 merge", "ask problem", "p2-repair"]);
	assert.deepEqual(h.report("p2-repair"), ["verify p2 merge", "p2-check2"]);
	assert.equal(h.report("p2-check2")[0], "merge p2");
});

test("a plan that stays behind after three syncs merges all the same, and after an order it can sync again", () => {
	const h = started();
	h.facts.behind = [1];
	h.report("p1-plan");
	assert.deepEqual(h.report("p1-execute"), ["p1-sync"]);
	assert.deepEqual(reports(h, "p1-sync", "p1-review1"), ["verify p1 merge", "p1-sync-2"]);
	assert.deepEqual(reports(h, "p1-sync-2", "p1-review2"), ["verify p1 merge", "p1-sync-3"]);
	assert.deepEqual(h.report("p1-sync-3"), ["p1-review3"]);
	const before = h.state;
	assert.deepEqual(h.report("p1-review3").slice(0, 2), ["verify p1 merge", "merge p1"]);

	const again = Object.assign(started(), { state: before, t: h.t });
	again.facts.behind = [1];
	again.report("p1-review3", stopAt("x"));
	again.rule();
	assert.deepEqual(again.report("p1-review3-2"), ["verify p1 merge", "p1-sync-4"]);
	assert.deepEqual(again.report("p1-sync-4"), ["verify p1 merge", "p1-sync-5"]);
});

test("merge it: the outcome stays what it was", () => {
	for (const make of [ended, haltedAfterOne])
		for (const x of [{}, { mainFails: "in the way" }, { alwaysRed: { main: ["test"] } }]) {
			const h = Object.assign(make({ baselineRed: ["load"], endChecks: ["load"] }), x);
			const before = outcome(h.state);
			h.integrate();
			assert.ok(h.state.ended && lastDelivery(h).result);
			assert.deepEqual(outcome(h.state), before);
		}
});

test("merge it: a sync session that did not end well stays open, also after feedback, until another one ends well", () => {
	const h = ended();
	h.syncs = [{ conflict: "a.txt" }, { moved: true }, { moved: true }];
	h.integrate();
	h.report("main1-sync", blockers(1, 1));
	const open = { result: "complete with open items", items: [{ kind: "sync", plan: null, text: "main1-sync found: f0" }] };
	assert.deepEqual(outcome(h.state), open);
	h.feedBack();
	h.finish();
	assert.deepEqual(outcome(h.state), open);
	h.integrate();
	h.report("main2-sync");
	assert.deepEqual(outcome(h.state), { result: "complete", items: [] });
});

test("merge it: an order ends an outage, and leaves the gap plans that were left", () => {
	const h = ended();
	h.state = { ...h.state, gap_plans_left: 1, outage: { since: h.now(), retry_at: h.now() } };
	h.integrate();
	assert.deepEqual([h.state.outage, h.state.gap_plans_left], [null, 1]);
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
	dropped: (() => {
		const h = started();
		h.finish({ "p1-plan": lost });
		return h.state;
	})(),
	haltedMerged: haltedAfterOne().state,
	haltedDelivered: (() => {
		const h = haltedAfterOne();
		h.integrate();
		return h.state;
	})(),
	merging: (() => {
		const h = ended();
		h.send({ type: "ordered" });
		return h.state;
	})(),
	refused: (() => {
		const h = ended();
		h.mainFails = "in the way";
		h.integrate();
		return h.state;
	})(),
	delivered: (() => {
		const h = ended();
		h.integrate();
		return h.state;
	})(),
} satisfies Record<string, RunState>;
const MERGED = /^The run is merged into main already, as main1\./;
const oneLane = { ...runs.complete, setup: { ...runs.complete.setup!, lane_env: [{}], max_lanes: 1 } };
const rule: Order = { do: "rule", ruling: "go on" };
const feedback: Order = { do: "feedback", scope: "blue", paths: ["src/app"] };
const orders: [string, RunState, Order, RegExp | null][] = [
	["a ruling on a running run", runs.running, rule, /^The run has not ended yet\.$/],
	["feedback on a running run", runs.running, feedback, /^The run has not ended yet\.$/],
	["a merge of a running run", runs.running, { do: "integrate" }, /^The run has not ended yet\.$/],
	["a ruling without a halt", runs.complete, rule, /did not halt/],
	["a ruling on a plan that was dropped", runs.dropped, rule, null],
	["an empty ruling on a plan that was dropped", runs.dropped, { do: "rule", ruling: "" }, /ruling is empty/],
	["feedback after a plan was dropped", runs.dropped, { ...feedback, paths: [] }, null],
	["a ruling on a halt", runs.halted, rule, null],
	["an empty ruling", runs.halted, { do: "rule", ruling: " \n" }, /ruling is empty/],
	["feedback on a halted run", runs.halted, feedback, /^Record the owner's ruling first\.$/],
	["feedback", runs.complete, feedback, null],
	["feedback without paths", runs.complete, { ...feedback, paths: [] }, /needs paths/],
	["feedback without paths, with one lane", oneLane, { ...feedback, paths: [] }, null],
	["empty feedback", runs.complete, { ...feedback, scope: "" }, /scope is empty/],
	["a pattern as a path, with two lanes", runs.complete, { ...feedback, paths: ["src", "app/*.ts"] }, /^The path "app\/\*\.ts" cannot be compared/],
	["merge it: a merge", runs.complete, { do: "integrate" }, null],
	["merge it: a merge of a halted run", runs.haltedMerged, { do: "integrate" }, null],
	["merge it: a merge without a merged plan", runs.halted, { do: "integrate" }, /^No plan was merged/],
	["merge it: a merge while one is under way", runs.merging, { do: "integrate" }, /^The run has not ended yet\.$/],
	["merge it: a merge after one that was refused", runs.refused, { do: "integrate" }, null],
	["merge it: feedback after a refusal", runs.refused, feedback, null],
	["merge it: a merge after the merge", runs.delivered, { do: "integrate" }, MERGED],
	["merge it: feedback after the merge", runs.delivered, feedback, MERGED],
	["merge it: a ruling after the merge", runs.haltedDelivered, rule, MERGED],
	["a pattern as a path, with one lane", oneLane, { ...feedback, paths: ["app/*.ts"] }, null],
];
const eventOf = (order: Order): RunEvent => {
	const at = "2026-02-01T00:00:00Z";
	switch (order.do) {
		case "rule": return { at, type: "ruled", ruling: order.ruling, choices: [] };
		case "feedback": return { at, type: "fed_back", scope: order.scope, paths: order.paths, choices: [] };
		case "integrate": return { at, type: "ordered" };
	}
};
for (const [name, state, order, problem] of orders)
	test(`${name.startsWith("merge it") ? "" : "an order at the wrong time: "}${name} is ${problem ? "refused" : "taken"}`, () => {
		const problems = orderProblems(state, order);
		assert.equal(problems.length, problem ? 1 : 0);
		if (problem) assert.match(problems[0], problem);
		const event = eventOf(order);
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
	assert.deepEqual(apply(runs.complete, { at, type: "fed_back", scope: "blue", paths: ["."], choices: [choice] }).choices, [choice]);
});

test("the report of a step that a ruling left behind changes nothing", () => {
	const h = started();
	h.report("p1-plan", stopAt("x"));
	h.rule();
	const report = h.plan(1).steps[0].report!;
	assert.equal(apply(h.state, { at: h.now(), type: "reported", step: "p1-plan", report: { ...report, status: "done" } }), h.state);
});

test("merge it: target_branch is validated, trimmed, stored on Delivery, and named in already-merged errors", () => {
	assert.match(orderProblems(runs.complete, { do: "integrate", target_branch: "   " }).join(), /target_branch is empty/);
	assert.match(orderProblems(runs.complete, { do: "integrate", target_branch: "demo" }).join(), /integration branch "demo"/);
	assert.deepEqual(orderProblems(runs.complete, { do: "integrate", target_branch: " release/v2 " }), []);
	const h = started();
	merge(h, 1);
	h.report("audit1");
	h.integrate(" release/v2 ");
	assert.equal(h.state.deliveries.at(-1)!.target, "release/v2");
	assert.match(
		orderProblems(h.state, { do: "integrate" }).join(),
		/^The run is merged into release\/v2 already, as main1\./,
	);
});
