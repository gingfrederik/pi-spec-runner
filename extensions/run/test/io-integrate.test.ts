import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newPlan } from "../core/plans.ts";
import type { Check, Delivery, Plan, RunState } from "../core/state.ts";
import { runDir } from "../io/dir.ts";
import { mergePlan, openIntegration, openPlan, removePlan } from "../io/git.ts";
import { beforeMerge, cleanUp, mergeMain, syncMain } from "../io/integrate.ts";
import { doWork, type RepoWork, type WorkContext } from "../io/work.ts";
import { aRun, commit, git, makeRepo, makeTmp, type T, undone, until, write } from "./repo.ts";

const anOrder = (d: number): Delivery => ({ d, moved: null, conflict: null, steps: [], checks: null, result: null });

/** A run that has ended, in a repository of its own. Its plan 1 is merged, with `files`, and its worktree is still there. */
async function ended(t: T, files: Record<string, string> = { "a.txt": "run", "new.txt": "n" }) {
	const repo = makeRepo(t);
	commit(repo, { "c.txt": "c\n", "d.txt": "d\n", ".gitignore": "*.env\n" });
	const run: RunState = aRun(repo, { ...openIntegration(repo, "demo", "main"), deliveries: [anOrder(1)] });
	const dir = runDir(path.join(makeTmp(t), "run"));
	const at: WorkContext = { run, dir, warn: (text) => assert.fail(text) };
	const open = (slug: string, own: Record<string, string>): Plan => {
		const plan = newPlan(run.plans.length + 1, "split", { slug, scope: slug, depends_on: [], paths: [], stop_point: null });
		const opened = openPlan(run, plan);
		assert.ok("worktree" in opened);
		commit(opened.worktree, own);
		run.plans.push(Object.assign(plan, { status: "running", lane: 0, ...opened }));
		return plan;
	};
	const merge = async (slug: string, own: Record<string, string>) => {
		const plan = open(slug, own);
		const merged = await mergePlan(run, plan, { dir });
		assert.ok("commit" in merged);
		plan.status = "merged";
		run.head = merged.commit;
	};
	await merge("core", files);
	return {
		repo, run, dir, at, open, merge,
		demo: run.integration_worktree,
		sync: () => syncMain(run, { dir }),
		go: (work: RepoWork) => doWork(work, at),
	};
}

const tip = (repo: string, branch = "main") => git(repo, "rev-parse", `refs/heads/${branch}`);
const branches = (repo: string) => git(repo, "branch", "--format=%(refname:short)").split("\n");
const worktrees = (repo: string) => git(repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length;
const reason = (said: object) => ("reason" in said ? String(said.reason) : "");
const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), "utf8");
/** What git says about a checkout, and the text of each file in it. */
function look(root: string) {
	const names = fs.readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => !/^\.(git|worktrees)(\/|$)/.test(name));
	const files = names.filter((name) => fs.statSync(path.join(root, name)).isFile()).sort();
	const branch = spawnSync("git", ["-C", root, "symbolic-ref", "-q", "HEAD"]).stdout.toString();
	return {
		status: spawnSync("git", ["-C", root, "status", "--porcelain"]).stdout.toString(),
		head: [branch, git(root, "rev-parse", "HEAD")],
		texts: Object.fromEntries(files.map((name) => [name, read(root, name)])),
	};
}

test("a main branch that did not move takes the run's work, and the worktrees go", async (t) => {
	const { repo, run, sync } = await ended(t);
	const [main, demo] = [tip(repo), tip(repo, "demo")];
	assert.deepEqual(await sync(), { moved: false });
	assert.equal(tip(repo, "demo"), demo);
	const merged = mergeMain(run);
	assert.deepEqual(merged, { commit: tip(repo) });
	assert.equal(git(repo, "log", "-1", "--format=%s|%P|%T"), `Merge demo|${main} ${demo}|${git(repo, "rev-parse", `${demo}^{tree}`)}`);
	assert.deepEqual([read(repo, "a.txt"), read(repo, "new.txt"), look(repo).status], ["run", "n", ""]);
	assert.deepEqual([cleanUp(run), branches(repo), worktrees(repo)], [[], ["main"], 1]);
	assert.equal(fs.existsSync(run.integration_worktree), false);
});

test("one that moved is merged into the run first", async (t) => {
	const { repo, run, demo, sync } = await ended(t);
	const theirs = commit(repo, { "c.txt": "owner" });
	const before = tip(repo, "demo");
	assert.deepEqual(await sync(), { moved: true });
	assert.equal(git(demo, "log", "-1", "--format=%s|%P"), `Merge main into demo|${before} ${theirs}`);
	assert.equal(tip(repo), theirs);
	const synced = tip(repo, "demo");
	assert.deepEqual([await sync(), tip(repo, "demo")], [{ moved: true }, synced]); // after a crash
	assert.deepEqual(mergeMain(run), { commit: tip(repo) });
	assert.deepEqual([read(repo, "a.txt"), read(repo, "c.txt"), look(repo).status], ["run", "owner", ""]);
});

test("a conflict is told and changes nothing; once a session has merged, the sync goes on", async (t) => {
	const { repo, run, demo, sync } = await ended(t);
	commit(repo, { "a.txt": "owner", "c.txt": "owner" });
	write(demo, { "draft.md": "not committed" });
	const before = [look(repo), look(demo)];
	assert.deepEqual(await sync(), { conflict: "main does not merge into demo: conflicts in a.txt" });
	assert.deepEqual([look(repo), look(demo)], before);
	assert.throws(() => git(demo, "merge", "-q", "main"));
	commit(demo, { "a.txt": "both" });
	assert.deepEqual(await sync(), { moved: true });
	assert.ok("commit" in mergeMain(run));
	assert.equal(read(repo, "a.txt"), "both");
});

