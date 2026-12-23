/** Starts a step: writes its contract and launch file, and runs that file in a new window. */
import fs from "node:fs";
import path from "node:path";
import { shellQuote } from "../../worktree/rewrite.ts";
import type { RunInfo, RunState, Setup } from "../core/state.ts";
import { readJson, type RunDir, type StepDir, writeAtomic } from "./dir.ts";
import { isAlive, type Proc } from "./lease.ts";
import type { Multiplexer } from "./mux.ts";

export type StepLaunch = {
	step: string;
	session_id: string; // the same id again reopens that session, with `prompt` as its next message
	cwd: string;
	lane: number; // 0 for an audit
	contract: string; // from contractText
	prompt: string;
	env: Record<string, string>; // for our extension in the step's session; wins over the repo's variables
};
/**
 * `process.json`, written by the launch file. `handle` is its window while `isAlive(p)`; afterwards a
 * tmux id can be another window. The shell lives a moment longer than a window that is closed, so
 * only the multiplexer knows whether it is open. pi itself runs while `exit_code` is null.
 */
export type StepProcess = Proc & { session_id: string; handle: string; exit_code: number | null };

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

/** The repo's variables for a session or a command in this lane. */
export function laneEnv(setup: Setup | null, lane: number): Record<string, string> {
	const own = (setup?.lane_env ?? [{}])[lane];
	if (!own) throw new Error(`there is no lane ${lane}`);
	return { ...setup?.env, ...own };
}

export function launchFile(run: RunState, launch: StepLaunch, files: StepDir, { agent_dir, PATH }: { agent_dir: string; PATH: string }): string {
	const q = shellQuote;
	const [record, temp] = [q(files.process), q(`${files.process}.tmp`)];
	const env = {
		PI_INTERCOM_ASK_TIMEOUT_MS: "1800000",
		// Nobody looks at the pane, and nobody attends a step: no footer or widgets, a pause is told by a
		// file, and no state goes to the terminal, where Rex would raise a badge or a sound for every step.
		PI_HIDE_STATUS: "1",
		PI_PROGRAM_STATUS: "0",
		PI_AUTO_RESUME_PAUSE_DIR: path.join(agent_dir, "state", "spec-runner-paused"),
		...laneEnv(run.setup, launch.lane),
		...launch.env,
	};
	const pi = [
		"--session-id", launch.session_id, "--model", run.model, "--thinking", run.thinking,
		run.trust ? "--approve" : "--no-approve", // so no tab waits at pi's trust prompt
		...(run.setup?.pi_flags ?? []),
		"--append-system-prompt", files.contract, "-n", `${run.slug} ${launch.step}`, launch.prompt,
	];
	// - PATH: a tab starts with the login shell's, and a step runs the repo's commands with ours.
	// - OSC7577_TOKEN: with it pi registers a resume command with Rex, which would restart the step
	//   after a server restart as a bare session: no contract, model or flags.
	// - A failed cd skips pi, not the end: the window stays open, and the record says what happened.
	return `#!/bin/bash
# A restored tab may run this again. Only the engine reopens a step.
[ -e ${record} ] && exit 0
export PATH=${q(PATH)}
unset OSC7577_TOKEN
boot=$(/usr/sbin/sysctl -n kern.bootsessionuuid 2> /dev/null || cat /proc/sys/kernel/random/boot_id 2> /dev/null)
handle="${run.mux === "tmux" ? `$(tmux display-message -p -t "$TMUX_PANE" '#{window_id}')` : "$REX_BLOCK"}"
record() {
  printf '{"pid":%s,"boot_id":"%s","session_id":"%s","handle":"%s","exit_code":%s}\\n' \\
    "$$" "$boot" ${q(launch.session_id)} "$handle" "$1" > ${temp} && /bin/mv -f ${temp} ${record}
}
record null
${Object.entries(env).map(([name, value]) => `export ${name}=${q(value)}`).join("\n")}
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

	const old = readJson<StepProcess>(files.process);
	if (old && isAlive(old) && (await mux.alive(old.handle))) {
		if (old.session_id === launch.session_id && old.exit_code === null) return old.handle;
		await mux.close(old.handle);
	}
	fs.rmSync(files.process, { force: true });
	writeAtomic(files.contract, launch.contract);
	writeAtomic(files.launch, text);
	fs.chmodSync(files.launch, 0o755);
	try {
		return await mux.open(run.mux, run.slug, launch.step, launch.cwd, files.launch);
	} catch (e) {
		// The multiplexer can be late with its answer and open the window all the same.
		await new Promise((resolve) => setTimeout(resolve, wait_ms));
		const late = readJson<StepProcess>(files.process);
		if (late && isAlive(late)) return late.handle;
		fs.rmSync(files.launch, { force: true }); // a tab that appears later still runs nothing
		throw e;
	}
}
