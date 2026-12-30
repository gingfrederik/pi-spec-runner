import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultRun } from "../../worktree/fill.ts";
import type { RunState, Setup } from "../core/state.ts";
import { readJson, runDir, writeJson } from "../io/dir.ts";
import {
	carriedEnv, closeStep, contractText, laneEnv, launchFile, launchStep, LOG_WINDOW, logLaunch, openLog, runnerEnv, sessionRuns, type StepLaunch, type StepProcess,
} from "../io/launch.ts";
import { bootId, isAlive } from "../io/lease.ts";
import { type Multiplexer, multiplexer, tmuxTarget } from "../io/mux.ts";
import { aRun, endRex, makeTmp, ownTmux, type T, until, write } from "./repo.ts";

/** Of a process that has just ended. Taken where a record is written: seconds later another program can have it. */
const deadPid = () => spawnSync("true").pid!;
const template = "Step `{{STEP}}`. {{ROLE}}\nAsk {{ORCHESTRATOR}}, {{ORCHESTRATOR}}.\n";
const values = { STEP: "p1-plan", ROLE: "a/b & c \\1 $& $x `y` {{STEP}} 's' \"q\"", ORCHESTRATOR: "demo-orchestrator" };

/** A step to launch, with stubs for the programs its launch file runs and a multiplexer that only records. */
function setUp(t: T, run: Partial<RunState> = {}, setup: Partial<Setup> = {}) {
	const tmp = makeTmp(t);
	const bin = path.join(tmp, "a bin");
	const seen = path.join(tmp, "pi.json");
	const record = `{ args: process.argv.slice(2), env: process.env, cwd: process.cwd() }`;
	write(bin, {
		pi: `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(${record}));\nprocess.exit(3);\n`,
		tmux: `#!/bin/bash\n[ "$*" = 'display-message -p -t %1 #{window_id}' ] && echo @7\n`,
		sleep: "#!/bin/bash\n",
	});
	for (const name of fs.readdirSync(bin)) fs.chmodSync(path.join(bin, name), 0o755);
	const cwd = path.join(tmp, "work tree");
	fs.mkdirSync(cwd);

	const base = aRun("/r", run);
	const dir = runDir(path.join(tmp, "run dir"));
	const files = dir.step("p1-plan");
	const launch: StepLaunch = { step: "p1-plan", session_id: "s-1", cwd, lane: 0, contract: "the contract", prompt: "go", env: {} };
	const calls: string[][] = [];
	const gone: string[] = []; // the windows that are closed
	const mux = {
		open: async (...args: string[]) => (calls.push(["open", ...args]), "@7"),
		close: async (handle: string) => void calls.push(["close", handle]),
		alive: async (handle: string) => !gone.includes(handle),
	} as unknown as Multiplexer;
	return {
		bin, seen, dir, files, launch, calls, gone,
		run: { ...base, setup: { ...base.setup!, ...setup } },
		tools: { mux, agent_dir: "/agent", PATH: `${bin}:/usr/bin:/bin`, wait_ms: 1, record_ms: 1 },
		start: () => spawnSync("/bin/bash", [files.launch], {
			env: { PATH: "/usr/bin:/bin", OSC7577_TOKEN: "secret", TMUX_PANE: "%1", REX_BLOCK: "block:b" },
		}).stdout.toString(),
		pi: () => readJson<{ args: string[]; env: Record<string, string>; cwd: string }>(seen),
	};
}

test("the contract takes its values literally, and lists the references", () => {
	const filled = `Step \`p1-plan\`. ${values.ROLE}\nAsk demo-orchestrator, demo-orchestrator.\n`;
	assert.equal(contractText(template, values, []), filled);
	const text = contractText(template, values, [{ path: "/r/references/a.png", about: "the home page" }]);
	assert.ok(text.startsWith(filled) && text.includes("\n- `/r/references/a.png`: the home page\n"));
	assert.throws(() => contractText(template, { STEP: "x", ROLE: "y" }, []), /ORCHESTRATOR/);
});

