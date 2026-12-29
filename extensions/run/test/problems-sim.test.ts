/** Problems in whole runs: a real repo with a real check, and only the sessions and the model are fakes. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { planOf, stepOf } from "../core/plans.ts";
import { openProblems } from "../core/problems.ts";
import type { Answer, Decision, RunEvent } from "../core/protocol.ts";
import { FALLBACK_ANSWER } from "../core/settle.ts";
import type { Problem, RunState } from "../core/state.ts";
import { writeJson } from "../io/dir.ts";
import { draft, stopAt } from "./host.ts";
import { aRun, commit, git, makeTmp, until, write } from "./repo.ts";
import { aCheck, LONG_MS, type Play, type Sim, simulate, type SimModel, type Simulated } from "./sim.ts";

type ProblemAnswer = Extract<Answer, { kind: "problem" }>;

/** Answers the problems in turn, and after the last one as usual. */
function resolved(...answers: (Pick<ProblemAnswer, "do"> & Partial<ProblemAnswer>)[]): SimModel["answer"] {
	const left = [...answers];
	return (d) => {
		const next = d.kind === "problem" ? left.shift() : undefined;
		return next && { kind: "problem", why: "w", ...next };
	};
}

/** Between the event that opened a problem of this plan and its answer no work of the plan began. */
function heldOnly(events: RunEvent[], plan: number): void {
	let state = aRun("/r", { setup: null, baseline: null, plans: [] }); // as `simulate` starts, but for the paths
	let opened = false;
	for (const event of events) {
		const held = openProblems(state).some((p) => p.plan === plan);
		opened ||= held;
		if (held && event.type === "intended" && "plan" in event.work)
			assert.notEqual(event.work.plan, plan, `plan ${plan} is held, and this began: ${JSON.stringify(event.work)}`);
		state = apply(state, event);
	}
	assert.ok(opened, `plan ${plan} had no problem`);
}

const resolutions = (run: RunState) => run.problems!.map((p) => p.resolution?.do ?? null);

const cannotRun: { name: string; run: Partial<Simulated>; what: RegExp; before?: (state: RunState) => void }[] = [
	{ name: "an install that fails", run: { install: "false" }, what: /^the install command failed/ },
	{
		name: "a check whose skill is not there",
		run: { checks: [{ name: "look", source: "AGENTS.md", at: ["plan"], prompt: "/skill:nope", paths: [] }], skills: [] },
		what: /^the check look cannot run: there is no skill nope here$/,
	},
	{
		name: "an integration worktree that is gone",
		run: {},
		what: /working directory does not exist/,
		before: (state) => fs.rmSync(state.integration_worktree, { recursive: true }),
	},
	{
		// Before the run undoes what a check left, it copies it, and nobody can read this file.
		name: "work that throws",
		run: { checks: [aCheck({ command: "echo s > secret.txt; chmod 0 secret.txt" })] },
		what: /^EACCES: .*secret\.txt/,
	},
];
for (const { name, run: x, what, before } of cannotRun)
	test(`${name} is a problem of the baseline, and the run halts only by the answer`, async (t) => {
		const answer = resolved({ do: "halt", why: "the owner has to look" });
		const { run, sim } = await simulate(t, {
			plans: [draft("a")],
			...x,
			answer: (d, state) => {
				if (d.kind === "setup") before?.(state);
				return answer(d, state);
			},
		});
		assert.deepEqual(run.problems!.map((p) => [p.kind, p.plan, p.resolution!.do]), [["baseline", null, "halt"]]);
		assert.match(run.problems![0].what, what);
		assert.deepEqual([run.halt!.why, run.halt!.evidence, run.plans.length, sim.opened], ["problem", "the owner has to look", 0, []]);
	});

test("a check that is red in the baseline is asked about; accepted, the run goes on with it", async (t) => {
	const { run } = await simulate(t, { plans: [draft("a")], checks: [aCheck({ command: "false" })], answer: resolved({ do: "accept" }) });
	assert.match(run.problems![0].what, /^red in the baseline: health\n/);
	assert.deepEqual([resolutions(run), run.plans[0].status], [["accept"], "merged"]);
});

