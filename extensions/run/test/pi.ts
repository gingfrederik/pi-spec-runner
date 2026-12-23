/** Runs a step in a real Pi, in a tmux of its own or a Rex session of its own. */
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultRun } from "../../worktree/fill.ts";
import type { RunState, StepReport } from "../core/state.ts";
import { readJson } from "../io/dir.ts";
import { launchStep, type StepProcess } from "../io/launch.ts";
import { bootId, isAlive } from "../io/lease.ts";
import { type Mux, multiplexer } from "../io/mux.ts";
import { type Role, roleEnv } from "../role.ts";
import type { StepState } from "../step/session.ts";
import { type makeStep, ownTmux, type T } from "./repo.ts";

/** The arguments as an object, or as the text that the model wrote. */
type Calls = [tool: string, args: Record<string, unknown> | string][];
/** A text, a failed response, tool calls, or tool calls in a response that hit the output limit. */
export type Say = string | { error: string } | Calls | { cut: Calls };
/** seen: the text of the last message of each request. */
export type Ran = { exit: number | null; report: StepReport | null; state: StepState | null; seen: string[] };

const missing = ["pi", "tmux"].filter((name) => spawnSync("which", [name]).status !== 0);
/** For test options. */
export const skip: string | false = missing.length > 0 && `no ${missing.join(" and no ")}`;

const LIMIT_MS = 20_000;
const extension = (name: string) => path.join(import.meta.dirname, name);
const linesOf = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs the step in a real Pi whose model says `says` in turn, until pi ends or `until` holds. Then
 * closes its window. A second call with the same `session_id` reopens the session.
 * `real`: a real model instead, with the owner's agent folder and extensions as they are.
 */
export async function runStep(
	t: T,
	step: ReturnType<typeof makeStep>,
	says: Say[],
	{ session_id = randomUUID(), role = { role: "step", run: step.dir.root, step: step.name }, env = {}, until = () => false, real }: {
		session_id?: string;
		role?: Role | null;
		env?: Record<string, string>;
		until?: (now: Ran) => boolean;
		real?: { mux: Mux; model: string; prompt: string; limit_ms: number };
	} = {},
): Promise<Ran> {
	const files = step.dir.step(step.name);
	const at = (name: string) => path.join(path.dirname(step.dir.root), name);
	const answers = at("answers.json");
	fs.writeFileSync(answers, JSON.stringify(says));
	fs.rmSync(`${answers}.seen`, { force: true });

	const which = real?.mux ?? "tmux";
	const own = which === "tmux" ? ownTmux(t) : []; // Rex has one server: there the session is our own
	const mux = multiplexer((cmd, args, opts) => defaultRun(cmd, [...own, ...args], opts));
	const flags = real ? ["--session-dir", at("sessions")] : ["-ne", "--offline", "-e", extension("faux.ts")];
	const run: RunState = {
		...step.run,
		mux: which,
		slug: real ? `spec-runner-test-${randomBytes(4).toString("hex")}` : step.run.slug,
		model: real?.model ?? "faux/m",
		thinking: "off",
		setup: { ...step.run.setup!, pi_flags: [...flags, "-e", extension("../index.ts")] },
	};
	const launch = {
		step: step.name, session_id, cwd: step.repo, lane: 0, contract: "This is a test.", prompt: real?.prompt ?? "go",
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
		// The file is there, and empty, a moment before its first line.
		seen: fs.existsSync(`${answers}.seen`) ? linesOf(`${answers}.seen`).map((line) => JSON.parse(line)) : [],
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
		await mux.end(which, run.slug);
	}
}

/** Returns when its pi is gone, too: the session can be reopened then. */
async function closeWindow(file: string, close: () => Promise<void>): Promise<void> {
	const shell = readJson<StepProcess>(file)?.pid;
	const children = shell ? spawnSync("pgrep", ["-P", `${shell}`]).stdout.toString().split("\n").filter(Boolean).map(Number) : [];
	await close();
	for (let i = 0; i < 100 && children.some((pid) => isAlive({ pid, boot_id: bootId() })); i++) await pause(50);
}