test("a step's session gets its arguments and environment byte for byte", async (t) => {
	const prompt = "it's \"$HOME\" `x`\na b";
	const s = setUp(t, {}, { env: { A: "1", B: "1", C: "1" }, lane_env: [{}, { B: "two words", C: "2" }], pi_flags: ["-e", "/x y"] });
	const handle = await launchStep(s.run, s.dir, { ...s.launch, prompt, lane: 1, env: { C: "3" }, flags: ["--x", "a b"] }, s.tools);
	assert.equal(handle, "@7");
	assert.deepEqual(s.calls, [["open", "tmux", "demo", "p1-plan", s.launch.cwd, s.files.launch]]);
	assert.equal(fs.readFileSync(s.files.contract, "utf8"), "the contract");
	assert.match(s.start(), /\[pi exited\]/);
	const { args, env, cwd } = s.pi()!;
	assert.deepEqual(args, [
		"--session-id", "s-1", "--model", "a/b", "--thinking", "high", "--approve", "-e", "/x y", "--x", "a b",
		"--append-system-prompt", s.files.contract, "-n", "demo p1-plan", prompt,
	]);
	assert.equal(cwd, s.launch.cwd);
	const expected = {
		PATH: s.tools.PATH, PI_INTERCOM_ASK_TIMEOUT_MS: "1800000", PI_HIDE_STATUS: "1", PI_PROGRAM_STATUS: "0",
		PI_AUTO_RESUME_PAUSE_DIR: "/agent/state/spec-runner-paused", A: "1", B: "two words", C: "3", OSC7577_TOKEN: undefined,
	};
	assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, env[key]])), expected);
});

test("a step in Rex gets its launch file alone", async (t) => {
	const s = setUp(t, { mux: "rex" });
	await launchStep(s.run, s.dir, s.launch, s.tools);
	assert.deepEqual(s.calls, [["open", "rex", "demo", "p1-plan", s.launch.cwd, s.files.launch]]);
});

test("the session is trusted only when the owner's was, and the repo can replace PATH", async (t) => {
	const s = setUp(t, { trust: false });
	const PATH = `${s.tools.PATH}:/own`;
	s.run.setup.env = { PATH };
	await launchStep(s.run, s.dir, s.launch, s.tools);
	s.start();
	const { args, env } = s.pi()!;
	assert.deepEqual([args.includes("--no-approve"), args.includes("--approve"), env.PATH], [true, false, PATH]);
});

test("lane 0 gets the repo's variables and none of the second lane's", async (t) => {
	const s = setUp(t, {}, { env: { A: "repo" }, lane_env: [{}, { A: "second", B: "second" }] });
	await launchStep(s.run, s.dir, s.launch, s.tools);
	s.start();
	const { env } = s.pi()!;
	assert.deepEqual([env.A, env.B], ["repo", undefined]);
});

for (const [mux, handle] of [["tmux", "@7"], ["rex", "block:b"]] as const)
	test(`${mux}: the launch file records its window and how pi ended`, async (t) => {
		const s = setUp(t, { mux });
		await launchStep(s.run, s.dir, s.launch, s.tools);
		s.start();
		const { pid, ...rest } = readJson<StepProcess>(s.files.process)!;
		assert.ok(pid > 0);
		assert.deepEqual(rest, { boot_id: bootId(), session_id: "s-1", handle, exit_code: 3 });
	});

test("a worktree that vanished: pi does not run elsewhere, and the window stays open", async (t) => {
	const s = setUp(t);
	await launchStep(s.run, s.dir, s.launch, s.tools);
	fs.rmSync(s.launch.cwd, { recursive: true });
	assert.match(s.start(), /\[pi exited\]/);
	assert.equal(s.pi(), null);
	assert.equal(readJson<StepProcess>(s.files.process)!.exit_code, 1);
});

test("a launch file runs once: a tab that is restored starts no second session", async (t) => {
	const s = setUp(t);
	await launchStep(s.run, s.dir, s.launch, s.tools);
	s.start();
	fs.rmSync(s.seen);
	assert.equal(s.start(), "");
	assert.equal(s.pi(), null);
});

test("nothing opens without the worktree or for a lane the run does not have", async (t) => {
	const s = setUp(t, {}, { lane_env: [{ PORT: "3001" }] });
	await assert.rejects(launchStep(s.run, s.dir, { ...s.launch, cwd: "/no/such" }, s.tools), /\/no\/such/);
	await assert.rejects(launchStep(s.run, s.dir, { ...s.launch, lane: 1 }, s.tools), /lane 1/);
	assert.deepEqual([s.calls, fs.existsSync(s.files.launch)], [[], false]);
});

/** Makes the record three days old, so that the process with its id is a younger one, another program. */
const makeOld = (file: string) => fs.utimesSync(file, new Date(), new Date(Date.now() - 3 * 86_400_000));
const open3 = (): StepProcess => ({ pid: process.pid, boot_id: bootId(), session_id: "s-1", handle: "@3", exit_code: null });
/** The record of a tab that Rex restored: the tab is there, and the shell that wrote the record has ended. */
const restored = (x: Partial<StepProcess> = {}): StepProcess => ({ ...open3(), pid: deadPid(), handle: "block:3", ...x });
const stays = async (handle: string) => {
	throw new Error(`window ${handle} stays open`);
};

