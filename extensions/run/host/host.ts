/** Drives a run: turns what happens in the world into events, saves them, and does what `decide` says is next. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { runGit } from "../../worktree/git.ts";
import { apply } from "../core/apply.ts";
import { decide } from "../core/decide.ts";
import { fenced } from "../core/markdown.ts";
import { outcome } from "../core/outcome.ts";
import { isDoing, planOf, stepOf, workKey } from "../core/plans.ts";
import type { Action, Launch, RunEvent, Talk, Work } from "../core/protocol.ts";
import { reportText } from "../core/report.ts";
import type { RunState, Step, StepReport } from "../core/state.ts";
import { endLeftovers } from "../io/command.ts";
import {
	lastWrite, loadState, NotJson, readIntact, readJson, type RunDir, runDir, saveEvent, writeAtomic, writeJson,
} from "../io/dir.ts";
import { behind, branchRef, lacks, takePlan } from "../io/git.ts";
import { closeStep, launchStep, pauseDir, sessionRuns, type StepLaunch, type StepProcess } from "../io/launch.ts";
import { isAlive, otherRunActive } from "../io/lease.ts";
import type { Multiplexer } from "../io/mux.ts";
import { liveSubagents } from "../io/subagents.ts";
import { doWork, type RepoWork, type WithoutTime } from "../io/work.ts";
import type { StepState } from "../step/session.ts";
import type { QuestionFile } from "../step/wait.ts";
import { findingsFile, findingsText, stepLaunch } from "./prompts.ts";
import { careOf } from "./watch.ts";

/** The orchestrator's model, as the host sees it. */
export type Model = {
	ask(text: string): void; // starts a turn
	abort(): void;
	busy(): boolean; // a turn runs, whoever started it
};
export type HostOptions = {
	root: string; // RunDir.root
	agent_dir: string;
	mux: Multiplexer;
	model: Model;
	show(text: string): void; // to the owner, in the orchestrator's tab
	draft?: () => string; // what the owner is typing there
	env?: Record<string, string>; // carriedEnv, for every step
	flags?: string[]; // more flags for every step's pi
	tick_ms?: number; // 30_000
	retry_ms?: number; // 10_000: between two tries to start a plan again after a crash
	now?: () => number;
	recorded?: (event: RunEvent) => void; // after an event is saved
	other_run_active?: () => Promise<boolean>; // otherRunActive
};
type Unsent = WithoutTime<RunEvent>;

const SLEPT_MS = 2 * 60_000; // a tick that is later than this: the computer slept
const STARTING_MS = 60_000; // a new window may need this long until its launch file has written its record
const PI_END_POLLS = 100; // of 100 ms each
const MORE_STARTS = 5;
const START_FAILS_FAST_MS = 30_000;
const PANE_LINES = 20;
/** Nothing has happened yet when they are recorded. One that cannot be saved is dropped: the next look decides again. */
const DECIDED: RunEvent["type"][] = ["intended", "reopening"];

export class RunHost {
	readonly dir: RunDir;
	state: RunState;
	private readonly options: HostOptions;
	private readonly now: () => number;
	private readonly tick_ms: number;
	private readonly end = new AbortController();

	private unsaved: Unsent[] = [];
	private readonly under_way = new Map<string, Promise<void>>(); // by workKey
	private readonly inherited: Set<string>; // what a host before this one had begun
	private readonly closed_because = new Map<string, string>(); // by step, for the message to go on
	private readonly told = new Set<string>();

	private looking = false;
	private again = false;
	private soon: NodeJS.Timeout | undefined;
	private timer: NodeJS.Timeout | undefined;
	private watchers: fs.FSWatcher[] = [];
	private ticked: number; // when the clock was last read
	private awake_since: number;

	/** Throws when there is no run. */
	constructor(options: HostOptions) {
		this.options = options;
		this.dir = runDir(options.root);
		const state = loadState(this.dir);
		if (!state) throw new Error(`there is no run in ${this.dir.root}`);
		this.state = state;
		this.now = options.now ?? Date.now;
		this.tick_ms = options.tick_ms ?? 30_000;
		this.inherited = new Set(state.doing.map(({ work }) => workKey(work)));
		this.ticked = this.awake_since = this.now();
	}

