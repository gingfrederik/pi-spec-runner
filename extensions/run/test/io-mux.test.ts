import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultRun, type Runner } from "../../worktree/fill.ts";
import { currentMux, type Multiplexer, multiplexer, type Mux, tmuxTarget } from "../io/mux.ts";
import { endRex, makeTmp, ownTmux, type T, until } from "./repo.ts";

/** out: a string, or an object sent as JSON; dies: the runner rejects. */
type Reply = { code?: number; out?: unknown; dies?: true };

/** Answers by the longest key that the command line starts with; without one: exit 0, no output. */
function fake(replies: Record<string, Reply> = {}): { calls: string[][]; mux: Multiplexer } {
	const calls: string[][] = [];
	const run: Runner = async (cmd, args) => {
		calls.push([cmd, ...args]);
		const line = [cmd, ...args].join(" ");
		const [key] = Object.keys(replies).filter((k) => line.startsWith(k)).sort((a, b) => b.length - a.length);
		const { code = 0, out = "", dies } = replies[key] ?? {};
		if (dies) throw new Error("died");
		return { code, stdout: typeof out === "string" ? out : JSON.stringify(out), stderr: code ? "boom" : "" };
	};
	return { calls, mux: multiplexer(run) };
}

const open = (m: Multiplexer, mux: Mux, file = "/r/launch.sh") => m.open(mux, "demo", "p1-plan", "/w", file);
const sessions = (...labels: string[]) => ({ out: { sessions: labels.map((label, i) => ({ label, session_id: `session:${i}` })) } });
const LOOK = ["tmux", "has-session", "-t", "=demo:"];
const LIST = ["rex", "ls", "--json"];

test("a run uses Rex only in a Rex terminal outside tmux", () => {
	assert.deepEqual([{}, { REX_BLOCK: "b" }, { REX_BLOCK: "b", TMUX: "t" }].map(currentMux), ["tmux", "rex", "tmux"]);
});

test("tmux: a step is a new window of the session", async () => {
	const { calls, mux } = fake({ "tmux new-window": { out: "@42\n" } });
	assert.equal(await open(mux, "tmux", "/r dir/it's.sh"), "@42");
	assert.deepEqual(calls, [LOOK, ["tmux", "new-window", "-d", "-P", "-F", "#{window_id}", "-n", "p1-plan", "-t", "=demo:", "-c", "/w", "'/r dir/it'\\''s.sh'"]]);
});

test("tmux: without a session the step is the only window of a new one", async () => {
	const { calls, mux } = fake({ "tmux has-session": { code: 1 }, "tmux new-session": { out: "@41\n" } });
	assert.equal(await open(mux, "tmux"), "@41");
	assert.deepEqual(calls, [LOOK, ["tmux", "new-session", "-d", "-P", "-F", "#{window_id}", "-n", "p1-plan", "-s", "demo", "-c", "/w", "'/r/launch.sh'"]]);
});

test("tmux: every dot of a session's name is a _, in the look-up and in the new session", async () => {
	const { calls, mux } = fake({ "tmux has-session": { code: 1 }, "tmux new-session": { out: "@41\n" } });
	await mux.open("tmux", "v1.2.3-port", "p1-plan", "/w", "/r/launch.sh");
	assert.deepEqual(calls, [
		["tmux", "has-session", "-t", "=v1_2_3-port:"],
		["tmux", "new-session", "-d", "-P", "-F", "#{window_id}", "-n", "p1-plan", "-s", "v1_2_3-port", "-c", "/w", "'/r/launch.sh'"],
	]);
	assert.equal(tmuxTarget("v1.2.3-port"), "=v1_2_3-port:");
});

test("rex: a label that only starts with the session's name is another session", async () => {
	const { calls, mux } = fake({ "rex ls": sessions("demo-orch"), "rex new": { out: { initial_windows: [{ block_ids: ["block:b1"] }] } } });
	assert.equal(await open(mux, "rex"), "block:b1");
	assert.deepEqual(calls, [LIST, ["rex", "new", "demo", "-c", "/w", "--window", "p1-plan", "--json", "--", "/r/launch.sh"]]);
});

test("rex: a step is a tab of the first session with that label", async () => {
	const { calls, mux } = fake({ "rex ls": sessions("x", "demo", "demo"), "rex window new": { out: { block_ids: ["block:b2"] } } });
	assert.equal(await open(mux, "rex"), "block:b2");
	assert.deepEqual(calls, [
		LIST, ["rex", "window", "new", "-s", "session:1", "p1-plan", "-c", "/w", "--focus=false", "--json", "--", "/r/launch.sh"],
	]);
});