for (const [name, change, does, handle, gone] of [
	["the same session runs already", {}, [], "@3"],
	["its window was closed, and the shell in it still lives for a moment", {}, ["open"], "@7", "@3"],
	["its pi has exited", { exit_code: 1 }, ["close @3", "open"], "@7"],
	["another session of the step is open", { session_id: "s-0" }, ["close @3", "open"], "@7"],
	["the window is from an earlier boot", { boot_id: "earlier" }, ["open"], "@7"],
	["its Rex tab came back as a shell", restored, ["close block:3", "open"], "@7"],
	["its Rex tab is gone", restored, ["open"], "@7", "block:3"],
] as [string, Partial<StepProcess> | (() => StepProcess), string[], string, string?][])
	test(`launching again: ${name}`, async (t) => {
		const s = setUp(t);
		if (gone) s.gone.push(gone);
		writeJson(s.files.process, typeof change === "function" ? change() : { ...open3(), ...change });
		assert.equal(await launchStep(s.run, s.dir, s.launch, s.tools), handle);
		assert.deepEqual(s.calls.map(([what, arg]) => (what === "close" ? `close ${arg}` : what)), does);
	});

test("launching again: another program has the id of the shell that wrote the record", async (t) => {
	const s = setUp(t);
	writeJson(s.files.process, open3());
	makeOld(s.files.process);
	assert.equal(await launchStep(s.run, s.dir, { ...s.launch, session_id: "s-2" }, s.tools), "@7");
	assert.deepEqual(s.calls.map(([what]) => what), ["open"]); // window @3 can be anybody's
});

test("an open that fails although the window runs is no failure; otherwise nothing can start later", async (t) => {
	const s = setUp(t);
	const late = async () => {
		writeJson(s.files.process, open3());
		throw new Error("timeout");
	};
	assert.equal(await launchStep(s.run, s.dir, s.launch, { ...s.tools, mux: { ...s.tools.mux, open: late } }), "@3");
	const never = async () => {
		throw new Error("timeout");
	};
	const second = launchStep(s.run, s.dir, { ...s.launch, session_id: "s-2" }, { ...s.tools, mux: { ...s.tools.mux, open: never } });
	await assert.rejects(second, /timeout/);
	assert.equal(fs.existsSync(s.files.launch), false);
});

const noTmux = spawnSync("tmux", ["-V"]).status !== 0 && "no tmux";
test("real tmux: the recorded window is the one that was opened", { skip: noTmux }, async (t) => {
	const s = setUp(t);
	for (const name of ["tmux", "sleep"]) fs.rmSync(path.join(s.bin, name));
	const own = ownTmux(t);
	const mux = multiplexer((cmd, args, opts) => defaultRun(cmd, [...own, ...args], opts));
	const handle = await launchStep(s.run, s.dir, s.launch, { ...s.tools, mux, PATH: `${s.bin}:${process.env.PATH}` });
	let text = "";
	for (let i = 0; i < 50 && !text.includes("[pi exited]"); i++) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		text = await mux.tail(handle);
	}
	assert.match(text, /\[pi exited\]/);
	const { exit_code, handle: recorded } = readJson<StepProcess>(s.files.process)!;
	assert.deepEqual([exit_code, recorded], [3, handle]);
});

