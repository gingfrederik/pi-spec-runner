import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { lasted } from "../core/activity.ts";
import { Activity } from "../io/activity.ts";
import { runCommand } from "../io/command.ts";
import { runDir } from "../io/dir.ts";
import { makeTmp, type T, until } from "./repo.ts";

function setUp(t: T, { limit }: { limit?: number } = {}) {
	const tmp = makeTmp(t);
	const file = runDir(tmp).activity;
	const changes = { n: 0 };
	const activity = new Activity(file, { poll_ms: 10, changed: () => changes.n++, limit });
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
	assert.match(s.own("p1 host").at(-1)!, /^=== stopped with its host, without a log of its own, \d+ s$/);
	assert.ok(s.own("p1 host")[0].endsWith(`, log ${path.join(s.tmp, "verify/host.log")}`));
	assert.equal(fs.existsSync(path.join(s.tmp, "verify/host.log")), false); // the first line names a log that never comes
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

const [READ, BEHIND] = [64 * 1024, 1024 * 1024]; // as io/activity.ts has them
const skipLine = (n: number) => `=== ${n} bytes of output are not here: the command's own log has them`;
/** `count` lines, each its number in `bytes` bytes, the end of line included. */
const numbered = (count: number, bytes: number) => Array.from({ length: count }, (_, i) => String(i).padStart(bytes - 1, "0"));
const text = (lines: string[]) => `${lines.join("\n")}\n`;

test("a look copies 64 KiB at most: the host never waits for a command's output", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] }); // one tick is one look
	const s = setUp(t);
	const all = numbered(4 * 1024, 64); // four looks
	fs.writeFileSync(s.out, text(all));
	const end = s.begin();
	for (const looks of [1, 2, 3, 4]) {
		t.mock.timers.tick(10);
		assert.deepEqual(s.own("p1 unit").slice(1), all.slice(0, (looks * READ) / 64));
	}
	end("exit 0", true);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), all);
});

test("with more than 1 MiB waiting at the end, a line says what is not here and the whole lines of the end follow", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	fs.writeFileSync(s.out, "first\nbegun");
	const end = s.begin();
	t.mock.timers.tick(10); // has read the line that has no end yet
	const all = numbered(20_972, 100); // 2 MiB
	fs.appendFileSync(s.out, text(all));
	end("exit 0", true);
	const kept = all.slice(-655); // the whole lines in the last 64 KiB
	const n = fs.statSync(s.out).size - "first\nbegun".length - kept.length * 100;
	assert.equal(n, 2_031_700);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), ["first", "begun…", skipLine(n), ...kept]);
	assert.match(s.own("p1 unit").at(-1)!, /^=== green, \d+ s$/);
});

test("a look that is not the last skips too, and keeps the line that has no end", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	const all = numbered(20_972, 100);
	fs.writeFileSync(s.out, `${text(all)}open`);
	const end = s.begin();
	t.mock.timers.tick(10);
	const kept = all.slice(-655);
	const n = fs.statSync(s.out).size - kept.length * 100 - "open".length;
	assert.deepEqual(s.own("p1 unit").slice(1), [skipLine(n), ...kept]);
	fs.appendFileSync(s.out, " and closed\n");
	end("exit 0", true);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), [skipLine(n), ...kept, "open and closed"]);
});

test("1 MiB that waits at the end is all in the log; one byte more is not", (t) => {
	const s = setUp(t);
	const all = numbered(8 * 1024, 128);
	fs.writeFileSync(s.out, text(all));
	assert.equal(fs.statSync(s.out).size, BEHIND);
	s.begin()("exit 0", true);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), all);

	fs.rmSync(s.file);
	fs.appendFileSync(s.out, "x");
	s.begin()("exit 0", true);
	assert.match(s.own("p1 unit")[1], /^=== \d+ bytes of output are not here: /);
});