	start(): void {
		this.ticked = this.awake_since = this.now();
		this.timer = setInterval(() => {
			this.clock();
			this.wake();
		}, this.tick_ms);
		this.watch(this.dir.steps, /report\.json$/);
		this.watch(this.dir.questions, /\.json$/);
		this.wake();
	}

	/** At once: nothing is recorded or begun any more. Resolves when its commands have ended. */
	async stop(): Promise<void> {
		this.end.abort();
		this.rest();
		await Promise.all(this.under_way.values());
	}

	/** Looks soon; many calls are one look. */
	wake(): void {
		if (this.state.ended) return this.rest();
		if (this.dead || this.soon) return;
		this.soon = setTimeout(() => {
			this.soon = undefined;
			void this.look();
		}, 10);
	}

	private get dead(): boolean {
		return this.end.signal.aborted;
	}

	private rest(): void {
		clearInterval(this.timer);
		clearTimeout(this.soon);
		for (const watcher of this.watchers.splice(0)) watcher.close();
	}

	/** Only a shortcut: the timer finds everything too. */
	private watch(folder: string, names: RegExp): void {
		try {
			fs.mkdirSync(folder, { recursive: true });
			const watcher = fs.watch(folder, { recursive: true }, (_, name) => {
				if (name === null || names.test(name)) this.wake();
			});
			watcher.on("error", () => {});
			this.watchers.push(watcher);
		} catch {
			// there is the timer
		}
	}

	/** Reads the time. A gap since the last reading is one in which no session did anything, and that is not its fault. */
	private clock(): number {
		const now = this.now();
		if (now - this.ticked > this.tick_ms + SLEPT_MS) this.awake_since = now;
		this.ticked = now;
		return now;
	}

	/** Never two at once. A pass that did something is followed by another one. */
	private async look(): Promise<void> {
		if (this.looking) return void (this.again = true);
		this.looking = true;
		try {
			do {
				this.again = false;
				await this.pass();
			} while (this.again && !this.dead);
		} catch (e) {
			this.trouble(e); // the next tick tries again
		} finally {
			this.looking = false;
			if (this.again) this.wake(); // it came while a pass failed
		}
	}

	private async pass(): Promise<void> {
		if (!this.flush()) return; // an event that is not saved: nothing new begins before it is
		this.takeQuestions();
		// After a restart this also picks up what the last host had begun.
		for (const { work } of this.state.doing) if (!this.under_way.has(workKey(work))) this.carry(work);

		const other_run_active = this.couldRunTwo() && (await this.otherRunActive());
		if (!this.flush()) return; // events can have come meanwhile
		const now = new Date(this.clock()).toISOString();
		const facts = { now, other_run_active, behind: behind(this.state), turn_quiet_min: null, owner_present: false };
		const action = decide(this.state, facts).find((a) => this.can(a)); // one, because it changes what is next
		const before = this.state;
		if (action) this.act(action);
		if (this.state !== before) this.again = true; // otherwise the same action would come again at once
	}

	/** Only then it matters whether another run is active. */
	private couldRunTwo(): boolean {
		const { setup, plans } = this.state;
		return (setup?.lane_env.length ?? 1) > 1 && ["running", "pending"].every((status) => plans.some((p) => p.status === status));
	}

	private async otherRunActive(): Promise<boolean> {
		const { other_run_active, agent_dir } = this.options;
		try {
			return await (other_run_active ? other_run_active() : otherRunActive(agent_dir, this.dir.root));
		} catch {
			return true; // it cannot be found out
		}
	}

	private can(action: Action): action is Exclude<Action, Talk> {
		return action.do !== "ask_model" && action.do !== "abort_turn" && action.do !== "fall_back";
	}

	/** Of a work only `intended` is recorded here. The next pass carries it. */
	private act(action: Exclude<Action, Talk>): void {
		if (action.do === "write_answer") return this.writeAnswer(action.question);
		const session_id = action.do === "launch" ? (stepOf(this.state, action.step)?.step.session_id ?? randomUUID()) : null;
		this.send({ type: "intended", work: action, session_id });
	}

