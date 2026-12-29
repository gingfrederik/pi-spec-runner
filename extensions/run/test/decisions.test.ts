import assert from "node:assert/strict";
import { test } from "node:test";
import type { Decision, TurnEnding } from "../core/protocol.ts";
import { settle } from "../core/settle.ts";
import { draft, Host, stopAt } from "./host.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const q1: Decision = { kind: "answer", question: "q1" };
const ask = (h: Host, id: string, step: string) => h.send({ type: "asked", id, step, text: "Which name?" });
const turn = (h: Host, decision: Decision, ending: TurnEnding) => {
	h.send({ type: "asked_model", decision });
	h.send({ type: "turn_ended", decision, ending });
};
/** A run whose plan 1 is being planned, with question q1 open. */
const asked = () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.go();
	ask(h, "q1", "p1-plan");
	return h;
};
const lanes = () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c")] });
	h.go();
	return h;
};

test("two reminders, then the fallback", () => {
	const h = new Host({ plans: [draft("a")] });
	h.answer = (d) => (d.kind === "split" ? "none" : h.answerDefault(d));
	assert.deepEqual(h.go().slice(2, 7), ["ask split", "ask split reminder 1", "ask split reminder 2", "fall_back split", "ask finish"]);
});

test("five refused calls bring the fallback, even while the turn is running", () => {
	const h = asked();
	h.send({ type: "asked_model", decision: q1 });
	for (let i = 0; i < 5; i++) {
		assert.deepEqual(h.next(), []);
		h.send({ type: "call_refused", decision: q1 });
	}
	assert.deepEqual(h.next(), ["fall_back answer"]);
});

test("an outage is no reminder: the decision is sent again after 30 minutes, and steps go on", () => {
	const h = asked();
	for (let i = 0; i < 4; i++) {
		assert.deepEqual(h.next(), ["ask answer"]);
		turn(h, q1, "outage");
		assert.deepEqual(h.next(), []);
		h.t += 30 * MINUTE;
	}
	turn(h, q1, "outage");
	assert.equal(h.report("p1-plan")[0], "p1-execute");
});

test("when a try fails 8 days into an outage the open decision falls back, and the next one at once", () => {
	const h = new Host({ plans: [draft("a")] });
	turn(h, { kind: "setup" }, "outage");
	h.t += 8 * DAY - MINUTE;
	turn(h, { kind: "setup" }, "outage");
	h.t += 30 * MINUTE;
	assert.deepEqual(h.next(), ["ask setup"]);
	turn(h, { kind: "setup" }, "outage");
	assert.deepEqual(h.next(), ["fall_back setup"]);
	h.send({ type: "fell_back", decision: { kind: "setup" } });
	assert.deepEqual(h.next(), ["fall_back finish"]);
});

test("a computer that slept for 9 days asks the model once more before the fallback", () => {
	const h = asked();
	turn(h, q1, "outage");
	h.t += 9 * DAY;
	assert.deepEqual(h.next(), ["ask answer"]);
	turn(h, q1, "outage");
	assert.deepEqual(h.next(), ["fall_back answer"]);
});

test("a model that answers again ends the outage", () => {
	const h = new Host({ plans: [draft("a")] });
	turn(h, { kind: "setup" }, "outage");
	h.send({ type: "decided", decision: { kind: "setup" }, answer: h.answerDefault({ kind: "setup" }) });
	assert.equal(h.state.outage, null);
});

test("a refused call shows that the model answers, so the 8 days start again", () => {
	const h = asked();
	turn(h, q1, "outage");
	h.t += 7 * DAY;
	h.send({ type: "asked_model", decision: q1 });
	h.send({ type: "call_refused", decision: q1 });
	h.send({ type: "turn_ended", decision: q1, ending: "outage" });
	h.t += 2 * DAY;
	assert.deepEqual(h.next(), ["ask answer"]);
});

test("an outage does not go on when its decision is dropped", () => {
	const h = asked();
	turn(h, q1, "outage");
	h.report("p1-plan", { status: "failed" });
	assert.deepEqual([h.running(), h.state.outage], [["p2-plan"], null]);
});

test("a step that asks or reports shows that the model is back, so the next decision is sent again", () => {
	const fellBack = () => {
		const h = asked();
		turn(h, q1, "outage");
		h.t += 8 * DAY;
		turn(h, q1, "outage");
		assert.deepEqual(h.go(), ["fall_back answer", "write_answer q1"]);
		return h;
	};
	const asks = fellBack();
	ask(asks, "q2", "p1-plan");
	assert.deepEqual(asks.next(), ["ask answer"]);
	assert.equal(fellBack().report("p1-plan", stopAt("x", false))[0], "ask stop_check p1");
	const done = fellBack();
	done.report("p1-plan");
	assert.equal(done.state.outage, null);
	// Code reports `failed` for a step whose model said nothing.
	const failed = fellBack();
	failed.report("p1-plan", { status: "failed" });
	assert.notEqual(failed.state.outage, null);
});

test("a turn that is silent for 30 minutes is aborted and counts, unless the owner is there", () => {
	const h = asked();
	h.send({ type: "asked_model", decision: q1 });
	assert.deepEqual(h.next({ turn_quiet_min: 29 }), []);
	assert.deepEqual(h.next({ turn_quiet_min: 30, owner_present: true }), []);
	assert.deepEqual(h.next({ turn_quiet_min: 30 }), ["abort_turn answer"]);
	h.send({ type: "turn_ended", decision: q1, ending: "other" });
	assert.deepEqual(h.next(), ["ask answer reminder 1"]);
});

