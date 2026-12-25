import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { type JobResult, JobTable } from "../../jobs/jobs.ts";
import { endLeftovers, type Jobs, runCommand, type Running } from "../io/command.ts";
import { writeJson } from "../io/dir.ts";
import { bootId } from "../io/lease.ts";
import { makeTmp, type T, write } from "./repo.ts";

function setUp(t: T) {
	const cwd = makeTmp(t);
	const log = path.join(cwd, "verify/x.log");
	return { cwd, log, o: { cwd, env: { A: "1 2" }, log, limit_min: 1 }, logged: () => fs.readFileSync(log, "utf8") };
}

function isRunning(pid: number): boolean {
	assert.ok(pid > 0);
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("a command runs in its folder with its variables, and both streams go to the log", async (t) => {
	const { cwd, log, o, logged } = setUp(t);
	const result = await runCommand('pwd; echo "[$A]" >&2', o);
	assert.deepEqual(result, { ok: true, timed_out: false, cannot_run: false, ending: "exit 0", tail: `${cwd}\n[1 2]` });
	assert.equal(logged(), `${cwd}\n[1 2]\n\n[exit 0]\n`);
	assert.deepEqual(fs.readdirSync(path.dirname(log)), ["x.log"]);
});

for (const [command, ending, cannot_run] of [
	["exit 3", "exit 3", false], ["kill -9 $$", "killed by SIGKILL", false], ["no-such-command-x", "exit 127", true],
] as const)
	test(`red: ${command}`, async (t) => {
		const { o, logged } = setUp(t);
		const result = await runCommand(command, o);
		assert.deepEqual([result.ok, result.timed_out, result.cannot_run, result.ending], [false, false, cannot_run, ending]);
		assert.ok(logged().endsWith(`\n[${ending}]\n`));
	});

test("a folder that is gone cannot run a command", async (t) => {
	const { o, logged } = setUp(t);
	const result = await runCommand("true", { ...o, cwd: "/no/such" });
	assert.deepEqual([result.ok, result.cannot_run], [false, true]);
	assert.match(logged(), /\/no\/such/);
});

test("at its limit a command ends with everything it started", async (t) => {
	const { o, logged } = setUp(t);
	const result = await runCommand("sleep 60 & echo $!; wait", { ...o, limit_min: 0.01 });
	assert.deepEqual([result.ok, result.timed_out, result.cannot_run], [false, true, false]);
	assert.ok(logged().endsWith("[stopped after 0.01 minutes]\n"));
	assert.equal(isRunning(Number(logged().split("\n")[0])), false);
});

test("what a command started and forgot ends with it", async (t) => {
	const { o, logged } = setUp(t);
	const result = await runCommand("sleep 60 & echo $!", o);
	assert.deepEqual([result.ok, result.ending], [true, "exit 0"]);
	assert.equal(isRunning(Number(logged().split("\n")[0])), false);
});

test("an abort ends the command and leaves no result", async (t) => {
	const { cwd, log, o } = setUp(t);
	const pid = path.join(cwd, "pid");
	const stop = new AbortController();
	const running = runCommand(`sleep 60 & echo $! > ${pid}.tmp; mv ${pid}.tmp ${pid}; wait`, { ...o, signal: stop.signal });
	while (!fs.existsSync(pid)) await new Promise((resolve) => setTimeout(resolve, 10));
	stop.abort();
	await assert.rejects(running, { name: "AbortError" });
	assert.equal(isRunning(Number(fs.readFileSync(pid, "utf8"))), false);
	assert.deepEqual([fs.existsSync(log), fs.readdirSync(path.dirname(log))], [false, []]);
});

test("time that the computer sleeps does not count: the limit is a number of short waits, not a clock", async (t) => {
	const { o } = setUp(t);
	const waits: number[] = [];
	let results: JobResult[] = [];
	const jobs: Jobs = {
		start: () => ({ id: "job-1", log: "/no/such.log", pid: undefined }),
		wait: async (_id, ms) => (waits.push(ms), results.shift() ?? { state: "running", tail: "" }),
		stop: async () => ({ state: "signaled", signal: "SIGTERM", tail: "" }),
	};
	assert.equal((await runCommand("x", { ...o, limit_min: 1.25, jobs })).timed_out, true);
	assert.deepEqual(waits, [30_000, 30_000, 15_000]);
	results = [{ state: "running", tail: "" }, { state: "exited", code: 0, tail: "" }];
	assert.equal((await runCommand("x", { ...o, jobs })).ok, true);
});

test("a finished command cleans up through jobs.stop, never by signaling a recycled pid directly", async (t) => {
	const { o } = setUp(t);
	const bystander = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
	t.after(() => void bystander.kill("SIGKILL"));
	const stopped: string[] = [];
	const jobs: Jobs = {
		start: () => ({ id: "job-1", log: "/no/such.log", pid: bystander.pid }),
		wait: async () => ({ state: "exited", code: 0, tail: "" }),
		stop: async (id) => (stopped.push(id), { state: "exited", code: 0, tail: "" }),
	};
	const result = await runCommand("x", { ...o, jobs });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual([result.ok, stopped, isRunning(bystander.pid!)], [true, ["job-1"], true]);
});

test("a command's group is recorded before it begins: its host can die at any moment", async (t) => {
	const { cwd, o } = setUp(t);
	const seen = path.join(cwd, "seen");
	const table = new JobTable({ logDir: cwd });
	let pid: number | undefined;
	const jobs: Jobs = {
		start(...args) {
			const job = table.start(...args);
			pid = job.pid;
			execFileSync("bash", ["-c", `until [ -e ${seen} ]; do sleep 0.01; done`], { timeout: 20_000 }); // the host gets no further
			return job;
		},
		wait: (...args) => table.wait(...args),
		stop: (id) => table.stop(id),
	};
	assert.equal((await runCommand(`cat verify/running-*/group > seen.tmp; mv seen.tmp seen`, { ...o, jobs })).ok, true);
	assert.equal(fs.readFileSync(seen, "utf8").trim(), `${pid}`);
});

const dead = spawnSync("true").pid;
for (const [name, change, runs, folder] of [
	["a dead host: it ends", {}, false, false],
	["a live host: it is not left over", { pid: process.ppid }, true, true],
	["a dead host whose id went to a program that started later", { pid: process.ppid, started: "2026-01-01T00:00:00Z" }, true, false],
	["a dead host, in another worktree: that is for the work there", { worktree: "/other" }, true, true],
	["an earlier boot: its id is another program's now", { boot_id: "earlier" }, true, false],
	["a dead host, but its id went to a program that started later", { started: "2026-01-01T00:00:00Z" }, true, false],
] as [string, Partial<Running>, boolean, boolean][])
	test(`the command of ${name}`, async (t) => {
		const { cwd } = setUp(t);
		const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
		t.after(() => void child.kill("SIGKILL"));
		const running: Running = { pid: dead, boot_id: bootId(), started: new Date().toISOString(), worktree: cwd, put_back: false, ...change };
		const own = path.join(cwd, "verify/running-x");
		writeJson(path.join(own, "running.json"), running);
		write(own, { group: String(child.pid) });
		await endLeftovers(path.join(cwd, "verify"), cwd, false);
		await new Promise((resolve) => setTimeout(resolve, 20)); // node hears of the end a moment later
		assert.deepEqual([isRunning(child.pid!), fs.existsSync(own)], [runs, folder]);
	});

test("a host that died before its command had an id leaves nothing to end", async (t) => {
	const { cwd } = setUp(t);
	const verify = path.join(cwd, "verify");
	await endLeftovers(verify, cwd, false); // no run has verified anything yet
	const running: Running = { pid: dead, boot_id: bootId(), started: new Date().toISOString(), worktree: cwd, put_back: false };
	for (const [name, group] of [["running-a", null], ["running-b", ""]] as const) {
		writeJson(path.join(verify, name, "running.json"), running);
		if (group !== null) write(path.join(verify, name), { group }); // torn
	}
	await endLeftovers(verify, cwd, false);
	assert.deepEqual(fs.readdirSync(verify), []);
});

test("a running folder with empty or corrupt running.json is skipped and left alone", async (t) => {
	const { cwd } = setUp(t);
	const verify = path.join(cwd, "verify");
	const half = path.join(verify, "running-half");
	write(half, { "running.json": "" });
	await endLeftovers(verify, cwd, true);
	assert.equal(fs.existsSync(half), true);
});
