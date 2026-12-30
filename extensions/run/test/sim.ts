/** Fakes for a run without Pi: windows whose steps are played, a model that answers at once, and a repo with a run in it. */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Order } from "../core/after.ts";
import { apply } from "../core/apply.ts";
import { newPlan, openFindings, stepOf, toRecheck, workKey } from "../core/plans.ts";
import type { Answer, Decision, PlanDraft, RunEvent } from "../core/protocol.ts";
import { mergedAs } from "../core/report.ts";
import { type Check, type CommandCheck, deliveryTarget, type RunState, type StepReport } from "../core/state.ts";
import { type Model, RunHost } from "../host/host.ts";
import { sessionLine } from "../host/start.ts";
import type { Status } from "../host/status.ts";
import { loadState, readIntact, type RunDir, runDir, runRoot, saveState, writeJson } from "../io/dir.ts";
import { openIntegration, PLAN_FILES } from "../io/git.ts";
import { LOG_WINDOW, type StepProcess } from "../io/launch.ts";
import { bootId } from "../io/lease.ts";
import type { Multiplexer, Mux } from "../io/mux.ts";
import type { StepSession, StepState } from "../step/session.ts";
import { ask } from "../step/wait.ts";
import { asBefore, draft, finishAll } from "./host.ts";
import { aRun, commit, git, makeRepo, makeTmp, SPEC, type T, until, write } from "./repo.ts";

/** What a fake step does. A report's fields; "silent": it never reports; "gone": its pi ends without a report. */
export type Play = Partial<StepReport> | "silent" | "gone";
type Window = { step: string; shell: ChildProcess; play: NodeJS.Timeout | undefined };

export const LONG_MS = 120_000; // many runs at once are slow

const ends = new WeakMap<T, (() => unknown)[]>();

/** As `t.after`, but the last one comes first: what works in a folder ends before the folder goes. */
export function atEnd(t: T, fn: () => unknown): void {
	const own = ends.get(t) ?? [];
	if (!ends.has(t)) {
		ends.set(t, own);
		t.after(async () => {
			for (const end of own.reverse()) await end();
		});
	}
	own.push(fn);
}

export class Sim implements Multiplexer {
	readonly dir: RunDir;
	/** "rex": the handles are block ids. */
	kind: Mux = "tmux";
	opened: string[] = []; // the steps in the order in which their windows opened
	windows = new Map<string, Window>(); // the open ones, by handle
	log: Window | null = null; // the open window of the activity log, which is no step's
	logs = 0; // how often it was opened
	private log_handle = "";
	play: (step: string, time: number, sim: Sim) => Play | Promise<Play> = () => ({}); // time: 1 for its first window
	onOpen: (step: string) => void = () => {}; // after the window is there, before its handle is returned

	constructor(t: T, dir: RunDir) {
		this.dir = dir;
		// Not `this.close` for the log: tests replace it with one that knows the windows of steps only.
		atEnd(t, () => Promise.all([
			Sim.prototype.close.call(this, this.log_handle),
			...[...this.windows.keys()].map((handle) => this.close(handle)),
		]));
	}

	/** As it is on the disk now. */
	get run(): RunState {
		return loadState(this.dir)!;
	}

	/** The step asks, and works on when it has its answer. */
	async ask(step: string, text: string): Promise<string> {
		const answer = await ask({ dir: this.dir, name: step } as StepSession, text, LONG_MS, undefined, 10);
		if (answer === null) throw new Error(`${step} got no answer`);
		return answer;
	}

	async open(_mux: string, _session: string, step: string, cwd: string): Promise<string> {
		if (step === LOG_WINDOW) return this.openLog();
		const handle = `${this.kind === "rex" ? "block:" : "@"}${this.opened.push(step)}`;
		const time = this.opened.filter((name) => name === step).length;
		const shell = spawn("sleep", ["600"], { stdio: "ignore" });
		const window: Window = { step, shell, play: undefined };
		this.windows.set(handle, window);

		const files = this.dir.step(step);
		const { session_id } = stepOf(this.run, step)!.step;
		const record: StepProcess = { pid: shell.pid!, boot_id: bootId(), session_id, handle, exit_code: null };
		writeJson(files.process, record);
		const session_file = path.join(files.root, "session.jsonl");
		const state: StepState = {
			ending: null, error: null, refusals: 0, problems: null, reminders: 0, refused_stop: null, told: [], start: { head: "", dirty: "" },
			...readIntact<StepState>(files.state), session_id, session_file, at: new Date().toISOString(), busy: true, tools: [],
		};
		writeJson(files.state, state);
		fs.writeFileSync(session_file, "");
		this.onOpen(step);

		window.play = setTimeout(async () => {
			const play = await this.play(step, time, this);
			if (play === "silent" || !this.windows.has(handle)) return;
			if (play !== "gone") writeJson(files.report, this.perform(step, time, cwd, play));
			writeJson(files.process, { ...record, exit_code: 0 });
		}, 5);
		return handle;
	}

