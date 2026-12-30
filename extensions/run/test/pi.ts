/** Runs a step or an orchestrator in a real Pi, in a tmux of its own; a step also in a Rex session of its own. */
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultRun } from "../../worktree/fill.ts";
import { shellQuote } from "../../worktree/rewrite.ts";
import type { RunEvent } from "../core/protocol.ts";
import type { RunState, StepReport } from "../core/state.ts";
import { loadState, readIntact, readJson, type RunDir, saveState } from "../io/dir.ts";
import { exportLines, launchStep, type StepProcess } from "../io/launch.ts";
import { bootId, isAlive, type Owner } from "../io/lease.ts";
import { type Multiplexer, type Mux, multiplexer } from "../io/mux.ts";
import { type Role, roleEnv } from "../role.ts";
import type { StepState } from "../step/session.ts";
import { endRex, type makeStep, makeTmp, ownTmux, type T } from "./repo.ts";
import { atEnd, LONG_MS, simRun } from "./sim.ts";

/** The arguments as an object, or as the text that the model wrote. */
type Calls = [tool: string, args: Record<string, unknown> | string][];
/**
 * A text, a failed response, tool calls, tool calls in a response that hit the output limit, or no
 * response at all, until the turn is aborted or also after that.
 */
export type Say = string | { error: string } | Calls | { cut: Calls } | { hang: "until aborted" | "for ever" };
/** seen: the text of the last message of each request. tools: the names of all tools at the last one. section: latest replayed sections["spec-runner"]. */
export type Heard = { seen: string[]; tools: string[]; section: string | null };
export type Ran = Heard & { exit: number | null; report: StepReport | null; state: StepState | null };

const missing = ["pi", "tmux"].filter((name) => spawnSync("which", [name]).status !== 0);
/** For test options. */
export const skip: string | false = missing.length > 0 && `no ${missing.join(" and no ")}`;