test("a turn lost in a restart is sent again and does not count", () => {
	const h = asked();
	for (let i = 0; i < 4; i++) turn(h, q1, "restart");
	assert.deepEqual(h.next(), ["ask answer"]);
});

test("a question is answered, and its answer is written once", () => {
	const h = asked();
	ask(h, "q2", "p1-plan");
	assert.deepEqual(h.go(), ["ask answer", "write_answer q1", "ask answer", "write_answer q2"]);
	assert.deepEqual(h.state.questions.map((q) => [q.answer, q.delivered]), [["yes", true], ["yes", true]]);
	ask(h, "q1", "p1-plan");
	assert.equal(h.state.questions.length, 2);
});

test("one decision at a time, and a question goes before the others", () => {
	const h = lanes();
	ask(h, "q1", "p2-plan");
	h.answer = (d) => (d.kind === "stop_check" ? { kind: "stop_check", met: true, evidence: "e" } : h.answerDefault(d));
	assert.deepEqual(h.report("p1-plan", stopAt("x", false)), ["ask answer", "write_answer q1", "ask stop_check p1"]);
});

test("a question whose step has ended is dropped", () => {
	const h = asked();
	h.send({ type: "asked_model", decision: q1 });
	h.answer = () => assert.fail("asked");
	assert.deepEqual(h.report("p1-plan"), ["p1-execute"]);
	assert.equal(h.state.decision, null);
});

test("a question is still answered while a halted run waits for the other step", () => {
	const h = lanes();
	h.report("p1-plan", stopAt("x"));
	ask(h, "q1", "p2-plan");
	assert.deepEqual(h.go(), ["ask answer", "write_answer q1"]);
});

test("the choice made when nobody compares a red check says where it was", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"], baselineRed: ["test", "load"] });
	h.red = { "p1 merge": ["test"], end: ["load"] };
	h.answer = (d) => (d.kind === "compare" ? "none" : h.answerDefault(d));
	h.finish();
	h.red.main = ["load"];
	h.integrate();
	h.red.main = ["load"];
	h.integrate("release/v2");
	assert.deepEqual(h.state.choices.map((c) => c.choice), [
		"Problem P1, the baseline: accept.",
		"The red check test of plan 1 counts as a new failure.",
		"Problem P2, the checks of plan 1: repair.",
		"The red check load at the end of the run counts as a new failure.",
		"The red check load at the merge into the main branch counts as a new failure.",
		"The red check load at the merge into `release/v2` counts as a new failure.",
	]);
});

test("what each fallback means", () => {
	const without = (kind: Decision["kind"], h: Host) => {
		h.answer = (d) => (d.kind === kind ? "none" : h.answerDefault(d));
		return h;
	};
	const setup = without("setup", new Host({ plans: [draft("a")] }));
	setup.go();
	assert.deepEqual([setup.state.halt?.why, setup.state.ended !== null], ["setup", true]);
	const split = without("split", new Host({ plans: [draft("a"), draft("b")] }));
	split.go();
	assert.deepEqual([split.state.halt?.why, split.state.plans.length, split.state.ended !== null], ["split", 0, true]);
	assert.match(split.state.choices.at(-1)!.choice, /^At .+ the run ended before its first plan\.$/);
	const answer = without("answer", asked());
	answer.go();
	assert.equal(answer.state.questions[0].answer, "No answer came to your question. Report `blocked`, with the question in your summary.");
	assert.equal(answer.state.choices.at(-1)!.choice, "Question q1 got no answer: its step was told to report `blocked`.");
	const compare = without("compare", new Host({ plans: [draft("a")], baselineRed: ["test"] }));
	compare.red["p1 start"] = ["test"];
	compare.go();
	assert.deepEqual([compare.plan(1).status, compare.plan(1).why?.by], ["blocked", "checks"]);
	const stop = without("stop_check", new Host({ plans: [draft("a", { stop_point: "x" })] }));
	stop.finish();
	assert.deepEqual([stop.plan(1).status, stop.state.halt?.why, stop.state.choices.length], ["merged", "stop_point", 1]);
	const revise = without("revise", new Host({ plans: [draft("a"), draft("b")] }));
	revise.finish();
	assert.deepEqual([revise.plan(2).scope, revise.plan(2).status], ["b", "merged"]);
	const finish = without("finish", new Host({ plans: [draft("a")] }));
	finish.finish();
	assert.deepEqual([finish.state.opening, finish.state.choices.length], [{ text: null }, 1]);
});

test("settling setup omits explicit max_lanes: undefined for JSON-safe state", () => {
	const h = new Host({ plans: [draft("a")] });
	const base = { install_command: null, checks: [], env: {}, lane_env: [{}], pi_flags: [] };
	const state = structuredClone(h.state);
	settle(state, { kind: "setup" }, { kind: "setup", setup: { ...base, max_lanes: undefined }, choices: [] }, h.now());
	assert.equal(Object.hasOwn(state.setup!, "max_lanes"), false);
	assert.deepEqual(JSON.parse(JSON.stringify(state)), state);

	for (const max_lanes of [null, 2]) {
		const s2 = structuredClone(h.state);
		settle(s2, { kind: "setup" }, { kind: "setup", setup: { ...base, max_lanes }, choices: [] }, h.now());
		assert.equal(s2.setup!.max_lanes, max_lanes);
		assert.deepEqual(JSON.parse(JSON.stringify(s2)), s2);
	}
});
