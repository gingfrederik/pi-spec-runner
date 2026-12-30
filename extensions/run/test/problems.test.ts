import assert from "node:assert/strict";
import { test } from "node:test";
import { orderProblems } from "../core/after.ts";
import { answerProblems } from "../core/answers.ts";
import { apply } from "../core/apply.ts";
import { redLines } from "../core/checks.ts";
import { dueDecisions } from "../core/decisions.ts";
import { working } from "../core/lanes.ts";
import { stepOf } from "../core/plans.ts";
import {
	aboutStep, addProblem, allowed, isHeld, lastProblem, openProblems, problemOf, reopen, resolve, toReopen, tries, whereOf,
} from "../core/problems.ts";
import type { Answer, PlanDraft } from "../core/protocol.ts";
import type { CheckResult, Problem, Resolve, RunState } from "../core/state.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";

const AT = "2026-01-02T00:00:00Z";
const AT2 = "2026-01-03T00:00:00Z";
const checks = { plan: 1, kind: "checks", step: null, what: "red before its merge: test" } as const;
const baseline = { plan: null, kind: "baseline", step: null, what: "npm ci failed" } as const;

/** Plan 1 is running, and plan 2 waits for it. */
function two(): RunState {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })] });
	h.go();
	return structuredClone(h.state);
}

/** One plan, whose planner runs. Every problem waits for `resolve`. */
function started(): Host {
	const h = new Host({ plans: [draft("a")] });
	h.holdProblems();
	h.go();
	return h;
}

/** The same at its first review. */
function atReview(): Host {
	const h = started();
	h.report("p1-plan");
	h.report("p1-execute");
	return h;
}

test("an answer that the engine would refuse fails the test that sends it", () => {
	const h = started();
	h.report("p1-plan", { status: "failed" });
	assert.throws(() => h.resolve("accept"), /is not for this problem/);
});

test("problems are numbered, and an open one holds its plan and no other", () => {
	const s = two();
	assert.deepEqual(s.problems, []);
	const first = addProblem(s, checks, AT);
	assert.deepEqual([isHeld(s, 1), isHeld(s, 2), isHeld(s, null)], [true, false, false]);
	const second = addProblem(s, baseline, AT);
	assert.equal(second.id, "P2");
	assert.deepEqual(openProblems(s), [first, second]);
	assert.deepEqual([problemOf(s, "P2"), lastProblem(s, 1), lastProblem(s, null), problemOf(s, "P3")], [second, first, second, undefined]);
	const step = addProblem(s, { plan: 1, kind: "step", step: "p1-plan", what: "it failed" }, AT);
	assert.deepEqual([aboutStep(s, "p1-plan"), aboutStep(s, "p1-execute")], [step, null]);
});

test("again and repair are taken 3 times for one plan and kind, counted anew after a ruling", () => {
	const s = two();
	for (const answer of ["again", "repair", "again"] as const) resolve(s, addProblem(s, checks, AT).id, { do: answer, why: "w" }, AT);
	const fourth = addProblem(s, checks, AT);
	assert.deepEqual([tries(s, fourth), allowed(s, fourth)], [3, ["drop", "halt"]]);
	assert.deepEqual([tries(s, { plan: 1, kind: "merge" }), tries(s, { plan: 2, kind: "checks" })], [0, 0]);
	s.resumed.push({ ended: AT, at: "2026-01-03T00:00:00Z", by: "ruling", text: "go on" });
	assert.equal(tries(s, fourth), 0);
	resolve(s, addProblem(s, checks, AT).id, { do: "again", why: "w" }, "2026-01-03T12:00:00Z");
	s.resumed.push({ ended: AT, at: "2026-01-04T00:00:00Z", by: "feedback", text: "blue" }); // feedback starts no new count
	assert.equal(tries(s, fourth), 1);
});

test("which answers each kind of problem takes", () => {
	const s = two();
	const of = (kind: "baseline" | "start" | "checks" | "merge" | "step") =>
		allowed(s, addProblem(s, { plan: kind === "baseline" ? null : 1, kind, step: null, what: "w" }, AT));
	assert.deepEqual(of("baseline"), ["again", "accept", "halt"]);
	s.baseline = null;
	assert.deepEqual(of("baseline"), ["again", "halt"]);
	assert.deepEqual(of("start"), ["again", "drop", "halt"]);
	for (const kind of ["checks", "merge", "step"] as const) assert.deepEqual(of(kind), ["again", "repair", "drop", "halt"]);
});

test("what each answer does", () => {
	const answered = (x: Parameters<typeof addProblem>[1], answer: { do: Resolve; why?: string; note?: string; instructions?: string }) => {
		const s = two();
		const { id } = addProblem(s, x, AT);
		resolve(s, id, { why: "w", ...answer }, AT);
		return { s, resolution: problemOf(s, id)!.resolution };
	};

	const dropped = answered(checks, { do: "drop" });
	assert.deepEqual(dropped.resolution, { do: "drop", why: "w", at: AT });
	assert.deepEqual(dropped.s.choices.at(-1), { choice: "Problem P1, the checks of plan 1: drop.", reason: "w", alternatives: [] });
	assert.deepEqual(dropped.s.plans.map((p) => [p.status, p.why]), [
		["blocked", { by: "checks", reason: "red before its merge: test" }],
		["skipped", { by: "dependency", reason: "plan 1 is blocked" }],
	]);
	const long = answered({ ...checks, what: "red before its merge: test\nnpm test, exit 1" }, { do: "drop" });
	assert.equal(long.s.plans[0].why!.reason, "red before its merge: test");

	const halted = answered(checks, { do: "halt", why: "the disk is full" });
	assert.deepEqual(halted.resolution, { do: "halt", why: "the disk is full", at: AT });
	assert.deepEqual(halted.s.halt, { why: "problem", plan: 1, words: null, evidence: "the disk is full", at: AT });

	const again = answered(baseline, { do: "again", note: "use node 24", instructions: " " });
	assert.deepEqual(again.resolution, { do: "again", why: "w", at: AT, note: "use node 24" });
	assert.equal(again.s.baseline, null);

	const accepted = answered(baseline, { do: "accept", note: "" });
	assert.deepEqual(accepted.resolution, { do: "accept", why: "w", at: AT });
	assert.notEqual(accepted.s.baseline, null);

	const repaired = answered(checks, { do: "repair", instructions: "pin the version", note: "  " });
	assert.deepEqual(repaired.resolution, { do: "repair", why: "w", at: AT, instructions: "pin the version" });
	assert.deepEqual([repaired.s.plans[0].status, repaired.s.halt], ["running", null]);

	assert.deepEqual(
		([
			baseline,
			{ plan: 2, kind: "start" },
			{ plan: 2, kind: "checks" },
			{ plan: 2, kind: "merge" },
			{ plan: 2, kind: "step", step: "p2-execute" },
		] as const).map((x) => whereOf(addProblem(two(), { step: null, what: "w", ...x }, AT))),
		["the baseline", "the start of plan 2", "the checks of plan 2", "the merge of plan 2", "step `p2-execute` of plan 2"],
	);
});

