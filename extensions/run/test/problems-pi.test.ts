/** Problems of a run whose orchestrator, and the session of a repair, are a real Pi with the scripted model. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newPlan } from "../core/plans.ts";
import type { RunState, Step, StepReport } from "../core/state.ts";
import { readIntact, type RunDir } from "../io/dir.ts";
import { openPlan } from "../io/git.ts";
import type { StepProcess } from "../io/launch.ts";
import { tmuxTarget } from "../io/mux.ts";
import { FAUX_FLAGS, runOrchestrator, type Say, skip } from "./pi.ts";
import { aDraft, commit, git, until } from "./repo.ts";
import { aCheck, LONG_MS } from "./sim.ts";

const AT = "2026-01-01T00:00:00Z";
const HANG: Say = { hang: "until aborted" };
const resolve = (answer: Record<string, unknown>): Say => [["run_resolve", answer]];
const finish: Say = [["run_finish", { opening: "Done.", key_choices: [] }]];
/** The `setup` of an answer or a ruling: the check gets a command that is green, and keeps its limit, which is not the default. */
const usable = { checks: [{ name: "health", source: "AGENTS.md", command: "true", timeout_min: 1 }] };
/** What the sessions of the steps say, a script of their own. What they were asked is next to it. */
const stepsAnswers = (dir: RunDir) => path.join(dir.root, "steps-answers.json");
/** What the audit's session says: it writes its file outside the worktree, and reports no gap. */
function audits(dir: RunDir): Say[] {
	const audit_file = path.join(dir.step("audit1").root, "audit.md");
	return [
		[["bash", { command: `mkdir -p '${path.dirname(audit_file)}' && echo none > '${audit_file}'` }]],
		[["report_step", aDraft({ audit_file, gaps: [] })]],
	];
}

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
		check_runs: [{ stage: "start", results: [], prompts: [], compared: [], changes: 0, after: null }],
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

test("a check whose command does not exist: again with another command, and the run completes", { skip }, async (t) => {
	const o = await runOrchestrator(t, {
		says: [resolve({ do: "again", why: "the command had a typo", setup: usable }), finish, HANG],
		prepare: (run, dir) => atMerge(run, dir, "no-such-command", audits(dir)),
	});
	const { run, seen } = await o.until(({ run }) => run.ended !== null, "the end of the run");
	assert.match(seen[0], /`no-such-command`, exit 127, log /);
	assert.deepEqual(run.problems.map((p) => [p.kind, p.resolution?.do]), [["checks", "again"]]);
	assert.deepEqual(run.setup!.checks.map((c) => "command" in c && c.command), ["true"]);
	assert.deepEqual(
		run.plans[0].check_runs.slice(1).map((r) => [r.stage, r.results.map(({ command, ending }) => [command, ending])]),
		[["merge", [["no-such-command", "exit 127"]]], ["merge", [["true", "exit 0"]]]],
	);
	const report = fs.readFileSync(o.dir.report, "utf8");
	assert.ok(report.startsWith("# demo: complete\n"), report);
	assert.match(report, /\n## Setup changes\n\n- .*P1: Check `health`: `true` — Reason: the command had a typo\n/);
});

test("halt, the report, a ruling with another command: the run completes", { skip }, async (t) => {
	const ruling = "Use `true` as the check.";
	const o = await runOrchestrator(t, {
		says: [
			resolve({ do: "halt", why: "The command of the check is wrong." }),
			finish,
			[["run_rule", { ruling, choices: [], setup: usable }]],
			"The run goes on.",
			resolve({ do: "again", why: "the owner changed the command" }),
			finish,
			HANG,
		],
		prepare: (run, dir) => atMerge(run, dir, "exit 1", audits(dir)),
	});
	const report = () => fs.readFileSync(o.dir.report, "utf8");
	const halted = await o.until(({ run }) => run.ended !== null, "the end of the run");
	assert.ok(report().startsWith("# demo: halted\n"), report());
	assert.equal(halted.run.halt?.why, "problem");
	await o.shows("Run files"); // the report's last line: Pi shows it when the turn is over

	await o.mux.send(o.handle, "Use true as the check.");
	const { run, seen } = await o.until(({ run }) => run.resumed.length === 1 && run.ended !== null, "the end after the ruling");
	assert.equal(seen[2], "Use true as the check.");
	assert.deepEqual(run.problems.map((p) => [p.id, p.resolution?.do, p.reopens]), [["P1", "halt", undefined], ["P2", "again", "P1"]]);
	assert.deepEqual([run.halt, run.plans[0].status], [null, "merged"]);
	assert.deepEqual(run.setup_changes.map(({ problem, why, patch }) => [problem, why, patch]), [[null, ruling, usable]]);
	assert.ok(report().startsWith("# demo: complete\n"), report());
	assert.match(report(), /\n## Setup changes\n\n- [^,\n]* UTC: Check `health`: `true` — Reason: Use `true` as the check\.\n/); // no problem's id: the owner's word
});

test("the log window opens once, and shows the baseline's output while the baseline runs", { skip }, async (t) => {
	let flag = "";
	const o = await runOrchestrator(t, {
		says: [HANG, HANG],
		prepare(run, dir) {
			flag = path.join(dir.root, "go-on"); // the check waits for it, so that the test sees it run
			run.setup = {
				install_command: null,
				checks: [aCheck({ command: `echo said-in-the-baseline; until [ -e '${flag}' ]; do sleep 0.1; done` })],
				env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
				lane_env: [{}], max_lanes: 1, pi_flags: FAUX_FLAGS,
			};
		},
	});
	const record = () => readIntact<StepProcess>(o.dir.log.process);
	const windows = () => spawnSync("tmux", [...o.tmux, "list-windows", "-t", tmuxTarget("demo"), "-F", "#{window_name}"]).stdout.toString().trim().split("\n");
	await until(() => record() !== null, "the record of the log window", LONG_MS);
	const { handle, pid } = record()!;
	await until(async () => (await o.mux.tail(handle)).includes("[baseline health] said-in-the-baseline"), "the baseline's output in the log window", LONG_MS);
	assert.equal(o.look().run.baseline, null); // it still runs
	await o.shows("baseline · health: "); // the widget
	await o.shows("The run's session is open"); // the line in the conversation
	assert.deepEqual(windows(), ["log"]);

	fs.writeFileSync(flag, "");
	await o.until(({ run, seen }) => run.baseline !== null && seen.length >= 1, "the end of the baseline, and the question about the split");
	assert.match(fs.readFileSync(o.dir.activity, "utf8"), /\n\[baseline health\] === green, \d+ s\n\[baseline\] === green, \d+ s\n/);

	// The next host on the run finds the window there.
	const first = o.look().owner!.pid;
	await o.reopen();
	await o.until(({ owner, seen }) => owner !== null && owner.pid !== first && seen.length >= 2, "the next host, and its question");
	await new Promise((resolve) => setTimeout(resolve, 1000)); // a second window would have opened by now
	assert.deepEqual([windows(), record()!.handle, record()!.pid], [["log"], handle, pid]);
});
