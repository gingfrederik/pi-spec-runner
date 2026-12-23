import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { JobResult } from "../../jobs/jobs.ts";
import { type Jobs, runCommand } from "../io/command.ts";
import { makeTmp, type T } from "./repo.ts";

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
