import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultRun } from "../../worktree/fill.ts";
import { readJson, runDir, writeAtomic, writeJson } from "../io/dir.ts";
import type { StepProcess } from "../io/launch.ts";
import { bootId, takeLease } from "../io/lease.ts";
import { type Multiplexer, multiplexer, type Mux } from "../io/mux.ts";
import { leftFile, openOrchestrator, type OrchestratorLaunch, orchestratorFile, REX_TAB } from "../io/orchestrator.ts";
import { aRun, makeTmp, ownTmux, type T, write } from "./repo.ts";

const OLD = "200001010000"; // for `touch -t`

type Call = { args: string[]; env: Record<string, string>; cwd: string };

/** A run whose orchestrator's launch file runs under /bin/bash with stubs; `pi` ends with the next of `codes`. */
function setUp(t: T, { codes = [] as number[], folder = "run dir", trust = true, mux = "tmux" as Mux } = {}) {
	const tmp = makeTmp(t);
	const bin = path.join(tmp, "a bin");
	const calls = path.join(tmp, "calls");
	const stubs = (files: Record<string, string>) => {
		write(bin, files);
		for (const name of Object.keys(files)) fs.chmodSync(path.join(bin, name), 0o755);
	};
	stubs({
		pi: `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(calls)};
const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\\n").length - 1 : 0;
fs.appendFileSync(file, JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd() }) + "\\n");
process.exit(${JSON.stringify(codes)}[before] ?? 0);
`,
		tmux: `#!/bin/bash\n[ "$*" = 'display-message -p -t %1 #{window_id}' ] && echo @7\n`,
	});
	const main = path.join(tmp, `repo of ${folder}`);
	fs.mkdirSync(main);
	const run = aRun(main, { trust, mux });
	const dir = runDir(path.join(tmp, folder));
	writeJson(dir.state, run);
	const files = dir.orchestrator;
	const launch: OrchestratorLaunch = { session_id: "s-1", contract: "be the orchestrator", env: {}, flags: [] };
	const at = { PATH: `${bin}:/usr/bin:/bin`, first_pause_s: 0, check_s: 0.05 };
	const lines = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean) : []);
	let said = "";
	return {
		tmp, bin, calls, stubs, main, run, dir, files, launch, at, lines,
		pi: () => lines().map((line) => JSON.parse(line) as Call),
		/** What the last start wrote to stderr. */
		stderr: () => said,
		start(env: Record<string, string> = {}, change: Partial<typeof at> & { hold_s?: number; stale_s?: number } = {}) {
			writeAtomic(files.launch, orchestratorFile(run, dir, launch, { ...at, ...change }));
			const given = { PATH: "/usr/bin:/bin", TMUX_PANE: "%1", REX_BLOCK: "block:b", ...env };
			const { status, stdout, stderr } = spawnSync("/bin/bash", [files.launch], { env: given, timeout: 20_000 });
			said = stderr.toString();
			return { status, stdout: stdout.toString() };
		},
	};
}

test("a crash opens the same session again, and quitting Pi ends the loop", (t) => {
	const s = setUp(t, { codes: [1, 1, 0] });
	assert.equal(s.start().status, 0);
	const args = [
		"--session-id", "s-1", "--model", "a/b", "--thinking", "high", "--approve",
		"--append-system-prompt", s.files.contract, "-n", "demo-orchestrator",
	];
	assert.deepEqual(s.pi().map((call) => call.args), [args, args, args]);
	const { pid, ...record } = readJson<StepProcess>(s.files.process)!;
	assert.ok(pid > 0);
	assert.deepEqual(record, { boot_id: bootId(), session_id: "s-1", handle: "@7", exit_code: null });
});