test("after a skip into a long line: the mark …, whole characters, and pieces of 4096", (t) => {
	const s = setUp(t);
	// The last 64 KiB begin with the last three bytes of a character.
	fs.writeFileSync(s.out, `${"😀".repeat(300_000)}x`);
	s.begin()("exit 0", true);
	const [skip, ...lines] = s.own("p1 unit").slice(1, -1);
	const n = fs.statSync(s.out).size - 16_383 * 4 - 1;
	assert.equal(skip, skipLine(n));
	assert.equal(lines.join(""), `…${"😀".repeat(16_383)}x`);
	assert.deepEqual(lines.map((l) => [...l].length), [4096, 4096, 4096, 4096, 1]);
});

test("after a skip, a long line that has its end of line is there with its end", (t) => {
	const s = setUp(t);
	fs.writeFileSync(s.out, `${"x".repeat(1_500_000)}end\n`);
	s.begin()("exit 0", true);
	const [skip, ...lines] = s.own("p1 unit").slice(1, -1);
	assert.equal(skip, skipLine(fs.statSync(s.out).size - READ));
	assert.equal(lines.join(""), `…${"x".repeat(READ - 4)}end`); // the last 64 KiB, without their end of line
	assert.deepEqual(lines.map((l) => l.length), Array(16).fill(4096));
	assert.match(s.own("p1 unit").at(-1)!, /^=== green, \d+ s$/);
});

test("a \\r at the end of a look: dropped before the line's end, and the end of a line when text follows it", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	fs.writeFileSync(s.out, `${"x".repeat(4096)}\r`);
	const end = s.begin();
	t.mock.timers.tick(10);
	fs.appendFileSync(s.out, "\nnext\n50%\r");
	t.mock.timers.tick(10);
	fs.appendFileSync(s.out, "60%\n");
	end("exit 0", true);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), ["x".repeat(4096), "next", "50%", "60%"]);
});

test("each redraw of a line is a line of its own, as it comes; a \\r alone makes no empty line", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	fs.writeFileSync(s.out, "\r10%\r20%");
	const end = s.begin();
	t.mock.timers.tick(10);
	assert.deepEqual(s.own("p1 unit").slice(1), ["10%"]); // 20% can still go on
	fs.appendFileSync(s.out, "\r\r30%\rdone\r\r\n\r\n\nlast\r");
	end("exit 0", true);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), ["10%", "20%", "30%", "done", "", "", "last"]);
	assert.ok(!fs.readFileSync(s.file, "utf8").includes("\r"));
});

test("escape sequences are left out whole, also one whose bytes come in two looks; of the control characters only the tab stays", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	fs.writeFileSync(s.out, "\x1b[1;31mred\x1b[0m and \x1b[3");
	const end = s.begin();
	t.mock.timers.tick(10);
	fs.appendFileSync(s.out, "8;5;208morange\x1b[m\n");
	fs.appendFileSync(s.out, "\x1b]0;a title\x07shown\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\\x1b(B\x1b[2K\x1b[1A\n");
	fs.appendFileSync(s.out, "a\tb\x00\x07\x08\x0b\x0c\x0e\x7f\u0085\u009b c é 😀\n");
	fs.appendFileSync(s.out, `${"x".repeat(4095)}\x1b[31m${"y".repeat(10)}\n`); // 4096 characters of the text are a piece
	fs.appendFileSync(s.out, "cut \x1b[3");
	end("exit 0", true);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), [
		"red and orange", "shownlink", "a\tb c é 😀", `${"x".repeat(4095)}y`, "y".repeat(9), "cut ",
	]);
});

test("a line without an end that is longer than 4096 characters comes in pieces while it grows, an escape sequence at its end whole", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	fs.writeFileSync(s.out, `${"x".repeat(5000)}\x1b[3`);
	const end = s.begin();
	t.mock.timers.tick(10);
	assert.deepEqual(s.own("p1 unit").slice(1), ["x".repeat(4096)]);
	fs.appendFileSync(s.out, "1mred");
	end("exit 0", true);
	assert.deepEqual(s.own("p1 unit").slice(1, -1), ["x".repeat(4096), `${"x".repeat(904)}red`]);
});

