import assert from "node:assert/strict";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { closeRound } from "../core/end.ts";
import { outcome } from "../core/outcome.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";

type Options = Partial<ConstructorParameters<typeof Host>[0]>;

const merge = (h: Host, n: number) => {
	h.report(`p${n}-plan`);
	h.report(`p${n}-execute`);
	return h.report(`p${n}-review1`);
};
const toAudit = (opts: Options = {}) => {
	const h = new Host({ plans: [draft("a")], ...opts });
	h.go();
	merge(h, 1);
	return h;
};
const over = ["ask finish", "write_report"];
const lost = { status: "failed" as const };
const items = (h: Host) => outcome(h.state).items.map((i) => `${i.kind}: ${i.text}`);

test("end checks follow the audit, commands first", () => {
	const h = toAudit({ endChecks: ["load"], endPrompts: ["look"] });
	assert.deepEqual(h.running(), ["audit1"]);
	assert.deepEqual(h.report("audit1"), ["verify end", "end1-check1"]);
	assert.deepEqual(h.state.doing[0].work, { do: "launch", step: "end1-check1", kind: "check", plan: null, round: 1, check: "look" });
	assert.equal(h.state.audits[0].closed, false);
	assert.deepEqual(h.report("end1-check1"), over);
	const { checks, closed, gap_plan, steps } = h.state.audits[0];
	assert.deepEqual([checks!.stage, checks!.results.map((r) => [r.check, r.ok, r.step]), checks!.after, closed, gap_plan, steps.length], [
		"end", [["load", true, undefined], ["look", true, "end1-check1"]], "audit1", true, null, 2,
	]);
	assert.equal(outcome(h.state).result, "complete");
});

test("without an end check the audit is the whole round", () => {
	const h = toAudit({ prompts: ["look"] });
	h.report("p1-check1");
	assert.deepEqual(h.report("audit1"), over);
	assert.deepEqual([h.state.audits[0].checks, h.state.audits[0].closed], [null, true]);
});

test("the prompt checks of the end run one after the other", () => {
	const h = toAudit({ endPrompts: ["look", "call"] });
	assert.deepEqual(h.report("audit1"), ["verify end", "end1-check1"]);
	assert.deepEqual(h.report("end1-check1", blockers(1)), ["end1-check2"]);
	assert.equal(h.report("end1-check2")[0], "start p2 lane 0");
});

test("a red end check becomes part of the gap plan", () => {
	const h = toAudit({ endChecks: ["load"], endPrompts: ["look"] });
	h.red.end = ["load"];
	h.report("audit1", { gaps: ["x"] });
	const findings = [
		{ text: "the list\nis empty", category: "correctness", blocking: true }, { text: "a typo", category: "conventions", blocking: false },
	];
	assert.equal(h.report("end1-check1", { findings })[0], "start p2 lane 0");
	const { kind, slug, scope, depends_on } = h.plan(2);
	assert.deepEqual([kind, slug, depends_on, h.state.audits[0].gap_plan, h.state.gap_plans_left], ["gap", "gaps-1", [], 2, 1]);
	assert.equal(scope, [
		"Close the gaps listed in /a/audit1.md; read that file first.",
		"Make the check `load` pass: it is red at the end of the run. Its log: `end.log`",
		"Make the check `look` pass: it is red at the end of the run. It found:",
		"- the list is empty",
	].join("\n"));
	assert.equal(merge(h, 2).at(-1), "audit2");
	assert.deepEqual(h.report("audit2"), ["verify end", "end2-check1"]);
	assert.deepEqual(h.report("end2-check1"), over);
	assert.deepEqual([outcome(h.state).result, h.state.plans.length], ["complete", 2]);
});

test("a red end check alone brings a gap plan", () => {
	const h = toAudit({ endChecks: ["load"] });
	h.red.end = ["load"];
	assert.deepEqual(h.report("audit1").slice(0, 2), ["verify end", "start p2 lane 0"]);
	assert.equal(h.plan(2).scope, "Make the check `load` pass: it is red at the end of the run. Its log: `end.log`");
	merge(h, 2);
	assert.deepEqual(h.report("audit2"), ["verify end", ...over]);
	assert.equal(outcome(h.state).result, "complete");
});

test("end checks that could not be done are all open, and bring no gap plan: none could change that", () => {
	const h = toAudit({ checks: ["test", "load"], endChecks: ["load"], endPrompts: ["look"] });
	const { setup } = h.state;
	h.state = { ...h.state, setup: { ...setup!, checks: setup!.checks.map((c) => (c.name === "test" ? c : { ...c, paths: ["src"] })) } };
	h.endNotDone = "files";
	assert.deepEqual(h.report("audit1"), ["verify end", ...over]);
	assert.deepEqual([outcome(h.state).result, items(h), h.state.plans.length], ["complete with open items", ["check: load", "check: look"], 1]);
	h.endNotDone = null;
	h.feedBack();
	merge(h, 2);
	assert.deepEqual(h.report("audit2"), ["verify end", "end2-check1"]);
	h.report("end2-check1");
	assert.equal(outcome(h.state).result, "complete");
});