test("carriedEnv preserves caller shell exports and strips terminal, mux, session, and invalid keys", (t) => {
	const kept = {
		HOME: "/h",
		DOCKER_HOST: "unix:///Users/me/.orbstack/run/docker.sock",
		GOPATH: "/go",
		AWS_PROFILE: "dev",
		HTTP_PROXY: "http://127.0.0.1:8080",
		NVM_DIR: "/Users/me/.nvm",
		PI_CODING_AGENT_DIR: "/x",
		SPEC_RUNNER_HOME: "/y",
		SPEC_RUNNER_FLAGS: "[]",
		EMPTY_VAL: "",
	};
	const stripped: Record<string, string | undefined> = {
		UNDEF: undefined,
		PATH: "/usr/bin",
		PWD: "/tmp",
		OLDPWD: "/",
		SHLVL: "2",
		_: "/bin/zsh",
		TERM: "xterm-256color",
		TERM_PROGRAM: "Rex",
		TERM_PROGRAM_VERSION: "1.0",
		TERM_SESSION_ID: "abc",
		COLORTERM: "truecolor",
		SHELL: "/bin/zsh",
		COLUMNS: "120",
		LINES: "40",
		OSC7577_TOKEN: "tok",
		PI_SESSION_ID: "sid",
		PI_SESSION_FILE: "/tmp/session.jsonl",
		PI_MODEL: "gemini-4-neon",
		PI_PROVIDER: "antigravity-acp",
		PI_REASONING_LEVEL: "medium",
		PI_INTERCOM_SESSION_ID: "intercom-1",
		PI_INTERCOM_STABLE_ID: "stable-1",
		PI_HIDE_STATUS: "0",
		PI_PROGRAM_STATUS: "1",
		PI_AUTO_RESUME_PAUSE_DIR: "/p",
		PI_INTERCOM_ASK_TIMEOUT_MS: "100",
		SPEC_RUNNER_ROLE: "{}",
		TMUX: "/tmp/tmux,1,0",
		TMUX_PANE: "%1",
		REX_BLOCK: "block:1",
		KITTY_WINDOW_ID: "1",
		ITERM_SESSION_ID: "w0",
		WEZTERM_PANE: "0",
		GHOSTTY_RESOURCES_DIR: "/g",
		VTE_VERSION: "7000",
		WINDOWID: "123",
		STY: "123.pts",
		LC_TERMINAL: "iTerm2",
		LC_TERMINAL_VERSION: "3.5",
		"BASH_FUNC_myfn%%": "() { echo hi; }",
		BASH_FUNC_plain: "() { echo hi; }",
		"BAD-KEY": "1",
		"1STARTS_DIGIT": "1",
	};
	assert.deepEqual(carriedEnv({ ...kept, ...stripped }), kept);
	assert.deepEqual(runnerEnv({ ...kept, OTHER: "z" }), {
		PI_CODING_AGENT_DIR: "/x",
		SPEC_RUNNER_HOME: "/y",
		SPEC_RUNNER_FLAGS: "[]",
	});
	assert.deepEqual(runnerEnv({ PI_CODING_AGENT_DIR: "", SPEC_RUNNER_HOME: "", SPEC_RUNNER_FLAGS: "" }), {});
	const s = setUp(t, {}, { env: { PI_CODING_AGENT_DIR: "/repo-agent" } });
	const script = launchFile(
		s.run,
		{ ...s.launch, carried: { PI_CODING_AGENT_DIR: "" }, env: { ...s.launch.env, ...runnerEnv({ PI_CODING_AGENT_DIR: "" }) } },
		s.files,
		{ agent_dir: s.tools.agent_dir, PATH: s.tools.PATH },
	);
	assert.ok(script.split("\n").includes("export PI_CODING_AGENT_DIR='/repo-agent'"), script);
});

test("launchFile enforces env precedence: carried < setup.env < lane_env < step-required flags & launch.env", async (t) => {
	const s = setUp(
		t,
		{},
		{
			env: {
				PORT: "4000",
				SHARED: "from-setup",
				PI_HIDE_STATUS: "0",
				PI_PROGRAM_STATUS: "1",
				PI_INTERCOM_ASK_TIMEOUT_MS: "5",
				PI_AUTO_RESUME_PAUSE_DIR: "/wrong",
				SPEC_RUNNER_ROLE: "bogus",
				PI_CODING_AGENT_DIR: "/repo-agent",
			},
			lane_env: [{}, { PORT: "4001" }],
		},
	);
	await launchStep(
		s.run,
		s.dir,
		{
			...s.launch,
			lane: 1,
			carried: { DOCKER_HOST: "unix:///orb", PORT: "3000", SHARED: "from-shell", PI_HIDE_STATUS: "0" },
			env: { SPEC_RUNNER_ROLE: '{"role":"step"}', PI_CODING_AGENT_DIR: "/runner-agent" },
		},
		s.tools,
	);
	s.start();
	const { env } = s.pi()!;
	assert.deepEqual(
		{
			DOCKER_HOST: env.DOCKER_HOST,
			SHARED: env.SHARED,
			PORT: env.PORT,
			PI_HIDE_STATUS: env.PI_HIDE_STATUS,
			PI_PROGRAM_STATUS: env.PI_PROGRAM_STATUS,
			PI_INTERCOM_ASK_TIMEOUT_MS: env.PI_INTERCOM_ASK_TIMEOUT_MS,
			PI_AUTO_RESUME_PAUSE_DIR: env.PI_AUTO_RESUME_PAUSE_DIR,
			SPEC_RUNNER_ROLE: env.SPEC_RUNNER_ROLE,
			PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR,
		},
		{
			DOCKER_HOST: "unix:///orb",
			SHARED: "from-setup",
			PORT: "4001",
			PI_HIDE_STATUS: "1",
			PI_PROGRAM_STATUS: "0",
			PI_INTERCOM_ASK_TIMEOUT_MS: "1800000",
			PI_AUTO_RESUME_PAUSE_DIR: "/agent/state/spec-runner-paused",
			SPEC_RUNNER_ROLE: '{"role":"step"}',
			PI_CODING_AGENT_DIR: "/runner-agent",
		},
	);
});