	/** Does a work, or looks at a running step. Its event is recorded, and then the next look is due. */
	private carry(work: Work): void {
		const key = workKey(work);
		const job = this.perform(work)
			.then((event) => event !== null && this.send(event)) // one that is not saved waits for the next tick
			.catch((e) => {
				this.trouble(e);
				return false;
			})
			.then((did) => {
				this.under_way.delete(key);
				if (did) this.wake();
			});
		this.under_way.set(key, job);
	}

	/** Null: a step goes on. */
	private async perform(work: Work): Promise<Unsent | null> {
		switch (work.do) {
			case "launch": return this.lookAfter(work);
			case "write_report": return this.writeReport();
			case "start_plan": return this.startPlan(work);
			default: return this.workOn(work);
		}
	}

	// Events

	/** Every event goes through here, in order. Says whether it is saved; if not, it stays in the line, or is dropped (`DECIDED`). */
	private send(event: Unsent): boolean {
		this.unsaved.push(event);
		return this.flush();
	}

	/** Saves the events that wait, and says whether all are saved. A stopped host saves none. */
	private flush(): boolean {
		while (!this.dead && this.unsaved.length) {
			// Its time is that of its saving: a step that waited for room on the disk opens now.
			const event = { at: new Date(this.now()).toISOString(), ...this.unsaved[0] } as RunEvent;
			const next = apply(this.state, event);
			const changed = next !== this.state; // it can have come twice, or too late
			if (changed) {
				try {
					saveEvent(this.dir, event, next);
				} catch (e) {
					this.unsaved = this.unsaved.filter(({ type }) => !DECIDED.includes(type));
					this.trouble(e);
					return false;
				}
			}
			this.state = next;
			this.unsaved.shift();
			if (changed) this.options.recorded?.(event);
		}
		return !this.dead;
	}

	/** Something that the next look tries again. Told once. */
	private trouble(e: unknown): void {
		const text = e instanceof Error ? e.message : String(e);
		if (this.dead || this.told.has(text)) return;
		this.told.add(text);
		this.options.show(text);
	}

	/** Something for the owner to read, now and in the report. */
	private warn(text: string): void {
		if (this.dead || this.state.warnings.includes(text)) return;
		this.send({ type: "warned", text });
		this.options.show(text);
	}

	// Questions