test("after two gap plans what is red stays open", () => {
	const h = toAudit({ endChecks: ["load"], endPrompts: ["look"] });
	h.alwaysRed.end = ["load"];
	for (const g of [1, 2]) {
		h.report(`audit${g}`);
		h.report(`end${g}-check1`, blockers(1));
		assert.equal(merge(h, g + 1).at(-1), `audit${g + 1}`);
	}
	h.report("audit3");
	assert.deepEqual(h.report("end3-check1", blockers(1)), over);
	assert.deepEqual([h.state.plans.length, h.state.gap_plans_left, h.state.audits[2].gap_plan], [3, 0, null]);
	assert.deepEqual(items(h), ["check: load", "check: look"]);
});

for (const [how, report] of [["fails", lost], ["does not say what it found", { findings: undefined }]] as const)
	test(`an end check session that ${how} is repeated once, then it is open`, () => {
		const h = toAudit({ endPrompts: ["look", "call"] });
		h.report("audit1");
		assert.deepEqual(h.report("end1-check1", report), ["end1-check2"]);
		assert.equal(h.state.audits[0].steps.at(-1)!.check, "look");
		assert.deepEqual(h.report("end1-check2", report), ["end1-check3"]);
		assert.equal(h.state.audits[0].steps.at(-1)!.check, "call");
		assert.deepEqual(h.report("end1-check3"), over);
		assert.deepEqual([items(h), h.state.audits[0].incomplete], [["check: look"], false]);
	});

test("an end check session that did not open is opened again under its name", () => {
	const h = toAudit({ endPrompts: ["look"] });
	h.report("audit1");
	h.send({ type: "launch_failed", step: "end1-check1", reason: "no window" });
	assert.equal(h.state.audits[0].closed, false);
	assert.deepEqual(h.go(), ["end1-check1"]);
	assert.deepEqual(h.state.doing[0].work, { do: "launch", step: "end1-check1", kind: "check", plan: null, round: 1, check: "look" });
	assert.deepEqual(h.report("end1-check1"), over);
});

test("an unfinished audit and a red end check bring a gap plan", () => {
	const h = toAudit({ endChecks: ["load"] });
	h.red.end = ["load"];
	assert.deepEqual(h.report("audit1", lost), ["audit1-2"]);
	assert.deepEqual(h.report("audit1-2", lost).slice(0, 2), ["verify end", "start p2 lane 0"]);
	assert.doesNotMatch(h.plan(2).scope, /audit/);
	assert.equal(merge(h, 2).at(-1), "audit2");
});

test("red in the baseline too: compared, and the same reason is no gap", () => {
	const h = toAudit({ endChecks: ["load"], endPrompts: ["look"], baselineRed: ["load"] });
	h.red.end = ["load"];
	let meanwhile: unknown[] | null = null;
	h.answer = (d) => {
		if (d.kind === "compare") meanwhile = [d, h.next(), h.state.audits[0].closed];
		return h.answerDefault(d);
	};
	h.report("audit1", lost);
	assert.deepEqual(h.report("audit1-2", lost), ["verify end", "ask compare pend", "end1-check1"]);
	assert.deepEqual(meanwhile, [{ kind: "compare", plan: "end", run: 1, check: "load" }, [], false]);
	assert.deepEqual(h.report("end1-check1"), over);
	assert.deepEqual([h.state.plans.length, items(h)], [1, ["audit: the audit did not finish", "check: load"]]);
});

for (const answered of [true, false])
	test(`red in the baseline too, and ${answered ? "for a new reason" : "nobody can compare it"}: a gap plan`, () => {
		const h = toAudit({ endChecks: ["load"], baselineRed: ["load"] });
		h.red.end = ["load"];
		h.answer = (d) => (d.kind !== "compare" ? h.answerDefault(d) : answered ? { kind: "compare", new_reason: true, why: "w" } : "none");
		assert.ok(h.report("audit1").includes("start p2 lane 0"));
		assert.match(h.plan(2).scope, /`load`/);
	});

test("a stop point that an end check meets halts the run", () => {
	for (const step of ["end1-check1", "end1-check2"]) {
		const h = toAudit({ endPrompts: ["look"] });
		h.report("audit1", { gaps: ["x"] });
		if (step === "end1-check2") h.report("end1-check1", lost);
		assert.deepEqual(h.report(step, stopAt("stop when big")), over);
		const { why, plan, words } = h.state.halt!;
		assert.deepEqual([why, plan, words, h.state.plans.length, h.state.audits[0].closed], ["stop_point", null, "stop when big", 1, false]);
		assert.equal(outcome(h.state).result, "halted");
	}
});

