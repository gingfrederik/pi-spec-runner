/** Does the work of a run on its repo, and returns the event that says how it went. */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { type FillReport, fillWorktree, isLockFileName, NO_PARENT } from "../../worktree/fill.ts";
import { branchExists } from "../../worktree/git.ts";
import { placeName } from "../core/activity.ts";
import { openDelivery } from "../core/after.ts";
import { allCommands, askedAt, isPrompt } from "../core/checks.ts";
import { planOf } from "../core/plans.ts";
import type { At, Launch, RunEvent, Work } from "../core/protocol.ts";
import { type CommandCheck, deliveryTarget, type PromptCheck, type RunState, type Setup } from "../core/state.ts";
import type { Activity, Shown } from "./activity.ts";
import { type Place, runBaseline, runChecks, touched } from "./checks.ts";
import { endLeftovers, runCommand } from "./command.ts";
import { type RunDir, writeAtomic } from "./dir.ts";
import { branchOf, branchRef, changedFiles, git, leftByGit, mergePlan, notCommitted, openPlan, removePlan, tipOf } from "./git.ts";
import { cleanUp, mergeMain, syncMain } from "./integrate.ts";
import { laneEnv } from "./launch.ts";
import { treeOf, undoneIn } from "./tree.ts";

export type WithoutTime<T> = T extends unknown ? Omit<T, "at"> : never;
type Result =
	| "baseline_done" | "baseline_failed" | "plan_started" | "start_failed" | "checked" | "merged" | "merge_failed"
	| "synced" | "sync_conflict" | "delivered" | "refused";

export type RepoWork = Exclude<Work, Launch | { do: "write_report" }>;
export type WorkEvent = WithoutTime<Extract<RunEvent, { type: Result }>>;
export type WorkContext = {
	run: RunState;
	dir: RunDir;
	skills?: () => string[]; // the names of the skills this Pi has; left out: nothing is known about them
	signal?: AbortSignal;
	warn: (text: string) => void;
	activity?: Activity; // left out: the commands are in their own logs only
};

const INSTALL_LIMIT_MIN = 60;

/**
 * The install command has nothing left to do: `fillWorktree` cloned the folder it fills, and checked
 * it. Only npm's folder is known. A flag with a value can name another one, so it does not count.
 */
export function isWarm({ lines }: FillReport, install_command: string): boolean {
	if (!/^npm\s+(ci|i|install)(\s+--?[a-z][a-z-]*)*$/.test(install_command.trim())) return false;
	return (
		lines.some((line) => line.entry === "node_modules" && line.status === "cloned") &&
		lines.every(({ status, detail }) => status === "cloned" || (status === "skipped" && detail === NO_PARENT))
	);
}

/**
 * Safe to repeat after a crash. Rejects only when `signal` was aborted: then nothing is known, and
 * the work is done again.
 */
export async function doWork(work: RepoWork, at: WorkContext): Promise<WorkEvent> {
	at.signal?.throwIfAborted();
	try {
		return await perform(work, at);
	} catch (e) {
		at.signal?.throwIfAborted();
		return failed(work, (e as Error).message, at);
	} finally {
		// From the disk: a host that died or was stopped could not say it. The same text each time, because the run keeps a warning once.
		for (const folder of undoneIn(at.dir.verify)) {
			at.warn(
				`Files changed in ${path.basename(folder)} while a command of the run worked there, or a merge there was not finished. ` +
					`The run undoes such changes. If one of yours is gone, its copy is in ${folder}`,
			);
		}
	}
}

