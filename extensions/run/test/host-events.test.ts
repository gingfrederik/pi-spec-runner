import assert from "node:assert/strict";
import { test } from "node:test";
import { noteProblems } from "../core/answers.ts";
import { draft, Host, stopAt } from "./host.ts";

const toAudit = () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	return h;
};

test("a stop of an audit whose words are not in the spec is looked at, and then the audit is repeated once", () => {
	const h = toAudit();
	assert.deepEqual(h.report("audit1", stopAt("x", false)), ["ask stop_check", "audit1-2"]);
	assert.deepEqual(h.report("audit1-2", stopAt("x", false)), ["ask stop_check", "ask finish", "write_report"]);
	assert.deepEqual([h.state.audits[0].incomplete, h.state.halt], [true, null]);
});

for (const met of [true, "none"] as const)
	test(`a stop of an audit that ${met === true ? "is met" : "nobody can judge"} halts the run`, () => {
		const h = toAudit();
		const usual = h.answer;
		h.answer = (d) => (d.kind !== "stop_check" ? usual(d) : met === true ? { kind: "stop_check", met, evidence: "seen" } : "none");
		h.report("audit1", stopAt("x", false));
		assert.deepEqual([h.state.halt?.why, h.state.halt?.plan, h.state.audits[0].steps.length], ["stop_point", null, 1]);
	});

test("a reopening keeps the session, waits for its window, and counts only when it should", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	const step = () => h.plan(1).steps[0];
	const { session_id, started } = step();
	h.send({ type: "reopening", step: "p1-plan", counts: true, why: "gone" });
	assert.deepEqual([step().handle, step().session_id, step().started, step().reopened], [null, session_id, started, 1]);
	assert.ok(step().opened > started);
	h.send({ type: "launched", step: "p1-plan", handle: "@p1-plan" }); // a window can get the same handle again
	h.send({ type: "reopening", step: "p1-plan", counts: false, why: "outage" });
	assert.equal(step().reopened, 1);
	const before = h.state;
	h.send({ type: "reopening", step: "p1-execute", counts: true, why: "gone" });
	assert.equal(h.state, before);
});

test("a step that ended and is launched again is open again", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	h.send({ type: "reopening", step: "p1-plan", counts: true, why: "gone" });
	h.report("p1-plan");
	h.send({ type: "intended", work: { do: "launch", step: "p1-plan", kind: "plan", plan: 1, round: null }, session_id: "s2" });
	const { ended, report, reopened, launch_failures } = h.plan(1).steps[0];
	assert.deepEqual([ended, report, reopened, launch_failures], [null, null, 0, 0]);
});

test("only two failed launches in a row make a step failed", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	const fail = () => h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	fail();
	h.go(); // it opens this time
	fail();
	assert.deepEqual([h.plan(1).status, h.plan(1).steps[0].report], ["running", null]);
});

test("what the owner says during the run joins the notes and changes pending plans", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.go();
	const changes = [{ n: 2, carry: [], scope: "b, in blue" }];
	assert.deepEqual(noteProblems(h.state, { notes: ["Use blue."], changes }, ""), []);
	h.send({ type: "noted", notes: ["Use blue."], changes, choices: [] });
	assert.deepEqual([h.state.notes, h.plan(2).scope], [["Use blue."], "b, in blue"]);
	assert.match(noteProblems(h.state, { notes: ["x"], changes: [{ n: 1, carry: [], scope: "c" }] }, "").join(), /plan 1 is running/);
	assert.equal(noteProblems(h.state, { notes: [" "], changes: [] }, "").length, 1);
	assert.equal(noteProblems(h.state, { notes: [], changes: [] }, "").length, 1);
});

test("a warning is kept once", () => {
	const h = new Host({ plans: [draft("a")] });
	for (let i = 0; i < 2; i++) h.send({ type: "warned", text: "x stays" });
	assert.deepEqual(h.state.warnings, ["x stays"]);
});

test("the report's own words in the owner's language are kept with the opening lines", () => {
	const h = toAudit();
	const usual = h.answer;
	const labels = { outcome: "Ergebnis" };
	h.answer = (d) => (d.kind === "finish" ? { kind: "finish", opening: "Fertig.", labels } : usual(d));
	h.report("audit1");
	assert.deepEqual(h.state.opening, { text: "Fertig.", labels });
});
