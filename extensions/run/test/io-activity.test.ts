import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { lasted } from "../core/activity.ts";
import { Activity } from "../io/activity.ts";
import { runCommand } from "../io/command.ts";
import { runDir } from "../io/dir.ts";
import { makeTmp, type T, until } from "./repo.ts";

function setUp(t: T) {
	const tmp = makeTmp(t);
	const file = runDir(tmp).activity;
	const changes = { n: 0 };
	const activity = new Activity(file, { poll_ms: 10, changed: () => changes.n++ });
	const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").slice(0, -1) : []);
	const run = (name: string, command: string, x: { at?: string; limit_min?: number; signal?: AbortSignal; cwd?: string } = {}) =>
		runCommand(command, {
			cwd: x.cwd ?? tmp, env: {}, log: path.join(tmp, `verify/${name}.log`), limit_min: x.limit_min ?? 1, signal: x.signal,
			shown: { activity, at: x.at ?? "p1", name },
		});
	/** A command that is told by hand: its output is the file `out`. */
	const out = path.join(tmp, "out");
	const begin = () => activity.begin({ at: "p1", name: "unit", command: "x", worktree: tmp, log: "l" }, out);
	return { tmp, file, activity, changes, lines, run, out, begin, own: (label: string) => lines().filter((l) => l.startsWith(`[${label}] `)).map((l) => l.slice(label.length + 3)) };
}

test("the run directory names the activity log", () => {
	assert.equal(runDir("/runs/demo").activity, "/runs/demo/activity.log");
});

test("the activity log gets the output of two commands that run at once, each line whole and under its command's name", async (t) => {
	const s = setUp(t);
	const count = (name: string) => `for i in 1 2 3 4 5; do echo ${name}-$i; sleep 0.05; done`;
	const both = Promise.all([s.run("unit", count("unit"), { at: "p1" }), s.run("lint", count("lint"), { at: "p2" })]);
	// While both run: the log has output of each already.
	await until(() => s.activity.running().length === 2 && s.own("p1 unit").includes("unit-1") && s.own("p2 lint").includes("lint-1"), "output of both");
	assert.deepEqual(s.activity.running().map(({ at, name, command }) => [at, name, command]), [["p1", "unit", count("unit")], ["p2", "lint", count("lint")]]);
	assert.deepEqual((await both).map((r) => r.ok), [true, true]);

	for (const [label, name] of [["p1 unit", "unit"], ["p2 lint", "lint"]]) {
		const own = s.own(label);
		const log = path.join(s.tmp, `verify/${name}.log`);
		assert.match(own[0], /^=== started \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ: `for i in 1 2 3 4 5; do echo \w+-\$i; sleep 0\.05; done` in /);
		assert.ok(own[0].endsWith(` in ${s.tmp}, log ${log}`), own[0]);
		assert.deepEqual(own.slice(1, -1), [1, 2, 3, 4, 5].map((i) => `${name}-${i}`));
		assert.match(own.at(-1)!, /^=== green, \d+ s$/);
		assert.equal(fs.readFileSync(log, "utf8"), `${[1, 2, 3, 4, 5].map((i) => `${name}-${i}\n`).join("")}\n[exit 0]\n`); // the command's own log is as before
	}
	assert.equal(s.lines().length, 14); // no line of one command is inside a line of the other
	assert.deepEqual([s.activity.running(), s.changes.n], [[], 4]); // told at each start and each end
});

test("how a command ended is its last line: red, stopped at its limit, not started, stopped with its host", async (t) => {
	const s = setUp(t);
	await s.run("red", "echo no; exit 3");
	assert.deepEqual(s.own("p1 red").slice(1, -1), ["no"]);
	assert.match(s.own("p1 red").at(-1)!, /^=== exit 3, \d+ s$/);
	await s.run("slow", "sleep 60", { limit_min: 0.01 });
	assert.match(s.own("p1 slow").at(-1)!, /^=== stopped after 0\.01 minutes, \d+ s$/);
	await s.run("lost", "true", { cwd: "/no/such" });
	assert.match(s.own("p1 lost").at(-1)!, /^=== did not start: .*, 0 s$/);

	const end = new AbortController();
	const stopped = s.run("host", "echo begun; sleep 60", { signal: end.signal });
	await until(() => s.own("p1 host").includes("begun"), "its output");
	end.abort();
	await assert.rejects(stopped);
	assert.match(s.own("p1 host").at(-1)!, /^=== stopped with its host, \d+ s$/);
	assert.deepEqual(s.activity.running(), []);
});

test("output without an end of line, with \\r\\n, and a line of 10000 characters all reach the log", (t) => {
	const s = setUp(t);
	fs.writeFileSync(s.out, `a\r\n${"x".repeat(10_000)}\nlast`);
	const end = s.begin();
	end("exit 0", true);
	end("exit 1", false); // a second call does nothing
	assert.deepEqual(s.own("p1 unit").slice(1, -1), ["a", "x".repeat(4096), "x".repeat(4096), "x".repeat(1808), "last"]);
	assert.equal(s.own("p1 unit").filter((l) => l.startsWith("=== ")).length, 2);
});

test("a character whose bytes come in two reads is one character in the log", async (t) => {
	const s = setUp(t);
	fs.writeFileSync(s.out, Buffer.from([0xc3]));
	const end = s.begin();
	await pause(50); // a look has read the first byte
	fs.appendFileSync(s.out, Buffer.from([0xa9, 0x0a]));
	end("exit 0", true);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), ["é"]);
});

test("a command's text and the host's own lines are one line each", (t) => {
	const s = setUp(t);
	s.activity.say("p1 checks", "red: unit (exit 1)\nand more");
	s.activity.begin({ at: "p1", name: "unit", command: "npm test \\\n  --all", worktree: "/w", log: "/l" }, s.out)("exit 0", true);
	assert.equal(s.lines()[0], "[p1 checks] === red: unit (exit 1) and more");
	assert.match(s.lines()[1], /^\[p1 unit\] === started \S+: `npm test \\ --all` in \/w, log \/l$/);
});

test("a log that cannot be written changes no command and throws nothing", async (t) => {
	const s = setUp(t);
	fs.writeFileSync(path.join(s.tmp, "a-file"), "");
	const activity = new Activity(path.join(s.tmp, "a-file", "activity.log"), { poll_ms: 10 });
	activity.say("baseline", "started");
	const o = { cwd: s.tmp, env: {}, limit_min: 1 };
	const plain = await runCommand("echo hi; exit 2", { ...o, log: path.join(s.tmp, "verify/a.log") });
	const told = await runCommand("echo hi; exit 2", { ...o, log: path.join(s.tmp, "verify/b.log"), shown: { activity, at: "p1", name: "unit" } });
	assert.deepEqual(told, plain);
	assert.deepEqual(activity.running(), []);
});

test("how long something lasted", () => {
	assert.deepEqual([0, 999, 59_999, 60_000, 3_725_000].map(lasted), ["0 s", "0 s", "59 s", "1 min 0 s", "62 min 5 s"]);
});
