import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newPlan } from "../core/plans.ts";
import type { Plan, RunState } from "../core/state.ts";
import { type RunDir, runDir } from "../io/dir.ts";
import {
	behind, branchOf, currentBranch, excludeWorktrees, lacks, leftByGit, mainBranch, mergePlan, openIntegration, openPlan, removePlan, takePlan,
} from "../io/git.ts";
import { undoneIn } from "../io/tree.ts";
import { aRun, commit, git, makeRepo, makeTmp, type T, undone, write } from "./repo.ts";

type Open = { branch: string; worktree: string };
type WithPlans = {
	repo: string; run: RunState; dir: RunDir; worktrees: string[];
	merge(plan: Pick<Plan, "n" | "slug">, signal?: AbortSignal): ReturnType<typeof mergePlan>;
};

/** A run in a repository of its own, with an open worktree for the integration branch and for each plan. */
function withPlans(t: T, ...slugs: string[]): WithPlans {
	const repo = makeRepo(t);
	const run = aRun(repo, openIntegration(repo, "demo", "main"));
	run.plans = slugs.map((slug, i) => {
		const plan = newPlan(i + 1, "split", { slug, scope: slug, depends_on: [], paths: [], stop_point: null });
		return { ...plan, status: "running", ...(openPlan(run, plan) as Open) };
	});
	const dir = runDir(makeTmp(t));
	return { repo, run, dir, worktrees: run.plans.map((p) => p.worktree!), merge: (plan, signal) => mergePlan(run, plan, { dir, signal }) };
}

