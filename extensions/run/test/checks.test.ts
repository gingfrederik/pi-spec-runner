import assert from "node:assert/strict";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { commandsAt, isPrompt, newCheck, promptDue, promptsAt, runAt, verdict } from "../core/checks.ts";
import { isTail, workKey } from "../core/plans.ts";
import type { CheckRun, Step, StepReport } from "../core/state.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";

function toReview(opts: { checks?: string[]; prompts?: string[]; baselineRed?: string[] } = {}) {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })], ...opts });
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	return h;
}

test("a new red check that the orchestrator has repaired, and green after it merges", () => {
	const h = toReview();
	h.red["p1 merge"] = ["test"];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask problem", "p1-repair"]);
	assert.deepEqual(h.report("p1-repair").slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("dropped because of its red checks, a plan is blocked, and its dependents are skipped", () => {
	const h = toReview();
	h.alwaysRed["p1 merge"] = ["test"];
	h.report("p1-review1");
	assert.equal(h.report("p1-repair")[0], "verify p1 merge");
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

test("a plan that repairs what the run brought begins although a check is red, and is held at its merge", () => {
	const gap = new Host({ plans: [draft("a")] });
	gap.red["p2 start"] = ["test"];
	gap.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) gap.report(step);
	assert.deepEqual(gap.report("audit1", { gaps: ["g"] }), ["start p2 lane 0", "verify p2 start", "p2-plan"]);

	const feedback = new Host({ plans: [draft("a")] });
	feedback.finish();
	feedback.alwaysRed["p2 start"] = feedback.alwaysRed["p2 merge"] = ["test"];
	assert.deepEqual(feedback.feedBack(), ["start p2 lane 0", "verify p2 start", "p2-plan"]);
	feedback.report("p2-plan");
	feedback.report("p2-execute");
	assert.deepEqual(feedback.report("p2-review1"), ["verify p2 merge", "ask problem", "p2-repair"]);
	assert.equal(feedback.report("p2-repair")[0], "verify p2 merge");
	assert.deepEqual(feedback.plan(2).why, { by: "checks", reason: "red before its merge: test" });
});

test("such a plan too waits until its red check is compared with the baseline", () => {
	const h = new Host({ plans: [draft("a")], baselineRed: ["test"] });
	h.finish();
	h.red["p2 start"] = ["test"];
	h.answer = (d) => (d.kind === "compare" ? { kind: "compare", new_reason: true, why: "w" } : h.answerDefault(d));
	assert.deepEqual(h.feedBack(), ["start p2 lane 0", "verify p2 start", "ask compare p2", "p2-plan"]);
});

test("red now and red in the baseline is compared; the same reason counts as green", () => {
	const h = toReview({ checks: ["test", "lint"], baselineRed: ["lint"] });
	h.red["p1 merge"] = ["lint"];
	assert.deepEqual(h.report("p1-review1").slice(0, 3), ["verify p1 merge", "ask compare p1", "merge p1"]);
	assert.deepEqual(h.plan(1).check_runs[1].compared, [{ check: "lint", new_reason: false, why: "same" }]);
});

test("checks that could not be done are red without a comparison, also one that was red in the baseline", () => {
	const h = toReview({ checks: ["test", "lint"], baselineRed: ["lint"] });
	const run: CheckRun = { ...h.plan(1).check_runs[0], results: h.results("p1 merge").map((r) => ({ ...r, ok: false })), compared: [], not_done: "files" };
	assert.deepEqual(verdict(h.state, run), { green: false, failing: ["test", "lint"], undecided: [], missing: [] });
	assert.deepEqual(verdict(h.state, { ...run, compared: [{ check: "lint", new_reason: false, why: "" }] }).failing, ["test", "lint"]);
	const { not_done: _, ...done } = run;
	assert.deepEqual(verdict(h.state, done).undecided, ["lint"]);
});

test("every such check is compared before the problem is asked, and a new reason counts as red", () => {
	const h = toReview({ checks: ["test", "lint", "types"], baselineRed: ["lint", "types"] });
	h.red["p1 merge"] = ["test", "lint", "types"];
	h.answer = (d) => (d.kind === "compare" ? { kind: "compare", new_reason: d.check === "lint", why: "w" } : h.answerDefault(d));
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask compare p1", "ask compare p1", "ask problem", "p1-repair"]);
});

test("a check without a baseline result counts as green in the baseline", () => {
	const h = toReview();
	h.results = () => [{ check: "db", ok: false, timed_out: true, ending: "stopped after 60 minutes", log: "db.log" }];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask problem", "p1-repair"]);
});

const rejects = (...ids: string[]) => ({ answers: ids.map((id) => ({ id, result: "rejected" as const, detail: "no" })) });
const checkSteps = (h: Host) => h.plan(1).steps.filter((s) => s.kind === "check").map((s) => [s.name, s.round, s.check]);

test("a prompt check runs after the commands and before the merge", () => {
	const h = toReview({ prompts: ["look"] });
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "p1-check1"]);
	assert.deepEqual(h.state.doing[0].work, { do: "launch", step: "p1-check1", kind: "check", plan: 1, round: 1, check: "look" });
	assert.deepEqual(h.report("p1-check1", { not_checked: ["dark mode"] })[0], "merge p1");
	assert.deepEqual(h.plan(1).check_runs[1].results[1], {
		check: "look", ok: true, timed_out: false, ending: "", log: "", step: "p1-check1", not_checked: ["dark mode"],
	});
	assert.deepEqual(checkSteps(h), [["p1-check1", 1, "look"]]);
});

test("a red prompt check that is repaired gets one more run", () => {
	const h = toReview({ prompts: ["look"] });
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "p1-check1"]);
	assert.deepEqual(h.report("p1-check1", blockers(1)), ["ask problem", "p1-repair"]);
	assert.deepEqual(h.report("p1-repair", rejects("F1")), ["verify p1 merge", "p1-check2"]);
	assert.equal(h.report("p1-check2")[0], "merge p1");
	assert.deepEqual(h.plan(1).findings[0].rechecked, { by: "p1-check2", holds: true, why: "the check passes now" });
	assert.deepEqual(h.plan(1).unresolved_blocking, []);
});