test("reopening keeps what ended, and adds an open copy that points at it", () => {
	const s = two();
	resolve(s, addProblem(s, checks, AT).id, { do: "drop", why: "w" }, AT);
	resolve(s, addProblem(s, baseline, AT).id, { do: "halt", why: "w" }, AT);
	resolve(s, addProblem(s, { ...checks, kind: "merge" }, AT).id, { do: "again", why: "w" }, AT);
	assert.deepEqual(toReopen(s).map((p) => p.id), ["P1", "P2"]);
	assert.deepEqual(reopen(s, AT2), [
		{ id: "P4", at: AT2, ...checks, resolution: null, reopens: "P1" },
		{ id: "P5", at: AT2, ...baseline, resolution: null, reopens: "P2" },
	]);
	assert.equal(problemOf(s, "P1")!.resolution!.do, "drop");
	assert.deepEqual(toReopen(s), []);
});

test("an open problem is asked after a step's question and before everything else, and not while the run is halted", () => {
	const s = two();
	addProblem(s, checks, AT);
	s.questions.push({ id: "q1", step: "p1-plan", text: "?", asked: AT, answer: null, delivered: false });
	assert.deepEqual(dueDecisions(s), [{ kind: "answer", question: "q1" }, { kind: "problem", id: "P1" }]);
	s.halt = { why: "stop_point", plan: 2, words: "x", evidence: "y", at: AT };
	assert.deepEqual(dueDecisions(s), [{ kind: "answer", question: "q1" }]);
});

test("the split waits for a problem before the first plan", () => {
	const h = new Host({ plans: [draft("a")] });
	for (let i = 0; i < 2; i++) h.perform(h.decide()[0]); // the setup and the baseline
	const s = structuredClone(h.state);
	const { id } = addProblem(s, baseline, AT);
	assert.deepEqual(dueDecisions(s), [{ kind: "problem", id }]);
	resolve(s, id, { do: "accept", why: "w" }, AT);
	assert.deepEqual(dueDecisions(s), [{ kind: "split" }]);
});

test("an answer is applied once, and no answer halts the run", () => {
	const s = two();
	addProblem(s, checks, AT);
	const decision = { kind: "problem", id: "P1" } as const;
	const event = { type: "decided", decision, answer: { kind: "problem", do: "again", why: "w" }, at: AT } as const;
	const next = apply(s, event);
	assert.deepEqual(next.problems![0].resolution, { do: "again", why: "w", at: AT });
	assert.equal(apply(next, event), next); // it came twice
	const none = apply(s, { type: "fell_back", decision, at: AT });
	assert.deepEqual(
		[none.halt!.why, none.problems![0].resolution],
		["problem", { do: "halt", why: "The orchestrator's model gave no answer that could be applied.", at: AT }],
	);
});

test("a problem that waits keeps the turn, and is answered once", () => {
	const h = atReview();
	const s = structuredClone(h.state);
	const { id } = addProblem(s, checks, AT);
	h.state = s;
	assert.deepEqual([h.go(), h.go()], [["ask problem"], []]);
	assert.deepEqual(h.resolve("repair"), []); // the review still runs
	const { at, ...resolution } = problemOf(h.state, id)!.resolution!;
	assert.deepEqual([resolution, h.state.decision], [{ do: "repair", why: "w", instructions: "Mend it." }, null]);
});

test("an answer that the problem does not take is refused, and says what it takes", () => {
	const s = two();
	const refused = ({ id }: Problem, answer: Omit<Extract<Answer, { kind: "problem" }>, "kind" | "why"> & { why?: string }) =>
		answerProblems(s, { kind: "problem", id }, { kind: "problem", why: "w", ...answer }, "");
	const open = addProblem(s, checks, AT);
	const starts = (problems: string[], start: string) => assert.ok(problems.length === 1 && problems[0].startsWith(start), problems.join("\n"));
	starts(refused(open, { do: "again", why: " " }), "why is empty");
	starts(refused(open, { do: "repair" }), "instructions is empty: say what the repair step has to do");
	starts(refused(open, { do: "repair", instructions: " " }), "instructions is empty");
	assert.deepEqual(refused(open, { do: "accept" }), ["`accept` is not for this problem: answer `again`, `repair`, `drop`, `halt`."]);
	assert.deepEqual(refused(open, { do: "again" }), []);
	assert.deepEqual(refused(open, { do: "repair", instructions: "pin the version" }), []);

	for (let i = 0; i < 3; i++) resolve(s, addProblem(s, checks, AT).id, { do: "again", why: "w" }, AT);
	const limit = "`again` and `repair` were taken 3 times for the checks of plan 1: answer `drop`, `halt`.";
	assert.deepEqual(refused(open, { do: "again" }), [limit]);
	assert.deepEqual(refused(open, { do: "repair" }), [limit]);
	assert.deepEqual(refused(open, { do: "drop" }), []);
	const failed = { plan: 2, kind: "step", step: "p2-plan", what: "p2-plan failed" } as const;
	for (const step of ["p2-plan", "p2-execute", "p2-review1"]) resolve(s, addProblem(s, { ...failed, step }, AT).id, { do: "again", why: "w" }, AT);
	const later = addProblem(s, { ...failed, step: "p2-fix1" }, AT);
	assert.deepEqual(refused(later, { do: "again" }), ["`again` and `repair` were taken 3 times for the steps of plan 2: answer `drop`, `halt`."]);
});