test("after the run has ended a crash is not repeated", (t) => {
	const ended = setUp(t, { codes: [1] });
	writeJson(ended.dir.state, { ...ended.run, ended: "2026-01-02T00:00:00Z" });
	assert.equal(ended.start().status, 1);
	assert.equal(ended.lines().length, 1);

	const under_way = setUp(t, { codes: [1] });
	writeJson(under_way.dir.state, { ...under_way.run, plans: [{ steps: [{ ended: "x" }] }] });
	under_way.start();
	assert.equal(under_way.lines().length, 2);
});

test("after the run has ended, pi's exit code is preserved for rex-tab.sh", (t) => {
	for (const code of [0, 1, 143]) {
		const s = setUp(t, { codes: [code] });
		writeJson(s.dir.state, { ...s.run, ended: "2026-01-02T00:00:00Z" });
		assert.deepEqual([s.start().status, s.lines().length], [code, 1], `code ${code}`);
	}
});

test("the pauses grow up to 30 minutes", (t) => {
	const s = setUp(t, { codes: Array(8).fill(1) });
	const pauses = path.join(s.tmp, "pauses");
	// The watch sleeps too: those stay real.
	s.stubs({ sleep: `#!/bin/bash\n[ "$1" = 0.05 ] && exec /bin/sleep 0.05\necho "$1" >> ${JSON.stringify(pauses)}\n` });
	s.start({}, { first_pause_s: undefined });
	assert.equal(fs.readFileSync(pauses, "utf8"), "5\n15\n45\n135\n405\n1215\n1800\n1800\n");
	assert.equal(s.lines().length, 9);
});

for (const [how, hangs] of [
	["by the signal", "exec sleep 60"],
	["with 0, as when the owner quits it,", "trap 'kill $!; exit 0' TERM; sleep 60 & wait"],
])
	test(`a pi whose beat is old in two checks and that ends ${how} is opened again`, (t) => {
		const s = setUp(t);
		const [calls, owner] = [s.calls, s.dir.owner].map((file) => JSON.stringify(file));
		s.stubs({
			pi: `#!/bin/bash
echo $$ >> ${calls}
if [ "$(wc -l < ${calls})" -eq 1 ]; then touch -t ${OLD} ${owner}; ${hangs}; fi
rm -f ${owner}
`,
		});
		// The second pi has two checks' time to remove the old lease.
		const { status, stdout } = s.start({}, { check_s: 0.5 });
		assert.deepEqual([status, stdout], [0, "[pi ended with 1 and starts again in 0 s]\n"]);
		const pids = s.lines().map(Number);
		assert.equal(pids.length, 2);
		assert.throws(() => process.kill(pids[0], 0), { code: "ESRCH" });
	});

test("one old beat is not enough", (t) => {
	const s = setUp(t);
	const count = path.join(s.tmp, "count");
	const [calls, owner, checks] = [s.calls, s.dir.owner, count].map((file) => JSON.stringify(file));
	s.stubs({
		// The watch's sleeps: the beat is old at its first check and new at the second.
		sleep: `#!/bin/bash
n=$(($(cat ${checks} 2> /dev/null || echo 0) + 1))
echo $n > ${checks}
[ $n = 1 ] && touch -t ${OLD} ${owner}
[ $n = 2 ] && touch ${owner}
exec /bin/sleep 0.01
`,
		pi: `#!/bin/bash
echo x >> ${calls}
while [ "$(cat ${checks} 2> /dev/null || echo 0)" -lt 4 ]; do /bin/sleep 0.01; done
`,
	});
	assert.deepEqual(s.start(), { status: 0, stdout: "" }); // no line about a pi that ended and starts again
	assert.equal(s.lines().length, 1);
});

test("no lease file is not stuck", (t) => {
	const s = setUp(t);
	s.stubs({ pi: `#!/bin/bash\necho x >> ${JSON.stringify(s.calls)}\nsleep 0.25\n` });
	assert.deepEqual(s.start(), { status: 0, stdout: "" }); // no line about a pi that ended and starts again
	assert.equal(s.lines().length, 1);
});