test("a plan at another commit than its checks saw is checked again, also with the prompt checks that had passed", () => {
	const h = toReview({ prompts: ["look", "call"] });
	h.report("p1-review1");
	h.facts.stale = [2, "end"]; // not this one
	assert.deepEqual(h.report("p1-check1"), ["p1-check2"]);
	const checked = h.plan(1).check_runs.length;
	h.facts.stale = [1];
	const send = h.send.bind(h);
	h.send = (event) => {
		send(event);
		if (event.type === "checked") h.facts.stale = [];
	};
	assert.deepEqual(h.report("p1-check2"), ["verify p1 merge", "p1-check3"]);
	assert.deepEqual([h.plan(1).check_runs.length, h.plan(1).check_runs.at(-1)!.after], [checked + 1, "p1-check2"]);
	assert.deepEqual(h.report("p1-check3"), ["p1-check4"]);
	assert.equal(h.report("p1-check4")[0], "merge p1");
	assert.deepEqual(checkSteps(h).map(([, , check]) => check), ["look", "call", "look", "call"]);
});

test("a red check is a problem, also when the plan got a commit since: the checks run after it anyway", () => {
	const h = toReview();
	h.red["p1 merge"] = ["test"];
	h.facts.stale = [1];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask problem", "p1-repair"]);
});

test("a check that brings a commit each time does not run for ever: git refuses the merge, and that is a problem", () => {
	const h = toReview();
	h.facts.stale = [1];
	const work = h.work.bind(h);
	h.work = (w) => (w.do === "merge" ? h.send({ type: "merge_failed", plan: w.plan, reason: "moved", stale: true }) : work(w));
	assert.deepEqual(h.report("p1-review1").slice(0, 4), ["verify p1 merge", "verify p1 merge", "verify p1 merge", "merge p1"]);
	assert.deepEqual(h.state.problems!.map((p) => [p.kind, p.what]), [["merge", "moved"]]);
	assert.deepEqual(h.plan(1).why, { by: "merge", reason: "moved" });
});

test("a commit that comes right before the merge brings the checks again, and the plan stays", () => {
	const h = toReview();
	const work = h.work.bind(h);
	h.work = (w) => {
		if (w.do !== "merge" || h.facts.stale.length) return work(w);
		h.facts.stale = [1];
		h.send({ type: "merge_failed", plan: w.plan, reason: "moved", stale: true });
	};
	assert.deepEqual(h.report("p1-review1").slice(0, 3), ["verify p1 merge", "merge p1", "verify p1 merge"]);
	assert.equal(h.plan(1).status, "merged");
});

