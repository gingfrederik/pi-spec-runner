import assert from "node:assert/strict";
import { test } from "node:test";
import { outcome } from "../core/outcome.ts";
import { draft, Host, stopAt } from "./host.ts";

const merge = (h: Host, n: number) => {
	h.report(`p${n}-plan`);
	h.report(`p${n}-execute`);
	return h.report(`p${n}-review1`);
};
const toAudit = () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	merge(h, 1);
	return h;
};

test("an audit without gaps ends the run with the opening lines and the report", () => {
	const h = toAudit();
	assert.deepEqual([h.running(), h.state.audits[0].commit], [["audit1"], "m1"]);
	assert.deepEqual(h.report("audit1"), ["ask finish", "write_report"]);
	assert.deepEqual([h.state.opening, h.state.ended !== null, h.next()], [{ text: "Done." }, true, []]);
});

test("gaps become a gap plan, at most twice; the third audit's gaps stay", () => {
	const h = toAudit();
	assert.equal(h.report("audit1", { gaps: ["x", "y"] })[0], "start p2 lane 0");
	const { kind, slug, scope, depends_on } = h.plan(2);
	assert.deepEqual([kind, slug, scope, depends_on], ["gap", "gaps-1", "Close the gaps listed in /a/audit1.md; read that file first.", []]);
	assert.equal(h.state.audits[0].gap_plan, 2);
	assert.equal(merge(h, 2).at(-1), "audit2");
	h.report("audit2", { gaps: ["y"] });
	assert.equal(merge(h, 3).at(-1), "audit3");
	assert.deepEqual(h.report("audit3", { gaps: ["y"] }), ["ask finish", "write_report"]);
	assert.deepEqual([h.state.plans.length, h.state.audits[2].gaps, h.state.audits[2].gap_plan], [3, ["y"], null]);
});

for (const report of [{ status: "failed" as const }, { status: "blocked" as const }, stopAt("x", false)])
	test(`an audit that ends ${report.status} is repeated once, then it is incomplete`, () => {
		const h = toAudit();
		assert.deepEqual(h.report("audit1", report), ["audit1-2"]);
		assert.deepEqual(h.report("audit1-2", report), ["ask finish", "write_report"]);
		const [audit] = h.state.audits;
		assert.deepEqual([h.state.audits.length, audit.steps.length, audit.incomplete, h.state.halt], [1, 2, true, null]);
	});

for (const first of [true, false])
	test(`a stop point of the spec that ${first ? "an" : "a repeated"} audit meets halts the run`, () => {
		const h = toAudit();
		if (!first) h.report("audit1", { status: "failed" });
		assert.deepEqual(h.report(first ? "audit1" : "audit1-2", stopAt("stop when big")), ["ask finish", "write_report"]);
		const { why, plan, words, evidence } = h.state.halt!;
		assert.deepEqual([why, plan, words, evidence], ["stop_point", null, "stop when big", "stop when big: seen"]);
		assert.deepEqual(outcome(h.state), { result: "halted", items: [] });
	});

test("the repeated audit counts like the first", () => {
	const h = toAudit();
	h.report("audit1", { status: "failed" });
	assert.equal(h.report("audit1-2", { gaps: ["x"] })[0], "start p2 lane 0");
});

test("the audit also runs when a plan is blocked", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	assert.deepEqual(h.report("p1-plan", { status: "blocked" }), ["audit1"]);
});
