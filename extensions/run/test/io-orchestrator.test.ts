import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultRun } from "../../worktree/fill.ts";
import { readJson, runDir, writeAtomic, writeJson } from "../io/dir.ts";
import type { StepProcess } from "../io/launch.ts";
import { bootId } from "../io/lease.ts";
import { type Multiplexer, multiplexer } from "../io/mux.ts";
import { openOrchestrator, type OrchestratorLaunch, orchestratorFile, REX_TAB } from "../io/orchestrator.ts";
import { aRun, makeTmp, ownTmux, type T, write } from "./repo.ts";

const OLD = "200001010000"; // for `touch -t`

type Call = { args: string[]; env: Record<string, string>; cwd: string };

/** A run whose orchestrator's launch file runs under /bin/bash with stubs; `pi` ends with the next of `codes`. */
function setUp(t: T, { codes = [] as number[], folder = "run dir", trust = true } = {}) {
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
	const run = aRun(main, { trust });
	const dir = runDir(path.join(tmp, folder));
	writeJson(dir.state, run);
	const files = dir.orchestrator;
	const launch: OrchestratorLaunch = { session_id: "s-1", contract: "be the orchestrator", env: {}, flags: [] };
	const at = { PATH: `${bin}:/usr/bin:/bin`, first_pause_s: 0, check_s: 0.05 };
	const lines = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean) : []);
	return {
		tmp, bin, calls, stubs, main, run, dir, files, launch, at, lines,
		pi: () => lines().map((line) => JSON.parse(line) as Call),
		start(env: Record<string, string> = {}, change: Partial<typeof at> = {}) {
			writeAtomic(files.launch, orchestratorFile(run, dir, launch, { ...at, ...change }));
			const given = { PATH: "/usr/bin:/bin", TMUX_PANE: "%1", REX_BLOCK: "block:b", ...env };
			const { status, stdout } = spawnSync("/bin/bash", [files.launch], { env: given, timeout: 20_000 });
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
	assert.equal(ended.start().status, 0);
	assert.equal(ended.lines().length, 1);

	const under_way = setUp(t, { codes: [1] });
	writeJson(under_way.dir.state, { ...under_way.run, plans: [{ steps: [{ ended: "x" }] }] });
	under_way.start();
	assert.equal(under_way.lines().length, 2);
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

test("a second tab of the same run does nothing", (t) => {
	const s = setUp(t);
	const record = { pid: process.pid, boot_id: bootId(), session_id: "s-1", handle: "@3", exit_code: null };
	writeAtomic(s.files.process, `${JSON.stringify(record)}\n`);
	assert.deepEqual(s.start(), { status: 0, stdout: "Another tab drives this run.\n" });
	assert.equal(s.lines().length, 0);
	assert.deepEqual(readJson(s.files.process), record);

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

const deadPid = () => spawnSync("true").pid;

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
