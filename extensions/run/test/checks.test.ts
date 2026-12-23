import assert from "node:assert/strict";
import { test } from "node:test";
import { draft, Host } from "./host.ts";

function toReview(opts: { checks?: string[]; baselineRed?: string[] } = {}) {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })], ...opts });
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	return h;
}

test("a new red check gets one redfix, and green after it merges", () => {
	const h = toReview();
	h.red["p1 merge"] = ["test"];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "p1-redfix"]);
	assert.deepEqual(h.report("p1-redfix").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("still red after redfix blocks the plan and skips its dependents", () => {
	const h = toReview();
	h.alwaysRed["p1 merge"] = ["test"];
	h.report("p1-review1");
	assert.equal(h.report("p1-redfix")[0], "verify p1 merge");
	assert.deepEqual([h.plan(1).status, h.plan(1).why?.by, h.plan(2).status, h.plan(2).why?.by], ["blocked", "checks", "skipped", "dependency"]);
	assert.match(h.plan(1).why!.reason, /test/);
	assert.equal(h.state.integrating, null);
});

test("a check that is red before the first step blocks the plan", () => {
	const h = new Host({ plans: [draft("a")] });
	h.red["p1 start"] = ["test"];
	h.go();
	assert.deepEqual([h.plan(1).status, h.plan(1).steps.length], ["blocked", 0]);
});

test("red now and red in the baseline is compared; the same reason counts as green", () => {
	const h = toReview({ checks: ["test", "lint"], baselineRed: ["lint"] });
	h.red["p1 merge"] = ["lint"];
	assert.deepEqual(h.report("p1-review1").slice(0, 3), ["verify p1 merge", "ask compare p1", "merge p1"]);
	assert.deepEqual(h.plan(1).check_runs[1].compared, [{ check: "lint", new_reason: false, why: "same" }]);
});

test("every such check is compared before redfix, and a new reason counts as red", () => {
	const h = toReview({ checks: ["test", "lint", "types"], baselineRed: ["lint", "types"] });
	h.red["p1 merge"] = ["test", "lint", "types"];
	h.answer = (d) => (d.kind === "compare" ? { kind: "compare", new_reason: d.check === "lint", why: "w" } : h.answerDefault(d));
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask compare p1", "ask compare p1", "p1-redfix"]);
});

test("a check without a baseline result counts as green in the baseline", () => {
	const h = toReview();
	h.results = () => [{ check: "db", ok: false, timed_out: true, log: "db.log", limit_min: null }];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "p1-redfix"]);
});
