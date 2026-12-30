import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { type FillLine, NO_PARENT } from "../../worktree/fill.ts";
import { apply } from "../core/apply.ts";
import { lastRun, verdict } from "../core/checks.ts";
import { newPlan } from "../core/plans.ts";
import type { Check, PromptCheck, Setup } from "../core/state.ts";
import { Activity } from "../io/activity.ts";
import { runDir } from "../io/dir.ts";
import { openIntegration, stale } from "../io/git.ts";
import { doWork, isWarm, type RepoWork, type WorkContext, type WorkEvent } from "../io/work.ts";
import { aRun, commit, git, makeRepo, makeTmp, type T, undone, write } from "./repo.ts";

const cloned = (entry: string): FillLine => ({ entry, status: "cloned", detail: "from /r" });

for (const [name, command, lines, warm] of [
	["npm ci with its folder cloned", "npm ci --no-audit", [cloned("node_modules")], true],
	["another entry has no parent folder here", "npm ci", [cloned("node_modules"), { entry: "x/y", status: "skipped", detail: NO_PARENT }], true],
	["another entry was not cloned", "npm ci", [cloned("node_modules"), { entry: "x", status: "unfilled", detail: "aborted" }], false],
	["the folder was there already", "npm ci", [{ entry: "node_modules", status: "kept", detail: "already present" }], false],
	["only another folder was cloned", "npm ci", [cloned("app/node_modules")], false],
	["a command that does more", "npm ci && npm run build", [cloned("node_modules")], false],
	["a flag that names another folder", "npm ci --prefix=app", [cloned("node_modules")], false],
	["another tool", "bundle install", [cloned("node_modules")], false],
	["nothing was cloned", "npm ci", [], false],
] as [string, string, FillLine[], boolean][])
	test(`warm: ${name}`, () => assert.equal(isWarm({ includeFile: null, lines }, command), warm));

/** A run with one plan, `core`, in a repository of its own. Its commands note where and with what they ran. */
function setUp(t: T, setup: Partial<Setup> = {}) {
	const repo = makeRepo(t);
	const tmp = makeTmp(t);
	const notes = path.join(tmp, "notes");
	const say = (what: string) => `echo "${what} $(basename "$PWD") [$LANE]" >> ${notes}`;
	const check: Check = { name: "test", source: "AGENTS.md", at: ["plan"], command: say("test"), paths: [], fresh: false, timeout_min: 1 };
	const run = aRun(repo, {
		...openIntegration(repo, "demo", "main"),
		plans: [newPlan(1, "split", { slug: "core", scope: "core", depends_on: [], paths: [], stop_point: null })],
		setup: { install_command: say("install"), checks: [check], env: { LANE: "0" }, lane_env: [{}, { LANE: "1" }], pi_flags: [], ...setup },
	});
	const warnings: string[] = [];
	const at: WorkContext = { run, dir: runDir(path.join(tmp, "run")), warn: (text) => warnings.push(text) };
	return {
		repo, at, warnings, say, check,
		demo: run.integration_worktree,
		plan: () => at.run.plans[0],
		list: () => (fs.existsSync(notes) ? fs.readFileSync(notes, "utf8").trim().split("\n") : []),
		/** As the host will: the work is recorded, done, and its result applied. */
		async go(work: RepoWork): Promise<WorkEvent> {
			at.run = apply(at.run, { at: "2026-01-01T00:00:00Z", type: "intended", work, session_id: null });
			const event = await doWork(work, at);
			at.run = apply(at.run, { at: "2026-01-01T00:00:00Z", ...event });
			return event;
		},
	};
}

const prompted = (name: string, x: Partial<PromptCheck> = {}): PromptCheck =>
	({ name, source: "AGENTS.md", at: ["plan"], paths: [], prompt: `/skill:${name}`, ...x });
const oks = (event: WorkEvent) => ("results" in event ? event.results.map((r) => [r.check, r.ok]) : event);
const reason = (event: WorkEvent) => ("reason" in event ? event.reason : "");
const start: RepoWork = { do: "start_plan", plan: 1, lane: 0 };
const merge: RepoWork = { do: "merge", plan: 1 };