test("the main branch is origin's, else main, else master", (t) => {
	const repo = makeRepo(t);
	assert.equal(mainBranch(repo), "main");
	git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
	assert.equal(mainBranch(repo), "trunk");
	git(repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
	git(repo, "branch", "-m", "main", "master");
	assert.equal(mainBranch(repo), "master");
});

test("worktrees are ignored without a commit on the main branch", (t) => {
	const repo = makeRepo(t);
	const head = git(repo, "rev-parse", "HEAD");
	const exclude = path.join(repo, ".git/info/exclude");
	write(repo, { ".git/info/exclude": "*.log" });
	assert.deepEqual(openIntegration(repo, "demo", "main"), { integration_worktree: path.join(repo, ".worktrees/demo"), base_commit: head });
	excludeWorktrees(repo);
	assert.equal(fs.readFileSync(exclude, "utf8"), "*.log\n.worktrees/\n");
	assert.deepEqual([git(repo, "rev-parse", "HEAD"), git(repo, "status", "--porcelain")], [head, ""]);
});

test("a repo that takes .worktrees/ out of its ignored files is refused before anything is made", (t) => {
	const repo = makeRepo(t);
	commit(repo, { ".gitignore": "!.worktrees/\n" });
	assert.throws(() => openIntegration(repo, "demo", "main"), /\.gitignore/);
	assert.equal(git(repo, "branch", "--list", "demo"), "");
});

test("an integration branch that exists is reused as it is", (t) => {
	const { repo, run } = withPlans(t);
	const head = commit(run.integration_worktree, { "b.txt": "b" });
	commit(repo, { "c.txt": "c" });
	assert.deepEqual(openIntegration(repo, "demo", "main"), { integration_worktree: run.integration_worktree, base_commit: head });
});

test("a plan's worktree starts at the integration branch, which is its upstream", (t) => {
	const { repo, run } = withPlans(t);
	commit(run.integration_worktree, { "i.txt": "i" });
	const worktree = path.join(repo, ".worktrees/demo-1-core");
	assert.deepEqual(openPlan(run, { n: 1, slug: "core" }), { branch: "demo-1-core", worktree });
	commit(worktree, { "b.txt": "b" });
	assert.equal(git(worktree, "diff", "--name-only", "@{upstream}...HEAD"), "b.txt");
	assert.equal(git(worktree, "rev-parse", "--abbrev-ref", "@{upstream}"), "demo");
});

test("a start that is repeated finds its worktree; commits of an earlier attempt are left alone", (t) => {
	const { repo, run, worktrees: [worktree] } = withPlans(t, "core");
	write(worktree, { "draft.md": "not committed" });
	assert.deepEqual(openPlan(run, run.plans[0]), { branch: "demo-1-core", worktree });
	assert.equal(git(worktree, "status", "--porcelain"), "?? draft.md");
	const head = commit(worktree, { "b.txt": "b" });
	const again = openPlan(run, run.plans[0]);
	assert.match("leftover" in again ? again.leftover : "", /demo-1-core has 1 commit/);
	assert.equal(git(repo, "rev-parse", "demo-1-core"), head);
});

test("a leftover plan branch behind the integration branch with no commits ahead is advanced to it", (t) => {
	const { repo, run } = withPlans(t);
	const plan = { n: 1, slug: "core" };
	git(repo, "branch", "demo-1-core", "demo"); // old branch, no worktree
	const head = commit(run.integration_worktree, { "earlier.txt": "from plan 0\n" });

	const opened = openPlan(run, plan);
	assert.deepEqual(opened, { branch: "demo-1-core", worktree: path.join(repo, ".worktrees/demo-1-core") });
	assert.equal(git(opened.worktree, "rev-parse", "HEAD"), head);
	assert.equal(fs.readFileSync(path.join(opened.worktree, "earlier.txt"), "utf8"), "from plan 0\n");

	// With an existing worktree (e.g., retry after install failed while another plan merged):
	write(opened.worktree, { "draft.md": "keep me" });
	const next = commit(run.integration_worktree, { "later.txt": "from plan 2\n" });
	assert.deepEqual(openPlan(run, plan), opened);
	assert.equal(git(opened.worktree, "rev-parse", "HEAD"), next);
	assert.equal(fs.readFileSync(path.join(opened.worktree, "later.txt"), "utf8"), "from plan 2\n");
	assert.equal(fs.readFileSync(path.join(opened.worktree, "draft.md"), "utf8"), "keep me");

	// A dirty edit that conflicts with the integration branch's new commit is refused, not discarded:
	write(opened.worktree, { "later.txt": "local edit\n" });
	commit(run.integration_worktree, { "later.txt": "merged edit\n" });
	assert.throws(() => openPlan(run, plan));
	assert.equal(fs.readFileSync(path.join(opened.worktree, "later.txt"), "utf8"), "local edit\n");
});

test("a diverged leftover plan branch still reports leftover and stays untouched", (t) => {
	const { repo, run, worktrees: [worktree] } = withPlans(t, "core");
	const head = commit(worktree, { "mine.txt": "mine\n" });
	commit(run.integration_worktree, { "other.txt": "other\n" });
	const again = openPlan(run, run.plans[0]);
	assert.match("leftover" in again ? again.leftover : "", /demo-1-core has 1 commit/);
	assert.equal(git(repo, "rev-parse", "demo-1-core"), head);
});

/** Kills git, and the git that started that one, the first time that git runs this. Then `began` exists. */
const killOnce = (began: string) =>
	`if [ ! -e ${began} ]; then touch ${began}; p=$PPID; all=; while ps -o comm= -p $p | grep -q 'git$'; do all="$p $all"; p=$(ps -o ppid= -p $p); done; kill -9 $all; fi`;

test("a worktree that git was killed in while it made it is made again", (t) => {
	const repo = makeRepo(t);
	const run = aRun(repo);
	const began = path.join(makeTmp(t), "began");
	git(repo, "config", "filter.once.smudge", `${killOnce(began)}; cat`); // for every file that git writes
	write(repo, { ".git/info/attributes": "* filter=once\n" });
	for (const [name, open] of [
		["demo", () => openIntegration(repo, "demo", "main")], ["demo-1-core", () => openPlan(run, { n: 1, slug: "core" })],
	] as [string, () => unknown][]) {
		const worktree = path.join(repo, ".worktrees", name);
		assert.throws(open);
		assert.ok(fs.existsSync(path.join(repo, ".git/worktrees", name, "index.lock")));
		assert.equal(fs.existsSync(path.join(worktree, "a.txt")), false);
		open();
		assert.deepEqual([git(worktree, "status", "--porcelain"), git(worktree, "branch", "--show-current")], ["", name]);
		assert.doesNotMatch(git(repo, "worktree", "list", "--porcelain"), /^locked/m);
		fs.rmSync(began);
	}
});

test("a worktree that git was killed in when all its files were there is kept, and can be removed", (t) => {
	const { repo, run } = withPlans(t);
	const plan = { n: 1, slug: "core" };
	const hook = path.join(repo, ".git/hooks/post-index-change");
	write(repo, { ".git/hooks/post-index-change": `#!/bin/bash\n${killOnce(path.join(makeTmp(t), "began"))}\n` });
	fs.chmodSync(hook, 0o755);
	assert.throws(() => openPlan(run, plan));
	const worktree = path.join(repo, ".worktrees/demo-1-core");
	assert.match(git(repo, "worktree", "list", "--porcelain"), /^locked initializing$/m);
	write(worktree, { "draft.md": "not committed" });
	assert.deepEqual(openPlan(run, plan), { branch: "demo-1-core", worktree });
	assert.equal(git(worktree, "status", "--porcelain"), "?? draft.md");
	git(worktree, "clean", "-fq");
	assert.equal(removePlan(run, plan), null);
});

for (const [name, files, change] of [
	["a new file", "mine.txt", (at) => write(at, { "mine.txt": "mine" })],
	["a new file that git is set not to show", "mine.txt", (at) => { git(at, "config", "status.showUntrackedFiles", "no"); write(at, { "mine.txt": "mine" }); }],
	["an edit", "a.txt", (at) => write(at, { "a.txt": "mine" })],
	["a staged edit", "a.txt", (at) => { write(at, { "a.txt": "mine" }); git(at, "add", "a.txt"); }],
] as [string, string, (at: string) => void][])
	test(`${name} in a merged plan's worktree is not lost with it: the worktree stays, and is named`, async (t) => {
		const { repo, run, worktrees: [worktree], merge } = withPlans(t, "core");
		const [plan] = run.plans;
		commit(worktree, { "b.txt": "b" });
		change(worktree);
		assert.ok("commit" in (await merge(plan)));
		const stays = `the worktree of plan 1 is still there: ${worktree} has files that are not committed (${files})`;
		for (let i = 0; i < 2; i++) assert.equal(removePlan(run, plan), stays); // the clean-up after the merge into the main branch tries again
		assert.equal(fs.readFileSync(path.join(worktree, files), "utf8"), "mine");
		assert.equal(git(repo, "branch", "--format=%(refname:short)", "--list", "demo-1-core"), "demo-1-core");
		git(worktree, "checkout", "-q", "HEAD", "--", ".");
		git(worktree, "clean", "-fdq");
		assert.deepEqual([removePlan(run, plan), fs.existsSync(worktree), git(repo, "branch", "--list", "demo-1-core")], [null, false, ""]);
	});

test("the worktree of a merged plan goes in a repo with a submodule too", async (t) => {
	const { run, worktrees: [worktree], merge } = withPlans(t, "core");
	const [plan] = run.plans;
	write(worktree, { ".gitmodules": '[submodule "sub"]\n\tpath = sub\n\turl = ../sub\n' });
	fs.mkdirSync(path.join(worktree, "sub"));
	git(worktree, "add", ".gitmodules");
	git(worktree, "update-index", "--add", "--cacheinfo", `160000,${git(worktree, "rev-parse", "HEAD")},sub`);
	git(worktree, "commit", "-q", "-m", "sub");
	assert.ok("commit" in (await merge(plan)));
	write(worktree, { "mine.txt": "mine" });
	assert.match(removePlan(run, plan)!, /not committed \(mine\.txt\)/);
	fs.rmSync(path.join(worktree, "mine.txt"));
	assert.deepEqual([removePlan(run, plan), fs.existsSync(worktree)], [null, false]);
});

test("a worktree that someone locked, or made without its files, stays as it is", (t) => {
	const { repo, run, worktrees: [worktree] } = withPlans(t, "core");
	git(repo, "worktree", "lock", "--reason", "on a USB disk", worktree);
	openPlan(run, run.plans[0]);
	assert.match(git(repo, "worktree", "list", "--porcelain"), /^locked on a USB disk$/m);
	const bare = path.join(repo, ".worktrees/other");
	git(repo, "worktree", "add", "-q", "--no-checkout", "-b", "other", bare);
	write(bare, { "draft.md": "not committed" });
	openIntegration(repo, "other", "main");
	assert.ok(fs.existsSync(path.join(bare, "draft.md")));
});

test("a branch name is cut to what a worktree accepts, and keeps the plan's number", () => {
	assert.equal(branchOf("demo", { n: 2, slug: "run-io" }), "demo-2-run-io");
	const long = "s".repeat(48);
	assert.equal(branchOf(long, { n: 12, slug: "a-long-plan-name" }), `${long}-12-a-long-plan`);
});

test("a running plan is behind once the integration branch moved", (t) => {
	const { run, worktrees } = withPlans(t, "a", "b", "c");
	assert.deepEqual(behind(run), []);
	commit(run.integration_worktree, { "b.txt": "b" });
	run.plans[2].status = "blocked";
	assert.deepEqual(behind(run), [1, 2]);
	git(worktrees[0], "merge", "-q", "demo");
	assert.deepEqual(behind(run), [2]);
});

test("the plan file moves out of the worktree, and moving it again changes nothing", (t) => {
	const { worktrees: [worktree] } = withPlans(t, "core");
	const dir = runDir(makeTmp(t));
	const file = path.join(worktree, "docs/superpowers/plans/a.md");
	write(worktree, { "docs/superpowers/plans/a.md": "the plan" });
	for (let i = 0; i < 2; i++) {
		assert.equal(takePlan(dir, 1, file), dir.plan(1));
		assert.equal(fs.readFileSync(dir.plan(1), "utf8"), "the plan");
		assert.equal(git(worktree, "status", "--porcelain"), "");
	}
	assert.equal(takePlan(dir, 1, dir.plan(1)), dir.plan(1)); // the kept copy itself is not deleted
	assert.ok(fs.existsSync(dir.plan(1)));
	commit(worktree, { "docs/superpowers/plans/a.md": "committed" });
	takePlan(dir, 2, file);
	assert.deepEqual([fs.readFileSync(dir.plan(2), "utf8"), git(worktree, "status", "--porcelain")], ["committed", ""]);
	assert.throws(() => takePlan(dir, 3, path.join(worktree, "none.md")), /none\.md/);
});

test("a plan lacks the plans that merged after its branch was cut, not those before", async (t) => {
	const { run, worktrees, merge } = withPlans(t, "a", "b");
	const merged = async (plan: Plan) => {
		const result = await merge(plan);
		assert.ok("commit" in result);
		plan.merged = { commit: result.commit, at: "2026-01-01T00:00:00Z", leaked_plan_files: [], stayed: null };
	};
	commit(worktrees[0], { "a1.txt": "a" });
	commit(worktrees[1], { "b1.txt": "b" });
	await merged(run.plans[0]);
	const c = newPlan(3, "split", { slug: "c", scope: "c", depends_on: [], paths: [], stop_point: null });
	const third: Plan = { ...c, status: "running", ...(openPlan(run, c) as Open) };
	run.plans.push(third);
	assert.deepEqual(lacks(run, third), []);
	await merged(run.plans[1]);
	assert.deepEqual(lacks(run, third).map((p) => p.n), [2]);
	git(third.worktree!, "merge", "-q", "demo");
	assert.deepEqual(lacks(run, third), []);
});

const PLAN_FILE = "docs/superpowers/plans/p.md";

test("a merge is a commit of its own and names what it brought", async (t) => {
	const { run, worktrees: [worktree], merge } = withPlans(t, "core");
	const old = git(run.integration_worktree, "rev-parse", "HEAD");
	const tip = commit(worktree, { "b.txt": "b", [PLAN_FILE]: "p" });
	const merged = await merge(run.plans[0]);
	assert.deepEqual(merged, {
		commit: git(run.main_checkout, "rev-parse", "demo"), changed: ["b.txt", PLAN_FILE], leaked_plan_files: [PLAN_FILE],
	});
	assert.equal(git(run.integration_worktree, "log", "-1", "--format=%s|%P"), `Merge plan 1: core|${old} ${tip}`);
});

test("a merge that is repeated gives the same result, before and after the clean-up", async (t) => {
	const { repo, run, worktrees: [worktree], merge } = withPlans(t, "core");
	const [plan] = run.plans;
	commit(worktree, { "b.txt": "b", ".gitignore": "*.log\n" });
	write(worktree, { "left.log": "ignored" });
	const first = await merge(plan);
	assert.ok("commit" in first);
	assert.deepEqual(await merge(plan), first);
	assert.equal(removePlan(run, plan), null);
	assert.deepEqual([fs.existsSync(worktree), git(repo, "branch", "--list", "demo-1-core")], [false, ""]);
	assert.equal(removePlan(run, plan), null);
	assert.deepEqual(await merge(plan), first);
	assert.equal(git(repo, "rev-list", "--count", "--merges", "demo"), "1");
});

test("a merge is recognised although a hook of the repo edits its message", async (t) => {
	const { repo, run, worktrees: [worktree], merge } = withPlans(t, "core");
	const [plan] = run.plans;
	const hook = path.join(repo, ".git/hooks/prepare-commit-msg");
	write(repo, { ".git/hooks/prepare-commit-msg": `#!/bin/bash\nprintf 'DEMO-7\\n\\n[demo] %s\\n' "$(cat "$1")" > "$1"\n` });
	fs.chmodSync(hook, 0o755);
	commit(worktree, { "b.txt": "b", [PLAN_FILE]: "p" });
	const first = await merge(plan);
	assert.equal(git(repo, "log", "-1", "--format=%s|%b", "demo"), "DEMO-7|[demo] Merge plan 1: core");
	assert.deepEqual(first, { commit: git(repo, "rev-parse", "demo"), changed: ["b.txt", PLAN_FILE], leaked_plan_files: [PLAN_FILE] });
	assert.equal(removePlan(run, plan), null);
	assert.deepEqual(await merge(plan), first);
});

test("a plan without commits merges nothing", async (t) => {
	const { run, merge } = withPlans(t, "core");
	const head = git(run.integration_worktree, "rev-parse", "HEAD");
	assert.deepEqual(await merge(run.plans[0]), { commit: head, changed: [], leaked_plan_files: [] });
});

test("a conflict is undone, also one that a crash left behind", async (t) => {
	const { run, worktrees, merge } = withPlans(t, "a", "b");
	const { integration_worktree: demo } = run;
	const head = commit(demo, { "a.txt": "integration" });
	commit(worktrees[0], { "a.txt": "plan" });
	commit(worktrees[1], { "b.txt": "b" });
	for (const [draft, status] of [[{}, ""], [{ "draft.md": "not committed" }, "?? draft.md"]] as [Record<string, string>, string][]) {
		write(demo, draft);
		const result = await merge(run.plans[0]);
		assert.match("reason" in result ? result.reason : "", /demo-1-a.*a\.txt/s);
		assert.deepEqual([git(demo, "rev-parse", "HEAD"), git(demo, "status", "--porcelain")], [head, status]);
		assert.throws(() => git(demo, "rev-parse", "--verify", "MERGE_HEAD"));
	}
	assert.throws(() => git(demo, "merge", "demo-1-a"));
	assert.ok(git(demo, "rev-parse", "MERGE_HEAD"));
	assert.ok("commit" in (await merge(run.plans[1])));
});

test("a merge that fails leaves no copy of what it brought, also where git gave it another name", async (t) => {
	const { run, dir, worktrees: [worktree], merge } = withPlans(t, "a");
	const { integration_worktree: demo } = run;
	const lines = (n: number) => Array.from({ length: n }, (_, i) => `${i}\n`).join("");
	commit(demo, {
		"old.txt": "1\n2\n3\n4\n5\n", "file.txt": "f", "deleted.txt": "d", "lock.bin": "l", "ours.txt": lines(9), ".gitattributes": "*.bin -merge\n",
	});
	git(worktree, "merge", "-q", "demo");
	git(demo, "mv", "old.txt", "new.txt");
	git(demo, "mv", "ours.txt", "renamed.txt");
	// Of the last three git keeps our version, so that they do not differ from HEAD.
	commit(demo, { "a.txt": "integration", "thing/x.txt": "x", "deleted.txt": "changed", "lock.bin": "ours" });
	for (const name of ["file.txt", "deleted.txt", "ours.txt"]) fs.rmSync(path.join(worktree, name));
	write(worktree, { "file.txt/now": "a folder" });
	commit(worktree, { "a.txt": "plan", "old.txt": "1\n2\n3\n4\n5\n6\n", "lock.bin": "theirs", thing: "in the way of a folder" });
	const result = await merge(run.plans[0]);
	assert.match("reason" in result ? result.reason : "", /demo-1-a.*a\.txt/s);
	assert.deepEqual([undone(dir, demo), git(demo, "status", "--porcelain")], [{}, ""]);
});

test("a failed merge of a plan that changes .gitignore copies no ignored file, because it undoes none", async (t) => {
	const { run, dir, worktrees: [worktree], merge } = withPlans(t, "a");
	const { integration_worktree: demo } = run;
	commit(demo, { ".gitignore": "coverage/\nnode_modules\n" });
	git(worktree, "merge", "-q", "demo");
	commit(demo, { "a.txt": "integration" });
	commit(worktree, { "a.txt": "plan", ".gitignore": "dist/\n" });
	write(demo, { "coverage/index.html": "c", "node_modules/x/index.js": "x" });
	const result = await merge(run.plans[0]);
	assert.match("reason" in result ? result.reason : "", /demo-1-a.*a\.txt/s);
	assert.deepEqual([undoneIn(dir.verify), git(demo, "status", "--porcelain")], [[], ""]); // so there is no warning
	for (const file of ["coverage/index.html", "node_modules/x/index.js"]) assert.ok(fs.existsSync(path.join(demo, file)), file);
});

test("a merge that somebody did not finish in the integration worktree has a copy before the run ends it", async (t) => {
	const { run, dir, worktrees: [worktree], merge } = withPlans(t, "a");
	const { integration_worktree: demo } = run;
	commit(demo, { "o.txt": "o" });
	git(demo, "switch", "-q", "-c", "side", "HEAD~1");
	commit(demo, { "a.txt": "side", "side.txt": "s" });
	git(demo, "switch", "-q", "demo");
	const head = commit(demo, { "a.txt": "integration" });
	commit(worktree, { "b.txt": "b" });
	write(demo, { "o.txt": "edited before" });
	git(demo, "config", "merge.autoStash", "true");
	assert.throws(() => git(demo, "merge", "side"));
	write(demo, { "a.txt": "both", "extra.txt": "x" });
	git(demo, "add", "-A");

	const lock = git(demo, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
	fs.writeFileSync(lock, ""); // another git may still be at work on that merge
	assert.deepEqual(await merge(run.plans[0]), { reason: `the index of ${demo} is locked, and a merge there is not finished` });
	assert.deepEqual([fs.existsSync(lock), undone(dir, demo), git(demo, "rev-parse", "HEAD")], [true, {}, head]);
	fs.rmSync(lock);

	assert.ok("commit" in (await merge(run.plans[0])));
	assert.deepEqual(undone(dir, demo), { "a.txt": "both", "extra.txt": "x", "side.txt": "s" });
	assert.throws(() => git(demo, "rev-parse", "--verify", "side.txt"));
	assert.deepEqual([git(demo, "status", "--porcelain"), git(demo, "stash", "list")], ["M o.txt", ""]); // what git had put aside is back
});

for (const [name, draft] of [["a clean worktree", {}], ["one with someone's file", { "draft.md": "not committed" }]] as [string, Record<string, string>][])
	test(`a merge that is aborted while a hook runs leaves nothing of it in ${name}, and is done again`, async (t) => {
		const { repo, run, dir, worktrees, merge } = withPlans(t, "a", "b");
		const { integration_worktree: demo } = run;
		const began = path.join(repo, ".git/began");
		write(repo, { ".git/hooks/pre-merge-commit": `#!/bin/bash\n[ -e ${began} ] && exit 0\ntouch ${began}\nsleep 60\n` });
		fs.chmodSync(path.join(repo, ".git/hooks/pre-merge-commit"), 0o755);
		commit(worktrees[0], { "a.txt": "plan", "new.txt": "n" });
		commit(worktrees[1], { "b.txt": "b" });
		write(demo, draft);
		const before = [git(demo, "rev-parse", "HEAD"), git(demo, "status", "--porcelain")];

		const stop = new AbortController();
		const merging = merge(run.plans[0], stop.signal);
		while (!fs.existsSync(began)) await new Promise((resolve) => setTimeout(resolve, 10));
		write(demo, { "mine.txt": "mine" });
		git(demo, "add", "mine.txt");
		stop.abort();
		await assert.rejects(merging, { name: "AbortError" });
		assert.deepEqual(undone(dir, demo), { "mine.txt": "mine" }); // git has the files that the merge brought
		assert.deepEqual([git(demo, "rev-parse", "HEAD"), git(demo, "status", "--porcelain")], before);
		for (const plan of run.plans) assert.ok("commit" in (await merge(plan)));
		assert.equal(git(demo, "status", "--porcelain"), before[1]);
	});

test("what someone staged in the integration worktree stays, although nothing can merge then", async (t) => {
	const { run, worktrees: [worktree], merge } = withPlans(t, "core");
	const { integration_worktree: demo } = run;
	commit(worktree, { "b.txt": "b" });
	write(demo, { "a.txt": "staged" });
	git(demo, "add", "a.txt");
	assert.ok("reason" in (await merge(run.plans[0])));
	assert.deepEqual([git(demo, "status", "--porcelain"), fs.readFileSync(path.join(demo, "a.txt"), "utf8")], ["M  a.txt", "staged"]);
});

test("a merge goes only into the integration branch, and only from a branch that exists", async (t) => {
	const { run, merge } = withPlans(t, "core");
	const gone = await merge({ n: 2, slug: "gone" });
	assert.match("reason" in gone ? gone.reason : "", /demo-2-gone is gone/);
	git(run.integration_worktree, "switch", "-q", "-c", "elsewhere");
	const elsewhere = await merge(run.plans[0]);
	assert.match("reason" in elsewhere ? elsewhere.reason : "", /elsewhere/);
});

test("a merge is refused while the integration branch lacks what the run has merged before", async (t) => {
	const { repo, run, worktrees, merge } = withPlans(t, "a", "b");
	const { integration_worktree: demo, base_commit } = run;
	worktrees.forEach((worktree, i) => commit(worktree, { [`${i}.txt`]: "x" }));
	const first = await merge(run.plans[0]);
	assert.ok("commit" in first);
	run.head = first.commit;
	git(demo, "reset", "-q", "--hard", base_commit);
	assert.deepEqual(await merge(run.plans[1]), { reason: `demo no longer has the run's merged work (${run.head})` });
	assert.equal(git(repo, "rev-parse", "demo"), base_commit);
	git(demo, "merge", "-q", run.head); // it can be brought back
	assert.ok("commit" in (await merge(run.plans[1])));
});

test("a merge never goes into the checkout around an integration worktree that is gone", async (t) => {
	const { repo, run, worktrees: [worktree], merge } = withPlans(t, "core");
	const { integration_worktree: demo } = run;
	commit(worktree, { "b.txt": "b" });
	git(repo, "worktree", "remove", demo);
	assert.deepEqual(await merge(run.plans[0]), { reason: `the integration worktree ${demo} is gone` });
	git(repo, "switch", "-q", "demo");
	const head = git(repo, "rev-parse", "HEAD");
	fs.mkdirSync(demo);
	assert.deepEqual(await merge(run.plans[0]), { reason: `the integration worktree ${demo} is gone` });
	assert.equal(git(repo, "rev-parse", "HEAD"), head);
});

test("what a killed git left is named with its path", (t) => {
	const { repo, run } = withPlans(t);
	assert.deepEqual(leftByGit(run, "demo-1-core"), []);
	write(run.integration_worktree, { "new.txt": "x" });
	git(run.integration_worktree, "add", "new.txt"); // before the lock, which stops it
	const [index, ref, record] = ["worktrees/demo/index.lock", "refs/heads/demo-1-core.lock", "worktrees/demo-1-core"];
	write(path.join(repo, ".git"), { [index]: "", [ref]: "", [`${record}/commondir`]: "" });
	write(repo, { ".worktrees/demo-1-core/a.txt": "" });
	const said = leftByGit(run, "demo-1-core").join("\n");
	for (const file of [index, ref, record, ".worktrees/demo-1-core", "new.txt"])
		assert.ok(said.includes(file), `${file} is not in: ${said}`);
});

const REMOVE = "when no git runs in this repo, remove it";

test("a lock in a plan's worktree is named, and the worktree itself is not", (t) => {
	const { repo, run } = withPlans(t, "core");
	assert.deepEqual(leftByGit(run, "demo-1-core"), []);
	const lock = path.join(repo, ".git/worktrees/demo-1-core/index.lock");
	write(repo, { ".git/worktrees/demo-1-core/index.lock": "" });
	assert.deepEqual(leftByGit(run, "demo-1-core"), [`${lock} is a lock of git: ${REMOVE}`]);
});

test("a worktree's record with an empty commondir is named with its folder; another one's says nothing of this folder", (t) => {
	const { repo, run } = withPlans(t, "a", "b");
	write(repo, { ".git/worktrees/demo-1-a/commondir": "" });
	assert.throws(() => git(repo, "worktree", "list")); // git cannot tell its worktrees apart now
	assert.deepEqual(leftByGit(run, "demo-2-b"), []);
	assert.deepEqual(leftByGit(run, "demo-1-a"), [
		`${path.join(repo, ".git/worktrees/demo-1-a")} is a worktree's record with an empty commondir: ${REMOVE}`,
		`${path.join(repo, ".worktrees/demo-1-a")} is no worktree of git and is in the way of one: ${REMOVE}`,
	]);
});

test("of many staged files ten are named", (t) => {
	const { run } = withPlans(t);
	const at = run.integration_worktree;
	write(at, Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i + 10}.txt`, "x"])));
	git(at, "add", "-A");
	const names = Array.from({ length: 10 }, (_, i) => `s${i + 10}.txt`).join(", ");
	assert.deepEqual(leftByGit(run, "demo-1-core"), [`${at} has staged files (${names} and 2 more): commit or unstage them`]);
});

test("a run whose repository is gone has nothing to say", (t) => {
	assert.deepEqual(leftByGit(aRun(path.join(makeTmp(t), "gone")), "demo-1-core"), []);
});

test("currentBranch returns the checked-out branch, or null on detached HEAD or non-git", (t) => {
	const repo = makeRepo(t);
	assert.equal(currentBranch(repo), "main");
	git(repo, "switch", "-q", "-c", "feat/base-test");
	assert.equal(currentBranch(repo), "feat/base-test");
	const wt = path.join(repo, ".worktrees/wt-branch");
	git(repo, "worktree", "add", "-q", "-b", "wt-branch", wt);
	assert.equal(currentBranch(wt), "wt-branch");
	git(repo, "checkout", "-q", "--detach");
	assert.equal(currentBranch(repo), null);
	assert.equal(currentBranch(makeTmp(t)), null);
});
