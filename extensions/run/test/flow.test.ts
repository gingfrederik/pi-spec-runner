import assert from "node:assert/strict";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { blockers, draft, Host } from "./host.ts";

const one = () => new Host({ plans: [draft("a")] });

test("a run sets up, records the baseline, splits, and starts plan 1", () => {
	const h = one();
	assert.deepEqual(h.go(), ["ask setup", "baseline", "ask split", "start p1 lane 0", "verify p1 start", "p1-plan"]);
	assert.deepEqual(h.next(), []);
	const { status, lane, branch, worktree, steps } = h.plan(1);
	assert.deepEqual([status, lane, branch, worktree], ["running", 0, "demo-1", "/r/.worktrees/demo-1"]);
	assert.deepEqual([steps[0].name, steps[0].session_id, steps[0].handle], ["p1-plan", "s-p1-plan", "@p1-plan"]);
});

test("a plan without findings goes from plan to merge", () => {
	const h = one();
	h.go();
	assert.deepEqual(h.report("p1-plan", { recommended_executor: "subagent-driven-development" }), ["p1-execute"]);
	assert.deepEqual([h.plan(1).plan_path, h.plan(1).executor], ["/plans/p1-plan.md", "subagent-driven-development"]);
	assert.deepEqual(h.report("p1-execute"), ["p1-review1"]);
	assert.deepEqual(h.report("p1-review1").slice(0, 2), ["verify p1 merge", "merge p1"]);
	assert.deepEqual([h.plan(1).status, h.plan(1).merged?.commit, h.state.head, h.state.integrating], ["merged", "m1", "m1", null]);
});

test("without a recommendation the plan runs with executing-plans and the choice is recorded", () => {
	const h = one();
	h.go();
	h.report("p1-plan", { recommended_executor: undefined });
	assert.deepEqual([h.plan(1).executor, h.state.choices.length], ["executing-plans", 1]);
});

test("a longer limit found in the baseline becomes the check's limit", () => {
	const h = one();
	h.send({ type: "decided", decision: { kind: "setup" }, answer: h.answerDefault({ kind: "setup" }) });
	h.send({ type: "intended", work: { do: "baseline" }, session_id: null });
	h.send({ type: "baseline_done", results: [{ check: "test", ok: true, timed_out: false, log: "l", limit_min: 240 }] });
	assert.equal(h.state.setup?.checks[0].timeout_min, 240);
});

test("an event the state does not wait for changes nothing", () => {
	const h = one();
	h.go();
	h.report("p1-plan");
	const at = h.now();
	const report = { step: "p1-plan", status: "failed" as const, summary: "", commits: [], decisions: [], manual_checks: [], notes: "" };
	assert.equal(apply(h.state, { at, type: "reported", step: "p1-plan", report }), h.state);
	assert.equal(apply(h.state, { at, type: "merged", plan: 1, commit: "x", leaked_plan_files: [], stayed: null }), h.state);
	assert.equal(apply(h.state, { at, type: "baseline_done", results: [] }), h.state);
	assert.equal(apply(h.state, { at, type: "intended", work: h.state.doing[0].work, session_id: "other" }), h.state);
});

const reviewed = (findings: object) => {
	const h = one();
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	return { h, did: h.report("p1-review1", findings) };
};
const fixed = (...ids: string[]) => ({ answers: ids.map((id) => ({ id, result: "fixed" as const, detail: "abc" })) });

test("findings without a blocking one get a fix and no second round", () => {
	const { h, did } = reviewed(blockers(0, 2));
	assert.deepEqual(did, ["p1-fix1"]);
	assert.deepEqual(h.plan(1).findings.map((f) => [f.id, f.by, f.blocking, f.answer]), [["F1", "p1-review1", false, null], ["F2", "p1-review1", false, null]]);
	assert.deepEqual(h.report("p1-fix1", fixed("F1", "F2")).slice(0, 2), ["verify p1 merge", "merge p1"]);
	assert.deepEqual(h.plan(1).findings[1].answer, { result: "fixed", detail: "abc", by: "p1-fix1" });
});

test("a blocking finding brings the next round, also when it was fixed; ids go on counting", () => {
	const { h } = reviewed(blockers(1, 1));
	assert.deepEqual(h.report("p1-fix1", fixed("F1", "F2")), ["p1-review2"]);
	h.report("p1-review2", blockers(0, 1));
	assert.equal(h.plan(1).findings[2].id, "F3");
	assert.equal(h.report("p1-fix2", fixed("F3"))[0], "verify p1 merge");
});

test("after fix 3 the plan merges, and every blocking finding of round 3 that is not fixed is unresolved", () => {
	const { h } = reviewed(blockers(1));
	h.report("p1-fix1", { answers: [{ id: "F1", result: "rejected", detail: "no" }] });
	h.report("p1-review2", blockers(1));
	h.report("p1-fix2", fixed("F2"));
	assert.deepEqual(h.report("p1-review3", blockers(4, 1)), ["p1-fix3"]);
	const did = h.report("p1-fix3", { answers: [
		{ id: "F3", result: "fixed", detail: "abc" }, { id: "F4", result: "rejected", detail: "no" },
		{ id: "F5", result: "deferred", detail: "later" }, { id: "F99", result: "fixed", detail: "abc" },
	] });
	assert.deepEqual(did.slice(0, 2), ["verify p1 merge", "merge p1"]);
	assert.deepEqual(h.plan(1).unresolved_blocking, ["F4", "F5", "F6"]);
});