test("a pi that hangs before writing owner.json is restarted after stale_s", (t) => {
	const s = setUp(t);
	const calls = JSON.stringify(s.calls);
	s.stubs({
		pi: `#!/bin/bash
echo $$ >> ${calls}
if [ "$(wc -l < ${calls})" -eq 1 ]; then exec sleep 60; fi
`,
	});
	const { status, stdout } = s.start({}, { check_s: 0.2, stale_s: 2 });
	assert.deepEqual([status, stdout], [0, "[pi ended with 1 and starts again in 0 s]\n"]);
	const pids = s.lines().map(Number);
	assert.equal(pids.length, 2);
	assert.throws(() => process.kill(pids[0], 0), { code: "ESRCH" });
});

test("missing owner.json is not stale when the owner left the session or run.json is gone", (t) => {
	for (const [what, setupPi] of [
		["owner left via /new", (s: ReturnType<typeof setUp>) => `touch ${JSON.stringify(leftFile(s.dir))}`],
		["run.json was removed", (s: ReturnType<typeof setUp>) => `rm -f ${JSON.stringify(s.dir.state)}`],
	] as const) {
		const s = setUp(t);
		s.stubs({ pi: `#!/bin/bash\necho x >> ${JSON.stringify(s.calls)}\n${setupPi(s)}\nsleep 2.8\n` });
		assert.deepEqual(s.start({}, { check_s: 0.2, stale_s: 2 }), { status: 0, stdout: "" }, what);
		assert.equal(s.lines().length, 1, what);
	}
});

test("a second tab of the same run does nothing", (t) => {
	const s = setUp(t);
	const record = { pid: process.pid, boot_id: bootId(), session_id: "s-1", handle: "@3", exit_code: null };
	writeAtomic(s.files.process, `${JSON.stringify(record)}\n`);
	assert.deepEqual(s.start(), { status: 0, stdout: "Another tab drives this run.\n" });
	assert.equal(s.lines().length, 0);
	assert.deepEqual(readJson(s.files.process), record);

	// As `openOrchestrator` writes it back when no tab opened.
	writeJson(s.files.process, record);
	assert.equal(s.start().stdout, "Another tab drives this run.\n");

	// The same pid before a reboot is another process.
	writeAtomic(s.files.process, `${JSON.stringify({ ...record, boot_id: "earlier" })}\n`);
	s.start();
	assert.equal(s.lines().length, 1);

	// And the record that a tab writes itself is one that the next tab reads.
	fs.rmSync(s.files.process);
	const [calls, launch] = [s.calls, s.files.launch].map((file) => JSON.stringify(file));
	s.stubs({ pi: `#!/bin/bash\necho x >> ${calls}\n[ -n "$SECOND" ] || SECOND=1 /bin/bash ${launch}\n` });
	assert.match(s.start().stdout, /Another tab drives this run\./);
	assert.equal(s.lines().length, 2);
});

const deadPid = () => spawnSync("true").pid;

/** A process that ends by itself and is not our child. */
const sleeper = (t: T, seconds: number): number => {
	const pid = Number(spawnSync("/bin/sh", ["-c", `sleep ${seconds} > /dev/null 2>&1 & echo $!`]).stdout.toString());
	t.after(() => {
		try {
			process.kill(pid);
		} catch {
			// it has ended
		}
	});
	return pid;
};
const lease = (s: ReturnType<typeof setUp>, pid: number, boot_id = bootId()) =>
	writeJson(s.dir.owner, { pid, boot_id, session_id: "s-old", beat: new Date().toISOString() });
/** A pi that notes whether `pid` still runs when it starts. */
const noting = (s: ReturnType<typeof setUp>, pid: number) => {
	const calls = JSON.stringify(s.calls);
	s.stubs({ pi: `#!/bin/bash\nkill -0 ${pid} 2> /dev/null && echo alive >> ${calls} || echo gone >> ${calls}\n` });
};