test("an order after a refused one still says that the main branch moved, also when a plan merged in between", async (t) => {
	const { repo, run, merge, sync } = await ended(t);
	commit(repo, { "c.txt": "owner" });
	assert.deepEqual(await sync(), { moved: true });
	run.deliveries = [{ ...anOrder(1), moved: true, result: { refused: "red: look" } }, anOrder(2)];
	assert.deepEqual(await sync(), { moved: true });
	await merge("feedback-1", { "f.txt": "f" });
	assert.equal(git(repo, "merge-base", "main", run.head), tip(repo)); // git alone: nothing is left to merge
	assert.deepEqual(await sync(), { moved: true });
});

// The owner's checkout

type Checkout = { set(repo: string): void; refused?: RegExp };
const OVERWRITTEN = /local changes.*overwritten by merge.*a\.txt/s;
const checkouts: Record<string, Checkout> = {
	"an edit elsewhere": { set: (repo) => write(repo, { "c.txt": "mine" }) },
	"a staged file elsewhere": { set: (repo) => { write(repo, { "c.txt": "mine" }); git(repo, "add", "c.txt"); write(repo, { "c.txt": "mine again" }); } },
	"an overlapping edit": { set: (repo) => write(repo, { "a.txt": "mine", "c.txt": "mine" }), refused: OVERWRITTEN },
	"an overlapping edit, and git set to stash": {
		set: (repo) => { git(repo, "config", "merge.autoStash", "true"); write(repo, { "a.txt": "mine" }); }, refused: OVERWRITTEN,
	},
	"an overlapping edit that git was told to overlook": {
		set: (repo) => { git(repo, "update-index", "--skip-worktree", "a.txt"); write(repo, { "a.txt": "mine" }); }, refused: OVERWRITTEN,
	},
	"an overlapping staged file": { set: (repo) => { write(repo, { "a.txt": "mine" }); git(repo, "add", "a.txt"); }, refused: OVERWRITTEN },
	"an untracked file where the merge brings one": { set: (repo) => write(repo, { "new.txt": "mine" }), refused: /untracked.*new\.txt/s },
	"an ignored file where the merge brings one": { set: (repo) => write(repo, { "x.env": "SECRET=1" }), refused: /untracked.*x\.env/s },
	"an ignored folder where the merge brings a file": {
		set: (repo) => { write(repo, { ".git/info/exclude": "new.txt/\n.worktrees/\n", "new.txt/mine": "mine" }); }, refused: /new\.txt/,
	},
	"a merge under way": {
		set(repo) {
			git(repo, "switch", "-q", "-c", "side");
			commit(repo, { "c.txt": "side" });
			git(repo, "switch", "-q", "main");
			git(repo, "merge", "-q", "--no-commit", "--no-ff", "side");
		},
		refused: /MERGE_HEAD/,
	},
	"another branch": { set: (repo) => { git(repo, "switch", "-q", "-c", "other"); write(repo, { "a.txt": "mine" }); git(repo, "add", "a.txt"); } },
	"a detached HEAD": { set: (repo) => { git(repo, "switch", "-q", "--detach"); write(repo, { "a.txt": "mine" }); } },
};
for (const [name, { set, refused }] of Object.entries(checkouts))
	test(`the owner's checkout with ${name}: ${refused ? "refused, and" : "merged, and"} nothing of the owner's changes`, async (t) => {
		const { repo, run } = await ended(t, { "a.txt": "run", "new.txt": "n" });
		if (name.startsWith("an ignored file")) {
			write(run.integration_worktree, { "x.env": "run" });
			git(run.integration_worktree, "add", "-f", "x.env");
			git(run.integration_worktree, "commit", "-q", "-m", "a tracked env file");
		}
		set(repo);
		const [before, main] = [look(repo), tip(repo)];
		const merged = mergeMain(run);
		const after = look(repo);
		if (refused) {
			assert.match(reason(merged), refused);
			assert.deepEqual([after, tip(repo)], [before, main]);
			return assert.doesNotMatch(reason(merged), /changed during/);
		}
		assert.deepEqual(merged, { commit: tip(repo) });
		assert.notEqual(tip(repo), main);
		assert.equal(after.status, before.status);
		if (before.head[0] !== "refs/heads/main\n") return assert.deepEqual(after, before);
		assert.deepEqual(after.texts, { ...before.texts, "a.txt": "run", "new.txt": "n" });
	});

test("a main branch that is checked out in another worktree is merged there, by the same rules", async (t) => {
	const { repo, run } = await ended(t);
	const other = path.join(makeTmp(t), "other");
	git(repo, "switch", "-q", "-c", "side");
	git(repo, "worktree", "add", "-q", other, "main");
	write(other, { "a.txt": "mine" });
	const before = [look(repo), look(other)];
	assert.match(reason(mergeMain(run)), OVERWRITTEN);
	assert.deepEqual([look(repo), look(other)], before);
	write(other, { "a.txt": "a\n", "c.txt": "mine" });
	assert.deepEqual(mergeMain(run), { commit: tip(repo) });
	assert.deepEqual([look(repo), look(other).status, read(other, "a.txt")], [before[0], " M c.txt\n", "run"]);
});