async function perform(work: RepoWork, at: WorkContext): Promise<WorkEvent> {
	const { run, signal, warn } = at;
	const setup = setupOf(run);
	switch (work.do) {
		case "baseline": {
			const place = placeOf(at, run.integration_worktree, 0, work);
			const problem = (await prepare(place, at)) ?? missingSkill(setup, at.skills?.());
			if (problem) return { type: "baseline_failed", reason: problem };
			return { type: "baseline_done", results: await runBaseline(allCommands(setup), place) };
		}
		case "start_plan": {
			const opened = openPlan(run, planOf(run, work.plan));
			if ("leftover" in opened) return { type: "start_failed", plan: work.plan, reason: opened.leftover, leftover: true };
			const problem = await prepare(placeOf(at, opened.worktree, work.lane, work), at);
			if (problem) return failed(work, problem, at);
			return { type: "plan_started", plan: work.plan, ...opened };
		}
		case "verify": {
			const { commands, prompts } = checksOf(run, work);
			const { worktree, lane, base } = whereChecked(run, work.plan);
			const start = "stage" in work && work.stage === "start";
			if (!start && commands.length + prompts.length) {
				await endLeftovers(at.dir.verify, worktree, true); // what a check of the host before has changed is nobody's work
				const files = notCommitted(worktree, typeof work.plan === "number" ? "the worktree" : "the integration worktree");
				// Not red at the end: that would bring a gap plan, which cannot clean this worktree.
				if (files && work.plan === "end") return { type: "checked", plan: "end", results: [], prompts: [], not_done: files };
				if (files) return failed(work, files, at);
			}
			const commit = start ? undefined : git(worktree, "rev-parse", "HEAD"); // before the checks: whatever comes meanwhile is not checked
			// Before the first step the diff is empty, so checks with paths stay out.
			const results = await runChecks(commands, base, placeOf(at, worktree, lane, work));
			const due = touched(prompts, worktree, base).map(({ name }) => name);
			const applies = [...results.map((r) => r.check), ...due];
			const left_out = [...commands, ...prompts].filter((c) => !applies.includes(c.name)).map(({ name, paths }) => ({ check: name, paths }));
			return { type: "checked", plan: work.plan, results, prompts: due, ...(left_out.length > 0 && { left_out }), ...(commit && { commit }) };
		}
		case "merge": {
			const plan = planOf(run, work.plan);
			const merged = await mergePlan(run, plan, { ...at, shown: shownOf(at, work) });
			if ("reason" in merged) return merged.stale ? { type: "merge_failed", plan: plan.n, ...merged } : failed(work, merged.reason, at);
			// The plan is merged: nothing below can change that.
			const stayed = removePlan(run, plan);
			if (merged.changed.some(changesInstall)) {
				// Later worktrees are cloned from this one.
				const problem = await install(placeOf(at, run.integration_worktree, 0, work), at).catch((e: Error) => {
					signal?.throwIfAborted();
					return e.message;
				});
				if (problem) warn(`after the merge of plan ${plan.n}: ${problem}`);
			}
			return { type: "merged", plan: work.plan, commit: merged.commit, leaked_plan_files: merged.leaked_plan_files, stayed };
		}
		case "sync_main": {
			const synced = await syncMain(run, { ...at, shown: shownOf(at, work) });
			if ("conflict" in synced) return { type: "sync_conflict", reason: synced.conflict };
			if ("reason" in synced) return failed(work, synced.reason, at);
			const { integration_worktree: here, base_commit } = run;
			// Since the start, not since this sync: a session can have merged, or an install failed at an earlier order.
			if (synced.moved && changedFiles(here, base_commit, "HEAD").some(changesInstall)) {
				const problem = await install(placeOf(at, here, 0, work), at);
				if (problem) return failed(work, problem, at);
			}
			return { type: "synced", moved: synced.moved };
		}
		case "merge_main": {
			const merged = mergeMain(run);
			if ("reason" in merged) return { type: "refused", ...merged };
			return { type: "delivered", commit: merged.commit, stayed: cleanUp(run) };
		}
	}
}

/** A prompt check whose skill is not there cannot run at all. Null: each one can, or nothing is known about skills. */
function missingSkill({ checks }: Setup, skills: string[] | undefined): string | null {
	for (const { name, prompt } of checks.filter(isPrompt)) {
		const skill = /^\/skill:(\S+)/.exec(prompt)?.[1];
		if (skill && skills && !skills.includes(skill)) return `the check ${name} cannot run: there is no skill ${skill} here`;
	}
	return null;
}

/**
 * The checks that a `verify` is for (`askedAt`). Before the merge into the target branch the prompt checks looked at this
 * content already, unless that branch moved or differs from `base_commit`, or someone committed to the integration branch
 * after the last plan's merge.
 */
function checksOf(run: RunState, work: Extract<Work, { do: "verify" }>): { commands: CommandCheck[]; prompts: PromptCheck[] } {
	const setup = setupOf(run);
	if (work.plan === "main") {
		const target = deliveryTarget(run, openDelivery(run));
		const is_new =
			openDelivery(run)?.moved ||
			tipOf(run.main_checkout, run.slug) !== run.head ||
			(branchExists(run.main_checkout, target) && tipOf(run.main_checkout, target) !== run.base_commit);
		const { commands, prompts } = askedAt(setup, "main");
		return { commands, prompts: is_new ? prompts : [] };
	}
	if (work.plan === "end") return askedAt(setup, "end", run.audits.at(-1)?.every_check);
	return askedAt(setup, "stage" in work ? work.stage : "merge");
}