test("wherever a look ends in the output, the log has the same lines", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	const all = Buffer.from("\r10%\r20%\r\n\x1b[1;31mred\x1b[0m é😀\ta\x07b\r\r\nplain\x1b]0;t\x07 x\x1b]8;;u\x1b\\l\x1b(B\r\n\n\x1b[2K\rdrawn\ropen\x1b[3");
	for (let at = 0; at <= all.length; at++) {
		fs.rmSync(s.file, { force: true });
		fs.writeFileSync(s.out, all.subarray(0, at));
		const end = s.begin();
		t.mock.timers.tick(10);
		fs.appendFileSync(s.out, all.subarray(at));
		end("exit 0", true);
		assert.deepEqual(s.own("p1 unit").slice(1, -1), ["10%", "20%", "red é😀\tab", "plain xl", "", "drawn", "open"], `a look that ends after ${at} bytes`);
	}
});

test("output that ends, after its last end of line, with what draws nothing makes no empty line", (t) => {
	const s = setUp(t);
	for (const [output, lines] of [
		["done\n\r", ["done"]], ["done\n\x1b[2K\r", ["done"]], ["done\n\x1b[3", ["done"]], ["done\n\x1b", ["done"]], ["done\n\x1b]0;t", ["done"]],
		["\r", []], ["done\n\n", ["done", ""]], // an empty line that the command wrote is one
	] as const) {
		fs.rmSync(s.file, { force: true });
		fs.writeFileSync(s.out, output);
		s.begin()("exit 0", true);
		assert.deepEqual(s.own("p1 unit").slice(1, -1), lines, JSON.stringify(output));
	}
});

test("after a skip, a begun line that draws nothing gets no mark …", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	for (const begun of ["\r", "\x1b[3"]) {
		fs.rmSync(s.file, { force: true });
		fs.writeFileSync(s.out, `first\n${begun}`);
		const end = s.begin();
		t.mock.timers.tick(10); // has read what has no end yet
		fs.appendFileSync(s.out, text(numbered(20_972, 100)));
		end("exit 0", true);
		const [first, skip] = s.own("p1 unit").slice(1);
		assert.equal(first, "first", JSON.stringify(begun));
		assert.match(skip, /^=== \d+ bytes of output are not here: /, JSON.stringify(begun));
	}
});

test("a label is one line without control characters, and the command that runs has the same name and command", (t) => {
	const s = setUp(t);
	s.activity.say("p1\nmerge\x07", "started");
	const end = s.activity.begin({ at: "p1", name: "unit\n\x1b[31mtests\x1b[0m ", command: "printf '\x1b[1mx' \\\n  --all", worktree: "/w", log: "/l" }, s.out);
	assert.deepEqual(s.activity.running().map(({ at, name, command }) => [at, name, command]), [["p1", "unit tests", "printf 'x' \\ --all"]]);
	fs.writeFileSync(s.out, "one\ntwo\n");
	end("exit 0", true);
	assert.equal(s.lines()[0], "[p1 merge] === started");
	assert.deepEqual(s.own("p1 unit tests").slice(1, -1), ["one", "two"]);
	assert.equal(s.lines().length, 5); // each line has its label on the same line
	assert.ok(!/[\x00-\x08\x0b-\x1f]/.test(fs.readFileSync(s.file, "utf8")));
});

test("the host's own lines and a command's first line have no control characters either", (t) => {
	const s = setUp(t);
	s.activity.say("p1 merge", "failed: \x1b[31mfatal\x1b[0m: no\x07");
	s.activity.begin({ at: "p1", name: "unit", command: "printf '\x1b[1mx'", worktree: "/w", log: "/l" }, s.out)("exit 0", true);
	assert.equal(s.lines()[0], "[p1 merge] === failed: fatal: no");
	assert.match(s.lines()[1], /^\[p1 unit\] === started \S+: `printf 'x'` in \/w, log \/l$/);
});

