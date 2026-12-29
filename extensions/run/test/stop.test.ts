import assert from "node:assert/strict";
import { test } from "node:test";
import type { StepReport } from "../core/state.ts";
import { draft, Host, stopAt } from "./host.ts";

test("a stop point of the spec halts the run: nothing more starts and no audit runs", () => {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c")] });
	h.go();
	const did = h.report("p1-plan", stopAt("stop when slow"));
	assert.deepEqual(did.filter((x) => /^(start|verify|merge|p\d|audit)/.test(x)), []);
	assert.deepEqual(h.state.plans.map((p) => [p.status, p.why?.by]), [["blocked", "stop"], ["skipped", "halt"], ["skipped", "halt"]]);
	assert.deepEqual([h.plan(1).why?.reason, h.state.halt?.words], ["stop when slow: seen", "stop when slow"]);
});

test("with two lanes the other plan's running step is recorded first, then that plan is blocked", () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c")] });
	h.go();
	assert.deepEqual(h.report("p1-plan", stopAt("x")), []);
	assert.deepEqual(h.state.plans.map((p) => p.status), ["blocked", "running", "pending"]);
	h.report("p2-plan");
	assert.equal(h.plan(2).steps[0].report?.status, "done");
	assert.deepEqual(h.plan(2).why, { by: "halt", reason: "run halted at plan 1's stop point" });
	assert.deepEqual([h.plan(2).worktree, h.plan(3).status], ["/r/.worktrees/demo-2", "skipped"]);
});

test("a merge that is under way when the other plan stops still counts", () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })] });
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	const step = "p1-review1";
	h.send({ type: "reported", step, report: { step, status: "done", summary: "", commits: [], decisions: [], manual_checks: [], notes: "", findings: [] } });
	h.send({ type: "intended", work: { do: "verify", plan: 1, stage: "merge" }, session_id: null });
	h.send({ type: "checked", plan: 1, results: [], prompts: [] });
	h.send({ type: "intended", work: { do: "merge", plan: 1 }, session_id: null });
	h.report("p2-plan", stopAt("x"));
	h.send({ type: "merged", plan: 1, commit: "m1", leaked_plan_files: [], stayed: null });
	assert.deepEqual(h.state.plans.map((p) => p.status), ["merged", "blocked"]);
});

test("a stop whose words are not in the spec is settled by the orchestrator; met, it halts", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.go();
	h.answer = (d) => (d.kind === "stop_check" ? { kind: "stop_check", met: true, evidence: "read it" } : h.answerDefault(d));
	assert.equal(h.report("p1-plan", stopAt("x", false))[0], "ask stop_check p1");
	assert.equal(h.state.halt?.evidence, "x: seen");
	assert.deepEqual(h.state.choices, [{ choice: "The stop point at plan 1 counts as met.", reason: "read it", alternatives: [] }]);
});

test("a stop that still waits for the orchestrator when the other plan halts the run keeps its evidence", () => {
	for (const [stop, evidence] of [[stopAt("slow", false), "slow: seen"], [{ status: "stop" as const, summary: "too slow" }, "too slow"]] as const) {
		const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })] });
		h.go();
		const step = "p1-plan";
		h.send({ type: "reported", step, report: { step, summary: "", commits: [], decisions: [], manual_checks: [], notes: "", ...stop } as StepReport });
		assert.deepEqual(h.next(), ["ask stop_check p1"]);
		h.report("p2-plan", stopAt("x"));
		assert.deepEqual(h.plan(1).why, { by: "halt", reason: `run halted at plan 2's stop point; p1-plan stopped: ${evidence}` });
	}
});

test("not met and dropped, the plan is blocked and independent plans go on", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.go();
	assert.deepEqual(h.report("p1-plan", stopAt("x", false)).slice(0, 3), ["ask stop_check p1", "ask problem", "start p2 lane 0"]);
	assert.deepEqual([h.plan(1).status, h.plan(1).why?.by, h.state.halt], ["blocked", "step", null]);
});

for (const met of [true, false])
	test(`a stop that does not say which stop point is settled by the orchestrator too; ${met ? "met" : "not met"}`, () => {
		const h = new Host({ plans: [draft("a"), draft("b")] });
		h.go();
		h.answer = (d) => (d.kind === "stop_check" ? { kind: "stop_check", met, evidence: "read it" } : h.answerDefault(d));
		const did = h.report("p1-plan", { status: "stop", summary: "too slow" });
		assert.deepEqual(did.slice(0, met ? 2 : 3), ["ask stop_check p1", ...(met ? ["ask finish"] : ["ask problem", "start p2 lane 0"])]);
		const { halt } = h.state;
		assert.deepEqual([h.plan(1).status, h.plan(1).why], ["blocked", met
			? { by: "stop", reason: "too slow" }
			: { by: "step", reason: "p1-plan stopped: too slow. No stop point of the spec: read it" }]);
		assert.deepEqual(halt && [halt.words, halt.evidence], met ? [null, "too slow"] : null);
	});