for (const when of ["before the merge", "right before git merges"])
	test(`checks that were done again after a red result leave the tries for a commit that comes later, ${when}`, () => {
		const h = toReview();
		h.holdProblems();
		h.alwaysRed["p1 merge"] = ["test"];
		h.report("p1-review1");
		h.resolve("again");
		h.alwaysRed = {};
		const early = when === "before the merge";
		if (early) h.facts.stale = [1];
		const work = h.work.bind(h);
		let checked = 0;
		h.work = (w) => {
			if (w.do === "merge" && !early && !h.facts.stale.length) {
				h.facts.stale = [1];
				return h.send({ type: "merge_failed", plan: w.plan, reason: "moved", stale: true });
			}
			work(w);
			if (w.do === "verify" && ++checked === 2) h.facts.stale = []; // these saw the commit
		};
		const third = early ? ["verify p1 merge"] : ["verify p1 merge", "merge p1"];
		assert.deepEqual(h.resolve("again").slice(0, third.length + 2), [...third, "verify p1 merge", "merge p1"]);
		assert.deepEqual([h.plan(1).status, h.state.problems.map((p) => p.kind)], ["merged", ["checks", "checks"]]);
	});

test("a red prompt check gives no new tries: with a command that commits each time, the other prompt checks still get their turn", () => {
	const h = toReview({ prompts: ["look", "call"] });
	h.facts.stale = [1];
	const tries = ["verify p1 merge", "verify p1 merge", "verify p1 merge"];
	assert.deepEqual(h.report("p1-review1"), [...tries, "p1-check1"]);
	assert.deepEqual(h.report("p1-check1", blockers(1)), ["p1-check2"]);
	assert.deepEqual(checkSteps(h).map(([, , check]) => check), ["look", "call"]);
	assert.equal(h.report("p1-check2")[0], "ask problem");
});

test("a green check confirms only its own blocking findings", () => {
	const h = toReview({ prompts: ["look", "call"] });
	h.report("p1-review1");
	h.report("p1-check1", blockers(1, 1));
	h.report("p1-check2", blockers(1));
	h.report("p1-repair", rejects("F1", "F2", "F3"));
	h.report("p1-check3");
	assert.deepEqual(h.plan(1).findings.map((f) => f.rechecked?.by), ["p1-check3", undefined, undefined]);
});

test("still red after a repair and dropped, a prompt check blocks the plan, and its dependents are skipped", () => {
	const h = toReview({ prompts: ["look"] });
	h.report("p1-review1");
	h.report("p1-check1", blockers(1));
	h.report("p1-repair");
	h.report("p1-check2", blockers(1));
	assert.deepEqual([h.plan(1).status, h.plan(1).why], ["blocked", { by: "checks", reason: "red before its merge: look" }]);
	assert.deepEqual([h.plan(2).status, checkSteps(h).length], ["skipped", 2]);
});

test("a prompt check never counts as red in the baseline", () => {
	const h = toReview();
	const red = { check: "look", ok: false, timed_out: false, ending: "", log: "" };
	const run: CheckRun = { stage: "merge", results: [{ ...red, step: "p1-check1" }], prompts: ["look"], compared: [], changes: 0, after: "p1-review1" };
	const { failing, undecided } = verdict({ ...h.state, baseline: { results: [red], at: h.now() } }, run);
	assert.deepEqual([failing, undecided], [["look"], []]);
});

test("a run is not green while a prompt check has no result", () => {
	const run: CheckRun = { stage: "merge", results: [], prompts: ["look"], compared: [], changes: 0, after: "p1-review1" };
	assert.deepEqual(verdict(toReview().state, run), { green: false, failing: [], undecided: [], missing: ["look"] });
});

test("a red command is a problem before any prompt check runs, and after its repair they all run", () => {
	const h = toReview({ prompts: ["look", "call"] });
	h.red["p1 merge"] = ["test"];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask problem", "p1-repair"]);
	assert.deepEqual(h.report("p1-repair"), ["verify p1 merge", "p1-check1"]);
	assert.deepEqual(h.report("p1-check1"), ["p1-check2"]);
	assert.equal(h.report("p1-check2")[0], "merge p1");
});

test("a command that is still red after a repair starts no check session", () => {
	const h = toReview({ prompts: ["look"] });
	h.alwaysRed["p1 merge"] = ["test"];
	h.report("p1-review1");
	assert.deepEqual(h.report("p1-repair").slice(0, 2), ["verify p1 merge", "ask problem"]);
	assert.deepEqual([h.plan(1).why?.reason, checkSteps(h).length], ["red before its merge: test", 0]);
});

test("a prompt check that is still red after a repair lets the other ones run before the next problem", () => {
	const h = toReview({ prompts: ["look", "call"] });
	h.report("p1-review1");
	h.report("p1-check1", blockers(1));
	h.report("p1-check2");
	h.report("p1-repair");
	assert.deepEqual(h.report("p1-check3", blockers(1)), ["p1-check4"]);
	assert.equal(h.report("p1-check4", blockers(1))[0], "ask problem");
	assert.equal(h.plan(1).why?.reason, "red before its merge: look, call");
});