test("a second start in the same block runs pi with the same session and records the new pid", (t) => {
	const s = setUp(t, { mux: "rex" });
	assert.equal(s.start().status, 0);
	const first = readJson<StepProcess>(s.files.process)!;
	assert.equal(s.start().status, 0); // its first shell has ended
	const second = readJson<StepProcess>(s.files.process)!;
	assert.notEqual(second.pid, first.pid);
	assert.deepEqual([first.handle, second.handle, second.session_id], ["block:b", "block:b", "s-1"]);
	assert.deepEqual(s.pi().map(({ args }) => args.slice(0, 2)), [["--session-id", "s-1"], ["--session-id", "s-1"]]);
});

test("a reused pid in an old process.json does not stop the tab from starting", (t) => {
	const s = setUp(t, { mux: "rex" });
	const pid = sleeper(t, 30);
	const record = { pid, boot_id: bootId(), session_id: "s-1", handle: "block:old", exit_code: null };
	writeJson(s.files.process, record);
	const earlier = new Date(Date.now() - 3600_000);
	fs.utimesSync(s.files.process, earlier, earlier);
	assert.deepEqual(s.start(), { status: 0, stdout: "" });
	assert.equal(s.lines().length, 1);
	assert.notEqual(readJson<StepProcess>(s.files.process)!.pid, pid);
});

test("same_shell works with GNU stat where -f prints filesystem info to stdout and exits 1", (t) => {
	const s = setUp(t);
	// GNU coreutils / BusyBox `stat`: `-f` is `--file-system` (no format arg), so `stat -f %m <file>`
	// prints multi-line info for <file> to stdout and exits 1; `-c %Y <file>` prints epoch mtime.
	const realStat = fs.existsSync("/usr/bin/stat") ? "/usr/bin/stat" : "/bin/stat";
	s.stubs({
		stat: `#!/bin/bash
if [ "$1" = "-f" ]; then
  echo '  File: "'"$3"'"'
  echo '    ID: 1234 Namelen: 255 Type: ext4'
  exit 1
fi
if [ "$1" = "-c" ] && [ "$2" = "%Y" ]; then
  exec ${realStat} -f %m "$3" 2> /dev/null || exec ${realStat} -c %Y "$3"
fi
exit 1
`,
	});
	const live = { pid: process.pid, boot_id: bootId(), session_id: "s-1", handle: "@3", exit_code: null };
	writeJson(s.files.process, live);
	assert.deepEqual(s.start(), { status: 0, stdout: "Another tab drives this run.\n" });
	assert.equal(s.stderr(), "");
	assert.equal(s.lines().length, 0);

	const reused = sleeper(t, 30);
	writeJson(s.files.process, { pid: reused, boot_id: bootId(), session_id: "s-1", handle: "@3", exit_code: null });
	const earlier = new Date(Date.now() - 3600_000);
	fs.utimesSync(s.files.process, earlier, earlier);
	assert.deepEqual(s.start(), { status: 0, stdout: "" });
	assert.equal(s.stderr(), "");
	assert.equal(s.lines().length, 1);
});

test("on a Rex restart in the same block, launch.sh waits for the previous shell to finish exiting, but a nested call still exits at once", (t) => {
	const s = setUp(t, { mux: "rex" });
	const pid = sleeper(t, 2);
	writeJson(s.files.process, { pid, boot_id: bootId(), session_id: "s-1", handle: "block:b", exit_code: null });
	noting(s, pid);
	const before = Date.now();
	const { status, stdout } = s.start({}, { hold_s: 5 });
	assert.deepEqual([status, s.lines(), stdout], [0, ["gone"], ""]);
	assert.ok(Date.now() - before >= 1000);

	// Nested invocation inside the same Rex block must not deadlock waiting for its own ancestor.
	fs.rmSync(s.calls, { force: true });
	fs.rmSync(s.files.process, { force: true });
	const [calls, launch] = [s.calls, s.files.launch].map((file) => JSON.stringify(file));
	s.stubs({ pi: `#!/bin/bash\necho x >> ${calls}\n[ -n "$SECOND" ] || SECOND=1 /bin/bash ${launch}\n` });
	const nestedBefore = Date.now();
	assert.match(s.start({}, { hold_s: 5 }).stdout, /Another tab drives this run\./);
	assert.equal(s.lines().length, 1);
	assert.ok(Date.now() - nestedBefore < 3000);
});