test("a note or instructions that nothing would read is refused, and says where it belongs", () => {
	const s = two();
	const refused = ({ id }: Problem, answer: Omit<Extract<Answer, { kind: "problem" }>, "kind" | "why">) =>
		answerProblems(s, { kind: "problem", id }, { kind: "problem", why: "w", ...answer }, "");
	const red = addProblem(s, checks, AT);
	const noStep = "note is not read for this problem: it goes into the prompt of a step that is done again, and no step failed here. Leave it out";
	const bySetup = "What a command or a check needs, change with `setup`.";
	assert.deepEqual(refused(red, { do: "again", note: "run it with PATH=/opt/bin:$PATH" }), [`${noStep}, or answer \`repair\` and say it in \`instructions\`. ${bySetup}`]);
	assert.deepEqual(refused(red, { do: "repair", instructions: "pin it", note: "use node 24" }), [`${noStep}, and say it in \`instructions\`. ${bySetup}`]);
	assert.deepEqual(refused(red, { do: "again", instructions: "pin it" }), [
		"instructions is not read with `again`: only the step of a `repair` gets it. Leave it out, or answer `repair`.",
	]);
	assert.deepEqual(refused(red, { do: "drop", instructions: "pin it", note: "x" }), [
		`${noStep}.`, "instructions is not read with `drop`: only the step of a `repair` gets it. Leave it out.",
	]);
	assert.deepEqual(refused(red, { do: "again", note: " ", instructions: "" }), []);
	const start = addProblem(s, { plan: 2, kind: "start", step: null, what: "no worktree" }, AT);
	assert.deepEqual(refused(start, { do: "again", note: "x", instructions: "y" }), [
		`${noStep}. ${bySetup}`, "instructions is not read with `again`: only the step of a `repair` gets it. Leave it out.",
	]);

	const failed = addProblem(s, { plan: 1, kind: "step", step: "p1-plan", what: "p1-plan failed" }, AT);
	assert.deepEqual(refused(failed, { do: "again", note: "Use the mirror." }), []);
	assert.deepEqual(refused(failed, { do: "repair", instructions: "pin it", note: "Use the mirror." }), []);
	assert.deepEqual(refused(failed, { do: "halt", note: "Use the mirror." }), [
		"note is not read with `halt`: it goes into the prompt of the step that is done again. Leave it out.",
	]);
	// What the model cannot take is said alone: the rest follows from the new answer.
	assert.deepEqual(refused(failed, { do: "accept", note: "x", instructions: "y" }), ["`accept` is not for this problem: answer `again`, `repair`, `drop`, `halt`."]);
});

test("a baseline that cannot run is a problem for the orchestrator, and halts nothing", () => {
	const h = new Host({ plans: [draft("a")] });
	h.baselineFails = ["npm ci failed"];
	h.holdProblems();
	h.go();
	assert.deepEqual([h.state.halt, h.state.baseline, h.next()], [null, null, []]);
	assert.deepEqual(h.state.problems!.map(({ at, ...p }) => p), [{ id: "P1", plan: null, kind: "baseline", step: null, what: "npm ci failed", resolution: null }]);
	assert.deepEqual(h.resolve("again").slice(0, 3), ["baseline", "ask split", "start p1 lane 0"]);
});

/** `test` is green in the baseline and `lint` is red, and the problem waits. */
function redBaseline(): Host {
	const h = new Host({ plans: [draft("a")], checks: ["test", "lint"], baselineRed: ["lint"] });
	h.holdProblems();
	h.go();
	return h;
}

test("a red baseline is a problem that names each red check; accepted, it is the baseline", () => {
	const h = redBaseline();
	assert.equal(h.state.problems![0].what, "red in the baseline: lint\n- `lint`: `lint`, exit 1, log `baseline.log`");
	assert.deepEqual(h.next(), []); // no split yet
	assert.equal(h.resolve("accept")[0], "ask split");
	assert.equal(h.state.baseline!.results.find((r) => r.check === "lint")!.ok, false);
});

test("a red baseline that is done again runs again, and is asked about again", () => {
	const h = redBaseline();
	assert.deepEqual(h.resolve("again"), ["baseline", "ask problem"]);
	assert.deepEqual(h.state.problems!.map((p) => [p.id, p.resolution?.do ?? null]), [["P1", "again"], ["P2", null]]);
});

test("a check that ran out of time in the baseline keeps its limit, and its problem says how it ended", () => {
	const h = new Host({ plans: [draft("a")] });
	const work = h.work.bind(h);
	h.work = (w) => (w.do === "baseline"
		? h.send({ type: "baseline_done", results: [{ check: "test", ok: false, timed_out: true, ending: "stopped after 60 minutes", log: "l" }] })
		: work(w));
	h.holdProblems();
	h.go();
	assert.deepEqual(h.state.setup!.checks.map((c) => "timeout_min" in c && c.timeout_min), [60]);
	assert.equal(h.state.problems[0].what, "red in the baseline: test\n- `test`: `test`, stopped after 60 minutes, log `l`");
});