test("launchFile uses launch.model and launch.thinking overrides when provided, else run defaults", (t) => {
	const s = setUp(t, { model: "orig/m", thinking: "low" });
	const overridden = launchFile(s.run, { ...s.launch, model: "new/m", thinking: "xhigh" }, s.files, s.tools);
	assert.match(overridden, /'--model' 'new\/m' '--thinking' 'xhigh'/);
	const fallback = launchFile(s.run, s.launch, s.files, s.tools);
	assert.match(fallback, /'--model' 'orig\/m' '--thinking' 'low'/);
});

test("sessionRuns: its pi runs in an open window, and nothing is known without a record", async (t) => {
	const s = setUp(t);
	const runs = () => sessionRuns(s.files, s.tools.mux);
	assert.equal(await runs(), null);
	writeJson(s.files.process, open3());
	assert.equal(await runs(), true);
	writeJson(s.files.process, { ...open3(), exit_code: 0 });
	assert.equal(await runs(), false);
	writeJson(s.files.process, { ...open3(), boot_id: "earlier" });
	assert.equal(await runs(), false);
	writeJson(s.files.process, open3());
	makeOld(s.files.process);
	assert.equal(await runs(), false);
	writeJson(s.files.process, open3());
	s.gone.push("@3");
	assert.equal(await runs(), false);
});

test("closeStep closes nothing without a live record", async (t) => {
	const s = setUp(t);
	await closeStep(s.files, s.tools.mux);
	writeJson(s.files.process, { ...open3(), boot_id: "earlier" });
	await closeStep(s.files, s.tools.mux);
	assert.deepEqual(s.calls, []);
});

test("closeStep closes a Rex tab whose shell has ended", async (t) => {
	const s = setUp(t);
	for (const [record, old] of [[restored(), false], [restored({ boot_id: "earlier" }), false], [restored({ pid: process.pid }), true]] as const) {
		writeJson(s.files.process, record);
		if (old) makeOld(s.files.process); // another program has the shell's id
		await closeStep(s.files, s.tools.mux);
		assert.deepEqual(s.calls.splice(0), [["close", "block:3"]]);
	}
});

test("closeStep leaves a Rex tab alone that Rex no longer has", async (t) => {
	const s = setUp(t);
	writeJson(s.files.process, restored());
	s.gone.push("block:3");
	await closeStep(s.files, s.tools.mux);
	assert.deepEqual(s.calls, []);
});

test("closeStep goes on when a Rex tab does not close", async (t) => {
	const s = setUp(t);
	writeJson(s.files.process, restored());
	await closeStep(s.files, { ...s.tools.mux, close: stays });
});

test("closeStep leaves a tmux window whose shell has ended alone", async (t) => {
	const s = setUp(t);
	writeJson(s.files.process, restored({ handle: "@3" }));
	await closeStep(s.files, s.tools.mux);
	assert.deepEqual(s.calls, []);
});

test("a record without a block id closes nothing", async (t) => {
	const s = setUp(t);
	writeJson(s.files.process, restored({ handle: "" })); // written where REX_BLOCK was not set
	await closeStep(s.files, s.tools.mux);
	assert.deepEqual(s.calls, []);
	assert.equal(await launchStep(s.run, s.dir, s.launch, s.tools), "@7");
	assert.deepEqual(s.calls.map(([what]) => what), ["open"]);
});

test("launchStep opens the step when its Rex tab does not close", async (t) => {
	const s = setUp(t);
	writeJson(s.files.process, restored());
	assert.equal(await launchStep(s.run, s.dir, s.launch, { ...s.tools, mux: { ...s.tools.mux, close: stays } }), "@7");
});

test("closeStep leaves another program alone that has the shell's id by now", async (t) => {
	const s = setUp(t);
	const other = spawn("/bin/bash", ["-c", "sleep 60 & echo $!; wait"], { stdio: ["ignore", "pipe", "ignore"] });
	const [line] = await once(other.stdout, "data");
	const child = Number(line);
	t.after(() => [child, other.pid!].forEach((pid) => isAlive({ pid, boot_id: "" }) && process.kill(pid)));
	writeJson(s.files.process, { ...open3(), pid: other.pid! });
	makeOld(s.files.process);
	await closeStep(s.files, s.tools.mux, 100);
	assert.deepEqual([s.calls, isAlive({ pid: child, boot_id: "" })], [[], true]);
});