test("a main branch that is checked out twice is refused: only one of the two could follow", async (t) => {
	const { repo, run } = await ended(t);
	const other = path.join(makeTmp(t), "other");
	git(repo, "worktree", "add", "-q", "--force", other, "main");
	const [before, main] = [[look(repo), look(other)], tip(repo)];
	const said = reason(mergeMain(run));
	assert.ok(said.includes(repo) && said.includes(other), said);
	assert.deepEqual([look(repo), look(other), tip(repo)], [...before, main]);
});

for (const [name, checkout, args] of [
	["merge", "main", []], ["apply", "main", ["--apply"]], ["update-refs", "top", ["--update-refs"]],
] as [string, string, string[]][])
	test(`a main branch that is being rebased (${name}) is refused, in any worktree`, async (t) => {
		const { repo, run } = await ended(t);
		const other = path.join(makeTmp(t), "other");
		git(repo, "branch", "side");
		const side = path.join(makeTmp(t), "side");
		git(repo, "worktree", "add", "-q", side, "side");
		commit(side, { "c.txt": "side" });
		const main = commit(repo, { "c.txt": "main" });
		git(repo, "switch", "-q", "-c", "top");
		git(repo, "worktree", "add", "-q", other, "main");
		commit(repo, { "t.txt": "t" });
		git(run.integration_worktree, "merge", "-q", "main");
		const at = checkout === "main" ? other : repo;
		if (at === repo) git(repo, "worktree", "remove", other); // else git leaves the branch out of the rebase
		assert.throws(() => git(at, "rebase", ...args, "side"));
		assert.doesNotMatch(git(repo, "worktree", "list", "--porcelain"), /^branch refs\/heads\/main$/m);
		const before = look(at);
		assert.match(reason(mergeMain(run)), /main is being rebased.*rebase-/);
		assert.deepEqual([look(at), tip(repo)], [before, main]);
		git(at, "rebase", "--abort");
		assert.deepEqual(mergeMain(run), { commit: tip(repo) });
	});

for (const [name, value] of [
	["branch.main.mergeOptions", "-s ours"], ["branch.main.mergeOptions", "--squash"], ["branch.main.mergeOptions", "--no-ff"], ["merge.ff", "false"],
])
	test(`the owner's ${name} = ${value} does not change what the merge is`, async (t) => {
		const { repo, run } = await ended(t);
		git(repo, "config", name, value);
		const demo = tip(repo, "demo");
		assert.deepEqual(mergeMain(run), { commit: tip(repo) });
		assert.equal(git(repo, "log", "-1", "--format=%s|%T"), `Merge demo|${git(repo, "rev-parse", `${demo}^{tree}`)}`);
		assert.equal(look(repo).status, "");
	});

for (const [name, branch] of [["in the owner's checkout", "main"], ["when the main branch is checked out nowhere", "other"]])
	test(`no hook of the repo runs ${name}`, async (t) => {
		const { repo, run } = await ended(t);
		if (branch !== "main") git(repo, "switch", "-q", "-c", branch);
		const ran = path.join(makeTmp(t), "ran");
		for (const hook of ["post-merge", "pre-merge-commit", "commit-msg", "post-index-change", "reference-transaction"]) {
			write(repo, { [`.git/hooks/${hook}`]: `#!/bin/bash\necho ${hook} >> ${ran}\n` });
			fs.chmodSync(path.join(repo, ".git/hooks", hook), 0o755);
		}
		assert.deepEqual(mergeMain(run), { commit: tip(repo) });
		assert.equal(fs.existsSync(ran), false);
	});

test("a merge that git had to stop half way names the files it changed", async (t) => {
	const { repo, run } = await ended(t);
	write(repo, { ".git/info/attributes": "new.txt filter=broken\n", "c.txt": "mine" });
	git(repo, "config", "filter.broken.smudge", "false");
	git(repo, "config", "filter.broken.clean", "cat");
	git(repo, "config", "filter.broken.required", "true");
	const main = tip(repo);
	assert.match(reason(mergeMain(run)), /smudge filter broken failed.*changed during.*: a\.txt$/s);
	assert.deepEqual([tip(repo), read(repo, "c.txt")], [main, "mine"]);
});

test("a host that ends together with its terminal lets the merge in the owner's checkout go on", async (t) => {
	const { repo, run } = await ended(t);
	const began = path.join(makeTmp(t), "began");
	write(repo, { ".git/info/attributes": "a.txt filter=slow\n" });
	git(repo, "config", "filter.slow.smudge", `touch ${began}; while [ ! -e ${began}.on ]; do sleep 0.05; done; cat`);
	const script = `
		import { mergeMain } from ${JSON.stringify(new URL("../io/integrate.ts", import.meta.url).href)};
		mergeMain(JSON.parse(process.argv[1]));
	`;
	const host = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(run)], { detached: true, stdio: "ignore" });
	t.after(() => write(path.dirname(began), { "began.on": "" }));
	await until(() => fs.existsSync(began) || host.exitCode !== null, "git writes a.txt");
	assert.equal(host.exitCode, null, "the host ended before it merged");
	const main = tip(repo);
	process.kill(-host.pid!, "SIGKILL"); // all that a closed terminal would end
	await once(host, "exit");
	assert.match(reason(mergeMain(run)), /may still be running.*index\.lock/); // the next host, while that merge goes on
	assert.equal(tip(repo), main);
	write(path.dirname(began), { "began.on": "" });
	await until(() => tip(repo) !== main && !fs.existsSync(path.join(repo, ".git/index.lock")), "the merge ends");
	assert.deepEqual([look(repo).status, read(repo, "a.txt"), read(repo, "new.txt")], ["", "run", "n"]);
	assert.deepEqual(mergeMain(run), { commit: tip(repo) });
	assert.equal(git(repo, "log", "-1", "--format=%s"), "Merge demo");
});