test("a red check is named with its command, its ending and its log, and a prompt check with its session", () => {
	const h = new Host({ plans: [draft("a")], checks: ["test", "lint", "types"], prompts: ["look", "call"] });
	h.go();
	const red = (check: string, x: Partial<CheckResult> = {}): CheckResult => ({ check, ok: false, timed_out: false, ending: "exit 1", log: `${check}.log`, ...x });
	const results = [
		red("test"), red("lint", { timed_out: true, ending: "stopped after 60 minutes" }), red("types", { ok: true, ending: "exit 0" }),
		red("look", { ending: "", log: "", step: "p1-check1" }), red("call", { ending: "" }),
	];
	assert.deepEqual(redLines(h.state.setup!, results), [
		"- `test`: `test`, exit 1, log `test.log`",
		"- `lint`: `lint`, stopped after 60 minutes, log `lint.log`",
		"- `look`: its session `p1-check1` found what must not merge",
		"- `call`, log `call.log`", // the checks could not be done, so it had no session
	]);
	// The command that ran, also when the setup has another one now, or a prompt.
	assert.deepEqual(redLines(h.state.setup!, [red("test", { command: "npm tset", ending: "exit 127" }), red("look", { command: "sh look.sh" })]), [
		"- `test`: `npm tset`, exit 127, log `test.log`", "- `look`: `sh look.sh`, exit 1, log `look.log`",
	]);
});

const kindsOf = (h: Host) => h.plan(1).steps.map((s) => s.kind);