test("a check whose command does not exist is red in the baseline with exit 127, and accepted the run goes on", async (t) => {
	const { run } = await simulate(t, { plans: [draft("a")], checks: [aCheck({ command: "no-such-command" })], answer: resolved({ do: "accept" }) });
	assert.match(run.problems![0].what, /^red in the baseline: health\n- `health`: `no-such-command`, exit 127, log /);
	assert.deepEqual([resolutions(run), run.plans[0].status], [["accept"], "merged"]);
});

test("an install that keeps failing is done again 3 times, then only halt is taken", async (t) => {
	const again = { do: "again" } as const;
	const { run } = await simulate(t, { plans: [draft("a")], install: "false", answer: resolved(again, again, again, again, { do: "halt" }) });
	assert.deepEqual(resolutions(run), ["again", "again", "again", "halt"]); // the fourth `again` was refused
});

test("a problem that nobody answers halts the run, and nothing is thrown away", async (t) => {
	const { run, events } = await simulate(t, { plans: [draft("a")], install: "false", answer: (d) => (d.kind === "problem" ? "none" : undefined) });
	assert.deepEqual(events.filter((e) => e.type === "fell_back").map((e) => e.decision), [{ kind: "problem", id: "P1" }]);
	assert.deepEqual([resolutions(run), run.halt!.why], [["halt"], "problem"]);
	assert.match(run.problems![0].what, /^the install command failed/);
});

test("a split that nobody answers halts the run; after a ruling it is asked again", async (t) => {
	const { run, events, shown } = await simulate(t, {
		plans: [draft("a")],
		answer: (d, state) => (d.kind === "split" && !state.resumed.length ? "none" : undefined),
		then: [{ do: "rule", ruling: "Split it now." }],
	});
	assert.deepEqual(events.filter((e) => e.type === "fell_back").map((e) => e.decision), [{ kind: "split" }]);
	assert.match(shown[0], /^# demo: halted\n/);
	assert.deepEqual([run.halt, run.plans.map((p) => p.status)], [null, ["merged"]]);
});

test("a question that nobody answers: the step reports blocked, and that is a problem", async (t) => {
	const { run } = await simulate(t, {
		plans: [draft("a")],
		play: async (step, _, sim) =>
			step === "p1-execute" && (await sim.ask(step, "A or B?")) === FALLBACK_ANSWER ? { status: "blocked", summary: "A or B?" } : {},
		answer: (d) => (d.kind === "answer" ? "none" : undefined),
	});
	assert.equal(run.questions[0].answer, "No answer came to your question. Report `blocked`, with the question in your summary.");
	const [problem] = run.problems!;
	assert.deepEqual([problem.kind, problem.step, problem.what], ["step", "p1-execute", "p1-execute blocked: A or B?"]);
});

/** The case is a problem of plan 1, in a run that has a plan `b` beside it. Dropped, only plan 1 ends. */
function rowTest(name: string, x: Partial<Simulated>, { kind, what, also }: {
	kind: Problem["kind"]; what: RegExp; also?: (ended: Awaited<ReturnType<typeof simulate>>) => void;
}): void {
	test(`${name}: a problem that holds only its plan`, async (t) => {
		const ended = await simulate(t, {
			plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], lanes: 2, answer: resolved({ do: "drop" }), ...x,
		});
		const { run, events } = ended;
		const [problem] = run.problems!;
		assert.deepEqual([problem.kind, problem.plan], [kind, 1]);
		assert.match(problem.what, what);
		assert.deepEqual(run.plans.map((p) => p.status), ["blocked", "merged"]);
		heldOnly(events, 1);
		also?.(ended);
	});
}