// Repeated, or too late

test("a merge that is repeated gives the same commit, before and after the clean-up", async (t) => {
	const { repo, run } = await ended(t);
	const first = mergeMain(run);
	assert.deepEqual(first, { commit: tip(repo) });
	assert.deepEqual(mergeMain(run), first);
	commit(repo, { "later.txt": "owner" });
	assert.deepEqual(mergeMain(run), first);
	assert.deepEqual([cleanUp(run), cleanUp(run)], [[], []]);
	assert.deepEqual(mergeMain(run), first);
	assert.equal(git(repo, "rev-list", "--count", "--grep=^Merge demo$", "main"), "1");
});

test("a run that the owner merged by hand is not merged again", async (t) => {
	for (const flag of ["--ff-only", "--no-ff"]) {
		const { repo, run, sync } = await ended(t);
		git(repo, "merge", "-q", flag, "demo");
		const theirs = tip(repo);
		commit(repo, { "later.txt": "owner" });
		const demo = tip(repo, "demo");
		assert.deepEqual([await sync(), tip(repo, "demo")], [{ moved: true }, demo]);
		assert.deepEqual(mergeMain(run), { commit: theirs });
	}
});

test("what the merge brought is told from where the main branch was", async (t) => {
	for (const flag of ["", "--ff-only", "--no-ff"]) {
		const { repo, run, sync } = await ended(t);
		const main = tip(repo);
		if (flag) git(repo, "merge", "-q", flag, "demo");
		else await sync();
		const merged = mergeMain(run);
		assert.ok("commit" in merged);
		assert.equal(git(repo, "rev-parse", beforeMerge(run, merged.commit)), main);
	}
});

test("a commit on the main branch meanwhile refuses it", async (t) => {
	const { repo, run, sync } = await ended(t);
	assert.deepEqual(await sync(), { moved: false });
	const theirs = commit(repo, { "c.txt": "owner" });
	assert.deepEqual(mergeMain(run), { reason: "main got new commits meanwhile; order the merge again" });
	assert.equal(tip(repo), theirs);
	assert.deepEqual(await sync(), { moved: true });
	assert.ok("commit" in mergeMain(run));
});

for (const [name, back] of [["to the main branch", "main"], ["by one plan", "HEAD^1"]])
	test(`an integration branch that was moved back ${name} is refused, and stays with its worktree`, async (t) => {
		const { repo, run, demo, merge, sync } = await ended(t);
		await merge("web", { "w.txt": "w" });
		for (const plan of run.plans) assert.equal(removePlan(run, plan), null);
		git(demo, "reset", "-q", "--hard", back);
		const main = commit(repo, { "c.txt": "owner" });
		const before = tip(repo, "demo");
		const lost = `demo no longer has the run's merged work (${run.head})`;
		assert.deepEqual([await sync(), mergeMain(run)], [{ reason: lost }, { reason: lost }]);
		assert.deepEqual(cleanUp(run), [`the integration branch demo and its worktree ${demo} are still there: ${lost}`]);
		assert.deepEqual([tip(repo), tip(repo, "demo"), fs.existsSync(demo)], [main, before, true]);
		git(demo, "merge", "-q", run.head); // it can be brought back
		assert.deepEqual(await sync(), { moved: true });
		assert.ok("commit" in mergeMain(run));
	});

test("a run that the owner merged and cleaned up by hand is refused as one that is in the main branch already", async (t) => {
	const { repo, run, demo, sync } = await ended(t);
	git(repo, "worktree", "remove", demo);
	const gone = `the integration worktree ${demo} is gone`;
	assert.deepEqual(await sync(), { reason: gone });
	git(repo, "merge", "-q", "--no-ff", "demo");
	git(repo, "branch", "-D", "demo");
	assert.deepEqual(await sync(), { reason: `${gone}. The run's work is in main already` });
});

test("a git command that may still be at work in the owner's checkout refuses the merge", async (t) => {
	const { repo, run } = await ended(t);
	const lock = path.join(repo, ".git/index.lock");
	fs.writeFileSync(lock, "");
	const main = tip(repo);
	assert.deepEqual(mergeMain(run), {
		reason: `a merge or another git command may still be running in ${repo} (${lock}): order the merge again when it has ended. When no git runs there, remove that file first`,
		busy: true,
	});
	assert.deepEqual([tip(repo), read(repo, "a.txt"), fs.existsSync(lock)], [main, "a\n", true]);
	fs.rmSync(lock);
	assert.deepEqual(mergeMain(run), { commit: tip(repo) });
});

test("a merge that another host's git ended meanwhile is the one that counts", async (t) => {
	const { repo, run } = await ended(t);
	const theirs = git(repo, "commit-tree", "-p", "main", "-p", "demo", "-m", "Merge demo", "demo^{tree}");
	write(repo, { ".git/info/attributes": "a.txt filter=other\n" });
	git(repo, "config", "filter.other.smudge", `git -C '${repo}' update-ref refs/heads/main ${theirs}; cat`);
	assert.deepEqual([mergeMain(run), tip(repo)], [{ commit: theirs }, theirs]);
});