test("pi starts only when the process in the lease has ended", (t) => {
	const s = setUp(t);
	const pid = sleeper(t, 2);
	lease(s, pid);
	noting(s, pid);
	const before = Date.now();
	const { status, stdout } = s.start();
	assert.deepEqual([status, s.lines(), stdout], [0, ["gone"], `Process ${pid} is named as the one that drives this run. Waiting for it to end, 30 s at most.\n`]);
	assert.ok(Date.now() - before >= 1000);
});

test("pi starts after the limit when the process in the lease does not end", async (t) => {
	const s = setUp(t);
	// The lease as a pi takes it: the launch file reads the file that `takeLease` writes.
	const taken = await takeLease(s.dir.owner, "s-old", () => {}, { settle_ms: 0 });
	assert.ok("lease" in taken);
	t.after(() => taken.lease.release());
	noting(s, process.pid);
	const before = Date.now();
	const { status, stdout } = s.start({}, { hold_s: 2 });
	const took = Date.now() - before;
	assert.deepEqual([status, s.lines()], [0, ["alive"]]);
	assert.equal(stdout, `Process ${process.pid} is named as the one that drives this run. Waiting for it to end, 2 s at most.\n`);
	assert.ok(took >= 900 && took < 10_000, `took ${took} ms`); // bash counts whole seconds: between 1 and 2
});

for (const [what, make] of [
	["is missing", () => {}],
	["names a dead process", (s) => lease(s, deadPid()!)],
	["is of an earlier boot", (s) => lease(s, process.pid, "earlier")],
	["is empty", (s) => fs.writeFileSync(s.dir.owner, "")],
	["is no JSON", (s) => fs.writeFileSync(s.dir.owner, "{")],
	["is a folder", (s) => fs.mkdirSync(s.dir.owner)],
] as [string, (s: ReturnType<typeof setUp>) => void][])
	test(`pi starts at once when the lease ${what}`, (t) => {
		const s = setUp(t);
		make(s);
		const before = Date.now();
		assert.deepEqual(s.start(), { status: 0, stdout: "" }); // a wait would last 30 s, and `start` gives up after 20
		assert.deepEqual([s.lines().length, s.stderr()], [1, ""]);
		assert.ok(Date.now() - before < 10_000);
	});

test("the tab gets our environment and no status variables", (t) => {
	const folder = `run 'd' "$q"`;
	const s = setUp(t, { folder, trust: false });
	s.launch.env = { PI_CODING_AGENT_DIR: `/x 'y' "z" $HOME` };
	s.launch.flags = ["-e", "/x y"];
	s.start({ PI_HIDE_STATUS: "1", PI_PROGRAM_STATUS: "0", OSC7577_TOKEN: "secret" });
	const [{ args, env, cwd }] = s.pi();
	assert.deepEqual(args, [
		"--session-id", "s-1", "--model", "a/b", "--thinking", "high", "--no-approve", "-e", "/x y",
		"--append-system-prompt", s.files.contract, "-n", "demo-orchestrator",
	]);
	assert.equal(cwd, s.main);
	const expected = {
		PATH: s.at.PATH, PI_CODING_AGENT_DIR: s.launch.env.PI_CODING_AGENT_DIR,
		PI_HIDE_STATUS: undefined, PI_PROGRAM_STATUS: undefined, OSC7577_TOKEN: undefined,
	};
	assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, env[key]])), expected);
});