test("a plan goes from the baseline to its merge, and the same content is checked once", async (t) => {
	const { repo, at, go, list, warnings, plan } = setUp(t);
	assert.deepEqual(oks(await go({ do: "baseline" })), [["test", true]]);
	assert.deepEqual(await go(start), {
		type: "plan_started", plan: 1, branch: "demo-1-core", worktree: path.join(repo, ".worktrees/demo-1-core"),
	});
	assert.deepEqual(oks(await go({ do: "verify", plan: 1, stage: "start" })), [["test", true]]);
	assert.deepEqual(list(), ["install demo [0]", "test demo [0]", "install demo-1-core [0]"]);
	commit(plan().worktree!, { "b.txt": "b" });
	assert.deepEqual(oks(await go({ do: "verify", plan: 1, stage: "merge" })), [["test", true]]);
	const merged = await go(merge);
	assert.deepEqual(merged, { type: "merged", plan: 1, commit: git(repo, "rev-parse", "demo"), leaked_plan_files: [], stayed: null });
	assert.deepEqual([plan().status, list().slice(3), warnings], ["merged", ["test demo-1-core [0]"], []]);
	assert.equal(fs.existsSync(path.join(repo, ".worktrees/demo-1-core")), false);
	assert.deepEqual(oks(await doWork({ do: "baseline" }, at)), [["test", true]]); // the merge has the plan's content
	assert.equal(list().filter((line) => line.startsWith("test")).length, 2);
});