test("a blocking finding of the repair brings the review rounds that are left, and then the checks again", () => {
	const h = toReview({ prompts: ["look"] });
	h.report("p1-review1");
	assert.deepEqual(h.report("p1-check1", blockers(1)), ["ask problem", "p1-repair"]);
	assert.deepEqual(h.report("p1-repair", blockers(1)), ["p1-review2"]);
	assert.deepEqual(h.report("p1-review2", blockers(1)), ["p1-fix2"]);
	assert.deepEqual(h.report("p1-fix2"), ["p1-review3"]);
	assert.deepEqual(h.report("p1-review3"), ["verify p1 merge", "p1-check2"]);
	assert.equal(h.report("p1-check2")[0], "merge p1");
});

test("a finding that does not block leaves the check green and stays in the ledger", () => {
	const h = toReview({ prompts: ["look"] });
	h.report("p1-review1");
	assert.equal(h.report("p1-check1", blockers(0, 1))[0], "merge p1");
	assert.deepEqual(h.plan(1).findings.map((f) => [f.id, f.by, f.answer]), [["F1", "p1-check1", null]]);
});

test("a check session that fails, or does not say what it found, blocks the plan once it is dropped", () => {
	const cases: [Partial<StepReport>, string][] = [
		[{ status: "failed", summary: "no browser" }, "p1-check1 failed: no browser"],
		[{ status: "blocked", summary: "no token" }, "p1-check1 blocked: no token"],
		[{ findings: undefined }, "p1-check1 does not say what it found"],
	];
	for (const [report, reason] of cases) {
		const h = toReview({ prompts: ["look"] });
		h.report("p1-review1");
		h.report("p1-check1", report);
		assert.deepEqual([h.plan(1).status, h.plan(1).why], ["blocked", { by: "step", reason }]);
	}
});

test("a stop point of the spec that a check session meets halts the run", () => {
	const h = toReview({ prompts: ["look"] });
	h.report("p1-review1");
	assert.deepEqual(h.report("p1-check1", stopAt("stop when big")), ["ask finish", "write_report"]);
	assert.deepEqual([h.state.halt?.why, h.state.halt?.plan, h.state.halt?.words], ["stop_point", 1, "stop when big"]);
	assert.deepEqual([h.plan(1).why, h.plan(2).status], [{ by: "stop", reason: "stop when big: seen" }, "skipped"]);
});

test("a stop of a check session whose words are not in the spec is looked at; not met and dropped, it blocks the plan", () => {
	const h = toReview({ prompts: ["look"] });
	h.report("p1-review1");
	assert.deepEqual(h.report("p1-check1", stopAt("x", false)), ["ask stop_check p1", "ask problem", "audit1"]);
	assert.deepEqual([h.state.halt, h.plan(1).why], [
		null, { by: "step", reason: "p1-check1 stopped: x: seen. No stop point of the spec: fine" },
	]);
});

test("a prompt check that nothing touches does not run", () => {
	const h = new Host({ plans: [draft("a")] });
	const look = { name: "look", source: "AGENTS.md", prompt: "/skill:look", paths: ["app"] };
	h.answer = (d) => {
		const answer = h.answerDefault(d);
		if (answer.kind === "setup") answer.setup.checks.push(look);
		return answer;
	};
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	assert.deepEqual(h.report("p1-review1").slice(0, 2), ["verify p1 merge", "merge p1"]);
	assert.deepEqual(h.state.setup?.checks[1], newCheck(look));
});

test("no check session starts while a red command is compared", () => {
	const h = toReview({ prompts: ["look"], baselineRed: ["test"] });
	h.red["p1 merge"] = ["test"];
	let meanwhile: string[] | null = null;
	h.answer = (d) => {
		if (d.kind === "compare") meanwhile = h.next();
		return h.answerDefault(d);
	};
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask compare p1", "p1-check1"]);
	assert.deepEqual(meanwhile, []);
});

test("a check session that did not open is opened again under its name, for the same check", () => {
	const h = toReview({ prompts: ["look"] });
	h.report("p1-review1");
	h.send({ type: "launch_failed", step: "p1-check1", reason: "no window" });
	assert.deepEqual(h.go(), ["p1-check1"]);
	assert.deepEqual([h.state.doing[0].work, checkSteps(h)], [
		{ do: "launch", step: "p1-check1", kind: "check", plan: 1, round: 1, check: "look" }, [["p1-check1", 1, "look"]],
	]);
});