/** Where the checks of a `verify` run, and what their paths are compared with. */
function whereChecked(run: RunState, at: At): { worktree: string; lane: number; base: string } {
	// At the merge, compare against the open delivery's target; at the end, against `main_branch` (a refused merge can have left its commits in the integration branch, and they are not the run's).
	if (at === "main") return { worktree: run.integration_worktree, lane: 0, base: branchRef(deliveryTarget(run, openDelivery(run))) };
	if (at === "end") return { worktree: run.integration_worktree, lane: 0, base: branchRef(run.main_branch) };
	const { worktree, lane } = planOf(run, at);
	if (!worktree) throw new Error(`plan ${at} has no worktree`);
	return { worktree, lane: lane ?? 0, base: branchRef(run.slug) };
}

/** The reason, and what a killed git left that may be behind it. */
function withLeftovers(run: RunState, branch: string, reason: string): string {
	return [reason, ...leftByGit(run, branch)].join("\n");
}

/** The event of a work that did not succeed. */
function failed(work: RepoWork, reason: string, { run, dir }: WorkContext): WorkEvent {
	const branch = (plan: number) => branchOf(run.slug, planOf(run, plan));
	switch (work.do) {
		case "baseline": return { type: "baseline_failed", reason };
		case "start_plan": return { type: "start_failed", plan: work.plan, reason: withLeftovers(run, branch(work.plan), reason), leftover: false };
		case "merge": return { type: "merge_failed", plan: work.plan, reason: withLeftovers(run, branch(work.plan), reason) };
		case "sync_main": return { type: "refused", reason: withLeftovers(run, run.slug, reason) };
		case "merge_main": return { type: "refused", reason };
		case "verify": {
			if (work.plan === "main") return { type: "refused", reason };
			// Every check is red: one without a result would count as one that does not apply, and the plan would merge.
			const log = path.join(dir.verify, `error-${shortId()}.log`);
			writeAtomic(log, `the checks could not be done: ${reason}\n`);
			const { commands, prompts } = checksOf(run, work);
			const results = [...commands, ...prompts].map(({ name }) => ({ check: name, ok: false, timed_out: false, ending: "", log }));
			return { type: "checked", plan: work.plan, results, prompts: prompts.map(({ name }) => name), not_done: reason };
		}
	}
}

/** Fills a worktree with what its commands need. Returns what went wrong. */
async function prepare(place: Place, at: WorkContext): Promise<string | null> {
	await endLeftovers(place.dir.verify, place.worktree, place.put_back);
	const filled = await fillWorktree(at.run.main_checkout, place.worktree, { signal: at.signal });
	at.signal?.throwIfAborted();
	const { install_command } = setupOf(at.run);
	return install_command && isWarm(filled, install_command) ? null : install(place, at);
}

/** Runs the install command, if there is one. What it changes in a clean worktree is put back; ignored folders stay. */
async function install({ dir, worktree, env, signal, shown }: Place, { run }: WorkContext): Promise<string | null> {
	const { install_command } = setupOf(run);
	if (!install_command) return null;
	const log = path.join(dir.verify, `install-${shortId()}.log`);
	const put_back = treeOf(worktree) !== null;
	const { ok, ending, tail } = await runCommand(install_command, {
		cwd: worktree, env, log, limit_min: INSTALL_LIMIT_MIN, put_back, signal,
		shown: shown && { ...shown, name: "install" },
	});
	return ok ? null : `the install command failed (${ending}): ${install_command}\n${tail}\nlog: ${log}`;
}

/** A merge of this file changes what the install command does. */
function changesInstall(file: string): boolean {
	return isLockFileName(path.posix.basename(file)) || path.posix.dirname(file).split("/").includes("patches");
}

function placeOf(at: WorkContext, worktree: string, lane: number, work: RepoWork): Place {
	const { run, dir, signal } = at;
	return { dir, worktree, env: laneEnv(run.setup, lane), put_back: true, signal, shown: shownOf(at, work) };
}

/** Where the work's commands tell the activity log what they do. */
function shownOf({ activity }: WorkContext, work: RepoWork): Shown | undefined {
	return activity && { activity, at: placeName(work) };
}

function setupOf({ setup }: RunState): Setup {
	if (!setup) throw new Error("the run has no setup yet");
	return setup;
}

const shortId = () => randomUUID().slice(0, 8);