test("a stop of an end check whose words are not in the spec is looked at; not met, the session counts as unfinished", () => {
	const h = toAudit({ endPrompts: ["look"] });
	h.report("audit1", lost);
	h.report("audit1-2");
	let closed: boolean | null = null;
	h.answer = (d) => {
		if (d.kind === "stop_check") closed = h.state.audits[0].closed;
		return h.answerDefault(d);
	};
	assert.deepEqual(h.report("end1-check1", stopAt("x", false)), ["ask stop_check", "end1-check2"]);
	assert.equal(closed, false);
	assert.deepEqual(h.report("end1-check2", stopAt("x", false)), ["ask stop_check", ...over]);
	assert.deepEqual([h.state.audits[0].incomplete, h.state.halt, items(h)], [false, null, ["check: look"]]);
});

test("a halted run has no round at its end", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"] });
	h.go();
	assert.deepEqual(h.report("p1-plan", stopAt("x")), over);
	assert.deepEqual(h.state.audits, []);
});

test("a gap plan that is blocked brings another round, and the last one may bring none", () => {
	const h = toAudit({ endChecks: ["load"] });
	h.alwaysRed.end = ["load"];
	h.report("audit1");
	assert.deepEqual(h.report("p2-plan", { status: "blocked" }), ["ask problem", "audit2"]);
	assert.deepEqual(h.report("audit2").slice(0, 2), ["verify end", "start p3 lane 0"]);
	assert.deepEqual(h.report("p3-plan", { status: "blocked" }), ["ask problem", "audit3"]);
	assert.deepEqual(h.report("audit3"), ["verify end", ...over]);
});

const rounds = (h: Host) => h.state.audits.map(({ commit, overtaken = false }) => [commit, overtaken]);

test("a commit on the integration branch after its audit began brings a new round, once what runs has ended", () => {
	const h = toAudit({ endPrompts: ["look", "call"] });
	h.report("audit1", { gaps: ["x"] });
	assert.deepEqual(h.moveTip("x1"), []);
	assert.deepEqual(h.report("end1-check1"), ["audit2"]);
	assert.deepEqual([h.state.audits[0].closed, h.state.audits[0].gap_plan, h.state.plans.length], [true, null, 1]); // the new audit looks for that gap too
	assert.deepEqual(h.report("audit2"), ["verify end", "end2-check1"]);
	h.report("end2-check1");
	assert.deepEqual(h.report("end2-check2"), over);
	assert.deepEqual([rounds(h), outcome(h.state)], [[["m1", true], ["x1", false]], { result: "complete", items: [] }]);
});

test("a commit that no plan brought is judged by every check, also by those for plans", () => {
	const h = toAudit({ checks: ["test", "load"], prompts: ["call"], endChecks: ["load"], endPrompts: ["look"] });
	h.report("p1-check1");
	h.moveTip("x1");
	assert.deepEqual(h.report("audit1"), ["audit2"]);
	h.red.end = ["test"];
	assert.deepEqual(h.report("audit2"), ["verify end", "end2-check1"]);
	assert.deepEqual(h.report("end2-check1"), ["end2-check2"]);
	const { results, prompts } = h.state.audits[1].checks!;
	assert.deepEqual([results.map((r) => r.check), prompts], [["test", "load", "call"], ["call", "look"]]);
	assert.deepEqual(items(h), ["check: test", "check: look"]);
	assert.equal(h.report("end2-check2")[0], "start p2 lane 0");
	assert.match(h.plan(2).scope, /^Make the check `test` pass: it is red at the end of the run\./);
	h.report("p2-plan");
	h.report("p2-execute");
	h.report("p2-review1");
	assert.deepEqual(h.report("p2-check1").at(-1), "audit3");
	assert.equal(h.report("audit3")[0], "verify end");
	assert.deepEqual(h.state.audits[2].checks!.results.map((r) => r.check), ["load"]); // the plan's own checks saw that commit
	h.report("end3-check1");
	assert.equal(outcome(h.state).result, "complete");
});

test("in a repo without end checks such a commit is checked at the end all the same", () => {
	const h = toAudit();
	h.moveTip("x1");
	h.report("audit1");
	assert.deepEqual(h.report("audit2"), ["verify end", ...over]);
	assert.deepEqual(h.state.audits[1].checks!.results.map((r) => r.check), ["test"]);
});

