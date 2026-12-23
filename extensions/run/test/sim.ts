/** Fakes for a run without Pi: windows whose steps are played, a model that answers at once, and a repo with a run in it. */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { newPlan, stepOf } from "../core/plans.ts";
import type { Answer, Decision } from "../core/protocol.ts";
import type { RunState, StepReport } from "../core/state.ts";
import type { Model, RunHost } from "../host/host.ts";
import { loadState, readIntact, type RunDir, runDir, runRoot, saveState, writeJson } from "../io/dir.ts";
import { openIntegration, PLAN_FILES } from "../io/git.ts";
import type { StepProcess } from "../io/launch.ts";
import { bootId } from "../io/lease.ts";
import type { Multiplexer } from "../io/mux.ts";
import type { StepState } from "../step/session.ts";
import { draft } from "./host.ts";
import { aRun, commit, git, makeRepo, makeTmp, SPEC, type T, write } from "./repo.ts";

/** What a fake step does. A report's fields; "silent": it never reports; "gone": its pi ends without a report. */
export type Play = Partial<StepReport> | "silent" | "gone";
type Window = { step: string; shell: ChildProcess; play: NodeJS.Timeout | undefined };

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
	opened: string[] = []; // the steps in the order in which their windows opened
	windows = new Map<string, Window>(); // the open ones, by handle
	play: (step: string, time: number) => Play = () => ({}); // time: 1 for its first window
	onOpen: (step: string) => void = () => {}; // after the window is there, before its handle is returned

	constructor(t: T, dir: RunDir) {
		this.dir = dir;
		atEnd(t, () => Promise.all([...this.windows.keys()].map((handle) => this.close(handle))));
	}

	async open(_mux: string, _session: string, step: string, cwd: string): Promise<string> {
		const handle = `@${this.opened.push(step)}`;
		const time = this.opened.filter((name) => name === step).length;
		const shell = spawn("sleep", ["600"], { stdio: "ignore" });
		const window: Window = { step, shell, play: undefined };
		this.windows.set(handle, window);

		const files = this.dir.step(step);
		const { session_id } = stepOf(loadState(this.dir)!, step)!.step;
		const record: StepProcess = { pid: shell.pid!, boot_id: bootId(), session_id, handle, exit_code: null };
		writeJson(files.process, record);
		const session_file = path.join(files.root, "session.jsonl");
		const state: StepState = {
			ending: null, error: null, answered: null, refusals: 0, problems: null, reminders: 0, refused_stop: null, start: { head: "", dirty: "" },
			...readIntact<StepState>(files.state), session_id, session_file, at: new Date().toISOString(), busy: true, tools: [],
		};
		writeJson(files.state, state);
		fs.writeFileSync(session_file, "");
		this.onOpen(step);

		window.play = setTimeout(() => {
			const play = this.play(step, time);
			if (play === "silent") return;
			if (play !== "gone") writeJson(files.report, this.perform(step, time, cwd, play));
			writeJson(files.process, { ...record, exit_code: 0 });
		}, 5);
		return handle;
	}

	/** Does what a step of this kind does in its worktree, and returns its report. */
	private perform(name: string, time: number, cwd: string, said: Partial<StepReport>): StepReport {
		const run = loadState(this.dir)!;
		const { step, plan } = stepOf(run, name)!;
		const own = (): Partial<StepReport> => {
			switch (step.kind) {
				case "plan": {
					const file = `${PLAN_FILES}${name}.md`;
					write(cwd, { [file]: `# ${name}\n` });
					return { plan_path: path.join(cwd, file), recommended_executor: "executing-plans", recommended_executor_reason: "small" };
				}
				case "execute":
				case "redfix":
					return { commits: [commit(cwd, { [`${name}.txt`]: `${time}\n` }, name)] };
				case "fix": {
					const hash = commit(cwd, { [`${name}.txt`]: `${time}\n` }, name);
					const open = plan!.findings.filter((f) => !f.answer);
					return { commits: [hash], answers: open.map(({ id }) => ({ id, result: "fixed", detail: hash })) };
				}
				case "sync":
					git(cwd, "merge", "-q", "--no-edit", run.slug);
					return { commits: [git(cwd, "rev-parse", "HEAD")] };
				case "review":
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
		return this.windows.has(handle);
	}

	async tail(handle: string): Promise<string> {
		const window = this.windows.get(handle);
		return window ? `the pane of ${window.step}\n` : "";
	}

	/** Returns when its process is gone. */
	async close(handle: string): Promise<void> {
		const window = this.windows.get(handle);
		if (!window) return;
		this.windows.delete(handle);
		clearTimeout(window.play);
		const { shell } = window;
		if (shell.exitCode !== null || shell.signalCode !== null) return;
		const ended = once(shell, "exit");
		shell.kill("SIGKILL");
		await ended;
	}

	async send(): Promise<void> {}
	async focus(): Promise<void> {}
	async end(): Promise<void> {}
}

/** What a turn tells the host. */
type Turns = { answer(answer: Answer): string[]; turnStarted(): void; turnEnded(how: "completed" | "other"): void };

/** Each text it gets is one turn, in which it answers the open decision or says nothing. */
export class SimModel implements Model {
	asked: string[] = [];
	answer: (d: Decision, state: RunState) => Answer | "none" = usualAnswer;
	private host: (RunHost & Turns) | null = null;
	private turn: NodeJS.Timeout | undefined;

	/** The turns go to this host from now on. One that runs ends without a word, as when its session is closed. */
	use(host: RunHost): void {
		clearTimeout(this.turn);
		this.turn = undefined;
		this.host = host as RunHost & Turns;
	}

	ask(text: string): void {
		this.asked.push(text);
		this.turn = setTimeout(() => {
			const host = this.host!;
			host.turnStarted();
			const open = host.state.decision?.decision;
			const answer = open ? this.answer(open, host.state) : "none";
			if (answer !== "none") host.answer(answer);
			this.turn = undefined;
			host.turnEnded("completed");
		}, 1);
	}

	abort(): void {
		if (!this.turn) return;
		clearTimeout(this.turn);
		this.turn = setTimeout(() => {
			this.turn = undefined;
			this.host!.turnEnded("other");
		}, 1);
	}

	busy(): boolean {
		return this.turn !== undefined;
	}
}

/** A run of `simRun` has its setup and its plans already, so nobody asks for these. */
function usualAnswer(d: Decision): Answer | "none" {
	switch (d.kind) {
		case "setup":
		case "split": return "none";
		case "answer": return { kind: "answer", text: "yes", choices: [] };
		case "stop_check": return { kind: "stop_check", met: false, evidence: "it is not" };
		case "compare": return { kind: "compare", new_reason: false, why: "the same" };
		case "revise": return { kind: "revise", changes: [], choices: [] };
		case "finish": return { kind: "finish", opening: "Done." };
	}
}

/**
 * A git repo with a spec, a run directory and run.json, as start_run leaves them, but with the setup,
 * the baseline and one plan, so that no decision is due.
 */
export function simRun(t: T, x: Partial<RunState> = {}): { repo: string; dir: RunDir; run: RunState; agent_dir: string } {
	atEnd(t, () => {}); // before the folders are made, so that they go last
	const repo = makeRepo(t);
	commit(repo, { "docs/spec.md": SPEC }, "spec");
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

export async function until(ok: () => boolean, what: string, limit_ms = 20_000): Promise<void> {
	for (const end = Date.now() + limit_ms; !ok(); ) {
		if (Date.now() > end) throw new Error(`never happened: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
