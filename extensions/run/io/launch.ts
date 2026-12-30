/** Starts and ends a step's session: its contract and launch file, and the window that runs that file. */
import fs from "node:fs";
import path from "node:path";
import { defaultRun } from "../../worktree/fill.ts";
import { shellQuote } from "../../worktree/rewrite.ts";
import { type RunInfo, type RunState, type Setup } from "../core/state.ts";
import { readIntact, type RunDir, type StepDir, writeAtomic } from "./dir.ts";
import { isAlive, type Proc, SAME_TIME_MS, startOf } from "./lease.ts";
import type { Multiplexer } from "./mux.ts";

export type StepLaunch = {
	step: string;
	session_id: string; // the same id again reopens that session, with `prompt` as its next message
	cwd: string;
	lane: number; // 0 for an audit
	contract: string; // from contractText
	prompt: string;
	carried?: Record<string, string>;
	env: Record<string, string>; // for our extension in the step's session; wins over the repo's variables
	flags?: string[]; // more flags for this pi
	model?: string;
	thinking?: string;
};
/**
 * `process.json`, written by the launch file. `handle` is its window while the shell runs (`shellOf`);
 * afterwards a tmux id can be another window. A Rex block id is given only once, so its tab can be closed
 * also after the shell has ended (`closeRestored`). The shell lives a moment longer than a window that is
 * closed, so only the multiplexer knows whether it is open. pi itself runs while `exit_code` is null.
 */
export type StepProcess = Proc & { session_id: string; handle: string; exit_code: number | null };

/** The record while its shell runs. Another program can have its id by now: one that started after the shell wrote the file. */
export function shellOf(files: StepDir): StepProcess | null {
	const record = readIntact<StepProcess>(files.process);
	if (!record || !isAlive(record)) return null;
	const written = fs.statSync(files.process, { throwIfNoEntry: false })?.mtimeMs ?? Number.NaN;
	return startOf(record.pid) - written > SAME_TIME_MS ? null : record;
}

/** Fills in each `{{NAME}}` once: a value that holds one itself stays as it is. */
export function contractText(template: string, values: Record<string, string>, references: RunInfo["references"]): string {
	const text = template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
		if (!Object.hasOwn(values, name)) throw new Error(`the contract has no value for ${name}`);
		return values[name];
	});
	if (!references.length) return text;
	const about = "**References.** The owner approved these files for this run. Read the ones your step touches.";
	return `${text}\n${about}\n\n${references.map((r) => `- \`${r.path}\`: ${r.about}\n`).join("")}`;
}

/** The repo's variables for a session or a command in this lane. The cap does not count here: it can be lowered while a plan runs in a lane above it. */
export function laneEnv(setup: Setup | null, lane: number): Record<string, string> {
	if (!Number.isInteger(lane) || lane < 0) throw new Error(`there is no lane ${lane}`);
	const lanes = setup?.lane_env ?? [{}];
	if (lane < lanes.length) return { ...setup?.env, ...lanes[lane] };
	if (lanes.length === 1 && Object.keys(lanes[0]).length === 0) return { ...setup?.env };
	throw new Error(`there is no lane ${lane}`);
}

export function exportLines(env: Record<string, string>): string {
	return Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`).join("\n");
}

/**
 * The lines every launch file needs: our PATH, its window, and `record <exit code>`, which writes `process.json`.
 * - PATH: a tab starts with the login shell's, and a session runs the repo's commands with ours.
 * - OSC7577_TOKEN: with it pi registers a resume command with Rex, which would restart the session
 *   after a server restart as a bare one: no contract, model or flags.
 */
export function launchHeader(mux: RunInfo["mux"], session_id: string, files: StepDir, PATH: string): string {
	const q = shellQuote;
	const [record, temp] = [q(files.process), q(`${files.process}.tmp`)];
	return `export PATH=${q(PATH)}
unset OSC7577_TOKEN
boot=$(/usr/sbin/sysctl -n kern.bootsessionuuid 2> /dev/null || cat /proc/sys/kernel/random/boot_id 2> /dev/null)
handle="${mux === "tmux" ? `$(tmux display-message -p -t "$TMUX_PANE" '#{window_id}')` : "$REX_BLOCK"}"
record() {
  printf '{"pid":%s,"boot_id":"%s","session_id":"%s","handle":"%s","exit_code":%s}\\n' \\
    "$$" "$boot" ${q(session_id)} "$handle" "$1" > ${temp} && /bin/mv -f ${temp} ${record}
}`;
}

/** Where `auto-resume.ts` keeps a file for each session that it will continue, named by the session's id. */
export function pauseDir(agent_dir: string): string {
	return path.join(agent_dir, "state", "spec-runner-paused");
}