test("a check with two unfinished sessions in this run is not due any more, but before a plan's merge, and earlier runs do not count", () => {
	const step = (name: string, check: string | null, status?: StepReport["status"]): Step => ({
		name, kind: check ? "check" : "repair", round: null, check, session_id: "", handle: null, started: "", opened: "", ended: null, launch_failures: 0, reopened: 0, ruling: null,
		report: status ? { step: name, status, summary: "", commits: [], decisions: [], manual_checks: [], notes: "" } : null,
	});
	const run: CheckRun = { stage: "end", results: [], prompts: ["look", "call"], compared: [], changes: 0, after: "p1-repair" };
	const before = [step("p1-check1", "look", "failed"), step("p1-check2", "look", "failed"), step("p1-repair", null, "done")];
	const third = step("p1-check3", "look", "failed");
	assert.equal(promptDue(run, before), "look");
	assert.equal(promptDue(run, [...before, third]), "look");
	assert.equal(promptDue(run, [...before, third, step("p1-check4", "look")]), "look"); // it still runs
	assert.equal(promptDue(run, [...before, third, { ...step("p1-check4", "look", "stop"), ruling: "go on" }]), "look");
	const twice = [...before, third, step("p1-check4", "look", "blocked")];
	assert.equal(promptDue(run, twice), "call");
	assert.equal(promptDue({ ...run, stage: "merge" }, twice), "look"); // the orchestrator said each time that it is done again
	const called = { check: "call", ok: true, timed_out: false, ending: "", log: "", step: "p1-check5" };
	assert.equal(promptDue({ ...run, results: [called] }, twice), null);
});

test("checks are found by their kind and their place", () => {
	const asked = { source: "AGENTS.md" };
	const checks = [
		newCheck({ ...asked, name: "test", command: "npm test", at: ["plan", "end"] }), newCheck({ ...asked, name: "look", prompt: "/skill:look" }),
		newCheck({ ...asked, name: "load", command: "npm run load", at: ["end"] }), newCheck({ ...asked, name: "call", prompt: "/skill:call", at: ["end"] }),
	];
	const setup = { install_command: null, checks, env: {}, lane_env: [{}], pi_flags: [] };
	const names = (at: "plan" | "end") => [commandsAt(setup, at), promptsAt(setup, at)].map((found) => found.map((c) => c.name));
	assert.deepEqual([names("plan"), names("end")], [[["test"], ["look"]], [["test", "load"], ["call"]]]);
});

test("a prompt starts with its first word, where Pi and the baseline look for a skill", () => {
	const made = newCheck({ name: "look", source: "AGENTS.md", prompt: "\n\t /skill:look the app\n" });
	assert.equal(isPrompt(made) && made.prompt, "/skill:look the app\n");
});

test("the end of the run is not taken for a plan", () => {
	const h = toReview();
	const work = { do: "verify", plan: "end" } as const;
	assert.deepEqual([workKey(work), isTail(work)], ["verify end", false]);
	assert.deepEqual([runAt(h.state, 1), runAt(h.state, "end"), runAt(h.state, "main")], [h.plan(1).check_runs[0], null, null]);
	assert.equal(apply(h.state, { at: h.now(), type: "checked", plan: "end", results: [], prompts: [] }), h.state);
});

for (const [place, options] of [["merge", { prompts: ["look"] }], ["end", { endPrompts: ["look"] }]] as const)
	test(`a prompt check that could not be done is red like a command, at the ${place}`, () => {
		const h = new Host({ plans: [draft("a")], checks: [], ...options });
		const work = h.work.bind(h);
		h.work = (w) => {
			if (w.do !== "verify" || ("stage" in w && w.stage === "start")) return work(w);
			const prompts = w.plan === (place === "end" ? "end" : 1) ? ["look"] : [];
			const results = prompts.map((check) => ({ check, ok: false, timed_out: false, ending: "", log: "error.log" }));
			h.send({ type: "checked", plan: w.plan, results, prompts });
		};
		h.go();
		h.report("p1-plan");
		h.report("p1-execute");
		const after = h.report("p1-review1");
		if (place === "merge") {
			assert.deepEqual(after, ["verify p1 merge", "ask problem", "p1-repair"]); // no session for the check, and nothing to compare
			h.report("p1-repair");
			assert.deepEqual(h.plan(1).why, { by: "checks", reason: "red before its merge: look" });
		} else {
			h.report("audit1");
			assert.equal(h.plan(2).scope, "Make the check `look` pass: it is red at the end of the run. Its log: `error.log`");
		}
	});