test("a look at a command that wrote nothing since the last one opens no file", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	const end = s.begin();
	const opened = t.mock.method(fs, "openSync");
	const made = t.mock.method(fs, "mkdirSync");
	const reads = () => opened.mock.calls.filter(({ arguments: [file, flags] }) => file === s.out && flags === "r").length;
	t.mock.timers.tick(10); // the command's shell has not made the file yet
	assert.equal(reads(), 0);
	fs.writeFileSync(s.out, "one\n");
	t.mock.timers.tick(10);
	assert.deepEqual([reads(), s.own("p1 unit").slice(1)], [1, ["one"]]);
	for (let i = 0; i < 5; i++) t.mock.timers.tick(10);
	assert.equal(reads(), 1);
	fs.appendFileSync(s.out, "two\n");
	t.mock.timers.tick(10);
	assert.deepEqual([reads(), s.own("p1 unit").slice(1)], [2, ["one", "two"]]);
	end("exit 0", true);
	assert.equal(reads(), 2);
	assert.equal(made.mock.callCount(), 0); // the log's folder is there: nothing makes it again
});

test("the log's folder is made when it is not there", (t) => {
	const s = setUp(t);
	const file = path.join(s.tmp, "not/yet/activity.log");
	new Activity(file).say("baseline", "started");
	assert.equal(fs.readFileSync(file, "utf8"), "[baseline] === started\n");
});

test("after a skip, a begun line of 4096 characters and its mark … are two lines", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t);
	fs.writeFileSync(s.out, "b".repeat(4096));
	const end = s.begin();
	t.mock.timers.tick(10); // has read the line that has no end yet
	fs.appendFileSync(s.out, text(numbered(20_972, 100)));
	end("exit 0", true);
	const [begun, mark, skip] = s.own("p1 unit").slice(1);
	assert.deepEqual([begun, mark], ["b".repeat(4096), "…"]);
	assert.match(skip, /^=== \d+ bytes of output are not here: /);
});

const readLines = (file: string) => fs.readFileSync(file, "utf8").split("\n").slice(0, -1);
const anew = (file: string) => `[log] === the lines before this one are in ${file}.1`;

test("a log that has passed its size becomes the one older file, and a new one begins with a line that names it", (t) => {
	const s = setUp(t, { limit: 1024 });
	const older = `${s.file}.1`;
	const line = (i: number) => `[a] === ${String(i).padStart(91, "0")}`; // 100 bytes with its end
	const say = (from: number, to: number) => {
		for (let i = from; i <= to; i++) s.activity.say("a", String(i).padStart(91, "0"));
	};
	say(1, 10);
	assert.deepEqual([fs.statSync(s.file).size, fs.existsSync(older)], [1000, false]);
	say(11, 11); // past 1024 bytes
	assert.deepEqual(readLines(older), Array.from({ length: 11 }, (_, i) => line(i + 1)));
	assert.deepEqual(s.lines(), [anew(s.file)]);
	say(12, 12);
	assert.deepEqual(s.lines(), [anew(s.file), line(12)]);

	// The second time, the older file is replaced: there is one, and the two hold a bounded number of bytes.
	say(13, 40);
	const [before, now] = [readLines(older), s.lines()];
	assert.deepEqual([before[0], now[0]], [anew(s.file), anew(s.file)]);
	const kept = before.length + now.length - 2; // the last lines, in their order: none is missing between the two files
	assert.deepEqual([...before.slice(1), ...now.slice(1)], Array.from({ length: kept }, (_, i) => line(41 - kept + i)));
	assert.ok(fs.statSync(older).size < 1024 + 100 && fs.statSync(s.file).size < 1024 + 100);
	assert.deepEqual(fs.readdirSync(path.dirname(s.file)).filter((name) => name.startsWith("activity")), ["activity.log", "activity.log.1"]);
});

test("a log that is there when its host starts counts with what it has", (t) => {
	const s = setUp(t, { limit: 1024 });
	fs.mkdirSync(path.dirname(s.file), { recursive: true });
	fs.writeFileSync(s.file, `${"x".repeat(999)}\n`); // of the host before
	s.activity.say("a", "one");
	assert.equal(fs.existsSync(`${s.file}.1`), false);
	s.activity.say("a", "two"); // 1024 bytes
	assert.deepEqual([readLines(`${s.file}.1`).slice(1), s.lines()], [["[a] === one", "[a] === two"], [anew(s.file)]]);
});