const worktreeOf = (sim: Sim, step: string) => stepOf(sim.run, step)!.plan!.worktree!;
/** What the steps leave in their worktree, by the step's name. Their commit takes it along. */
const leaving = (files: Record<string, Record<string, string>>): Sim["play"] => (step, _, sim) => {
	if (files[step]) write(worktreeOf(sim, step), files[step]);
	return {};
};
/** Its commit is there, and a file beside it that is in no commit. A fake session commits everything, so this writes the report itself. */
const leavesAFile: Sim["play"] = (step, _, sim) => {
	if (step !== "p1-execute") return {};
	const hash = commit(worktreeOf(sim, step), { [`${step}.txt`]: "" }, step);
	write(worktreeOf(sim, step), { "left.txt": "" });
	writeJson(sim.dir.step(step).report, {
		step, status: "done", summary: "", commits: [hash], decisions: [], manual_checks: [], notes: "",
	});
	return "gone";
};

rowTest(
	"red before the first step of a split plan",
	{ checks: [aCheck({ command: 'case "$PWD" in *demo-1-a) exit 1;; esac', fresh: true })] },
	{ kind: "checks", what: /^red before its first step: health\n/ },
);
rowTest("red before the merge", { play: leaving({ "p1-execute": { "health.txt": "bad\n" } }) }, { kind: "checks", what: /^red before its merge: health\n/ });
rowTest("checks that could not be done", { play: leavesAFile }, { kind: "checks", what: /^red before its merge: health; the checks could not be done: / });

rowTest(
	"a plan whose install fails",
	{ install: 'case "$PWD" in *demo-1-a) exit 1;; esac' },
	{ kind: "start", what: /^the install command failed/ },
);

const dropped = resolved({ do: "drop" });
/** A branch of plan 1 with one commit is there before the plans are. */
const earlierAttempt: SimModel["answer"] = (d, state) => {
	if (d.kind === "split") {
		const own = git(state.main_checkout, "commit-tree", "-p", "demo", "-m", "earlier", "demo^{tree}");
		git(state.main_checkout, "branch", "demo-1-a", own);
	}
	return dropped(d, state);
};
rowTest("a plan whose branch has commits of an earlier attempt", { answer: earlierAttempt }, {
	kind: "start",
	what: /commit of an earlier attempt/,
	also: ({ run, repo }) => {
		assert.equal(run.halt, null);
		assert.equal(git(repo, "log", "-1", "--format=%s", "demo-1-a"), "earlier");
	},
});

/** The merge of plan 1 cannot be done, because the integration worktree is on another branch, until a problem is answered. */
function onAnotherBranch(...answers: Parameters<typeof resolved>): Partial<Simulated> {
	const answer = resolved(...answers);
	return {
		play: (step, _, sim) => {
			if (step === "p1-review1") git(sim.run.integration_worktree, "switch", "-q", "-c", "elsewhere");
			return {};
		},
		answer: (d, state) => {
			if (d.kind === "problem") git(state.integration_worktree, "switch", "-q", "demo");
			return answer(d, state);
		},
	};
}
rowTest("a merge that fails", onAnotherBranch({ do: "drop" }), { kind: "merge", what: /is on .*, not on demo/ });

test("a merge that fails and is done again merges", async (t) => {
	const { run } = await simulate(t, { plans: [draft("a")], ...onAnotherBranch({ do: "again" }) });
	assert.deepEqual([resolutions(run), run.problems![0].kind, planOf(run, 1).status], [["again"], "merge", "merged"]);
	assert.deepEqual(planOf(run, 1).steps.map((s) => s.name), ["p1-plan", "p1-execute", "p1-review1"]);
});

test("a check that is red once before the merge: done again, the plan merges", async (t) => {
	const flag = path.join(makeTmp(t), "flag");
	const { run } = await simulate(t, {
		plans: [draft("a")],
		checks: [aCheck({ command: `if [ -f p1-execute.txt ] && [ ! -f '${flag}' ]; then touch '${flag}'; exit 1; fi` })],
		answer: resolved({ do: "again" }),
	});
	assert.deepEqual([resolutions(run), planOf(run, 1).status], [["again"], "merged"]);
	assert.deepEqual(planOf(run, 1).steps.map((s) => s.name), ["p1-plan", "p1-execute", "p1-review1"]);
});

