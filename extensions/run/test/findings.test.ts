/** The ledger of a plan's findings, and the review rounds that it brings. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { toRecheck } from "../core/plans.ts";
import { blockers, draft, Host } from "./host.ts";

/** Plan 1 with its execute step running. */
const executing = () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	h.report("p1-plan");
	return h;
};
const reviewing = () => {
	const h = executing();
	h.report("p1-execute");
	return h;
};
const answered = (result: "fixed" | "rejected", ...ids: string[]) => ({ answers: ids.map((id) => ({ id, result, detail: "abc" })) });
const CHECKS_AND_MERGE = ["verify p1 merge", "merge p1"];

test("the executor's blocking finding gets a fix and a recheck", () => {
	const h = executing();
	assert.deepEqual(h.report("p1-execute", blockers(1)), ["p1-review1"]);
	assert.deepEqual(h.report("p1-review1"), ["p1-fix1"]);
	assert.deepEqual(h.report("p1-fix1"), ["p1-review2"]);
	assert.deepEqual(h.report("p1-review2").slice(0, 2), CHECKS_AND_MERGE);
	const [finding] = h.plan(1).findings;
	assert.deepEqual([finding.by, finding.answer, finding.rechecked], [
		"p1-execute", { result: "fixed", detail: "abc", by: "p1-fix1" }, { by: "p1-review2", holds: true, why: "" },
	]);
});

test("a blocking finding that the fixer files brings the next round", () => {
	const h = reviewing();
	assert.deepEqual(h.report("p1-review1", blockers(0, 1)), ["p1-fix1"]);
	assert.deepEqual(h.report("p1-fix1", blockers(1)), ["p1-review2"]);
	assert.deepEqual(h.report("p1-review2"), ["p1-fix2"]);
});

test("a recheck that does not hold opens the finding again", () => {
	const h = reviewing();
	h.report("p1-review1", blockers(1));
	h.report("p1-fix1", answered("rejected", "F1"));
	assert.deepEqual(h.report("p1-review2", { rechecked: [{ id: "F1", holds: false, why: "it does hold" }] }), ["p1-fix2"]);
	const [finding] = h.plan(1).findings;
	assert.deepEqual([finding.answer, finding.rechecked], [null, { by: "p1-review2", holds: false, why: "it does hold" }]);
	assert.deepEqual(h.report("p1-fix2"), ["p1-review3"]);
	assert.equal(h.plan(1).findings[0].rechecked, null); // the new answer is not rechecked yet
});

test("a blocking finding whose answer a review has seen brings no other round", () => {
	const h = reviewing();
	h.report("p1-review1", blockers(1));
	h.report("p1-fix1");
	assert.deepEqual(h.report("p1-review2", blockers(0, 1)), ["p1-fix2"]);
	assert.deepEqual(h.report("p1-fix2").slice(0, 2), CHECKS_AND_MERGE);
});

test("a deferred finding is not rechecked", () => {
	const h = reviewing();
	h.report("p1-review1", blockers(1, 1));
	h.report("p1-fix1", { answers: [{ id: "F1", result: "fixed", detail: "abc" }, { id: "F2", result: "deferred", detail: "later" }] });
	assert.deepEqual(toRecheck(h.plan(1)).map((f) => f.id), ["F1"]);
});

test("a rejection that a recheck accepts is settled", () => {
	const h = reviewing();
	h.report("p1-review1", blockers(1));
	h.report("p1-fix1", answered("rejected", "F1"));
	assert.deepEqual(h.report("p1-review2").slice(0, 2), CHECKS_AND_MERGE);
	assert.deepEqual([h.plan(1).status, h.plan(1).unresolved_blocking], ["merged", []]);
});

test("after fix 3 whatever is not fixed is unresolved, whoever filed it", () => {
	const h = reviewing();
	h.report("p1-review1", blockers(1));
	h.report("p1-fix1");
	h.report("p1-review2", blockers(1));
	h.report("p1-fix2");
	h.report("p1-review3", blockers(1));
	const did = h.report("p1-fix3", { ...answered("rejected", "F3"), ...blockers(1, 1) });
	assert.deepEqual(did.slice(0, 2), CHECKS_AND_MERGE);
	assert.deepEqual(h.plan(1).unresolved_blocking, ["F3", "F4"]);
});

test("a blocking finding of a repair, after round 1, brings round 2", () => {
	const h = reviewing();
	h.red["p1 merge"] = ["test"];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask problem", "p1-repair"]);
	assert.deepEqual(h.report("p1-repair", blockers(1)), ["p1-review2"]);
});

test("a blocking finding of a repair, after round 3, goes to the checks and stays unresolved", () => {
	const h = reviewing();
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1", blockers(1));
	h.report("p1-fix1");
	h.report("p1-review2", blockers(1));
	h.report("p1-fix2");
	h.report("p1-review3", blockers(1));
	assert.deepEqual(h.report("p1-fix3"), ["verify p1 merge", "ask problem", "p1-repair"]);
	assert.deepEqual(h.report("p1-repair", blockers(1)).slice(0, 2), CHECKS_AND_MERGE);
	assert.deepEqual(h.plan(1).unresolved_blocking, ["F4"]);
});

test("the findings of a step that ends blocked are kept", () => {
	const h = executing();
	h.report("p1-execute", { status: "blocked", summary: "no token", ...blockers(1) });
	assert.equal(h.plan(1).status, "blocked");
	assert.deepEqual(h.plan(1).findings.map((f) => [f.id, f.by, f.text]), [["F1", "p1-execute", "f0"]]);
});