test("a command of several words reaches Rex word by word, and tmux as one quoted line", async () => {
	const command = ["/p/run-cmd.sh", "/r dir/it's.sh"] as const;
	const made = fake({ "rex ls": sessions(), "rex new": { out: { initial_windows: [{ block_ids: ["block:b1"] }] } } });
	await made.mux.open("rex", "demo", "orchestrator", "/w", ...command);
	assert.deepEqual(made.calls, [LIST, ["rex", "new", "demo", "-c", "/w", "--window", "orchestrator", "--json", "--", ...command]]);
	const added = fake({ "rex ls": sessions("demo"), "rex window new": { out: { block_ids: ["block:b2"] } } });
	await added.mux.open("rex", "demo", "orchestrator", "/w", ...command);
	assert.deepEqual(added.calls[1], ["rex", "window", "new", "-s", "session:0", "orchestrator", "-c", "/w", "--focus=false", "--json", "--", ...command]);
	const tmux = fake({ "tmux new-window": { out: "@42\n" } });
	await tmux.mux.open("tmux", "demo", "orchestrator", "/w", ...command);
	assert.deepEqual(tmux.calls[1].slice(-3), ["-c", "/w", "'/p/run-cmd.sh' '/r dir/it'\\''s.sh'"]);
});

test("open fails without a handle, and makes no session when the sessions are unknown", async () => {
	await assert.rejects(open(fake().mux, "tmux"), /no window/);
	await assert.rejects(open(fake({ "rex ls": sessions(), "rex new": { out: {} } }).mux, "rex"), /no window/);
	await assert.rejects(open(fake({ "tmux new-window": { code: 1 } }).mux, "tmux"), /boom/);
	const { calls, mux } = fake({ "rex ls": { code: 4 } });
	await assert.rejects(open(mux, "rex"), /boom/);
	assert.deepEqual(calls, [LIST]);
});

test("two first opens at once make one session, and a failed open does not hold up the next", async () => {
	let session: "none" | "starting" | "there" = "none";
	const first = multiplexer(async (_cmd, [what]) => {
		if (what === "has-session") return { code: session === "there" ? 0 : 1, stdout: "", stderr: "" };
		if (what === "new-window") return { code: 0, stdout: "@2\n", stderr: "" };
		if (session !== "none") return { code: 1, stdout: "", stderr: "duplicate session" };
		session = "starting";
		await new Promise((resolve) => setTimeout(resolve, 20));
		session = "there";
		return { code: 0, stdout: "@1\n", stderr: "" };
	});
	assert.deepEqual(await Promise.all([open(first, "tmux"), open(first, "tmux")]), ["@1", "@2"]);

	let windows = 0;
	const second = multiplexer(async (_cmd, [what]) => {
		if (what === "new-window" && ++windows === 1) return { code: 1, stdout: "", stderr: "boom" };
		return { code: 0, stdout: "@3\n", stderr: "" };
	});
	const [failed, next] = await Promise.allSettled([open(second, "tmux"), open(second, "tmux")]);
	assert.deepEqual([failed.status, next], ["rejected", { status: "fulfilled", value: "@3" }]);
});

for (const [name, handle, reply, alive] of [
	["tmux finds it", "@1", {}, true],
	["tmux does not", "@1", { code: 1 }, false],
	["tmux gives no answer", "@1", { dies: true }, true],
	["rex finds it", "block:b", {}, true],
	["rex does not", "block:b", { code: 3 }, false],
	["the Rex server cannot be reached", "block:b", { code: 4 }, true],
	["rex gives no answer", "block:b", { dies: true }, true],
] as [string, string, Reply, boolean][])
	test(`alive: ${name}`, async () => {
		const { calls, mux } = fake({ tmux: reply, rex: reply });
		assert.equal(await mux.alive(handle), alive);
		assert.deepEqual(calls, [handle === "@1" ? ["tmux", "list-panes", "-t", "@1"] : ["rex", "block", "inspect", "-s", "block:b", "block:b", "--json"]]);
	});

