import assert from "node:assert/strict";
import { test } from "node:test";
import { draft, Host } from "./host.ts";

const three = () => new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { paths: ["c"] })] });
const planned = () => {
	const h = three();
	h.go();
	h.report("p1-plan");
	h.report("p2-plan");
	return h;
};
/** Only the report: what follows from it is not done yet. */
const reported = (h: Host, step: string, status: "done" | "blocked" = "done") =>
	h.send({ type: "reported", step, report: { step, status, summary: "", commits: [], decisions: [], manual_checks: [], notes: "" } });

test("two plans with separate paths run at the same time, started one after the other", () => {
	const h = three();
	assert.deepEqual(h.go().slice(3), ["start p1 lane 0", "verify p1 start", "p1-plan", "start p2 lane 1", "verify p2 start", "p2-plan"]);
	assert.deepEqual(h.running(), ["p1-plan", "p2-plan"]);
});

test("while a plan is being started no other one starts", () => {
	const h = three();
	h.send({ type: "decided", decision: { kind: "setup" }, answer: h.answerDefault({ kind: "setup" }) });
	h.send({ type: "intended", work: { do: "baseline" }, session_id: null });
	h.send({ type: "baseline_done", results: [] });
	h.send({ type: "decided", decision: { kind: "split" }, answer: h.answerDefault({ kind: "split" }) });
	assert.deepEqual(h.next(), ["start p1 lane 0"]);
	h.send({ type: "intended", work: { do: "start_plan", plan: 1, lane: 0 }, session_id: null });
	assert.deepEqual(h.next(), []);
});

test("while a plan is being started no other one merges", () => {
	const h = planned();
	h.report("p1-execute");
	reported(h, "p2-execute", "blocked");
	assert.deepEqual(h.next(), ["ask problem"]);
	h.perform(h.decide()[0]); // it is dropped
	assert.deepEqual(h.next(), ["start p3 lane 1"]);
	h.send({ type: "intended", work: { do: "start_plan", plan: 3, lane: 1 }, session_id: null });
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge"]);
	h.send({ type: "plan_started", plan: 3, branch: "demo-3", worktree: "/r/.worktrees/demo-3" });
	assert.deepEqual(h.next(), ["merge p1", "verify p3 start"]);
});

test("one plan at a time holds the steps after execute; the other waits, then syncs", () => {
	const h = planned();
	assert.deepEqual(h.report("p2-execute"), ["p2-review1"]);
	assert.equal(h.state.integrating, 2);
	assert.deepEqual(h.report("p1-execute"), []);
	h.facts.behind = [1];
	const did = h.report("p2-review1");
	assert.deepEqual(did.slice(0, 2), ["verify p2 merge", "merge p2"]);
	assert.ok(did.includes("p1-sync"));
	assert.equal(h.state.integrating, 1);
	assert.deepEqual(h.report("p1-sync"), ["p1-review1"]);
});

test("when two plans reach the tail in the same moment, the lower number gets it", () => {
	const h = planned();
	for (const step of ["p2-execute", "p1-execute"]) reported(h, step);
	assert.deepEqual(h.next(), ["p1-review1"]);
});

test("a holder that blocks frees the tail", () => {
	const h = planned();
	h.report("p1-execute");
	h.report("p2-execute");
	assert.ok(h.report("p1-review1", { status: "blocked" }).includes("p2-review1"));
});

test("one lane syncs too when the integration branch moved", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	h.report("p1-plan");
	h.facts.behind = [1];
	assert.deepEqual(h.report("p1-execute"), ["p1-sync"]);
	assert.deepEqual(h.report("p1-sync"), ["p1-review1"]);
});

test("three independent plans run concurrently by default with unbounded lanes", () => {
	const h = new Host({
		lanes: null,
		plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { paths: ["c"] })],
	});
	assert.deepEqual(h.go().slice(3), [
		"start p1 lane 0", "verify p1 start", "p1-plan",
		"start p2 lane 1", "verify p2 start", "p2-plan",
		"start p3 lane 2", "verify p3 start", "p3-plan",
	]);
	assert.deepEqual(h.running(), ["p1-plan", "p2-plan", "p3-plan"]);
});