	private openLog(): string {
		assert.equal(this.log, null, "the log window is there already");
		const shell = spawn("sleep", ["600"], { stdio: "ignore" });
		this.log = { step: LOG_WINDOW, shell, play: undefined };
		this.log_handle = `${this.kind === "rex" ? "block:" : "@"}log${++this.logs}`;
		const record: StepProcess = { pid: shell.pid!, boot_id: bootId(), session_id: LOG_WINDOW, handle: this.log_handle, exit_code: null };
		writeJson(this.dir.log.process, record);
		return this.log_handle;
	}

	private windowOf(handle: string): Window | null {
		return this.windows.get(handle) ?? (handle === this.log_handle ? this.log : null);
	}

	/** Does what a step of this kind does in its worktree, and returns its report. */
	private perform(name: string, time: number, cwd: string, said: Partial<StepReport>): StepReport {
		const { run } = this;
		const { step, plan, delivery } = stepOf(run, name)!;
		const own = (): Partial<StepReport> => {
			switch (step.kind) {
				case "plan": {
					const file = `${PLAN_FILES}${name}.md`;
					write(cwd, { [file]: `# ${name}\n` });
					return { plan_path: path.join(cwd, file), recommended_executor: "executing-plans", recommended_executor_reason: "small" };
				}
				case "execute":
					return { commits: [commit(cwd, { [`${name}.txt`]: `${time}\n` }, name)] };
				case "fix":
				case "repair": {
					const hash = commit(cwd, { [`${name}.txt`]: `${time}\n` }, name);
					return { commits: [hash], answers: openFindings(plan!).map(({ id }) => ({ id, result: "fixed", detail: hash })) };
				}
				case "sync":
					git(cwd, "merge", "-q", "--no-edit", "-X", "ours", delivery ? deliveryTarget(run, delivery) : run.slug);
					return { commits: [git(cwd, "rev-parse", "HEAD")] };
				case "review": {
					const rechecked = toRecheck(plan!).map(({ id }) => ({ id, holds: true, why: "" }));
					return { findings: [], rechecked, head: git(cwd, "rev-parse", "HEAD") };
				}
				case "check":
					return { findings: [] };
				case "audit": {
					const { root } = this.dir.step(name);
					write(root, { "audit.md": "# Audit\n" });
					return { audit_file: path.join(root, "audit.md"), gaps: [] };
				}
			}
		};
		return {
			step: name, status: "done", summary: `did ${name}`, commits: [], decisions: [], manual_checks: [], notes: "", ...own(), ...said,
		};
	}

	async alive(handle: string): Promise<boolean> {
		return this.windowOf(handle) !== null;
	}

	async tail(handle: string): Promise<string> {
		const window = this.windowOf(handle);
		return window ? `the pane of ${window.step}\n` : "";
	}

	/** Returns when its process is gone. */
	async close(handle: string): Promise<void> {
		const window = this.windowOf(handle);
		if (!window) return;
		if (window === this.log) this.log = null;
		else this.windows.delete(handle);
		clearTimeout(window.play);
		const { shell } = window;
		if (shell.exitCode !== null || shell.signalCode !== null) return;
		const ended = once(shell, "exit");
		shell.kill("SIGKILL");
		await ended;
	}

	/** As after a restart of Rex: every window is still there, its shell has ended, and nothing plays in it. */
	async restart(): Promise<void> {
		const ended = [...this.windows.values()].map(({ shell, play }) => {
			clearTimeout(play);
			if (shell.exitCode !== null || shell.signalCode !== null) return null;
			const exit = once(shell, "exit");
			shell.kill("SIGKILL");
			return exit;
		});
		await Promise.all(ended);
	}