test("an integration branch that is gone and not merged is refused", async (t) => {
	const { repo, run } = await ended(t);
	git(repo, "worktree", "remove", run.integration_worktree);
	git(repo, "branch", "-D", "demo");
	assert.deepEqual(mergeMain(run), { reason: "branch demo is gone and not merged" });
});

// The clean-up

test("a blocked plan keeps its branch and worktree", async (t) => {
	const { repo, run, open } = await ended(t);
	const blocked = open("web", { "w.txt": "w" });
	blocked.status = "blocked";
	mergeMain(run);
	assert.deepEqual([cleanUp(run), branches(repo)], [[], ["demo-2-web", "main"]]);
	assert.equal(read(blocked.worktree!, "w.txt"), "w");
});

for (const [name, set, why] of [
	["someone's file in the integration worktree", (demo) => write(demo, { "draft.md": "mine" }), /files that are not committed/],
	["someone's file that git is set not to show", (demo) => {
		git(demo, "config", "status.showUntrackedFiles", "no");
		write(demo, { "draft.md": "mine" });
	}, /files that are not committed/],
	["a file that someone renamed in the integration worktree", (demo) => fs.renameSync(path.join(demo, "a.txt"), path.join(demo, "b.txt")), /files that are not committed/],
	["a commit after the merge", (demo) => commit(demo, { "late.txt": "mine" }), /commits that main does not have/],
	["another branch in the integration worktree", (demo) => git(demo, "switch", "-q", "-c", "other"), /is on other/],
	["a lock on the integration worktree", (demo) => git(demo, "worktree", "lock", demo), /locked/],
] as [string, (demo: string) => unknown, RegExp][])
	test(`${name} keeps it and its branch, and that is named`, async (t) => {
		const { repo, run, demo } = await ended(t);
		mergeMain(run);
		set(demo);
		const [before, demo_tip] = [look(demo), tip(repo, "demo")];
		const stayed = cleanUp(run);
		assert.equal(stayed.length, 1);
		assert.match(stayed[0], why);
		assert.ok(stayed[0].includes(demo) && stayed[0].includes("demo"));
		assert.deepEqual([look(demo), tip(repo, "demo")], [before, demo_tip]);
		assert.equal(branches(repo).includes("demo-1-core"), false); // the rest goes
	});

test("a merged plan's branch with a later commit stays with its worktree", async (t) => {
	const { repo, run } = await ended(t);
	const late = commit(run.plans[0].worktree!, { "late.txt": "mine" });
	mergeMain(run);
	const stayed = cleanUp(run);
	assert.equal(stayed.length, 1);
	assert.match(stayed[0], /plan 1 .*commits that main does not have/);
	assert.deepEqual([branches(repo), tip(repo, "demo-1-core")], [["demo-1-core", "main"], late]);
	assert.ok(fs.existsSync(run.plans[0].worktree!));
});

/** What a git that is killed while it removes a worktree leaves of it: some of the files, and often no `.git`. */
const halfRemoved = (worktree: string, ...gone: string[]) => gone.forEach((name) => fs.rmSync(path.join(worktree, name)));

for (const [name, end] of [
	["after the integration worktree", (demo, _plan, repo) => git(repo, "worktree", "remove", demo)],
	["after the integration worktree's folder", (demo) => fs.rmSync(demo, { recursive: true })],
	["within the integration worktree", (demo) => halfRemoved(demo, ".git", "a.txt")],
	["within the integration worktree, before its .git", (demo) => halfRemoved(demo, "a.txt")],
	["within a plan's worktree", (_demo, plan) => halfRemoved(plan, ".git", "a.txt")],
] as [string, (demo: string, plan: string, repo: string) => unknown][])
	test(`a clean-up that ended half way, ${name}, is finished`, async (t) => {
		const { repo, run, demo } = await ended(t);
		mergeMain(run);
		write(repo, { "c.txt": "mine" }); // git would ask the owner's checkout about a folder without a .git
		end(demo, run.plans[0].worktree!, repo);
		assert.deepEqual([cleanUp(run), branches(repo), worktrees(repo)], [[], ["main"], 1]);
		assert.deepEqual([fs.existsSync(demo), read(repo, "c.txt")], [false, "mine"]);
	});

test("someone's file in what a killed clean-up left of a worktree stays there", async (t) => {
	const { repo, run, demo } = await ended(t);
	const plan = run.plans[0].worktree!;
	mergeMain(run);
	for (const worktree of [demo, plan]) {
		halfRemoved(worktree, ".git", "a.txt");
		write(worktree, { "draft.md": "mine" });
	}
	for (const time of ["first", "second"]) {
		const stayed = cleanUp(run);
		assert.deepEqual(stayed.map((text) => /files that are not committed/.test(text)), [true, true], `${time}: ${stayed.join("\n")}`);
	}
	assert.deepEqual([read(demo, "draft.md"), read(plan, "draft.md"), branches(repo)], ["mine", "mine", ["demo", "demo-1-core", "main"]]);
});

/** Someone writes draft.md there after the host's own look: when a.txt is back, and git looks before it removes the worktree. */
function writeLate(t: T, repo: string, worktree: string): void {
	const hook = path.join(makeTmp(t), "hook"); // git runs it whenever it looks for changes
	fs.writeFileSync(hook, `#!/bin/bash\n[ -e '${worktree}/a.txt' ] && echo mine > '${worktree}/draft.md'\nprintf 'token\\0/\\0'\n`, { mode: 0o755 });
	git(repo, "config", "core.fsmonitor", hook);
}
const GIT_REFUSES = /contains modified or untracked files, use --force to delete it/;