	private takeQuestions(): void {
		const names = fs.existsSync(this.dir.questions) ? fs.readdirSync(this.dir.questions) : [];
		const ids = names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length));
		for (const id of ids.filter((id) => !this.state.questions.some((q) => q.id === id))) {
			try {
				const question = readJson<QuestionFile>(this.dir.question(id));
				if (question && isDoing(this.state, question.step)) this.send({ type: "asked", id, step: question.step, text: question.text });
			} catch (e) {
				this.trouble(e); // that file; the rest of the run goes on
			}
		}
	}

	private writeAnswer(id: string): void {
		const { step, text, asked, answer } = this.state.questions.find((q) => q.id === id)!;
		const file = this.dir.question(id);
		writeJson(file, { id, step, text, asked, ...readIntact<QuestionFile>(file), answer } satisfies QuestionFile);
		this.send({ type: "answer_written", question: id });
	}

	// Work on the repo, and the report

	private workOn(work: RepoWork): Promise<Unsent> {
		return doWork(work, { run: this.state, dir: this.dir, signal: this.end.signal, warn: (text) => this.warn(text) });
	}

	/** After a crash git of the host before may still be at work on it, or may have left something that goes in a moment. */
	private async startPlan(work: Extract<Work, { do: "start_plan" }>): Promise<Unsent> {
		for (let more = this.inherited.has(workKey(work)) ? MORE_STARTS : 0; ; more--) {
			const begun = performance.now();
			const event = await this.workOn(work);
			const passes = event.type === "start_failed" && !event.leftover && performance.now() - begun < START_FAILS_FAST_MS;
			if (!passes || !more) return event;
			await pause(this.options.retry_ms ?? 10_000, undefined, { signal: this.end.signal });
		}
	}

	private writeReport(): Unsent {
		const text = this.composeReport();
		writeAtomic(this.dir.report, text);
		this.options.show(text);
		return { type: "report_written" };
	}

	/** Always a text: a run never ends without a report. */
	private composeReport(): string {
		const run = this.state;
		const git = (...args: string[]) => orNull(() => runGit(["-C", run.main_checkout, ...args]).trim());
		const branch = branchRef(run.slug);
		const diff_stat = git("diff", "--stat", `${branchRef(run.main_branch)}...${branch}`);
		try {
			return reportText(run, { head: git("rev-parse", branch), diff_stat, report_dir: this.dir.root });
		} catch (e) {
			const known = orNull(() => outcome(run));
			return [
				`# ${run.slug}`,
				`Result: ${known?.result ?? "unknown"}`,
				...(known ? [`Open items:\n\n${fenced(JSON.stringify(known.items, null, 2))}`] : []),
				`The full report could not be composed: ${(e as Error).message}`,
				`Integration branch: \`${run.slug}\`. Everything that is known about this run: \`${this.dir.state}\`\n`,
			].join("\n\n");
		}
	}

	// Steps

	/** Opens the step's session, watches it, or takes its report. Whatever it finds, the step's own report comes first. */
	private async lookAfter(work: Launch): Promise<Unsent | null> {
		const { step } = stepOf(this.state, work.step)!;
		const files = this.dir.step(step.name);
		if (fs.existsSync(files.report)) return this.takeReport(work);
		if (step.handle === null) return this.openStep(work, step);

		const runs = await sessionRuns(files, this.options.mux);
		this.end.signal.throwIfAborted();
		if (fs.existsSync(files.report)) return this.takeReport(work); // it came meanwhile, and that is why its pi has ended
		const care = this.careFor(step, runs);
		if (care.do === "wait") return null;
		if (care.do === "reopen") {
			this.closed_because.set(step.name, care.why);
			return { type: "reopening", step: step.name, counts: care.counts, why: care.why }; // the next look opens it
		}
		await this.giveUp(step, care.why);
		return this.takeReport(work);
	}

	/** runs: null while its launch file has written no record. Without an `await`: what it looks at is from one moment. */
	private careFor({ name, session_id, started, opened, reopened }: Step, runs: boolean | null) {
		const now = this.clock();
		const { awake_since } = this;
		const state = readIntact<StepState>(this.dir.step(name).state);
		const subagents = liveSubagents(session_id, { ...process.env, ...this.options.env });
		return careOf({
			now,
			awake_since,
			started: Date.parse(started),
			opened: Date.parse(opened),
			reopened,
			runs: runs ?? now - Math.max(Date.parse(opened), awake_since) < STARTING_MS,
			paused: fs.existsSync(this.pauseFile(session_id)),
			subagents: subagents.length,
			written: lastWrite([...(state?.session_file ? [state.session_file] : []), ...subagents]),
			state,
		});
	}

	private pauseFile(session_id: string): string {
		return path.join(pauseDir(this.options.agent_dir), session_id);
	}

	private async openStep(work: Launch, { name, session_id, opened }: Step): Promise<Unsent> {
		const { mux, agent_dir } = this.options;
		const { signal } = this.end;
		const files = this.dir.step(name);
		const recorded = fs.statSync(files.process, { throwIfNoEntry: false })?.mtimeMs ?? null;
		if (recorded !== null && recorded < Date.parse(opened)) await closeStep(files, mux); // the window of an earlier opening
		signal.throwIfAborted();
		if (fs.existsSync(files.report)) return this.takeReport(work); // its last act

		try {
			const launch = this.launchOf(work);
			if (!(await sessionRuns(files, mux))) {
				// Not for a window that the host before this one has opened: its session may be at work, or paused by now.
				await endLeftovers(this.dir.verify, launch.cwd, false);
				fs.rmSync(this.pauseFile(session_id), { force: true });
			}
			signal.throwIfAborted();
			return { type: "launched", step: name, handle: await launchStep(this.state, this.dir, launch, { mux, agent_dir }) };
		} catch (e) {
			signal.throwIfAborted();
			return { type: "launch_failed", step: name, reason: (e as Error).message };
		}
	}

	private launchOf(work: Launch): StepLaunch {
		const run = this.state;
		const plan = work.plan === null ? null : planOf(run, work.plan);
		if (plan && work.kind === "fix") {
			const review = `p${plan.n}-review${work.round}`;
			writeAtomic(findingsFile(this.dir, review), findingsText(plan, review));
		}
		const session_file = readIntact<StepState>(this.dir.step(work.step).state)?.session_file;
		const launch = stepLaunch(run, this.dir, work, {
			first: !session_file || !fs.existsSync(session_file),
			why: this.closed_because.get(work.step) ?? "it had stopped",
			lacks: plan && work.kind === "sync" ? lacks(run, plan) : [],
		});
		return { ...launch, env: { ...launch.env, ...this.options.env }, flags: this.options.flags };
	}

	/** Ends the session, and reports for a step that did not do so itself. */
	private async giveUp({ name }: Step, why: string): Promise<void> {
		const { mux } = this.options;
		const files = this.dir.step(name);
		const record = readIntact<StepProcess>(files.process);
		const pane = record && isAlive(record) ? await mux.tail(record.handle) : ""; // later its handle can be another window
		this.end.signal.throwIfAborted();
		await closeStep(files, mux);
		this.end.signal.throwIfAborted();
		if (fs.existsSync(files.report)) return; // its last act
		this.reportFor(name, why, pane.trimEnd().split("\n").slice(-PANE_LINES).join("\n"));
	}

	/** Stores a report for a step that has none of its own. A stop that was refused is not lost: the model looks at it. */
	private reportFor(step: string, why: string, notes = ""): StepReport {
		const files = this.dir.step(step);
		const stop = readIntact<StepState>(files.state)?.refused_stop;
		const report: StepReport = {
			step,
			status: stop ? "stop" : "failed",
			summary: `Stored by spec-runner: ${why}`,
			commits: [],
			decisions: [],
			manual_checks: [],
			notes,
			...(stop && { stop: { ...stop, in_spec: false } }),
		};
		writeJson(files.report, report);
		return report;
	}

	private reportOf(step: string): StepReport {
		const { report } = this.dir.step(step);
		try {
			return readJson<StepReport>(report)!;
		} catch (e) {
			if (!(e instanceof NotJson)) throw e;
			fs.copyFileSync(report, `${report}.bad`); // a copy: without a report the step would be opened again
			return this.reportFor(step, e.message);
		}
	}

	private async takeReport({ step, kind, plan }: Launch): Promise<Unsent> {
		const files = this.dir.step(step);
		const ended = await this.piEnds(step);
		await closeStep(files, this.options.mux).catch((e: Error) => {
			if (!ended) throw e; // two sessions must not work in one worktree
			this.warn(`${step} has ended, but ${e.message}`);
		});
		this.end.signal.throwIfAborted();
		const report = this.reportOf(step);
		const planned = kind === "plan" && plan !== null && report.status === "done";
		return { type: "reported", step, report: planned ? this.withPlanTaken(plan, report) : report };
	}

	/** Waits a while for the pi of a step that has reported: it closes itself. */
	private async piEnds(step: string): Promise<boolean> {
		for (let left = PI_END_POLLS; ; left--) {
			const record = readIntact<StepProcess>(this.dir.step(step).process);
			if (!record || record.exit_code !== null || !isAlive(record)) return true;
			if (!left) return false;
			await pause(100, undefined, { signal: this.end.signal });
		}
	}

	/** Without its file the report names none, and that blocks the plan. */
	private withPlanTaken(n: number, { plan_path, ...report }: StepReport): StepReport {
		if (!plan_path) return report;
		try {
			return { ...report, plan_path: takePlan(this.dir, n, plan_path) };
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return report;
			throw e;
		}
	}
}

function orNull<T>(look: () => T): T | null {
	try {
		return look();
	} catch {
		return null;
	}
}