test("closeStep ends a pi that outlives its window", { skip: noTmux }, async (t) => {
	const s = setUp(t);
	for (const name of ["tmux", "sleep"]) fs.rmSync(path.join(s.bin, name));
	const started = path.join(s.bin, "pid");
	write(s.bin, { pi: `#!/bin/bash\ntrap '' HUP\necho $$ > ${JSON.stringify(started)}\nexec sleep 60\n` });
	const own = ownTmux(t);
	const mux = multiplexer((cmd, args, opts) => defaultRun(cmd, [...own, ...args], opts));
	const handle = await launchStep(s.run, s.dir, s.launch, { ...s.tools, mux, PATH: `${s.bin}:${process.env.PATH}` });
	const text = () => (fs.existsSync(started) ? fs.readFileSync(started, "utf8") : "");
	for (let i = 0; i < 100 && !text().endsWith("\n"); i++) await new Promise((resolve) => setTimeout(resolve, 50));
	const pid = Number(text());
	assert.ok(pid > 1);

	const before = Date.now();
	await closeStep(s.files, mux, 200);
	const took = Date.now() - before;
	assert.ok(took >= 200 && took < 1200, `took ${took} ms`);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	assert.equal(await mux.alive(handle), false);
});

test("closeStep returns after its SIGKILL grace period when a child remains a zombie", { timeout: 5_000 }, async (t) => {
	const s = setUp(t);
	// Parent keeps the child unreaped so SIGKILL leaves a zombie that `kill(pid, 0)` still reports alive.
	const parent = spawn(
		"python3",
		["-c", "import subprocess, sys, time; p = subprocess.Popen(['sleep', '60']); print(p.pid, flush=True); time.sleep(60)"],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	t.after(() => void parent.kill("SIGKILL"));
	const [line] = await once(parent.stdout, "data");
	const child = Number(line);
	assert.ok(child > 1);
	writeJson(s.files.process, { pid: parent.pid!, boot_id: bootId(), session_id: "s-1", handle: "@3", exit_code: null });

	const before = Date.now();
	await closeStep(s.files, s.tools.mux, 50, 100);
	const took = Date.now() - before;
	assert.ok(took >= 140 && took < 1500, `took ${took} ms`);
	assert.deepEqual(s.calls, [["close", "@3"]]);
});

test("closeStep with zero wait and zero kill grace still sends SIGKILL to a live child", { timeout: 5_000 }, async (t) => {
	const s = setUp(t);
	const parent = spawn("/bin/bash", ["-c", "sleep 60 & echo $!; wait"], { stdio: ["ignore", "pipe", "ignore"] });
	t.after(() => void parent.kill("SIGKILL"));
	const [line] = await once(parent.stdout, "data");
	const child = Number(line);
	writeJson(s.files.process, { pid: parent.pid!, boot_id: bootId(), session_id: "s-1", handle: "@3", exit_code: null });

	await closeStep(s.files, s.tools.mux, 0, 0);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(isAlive({ pid: child, boot_id: bootId() }), false);
});

test("laneEnv resolves lanes without slots, and slots with their variables, whatever the cap is", () => {
	const base: Setup = { install_command: null, checks: [], env: { A: "1" }, lane_env: [{}], pi_flags: [] };
	assert.deepEqual(laneEnv(null, 0), {});
	assert.deepEqual(laneEnv(base, 0), { A: "1" });
	assert.deepEqual(laneEnv(base, 3), { A: "1" });
	assert.deepEqual(laneEnv({ ...base, max_lanes: 3 }, 2), { A: "1" });
	assert.deepEqual(laneEnv({ ...base, max_lanes: 1 }, 1), { A: "1" }); // the cap was lowered while a plan ran there
	assert.throws(() => laneEnv(base, -1), /there is no lane -1/);
	assert.throws(() => laneEnv(base, 1.5), /there is no lane 1\.5/);
	const singleSlot: Setup = { ...base, lane_env: [{ PORT: "3001" }] };
	assert.deepEqual(laneEnv(singleSlot, 0), { A: "1", PORT: "3001" });
	assert.throws(() => laneEnv(singleSlot, 1), /there is no lane 1/);
	assert.throws(() => laneEnv({ ...singleSlot, max_lanes: 2 }, 1), /there is no lane 1/);
	const slots: Setup = { ...base, lane_env: [{ PORT: "3001" }, { PORT: "3002" }] };
	assert.deepEqual(laneEnv(slots, 0), { A: "1", PORT: "3001" });
	assert.deepEqual(laneEnv(slots, 1), { A: "1", PORT: "3002" });
	assert.deepEqual(laneEnv({ ...slots, max_lanes: 1 }, 1), { A: "1", PORT: "3002" });
	assert.throws(() => laneEnv(slots, 2), /there is no lane 2/);
});

test("the log window is opened by its launch file in the run's session, and not while it is there", async (t) => {
	const s = setUp(t);
	assert.equal(await openLog(s.run, s.dir, s.tools), "@7");
	assert.deepEqual(s.calls, [["open", "tmux", "demo", "log", s.dir.root, s.dir.log.launch]]);
	const text = fs.readFileSync(s.dir.log.launch, "utf8");
	assert.equal(text, logLaunch(s.run, s.dir, s.tools.PATH));
	assert.ok(text.endsWith(`record null\ntouch '${s.dir.activity}'\nexec tail -n 200 -F '${s.dir.activity}'\n`), text);
	assert.ok((fs.statSync(s.dir.log.launch).mode & 0o111) !== 0);

	// Its record: a process that lives, in a window that is there.
	const shell = spawn("sleep", ["60"], { stdio: "ignore" });
	t.after(() => void shell.kill());
	writeJson(s.dir.log.process, { pid: shell.pid, boot_id: bootId(), session_id: LOG_WINDOW, handle: "@7", exit_code: null } satisfies StepProcess);
	assert.equal(await openLog(s.run, s.dir, s.tools), null);
	assert.equal(s.calls.length, 1);

	s.gone.push("@7"); // the owner closed it
	assert.equal(await openLog(s.run, s.dir, s.tools), "@7");
	assert.equal(s.calls.length, 2);
	assert.equal(fs.existsSync(s.dir.log.process), false); // the new window writes its own
});

test("the log window is not opened twice by a call that comes before its shell has written its record", async (t) => {
	const s = setUp(t);
	const shell = spawn("sleep", ["60"], { stdio: "ignore" });
	t.after(() => void shell.kill());
	const record: StepProcess = { pid: shell.pid!, boot_id: bootId(), session_id: LOG_WINDOW, handle: "@7", exit_code: null };
	const open = async (...args: string[]) => {
		s.calls.push(["open", ...args]);
		setTimeout(() => writeJson(s.dir.log.process, record), 100); // as the launch file does, a moment after the window is there
		return "@7";
	};
	const tools = { ...s.tools, mux: { ...s.tools.mux, open } as unknown as Multiplexer, record_ms: 5000 };
	assert.equal(await openLog(s.run, s.dir, tools), "@7");
	assert.equal(await openLog(s.run, s.dir, tools), null); // as the next host does, right after the first one stopped
	assert.equal(s.calls.length, 1);

	// A window whose shell never writes one: the call does not wait for ever.
	fs.rmSync(s.dir.log.process);
	const silent = { ...s.tools, record_ms: 50 };
	assert.equal(await openLog(s.run, s.dir, silent), "@7");
	assert.equal(fs.existsSync(s.dir.log.process), false);
});

test("the wait for the log window's record ends when the host stops, and the call returns the handle of the window", async (t) => {
	const s = setUp(t);
	const end = new AbortController();
	setTimeout(() => end.abort(), 50);
	const from = Date.now();
	assert.equal(await openLog(s.run, s.dir, { ...s.tools, record_ms: 5000, signal: end.signal }), "@7");
	assert.ok(Date.now() - from < 2000, `${Date.now() - from} ms`);
	assert.deepEqual([fs.existsSync(s.dir.log.process), s.calls.length], [false, 1]); // nothing is closed here: the caller has the handle
});

test("a log window that cannot be opened rejects, and leaves no launch file for a tab that comes late", async (t) => {
	const s = setUp(t);
	const open = async () => {
		throw new Error("no server");
	};
	await assert.rejects(openLog(s.run, s.dir, { ...s.tools, mux: { ...s.tools.mux, open } }), /no server/);
	assert.equal(fs.existsSync(s.dir.log.launch), false);
});

test("real tmux: the log window is called log, follows the activity log, takes no focus, and opens again after it was closed", { skip: noTmux }, async (t) => {
	const s = setUp(t);
	for (const name of ["tmux", "sleep"]) fs.rmSync(path.join(s.bin, name));
	const own = ownTmux(t);
	const mux = multiplexer((cmd, args, opts) => defaultRun(cmd, [...own, ...args], opts));
	const tools = { mux, PATH: `${s.bin}:${process.env.PATH}` };
	write(s.dir.root, { "activity.log": "[baseline unit] one\n" });
	const handle = (await openLog(s.run, s.dir, tools))!;
	await until(async () => (await mux.tail(handle)).includes("[baseline unit] one"), "what the log had");
	fs.appendFileSync(s.dir.activity, "[baseline unit] two\n");
	await until(async () => (await mux.tail(handle)).includes("[baseline unit] two"), "what came later");
	assert.equal(await openLog(s.run, s.dir, tools), null);
	/** The windows of the run's session by name; the active one has a star. */
	const windows = () => spawnSync("tmux", [...own, "list-windows", "-t", tmuxTarget("demo"), "-F", "#{window_name}#{?window_active,*,}"]).stdout.toString().trim().split("\n");
	assert.deepEqual(windows(), ["log*"]);

	fs.writeFileSync(path.join(s.dir.root, "keep.sh"), "#!/bin/bash\nsleep 60\n", { mode: 0o755 }); // the session outlives its only window
	await mux.open("tmux", "demo", "other", s.dir.root, path.join(s.dir.root, "keep.sh"));
	await closeStep(s.dir.log, mux);
	assert.deepEqual(windows(), ["other*"]);
	assert.notEqual(await openLog(s.run, s.dir, tools), null);
	assert.deepEqual(windows().toSorted(), ["log", "other*"]); // the window that was active still is
});

const noRex = !(process.env.SPEC_RUNNER_TEST_REX === "1" && spawnSync("rex", ["--help"]).status === 0) && "set SPEC_RUNNER_TEST_REX=1";
type RexSession = { label: string; active_window_id?: string; windows: { window_id: string; label: string; focused_block_id?: string }[] };
const rexJson = (...args: string[]) => JSON.parse(execFileSync("rex", [...args, "--json"], { stdio: "pipe" }).toString());
/** Every session of the live server: its tabs by label, which one is active, and the block that has the focus there. */
function rexSessions() {
	return (rexJson("ls").sessions as { session_id: string }[]).flatMap(({ session_id }) => {
		try {
			const { label, active_window_id, windows }: RexSession = rexJson("session", "inspect", session_id);
			const active = windows.find((w) => w.window_id === active_window_id);
			return [{ session_id, label, tabs: windows.map((w) => w.label), active: active?.label ?? null, focused: active?.focused_block_id ?? null }];
		} catch {
			return []; // it ended meanwhile
		}
	});
}

test("real Rex, on the live server: the log window opens in the run's own session, takes no focus, follows the activity log, and is not opened twice", { skip: noRex }, async (t) => {
	const slug = `run-io-test-${process.pid}`;
	const s = setUp(t, { slug, mux: "rex" });
	const mux = multiplexer();
	const own = () => rexSessions().find((x) => x.label === slug);
	/** What every other session shows: its active tab, and the block that has the focus there. */
	const others = () => rexSessions().filter((x) => x.label !== slug).map(({ session_id, active, focused }) => [session_id, active, focused]);
	t.after(() => {
		const left = own();
		if (left) execFileSync("rex", ["kill", left.session_id], { stdio: "pipe" });
	});
	write(s.dir.root, { "activity.log": "[baseline unit] one\n" });
	fs.writeFileSync(path.join(s.dir.root, "step.sh"), "#!/bin/bash\nexec cat\n", { mode: 0o755 });
	const before = others();

	// The first tab of the run's session, as when a host starts on a run: `rex new`.
	const first = (await openLog(s.run, s.dir, { mux }))!;
	assert.match(first, /^block:/);
	await until(async () => (await mux.tail(first)).includes("[baseline unit] one"), "what the log had");
	fs.appendFileSync(s.dir.activity, "[baseline unit] two\n");
	await until(async () => (await mux.tail(first)).includes("[baseline unit] two"), "what came later");
	assert.deepEqual([own()!.tabs, others()], [["log"], before]);
	assert.equal(await openLog(s.run, s.dir, { mux }), null);
	assert.deepEqual(own()!.tabs, ["log"]);

	// In a session that has a tab, as after the owner closed the log: `rex window new --focus=false`.
	const step = await mux.open("rex", slug, "p1-plan", s.dir.root, path.join(s.dir.root, "step.sh"));
	await closeStep(s.dir.log, mux);
	await until(() => own()?.tabs.join() === "p1-plan", "the log window is closed");
	const { active, focused } = own()!;
	assert.equal(active, "p1-plan");
	const second = (await openLog(s.run, s.dir, { mux }))!;
	await until(async () => (await mux.tail(second)).includes("[baseline unit] two"), "the log in its new tab");
	const now = own()!;
	assert.deepEqual([now.tabs.toSorted(), now.active, now.focused, others()], [["log", "p1-plan"], active, focused, before]);

	await closeStep(s.dir.log, mux);
	await mux.close(step);
	await until(() => !own()?.tabs.length, "the tabs are gone");
	endRex(slug);
	assert.equal(own(), undefined);
});