test("a file that someone writes while a half removed integration worktree is removed stays there", async (t) => {
	const { repo, run, demo } = await ended(t);
	mergeMain(run);
	halfRemoved(demo, "a.txt");
	writeLate(t, repo, demo);
	const stayed = cleanUp(run);
	assert.equal(stayed.length, 1);
	assert.match(stayed[0], GIT_REFUSES);
	assert.equal(read(demo, "draft.md"), "mine\n");
});

test("a file that someone writes while a half removed plan's worktree is removed stays there, also at the next clean-up", async (t) => {
	const { repo, run } = await ended(t);
	const plan = run.plans[0].worktree!;
	mergeMain(run);
	halfRemoved(plan, ".git", "a.txt");
	writeLate(t, repo, plan);
	for (const why of [GIT_REFUSES, /files that are not committed/]) {
		const stayed = cleanUp(run);
		assert.equal(stayed.length, 1);
		assert.match(stayed[0], why);
		assert.equal(read(plan, "draft.md"), "mine\n");
	}
});

test("a clean-up that ended half way is finished without a change to the worktrees of others", async (t) => {
	const { repo, run, demo } = await ended(t);
	const original = makeRepo(t);
	const theirs = path.join(makeTmp(t), "theirs");
	git(original, "worktree", "add", "-q", "-b", "theirs", theirs);
	const pointer = read(theirs, ".git");
	// As after `cp -R original repo`: the copy's record names the worktree of the original.
	fs.cpSync(path.join(original, ".git/worktrees/theirs"), path.join(repo, ".git/worktrees/theirs"), { recursive: true });
	mergeMain(run);
	halfRemoved(demo, ".git", "a.txt");
	assert.deepEqual([cleanUp(run), fs.existsSync(demo), read(theirs, ".git")], [[], false, pointer]);
});

// As works of the run

const syncing: RepoWork = { do: "sync_main" };
const verifying: RepoWork = { do: "verify", plan: "main" };
const merging: RepoWork = { do: "merge_main" };

test("the works of a delivery end in its events", async (t) => {
	const { repo, run, demo, go } = await ended(t);
	assert.deepEqual(await go(syncing), { type: "synced", moved: false });
	assert.deepEqual(await go(verifying), { type: "checked", plan: "main", results: [], prompts: [], commit: tip(repo, "demo") });
	git(demo, "worktree", "lock", demo);
	const delivered = await go(merging);
	assert.ok(delivered.type === "delivered");
	assert.deepEqual([delivered.commit, delivered.stayed.length, run.plans[0].status], [tip(repo), 1, "merged"]);
	git(demo, "worktree", "unlock", demo);
	assert.deepEqual(await go(merging), { type: "delivered", commit: tip(repo), stayed: [] });
	assert.deepEqual(await go(merging), { type: "delivered", commit: tip(repo), stayed: [] });
});

const notCommitted: Record<string, (demo: string) => void> = {
	"an edit": (demo) => write(demo, { "a.txt": "repaired" }),
	"a staged edit": (demo) => { write(demo, { "a.txt": "repaired" }); git(demo, "add", "a.txt"); },
	"a new file": (demo) => write(demo, { "repair.txt": "" }),
	"a new file that git is set not to show": (demo) => { git(demo, "config", "status.showUntrackedFiles", "no"); write(demo, { "repair.txt": "" }); },
};
for (const [name, repair] of Object.entries(notCommitted))
	test(`${name} in the integration worktree cannot make a check green for the merge`, async (t) => {
		const { repo, run, demo, go } = await ended(t);
		run.setup!.checks = [{ name: "test", source: "AGENTS.md", at: ["plan"], paths: [], command: "grep repaired a.txt || test -e repair.txt", fresh: false, timeout_min: 1 }];
		const main = tip(repo);
		await go(syncing);
		repair(demo);
		const before = look(demo);
		for (const work of [verifying, merging]) { // someone can also write it after the checks
			const said = await go(work);
			assert.equal(said.type, "refused", work.do);
			assert.match(reason(said), /demo has files that are not committed \((a|repair)\.txt\)/);
		}
		assert.deepEqual([tip(repo), look(demo)], [main, before]);
	});

test("only the commit that was checked is merged", async (t) => {
	const { repo, run, demo, go } = await ended(t);
	await go(syncing);
	const checked = await go(verifying);
	assert.ok(checked.type === "checked");
	run.deliveries[0].checks = { stage: "main", results: [], prompts: [], compared: [], changes: 0, after: null, commit: checked.commit };
	const main = tip(repo);
	commit(demo, { "late.txt": "x" });
	const said = await go(merging);
	assert.equal(said.type, "refused");
	assert.match(reason(said), /demo got new commits after the checks/);
	assert.equal(tip(repo), main);
	git(demo, "reset", "-q", "--hard", "HEAD^");
	assert.equal((await go(merging)).type, "delivered");
	assert.equal((await go(merging)).type, "delivered"); // repeated, when the branch is gone
});