	async send(): Promise<void> {}
	async focus(): Promise<void> {}
}

/** Each text it gets is one turn, in which it answers the open decision or says nothing. */
export class SimModel implements Model {
	asked: string[] = [];
	answer: (d: Decision, state: RunState) => Answer | "none" | undefined = () => undefined; // undefined: the usual one
	usual: (d: Decision, state: RunState) => Answer | "none" = usualAnswer;
	private host: RunHost | null = null;
	private turn: NodeJS.Timeout | undefined;

	/** The turns go to this host from now on. One that runs ends without a word, as when its session is closed. */
	use(host: RunHost): void {
		clearTimeout(this.turn);
		this.turn = undefined;
		this.host = host;
	}

	ask(text: string): void {
		this.asked.push(text);
		this.turn = setTimeout(() => {
			const host = this.host!;
			host.turnStarted();
			const open = host.state.decision?.decision;
			const answer = open ? (this.answer(open, host.state) ?? this.usual(open, host.state)) : "none";
			if (answer !== "none") host.answer(answer);
			this.turn = undefined;
			host.turnEnded("completed");
		}, 1);
	}

	abort(): void {
		if (!this.turn) return;
		clearTimeout(this.turn);
		this.turn = setTimeout(() => {
			this.host!.turnStarted(); // Pi says so too when it is aborted before its start
			this.turn = undefined;
			this.host!.turnEnded("other");
		}, 1);
	}

	busy(): boolean {
		return this.turn !== undefined;
	}
}

/** A run of `simRun` has its setup and its plans already, so nobody asks for these. */
function usualAnswer(d: Decision, state: RunState): Answer | "none" {
	switch (d.kind) {
		case "setup":
		case "split": return "none";
		case "answer": return { kind: "answer", text: "yes", choices: [] };
		case "stop_check": return { kind: "stop_check", met: false, evidence: "it is not" };
		case "compare": return { kind: "compare", new_reason: false, why: "the same" };
		case "revise": return { kind: "revise", changes: [], choices: [] };
		case "problem": return asBefore(state, d.id);
		case "finish": return finishAll(state);
	}
}

/**
 * A git repo with a spec, a run directory and run.json, as start_run leaves them, but with the setup,
 * the baseline and one plan, so that no decision is due.
 */
export function simRun(t: T, x: Partial<RunState> = {}): { repo: string; dir: RunDir; run: RunState; agent_dir: string } {
	atEnd(t, () => {}); // before the folders are made, so that they go last
	const repo = makeRepo(t);
	commit(repo, { "docs/spec.md": SPEC, "check.sh": "if grep -s bad health.txt; then exit 1; fi\n" }, "spec");
	const agent_dir = makeTmp(t);
	const dir = runDir(runRoot(agent_dir, repo, "demo"));
	const at = openIntegration(repo, "demo", "main");
	const run = aRun(repo, {
		...at,
		spec: path.join(repo, "docs/spec.md"),
		head: at.base_commit,
		baseline: { results: [], at: "2026-01-01T00:00:00Z" },
		plans: [newPlan(1, "split", draft("a"))],
		...x,
	});
	write(dir.root, { "spec.md": SPEC });
	saveState(dir, run);
	return { repo, dir, run, agent_dir };
}

export const isOpen = (sim: Sim, step: string) => [...sim.windows.values()].some((window) => window.step === step);

/** Red when a step has written "bad" into health.txt. */
export const aCheck = (x: Partial<CommandCheck> = {}): CommandCheck => ({
	name: "health", source: "AGENTS.md", at: ["plan"], command: "sh check.sh", paths: [], fresh: false, timeout_min: 1, ...x,
});

export type Simulated = {
	plans: PlanDraft[];
	lanes?: number | null;
	checks?: Check[];
	install?: string;
	skills?: string[]; // the names of the skills this Pi has; left out: nothing is known about them
	play?: Sim["play"];
	answer?: SimModel["answer"];
	stop_after?: number;
	stop_in?: string;
	then?: Order[]; // after each end of the run the next one, as if the owner had just typed it. Each has to be taken
};
/** told: the lines about the log window. */
type Ended = {
	run: RunState; repo: string; dir: RunDir; sim: Sim; model: SimModel; events: RunEvent[]; report: string; shown: string[]; told: string[];
};