test("the host stops while the repair's session opens: the next host goes on, with one repair and one question", async (t) => {
	const { run, sim, dir } = await simulate(t, {
		plans: [draft("a")],
		play: leaving({ "p1-execute": { "health.txt": "bad\n" }, "p1-repair": { "health.txt": "good\n" } }),
		answer: resolved({ do: "repair", instructions: "Write good." }),
		stop_in: "p1-repair",
	});
	assert.deepEqual(planOf(run, 1).steps.map((s) => s.name), ["p1-plan", "p1-execute", "p1-review1", "p1-repair"]);
	assert.deepEqual([planOf(run, 1).status, resolutions(run)], ["merged", ["repair"]]);
	assert.equal(sim.opened.filter((step) => step === "p1-repair").length, 1);
	assert.match(fs.readFileSync(dir.step("p1-repair").launch, "utf8"), /Write good\./);
});

const undone: { name: string; step: string; play: Play; what: RegExp }[] = [
	{ name: "a step that reports blocked", step: "p1-execute", play: { status: "blocked", summary: "no token" }, what: /^p1-execute blocked: no token$/ },
	{ name: "a step that reports failed", step: "p1-execute", play: { status: "failed", summary: "no token" }, what: /^p1-execute failed: no token$/ },
	{ name: "a step whose session dies each time", step: "p1-execute", play: "gone", what: /^p1-execute failed: / },
	{ name: "a planner that names no plan file", step: "p1-plan", play: { plan_path: undefined }, what: /^p1-plan names no plan file$/ },
	{ name: "a review that does not say what it found", step: "p1-review1", play: { findings: undefined }, what: /^p1-review1 does not say what it found$/ },
	{
		name: "a stop that is no stop point of the spec", step: "p1-execute", play: stopAt("x", false),
		what: /^p1-execute stopped: x: seen\. No stop point of the spec: it is not$/,
	},
];
for (const { name, step, play, what } of undone)
	rowTest(name, { play: (played) => (played === step ? play : {}) }, {
		kind: "step", what, also: ({ run }) => assert.equal(run.problems![0].step, step),
	});

/** `p1-execute` fails the first time. */
const failsOnce: Sim["play"] = (step) => (step === "p1-execute" ? { status: "failed", summary: "no token" } : {});
const summed = (run: RunState) => run.problems!.map((p) => [p.id, p.resolution?.do, p.reopens]);