const LIMIT_MS = 20_000;
const extension = (name: string) => path.join(import.meta.dirname, name);
// The file is there, and empty, a moment before its first line.
const linesOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const heard = (answers: string): Heard => ({
	seen: linesOf(`${answers}.seen`).map((line) => JSON.parse(line)),
	tools: readIntact<string[]>(`${answers}.tools`) ?? [],
	section: readIntact<string | null>(`${answers}.section`) ?? null,
});
export const muxOf = (own: string[]) => multiplexer((cmd, args, opts) => defaultRun(cmd, [...own, ...args], opts));
/** The flags of a pi with the scripted model and this extension, and nothing of the owner's. */
export const FAUX_FLAGS = ["-ne", "--offline", "-e", extension("faux.ts"), "-e", extension("../index.ts")];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function readPid(pidFile: string): number | null {
	try {
		const n = Number(fs.readFileSync(pidFile, "utf8").trim());
		return Number.isInteger(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

async function openPi(
	mux: Multiplexer,
	{ session, window, cwd, session_id, env, flags, script, pidFile }: {
		session: string;
		window: string;
		cwd: string;
		session_id: string;
		env: Record<string, string>;
		flags: string[];
		script: string;
		pidFile: string;
	},
): Promise<string> {
	fs.mkdirSync(path.dirname(script), { recursive: true });
	const piArgs = ["--session-id", session_id, "--model", "faux/m", "--thinking", "off", "--approve", ...flags].map(shellQuote).join(" ");
	const body = [
		"#!/bin/bash",
		`export PATH=${shellQuote(process.env.PATH ?? "")}`,
		"unset OSC7577_TOKEN PI_HIDE_STATUS PI_PROGRAM_STATUS SPEC_RUNNER_ROLE",
		exportLines(env),
		`cd ${shellQuote(cwd)} || exit 1`,
		`echo $$ > ${shellQuote(pidFile)}`,
		`exec pi ${piArgs}`,
		"",
	].join("\n");
	fs.writeFileSync(script, body, { mode: 0o755 });
	return mux.open("tmux", session, window, cwd, script);
}

async function closePi(handle: string, pidFile: string, mux: Multiplexer): Promise<void> {
	const pid = readPid(pidFile);
	await mux.close(handle).catch(() => {});
	if (!pid) return;
	for (let i = 0; i < 100 && isAlive({ pid, boot_id: bootId() }); i++) await pause(50);
}

/**
 * Runs the step in a real Pi whose model says `says` in turn, until pi ends or `until` holds. Then
 * closes its window. A second call with the same `session_id` reopens the session.
 * `real`: a real model instead, with the owner's agent folder and extensions as they are.
 */
export async function runStep(
	t: T,
	step: ReturnType<typeof makeStep>,
	says: Say[],
	{ session_id = randomUUID(), role = { role: "step", run: step.dir.root, step: step.name }, env = {}, until = () => false, tmux, real, prompt = "go", flags }: {
		session_id?: string;
		role?: Role | null;
		env?: Record<string, string>;
		until?: (now: Ran) => boolean;
		tmux?: string[]; // from ownTmux, when the test needs that server itself
		real?: { mux: Mux; model: string; prompt: string; limit_ms: number };
		prompt?: string; // the first message of a step with the scripted model
		flags?: string[]; // more flags for its pi
	} = {},
): Promise<Ran> {
	const files = step.dir.step(step.name);
	const at = (name: string) => path.join(path.dirname(step.dir.root), name);
	const answers = at("answers.json");
	fs.writeFileSync(answers, JSON.stringify(says));
	fs.rmSync(`${answers}.seen`, { force: true });

	const which = real?.mux ?? "tmux";
	const mux = muxOf(which === "tmux" ? (tmux ?? ownTmux(t)) : []); // Rex has one server: there the session is our own
	const run: RunState = {
		...step.run,
		mux: which,
		slug: real ? `spec-runner-test-${randomBytes(4).toString("hex")}` : step.run.slug,
		model: real?.model ?? "faux/m",
		thinking: "off",
		setup: { ...step.run.setup!, pi_flags: real ? ["--session-dir", at("sessions"), "-e", extension("../index.ts")] : FAUX_FLAGS },
	};
	const launch = {
		step: step.name, session_id, cwd: step.repo, lane: 0, contract: "This is a test.", prompt: real?.prompt ?? prompt, flags,
		env: {
			...(role && roleEnv(role)),
			...(!real && { FAUX_ANSWERS: answers, PI_CODING_AGENT_DIR: at("agent") }),
			PI_SUBAGENTS_TEMP_ROOT: at("subagents"), // the machine's own runs stay out
			...env,
		},
	};
	const handle = await launchStep(run, step.dir, launch, { mux, agent_dir: at("agent") });

	const look = (): Ran => ({
		exit: readJson<StepProcess>(files.process)?.exit_code ?? null,
		report: readJson<StepReport>(files.report),
		state: readJson<StepState>(files.state),
		...heard(answers),
	});
	try {
		const end = Date.now() + (real?.limit_ms ?? LIMIT_MS);
		for (;;) {
			const ran = look();
			if (ran.exit !== null || until(ran)) return ran;
			if (Date.now() > end) throw new Error(`the step did not end: ${JSON.stringify(ran, null, 2)}\n${await mux.tail(handle)}`);
			await pause(50);
		}
	} finally {
		await closeWindow(files.process, () => mux.close(handle));
		if (which === "rex") endRex(run.slug);
	}
}

/** Returns when its pi is gone, too: the session can be reopened then. */
async function closeWindow(file: string, close: () => Promise<void>): Promise<void> {
	const shell = readJson<StepProcess>(file)?.pid;
	const children = shell ? spawnSync("pgrep", ["-P", `${shell}`]).stdout.toString().split("\n").filter(Boolean).map(Number) : [];
	await close();
	for (let i = 0; i < 100 && children.some((pid) => isAlive({ pid, boot_id: bootId() })); i++) await pause(50);
}

/** owner: who drives the run. pid: the Pi process id in the test tmux window. */
export type Look = Heard & { run: RunState; events: RunEvent[]; owner: Owner | null; pid: number | null };
export type Orchestrator = {
	dir: RunDir;
	mux: Multiplexer;
	tmux: string[]; // the arguments of the test's own tmux server
	readonly handle: string;
	session_id: string;
	look(): Look;
	/** Fails with what the window shows. */
	until(ok: (now: Look) => boolean, what: string): Promise<Look>;
	/** Waits until the window shows the text. */
	shows(text: string): Promise<void>;
	close(): Promise<void>;
	reopen(extraEnv?: Record<string, string>): Promise<void>;
};

/**
 * Opens a run without a setup in a real Pi whose model says `says` in turn, also after its session
 * is reopened via `reopen()`. `prepare` changes the run before that. The window is closed at the end of the test.
 */
export async function runOrchestrator(
	t: T,
	{ says, prepare = () => {}, env = {}, flags = [] }: {
		says: Say[];
		prepare?: (run: RunState, dir: RunDir) => void;
		env?: Record<string, string>;
		flags?: string[];
	},
): Promise<Orchestrator> {
	const { dir, run, agent_dir } = simRun(t, { setup: null, baseline: null, plans: [], model: "faux/m", thinking: "off" });
	prepare(run, dir);
	saveState(dir, run);
	const answers = path.join(agent_dir, "answers.json");
	fs.writeFileSync(answers, JSON.stringify(says));

	const own = ownTmux(t);
	const mux = muxOf(own);
	const session_id = randomUUID();
	const script = path.join(agent_dir, "run-pi.sh");
	const pidFile = path.join(agent_dir, "pi.pid");
	const baseEnv = {
		FAUX_ANSWERS: answers,
		PI_CODING_AGENT_DIR: path.join(agent_dir, "pi"),
		SPEC_RUNNER_HOME: agent_dir,
		...env,
	};
	const allFlags = [...FAUX_FLAGS, ...flags];
	let handle = await openPi(mux, {
		session: `orch-${run.slug}`,
		window: "orchestrator",
		cwd: run.main_checkout,
		session_id,
		env: { ...roleEnv({ role: "orchestrator", run: dir.root }), ...baseEnv },
		flags: allFlags,
		script,
		pidFile,
	});
	const close = () => closePi(handle, pidFile, mux);
	// A step that the run has just opened writes into folders that go next.
	atEnd(t, () => void spawnSync("tmux", [...own, "kill-server"]));
	atEnd(t, close);

	const reopen = async (extraEnv: Record<string, string> = {}) => {
		await close();
		fs.rmSync(pidFile, { force: true });
		handle = await openPi(mux, {
			session: `orch-${run.slug}`,
			window: "orchestrator",
			cwd: run.main_checkout,
			session_id,
			env: { ...baseEnv, ...extraEnv }, // NO SPEC_RUNNER_ROLE: ROLE_ENTRY drives re-attachment
			flags: allFlags,
			script,
			pidFile,
		});
	};
	const look = (): Look => ({
		run: loadState(dir)!,
		events: linesOf(dir.events).map((line) => JSON.parse(line)),
		owner: fs.statSync(dir.owner, { throwIfNoEntry: false })?.isFile() ? readIntact<Owner>(dir.owner) : null,
		pid: readPid(pidFile),
		...heard(answers),
	});
	const until: Orchestrator["until"] = async (ok, what) => {
		for (const end = Date.now() + LONG_MS; ; await pause(50)) {
			const now = look();
			if (ok(now)) return now;
			if (Date.now() > end) throw new Error(`never happened: ${what}\n${JSON.stringify(now, null, 2)}\n${await mux.tail(handle)}`);
		}
	};
	const shows = async (text: string) => {
		for (const end = Date.now() + LONG_MS; !(await mux.tail(handle)).includes(text); await pause(50))
			if (Date.now() > end) throw new Error(`never shown: ${text}\n${await mux.tail(handle)}`);
	};
	return {
		dir,
		mux,
		tmux: own,
		get handle() {
			return handle;
		},
		session_id,
		look,
		until,
		shows,
		close,
		reopen,
	};
}

export type InlineSession = {
	agent_dir: string;
	session_id: string;
	mux: Multiplexer;
	readonly handle: string;
	pid(): number | null;
	close(): Promise<void>;
	reopen(extraEnv?: Record<string, string>): Promise<void>;
	heard(): Heard;
	until(ok: (now: Heard) => boolean, what: string): Promise<Heard>;
	shows(text: string): Promise<void>;
};

/** Launches an ordinary interactive Pi session (NO SPEC_RUNNER_ROLE) in `cwd` to test calling `start_run` inline. */
export async function runInline(
	t: T,
	{ cwd, says, env = {}, flags = [], agent_dir = makeTmp(t), session_id = randomUUID() }: {
		cwd: string;
		says: Say[];
		env?: Record<string, string>;
		flags?: string[];
		agent_dir?: string;
		session_id?: string;
	},
): Promise<InlineSession> {
	const answers = path.join(agent_dir, "answers.json");
	fs.writeFileSync(answers, JSON.stringify(says));
	const mux = muxOf(ownTmux(t));
	const session = `inline-${randomBytes(4).toString("hex")}`;
	const script = path.join(agent_dir, "inline-pi.sh");
	const pidFile = path.join(agent_dir, "inline-pi.pid");
	const baseEnv = {
		FAUX_ANSWERS: answers,
		PI_CODING_AGENT_DIR: path.join(agent_dir, "pi"),
		SPEC_RUNNER_HOME: agent_dir,
		...env,
	};
	const allFlags = [...FAUX_FLAGS, ...flags];
	let handle = await openPi(mux, { session, window: "main", cwd, session_id, env: baseEnv, flags: allFlags, script, pidFile });
	const close = () => closePi(handle, pidFile, mux);
	atEnd(t, close);

	const reopen = async (extraEnv: Record<string, string> = {}) => {
		await close();
		fs.rmSync(pidFile, { force: true });
		handle = await openPi(mux, {
			session,
			window: "main",
			cwd,
			session_id,
			env: { ...baseEnv, ...extraEnv },
			flags: allFlags,
			script,
			pidFile,
		});
	};
	const until: InlineSession["until"] = async (ok, what) => {
		for (const end = Date.now() + LONG_MS; ; await pause(50)) {
			const now = heard(answers);
			if (ok(now)) return now;
			if (Date.now() > end) throw new Error(`never happened: ${what}\n${JSON.stringify(now, null, 2)}\n${await mux.tail(handle)}`);
		}
	};
	const shows = async (text: string) => {
		for (const end = Date.now() + LONG_MS; !(await mux.tail(handle)).includes(text); await pause(50))
			if (Date.now() > end) throw new Error(`never shown: ${text}\n${await mux.tail(handle)}`);
	};
	return {
		agent_dir,
		session_id,
		mux,
		get handle() {
			return handle;
		},
		pid: () => readPid(pidFile),
		close,
		reopen,
		heard: () => heard(answers),
		until,
		shows,
	};
}