/**
 * Runs a whole run from `run_setup` to the report after its last order. `stop_after`: stop the host after so
 * many recorded events, then start another one. `stop_in`: the same in the middle of the first work with this
 * `workKey`; when that ends without any waiting, after it is done and before its event is saved.
 */
export async function simulate(t: T, x: Simulated): Promise<Ended> {
	const { plans, lanes = 1, checks = [aCheck()], install = null, skills, play, answer, stop_after, stop_in, then = [] } = x;
	const { repo, dir, run: start, agent_dir } = simRun(t, { setup: null, baseline: null, plans: [] });
	const sim = new Sim(t, dir);
	const model = new SimModel();
	if (play) sim.play = play;
	if (answer) model.answer = answer;
	const lane_env = typeof lanes === "number" && lanes > 1 ? Array.from({ length: lanes }, () => ({})) : [{}];
	const setup = { install_command: install, checks, env: {}, lane_env, ...(lanes === 1 && { max_lanes: 1 }), pi_flags: [] };
	model.usual = (d, state) =>
		d.kind === "setup" ? { kind: "setup", setup, choices: [] } : d.kind === "split" ? { kind: "split", plans, choices: [] } : usualAnswer(d, state);

	const events: RunEvent[] = [];
	const [shown, told]: [string[], string[]] = [[], []];
	let host: RunHost;
	let stopped: Promise<void> | null = null; // the first host; no other one is stopped
	const stop = () => void (stopped ??= host.stop());
	sim.onOpen = (step) => void (step === stop_in && stop());
	const drive = () => {
		host = new RunHost({
			root: dir.root, agent_dir, mux: sim, model, tick_ms: 50, retry_ms: 50, ...(skills && { skills: () => skills }),
			show(text) {
				if (text === sessionLine(start, dir)) return void told.push(text);
				shown.push(text);
				if (stop_in === "write_report" && text.startsWith("# demo: ")) stop();
			},
			recorded(event) {
				events.push(event);
				if (events.length === stop_after) stop();
			},
		});
		const workOn = host["workOn"].bind(host);
		host["workOn"] = async (work) => {
			const event = workOn(work);
			if (workKey(work) === stop_in) {
				await Promise.race([event, begun()]);
				stop();
			}
			return event;
		};
		model.use(host);
		host.start();
	};
	atEnd(t, () => host.stop());
	drive();
	for (let first = true; ; ) {
		await until(() => (first && stopped !== null) || host.state.ended !== null, "the end of the run, or of its first host", LONG_MS);
		if (first && stopped) {
			await stopped;
			first = false;
			drive();
			continue;
		}
		const order = then[host!.state.resumed.length]; // what the host before has taken is not ordered again
		if (!order) break;
		host!.ownerSpoke();
		const problems = host!.order(order);
		if (!first || !stopped) assert.deepEqual(problems, []); // of a host that stops there nobody hears it
	}
	if ((stop_after ?? stop_in) !== undefined && !stopped) throw new Error("the first host was not stopped");
	await host!.stop();

	const run = sim.run;
	assert.deepEqual(events.reduce(apply, start), run);
	const expected = (text: string) => run.warnings.includes(text) || /^(# demo: |(Merged|Not merged) into `[^`]+`)/.test(text);
	assert.deepEqual(shown.filter((text) => !expected(text)), [], "the host had trouble");
	assert.equal(sim.windows.size, 0, "a window is left open");
	assert.equal(sim.log === null, mergedAs(run) !== null, "the log window stays until the run is merged, and no longer");
	assert.deepEqual(filesIn(dir.verify).filter((name) => name.startsWith("running-")), [], "a command is left");
	return { run, repo, dir, sim, model, events, shown, told, report: fs.readFileSync(dir.report, "utf8") };
}

/** After all microtasks, in which a work begins, and before any I/O, which could already end it. */
const begun = () => new Promise<void>((resolve) => queueMicrotask(() => process.nextTick(resolve)));
const filesIn = (folder: string) => (fs.existsSync(folder) ? fs.readdirSync(folder) : []);

/** Pi's terminal, as far as its program status goes. got: what reached it. */
export class FakeTerminal {
	programStatus: Status | undefined;
	readonly got: Status[] = [];
	constructor(initial?: Status) {
		this.programStatus = initial;
	}
	setProgramStatus(status: Status): void {
		this.programStatus = status.state === "clear" ? undefined : status;
		this.got.push(status);
	}
}