test("the activity log has the install, the checks and the merge of a work, each under its place", async (t) => {
	const s = setUp(t);
	s.at.activity = new Activity(s.at.dir.activity, { poll_ms: 10 });
	const labels = () => fs.readFileSync(s.at.dir.activity, "utf8").split("\n").filter((l) => l.includes("] === started ")).map((l) => l.slice(0, l.indexOf("]") + 1));
	await s.go({ do: "baseline" });
	assert.deepEqual(labels(), ["[baseline install]", "[baseline test]"]);
	await s.go({ do: "start_plan", plan: 1, lane: 0 });
	commit(s.plan().worktree!, { "core.txt": "c\n" });
	await s.go({ do: "verify", plan: 1, stage: "merge" });
	await s.go({ do: "merge", plan: 1 });
	assert.deepEqual(labels().slice(2), ["[p1 install]", "[p1 test]", "[p1 merge]"]);
	assert.match(fs.readFileSync(s.at.dir.activity, "utf8"), /\n\[p1 merge\] === started \S+: `'git' 'merge' '--no-ff' /);
});

test("the second lane's variables reach its install command and its checks", async (t) => {
	const { go, list } = setUp(t);
	await go({ ...start, lane: 1 });
	await go({ do: "verify", plan: 1, stage: "start" });
	assert.deepEqual(list(), ["install demo-1-core [1]", "test demo-1-core [1]"]);
});

test("an install command that fails ends the baseline, or the start of a plan", async (t) => {
	const { go } = setUp(t, { install_command: "echo no network; exit 7" });
	const baseline = await go({ do: "baseline" });
	assert.equal(baseline.type, "baseline_failed");
	assert.match(reason(baseline), /exit 7.*no network/s);
	const started = await go(start);
	assert.deepEqual([started.type, "leftover" in started && started.leftover], ["start_failed", false]);
	assert.match(reason(started), /exit 7/);
});

test("a branch with commits of an earlier attempt is reported as such", async (t) => {
	const { repo, go } = setUp(t);
	git(repo, "switch", "-q", "-c", "demo-1-core", "demo");
	commit(repo, { "b.txt": "b" });
	git(repo, "switch", "-q", "main");
	const started = await go(start);
	assert.deepEqual([started.type, "leftover" in started && started.leftover], ["start_failed", true]);
});

for (const [file, again] of [
	["package-lock.json", true], ["patches/x.patch", true], ["app/yarn.lock", true], ["src/patches.ts", false],
] as const)
	test(`after a merge of ${file} the integration worktree is ${again ? "" : "not "}installed again`, async (t) => {
		const { go, list, plan } = setUp(t);
		await go(start);
		commit(plan().worktree!, { [file]: "x" });
		assert.equal((await go(merge)).type, "merged");
		assert.equal(list().includes("install demo [0]"), again);
	});

test("an install command that rewrites a tracked file does not stand in the way of a merge", async (t) => {
	const { demo, go, plan } = setUp(t, { install_command: "echo rewritten > a.txt" });
	await go({ do: "baseline" });
	await go(start);
	assert.equal(git(plan().worktree!, "status", "--porcelain"), "");
	commit(plan().worktree!, { "a.txt": "plan 1" });
	assert.equal((await go(merge)).type, "merged");
	assert.equal(fs.readFileSync(path.join(demo, "a.txt"), "utf8"), "plan 1");
});

test("a merge stays a merge when what follows it fails", async (t) => {
	const { repo, at, go, plan, warnings } = setUp(t);
	await go(start);
	commit(plan().worktree!, { "package-lock.json": "{}" });
	git(repo, "worktree", "lock", plan().worktree!);
	at.run.setup!.install_command = "exit 7";
	assert.equal((await go(merge)).type, "merged");
	assert.match(plan().merged!.stayed!, /plan 1 is still there/);
	assert.equal(warnings.length, 1); // what stayed is no lasting one
	assert.match(warnings[0], /exit 7/);
});

test("checks that cannot be done at all are red, not left out", async (t) => {
	const { at, go } = setUp(t);
	await go(start);
	at.run.plans[0].lane = 5;
	const checked = await go({ do: "verify", plan: 1, stage: "merge" });
	assert.deepEqual(oks(checked), [["test", false]]);
	assert.match(fs.readFileSync("results" in checked ? checked.results[0].log : "", "utf8"), /lane 5/);
});

test("a check for the end stays out of a plan's merge, and is in the baseline and at the end", async (t) => {
	const { at, go, list, plan, say, check } = setUp(t);
	const atEnd = (name: string, paths: string[] = []): Check => ({ ...check, name, command: say(name), at: ["end"], paths });
	at.run.setup!.checks = [check, atEnd("load"), atEnd("docs", ["b.txt"]), atEnd("web", ["web"])];
	assert.deepEqual(oks(await go({ do: "baseline" })), [["test", true], ["load", true], ["docs", true], ["web", true]]);
	await go(start);
	assert.deepEqual(oks(await go({ do: "verify", plan: 1, stage: "start" })), [["test", true]]);
	commit(plan().worktree!, { "b.txt": "b" });
	assert.deepEqual(oks(await go({ do: "verify", plan: 1, stage: "merge" })), [["test", true]]);
	await go(merge);
	const before = list().length;
	const checked = await doWork({ do: "verify", plan: "end" }, at);
	assert.deepEqual([checked.type, "plan" in checked && checked.plan, oks(checked)], ["checked", "end", [["load", true], ["docs", true]]]);
	assert.deepEqual(list().slice(before), ["load demo [0]", "docs demo [0]"]);
});

test("a plan's checks name the prompt checks that its changes touch", async (t) => {
	const { at, go, plan } = setUp(t);
	at.run.setup!.checks = [
		prompted("look", { paths: ["b.txt"] }), prompted("web", { paths: ["web"] }), prompted("call"),
		prompted("tour", { at: ["end"], paths: ["b.txt"] }), prompted("shop", { at: ["end"], paths: ["web"] }),
	];
	const named = (event: WorkEvent) => ("prompts" in event ? [event.results, event.prompts] : event);
	await go(start);
	assert.deepEqual(named(await go({ do: "verify", plan: 1, stage: "start" })), [[], []]); // no step exists yet
	commit(plan().worktree!, { "b.txt": "b" });
	assert.deepEqual(named(await go({ do: "verify", plan: 1, stage: "merge" })), [[], ["look", "call"]]);
	await go(merge);
	assert.deepEqual(named(await doWork({ do: "verify", plan: "end" }, at)), [[], ["tour"]]);
});

test("only the commit that a plan's checks saw is merged", async (t) => {
	const { repo, at, go, plan } = setUp(t);
	const verify: RepoWork = { do: "verify", plan: 1, stage: "merge" };
	await go(start);
	assert.equal("commit" in (await go({ ...verify, stage: "start" })), false);
	const seen = commit(plan().worktree!, { "b.txt": "b" });
	const checked = await go(verify);
	assert.deepEqual([plan().check_runs.at(-1)!.commit, stale(at.run)], ["commit" in checked && checked.commit, []]);
	assert.equal(plan().check_runs.at(-1)!.commit, seen);
	commit(plan().worktree!, { "late.txt": "" });
	assert.deepEqual(stale(at.run), [1]);
	const demo = git(repo, "rev-parse", "demo");
	assert.deepEqual(await go(merge), {
		type: "merge_failed", plan: 1, reason: `demo-1-core is no longer at the commit that the checks saw (${seen})`, stale: true,
	});
	assert.deepEqual([plan().status, git(repo, "rev-parse", "demo")], ["running", demo]);
	await go(verify);
	assert.deepEqual(stale(at.run), []);
	const before = structuredClone(at.run);
	assert.equal((await go(merge)).type, "merged");
	assert.deepEqual(stale(at.run), []);
	at.run = before; // a host that died before it saved the merge
	assert.equal((await go(merge)).type, "merged");
});

test("files that are not committed in a plan's worktree: no check is green, and nothing merges", async (t) => {
	const { at, go, plan } = setUp(t);
	const verify: RepoWork = { do: "verify", plan: 1, stage: "merge" };
	const files = /the worktree \S+demo-1-core has files that are not committed \(mine\.txt\): commit them, or move out what you made yourself/;
	await go(start);
	const { worktree } = plan();
	commit(worktree!, { "b.txt": "b", ".gitignore": "*.log\n" });
	write(worktree!, { "x.log": "ignored" });
	const before = structuredClone(at.run);
	write(worktree!, { "mine.txt": "" });
	const checked = await go(verify);
	assert.deepEqual([oks(checked), "commit" in checked], [[["test", false]], false]);
	assert.match(fs.readFileSync("results" in checked ? checked.results[0].log : "", "utf8"), files);

	at.run = before;
	fs.rmSync(path.join(worktree!, "mine.txt"));
	assert.deepEqual(oks(await go(verify)), [["test", true]]);
	assert.deepEqual(stale(at.run), []);
	write(worktree!, { "mine.txt": "" }); // someone can also write it after the checks
	assert.deepEqual(stale(at.run), [1]);
	const refused = await go(merge);
	assert.deepEqual([refused.type, "stale" in refused && refused.stale, plan().status], ["merge_failed", true, "running"]);
	assert.match(reason(refused), files);
	fs.rmSync(path.join(worktree!, "mine.txt"));
	assert.equal((await go(merge)).type, "merged");
});

test("a plan whose last checks could not be done is not merged", async (t) => {
	const { repo, at, go, plan } = setUp(t);
	await go(start);
	commit(plan().worktree!, { "b.txt": "b" });
	const demo = git(repo, "rev-parse", "demo");
	const run = { stage: "merge" as const, results: [], prompts: [], compared: [], changes: 0, after: null };
	at.run.plans[0].check_runs = [{ ...run, not_done: "no room on the disk" }];
	assert.deepEqual(stale(at.run), [1]); // so they are tried again
	assert.deepEqual(await go(merge), {
		type: "merge_failed", plan: 1, reason: "the last checks of demo-1-core could not be done: no room on the disk", stale: true,
	});
	assert.equal(git(repo, "rev-parse", "demo"), demo);
	await go({ do: "verify", plan: 1, stage: "merge" });
	assert.equal((await go(merge)).type, "merged");
});

test("without a check for its merge, files that are not committed do not hold a plan, and stay in its worktree", async (t) => {
	const { at, go, plan } = setUp(t, { checks: [] });
	await go(start);
	const { worktree } = plan();
	commit(worktree!, { "b.txt": "b" });
	write(worktree!, { "mine.txt": "mine" });
	await go({ do: "verify", plan: 1, stage: "merge" });
	assert.deepEqual([stale(at.run), (await go(merge)).type], [[], "merged"]);
	assert.equal(plan().merged!.stayed, `the worktree of plan 1 is still there: ${worktree} has files that are not committed (mine.txt)`);
	assert.equal(fs.readFileSync(path.join(worktree!, "mine.txt"), "utf8"), "mine");
});

test("a plan whose worktree is gone is merged when its branch is what the checks saw", async (t) => {
	const { repo, at, go, plan } = setUp(t);
	await go(start);
	commit(plan().worktree!, { "b.txt": "b" });
	await go({ do: "verify", plan: 1, stage: "merge" });
	fs.rmSync(plan().worktree!, { recursive: true });
	assert.deepEqual([stale(at.run), (await go(merge)).type, git(repo, "show", "demo:b.txt")], [[], "merged", "b"]);
});

test("files that are not committed in the integration worktree: the checks at the end are not done", async (t) => {
	const { at, list, check, say } = setUp(t);
	at.run.setup!.checks = [{ ...check, at: ["end"], command: say("load") }, prompted("tour", { at: ["end"] })];
	write(at.run.integration_worktree, { "mine.txt": "" });
	const { not_done, ...event } = (await doWork({ do: "verify", plan: "end" }, at)) as Extract<WorkEvent, { type: "checked" }>;
	assert.deepEqual(event, { type: "checked", plan: "end", results: [], prompts: [] });
	assert.match(not_done!, /the integration worktree \S+demo has files that are not committed \(mine\.txt\)/);
	assert.deepEqual(list(), []);
});

test("a file that a check itself writes holds neither its plan nor the checks at the end", async (t) => {
	const { at, go, plan, check } = setUp(t);
	at.run.setup!.checks = [{ ...check, at: ["plan", "end"], command: "echo x > coverage.txt" }];
	await go(start);
	commit(plan().worktree!, { "b.txt": "b" });
	for (let i = 0; i < 2; i++) assert.deepEqual(oks(await go({ do: "verify", plan: 1, stage: "merge" })), [["test", true]]);
	assert.deepEqual([stale(at.run), (await go(merge)).type], [[], "merged"]);
	for (let i = 0; i < 2; i++) assert.deepEqual(oks(await doWork({ do: "verify", plan: "end" }, at)), [["test", true]]);
});

test("a worktree that git cannot read does not stop the look at the run, and is not merged", async (t) => {
	const { repo, at, go, plan } = setUp(t);
	await go(start);
	commit(plan().worktree!, { "b.txt": "b" });
	await go({ do: "verify", plan: 1, stage: "merge" });
	write(repo, { ".git/worktrees/demo-1-core/index": "broken" });
	assert.deepEqual([stale(at.run), (await go(merge)).type], [[], "merge_failed"]);
});

test("the end of the run is stale when the integration branch got a commit after its checks", async (t) => {
	const { repo, at, go } = setUp(t);
	at.run.audits = [{
		g: 1, commit: at.run.head, steps: [], file: null, gaps: [], checks: null, closed: false, gap_plan: null, incomplete: false, checked_stops: [],
	}];
	assert.deepEqual(stale(at.run), []);
	const checked = await doWork({ do: "verify", plan: "end" }, at);
	assert.ok(checked.type === "checked");
	at.run.audits[0].checks = { stage: "end", results: [], prompts: [], compared: [], changes: 0, after: null, commit: checked.commit };
	assert.deepEqual([checked.commit, stale(at.run)], [git(repo, "rev-parse", "demo"), []]);
	commit(at.run.integration_worktree, { "b.txt": "b" });
	assert.deepEqual(stale(at.run), ["end"]);
	at.run.audits[0].checks.commit = git(repo, "rev-parse", "demo");
	assert.deepEqual(stale(at.run), []);
	write(at.run.integration_worktree, { "mine.txt": "" });
	assert.deepEqual(stale(at.run), ["end"]);
	at.run.audits[0].closed = true;
	assert.deepEqual(stale(at.run), []);
});

test("the checks at the end leave out what only the main branch's commits touch", async (t) => {
	const { at, go, plan, say, check } = setUp(t);
	const atEnd = (name: string, paths: string[]) => ({ ...check, name, command: say(name), at: ["end"], paths }) as Check;
	at.run.setup!.checks = [
		atEnd("ours", ["b.txt"]), atEnd("theirs", ["owner.txt"]),
		prompted("tour", { at: ["end"], paths: ["b.txt"] }), prompted("shop", { at: ["end"], paths: ["owner.txt"] }),
	];
	await go(start);
	commit(plan().worktree!, { "b.txt": "b" });
	await go(merge);
	commit(at.run.main_checkout, { "owner.txt": "" });
	git(at.run.integration_worktree, "merge", "-q", "--no-edit", "main"); // as a refused merge into the main branch leaves it
	const checked = await doWork({ do: "verify", plan: "end" }, at);
	assert.deepEqual([oks(checked), "prompts" in checked && checked.prompts], [[["ours", true]], ["tour"]]);
	// With the paths that left them out: a change of the setup that keeps those would leave them out again.
	assert.deepEqual("left_out" in checked && checked.left_out, [{ check: "theirs", paths: ["owner.txt"] }, { check: "shop", paths: ["owner.txt"] }]);
});

test("prompt checks that cannot be looked at are red, not left out", async (t) => {
	const { at, go, plan } = setUp(t);
	at.run.setup!.checks = [prompted("look", { paths: ["web"] }), prompted("call", { at: ["end"] })];
	await go(start);
	at.run.plans[0].lane = 5;
	const red = (event: WorkEvent) => ("prompts" in event ? [oks(event), event.prompts] : event);
	assert.deepEqual(red(await go({ do: "verify", plan: 1, stage: "start" })), [[], []]);
	const checked = await go({ do: "verify", plan: 1, stage: "merge" });
	assert.deepEqual(red(checked), [[["look", false]], ["look"]]);
	assert.match(fs.readFileSync("results" in checked ? checked.results[0].log : "", "utf8"), /lane 5/);
	const { green, failing } = verdict(at.run, lastRun(plan())!);
	assert.deepEqual([green, failing], [false, ["look"]]);
	at.run.setup!.lane_env = [];
	assert.deepEqual(red(await doWork({ do: "verify", plan: "end" }, at)), [[["call", false]], ["call"]]);
});

test("a prompt check whose skill is not there ends the baseline", async (t) => {
	const { at, list, check } = setUp(t);
	at.run.setup!.checks = [
		check, prompted("app", { prompt: "/skill:look the app" }), prompted("call", { at: ["end"] }), prompted("plain", { prompt: "Open the app." }),
	];
	at.skills = () => ["look"];
	assert.deepEqual(await doWork({ do: "baseline" }, at), {
		type: "baseline_failed", reason: "the check call cannot run: there is no skill call here",
	});
	assert.deepEqual(list(), ["install demo [0]"]); // no check ran
	at.skills = () => ["look", "call"];
	assert.deepEqual(oks(await doWork({ do: "baseline" }, at)), [["test", true]]);
	at.skills = undefined; // nothing is known about skills
	assert.equal((await doWork({ do: "baseline" }, at)).type, "baseline_done");
});

test("a merge that a killed git's lock stops says which file to remove", async (t) => {
	const { repo, go, plan } = setUp(t);
	await go(start);
	commit(plan().worktree!, { "b.txt": "b" });
	const lock = path.join(repo, ".git/worktrees/demo/index.lock");
	write(repo, { ".git/worktrees/demo/index.lock": "" });
	const failed = await go(merge);
	assert.equal(failed.type, "merge_failed");
	assert.match(reason(failed), /index\.lock.*remove/s);
	assert.ok(reason(failed).endsWith(`\n${lock} is a lock of git: when no git runs in this repo, remove it`), reason(failed));
	assert.ok(fs.existsSync(lock)); // it may be that of a git at work
	fs.rmSync(lock);
	assert.equal((await go(merge)).type, "merged");
});

test("a start that a killed git's folder stops says which folder to remove", async (t) => {
	const { repo, go } = setUp(t);
	const folder = path.join(repo, ".worktrees/demo-1-core");
	write(repo, { ".worktrees/demo-1-core/a.txt": "" });
	const failed = await go(start);
	assert.equal(failed.type, "start_failed");
	assert.ok(reason(failed).includes(`\n${folder} is no worktree of git`), reason(failed));
});

test("the copies of an earlier host are named with the next work, whatever becomes of it", async (t) => {
	const { at, go, warnings } = setUp(t, { install_command: "exit 7" });
	// That host was stopped before it could say so. One warning for a worktree, however often a command wrote there.
	write(at.dir.verify, { "undone/demo/2026-01/a.txt": "mine", "undone/demo/2026-02/a.txt": "mine" });
	assert.equal((await go({ do: "baseline" })).type, "baseline_failed");
	assert.deepEqual([warnings.length, warnings[0].includes(path.join(at.dir.verify, "undone/demo"))], [1, true]);
});

test("what could not be copied is still there, and the warning does not say that it was undone", async (t) => {
	const { demo, go, warnings, check, at } = setUp(t);
	at.run.setup!.checks = [{ ...check, command: "echo x > a.txt; echo s > secret.txt; chmod 0 secret.txt" }];
	assert.match(reason(await go({ do: "baseline" })), /secret\.txt/);
	assert.equal(git(demo, "status", "--porcelain"), "M a.txt\n?? secret.txt");
	assert.equal(warnings.length, 1);
	assert.doesNotMatch(warnings[0], /undid/);
	assert.match(warnings[0], /If one of yours is gone, its copy is in /);
});

test("an aborted work reports nothing", async (t) => {
	const { at, go } = setUp(t);
	at.signal = AbortSignal.abort();
	for (const work of [{ do: "baseline" }, start] as RepoWork[]) await assert.rejects(go(work), { name: "AbortError" });
});

/** Does the work in a process of its own, as a host does, and kills that process once `file` is there. */
async function crash(work: RepoWork, { run, dir }: WorkContext, file: string): Promise<void> {
	const url = (name: string) => JSON.stringify(new URL(`../io/${name}.ts`, import.meta.url).href);
	const script = `
		import { runDir } from ${url("dir")};
		import { doWork } from ${url("work")};
		const { work, run, root } = JSON.parse(process.argv[1]);
		await doWork(work, { run, dir: runDir(root), warn() {} });
	`;
	const args = ["--input-type=module", "-e", script, JSON.stringify({ work, run, root: dir.root })];
	const host = spawn(process.execPath, args, { stdio: ["ignore", "inherit", "inherit"] });
	while (!fs.existsSync(file)) {
		assert.equal(host.exitCode, null, "the work ended before it reached the command");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	host.kill("SIGKILL");
	await once(host, "exit");
}

for (const [name, work, which, at_work, event] of [
	["a baseline's check", { do: "baseline" }, "check", "demo", "baseline_done"],
	["a plan's install", start, "install", "demo-1-core", "plan_started"],
	["a plan's check", { do: "verify", plan: 1, stage: "merge" }, "check", "demo-1-core", "checked"],
	["the install after a merge", merge, "install", "demo", "merged"],
] as [string, RepoWork, "check" | "install", string, WorkEvent["type"]][])
	test(`a host that died during ${name}: the command ends, its changes go, and the work is done again`, async (t) => {
		const { repo, at, go, plan, warnings } = setUp(t, { install_command: null });
		const worktree = path.join(repo, ".worktrees", at_work);
		if (work.do === "verify" || work.do === "merge") {
			await go(start);
			commit(plan().worktree!, { "package-lock.json": "{}" });
		}
		const tmp = makeTmp(t);
		const [pid, seen] = [path.join(tmp, "pid"), path.join(tmp, "seen")];
		// The first time it does not end. The second time it says whether the first one still runs, and what that left.
		const command = `if [ -e ${pid} ]; then (kill -0 $(cat ${pid}) 2> /dev/null && echo runs; git status --porcelain) > ${seen}; exit 0; fi
echo x > a.txt; touch snap.txt; echo $$ > ${pid}.tmp; mv ${pid}.tmp ${pid}; sleep 60`;
		const setup = at.run.setup!;
		if (which === "install") setup.install_command = command;
		else setup.checks[0].command = command;
		await crash(work, at, pid);
		write(worktree, { "mine.txt": "saved after the crash" });
		t.after(() => {
			try {
				process.kill(-Number(fs.readFileSync(pid, "utf8")), "SIGKILL");
			} catch {} // it has ended, as it should
		});

		const done = await doWork(work, at);
		assert.deepEqual([done.type, "results" in done ? oks(done) : []], [event, which === "check" ? [["test", true]] : []]);
		assert.equal(fs.readFileSync(seen, "utf8"), "");
		assert.equal(git(worktree, "status", "--porcelain"), "");
		assert.ok(!fs.readdirSync(at.dir.verify).some((file) => file.startsWith("running-")));
		assert.deepEqual(undone(at.dir, worktree), { "a.txt": "x\n", "snap.txt": "", "mine.txt": "saved after the crash" });
		assert.equal(warnings.length, 1);
		assert.ok(warnings[0].includes(path.join(at.dir.verify, "undone", at_work)), warnings[0]);
	});

const merged = (repo: string): WorkEvent => ({ type: "merged", plan: 1, commit: git(repo, "rev-parse", "demo"), leaked_plan_files: [], stayed: null });

for (const [name, theirs] of [
	["a clean worktree", {}], ["one with someone's changes", { "draft.md": "not committed", "c.txt": "edited" }],
] as [string, Record<string, string>][])
	test(`a host that died during a merge into ${name}: that merge ends, and the plan is merged once`, async (t) => {
		const { repo, demo, at, go, plan, warnings } = setUp(t, { install_command: null });
		commit(demo, { "c.txt": "c" });
		await go(start);
		commit(plan().worktree!, { "a.txt": "plan 1", "b.txt": "b" });
		git(repo, "config", "merge.autoStash", "true"); // someone's changes stay where they are, all the same
		write(demo, theirs);
		const before = git(demo, "status", "--porcelain");
		const pid = path.join(makeTmp(t), "pid");
		write(repo, { ".git/hooks/pre-merge-commit": `#!/bin/bash\n[ -e ${pid} ] && exit 0\necho $$ > ${pid}.tmp; mv ${pid}.tmp ${pid}; exec sleep 60\n` });
		fs.chmodSync(path.join(repo, ".git/hooks/pre-merge-commit"), 0o755);
		await crash(merge, at, pid);
		const hook = Number(fs.readFileSync(pid, "utf8"));
		assert.ok(hook > 1);
		const end = () => process.kill(hook, "SIGKILL");
		t.after(() => {
			try {
				end();
			} catch {} // it has ended, as it should
		});

		assert.deepEqual(await go(merge), merged(repo));
		assert.throws(end, { code: "ESRCH" });
		assert.deepEqual([git(repo, "rev-list", "--count", "--merges", "demo"), git(demo, "status", "--porcelain"), warnings], ["1", before, []]);
		for (const [file, text] of Object.entries(theirs)) assert.equal(fs.readFileSync(path.join(demo, file), "utf8"), text);
		assert.ok(!fs.readdirSync(at.dir.verify).some((file) => file.startsWith("running-")));
	});

test("a host that died together with git, which was writing a merge's files: the plan is merged", async (t) => {
	const { repo, demo, at, go, plan } = setUp(t, { install_command: null });
	await go(start);
	commit(plan().worktree!, { "a.txt": "plan 1", "b.txt": "b" });
	const began = path.join(makeTmp(t), "began");
	// git runs this for every file it writes, and waits for it.
	git(repo, "config", "filter.slow.smudge", `if [ -e ${began} ]; then cat; else touch ${began}; sleep 60; fi`);
	write(repo, { ".git/info/attributes": "b.txt filter=slow\n" });
	await crash(merge, at, began);
	const [running] = fs.readdirSync(at.dir.verify).filter((file) => file.startsWith("running-"));
	const group = Number(fs.readFileSync(path.join(at.dir.verify, running, "group"), "utf8"));
	assert.ok(group > 1);
	process.kill(-group, "SIGKILL"); // git cannot clean up
	assert.ok(fs.existsSync(path.join(repo, ".git/worktrees/demo/index.lock")));
	assert.notEqual(git(demo, "status", "--porcelain"), "");

	assert.deepEqual(await go(merge), merged(repo));
	assert.equal(git(demo, "status", "--porcelain"), "");
});

test("what someone changed in the integration worktree before the run stays", async (t) => {
	const { demo, go } = setUp(t, { install_command: "echo x > a.txt" });
	write(demo, { "draft.md": "not committed" });
	assert.equal((await go({ do: "baseline" })).type, "baseline_done");
	assert.equal(fs.readFileSync(path.join(demo, "draft.md"), "utf8"), "not committed");
});

test("a worktree cloned from another one is not installed again", async (t) => {
	const { repo, demo, go, plan } = setUp(t, { install_command: "npm ci" });
	const bin = makeTmp(t);
	const calls = path.join(bin, "calls");
	write(bin, { npm: `#!/bin/bash\nif [ "$2" = --dry-run ]; then echo 'up to date in 1s'; else echo "$*" >> ${calls}; fi\n` });
	fs.chmodSync(path.join(bin, "npm"), 0o755);
	const { PATH } = process.env;
	t.after(() => void (process.env.PATH = PATH));
	process.env.PATH = `${bin}:${PATH}`;
	commit(repo, { "package-lock.json": "{}", ".worktreeinclude": "node_modules\n", ".gitignore": "node_modules/\n" });
	write(repo, { "node_modules/x/index.js": "x" });
	git(demo, "merge", "-q", "main");
	assert.equal((await go(start)).type, "plan_started");
	assert.ok(fs.existsSync(path.join(plan().worktree!, "node_modules/x/index.js")));
	assert.equal(fs.existsSync(calls), false);
});