test("a ruling after a halt: the step is done again, and the run completes", async (t) => {
	const { run, shown } = await simulate(t, {
		plans: [draft("a")], play: failsOnce, answer: resolved({ do: "halt" }, { do: "again" }),
		then: [{ do: "rule", ruling: "The token is there now." }],
	});
	assert.match(shown[0], /^# demo: halted\n/);
	assert.deepEqual([run.halt, planOf(run, 1).status], [null, "merged"]);
	assert.deepEqual(summed(run), [["P1", "halt", undefined], ["P2", "again", "P1"]]);
});

test("a ruling after a drop: the dropped plan and what was skipped for it are built", async (t) => {
	const { run, events } = await simulate(t, {
		plans: [draft("a"), draft("b", { depends_on: [1] })], play: failsOnce, answer: resolved({ do: "drop" }, { do: "again" }),
		then: [{ do: "rule", ruling: "The token is there now." }],
	});
	assert.deepEqual([run.halt, run.plans.map((p) => p.status)], [null, ["merged", "merged"]]);
	assert.deepEqual(summed(run), [["P1", "drop", undefined], ["P2", "again", "P1"]]);
	heldOnly(events, 1);
});

const health = (command: string) => ({ name: "health", source: "AGENTS.md", command });

test("a setup change before the baseline is done again: the new command runs, and the run completes", async (t) => {
	const setup = { checks: [health("sh check.sh")] };
	const { run } = await simulate(t, {
		plans: [draft("a")],
		checks: [aCheck({ command: "no-such-command" })],
		answer: resolved({ do: "again", why: "the command had a typo", setup }),
	});
	assert.match(run.problems[0].what, /^red in the baseline: health\n- `health`: `no-such-command`, exit 127, log `[^`\n]+`$/);
	assert.deepEqual([resolutions(run), run.baseline!.results.map((r) => r.ok), run.plans[0].status], [["again"], [true], "merged"]);
	assert.deepEqual(run.setup_changes.map((c) => [c.problem, c.why, c.patch]), [["P1", "the command had a typo", setup]]);
});

test("a ruling with a setup change after a halt: the run goes on with the new command and completes", async (t) => {
	const { run, shown, report } = await simulate(t, {
		plans: [draft("a")],
		checks: [aCheck({ command: "no-such-command" })],
		answer: resolved({ do: "halt", why: "the command is wrong" }, { do: "again" }),
		then: [{ do: "rule", ruling: "Use the script.", setup: { checks: [health("sh check.sh")] } }],
	});
	assert.match(shown[0], /^# demo: halted\n/);
	assert.deepEqual([run.halt, planOf(run, 1).status], [null, "merged"]);
	assert.deepEqual(summed(run), [["P1", "halt", undefined], ["P2", "again", "P1"]]);
	assert.deepEqual(run.setup_changes.map((c) => [c.problem, c.why]), [[null, "Use the script."]]);
	assert.match(report, /^# demo: complete\n/);
});

test("a setup change after the baseline: the changed check has no baseline result, and red it is a problem", async (t) => {
	const { run, events } = await simulate(t, {
		plans: [draft("a")],
		checks: [aCheck({ command: "false" })],
		play: failsOnce,
		answer: resolved({ do: "accept" }, { do: "again", setup: { checks: [health("false; exit 3")] } }, { do: "again", setup: { checks: [health("sh check.sh")] } }),
	});
	assert.deepEqual(run.problems.map((p) => [p.kind, p.resolution!.do]), [["baseline", "accept"], ["step", "again"], ["checks", "again"]]);
	assert.match(run.problems[2].what, /^red before its merge: health\n- `health`: `false; exit 3`, exit 3, log `[^`\n]+`$/);
	const compared = events.flatMap((e): Decision[] => (e.type === "decided" && e.decision.kind === "compare" ? [e.decision] : []));
	assert.deepEqual(compared, [{ kind: "compare", plan: 1, run: 1, check: "health" }]);
	assert.deepEqual([run.baseline!.results, planOf(run, 1).status], [[], "merged"]);
});

test("a setup change while another plan's checks run: it does not merge on their result, and they run again with the new command", async (t) => {
	const flag = path.join(makeTmp(t), "changed");
	const slow = `if [ -f p2-execute.txt ]; then while [ ! -f '${flag}' ]; do sleep 0.05; done; fi`; // green, once the setup has changed
	const { run, events } = await simulate(t, {
		plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })],
		lanes: 2,
		checks: [aCheck({ command: slow })],
		play: async (step, _, sim) => {
			if (step === "p1-execute-2") write(path.dirname(flag), { changed: "" });
			if (step !== "p1-execute") return {};
			await until(() => sim.run.doing.some(({ work }) => "stage" in work && work.plan === 2 && work.stage === "merge"), "the checks of plan 2", LONG_MS);
			return { status: "failed", summary: "no token" };
		},
		answer: resolved({ do: "again", setup: { checks: [health("sh check.sh")] } }),
	});
	const runs = planOf(run, 2).check_runs.filter((r) => r.stage === "merge");
	assert.deepEqual(runs.map((r) => r.results.map(({ command, ok }) => [command, ok])), [[[slow, true]], [["sh check.sh", true]]]);
	const merged = events.findIndex((e) => e.type === "intended" && e.work.do === "merge" && e.work.plan === 2);
	const checked = events.findLastIndex((e) => e.type === "checked" && e.plan === 2);
	assert.ok(checked < merged);
	assert.deepEqual([resolutions(run), run.plans.map((p) => p.status)], [["again"], ["merged", "merged"]]);
});
