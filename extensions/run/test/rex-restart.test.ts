/**
 * The tabs of a run across restarts of a real Rex server. The server is the test's own, with its own socket, state
 * and configuration: the owner's server, which other runs live in, is never asked anything.
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Runner } from "../../worktree/fill.ts";
import { shellQuote } from "../../worktree/rewrite.ts";
import { readJson, runDir, writeJson } from "../io/dir.ts";
import { closeStep, launchStep, shellOf, type StepProcess } from "../io/launch.ts";
import { multiplexer } from "../io/mux.ts";
import { openOrchestrator, REX_TAB } from "../io/orchestrator.ts";
import { aRun } from "./repo.ts";

async function until(what: string, ok: () => boolean | Promise<boolean>, limit_ms = 20_000): Promise<void> {
	for (const end = Date.now() + limit_ms; !(await ok()); ) {
		if (Date.now() >= end) throw new Error(`never happened: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

const skip = process.env.SPEC_RUNNER_TEST_OWN_REX !== "1" && "set SPEC_RUNNER_TEST_OWN_REX=1";
test("real Rex, on a server of the test's own: after a restart the orchestrator's tab runs again, a step's tab is a shell that the engine closes, and a launch file that returned stays away", { skip, timeout: 120_000 }, async (t) => {
	// Short: the path of a socket has a limit of about 100 bytes.
	const dir = fs.mkdtempSync(path.join(fs.existsSync("/private/tmp") ? "/private/tmp" : "/tmp", "sr-rex-"));
	const env = { ...process.env };
	for (const name of ["REX_BLOCK", "REX_SERVER", "REX_CLIENT"]) delete env[name]; // they are of the owner's server
	const socket = `unix://${dir}/server.sock`;
	/** Every rex command goes to the test's own server, and starts none. */
	const run: Runner = (cmd, args, opts) =>
		new Promise((resolve, reject) => {
			const all = cmd === "rex" ? ["--autostart=false", "-S", socket, ...args] : args;
			execFile(cmd, all, { env, cwd: opts.cwd, signal: opts.signal }, (err, stdout, stderr) => {
				const code = err ? (err as { code?: unknown }).code : 0;
				if (typeof code === "number") resolve({ code, stdout, stderr });
				else reject(err);
			});
		});
	const mux = multiplexer(run);
	const log = path.join(dir, "server.log");
	let server: ChildProcess | null = null;
	const start = async () => {
		const out = fs.openSync(log, "a");
		const args = ["server", "run", "--listen", socket, "--state-dir", path.join(dir, "state"), "--config", path.join(dir, "init.lua")];
		const started = spawn("rex", args, { env, stdio: ["ignore", out, out] });
		fs.closeSync(out);
		server = started;
		started.on("error", () => void (server = null)); // there is no rex: the wait below says so
		await until("the test's Rex server answers", async () => (await run("rex", ["ls", "--json"], {}).catch(() => ({ code: 1 }))).code === 0);
	};
	const stop = async () => {
		const running = server!;
		server = null;
		if (running.exitCode !== null || running.signalCode !== null) return;
		const ended = once(running, "exit");
		running.kill("SIGTERM"); // the process that this test started
		await ended;
	};
	const records = async (block: string) =>
		JSON.parse((await run("rex", ["block", "call", "-s", block, "-b", block, "program_resume_records"], {})).stdout).records as { trusted?: boolean; command: string[] }[];

	// Everything that the test starts in a tab runs while this file is there, and so ends by itself.
	const keep = path.join(dir, "keep");
	const waiting = `while [ -e ${shellQuote(keep)} ]; do sleep 0.2; done`;
	let failed = true;
	t.after(async () => {
		fs.rmSync(keep, { force: true });
		if (server) await stop();
		if (failed && fs.existsSync(log)) console.log(fs.readFileSync(log, "utf8").trimEnd().split("\n").slice(-30).join("\n"));
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const [main, bin, runs] = ["repo", "bin", "runs"].map((name) => path.join(dir, name));
	for (const folder of [main, bin]) fs.mkdirSync(folder);
	fs.writeFileSync(keep, "");
	// The rule that the README has, for the script of this worktree and the runs of this test.
	fs.writeFileSync(path.join(dir, "init.lua"), `rex.set("resume.trust.spec_runner_test", { command = { ${JSON.stringify(REX_TAB)}, rex.match.under(${JSON.stringify(runs)}) } })\n`);
	const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
	/** The stub of every pi notes its tab, its token and its arguments. */
	const starts = path.join(dir, "starts");
	fs.writeFileSync(path.join(bin, "pi"), `#!/bin/bash\necho "$REX_BLOCK \${OSC7577_TOKEN-unset} $*" >> ${shellQuote(starts)}\n${waiting}\n`, { mode: 0o755 });
	const PATH = `${bin}:/usr/bin:/bin`;
	const piStarts = (block: string) => lines(starts).filter((line) => line.startsWith(`${block} `));
	/** An orchestrator's launch file of the test's own, which notes each start. From its second start on it does `later`. */
	const noting = (name: string, later: string) => {
		const launch = path.join(runs, name, "orchestrator/launch.sh");
		const file = path.join(dir, `${name}.starts`);
		fs.mkdirSync(path.dirname(launch), { recursive: true });
		const text = `#!/bin/bash\necho "$REX_BLOCK \${OSC7577_TOKEN-unset}" >> ${shellQuote(file)}\n[ "$(wc -l < ${shellQuote(file)})" -ge 2 ] && { ${later} }\n${waiting}\n`;
		fs.writeFileSync(launch, text, { mode: 0o755 });
		return { launch, starts: () => lines(file) };
	};

	const state = aRun(main, { mux: "rex" }); // its slug is "demo", and so is the Rex session
	const rd = runDir(path.join(runs, "demo"));
	writeJson(rd.state, state);
	await start();
	// The engine's own tab for an orchestrator: its launch file under the script, with the stub for pi.
	const { handle: orchestrator } = await openOrchestrator(state, rd, { contract: "c", env: {}, flags: [] }, mux, { PATH, first_pause_s: 0 });
	// Two launch files of the test, opened as the engine opens an orchestrator's tab.
	const atOnce = noting("at-once", "exit 0;"); // the report and clear=1 fall into the same second
	const later = noting("later", "sleep 2; exit 3;");
	const tabs = {
		atOnce: await mux.open("rex", "demo", "at-once", dir, REX_TAB, atOnce.launch),
		later: await mux.open("rex", "demo", "later", dir, REX_TAB, later.launch),
	};
	// A step's tab, as the engine opens it.
	const step = { step: "p1-plan", session_id: "s-step", cwd: main, lane: 0, contract: "c", prompt: "go", env: {} };
	const stepTab = await launchStep(state, rd, step, { mux, agent_dir: path.join(dir, "agent"), PATH });
	const files = rd.step("p1-plan");
	await until("the first starts", () => [piStarts(orchestrator), piStarts(stepTab), atOnce.starts(), later.starts()].every((noted) => noted.length === 1));
	const first = readJson<StepProcess>(rd.orchestrator.process)!;
	assert.equal(first.handle, orchestrator);
	await until("Rex has the command of the orchestrator's tab", async () => (await records(orchestrator)).length > 0);
	assert.deepEqual((await records(orchestrator)).map(({ trusted, command }) => ({ trusted, command })), [{ trusted: true, command: [REX_TAB, rd.orchestrator.launch] }]);
	assert.deepEqual(await records(stepTab), []);

	await stop();
	await start();
	await until("the second starts", () => [piStarts(orchestrator), atOnce.starts(), later.starts()].every((noted) => noted.length === 2));
	// The orchestrator's tab: the same block, the same session, a new shell, and no token for pi.
	const second = readJson<StepProcess>(rd.orchestrator.process)!;
	assert.deepEqual([second.handle, second.session_id], [orchestrator, first.session_id]);
	assert.notEqual(second.pid, first.pid);
	assert.ok(piStarts(orchestrator).every((line) => line.startsWith(`${orchestrator} unset --session-id ${first.session_id} `)));
	assert.deepEqual([atOnce.starts(), later.starts()], [Array(2).fill(`${tabs.atOnce} unset`), Array(2).fill(`${tabs.later} unset`)]);
	// The step's tab: nothing started it again, it is a shell, and the engine closes it.
	assert.deepEqual([piStarts(stepTab).length, shellOf(files), await mux.alive(stepTab)], [1, null, true]);
	const typed = path.join(dir, "typed");
	await mux.send(stepTab, `echo shell > ${shellQuote(typed)}`);
	await until("the shell of the step's tab reads what is typed", () => fs.existsSync(typed));
	await closeStep(files, mux);
	assert.equal(await mux.alive(stepTab), false);
	// The two launch files have returned: Rex has forgotten their commands.
	await until("no record of the two that returned", async () => (await records(tabs.atOnce)).length + (await records(tabs.later)).length === 0);
	assert.equal((await records(orchestrator)).length, 1);

	await stop();
	await start();
	await until("the third start of the orchestrator's pi", () => piStarts(orchestrator).length === 3);
	await new Promise((resolve) => setTimeout(resolve, 3000)); // after the first restart all three started within one second
	assert.deepEqual([atOnce.starts().length, later.starts().length], [2, 2]);
	assert.deepEqual([await mux.alive(tabs.atOnce), await mux.alive(tabs.later)], [true, true]); // they stay, as shells
	failed = false;
});
