/** The branches and worktrees of a run, and what merges into its integration branch. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	branchExists, ensureWorktree, listWorktrees, managedDir, removeWorktree, runGit, WORKTREES_DIR,
} from "../../worktree/git.ts";
import { shellQuote } from "../../worktree/rewrite.ts";
import { lastRun } from "../core/checks.ts";
import { finalCommit, planOf } from "../core/plans.ts";
import type { At } from "../core/protocol.ts";
import type { Plan, RunInfo, RunState } from "../core/state.ts";
import type { Shown } from "./activity.ts";
import { endLeftovers, runCommand } from "./command.ts";
import { type RunDir, writeAtomic } from "./dir.ts";
import { hasMerge, putBack, treeOf } from "./tree.ts";

type PlanId = Pick<Plan, "n" | "slug">;

/** A tag can have a branch's name, and git takes the tag. */
export const branchRef = (branch: string) => `refs/heads/${branch}`;

export const git = (cwd: string, ...args: string[]) => runGit(["-C", cwd, ...args]).trim();

/** The git directory that all worktrees share. */
export const commonDir = (cwd: string) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");

/** For commands that answer with their exit code. */
function gitSays(cwd: string, ...args: string[]): boolean {
	try {
		git(cwd, ...args);
		return true;
	} catch {
		return false;
	}
}

