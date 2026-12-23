import assert from "node:assert/strict";
import { test } from "node:test";
import { draft, Host } from "./host.ts";

const four = () => {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c", { depends_on: [2] }), draft("d")] });
	h.go();
	return h;
};
const statuses = (h: Host) => h.state.plans.map((p) => p.status);

for (const status of ["blocked", "failed"] as const)
	test(`a ${status} step blocks its plan, skips dependents and goes on with independent plans`, () => {
		const h = four();
		assert.deepEqual(h.report("p1-plan", { status, summary: "no token" }), ["start p4 lane 0", "verify p4 start", "p4-plan"]);
		assert.deepEqual(statuses(h), ["blocked", "skipped", "skipped", "running"]);
		assert.deepEqual(h.state.plans.slice(0, 3).map((p) => p.why), [
			{ by: "step", reason: `p1-plan ${status}: no token` },
			{ by: "dependency", reason: "plan 1 is blocked" },
			{ by: "dependency", reason: "plan 2 is skipped" },
		]);
		assert.equal(h.plan(1).worktree, "/r/.worktrees/demo-1");
	});

test("a planner that names no plan file blocks its plan", () => {
	const h = four();
	h.report("p1-plan", { plan_path: undefined });
	assert.equal(h.plan(1).status, "blocked");
});

test("a review that does not say what it found blocks its plan", () => {
	const h = four();
	for (const step of ["p1-plan", "p1-execute"]) h.report(step);
	assert.equal(h.report("p1-review1", { findings: undefined })[0], "start p4 lane 0");
	assert.deepEqual(h.plan(1).why, { by: "step", reason: "p1-review1 does not say what it found" });
});

test("a step that does not open is launched once more, then it is failed", () => {
	const h = four();
	h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	assert.deepEqual(h.next(), ["p1-plan"]);
	h.send({ type: "intended", work: { do: "launch", step: "p1-plan", kind: "plan", plan: 1, round: null }, session_id: "s2" });
	h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	assert.deepEqual([h.plan(1).steps.length, h.plan(1).steps[0].report?.status, h.plan(1).status], [1, "failed", "blocked"]);
});

test("a plan that cannot start, and one that cannot merge, are blocked", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.startFails[1] = { reason: "install failed", leftover: false };
	h.mergeFails[2] = "conflict";
	h.go();
	for (const step of ["p2-plan", "p2-execute", "p2-review1"]) h.report(step);
	assert.deepEqual(h.state.plans.map((p) => p.why), [{ by: "start", reason: "install failed" }, { by: "merge", reason: "conflict" }]);
	assert.equal(h.state.integrating, null);
});

test("a branch left with commits from an earlier attempt halts the run", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.startFails[1] = { reason: "demo-1 has 3 commits", leftover: true };
	h.go();
	assert.equal(h.state.halt?.why, "leftover_branch");
	assert.deepEqual(statuses(h), ["blocked", "skipped"]);
	assert.deepEqual(h.plan(2).why, { by: "halt", reason: "run halted: demo-1 has 3 commits" });
});

test("a baseline that cannot run halts the run before any plan", () => {
	const h = new Host({ plans: [draft("a")] });
	h.send({ type: "decided", decision: { kind: "setup" }, answer: h.answerDefault({ kind: "setup" }) });
	h.send({ type: "intended", work: { do: "baseline" }, session_id: null });
	h.send({ type: "baseline_failed", reason: "npm ci failed" });
	h.go();
	assert.deepEqual([h.state.halt?.why, h.state.halt?.evidence, h.state.plans.length], ["baseline", "npm ci failed", 0]);
});