test("what a check of a host that died has changed is put back, and refuses nothing", async (t) => {
	const { run, demo, go, dir, at } = await ended(t);
	const warnings: string[] = [];
	at.warn = (text) => warnings.push(text);
	const began = path.join(makeTmp(t), "began");
	const checks = (command: string): Check[] => [{ name: "test", source: "AGENTS.md", at: ["plan"], paths: [], command, fresh: false, timeout_min: 1 }];
	run.setup!.checks = checks(`echo x > a.txt; touch ${began}; sleep 60`);
	const from = (file: string) => JSON.stringify(new URL(`../io/${file}`, import.meta.url).href);
	const script = `
		import { runDir } from ${from("dir.ts")};
		import { doWork } from ${from("work.ts")};
		const [run, root] = JSON.parse(process.argv[1]);
		await doWork({ do: "verify", plan: "main" }, { run, dir: runDir(root), warn() {} });
	`;
	const host = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify([run, dir.root])], { stdio: "ignore" });
	await until(() => fs.existsSync(began) || host.exitCode !== null, "the check runs");
	assert.equal(host.exitCode, null);
	host.kill("SIGKILL");
	await once(host, "exit");
	assert.equal(read(demo, "a.txt"), "x\n");
	run.setup!.checks = checks("grep run a.txt");
	const checked = await go(verifying);
	assert.ok(checked.type === "checked", reason(checked));
	assert.deepEqual([checked.results.map((r) => r.ok), look(demo).status], [[true], ""]);
	assert.deepEqual([warnings.length, undone(dir, demo)], [1, { "a.txt": "x\n" }]);
});

test("the checks for the main branch are all commands, and the prompts for a plan when there is something that no plan's checks saw", async (t) => {
	const { repo, run, demo, go } = await ended(t);
	const notes = path.join(makeTmp(t), "notes");
	const asked = (name: string, at: Check["at"], paths: string[]) => ({ name, source: "AGENTS.md", at, paths });
	const command = (name: string, at: Check["at"], paths: string[] = []): Check =>
		({ ...asked(name, at, paths), command: `echo "${name} $(basename "$PWD")" >> ${notes}`, fresh: false, timeout_min: 1 });
	const prompt = (name: string, at: Check["at"], paths: string[] = []): Check => ({ ...asked(name, at, paths), prompt: "Look." });
	run.setup!.checks = [
		command("test", ["plan"]), command("load", ["end"]), command("new", ["end"], ["new.txt"]), command("docs", ["plan"], ["c.txt"]),
		prompt("look", ["plan"]), prompt("web", ["plan"], ["a.txt"]), prompt("shop", ["plan"], ["c.txt"]), prompt("tour", ["end"]),
	];
	const theirs = { "c.txt": "owner" }; // the main branch's own change touches no check
	for (const [change, moved, prompts] of [
		[() => {}, false, []],
		[() => commit(demo, { "owner.txt": "" }), false, ["look", "web"]], // someone did this after the last merge
		[() => commit(repo, theirs), true, ["look", "web"]],
		[() => {}, true, ["look", "web"]],
	] as [() => void, boolean, string[]][]) {
		change();
		run.deliveries = [anOrder(1)];
		assert.deepEqual(await go(syncing), { type: "synced", moved });
		run.deliveries = [{ ...anOrder(1), moved }];
		const checked = await go(verifying);
		assert.ok(checked.type === "checked" && checked.plan === "main");
		assert.deepEqual([checked.results.map((r) => [r.check, r.ok]), checked.prompts], [[["test", true], ["load", true], ["new", true]], prompts]);
	}
	assert.equal(fs.readFileSync(notes, "utf8"), "test demo\nload demo\nnew demo\n".repeat(3)); // the same content once
});

test("a sync that brings a lock file installs before the checks, also when a session merged, and again after a failure", async (t) => {
	const { repo, run, demo, merge, go } = await ended(t);
	const notes = path.join(makeTmp(t), "notes");
	const installs = () => (fs.existsSync(notes) ? fs.readFileSync(notes, "utf8") : "");
	run.setup!.install_command = `echo "$(basename "$PWD") $(cat package-lock.json)" >> ${notes}`;
	commit(repo, { "c.txt": "owner" });
	assert.equal((await go(syncing)).type, "synced");
	assert.equal(installs(), "");
	commit(repo, { "package-lock.json": "1" });
	git(demo, "merge", "-q", "main"); // as a session does
	assert.equal((await go(syncing)).type, "synced");
	assert.equal(installs(), "demo 1\n");

	const good = run.setup!.install_command;
	run.setup!.install_command = "echo no network; exit 7";
	const failed = await go(syncing);
	assert.equal(failed.type, "refused");
	assert.match(reason(failed), /install command failed.*no network/s);
	await merge("feedback-1", { "f.txt": "f" });
	run.setup!.install_command = good;
	assert.equal((await go(syncing)).type, "synced");
	assert.equal(installs(), "demo 1\ndemo 1\n");
});

test("a conflict is an event of its own", async (t) => {
	const { repo, go } = await ended(t);
	commit(repo, { "a.txt": "owner" });
	assert.deepEqual(await go(syncing), { type: "sync_conflict", reason: "main does not merge into demo: conflicts in a.txt" });
});

