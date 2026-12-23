/** The branches and worktrees of a run, and the merge of a plan. */
import fs from "node:fs";
import path from "node:path";
import { branchExists, ensureWorktree, runGit, WORKTREES_DIR } from "../../worktree/git.ts";
import type { Plan, RunInfo, RunState } from "../core/state.ts";
import { type RunDir, writeAtomic } from "./dir.ts";

type PlanId = Pick<Plan, "n" | "slug">;

/** A tag can have a branch's name, and git takes the tag. */
export const branchRef = (branch: string) => `refs/heads/${branch}`;

const git = (cwd: string, ...args: string[]) => runGit(["-C", cwd, ...args]).trim();

/** For commands that answer with their exit code. */
function gitSays(cwd: string, ...args: string[]): boolean {
	try {
		git(cwd, ...args);
		return true;
	} catch {
		return false;
	}
}

export function mainBranch(main_checkout: string): string {
	const remote = "refs/remotes/origin/";
	if (gitSays(main_checkout, "symbolic-ref", "-q", `${remote}HEAD`)) {
		return git(main_checkout, "symbolic-ref", `${remote}HEAD`).slice(remote.length);
	}
	return branchExists(main_checkout, "main") ? "main" : "master";
}

/**
 * Has git ignore `.worktrees/` by a file that is not committed. It has to come before every worktree
 * function: `ensureIgnored` there would commit a `.gitignore` to the main branch.
 */
export function excludeWorktrees(main_checkout: string): void {
	const folder = `${WORKTREES_DIR}/`;
	const ignored = () => gitSays(main_checkout, "check-ignore", "-q", "--", folder);
	if (ignored()) return;
	const file = path.join(git(main_checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "exclude");
	const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
	writeAtomic(file, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${folder}\n`);
	if (ignored()) return;
	writeAtomic(file, before);
	throw new Error(`a .gitignore in ${main_checkout} takes ${folder} out of the ignored files; remove that line`);
}

/** The integration branch and its worktree. A branch that exists is used as it is. */
export function openIntegration(main_checkout: string, slug: string, main_branch: string): Pick<RunInfo, "integration_worktree" | "base_commit"> {
	excludeWorktrees(main_checkout);
	const { root, baseSha } = ensureWorktree(main_checkout, slug, branchRef(main_branch));
	return { integration_worktree: root, base_commit: baseSha };
}

const MAX_BRANCH = 63; // of a worktree's name

export function branchOf(slug: string, plan: PlanId): string {
	return `${slug}-${plan.n}-${plan.slug}`.slice(0, MAX_BRANCH).replace(/[^A-Za-z0-9]+$/, "");
}

/** A plan's branch and worktree, from the integration branch. `leftover`: it has commits of an earlier attempt, which stay. */
export function openPlan(run: RunInfo, plan: PlanId): { branch: string; worktree: string } | { leftover: string } {
	const { main_checkout } = run;
	const [branch, base] = [branchOf(run.slug, plan), branchRef(run.slug)];
	excludeWorktrees(main_checkout);
	if (branchExists(main_checkout, branch)) {
		const count = Number(git(main_checkout, "rev-list", "--count", `${base}..${branchRef(branch)}`));
		if (count) return { leftover: `branch ${branch} has ${count} commit${count > 1 ? "s" : ""} of an earlier attempt` };
	}
	const { root } = ensureWorktree(main_checkout, branch, base);
	git(main_checkout, "branch", `--set-upstream-to=${base}`, branch); // `@{upstream}...HEAD` is the plan's own diff
	return { branch, worktree: root };
}

/** The running plans whose branch lacks what the integration branch got since it was cut. */
export function behind(run: RunState): number[] {
	return run.plans
		.filter((p) => p.status === "running" && p.branch && !isIn(run.main_checkout, branchRef(run.slug), branchRef(p.branch)))
		.map((p) => p.n);
}

const isIn = (cwd: string, commit: string, branch: string) => gitSays(cwd, "merge-base", "--is-ancestor", commit, branch);

/** Moves the planner's file into the run's folder and returns its new path. A committed one stays, too. */
export function takePlan(dir: RunDir, n: number, file: string): string {
	const kept = dir.plan(n);
	if (file === kept || (!fs.existsSync(file) && fs.existsSync(kept))) return kept; // moved already
	writeAtomic(kept, fs.readFileSync(file, "utf8"));
	const tracked = gitSays(path.dirname(file), "ls-files", "--error-unmatch", "--", path.basename(file));
	if (!tracked) fs.rmSync(file);
	return kept;
}