/** A multiplexer that only records. */
function recording(fails = false) {
	const calls: string[][] = [];
	const mux = {
		open: async (...args: string[]) => {
			calls.push(["open", ...args]);
			if (fails) throw new Error("no server");
			return "@7";
		},
		close: async (handle: string) => void calls.push(["close", handle]),
		focus: async (handle: string) => void calls.push(["focus", handle]),
		alive: async () => true,
	} as unknown as Multiplexer;
	return { calls, mux };
}

/** A tab's shell that runs, without a pi. */
function liveShell(t: T): number {
	const shell = spawn("sleep", ["60"]);
	t.after(() => void shell.kill());
	return shell.pid!;
}

/** The orchestrator's record and lease, as a tab of an earlier call left them. */
function leftBy(s: ReturnType<typeof setUp>, owner: number, shell: number): void {
	writeJson(s.dir.owner, { pid: owner, boot_id: bootId(), session_id: "s-old", beat: new Date().toISOString() });
	writeJson(s.files.process, { pid: shell, boot_id: bootId(), session_id: "s-old", handle: "@3", exit_code: null });
}

const given = { contract: "be the orchestrator", env: {}, flags: [] };
const opened = (s: ReturnType<typeof setUp>) => ["open", "tmux", "demo", "orchestrator", s.main, s.files.launch];
const sessionIn = (file: string) => /'--session-id' '([^']*)'/.exec(fs.readFileSync(file, "utf8"))![1];

test("openOrchestrator shows a live one, and reopens a dead one with its session", async (t) => {
	const s = setUp(t);
	leftBy(s, process.pid, liveShell(t));
	const live = recording();
	assert.deepEqual(await openOrchestrator(s.run, s.dir, given, live.mux), { handle: "@3", how: "shown" });
	assert.deepEqual(live.calls, [["focus", "@3"]]);

	leftBy(s, deadPid(), liveShell(t));
	const dead = recording();
	assert.deepEqual(await openOrchestrator(s.run, s.dir, given, dead.mux), { handle: "@7", how: "opened" });
	assert.deepEqual(dead.calls, [["close", "@3"], opened(s)]);
	assert.equal(sessionIn(s.files.launch), "s-old");
	assert.equal(fs.readFileSync(s.files.contract, "utf8"), "be the orchestrator");
	assert.ok(fs.statSync(s.files.launch).mode & 0o100);
	assert.equal(fs.existsSync(s.files.process), false); // the new tab would take a reused pid for another tab

	leftBy(s, deadPid(), deadPid());
	const gone = recording();
	await openOrchestrator(s.run, s.dir, given, gone.mux);
	assert.deepEqual(gone.calls, [opened(s)]);

	fs.rmSync(s.files.process, { force: true });
	fs.rmSync(s.dir.owner);
	await openOrchestrator(s.run, s.dir, given, recording().mux);
	assert.match(sessionIn(s.files.launch), /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/);
});

test("in Rex the orchestrator's tab runs the entry script with the launch file", async (t) => {
	const s = setUp(t);
	const { calls, mux } = recording();
	await openOrchestrator({ ...s.run, mux: "rex" }, s.dir, given, mux);
	assert.deepEqual(calls, [["open", "rex", "demo", "orchestrator", s.main, REX_TAB, s.files.launch]]);
	assert.equal(REX_TAB, path.resolve(import.meta.dirname, "../bin/rex-tab.sh"));
	assert.ok(fs.statSync(REX_TAB).mode & 0o100);
});

test("the orchestrator's old Rex tab is left alone", async (t) => {
	const s = setUp(t);
	leftBy(s, deadPid()!, deadPid()!);
	writeJson(s.files.process, { ...readJson<StepProcess>(s.files.process), handle: "block:9" });
	const { calls, mux } = recording();
	await openOrchestrator({ ...s.run, mux: "rex" }, s.dir, given, mux);
	assert.deepEqual(calls, [["open", "rex", "demo", "orchestrator", s.main, REX_TAB, s.files.launch]]);
});

