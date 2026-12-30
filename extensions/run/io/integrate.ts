/**
 * The merge of a finished run into the main branch. Only the local one: no fetch and no push.
 *
 * The owner works in the checkout that has the main branch, so git itself has to refuse whatever would
 * touch the owner's files. Nothing here resets, cleans, stashes or checks out anything there.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { branchExists, listWorktrees, removeWorktree, runGit } from "../../worktree/git.ts";
import { openDelivery } from "../core/after.ts";
import { deliveryTarget, type Plan, type RunState } from "../core/state.ts";
import type { Shown } from "./activity.ts";
import type { RunDir } from "./dir.ts";
import {
	branchOf, branchRef, commonDir, git, isIn, lockOf, lostWith, lostWork, mendHalfRemoved, mergeHere, named, notCommitted, orNothing, readyToMerge,
	removePlan, tipOf,
} from "./git.ts";
import { triedMerge } from "./tree.ts";

const MAX_OUTPUT = 64 << 20; // node kills a command that says more

/**
 * Merges the main branch into the integration branch, in its worktree. Safe to repeat.
 * `moved`: the main branch has commits that the run did not start with. The integration branch cannot tell: it keeps
 * them after an order that was refused. Nor can the last plan's merge: that plan ran only the checks that its own
 * changes touch, and one that was red over the main branch's commits may not be among them.
 */
export async function syncMain(
	run: RunState,
	at: { dir: RunDir; signal?: AbortSignal; shown?: Shown },
): Promise<{ moved: boolean } | { conflict: string } | { reason: string }> {
	const { main_checkout, integration_worktree: here, slug } = run;
	const target = deliveryTarget(run, openDelivery(run));
	if (!branchExists(main_checkout, target)) return { reason: `branch ${target} does not exist` };
	const problem = await readyToMerge(run, at.dir);
	if (problem) {
		const merged = isIn(main_checkout, run.head, branchRef(target)); // by the owner, who may have cleaned up too
		return { reason: merged ? `${problem}. The run's work is in ${target} already` : problem };
	}
	const lost = lostWork(run);
	if (lost) return { reason: lost };
	const commit = tipOf(here, target);
	const moved = !isIn(here, commit, run.base_commit);
	if (isIn(here, "HEAD", commit)) return { moved }; // merged already
	const files = isIn(here, commit, "HEAD") ? [] : triedMerge(here, commit).conflicts;
	if (files.length) return { conflict: `${target} does not merge into ${slug}: conflicts in ${named(files)}` };
	const shown = at.shown && { ...at.shown, name: "sync" };
	const reason = await mergeHere(run, { commit, name: target, subject: `Merge ${target} into ${slug}` }, { ...at, shown });
	return reason ? { reason } : { moved };
}

/**
 * Moves the target branch to a merge commit with the content of the integration branch, which has to be what was checked.
 * Safe to repeat.
 * `busy`: only another git command, which may still be running, was in the way, and nothing was tried.
 */
export function mergeMain(run: RunState): { commit: string } | { reason: string; busy?: true } {
	const { main_checkout: repo, slug } = run;
	const target = deliveryTarget(run, openDelivery(run));
	if (!branchExists(repo, target)) return { reason: `branch ${target} does not exist` };
	const lost = lostWork(run);
	if (lost) return { reason: lost };
	const main = tipOf(repo, target);
	const is_there = branchExists(repo, slug);
	const tip = is_there ? tipOf(repo, slug) : run.head; // the clean-up removes the branch
	if (isIn(repo, tip, main)) return { commit: broughtBy(repo, tip, main) };
	if (!is_there) return { reason: `branch ${slug} is gone and not merged` };
	const checked = openDelivery(run)?.checks?.commit;
	if (checked && checked !== tip) return { reason: `${slug} got new commits after the checks; order the merge again` };
	const files = notCommitted(run.integration_worktree, "the integration worktree"); // the last check can have seen them too
	if (files) return { reason: files };
	if (!isIn(repo, main, tip)) return { reason: `${target} got new commits meanwhile; order the merge again` };
	const rebase = rebaseOf(repo, target);
	if (rebase) return { reason: `${target} is being rebased (${rebase}): end or abort the rebase, then order the merge again` };
	const [checkout, ...more] = listWorktrees(repo).filter((wt) => wt.branch === target).map((wt) => wt.path);
	if (more.length) {
		return { reason: `${target} is checked out more than once, and only one checkout could follow: ${[checkout, ...more].join(", ")}` };
	}
	const lock = checkout && lockOf(checkout);
	if (lock) {
		// Also the merge of a host that died: it goes on, and still moves the target branch.
		const running = `a merge or another git command may still be running in ${checkout} (${lock})`;
		return { reason: `${running}: order the merge again when it has ended. When no git runs there, remove that file first`, busy: true };
	}

	const commit = git(repo, "commit-tree", "-p", main, "-p", tip, "-m", `Merge ${slug}`, `${tip}^{tree}`);
	const said = checkout ? fastForward(checkout, target, commit) : moveBranch(repo, target, commit, main);
	const now = tipOf(repo, target);
	if (isIn(repo, tip, now)) return { commit: broughtBy(repo, tip, now) }; // or such a merge ended meanwhile
	return { reason: `${slug} does not merge into ${target}: ${said || "git did not move it"}` };
}