test("in a log that began anew, a command that is under way says what it is before its next line, once", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const s = setUp(t, { limit: 2048 });
	fs.writeFileSync(s.out, "one\n");
	const end = s.begin();
	t.mock.timers.tick(10);
	const started = s.own("p1 unit")[0];
	assert.match(started, /^=== started \S+: `x` in /);
	s.activity.say("p1 checks", "y".repeat(2048)); // the log begins anew
	assert.deepEqual(s.lines(), [anew(s.file)]);
	t.mock.timers.tick(10); // it wrote nothing: no line
	assert.deepEqual(s.lines(), [anew(s.file)]);
	fs.appendFileSync(s.out, "two\n");
	t.mock.timers.tick(10);
	fs.appendFileSync(s.out, "three\n");
	t.mock.timers.tick(10);
	const again = started.replace("=== started ", "=== under way since ");
	assert.deepEqual(s.lines(), [anew(s.file), `[p1 unit] ${again}`, "[p1 unit] two", "[p1 unit] three"]);

	s.activity.say("p1 checks", "y".repeat(2048));
	end("exit 0", true); // its end, too, is not alone in the file
	assert.deepEqual(s.lines().map((l) => l.replace(/\d+ s$/, "0 s")), [anew(s.file), `[p1 unit] ${again}`, "[p1 unit] === green, 0 s"]);
});

test("a command whose first line was the last of a file says what it is in the next one", (t) => {
	const s = setUp(t, { limit: 1024 });
	s.activity.say("a", "y".repeat(1000));
	fs.writeFileSync(s.out, "one\n");
	s.begin()("exit 0", true); // its first line passes the size
	assert.match(readLines(`${s.file}.1`).at(-1)!, /^\[p1 unit\] === started /);
	assert.equal(s.lines().length, 4);
	assert.match(s.lines()[1], /^\[p1 unit\] === under way since \S+: `x` in .*, log l$/);
	assert.deepEqual(s.lines().slice(2).map((l) => l.replace(/\d+ s$/, "0 s")), ["[p1 unit] one", "[p1 unit] === green, 0 s"]);
});

test("the tab's command, `tail -n 200 -F`, reads on in the log that began anew, and loses no line of the older one", async (t) => {
	const s = setUp(t, { limit: 2048 });
	fs.mkdirSync(path.dirname(s.file), { recursive: true });
	fs.writeFileSync(s.file, ""); // as the tab's launch file does
	const tail = spawn("tail", ["-n", "200", "-F", s.file], { stdio: ["ignore", "pipe", "ignore"] });
	t.after(() => void tail.kill());
	let seen = "";
	tail.stdout.on("data", (chunk) => (seen += chunk));
	const all: string[] = []; // every line that was written, those that began a file too
	let renewed = 0;
	const say = (text: string) => {
		s.activity.say("a", text);
		all.push(`[a] === ${text}`);
		if (fs.statSync(s.file).size !== anew(s.file).length + 1) return;
		all.push(anew(s.file));
		renewed++;
	};
	say("the tab is open");
	await until(() => seen !== "", "the tab's first line"); // before it, `tail` reads the file as it finds it: its last 200 lines
	for (let round = 0; round < 2; round++) { // the second time, the older file is replaced
		for (let i = 0; renewed <= round && i < 100; i++) say(`${round}-${i} ${"z".repeat(60)}`); // until the log begins anew: some 28 lines
		say(`${round} goes on`);
		// The log begins anew once in some seconds at most (32 MiB at the rate of the looks): here, when the tab has caught up.
		await until(() => seen.endsWith(`${all.at(-1)}\n`), `the lines of round ${round} in the tab`);
	}
	assert.equal(renewed, 2);
	assert.deepEqual(seen.split("\n").slice(0, -1), all);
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