test("checks that could not judge such a commit are all open, also those for plans", () => {
	const h = toAudit({ endChecks: ["load"] });
	h.moveTip("x1");
	h.report("audit1");
	h.endNotDone = "files";
	h.report("audit2");
	assert.deepEqual(items(h), ["check: test", "check: load"]);
});

test("a commit before the ruling on an end check's stop brings a new round, and one before the ruling on an audit's stop only the audit again", () => {
	const h = toAudit({ endPrompts: ["look"] });
	h.report("audit1", stopAt("x"));
	const rule = (commit: string) => {
		h.send({ type: "ruled", ruling: "go on", choices: [] });
		return h.moveTip(commit);
	};
	assert.deepEqual(rule("x1"), ["audit1-2"]);
	assert.deepEqual([rounds(h), h.state.audits[0].every_check], [[["x1", false]], true]);
	h.report("audit1-2");
	h.report("end1-check1", stopAt("y"));
	assert.deepEqual(rule("x2"), ["audit2"]);
	h.report("audit2");
	assert.deepEqual(h.report("end2-check1"), over);
	assert.deepEqual([rounds(h), outcome(h.state).result], [[["x1", true], ["x2", false]], "complete"]);
});

for (const seen of ["before", "after"])
	test(`a commit that is seen right ${seen} the model gave the report's first lines brings a new round, and the report waits for it`, () => {
		const h = toAudit();
		const answer = h.answer;
		h.answer = (d) => {
			h.answer = answer;
			h.tip = "x1";
			if (seen === "before") h.send({ type: "tip_moved", commit: "x1" });
			return answer(d);
		};
		assert.deepEqual(h.report("audit1"), ["ask finish", "audit2"]);
		assert.equal(h.state.opening, null);
		assert.deepEqual(h.report("audit2"), ["verify end", ...over]);
		assert.equal(outcome(h.state).result, "complete");
	});

test("an end check that commits each time does not run for ever: the report says that nobody audited the final commit", () => {
	const h = toAudit({ endChecks: ["load"] });
	const work = h.work.bind(h);
	let commits = 0;
	h.work = (w) => {
		work(w);
		if (w.do === "verify" && w.plan === "end") h.tip = `x${++commits}`;
	};
	assert.deepEqual(h.report("audit1"), ["verify end", "audit2"]);
	assert.deepEqual(h.report("audit2"), ["verify end", "audit3"]);
	assert.deepEqual(h.report("audit3"), ["verify end", ...over]);
	assert.deepEqual([rounds(h), items(h)], [[["m1", true], ["x1", true], ["x2", false]], ["audit: no audit of the final commit"]]);
	h.mainFails = "in the way";
	assert.deepEqual(h.integrate(), ["sync_main", "verify main", "merge_main", "write_report"]); // no new round
	h.feedBack();
	assert.equal(merge(h, 2).at(-1), "audit4");
	assert.equal(h.report("audit4").at(-1), "audit5"); // an order gives it new tries
});

test("the integration branch may move without a new round: to a plan's merge, before the end, and for the merge into the main branch", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	const none = (commit: string) => {
		const before = h.state;
		h.send({ type: "tip_moved", commit });
		assert.equal(h.state, before);
	};
	none("x1");
	merge(h, 1);
	none("m1");
	h.report("audit1");
	none("x1");
	const halted = toAudit();
	halted.report("audit1", stopAt("x"));
	assert.equal(apply(halted.state, { at: halted.now(), type: "tip_moved", commit: "x1" }), halted.state);
	h.syncs = [{ conflict: "a.txt" }];
	h.integrate();
	none("x1");
	h.report("main1-sync", lost);
	none("x1");
	assert.equal(outcome(h.state).items.some(({ kind }) => kind === "audit"), false);
});

test("a round is closed once", () => {
	const h = toAudit();
	h.report("audit1", { gaps: ["x"] });
	const s = structuredClone(h.state);
	s.doing = [];
	closeRound(s);
	assert.deepEqual([s.plans.length, s.gap_plans_left], [2, 1]);
});

test("when verify end could not be done (not_done with red results), no gap plan is spawned for the checks", () => {
	const h = toAudit({ endChecks: ["load"] });
	h.work = (w) => {
		if (w.do === "verify" && w.plan === "end") {
			h.send({
				type: "checked",
				plan: "end",
				results: [{ check: "load", ok: false, timed_out: false, log: "err.log", limit_min: null }],
				prompts: [],
				not_done: "there is no lane 0",
			});
		}
	};
	assert.deepEqual(h.report("audit1"), ["verify end", ...over]);
	assert.deepEqual([h.state.plans.length, h.state.audits[0].gap_plan, h.state.gap_plans_left], [1, null, 2]);
	assert.deepEqual(items(h), ["check: load"]);
});
