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
	test(`a ${status} step that is dropped blocks its plan, skips dependents and goes on with independent plans`, () => {
		const h = four();
		assert.deepEqual(h.report("p1-plan", { status, summary: "no token" }), ["ask problem", "start p4 lane 0", "verify p4 start", "p4-plan"]);
		assert.deepEqual(statuses(h), ["blocked", "skipped", "skipped", "running"]);
		assert.deepEqual(h.state.plans.slice(0, 3).map((p) => p.why), [
			{ by: "step", reason: `p1-plan ${status}: no token` },
			{ by: "dependency", reason: "plan 1 is blocked" },
			{ by: "dependency", reason: "plan 2 is skipped" },
		]);
		assert.equal(h.plan(1).worktree, "/r/.worktrees/demo-1");
	});

test("a planner that names no plan file blocks its plan once it is dropped", () => {
	const h = four();
	h.report("p1-plan", { plan_path: undefined });
	assert.equal(h.plan(1).status, "blocked");
});

test("a review that does not say what it found blocks its plan once it is dropped", () => {
	const h = four();
	for (const step of ["p1-plan", "p1-execute"]) h.report(step);
	assert.deepEqual(h.report("p1-review1", { findings: undefined }).slice(0, 2), ["ask problem", "start p4 lane 0"]);
	assert.deepEqual(h.plan(1).why, { by: "step", reason: "p1-review1 does not say what it found" });
});

test("a step that does not open is launched once more, then it is failed", () => {
	const h = four();
	h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	assert.deepEqual(h.next(), ["p1-plan"]);
	h.send({ type: "intended", work: { do: "launch", step: "p1-plan", kind: "plan", plan: 1, round: null }, session_id: "s2" });
	h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	assert.deepEqual([h.plan(1).steps.length, h.plan(1).steps[0].report?.status, h.plan(1).status], [1, "failed", "running"]);
	assert.equal(h.go()[0], "ask problem");
	assert.deepEqual(h.plan(1).why, { by: "step", reason: "p1-plan failed: no window" });
});

test("a plan that cannot start, and one that cannot merge, are blocked once the orchestrator drops them", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.startFails[1] = { reason: "install failed", leftover: false };
	h.mergeFails[2] = "conflict";
	assert.deepEqual(h.go().slice(-5), ["start p1 lane 0", "ask problem", "start p2 lane 0", "verify p2 start", "p2-plan"]);
	h.report("p2-plan");
	h.report("p2-execute");
	assert.deepEqual(h.report("p2-review1").slice(0, 3), ["verify p2 merge", "merge p2", "ask problem"]);
	assert.deepEqual(h.state.plans.map((p) => p.why), [{ by: "start", reason: "install failed" }, { by: "merge", reason: "conflict" }]);
	assert.equal(h.state.integrating, null);
});

test("a branch left with commits from an earlier attempt blocks its plan once it is dropped, and the run goes on", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.startFails[1] = { reason: "demo-1 has 3 commits", leftover: true };
	h.go();
	assert.equal(h.state.halt, null);
	assert.deepEqual(statuses(h), ["blocked", "running"]);
	assert.deepEqual(h.plan(1).why, { by: "start", reason: "demo-1 has 3 commits" });
});

test("a baseline that cannot run halts the run before any plan, once the orchestrator says so", () => {
	const h = new Host({ plans: [draft("a")] });
	h.baselineFails = ["npm ci failed"];
	h.go();
	assert.deepEqual([h.state.halt?.why, h.state.problems![0].what, h.state.plans.length], ["problem", "npm ci failed", 0]);
});