for (const [name, set, why] of [
	["is gone", (demo, repo) => git(repo, "worktree", "remove", "--force", demo), /integration worktree .*demo is gone/],
	["is a plain folder", (demo, repo) => {
		git(repo, "worktree", "remove", "--force", demo);
		git(repo, "switch", "-q", "demo"); // git would answer for this checkout
		write(demo, { "x.txt": "mine" });
	}, /integration worktree .*demo is gone.*no worktree of git/s],
	["is on another branch", (demo) => git(demo, "switch", "-q", "-c", "other"), /is on other, not on demo/],
	["has a staged file", (demo) => { write(demo, { "a.txt": "mine" }); git(demo, "add", "a.txt"); }, /has staged files \(a\.txt\)/],
	["has an edit in the way", (demo) => write(demo, { "c.txt": "mine" }), /local changes.*c\.txt/s],
	["has a killed git's lock", (demo, repo) => write(repo, { ".git/worktrees/demo/index.lock": "" }), /index\.lock is a lock of git/],
] as [string, (demo: string, repo: string) => unknown, RegExp][])
	test(`an integration worktree that ${name} refuses the sync and stays as it is`, async (t) => {
		const { repo, demo, go } = await ended(t);
		commit(repo, { "c.txt": "owner" });
		set(demo, repo);
		const see = () => [look(repo), fs.existsSync(demo) && look(demo)];
		const before = see();
		const said = await go(syncing);
		assert.equal(said.type, "refused");
		assert.match(reason(said), why);
		assert.equal(new Set(reason(said).split("\n")).size, reason(said).split("\n").length, reason(said)); // nothing is said twice
		assert.deepEqual(see(), before);
	});

for (const [whose, resolved] of [["of a session that died", false], ["that the owner resolved and did not commit", true]] as [string, boolean][])
	test(`the merge ${whose} is dropped with a copy that the report names, and the conflict is told again`, async (t) => {
		const { repo, dir, at, demo, go } = await ended(t);
		const warnings: string[] = [];
		at.warn = (text) => warnings.push(text);
		commit(repo, { "a.txt": "owner" });
		assert.throws(() => git(demo, "merge", "-q", "main"));
		if (resolved) write(demo, { "a.txt": "both" });
		if (resolved) git(demo, "add", "a.txt");
		const text = read(demo, "a.txt");
		assert.equal((await go(syncing)).type, "sync_conflict");
		assert.deepEqual([look(demo).status, undone(dir, demo)], ["", { "a.txt": text }]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /a merge there was not finished.*verify\/undone\/demo$/);
	});

test("whatever goes wrong in a delivery's work, it is refused with the reason", async (t) => {
	const { repo, run, go } = await ended(t);
	git(repo, "config", "--unset", "user.email");
	git(repo, "config", "user.useConfigOnly", "true");
	const main = tip(repo);
	const nobody = await go(merging);
	assert.equal(nobody.type, "refused");
	assert.match(reason(nobody), /user\.email/);
	assert.equal(tip(repo), main);
	run.setup!.lane_env = [];
	run.main_branch = "gone";
	for (const work of [syncing, verifying, merging]) {
		const said = await go(work);
		assert.equal(said.type, "refused");
		assert.match(reason(said), work === verifying ? /lane 0/ : /branch gone does not exist/);
	}
	run.setup = null;
	for (const work of [syncing, verifying, merging]) assert.equal((await go(work)).type, "refused");
});

test("a delivery's work that is aborted reports nothing", async (t) => {
	const { at, repo, go } = await ended(t);
	const main = tip(repo);
	at.signal = AbortSignal.abort();
	for (const work of [syncing, verifying, merging]) await assert.rejects(go(work), { name: "AbortError" });
	assert.equal(tip(repo), main);
});

test("syncMain, mergeMain, and cleanUp target Delivery.target instead of main_branch", async (t) => {
	const { repo, run, sync } = await ended(t);
	const mainBefore = tip(repo, "main");
	git(repo, "branch", "release", mainBefore);
	run.deliveries = [{ ...anOrder(1), target: "release" }];
	assert.deepEqual(await sync(), { moved: false });
	const merged = mergeMain(run);
	assert.ok("commit" in merged);
	assert.equal(tip(repo, "main"), mainBefore); // main untouched
	assert.equal(tip(repo, "release"), merged.commit);
	assert.equal(git(repo, "show", "release:a.txt"), "run");
	assert.deepEqual([cleanUp(run), branches(repo).sort()], [[], ["main", "release"]]);
});

test("syncMain and mergeMain refuse when Delivery.target does not exist", async (t) => {
	const { run, sync } = await ended(t);
	run.deliveries = [{ ...anOrder(1), target: "no-such-branch" }];
	assert.match(reason(await sync()), /branch no-such-branch does not exist/);
	assert.match(reason(mergeMain(run)), /branch no-such-branch does not exist/);
});

test("delivery prompt checks run when Delivery.target is behind base_commit", async (t) => {
	const { repo, run, go } = await ended(t);
	const prompt = (name: string, paths: string[] = []): Check => ({ name, source: "AGENTS.md", at: ["plan"], paths, prompt: "Look." });
	run.setup!.checks = [prompt("security", ["c.txt"]), prompt("other", ["other.txt"])];
	// `ended` added c.txt in base_commit after the initial commit, while the plan only touched a.txt and new.txt.
	git(repo, "branch", "release", `${run.base_commit}~1`);
	run.deliveries = [{ ...anOrder(1), target: "release" }];
	assert.deepEqual(await go(syncing), { type: "synced", moved: false });
	run.deliveries = [{ ...anOrder(1), target: "release", moved: false }];
	const behind = await go(verifying);
	assert.ok(behind.type === "checked" && behind.plan === "main");
	assert.deepEqual(behind.prompts, ["security"]);

	// When the target branch is at base_commit, prompt checks are not re-run.
	git(repo, "branch", "-f", "release", run.base_commit);
	const same = await go(verifying);
	assert.ok(same.type === "checked" && same.plan === "main");
	assert.deepEqual(same.prompts, []);
});
