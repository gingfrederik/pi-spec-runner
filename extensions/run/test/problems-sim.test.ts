/** Problems in whole runs: a real repo with a real check, and only the sessions and the model are fakes. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { openProblems } from "../core/problems.ts";
import type { Answer, RunEvent } from "../core/protocol.ts";
import type { RunState } from "../core/state.ts";
import { draft } from "./host.ts";
import { aRun } from "./repo.ts";
import { aCheck, simulate, type SimModel, type Simulated } from "./sim.ts";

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
