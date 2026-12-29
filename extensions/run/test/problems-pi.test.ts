/** Problems of a run whose orchestrator, and the session of a repair, are a real Pi with the scripted model. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newPlan } from "../core/plans.ts";
import type { RunState, Step, StepReport } from "../core/state.ts";
import type { RunDir } from "../io/dir.ts";
import { openPlan } from "../io/git.ts";
import { FAUX_FLAGS, runOrchestrator, type Say, skip } from "./pi.ts";
import { aDraft, commit, git } from "./repo.ts";
import { aCheck } from "./sim.ts";

const AT = "2026-01-01T00:00:00Z";
const HANG: Say = { hang: "until aborted" };
const resolve = (answer: Record<string, string>): Say => [["run_resolve", answer]];
/** What the sessions of the steps say, a script of their own. What they were asked is next to it. */
const stepsAnswers = (dir: RunDir) => path.join(dir.root, "steps-answers.json");

/** For `prepare`: plan 1 is built and reviewed, and the next work is the checks before its merge. */
function atMerge(run: RunState, dir: RunDir, command: string, steps_say: Say[]): void {
	fs.writeFileSync(stepsAnswers(dir), JSON.stringify(steps_say));
	run.setup = {
		install_command: null,
		checks: [aCheck({ command })],
		env: {
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			// A step's session takes over the variables of the orchestrator's Pi: without this it would answer from that one's script.
			FAUX_ANSWERS: stepsAnswers(dir),
			// No folder of its own: the orchestrator's value wins (`launchOf` in host/host.ts). Only FAUX_ANSWERS separates the two scripts.
			PI_CODING_AGENT_DIR: path.join(dir.root, "steps-agent"),
		},
		lane_env: [{}],
		max_lanes: 1,
		pi_flags: FAUX_FLAGS,
	};
	run.baseline = { results: [], at: AT };

	const plan = newPlan(1, "split", { slug: "a", scope: "a", depends_on: [], paths: ["."], stop_point: null });
	const opened = openPlan(run, plan);
	if ("leftover" in opened) throw new Error(opened.leftover);
	const head = commit(opened.worktree, { "own.txt": "x" });
	const plan_path = dir.plan(1);
	const ended = (kind: Step["kind"], round: number | null, x: Partial<StepReport> = {}): Step => {
		const name = `p1-${kind}${round ?? ""}`;
		return {
			name, kind, round, check: null, session_id: name, handle: null, started: AT, opened: AT, ended: AT,
			launch_failures: 0, reopened: 0, report: { step: name, ...aDraft(x) }, ruling: null,
		};
	};
	run.plans = [{
		...plan, ...opened, status: "running", lane: 0, plan_path, executor: "executing-plans",
		steps: [ended("plan", null, { plan_path }), ended("execute", null, { commits: [head] }), ended("review", 1, { findings: [], head })],
		check_runs: [{ stage: "start", results: [], prompts: [], compared: [], after: null }],
	}];
}

test("red before a merge: again, and the plan merges", { skip }, async (t) => {
	const o = await runOrchestrator(t, {
		says: [resolve({ do: "again", why: "the machine was busy" }), HANG],
		prepare(run, dir) {
			const flag = path.join(dir.root, "ran-once"); // outside the worktree, where the run would put it back
			atMerge(run, dir, `test -e '${flag}' || { touch '${flag}'; exit 1; }`, []);
		},
	});
	const { run, seen } = await o.until(({ run }) => run.plans[0].status === "merged", "the merge of plan 1");
	assert.ok(seen[0].startsWith("Decision: problem. Answer with `run_resolve`."), seen[0]);
	assert.deepEqual(run.problems!.map((p) => [p.kind, p.plan, p.resolution?.do]), [["checks", 1, "again"]]);
	assert.deepEqual(run.plans[0].check_runs.slice(1).map((r) => [r.stage, r.results.map(({ ok }) => ok)]), [["merge", [false]], ["merge", [true]]]);
	assert.ok(!run.plans[0].steps.some((s) => s.kind === "repair"));
});

test("red again: a repair's session mends it, and the plan merges", { skip }, async (t) => {
	const instructions = "Add fixed.txt and commit it.";
	const o = await runOrchestrator(t, {
		says: [
			resolve({ do: "again", why: "the machine was busy" }),
			resolve({ do: "repair", why: "the file is missing", instructions }),
			HANG,
		],
		prepare: (run, dir) =>
			atMerge(run, dir, "test -e fixed.txt", [
				[["bash", { command: "touch fixed.txt && git add fixed.txt && git commit -qm fixed" }]],
				[["report_step", aDraft()]],
			]),
	});
	const { run } = await o.until(({ run }) => run.plans[0].status === "merged", "the merge of plan 1");
	assert.deepEqual(run.problems!.map((p) => p.resolution?.do), ["again", "repair"]);
	assert.equal(run.plans[0].steps.find((s) => s.name === "p1-repair")?.problem, "P2");
	const [asked] = fs.readFileSync(`${stepsAnswers(o.dir)}.seen`, "utf8").split("\n");
	assert.ok(asked.includes(instructions), asked);
	git(run.main_checkout, "show", "demo:fixed.txt"); // throws when it is not there
});