test("a repair works on the problem, and the checks run after it", () => {
	const h = atReview();
	h.alwaysRed["p1 merge"] = ["test"];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask problem"]);
	assert.deepEqual([h.plan(1).status, h.plan(1).lane, h.next()], ["running", 0, []]);
	assert.equal(h.state.problems![0].what, "red before its merge: test\n- `test`: `test`, exit 1, log `p1 merge.log`");
	assert.deepEqual(h.resolve("repair", { instructions: "Mend the parser." }), ["p1-repair"]);
	assert.deepEqual([stepOf(h.state, "p1-repair")!.step.problem, h.state.integrating], ["P1", 1]);
	assert.deepEqual(h.report("p1-repair"), ["verify p1 merge", "ask problem"]); // red again: P2
	assert.deepEqual(h.resolve("repair"), ["p1-repair-2"]);
	delete h.alwaysRed["p1 merge"];
	assert.deepEqual(h.report("p1-repair-2").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("red before the first step: a repair is followed by the checks of the start, and nothing merges before the plan is built", () => {
	const h = new Host({ plans: [draft("a")] });
	h.holdProblems();
	h.red["p1 start"] = ["test"];
	assert.deepEqual(h.go().slice(-2), ["verify p1 start", "ask problem"]);
	assert.match(h.state.problems![0].what, /^red before its first step: test\n/);
	assert.deepEqual(h.resolve("repair"), ["p1-repair"]);
	assert.equal(h.state.integrating, null); // a repair takes no tail
	assert.deepEqual(h.report("p1-repair"), ["verify p1 start", "p1-plan"]);
});

test("red checks before a merge, done again and green: the plan merges without a repair", () => {
	const h = atReview();
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	assert.deepEqual(h.resolve("again").slice(0, 2), ["verify p1 merge", "merge p1"]);
	assert.ok(!kindsOf(h).includes("repair"));
});

test("red before the first step, done again: the checks of the start, then the planner", () => {
	const h = new Host({ plans: [draft("a")] });
	h.holdProblems();
	h.red["p1 start"] = ["test"];
	h.go();
	assert.deepEqual(h.resolve("again"), ["verify p1 start", "p1-plan"]);
});

test("red checks that are done again and stay red are asked about again, before the first step and before the merge", () => {
	const start = new Host({ plans: [draft("a")] });
	start.holdProblems();
	start.alwaysRed["p1 start"] = ["test"];
	start.go();
	assert.deepEqual(start.resolve("again"), ["verify p1 start", "ask problem"]);
	const merge = atReview();
	merge.alwaysRed["p1 merge"] = ["test"];
	merge.report("p1-review1");
	assert.deepEqual(merge.resolve("again"), ["verify p1 merge", "ask problem"]);
});

test("a red command is done again before the plan's prompt checks begin", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	h.holdProblems();
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	h.red["p1 merge"] = ["test"];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask problem"]);
	assert.deepEqual(h.resolve("again"), ["verify p1 merge", "p1-check1"]);
	assert.deepEqual(h.report("p1-check1", blockers(1)), ["ask problem"]);
	assert.equal(h.state.problems![1].what, "red before its merge: look\n- `look`: its session `p1-check1` found what must not merge");
	assert.deepEqual(h.resolve("again"), ["verify p1 merge", "p1-check2"]);
	assert.equal(h.report("p1-check2")[0], "merge p1");
});

test("a problem of red checks names only what counts as red", () => {
	const h = new Host({ plans: [draft("a")], checks: ["test", "lint"], baselineRed: ["lint"] });
	h.red["p1 start"] = ["test", "lint"];
	h.go();
	assert.deepEqual(h.state.problems!.map((p) => p.what.split("\n").slice(0, 2)).at(-1), [
		"red before its first step: test", "- `test`: `test`, exit 1, log `p1 start.log`",
	]);
	assert.doesNotMatch(h.state.problems!.at(-1)!.what, /lint/);
});

test("a repair whose session did not open, or that is done again after a ruling, keeps its problem", () => {
	const h = atReview();
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	h.resolve("repair");
	h.send({ type: "launch_failed", step: "p1-repair", reason: "no window" });
	assert.deepEqual(h.go(), ["p1-repair"]);
	const launched = () => h.state.doing.map((d) => d.work);
	assert.deepEqual(launched(), [{ do: "launch", step: "p1-repair", kind: "repair", plan: 1, round: null, problem: "P1" }]);
	h.report("p1-repair", stopAt("x"));
	assert.deepEqual(h.rule(), ["p1-repair-2"]);
	assert.deepEqual([launched()[0], stepOf(h.state, "p1-repair-2")!.step.problem], [
		{ do: "launch", step: "p1-repair-2", kind: "repair", plan: 1, round: null, problem: "P1" }, "P1",
	]);
	assert.deepEqual(h.report("p1-repair-2").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("a ruling on a run that a plan's problem halted asks about that problem again, and the plan waits for the answer", () => {
	const h = atReview();
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	assert.deepEqual(h.resolve("halt"), ["ask finish", "write_report"]);
	assert.deepEqual([h.state.halt!.why, h.plan(1).status], ["problem", "blocked"]);
	const { at, id, resolution, ...halted } = h.state.problems![0];
	assert.deepEqual(h.rule(), ["ask problem"]);
	const { at: later, ...copy } = h.state.problems![1];
	assert.deepEqual(copy, { ...halted, id: "P2", resolution: null, reopens: "P1" });
	assert.deepEqual([h.state.problems!.length, h.state.problems![0].resolution!.do, h.plan(1).status], [2, "halt", "running"]);
	assert.deepEqual(h.resolve("again").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("a plan that cannot start is a problem: it keeps its lane, and the other lane goes on", () => {
	const h = new Host({ plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], lanes: 2 });
	h.startFails[1] = { reason: "install failed", leftover: false };
	h.holdProblems();
	const did = h.go();
	assert.deepEqual([h.plan(1).status, h.plan(1).lane, h.plan(1).worktree], ["running", 0, null]);
	assert.ok(did.includes("start p2 lane 1") && h.running().includes("p2-plan"), did.join(", "));
	delete h.startFails[1];
	assert.deepEqual(h.resolve("again").slice(0, 3), ["start p1 lane 0", "verify p1 start", "p1-plan"]);
});

test("a branch with commits of an earlier attempt is a problem of the start, and no halt", () => {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })] });
	h.startFails[1] = { reason: "demo-1 has 3 commits", leftover: true };
	h.holdProblems();
	h.go();
	const { at, ...problem } = h.state.problems![0];
	assert.deepEqual(problem, { id: "P1", plan: 1, kind: "start", step: null, what: "demo-1 has 3 commits", resolution: null });
	assert.equal(h.state.halt, null);
	h.resolve("drop");
	assert.deepEqual(h.state.plans.map((p) => [p.status, p.why]), [
		["blocked", { by: "start", reason: "demo-1 has 3 commits" }],
		["skipped", { by: "dependency", reason: "plan 1 is blocked" }],
	]);
	assert.equal(h.state.halt, null);
});

test("a merge that fails is a problem: again merges, and a repair is followed by the checks", () => {
	const failing = () => {
		const h = atReview();
		h.mergeFails[1] = "conflict";
		assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "merge p1", "ask problem"]);
		const { kind, plan, step, what } = h.state.problems![0];
		assert.deepEqual({ kind, plan, step, what }, { kind: "merge", plan: 1, step: null, what: "conflict" });
		assert.deepEqual([h.state.integrating, h.plan(1).status, h.next()], [1, "running", []]);
		delete h.mergeFails[1];
		return h;
	};
	const again = failing();
	assert.equal(again.resolve("again")[0], "merge p1");
	assert.equal(again.plan(1).status, "merged");
	const repair = failing();
	assert.deepEqual(repair.resolve("repair"), ["p1-repair"]);
	assert.deepEqual(repair.report("p1-repair").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

/** Plan 1 has a problem of its start, plan 2 plans in the other lane, and plan 3 waits for plan 2. The failure is gone. */
function besideAStart(): Host {
	const h = new Host({ plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { paths: ["c"], depends_on: [2] })], lanes: 3 });
	h.startFails[1] = { reason: "install failed", leftover: false };
	h.holdProblems();
	h.go();
	delete h.startFails[1];
	return h;
}

test("a start that is done again waits while another plan merges", () => {
	const h = besideAStart();
	h.send({ type: "intended", work: { do: "merge", plan: 2 }, session_id: null });
	assert.deepEqual(h.resolve("again"), []);
	assert.ok(!h.next().includes("start p1 lane 0"));
	h.send({ type: "merged", plan: 2, commit: "m2", leaked_plan_files: [], stayed: null });
	h.perform(h.decide()[0]); // the revision
	assert.deepEqual(h.next(), ["start p1 lane 0"]); // plan 3 could start too, but not beside it
	h.perform(h.decide()[0]);
	assert.deepEqual(h.next(), ["verify p1 start", "start p3 lane 1"]);
});

test("no merge begins beside a start that is done again", () => {
	const h = besideAStart();
	h.report("p2-plan");
	h.report("p2-execute");
	const go = h.go.bind(h);
	h.go = () => []; // the test does each work itself
	h.report("p2-review1");
	h.perform(h.decide()[0]); // the checks
	assert.deepEqual(h.next(), ["merge p2"]);
	h.resolve("again");
	assert.deepEqual(h.next(), ["start p1 lane 0"]);
	h.send({ type: "intended", work: { do: "start_plan", plan: 1, lane: 0 }, session_id: null });
	assert.deepEqual(h.next(), []);
	h.send({ type: "plan_started", plan: 1, branch: "demo-1", worktree: "/r/.worktrees/demo-1" });
	assert.deepEqual(go().slice(0, 3), ["verify p1 start", "p1-plan", "merge p2"]);
});

test("two starts that are done again go one after the other", () => {
	const h = new Host({ plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], lanes: 2 });
	for (const plan of [1, 2]) h.startFails[plan] = { reason: "install failed", leftover: false };
	h.holdProblems();
	h.go();
	const go = h.go.bind(h);
	h.go = () => [];
	h.resolve("again");
	h.perform(h.decide()[0]); // the second problem is asked about
	h.resolve("again");
	h.startFails = {};
	assert.deepEqual(h.next(), ["start p1 lane 0"]);
	assert.deepEqual(go().filter((did) => did.startsWith("start")), ["start p1 lane 0", "start p2 lane 1"]);
});

for (const status of ["blocked", "failed"] as const)
	test(`a ${status} step is a problem; done again, it runs under its next name`, () => {
		const h = started();
		h.report("p1-plan");
		assert.equal(h.report("p1-execute", { status, summary: "no token" }).at(-1), "ask problem");
		assert.deepEqual(h.state.problems!.map(({ kind, step, what }) => [kind, step, what]), [["step", "p1-execute", `p1-execute ${status}: no token`]]);
		assert.equal(h.plan(1).status, "running");
		assert.deepEqual(h.resolve("again", { note: "Use the mirror." }), ["p1-execute-2"]);
	});