export function currentBranch(cwd: string): string | null {
	try {
		return git(cwd, "symbolic-ref", "--short", "-q", "HEAD") || null;
	} catch {
		return null;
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
	const file = path.join(commonDir(main_checkout), "info", "exclude");
	const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
	writeAtomic(file, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${folder}\n`);
	if (ignored()) return;
	writeAtomic(file, before);
	throw new Error(`a .gitignore in ${main_checkout} takes ${folder} out of the ignored files; remove that line`);
}

/**
 * Clears up after a git that died while it made the branch's worktree. git keeps the worktree locked
 * until it is made, and writes the index when all files are there: without one nobody has worked in it,
 * and it goes. The branch stays.
 */
function clearHalfMade(main_checkout: string, branch: string): void {
	const made = listWorktrees(main_checkout).find((wt) => wt.branch === branch);
	if (!made || !fs.existsSync(made.path)) return;
	const own = git(made.path, "rev-parse", "--absolute-git-dir");
	const lock = path.join(own, "locked");
	if (!fs.existsSync(lock)) return;
	if (!fs.existsSync(path.join(own, "index"))) git(main_checkout, "worktree", "remove", "-f", "-f", made.path); // twice "f": it is locked
	else if (fs.readFileSync(lock, "utf8").trim() === "initializing") git(main_checkout, "worktree", "unlock", made.path); // not someone's lock
}

/** A linked worktree's git directory, from its `.git` file: git cannot be asked while a `commondir` is empty. */
function gitDirOf(worktree: string): string | null {
	const file = path.join(worktree, ".git");
	const dir = fs.existsSync(file) && fs.statSync(file).isFile() && /^gitdir: (.+)$/m.exec(fs.readFileSync(file, "utf8"))?.[1];
	return dir ? path.resolve(worktree, dir) : null;
}

/** What `look` says, or nothing when it cannot look. */
export function orNothing(look: () => string[]): string[] {
	try {
		return look();
	} catch {
		return [];
	}
}

const MAX_NAMED = 10;

/** The files as one text; of many the first ones. */
export function named(files: string[]): string {
	const more = files.length > MAX_NAMED ? ` and ${files.length - MAX_NAMED} more` : "";
	return `${files.slice(0, MAX_NAMED).join(", ")}${more}`;
}

/**
 * What a git that was killed can leave behind, which then stops the next try: one sentence for each,
 * for the owner, who alone can tell that no git runs any more. Never throws.
 */
export function leftByGit({ main_checkout, integration_worktree }: RunInfo, branch: string): string[] {
	const worktree = path.join(managedDir(main_checkout), branch);
	const remove = (file: string, what: string) => `${file} ${what}: when no git runs in this repo, remove it`;
	const record = () => path.join(commonDir(main_checkout), "worktrees", branch);
	/** git died before it wrote this, and now it cannot even list the worktrees. */
	const isHalfRecorded = () => fs.statSync(path.join(record(), "commondir"), { throwIfNoEntry: false })?.size === 0;
	const locks = () => {
		const indexes = [...new Set([integration_worktree, worktree])].flatMap((at) => gitDirOf(at) ?? []).map((own) => path.join(own, "index.lock"));
		const files = [...indexes, path.join(commonDir(main_checkout), "refs/heads", `${branch}.lock`)];
		return files.filter((file) => fs.existsSync(file)).map((file) => remove(file, "is a lock of git"));
	};
	const halfRecord = () => (isHalfRecorded() ? [remove(record(), "is a worktree's record with an empty commondir")] : []);
	const folder = () => {
		if (!fs.existsSync(worktree)) return [];
		const known = !isHalfRecorded() && listWorktrees(main_checkout).some((wt) => wt.path === fs.realpathSync.native(worktree));
		return known ? [] : [remove(worktree, "is no worktree of git and is in the way of one")];
	};
	const staged = () => {
		if (!gitDirOf(integration_worktree)) return []; // git would answer for the checkout around it
		const files = git(integration_worktree, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
		return files.length ? [`${integration_worktree} has staged files (${named(files)}): commit or unstage them`] : [];
	};
	return [locks, halfRecord, folder, staged].flatMap(orNothing);
}

/** The integration branch and its worktree. A branch that exists is used as it is. */
export function openIntegration(main_checkout: string, slug: string, main_branch: string): Pick<RunInfo, "integration_worktree" | "base_commit"> {
	excludeWorktrees(main_checkout);
	clearHalfMade(main_checkout, slug);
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
	clearHalfMade(main_checkout, branch);
	// A leftover branch with no commits ahead can still lag behind the integration branch (e.g., an earlier plan merged
	// since it was left behind). Advance it before opening or fast-forward its existing worktree without discarding edits.
	if (
		branchExists(main_checkout, branch) &&
		tipOf(main_checkout, branch) !== tipOf(main_checkout, run.slug) &&
		!listWorktrees(main_checkout).some((wt) => wt.branch === branch)
	) {
		git(main_checkout, "branch", "-f", branch, base);
	}
	const { root } = ensureWorktree(main_checkout, branch, base);
	if (tipOf(main_checkout, branch) !== tipOf(main_checkout, run.slug)) git(root, "merge", "--ff-only", base);
	git(main_checkout, "branch", `--set-upstream-to=${base}`, branch); // `@{upstream}...HEAD` is the plan's own diff
	return { branch, worktree: root };
}

/** The running plans whose branch lacks what the integration branch got since it was cut. */
export function behind(run: RunState): number[] {
	return run.plans
		.filter((p) => p.status === "running" && p.branch && !isIn(run.main_checkout, branchRef(run.slug), branchRef(p.branch)))
		.map((p) => p.n);
}

/**
 * The merged plans that the plan's branch does not have. Their times would not tell: one can merge
 * between this plan's cut and its first step.
 */
export function lacks(run: RunState, plan: Plan): Plan[] {
	const has = (commit: string) => isIn(run.main_checkout, commit, branchRef(plan.branch!));
	return run.plans.filter((p) => p.merged && !has(p.merged.commit));
}

/** The commit that a branch is at. */
export function tipOf(cwd: string, branch: string): string {
	if (!branchExists(cwd, branch)) throw new Error(`there is no branch ${branch}`);
	return git(cwd, "rev-parse", branchRef(branch));
}

/** The branch has the commit. */
export const isIn = (cwd: string, commit: string, branch: string) => gitSays(cwd, "merge-base", "--is-ancestor", commit, branch);

/**
 * Why the plan's worktree is not what its last checks saw; null when it is, or when nothing is known. What the
 * integration branch has already is past that: its merge is only repeated.
 */
function unchecked(run: RunState, plan: PlanId): string | null {
	const { main_checkout, slug } = run;
	const branch = branchOf(slug, plan);
	if (!branchExists(main_checkout, branch) || isIn(main_checkout, branchRef(branch), branchRef(slug))) return null;
	const known = planOf(run, plan.n);
	const { commit, not_done, results = [], prompts = [] } = lastRun(known) ?? {};
	if (not_done !== undefined) return `the last checks of ${branch} could not be done: ${not_done}`;
	if (!commit) return null;
	if (tipOf(main_checkout, branch) !== commit) return `${branch} is no longer at the commit that the checks saw (${commit})`;
	if (!results.length && !prompts.length) return null; // no check that a file could have made green. `removePlan` keeps them
	return known.worktree && gitDirOf(known.worktree) ? notCommitted(known.worktree, "the worktree") : null; // gone: git would answer for the checkout around it
}

/** The commit that someone put on the integration branch since the run last looked at it. Null: none, or git cannot tell. */
export function movedTip(run: RunState): string | null {
	const [tip = null] = orNothing(() => [tipOf(run.main_checkout, run.slug)]);
	return tip === finalCommit(run) ? null : tip;
}

/** Where the last checks did not see what is there now. Nothing is said of a place where work is under way, or that git cannot read: its merge fails, and says why. */
export function stale(run: RunState): At[] {
	const busy = (n: number) => run.doing.some(({ work }) => "plan" in work && work.plan === n);
	const isStale = (p: Plan) => orNothing(() => [unchecked(run, p) ?? ""])[0];
	const plans = run.plans.filter((p) => p.status === "running" && p.branch && !busy(p.n) && isStale(p)).map((p) => p.n);
	const round = run.audits.at(-1);
	const commit = round && !round.closed && round.checks?.commit;
	const { integration_worktree: here, slug } = run;
	const endIsStale = () => commit && (tipOf(here, slug) !== commit || notCommitted(here, "the integration worktree") !== null);
	return orNothing(() => (endIsStale() ? ["end"] : [])).length ? [...plans, "end"] : plans;
}

/** Moves the planner's file into the run's folder and returns its new path. A committed one stays, too. */
export function takePlan(dir: RunDir, n: number, file: string): string {
	const kept = dir.plan(n);
	if (file === kept || (!fs.existsSync(file) && fs.existsSync(kept))) return kept; // moved already
	writeAtomic(kept, fs.readFileSync(file, "utf8"));
	const tracked = gitSays(path.dirname(file), "ls-files", "--error-unmatch", "--", path.basename(file));
	if (!tracked) fs.rmSync(file);
	return kept;
}

/** The file that says that a git is at work in a checkout, or was killed there. */
export function lockOf(at: string): string | null {
	const lock = git(at, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
	return fs.existsSync(lock) ? lock : null;
}

const MERGE_LIMIT_MIN = 10; // a hook or a signing program can wait for someone

/** Ends what a crash or a session left unfinished in the integration worktree. Returns what stands in the way of a merge there. */
export async function readyToMerge({ integration_worktree: at, slug }: RunInfo, dir: RunDir): Promise<string | null> {
	if (!gitDirOf(at)) return `the integration worktree ${at} is gone`; // git would answer for the checkout around it
	await endLeftovers(dir.verify, at, true); // a merge that outlived its host, or the install after one
	const on = git(at, "branch", "--show-current");
	if (on !== slug) return `the integration worktree ${at} is on ${on || "no branch"}, not on ${slug}`;
	if (!hasMerge(at)) return null;
	if (lockOf(at)) return `the index of ${at} is locked, and a merge there is not finished`;
	// Not the run's own, which ended above. It can be the owner's, with the conflicts resolved: so no file counts as one that it brought.
	putBack(at, "staged", { logs: dir.verify, brings: [] });
	return null;
}

/**
 * Merges `commit` into the integration branch, unless it is there already. To be called after
 * `readyToMerge`. Returns why it did not merge; then nothing is left of the try.
 */
export async function mergeHere(
	{ integration_worktree: at, slug }: RunInfo,
	{ commit, name, subject }: { commit: string; name: string; subject: string },
	{ dir, signal, shown }: { dir: RunDir; signal?: AbortSignal; shown?: Shown & { name: string } },
): Promise<string | null> {
	if (isIn(at, commit, "HEAD")) return null;
	// Someone else's lock: git would not merge, and undoing what it did then would remove the lock.
	if (lockOf(at)) return `${name} does not merge into ${slug}: the index of ${at} is locked`;
	const staged = !gitSays(at, "diff", "--cached", "--quiet"); // someone's work: git refuses to merge then
	// --no-autostash: a crash would leave someone's changes in a stash that stands in the way of the next merge.
	// The hash: a branch can move or go before the next host reads the record, and git names some conflicted files after it.
	const brings = git(at, "rev-parse", commit);
	const command = ["git", "merge", "--no-ff", "--no-autostash", brings, "-m", subject].map(shellQuote).join(" ");
	const log = path.join(dir.verify, `merge-${randomUUID().slice(0, 8)}.log`);
	// `git merge --abort` would not do: while the pre-merge-commit hook runs, git has staged the merge and knows of none.
	const put_back = treeOf(at) !== null || (!staged && "staged");
	const said = await runCommand(command, { cwd: at, env: {}, log, limit_min: MERGE_LIMIT_MIN, put_back, brings, signal, shown }).then(
		({ ending, tail }) => `${ending}\n${tail}\nlog: ${log}`,
		(e: Error) => e.message,
	);
	if (isIn(at, commit, "HEAD")) return null;
	signal?.throwIfAborted();
	return `${name} does not merge into ${slug}: ${said}`;
}

/** The files that differ between two commits. */
export function changedFiles(cwd: string, from: string, to: string): string[] {
	// -z: git quotes names that are not ASCII otherwise.
	return git(cwd, "diff", "--name-only", "--no-renames", "-z", from, to).split("\0").filter(Boolean);
}

/** Where superpowers writes plans. They are not meant to be committed. */
export const PLAN_FILES = "docs/superpowers/plans/";
/** changed: the files the merge brought in. */
export type Merged = { commit: string; changed: string[]; leaked_plan_files: string[] };

/** Somebody moved the integration branch back. What is left would pass for the run, and only the reflog still has the rest. */
export function lostWork({ main_checkout, slug, head }: RunState): string | null {
	const lost = branchExists(main_checkout, slug) && !isIn(main_checkout, head, branchRef(slug));
	return lost ? `${slug} no longer has the run's merged work (${head})` : null;
}

/**
 * Merges a plan's branch into the integration branch. Safe to repeat: a merge that is there already
 * gives the same result, also when the branch is gone. `reason`: it did not merge, and nothing is left of the try.
 * `stale`: nothing was tried, because the plan's worktree is not what the checks saw.
 */
export async function mergePlan(
	run: RunState,
	plan: PlanId,
	at: { dir: RunDir; signal?: AbortSignal; shown?: Shown },
): Promise<Merged | { reason: string; stale?: true }> {
	const [here, branch, subject] = [run.integration_worktree, branchOf(run.slug, plan), `Merge plan ${plan.n}: ${plan.slug}`];
	const problem = (await readyToMerge(run, at.dir)) ?? lostWork(run);
	if (problem) return { reason: problem };

	/** HEAD is this plan's merge. A hook of the repo can edit the message, so the branch tells, while it is there. */
	const isMerged = () => {
		const [parents, ...message] = git(here, "log", "-1", "--no-show-signature", "--format=%P%n%B").split("\n");
		const second = parents.split(" ")[1];
		if (!second) return false;
		if (branchExists(run.main_checkout, branch)) return second === git(here, "rev-parse", branchRef(branch));
		return message.join("\n").includes(subject);
	};
	if (branchExists(run.main_checkout, branch)) {
		const changed = unchecked(run, plan);
		if (changed) return { reason: changed, stale: true };
		const shown = at.shown && { ...at.shown, name: "merge" };
		const reason = await mergeHere(run, { commit: branchRef(branch), name: branch, subject }, { ...at, shown });
		if (reason) return { reason };
	} else if (!isMerged()) return { reason: `branch ${branch} is gone and not merged` };
	const changed = isMerged() ? changedFiles(here, "HEAD^1", "HEAD") : [];
	return { commit: git(here, "rev-parse", "HEAD"), changed, leaked_plan_files: changed.filter((file) => file.startsWith(PLAN_FILES)) };
}

/**
 * After a git that died while it removed the worktree. The folder's `.git` can be gone before the rest: then git refuses
 * to remove it, and asked in there it answers for the checkout around it. This writes that file again. Not by
 * `git worktree repair`, which writes to every worktree on record: in a copy of a repo these are the original's.
 */
export function mendHalfRemoved(main_checkout: string, worktree: string): void {
	const file = path.join(worktree, ".git");
	if (!fs.existsSync(worktree) || fs.existsSync(file)) return;
	const records = path.join(commonDir(main_checkout), "worktrees");
	const names = (record: string) => orNothing(() => [path.resolve(record, fs.readFileSync(path.join(record, "gitdir"), "utf8").trim())]);
	const own = fs.readdirSync(records).map((name) => path.join(records, name)).find((record) => names(record).includes(file));
	if (!own) throw new Error(`git has no record of the worktree ${worktree}`);
	fs.writeFileSync(file, `gitdir: ${own}\n`, { flag: "wx" });
}

/** What git says is not committed in a worktree, one line for each file. It asks the owner's settings whether new files count, so it is told. */
function changesIn(at: string): string[] {
	// Without its lock git does not write the index, which could run a hook.
	const args = ["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=normal"];
	return runGit(["-C", at, ...args]).split("\0").filter(Boolean);
}
const hasFiles = (at: string, changes: string[]) => `${at} has files that are not committed (${named(changes.map((line) => line.slice(3)))})`;

/**
 * What would be lost with the worktree. Null: nothing, and git removes it without force. Files that are only missing are
 * committed: a git that died while it removed the worktree had begun with them. They come back, or git would refuse;
 * but not when something else is there, and the worktree stays as somebody left it.
 */
export function lostWith(worktree: string): string | null {
	if (!fs.existsSync(worktree)) return null;
	const changes = changesIn(worktree);
	const own = changes.filter((line) => !line.startsWith(" D "));
	if (own.length) return hasFiles(worktree, own);
	if (changes.length) git(worktree, "checkout-index", "--all", "--quiet");
	return null;
}

/** The files in a worktree of the run that are not committed, as what stands in the way of a merge. A check sees them, and a merge does not bring them. */
export function notCommitted(at: string, name: string): string | null {
	const changes = changesIn(at);
	return changes.length ? `${name} ${hasFiles(at, changes)}: commit them, or move out what you made yourself` : null;
}

/** Removes a merged plan's worktree and its branch. Returns what stayed and why. A worktree with files that are not committed stays: the merge did not bring them. */
export function removePlan(run: RunInfo, plan: PlanId): string | null {
	const branch = branchOf(run.slug, plan);
	const stays = (what: string, why: string) => `the ${what} of plan ${plan.n} is still there: ${why}`;
	try {
		const worktree = listWorktrees(run.main_checkout).find((wt) => wt.branch === branch);
		if (worktree) {
			mendHalfRemoved(run.main_checkout, worktree.path);
			const lost = lostWith(worktree.path);
			if (lost) return stays("worktree", lost);
			const state = { root: worktree.path, branch, mainRoot: run.main_checkout, baseSha: run.base_commit, managed: true };
			// Without force git looks once more. But it never removes a worktree with submodules then.
			const { branchError } = removeWorktree(state, fs.existsSync(path.join(worktree.path, ".gitmodules")));
			return branchError ? stays("branch", branchError) : null;
		}
		if (branchExists(run.main_checkout, branch)) git(run.main_checkout, "branch", "-D", branch);
		return null;
	} catch (e) {
		return stays("worktree or branch", (e as Error).message);
	}
}
