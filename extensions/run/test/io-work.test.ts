import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { type FillLine, NO_PARENT } from "../../worktree/fill.ts";
import { apply } from "../core/apply.ts";
import { newPlan } from "../core/plans.ts";
import type { Check, Setup } from "../core/state.ts";
import { runDir } from "../io/dir.ts";
import { openIntegration } from "../io/git.ts";
import { doWork, isWarm, type RepoWork, type WorkContext, type WorkEvent } from "../io/work.ts";
import { aRun, commit, git, makeRepo, makeTmp, type T, write } from "./repo.ts";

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
	const check: Check = { name: "test", source: "AGENTS.md", command: say("test"), paths: [], fresh: false, timeout_min: 1 };
	const run = aRun(repo, {
		...openIntegration(repo, "demo", "main"),
		plans: [newPlan(1, "split", { slug: "core", scope: "core", depends_on: [], paths: [], stop_point: null })],
		setup: { install_command: say("install"), checks: [check], env: { LANE: "0" }, lane_env: [{}, { LANE: "1" }], pi_flags: [], ...setup },
	});
	const warnings: string[] = [];
	const at: WorkContext = { run, dir: runDir(path.join(tmp, "run")), warn: (text) => warnings.push(text) };
	return {
		repo, at, warnings,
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
	assert.deepEqual(merged, { type: "merged", plan: 1, commit: git(repo, "rev-parse", "demo"), leaked_plan_files: [] });
	assert.deepEqual([plan().status, list().slice(3), warnings], ["merged", ["test demo-1-core [0]"], []]);
	assert.equal(fs.existsSync(path.join(repo, ".worktrees/demo-1-core")), false);
	assert.deepEqual(oks(await doWork({ do: "baseline" }, at)), [["test", true]]); // the merge has the plan's content
	assert.equal(list().filter((line) => line.startsWith("test")).length, 2);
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
	assert.equal(warnings.length, 2);
	assert.match(warnings.join("\n"), /plan 1 is still there.*exit 7/s);
});

test("checks that cannot be done at all are red, not left out", async (t) => {
	const { at, go } = setUp(t);
	await go(start);
	at.run.plans[0].lane = 5;
	const checked = await go({ do: "verify", plan: 1, stage: "merge" });
	assert.deepEqual(oks(checked), [["test", false]]);
	assert.match(fs.readFileSync("results" in checked ? checked.results[0].log : "", "utf8"), /lane 5/);
});

test("an aborted work reports nothing", async (t) => {
	const { at, go } = setUp(t);
	at.signal = AbortSignal.abort();
	for (const work of [{ do: "baseline" }, start] as RepoWork[]) await assert.rejects(go(work), { name: "AbortError" });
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