test("a repair that fails is a problem of its own; done again, it keeps its problem and its instructions", () => {
	const h = atReview();
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	h.resolve("repair", { instructions: "Mend the parser." });
	assert.equal(h.report("p1-repair", { status: "failed", summary: "died" }).at(-1), "ask problem");
	assert.deepEqual(h.state.problems!.map((p) => [p.kind, p.step]), [["checks", null], ["step", "p1-repair"]]);
	assert.deepEqual(h.resolve("again"), ["p1-repair-2"]);
	assert.equal(stepOf(h.state, "p1-repair-2")!.step.problem, "P1");
	assert.deepEqual(h.report("p1-repair-2").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("a repair that a repair followed is done again for its own problem", () => {
	const h = started();
	h.report("p1-plan");
	h.report("p1-execute", { status: "failed", summary: "no token" });
	h.resolve("repair");
	h.report("p1-repair", { status: "failed", summary: "died" });
	assert.deepEqual(h.resolve("repair"), ["p1-repair-2"]);
	assert.deepEqual(h.report("p1-repair-2"), ["p1-repair-3"]);
	assert.deepEqual(h.plan(1).steps.filter((s) => s.kind === "repair").map((s) => s.problem), ["P1", "P2", "P1"]);
	assert.deepEqual(h.report("p1-repair-3"), ["p1-execute-2"]);
	assert.deepEqual(h.report("p1-execute-2"), ["p1-review1"]);
});

const whats = (h: Host) => h.state.problems!.map((p) => p.what);

test("a done report that lacks what its kind needs is a problem", () => {
	const plan = started();
	assert.deepEqual(plan.report("p1-plan", { plan_path: undefined }), ["ask problem"]);
	assert.deepEqual(whats(plan), ["p1-plan names no plan file"]);
	assert.deepEqual(plan.resolve("again"), ["p1-plan-2"]);
	const review = atReview();
	assert.deepEqual(review.report("p1-review1", { findings: undefined }), ["ask problem"]);
	assert.deepEqual(whats(review), ["p1-review1 does not say what it found"]);
	assert.equal(review.state.integrating, 1); // it is held, and stays in its place
	assert.deepEqual(review.resolve("again"), ["p1-review1-2"]);
	assert.equal(stepOf(review.state, "p1-review1-2")!.step.round, 1);
});

test("a stop that is no stop point of the spec is a problem, and is not asked about twice", () => {
	const h = started();
	h.report("p1-plan");
	assert.deepEqual(h.report("p1-execute", stopAt("x", false)), ["ask stop_check p1", "ask problem"]);
	assert.deepEqual(whats(h), ["p1-execute stopped: x: seen. No stop point of the spec: fine"]);
	assert.deepEqual(dueDecisions(h.state), [{ kind: "problem", id: "P1" }]);
	assert.deepEqual([h.state.halt, h.plan(1).status], [null, "running"]);
	assert.deepEqual(h.resolve("again"), ["p1-execute-2"]);
	assert.ok(!dueDecisions(h.state).length);
});

test("a step whose session does not open twice is a problem", () => {
	const h = started();
	h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	assert.deepEqual(h.next(), ["p1-plan"]);
	h.send({ type: "intended", work: { do: "launch", step: "p1-plan", kind: "plan", plan: 1, round: null }, session_id: "s2" });
	h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	assert.deepEqual([whats(h), h.plan(1).status, h.go()], [["p1-plan failed: no window"], "running", ["ask problem"]]);
	assert.deepEqual(h.resolve("again"), ["p1-plan-2"]);
});

test("a repair for a step is followed by that step under its next name", () => {
	const h = started();
	h.report("p1-plan");
	h.report("p1-execute", { status: "failed", summary: "no token" });
	assert.deepEqual(h.resolve("repair"), ["p1-repair"]);
	assert.deepEqual(h.report("p1-repair"), ["p1-execute-2"]);
	const review = atReview();
	review.report("p1-review1", { status: "failed", summary: "no token" });
	review.resolve("repair");
	assert.deepEqual(review.report("p1-repair"), ["p1-review1-2"]);
});

test("a blocking finding that a repair answered for a failed fix gets its review round, once the fix is done", () => {
	const h = atReview();
	h.report("p1-review1", blockers(1));
	h.report("p1-fix1", { status: "failed", summary: "died" });
	h.resolve("repair");
	assert.deepEqual(h.report("p1-repair"), ["p1-fix1-2"]);
	assert.equal(h.plan(1).findings[0].answer!.by, "p1-repair");
	assert.deepEqual(h.report("p1-fix1-2"), ["p1-review2"]);
	assert.deepEqual(h.report("p1-review2").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("a blocking finding of a failed repair that another repair answered gets its review round", () => {
	const h = atReview();
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	h.resolve("repair");
	h.report("p1-repair", { status: "failed", summary: "died", ...blockers(1) });
	assert.deepEqual(h.resolve("repair"), ["p1-repair-2"]);
	assert.deepEqual(h.report("p1-repair-2"), ["p1-repair-3"]);
	assert.equal(h.plan(1).findings[0].answer!.by, "p1-repair-2");
	assert.deepEqual(h.report("p1-repair-3"), ["p1-review2"]);
	assert.deepEqual(h.report("p1-review2").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

/** The session of its prompt check `look` runs. */
function atCheck(): Host {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	h.holdProblems();
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	return h;
}
const noBrowser = { status: "failed", summary: "no browser" } as const;

test("a check's session that fails is done again under its next number, as often as the orchestrator says", () => {
	const h = atCheck();
	assert.deepEqual(h.report("p1-check1", noBrowser), ["ask problem"]);
	assert.deepEqual(h.resolve("again"), ["p1-check2"]);
	assert.deepEqual(h.report("p1-check2", noBrowser), ["ask problem"]);
	assert.deepEqual(h.resolve("again"), ["p1-check3"]);
	assert.deepEqual(h.plan(1).steps.filter((s) => s.kind === "check").map((s) => [s.round, s.check]), [[1, "look"], [2, "look"], [3, "look"]]);
	assert.equal(h.report("p1-check3")[0], "merge p1");
	assert.equal(h.plan(1).status, "merged");
});

test("a check whose sessions failed twice is still done again after a ruling on the stop of its third one", () => {
	const h = atCheck();
	for (const step of ["p1-check1", "p1-check2"]) {
		h.report(step, noBrowser);
		h.resolve("again");
	}
	h.report("p1-check3", stopAt("x"));
	assert.deepEqual(h.rule(), ["p1-check4"]);
	assert.equal(h.report("p1-check4")[0], "merge p1");
});

test("a repair for a check's session is followed by the checks", () => {
	const h = atCheck();
	h.report("p1-check1", noBrowser);
	assert.deepEqual(h.resolve("repair"), ["p1-repair"]);
	assert.deepEqual(h.report("p1-repair"), ["verify p1 merge", "p1-check2"]);
	assert.equal(h.report("p1-check2")[0], "merge p1");
});

test("a ruling after a drop: the plan runs again, its dependent is pending, and the orchestrator is asked again", () => {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })] });
	h.go();
	h.report("p1-plan");
	h.report("p1-execute", { status: "failed", summary: "no token" }); // the usual answer drops it
	h.finish();
	assert.deepEqual([h.state.halt, orderProblems(h.state, { do: "rule", ruling: "Try again." })], [null, []]);
	h.holdProblems();
	assert.deepEqual(h.rule("Try again."), ["ask problem"]);
	assert.deepEqual(h.state.plans.map((p) => p.status), ["running", "pending"]);
	assert.deepEqual(h.state.problems!.map((p) => [p.id, p.resolution?.do ?? null, p.reopens ?? null]), [["P1", "drop", null], ["P2", null, "P1"]]);
	assert.equal(h.state.notes.at(-1), "The owner ruled on what was dropped: Try again.");
	assert.deepEqual(h.resolve("again"), ["p1-execute-2"]);
	h.finish();
	assert.deepEqual(h.state.plans.map((p) => p.status), ["merged", "merged"]);
});

test("a plan that a ruling makes pending again is revised for what merged while it was skipped", () => {
	const h = new Host({ plans: [draft("a"), draft("b"), draft("c", { depends_on: [1] })] });
	h.finish({ "p1-execute": noBrowser });
	assert.deepEqual(h.state.plans.map((p) => p.status), ["blocked", "merged", "skipped"]);
	assert.ok(!h.log.includes("ask revise p2"));
	h.holdProblems();
	h.rule();
	assert.deepEqual(h.state.plans.map((p) => p.status), ["running", "merged", "pending"]);
	assert.ok(dueDecisions(h.state).some((d) => d.kind === "revise" && d.plan === 2), JSON.stringify(dueDecisions(h.state)));
	assert.deepEqual(h.resolve("again"), ["ask revise p2", "p1-execute-2"]);
});

test("a ruling asks for the revision only after the plan that merged last, and for none when it makes no plan pending or nothing has merged", () => {
	const revisions = (h: Host) => dueDecisions(h.state).filter((d) => d.kind === "revise");
	const ruled = (plans: PlanDraft[], failed: string) => {
		const h = new Host({ plans });
		h.finish({ [failed]: noBrowser });
		h.holdProblems();
		h.rule();
		return h;
	};
	const waits = draft("d", { depends_on: [1] });
	// Plan 3 merges before plan 2, which waits for it.
	assert.deepEqual(revisions(ruled([draft("a"), draft("b", { depends_on: [3] }), draft("c"), waits], "p1-execute")), [{ kind: "revise", plan: 2 }]);
	assert.deepEqual(revisions(ruled([draft("a"), draft("b")], "p1-execute")), []);
	assert.deepEqual(revisions(ruled([draft("a"), waits], "p1-execute")), []);
});

test("a ruling after a halt for a problem: asked again, and the limit counts anew", () => {
	const h = atReview();
	h.alwaysRed["p1 merge"] = ["test"];
	h.report("p1-review1");
	for (let i = 0; i < 3; i++) h.resolve("again");
	assert.equal(tries(h.state, h.state.problems!.at(-1)!), 3);
	h.resolve("halt");
	h.finish();
	assert.deepEqual([h.state.halt!.why, h.plan(1).status], ["problem", "blocked"]);
	h.rule();
	const copy = h.state.problems!.at(-1)!;
	assert.deepEqual([h.state.halt, h.plan(1).status, copy.resolution, copy.reopens], [null, "running", null, "P4"]);
	assert.equal(tries(h.state, copy), 0);
});

for (const how of ["cannot run", "is red"])
	test(`a ruling after a halt for a baseline that ${how}: asked again, before the split`, () => {
		const h = new Host({ plans: [draft("a")], baselineRed: how === "is red" ? ["test"] : [] });
		if (how === "cannot run") h.baselineFails = ["npm ci failed"];
		h.holdProblems();
		h.go();
		h.resolve("halt");
		assert.ok(h.state.ended);
		assert.deepEqual(h.rule(), ["ask problem"]);
		assert.deepEqual(h.state.problems!.map((p) => [p.plan, p.kind, p.resolution?.do ?? null, p.reopens ?? null]), [
			[null, "baseline", "halt", null], [null, "baseline", null, "P1"],
		]);
		assert.deepEqual([h.state.halt, h.next()], [null, []]);
		h.opts.baselineRed = [];
		assert.deepEqual(h.resolve("again").slice(0, 3), ["baseline", "ask split", "start p1 lane 0"]);
	});

test("a problem that is open when another lane halts the run is asked after the ruling, as it is", () => {
	const h = new Host({ plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], lanes: 2 });
	h.holdProblems();
	h.go();
	h.report("p1-plan", { status: "failed", summary: "no token" });
	h.report("p2-plan", stopAt("x"));
	assert.deepEqual([h.state.halt!.plan, dueDecisions(h.state).filter((d) => d.kind === "problem")], [2, []]);
	h.finish();
	const before = h.state.problems;
	assert.ok(h.rule().includes("ask problem"));
	assert.deepEqual([h.state.problems, before!.length], [before, 1]);
	assert.deepEqual(h.state.plans.map((p) => p.status), ["running", "running"]);
	assert.deepEqual(h.resolve("again"), ["p1-plan-2"]);
});

test("a run that did not halt and dropped nothing takes no ruling", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish();
	assert.deepEqual(orderProblems(h.state, { do: "rule", ruling: "Try again." }), [
		"The run did not halt and no plan was dropped, so there is nothing to rule on: take it as feedback.",
	]);
});

test("one ruling reopens two dropped plans of one lane: they work one after the other", () => {
	const h = new Host({ plans: [draft("a"), draft("b")], lanes: 1 });
	h.finish({ "p1-execute": noBrowser, "p2-execute": noBrowser });
	assert.deepEqual(h.state.plans.map((p) => p.status), ["blocked", "blocked"]);
	h.holdProblems();
	h.rule();
	assert.deepEqual(h.state.plans.map((p) => [p.status, p.lane]), [["running", 0], ["running", 0]]);
	assert.deepEqual(working(h.state).map((p) => p.n), [1]);
	assert.deepEqual(h.resolve("again"), ["ask problem", "p1-execute-2"]);
	assert.deepEqual(h.resolve("again"), []);
	assert.deepEqual(h.running(), ["p1-execute-2"]);
	h.report("p1-execute-2");
	const did = h.report("p1-review1");
	assert.deepEqual(did.slice(0, 3), ["verify p1 merge", "merge p1", "p2-execute-2"]);
	assert.deepEqual(working(h.state).map((p) => p.n), [2]);
});

test("one ruling reopens a plan that was dropped at its merge behind one that is not built yet: the first one merges first", () => {
	const h = new Host({ plans: [draft("a"), draft("b")], lanes: 1 });
	h.mergeFails[2] = "conflict";
	h.finish({ "p1-execute": noBrowser });
	h.mergeFails = {};
	h.holdProblems();
	h.rule();
	assert.deepEqual(h.resolve("again"), ["ask problem", "p1-execute-2"]);
	h.resolve("again");
	assert.deepEqual(h.report("p1-execute-2"), ["p1-review1"]); // plan 2 holds no place that plan 1 needs
	assert.deepEqual(h.report("p1-review1").slice(0, 3), ["verify p1 merge", "merge p1", "merge p2"]);
});

/**
 * All three plans were dropped, plan 3 at this step, and one ruling opened them again. Plan 2 fits beside neither of the
 * others, so 1 and 3 may work, and plan 2 may as soon as they do not.
 */
function allReopened(step: string): Host {
	const plans = [draft("a", { paths: ["c"] }), draft("b", { paths: ["c/x", "a/x"] }), draft("c", { paths: ["a"] })];
	const h = new Host({ plans, lanes: 2 });
	h.finish({ "p1-plan": noBrowser, "p2-plan": noBrowser, [step]: noBrowser });
	h.holdProblems();
	h.rule();
	assert.deepEqual(h.state.problems!.slice(3).map((p) => p.plan), [1, 3, 2]); // asked in this order
	assert.deepEqual(working(h.state).map((p) => p.n), [1, 3]);
	return h;
}

test("a plan between its review and its merge keeps its turn when one with a lower number could work instead", () => {
	const h = allReopened("p3-review1");
	assert.equal(h.state.integrating, 3);
	assert.deepEqual(h.resolve("drop"), ["ask problem"]); // plan 1, and nothing is under way for plan 3 now
	assert.deepEqual(h.resolve("again"), ["ask problem", "p3-review1-2"]);
	assert.deepEqual(h.resolve("again"), []);
	assert.deepEqual(h.report("p3-review1-2").slice(0, 3), ["verify p3 merge", "merge p3", "p2-plan-2"]);
	h.finish();
	assert.deepEqual(h.state.plans.map((p) => p.status), ["blocked", "merged", "merged"]);
});

test("no plan begins beside a step under way that it does not fit, also when its number is lower", () => {
	const h = allReopened("p3-execute");
	for (let i = 0; i < 3; i++) h.resolve("again");
	assert.deepEqual([h.running(), h.state.integrating], [["p1-plan-2", "p3-execute-2"], null]);
	h.report("p1-plan-2", noBrowser);
	assert.deepEqual(h.resolve("drop"), []);
	assert.deepEqual(h.running(), ["p3-execute-2"]);
	assert.deepEqual(h.report("p3-execute-2"), ["p2-plan-2"]); // between two steps the lower number goes first again
	h.finish();
	assert.deepEqual(h.state.plans.map((p) => p.status), ["blocked", "merged", "merged"]);
});

for (const met of [true, false])
	test(`no plan works while a merged plan's stop point waits to be checked, and ${met ? "met, it halts the run" : "not met, the other plan goes on"}`, () => {
		const h = new Host({ plans: [draft("a", { stop_point: "x" }), draft("b")] });
		h.finish({ "p1-execute": noBrowser, "p2-execute": noBrowser });
		h.holdProblems();
		const { answer } = h;
		h.answer = (d) => (d.kind === "stop_check" ? "wait" : answer(d));
		h.rule();
		h.resolve("again");
		h.resolve("again");
		h.report("p1-execute-2");
		assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "merge p1", "ask stop_check p1"]);
		assert.deepEqual([working(h.state).map((p) => p.n), h.next(), h.running()], [[2], [], []]);
		h.send({ type: "decided", decision: { kind: "stop_check", plan: 1 }, answer: { kind: "stop_check", met, evidence: "seen" } });
		assert.deepEqual(h.go(), met ? ["ask finish", "write_report"] : ["p2-execute-2"]);
		assert.deepEqual([h.state.halt?.why, h.plan(2).steps.map((s) => s.name)], met
			? ["stop_point", ["p2-plan", "p2-execute"]]
			: [undefined, ["p2-plan", "p2-execute", "p2-execute-2"]]);
	});