/**
 * Where the main branch was before `commit` brought the run into it. An owner who moved it to the run's own commits
 * leaves no such place: then it is where the run began.
 */
export function beforeMerge({ main_checkout, base_commit, head }: RunState, commit: string): string {
	const before = `${commit}^1`;
	return commit === head || isIn(main_checkout, head, before) ? base_commit : before;
}

/** Removes the worktrees and branches that are merged. Returns what stayed, and why. Never throws: the merge is done. */
export function cleanUp(run: RunState): string[] {
	const target = deliveryTarget(run, openDelivery(run) ?? run.deliveries.at(-1));
	const plans = run.plans.filter((p) => p.status === "merged").map((plan) => removeMerged(run, plan, target));
	return [...plans, removeIntegration(run, target)].filter((stayed) => stayed !== null);
}

/** Somebody can have committed to the branch after its merge. */
function removeMerged(run: RunState, plan: Plan, target: string): string | null {
	const branch = branchOf(run.slug, plan);
	return hasMore(run, branch, target) ? `the branch ${branch} of plan ${plan.n} is still there: ${moreThan(target)}` : removePlan(run, plan);
}

function removeIntegration(run: RunState, target: string): string | null {
	const { main_checkout: repo, slug, integration_worktree: root, base_commit: baseSha } = run;
	const stays = (why: string) => `the integration branch ${slug} and its worktree ${root} are still there: ${why}`;
	try {
		const why = lostWork(run) ?? (hasMore(run, slug, target) ? moreThan(target) : null);
		if (why) return stays(why);
		const worktree = listWorktrees(repo).find((wt) => wt.path === root);
		if (!worktree) {
			if (branchExists(repo, slug)) git(repo, "branch", "-D", slug);
			return null;
		}
		if (worktree.branch !== slug) return stays(`the worktree is on ${worktree.branch ?? "no branch"}`);
		mendHalfRemoved(repo, root);
		const lost = lostWith(root);
		if (lost) return stays(lost);
		const { branchError } = removeWorktree({ root, branch: slug, mainRoot: repo, baseSha, managed: true }, false);
		return branchError ? `the integration branch ${slug} is still there: ${branchError}` : null;
	} catch (e) {
		return stays((e as Error).message);
	}
}

const hasMore = ({ main_checkout }: RunState, branch: string, target: string) =>
	branchExists(main_checkout, branch) && !isIn(main_checkout, branchRef(branch), branchRef(target));
const moreThan = (target: string) => `it has commits that ${target} does not have`;

/** The commit that brought `tip` into the main branch: a merge, or `tip` itself when the branch only moved on to it. */
function broughtBy(cwd: string, tip: string, main: string): string {
	const list = (how: string) => git(cwd, "rev-list", how, `${tip}..${main}`).split("\n");
	const after = new Set(list("--ancestry-path"));
	const first = list("--first-parent").findLast((commit) => commit && after.has(commit));
	return first && !isIn(cwd, tip, `${first}^1`) ? first : tip;
}

/** The file of a rebase that will move the branch when it ends. Until then git lists the branch as checked out nowhere. */
function rebaseOf(repo: string, branch: string): string | undefined {
	const common = commonDir(repo);
	const linked = path.join(common, "worktrees");
	const own = [common, ...(fs.existsSync(linked) ? fs.readdirSync(linked).map((name) => path.join(linked, name)) : [])];
	const names = ["rebase-merge/head-name", "rebase-apply/head-name", "rebase-merge/update-refs"];
	const files = own.flatMap((dir) => names.map((name) => path.join(dir, name)));
	return files.find((file) => fs.existsSync(file) && fs.readFileSync(file, "utf8").split("\n").includes(branchRef(branch)));
}

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** Moves a checkout that the owner works in, and its branch, to `commit`. Returns what went wrong, in git's words. */
function fastForward(at: string, branch: string, commit: string): string {
	const status = () => runGit(["-C", at, "--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"]).split("\0");
	const before = new Set(status());
	const args = [
		"-C", at, ...NO_HOOKS,
		"-c", `branch.${branch}.mergeOptions=`, // "-s ours" there would drop the run's work, "--squash" would only stage it
		"merge", "--quiet", "--ff-only",
		"--no-autostash", // git would stash the owner's edits, and put them back with conflicts
		"--no-overwrite-ignore", // git would overwrite an ignored file without a word
		commit,
	];
	try {
		// detached: a closed terminal or a Ctrl-C ends all of the host's process group, and git would stop half way.
		execFileSync("git", args, { stdio: "pipe", maxBuffer: MAX_OUTPUT, detached: true } as object);
		return "";
	} catch (e) {
		const said = (e as { stderr?: Buffer }).stderr?.toString().trim() || (e as Error).message;
		const changed = orNothing(() => status().filter((line) => !before.has(line)).map((line) => line.slice(3)));
		if (!changed.length) return said;
		return `${said}\nThese files in ${at} changed during the try, look at them before you order the merge again: ${named(changed)}`;
	}
}

/** Moves a branch that is checked out nowhere, if it is still at `from`. Returns what went wrong, in git's words. */
function moveBranch(repo: string, branch: string, commit: string, from: string): string {
	try {
		return git(repo, ...NO_HOOKS, "update-ref", branchRef(branch), commit, from);
	} catch (e) {
		return (e as Error).message;
	}
}