export function launchFile(run: RunState, launch: StepLaunch, files: StepDir, { agent_dir, PATH }: { agent_dir: string; PATH: string }): string {
	const q = shellQuote;
	const env = {
		...launch.carried,
		...laneEnv(run.setup, launch.lane),
		PI_INTERCOM_ASK_TIMEOUT_MS: "1800000",
		// Nobody looks at the pane, and nobody attends a step: no footer or widgets, a pause is told by a
		// file, and no state goes to the terminal, where Rex would raise a badge or a sound for every step.
		PI_HIDE_STATUS: "1",
		PI_PROGRAM_STATUS: "0",
		PI_AUTO_RESUME_PAUSE_DIR: pauseDir(agent_dir),
		...launch.env,
	};
	const pi = [
		"--session-id", launch.session_id, "--model", launch.model ?? run.model, "--thinking", launch.thinking ?? run.thinking,
		run.trust ? "--approve" : "--no-approve", // so no tab waits at pi's trust prompt
		...(run.setup?.pi_flags ?? []), ...(launch.flags ?? []),
		"--append-system-prompt", files.contract, "-n", `${run.slug} ${launch.step}`, launch.prompt,
	];
	// A failed cd skips pi, not the end: the window stays open, and the record says what happened.
	return `#!/bin/bash
# A restored tab may run this again. Only the engine reopens a step.
[ -e ${q(files.process)} ] && exit 0
${launchHeader(run.mux, launch.session_id, files, PATH)}
record null
${exportLines(env)}
cd ${q(launch.cwd)} && pi ${pi.map(q).join(" ")}
record $?
echo '[pi exited]'
sleep 86400
`;
}

/** Returns the window's handle. Safe to repeat: a session that already runs is not started twice. */
export async function launchStep(
	run: RunState,
	dir: RunDir,
	launch: StepLaunch,
	{ mux, agent_dir, PATH = process.env.PATH ?? "", wait_ms = 1000 }: { mux: Multiplexer; agent_dir: string; PATH?: string; wait_ms?: number },
): Promise<string> {
	const files = dir.step(launch.step);
	if (!fs.statSync(launch.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`there is no folder ${launch.cwd}`);
	const text = launchFile(run, launch, files, { agent_dir, PATH });

	const old = shellOf(files);
	if (old && (await mux.alive(old.handle))) {
		if (old.session_id === launch.session_id && old.exit_code === null) return old.handle;
		await mux.close(old.handle);
	}
	if (!old) await closeRestored(files, mux); // before the record goes: nothing else names the tab
	fs.rmSync(files.process, { force: true });
	writeAtomic(files.contract, launch.contract);
	return openWindow(run, launch.step, launch.cwd, files, text, { mux, wait_ms });
}

/** Writes the launch file and opens the window that runs it. Returns the window's handle. */
async function openWindow(
	run: RunInfo, name: string, cwd: string, files: StepDir, text: string, { mux, wait_ms }: { mux: Multiplexer; wait_ms: number },
): Promise<string> {
	writeAtomic(files.launch, text);
	fs.chmodSync(files.launch, 0o755);
	try {
		return await mux.open(run.mux, run.slug, name, cwd, files.launch);
	} catch (e) {
		// The multiplexer can be late with its answer and open the window all the same.
		await new Promise((resolve) => setTimeout(resolve, wait_ms));
		const late = shellOf(files);
		if (late) return late.handle;
		fs.rmSync(files.launch, { force: true }); // a tab that appears later still runs nothing
		throw e;
	}
}

/** The name of the window that follows the activity log, next to those of the steps. */
export const LOG_WINDOW = "log";

/** The launch file of the window that follows the activity log. */
export function logLaunch(run: RunInfo, dir: RunDir, PATH: string): string {
	const q = shellQuote;
	const files = dir.log;
	// exec: the process of the record is the `tail` itself.
	return `#!/bin/bash
# A restored tab may run this again. Only the engine reopens the log.
[ -e ${q(files.process)} ] && exit 0
${launchHeader(run.mux, LOG_WINDOW, files, PATH)}
record null
touch ${q(dir.activity)}
exec tail -n 200 -F ${q(dir.activity)}
`;
}

/**
 * Opens the window `log` in the run's session. Null: it is there already. Rejects when it cannot be opened.
 * Returns when the window's shell has written its record, or after `record_ms` without one: only the record
 * tells the next call, of this process or another, that the window is there.
 * signal: of a caller that stops. The wait for the record ends with it, not a call of the multiplexer. The
 * caller then closes the window by the handle that it gets: without its record, the next call would open a second one.
 */
export async function openLog(
	run: RunInfo,
	dir: RunDir,
	{ mux, PATH = process.env.PATH ?? "", wait_ms = 1000, record_ms = 5000, signal }: { mux: Multiplexer; PATH?: string; wait_ms?: number; record_ms?: number; signal?: AbortSignal },
): Promise<string | null> {
	const files = dir.log;
	const old = shellOf(files);
	if (old && (await mux.alive(old.handle))) return null;
	if (!old) await closeRestored(files, mux); // before the record goes: nothing else names the tab
	fs.rmSync(files.process, { force: true });
	const handle = await openWindow(run, LOG_WINDOW, dir.root, files, logLaunch(run, dir, PATH), { mux, wait_ms });
	for (const end = Date.now() + record_ms; !readIntact<StepProcess>(files.process) && !signal?.aborted && Date.now() < end; ) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return handle;
}

const RUNNER_ENV_KEYS = new Set(["PI_CODING_AGENT_DIR", "SPEC_RUNNER_HOME", "SPEC_RUNNER_FLAGS"]);

const CARRIED_DENY = new Set([
	"PATH",
	"PWD",
	"OLDPWD",
	"SHLVL",
	"_",
	"TERM",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"TERM_SESSION_ID",
	"COLORTERM",
	"SHELL",
	"COLUMNS",
	"LINES",
	"OSC7577_TOKEN",
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_MODEL",
	"PI_PROVIDER",
	"PI_REASONING_LEVEL",
	"PI_INTERCOM_SESSION_ID",
	"PI_INTERCOM_STABLE_ID",
	"PI_HIDE_STATUS",
	"PI_PROGRAM_STATUS",
	"PI_AUTO_RESUME_PAUSE_DIR",
	"PI_INTERCOM_ASK_TIMEOUT_MS",
	"SPEC_RUNNER_ROLE",
]);

const CARRIED_DENY_PREFIXES = [
	"TMUX",
	"REX_",
	"KITTY_",
	"ITERM_",
	"WEZTERM_",
	"GHOSTTY_",
	"VTE_",
	"WINDOWID",
	"STY",
	"LC_TERMINAL",
	"BASH_FUNC_",
];

export function runnerEnv(env: Record<string, string> = {}): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter(([key, value]) => Boolean(value) && RUNNER_ENV_KEYS.has(key)),
	);
}

