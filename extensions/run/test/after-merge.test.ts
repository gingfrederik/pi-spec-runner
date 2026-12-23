import assert from "node:assert/strict";
import { test } from "node:test";
import { draft, Host } from "./host.ts";

const afterMerge = (h: Host) => {
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	return h.report("p1-review1").slice(2);
};

test("after a merge the pending plans are revised before the next one starts", () => {
	const h = new Host({ plans: [draft("a"), draft("b"), draft("c", { depends_on: [1] })] });
	const changes = [{ n: 2, scope: "less", carry: ["from plan 1"] }, { n: 3, depends_on: [1, 2], paths: ["x"], carry: [] }];
	h.answer = (d) => (d.kind === "revise" ? { kind: "revise", choices: [], changes } : h.answerDefault(d));
	assert.deepEqual(afterMerge(h), ["ask revise p1", "start p2 lane 0", "verify p2 start", "p2-plan"]);
	assert.deepEqual([h.plan(2).scope, h.plan(2).carried_over], ["less", ["from plan 1"]]);
	assert.deepEqual([h.plan(3).scope, h.plan(3).depends_on, h.plan(3).paths], ["c", [1, 2], ["x"]]);
});

test("the last merge asks for no revision", () => {
	assert.ok(!afterMerge(new Host({ plans: [draft("a")] })).includes("ask revise p1"));
});

test("a revision is no longer due when the last pending plan is skipped, nor when a gap plan comes later", () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { depends_on: [2] })] });
	h.go();
	for (const step of ["p1-plan", "p2-plan", "p1-execute"]) h.report(step);
	// The model cannot be reached, so the revision after the merge stays open.
	h.send({ type: "asked", id: "q1", step: "p2-execute", text: "?" });
	h.send({ type: "asked_model", decision: { kind: "answer", question: "q1" } });
	h.send({ type: "turn_ended", decision: { kind: "answer", question: "q1" }, ending: "outage" });
	assert.deepEqual([h.report("p1-review1").at(-1), h.plan(1).revision], ["merge p1", "due"]);
	assert.deepEqual(h.report("p2-execute", { status: "blocked" }), ["audit1"]);
	assert.equal(h.report("audit1", { gaps: ["x"] })[0], "start p4 lane 0");
});

test("a stop point that ends a plan is checked right after its merge; not met, the run goes on", () => {
	const h = new Host({ plans: [draft("a", { stop_point: "stop when slow" }), draft("b")] });
	assert.deepEqual(afterMerge(h).slice(0, 3), ["ask stop_check p1", "ask revise p1", "start p2 lane 0"]);
	assert.equal(h.plan(1).stop_met, false);
	assert.deepEqual(h.state.choices, [{ choice: "The stop point at plan 1 counts as not met.", reason: "fine", alternatives: [] }]);
});

test("met, the run halts and the plan stays merged", () => {
	const h = new Host({ plans: [draft("a", { stop_point: "stop when slow" }), draft("b")] });
	h.answer = (d) => (d.kind === "stop_check" ? { kind: "stop_check", met: true, evidence: "9 s" } : h.answerDefault(d));
	assert.ok(!afterMerge(h).includes("start p2 lane 0"));
	assert.deepEqual(h.state.plans.map((p) => p.status), ["merged", "skipped"]);
	const { why, plan, words, evidence } = h.state.halt!;
	assert.deepEqual([why, plan, words, evidence], ["stop_point", 1, "stop when slow", "9 s"]);
});