test("tail, send and close use the handle's multiplexer", async () => {
	const { calls, mux } = fake({ "tmux capture-pane": { out: "a pane\n" }, "rex capture": { out: "a tab\n" } });
	const text = "-it's (b);";
	const tails: string[] = [];
	for (const handle of ["@1", "block:b"]) {
		tails.push(await mux.tail(handle));
		await mux.send(handle, text);
		await mux.close(handle);
	}
	assert.deepEqual(tails, ["a pane\n", "a tab\n"]);
	assert.deepEqual(calls, [
		["tmux", "capture-pane", "-p", "-t", "@1"],
		["tmux", "send-keys", "-t", "@1", "-l", "--", "-it's (b)\\;"], // tmux takes a last ";" for the end of its command
		["tmux", "send-keys", "-t", "@1", "Enter"],
		["tmux", "kill-window", "-t", "@1"],
		["rex", "capture", "-s", "block:b", "-b", "block:b", "--trim"],
		["rex", "send", "-s", "block:b", "-b", "block:b", "--", text],
		["rex", "send-key", "-s", "block:b", "-b", "block:b", "enter"],
		["rex", "block", "close", "-s", "block:b", "block:b"],
	]);
	for (const reply of [{ code: 1 }, { dies: true }] as Reply[]) assert.equal(await fake({ tmux: reply }).mux.tail("@1"), "");
});

test("focus shows the window, and that nobody looks is no failure", async () => {
	const shows = [
		["tmux", "select-window", "-t", "@1"],
		["tmux", "switch-client", "-t", "@1"],
		["rex", "focus", "-s", "block:b", "block:b"],
	];
	for (const reply of [{}, { code: 1 }] as Reply[]) {
		const { calls, mux } = fake({ tmux: reply, rex: reply });
		await mux.focus("@1");
		await mux.focus("block:b");
		assert.deepEqual(calls, shows);
	}
	const silent = fake({ tmux: { dies: true }, rex: { dies: true } });
	for (const handle of ["@1", "block:b", "%5"]) await silent.mux.focus(handle);
	assert.deepEqual(silent.calls, [shows[0], shows[2]]);
});

test("closing a window that is gone is fine; one that stays open is an error", async () => {
	await fake({ tmux: { code: 1 } }).mux.close("@1");
	await assert.rejects(fake({ "tmux kill-window": { code: 1 } }).mux.close("@1"), /@1/);
});

test("an unknown handle calls nothing", async () => {
	const { calls, mux } = fake();
	for (const use of [mux.alive, mux.tail, mux.close, (h: string) => mux.send(h, "x")]) await assert.rejects(use("%5"), /%5/);
	assert.deepEqual(calls, []);
});

/** Opens, types into and closes real windows of a session made for the test. `gone`: that session does not exist. */
async function useReal(t: T, mux: Multiplexer, kind: Mux, session: string, gone: () => Promise<boolean>): Promise<void> {
	const dir = makeTmp(t);
	const file = path.join(dir, "a step.sh");
	fs.writeFileSync(file, "#!/bin/bash\nexec cat\n", { mode: 0o755 });
	const handles = await Promise.all([1, 2, 3].map((n) => mux.open(kind, session, `step-${n}`, dir, file)));
	try {
		assert.equal(new Set(handles).size, 3);
		for (const text of ["-it's (b);", "a\\;"]) {
			await mux.send(handles[0], text);
			await until(async () => (await mux.tail(handles[0])).includes(text), `${text} arrives`, 5000);
		}
		await mux.close(handles[0]);
		await until(async () => !(await mux.alive(handles[0])), "the window is gone", 5000);
		assert.equal(await mux.alive(handles[1]), true);
		if (kind === "rex") endRex(session);
		assert.equal(await gone(), false);
	} finally {
		for (const handle of handles) await mux.close(handle);
	}
	await until(async () => !(await Promise.all(handles.map(mux.alive))).includes(true), "the windows are gone", 5000);
	if (kind === "rex") endRex(session);
	assert.equal(await gone(), true);
}

const has = (cmd: string) => spawnSync(cmd, [cmd === "tmux" ? "-V" : "--help"]).status === 0;

test("real tmux, on a server of its own; the session's name has a dot", { skip: !has("tmux") && "no tmux" }, async (t) => {
	const own = ownTmux(t);
	const mux = multiplexer((cmd, args, opts) => defaultRun(cmd, [...own, ...args], opts));
	const session = "run-io-1.2";
	await useReal(t, mux, "tmux", session, async () => spawnSync("tmux", [...own, "has-session", "-t", tmuxTarget(session)]).status !== 0);
});

const rex = process.env.SPEC_RUNNER_TEST_REX === "1" && has("rex");
test("real Rex, on the live server, in a session of its own", { skip: !rex && "set SPEC_RUNNER_TEST_REX=1" }, async (t) => {
	const session = `run-io-test-${process.pid}`;
	const gone = async () => {
		const { stdout } = await defaultRun("rex", ["ls", "--json"], {});
		return !JSON.parse(stdout).sessions.some((s: { label: string }) => s.label === session);
	};
	await useReal(t, multiplexer(), "rex", session, gone);
});