/** Caller shell exports carried into step tabs, stripping terminal, mux, session, and invalid keys. */
export function carriedEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter(
			(entry): entry is [string, string] =>
				entry[1] !== undefined &&
				/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[0]) &&
				!CARRIED_DENY.has(entry[0]) &&
				!CARRIED_DENY_PREFIXES.some((p) => entry[0].startsWith(p)),
		),
	);
}

/** Its pi runs in an open window. Null: the launch file has not written its record yet. */
export async function sessionRuns(files: StepDir, mux: Multiplexer): Promise<boolean | null> {
	if (!readIntact<StepProcess>(files.process)) return null;
	const record = shellOf(files);
	return record !== null && record.exit_code === null && (await mux.alive(record.handle));
}

/**
 * Closes the step's window, as `closeRunning`. When the shell of its record has ended, it closes the tab
 * that Rex restored for the step.
 */
export async function closeStep(files: StepDir, mux: Multiplexer, wait_ms = 10_000, kill_ms = KILL_WAIT_MS): Promise<void> {
	const record = shellOf(files);
	if (record) await closeShell(record, mux, wait_ms, kill_ms);
	else await closeRestored(files, mux);
}

/**
 * After a restart Rex has a step's tab still, as an empty shell with the block id of the record. That tab is
 * the run's, whatever runs in it by now, and it is closed. Never rejects: a tab that stays open keeps no step
 * from being opened and no report from being taken.
 */
async function closeRestored(files: StepDir, mux: Multiplexer): Promise<void> {
	const handle = readIntact<StepProcess>(files.process)?.handle;
	// Not a tmux id, and not the empty handle of a record that was written where REX_BLOCK was not set.
	if (typeof handle !== "string" || !handle.startsWith("block:")) return;
	try {
		if (await mux.alive(handle)) await mux.close(handle);
	} catch {
		// it stays open, as a shell
	}
}

/**
 * Closes the window of a shell that runs and returns when its pi is gone; ends that pi by its id after `wait_ms`.
 * For the orchestrator's tab, too: its old tab stays once its shell has ended, because the owner may work in it.
 */
export async function closeRunning(files: StepDir, mux: Multiplexer, wait_ms = 10_000, kill_ms = KILL_WAIT_MS): Promise<void> {
	const record = shellOf(files);
	if (record) await closeShell(record, mux, wait_ms, kill_ms); // not without it: a tmux id can be another window by now
}

const KILL_WAIT_MS = 2_000;

async function closeShell(record: StepProcess, mux: Multiplexer, wait_ms: number, kill_ms = KILL_WAIT_MS): Promise<void> {
	const children = await childrenOf(record.pid); // asked now: without its shell a process has another parent
	await mux.close(record.handle);
	const running = () => children.filter((pid) => isAlive({ pid, boot_id: record.boot_id }));
	const waitUntil = async (deadline: number) => {
		while (running().length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
	};
	await waitUntil(Date.now() + wait_ms);
	const left = running();
	if (!left.length) return;
	left.forEach(endProcess);
	await waitUntil(Date.now() + kill_ms);
}

async function childrenOf(parent: number): Promise<number[]> {
	const { stdout } = await defaultRun("pgrep", ["-P", `${parent}`], {});
	return stdout.split("\n").filter(Boolean).map(Number);
}

function endProcess(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// it has ended by itself
	}
}