test("a tab that does not open keeps the session for the next try", async (t) => {
	const s = setUp(t);
	leftBy(s, deadPid(), deadPid());
	await assert.rejects(openOrchestrator(s.run, s.dir, given, recording(true).mux), /no server/);
	await openOrchestrator(s.run, s.dir, given, recording().mux);
	assert.equal(sessionIn(s.files.launch), "s-old");
});

test("a record that is written back after that keeps its age: later its shell's id can be another program's", async (t) => {
	const s = setUp(t);
	leftBy(s, deadPid(), liveShell(t));
	const written = new Date(Date.now() - 3 * 86_400_000);
	fs.utimesSync(s.files.process, written, written);
	const { calls, mux } = recording();
	await assert.rejects(openOrchestrator(s.run, s.dir, given, recording(true).mux), /no server/);
	await openOrchestrator(s.run, s.dir, given, mux);
	assert.deepEqual(calls, [opened(s)]);
	assert.equal(sessionIn(s.files.launch), "s-old");
});

test("a tab whose files cannot be written keeps the session for the next try", async (t) => {
	const s = setUp(t);
	leftBy(s, deadPid(), deadPid());
	fs.mkdirSync(s.files.launch, { recursive: true }); // no file can be renamed onto a folder
	const { calls, mux } = recording();
	await assert.rejects(openOrchestrator(s.run, s.dir, given, mux), { code: "EISDIR" });
	assert.deepEqual(calls, []);
	fs.rmdirSync(s.files.launch);
	await openOrchestrator(s.run, s.dir, given, mux);
	assert.equal(sessionIn(s.files.launch), "s-old");
});

test("a record that is no JSON does not keep the tab from opening", async (t) => {
	const s = setUp(t);
	leftBy(s, deadPid(), deadPid());
	fs.writeFileSync(s.files.process, "");
	const { calls, mux } = recording();
	await openOrchestrator(s.run, s.dir, given, mux);
	assert.deepEqual(calls, [opened(s)]);
});

test("openOrchestrator opens the tab when owner.json is empty", async (t) => {
	const s = setUp(t);
	write(s.dir.root, { "owner.json": "" });
	const calls: string[][] = [];
	const mux = { open: async (...a: string[]) => (calls.push(a), "@9") } as unknown as Multiplexer;
	assert.deepEqual(await openOrchestrator(s.run, s.dir, s.launch, mux, s.at), { handle: "@9", how: "opened" });
	assert.equal(calls.length, 1);
});

test("a run whose driver has no known window gets no second one", async (t) => {
	const s = setUp(t);
	leftBy(s, process.pid, deadPid());
	fs.rmSync(s.files.process);
	const { calls, mux } = recording();
	await assert.rejects(openOrchestrator(s.run, s.dir, given, mux), new RegExp(`process ${process.pid}`));
	assert.deepEqual(calls, []);
});

const noTmux = spawnSync("tmux", ["-V"]).status !== 0 && "no tmux";
test("real tmux: the tab records its window, and quitting Pi closes it", { skip: noTmux }, async (t) => {
	const s = setUp(t);
	fs.rmSync(path.join(s.bin, "tmux"));
	const own = ownTmux(t);
	const mux = multiplexer((cmd, args, opts) => defaultRun(cmd, [...own, ...args], opts));
	// The pauses and checks of a real run: what the watch leaves behind must not hold the window.
	const { handle } = await openOrchestrator(s.run, s.dir, given, mux, { PATH: `${s.bin}:${process.env.PATH}` });
	for (let i = 0; i < 100 && (await mux.alive(handle)); i++) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(await mux.alive(handle), false);
	assert.equal(s.lines().length, 1);
	assert.equal(readJson<StepProcess>(s.files.process)!.handle, handle);
});
