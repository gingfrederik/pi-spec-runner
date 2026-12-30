/** Drives a run: turns what happens in the world into events, saves them, and does what `decide` says is next. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { branchExists, runGit } from "../../worktree/git.ts";
import { widgetLines, workLine } from "../core/activity.ts";
import { type Order, orderProblems } from "../core/after.ts";
import { answerProblems, noteProblems } from "../core/answers.ts";
import { apply } from "../core/apply.ts";
import { allCommands } from "../core/checks.ts";
import { decide } from "../core/decide.ts";
import { MAX_REFUSED, QUIET_MIN } from "../core/decisions.ts";
import { fenced } from "../core/markdown.ts";
import { outcome, tipCounts } from "../core/outcome.ts";
import { isDoing, openFindings, planOf, stepOf, workKey } from "../core/plans.ts";
import type { Action, Answer, Decision, Facts, Launch, PlanChange, RunEvent, SetupPatch, Talk, TurnEnding, Work } from "../core/protocol.ts";
import { choicesText, mergedAs, reportText } from "../core/report.ts";
import { deliveryTarget, type Choice, type RunState, type Step, type StepReport } from "../core/state.ts";
import { Activity } from "../io/activity.ts";
import { endLeftovers } from "../io/command.ts";
import {
	lastWrite, loadState, NotJson, readIntact, readJson, type RunDir, runDir, saveEvent, writeAtomic, writeJson,
} from "../io/dir.ts";
import { behind, branchRef, git, lacks, movedTip, stale, takePlan } from "../io/git.ts";
import { beforeMerge } from "../io/integrate.ts";
import { closeStep, laneEnv, launchStep, LOG_WINDOW, openLog, pauseDir, runnerEnv, sessionRuns, shellOf, type StepLaunch, type StepProcess } from "../io/launch.ts";
import { isAlive } from "../io/lease.ts";
import type { Multiplexer } from "../io/mux.ts";
import { liveSubagents } from "../io/subagents.ts";
import { doWork, type RepoWork, type WithoutTime } from "../io/work.ts";
import type { StepState } from "../step/session.ts";
import type { QuestionFile } from "../step/wait.ts";
import { askText, mergeLine } from "./ask.ts";
import { findingsFile, findingsText, stepLaunch } from "./prompts.ts";
import { sessionLine } from "./start.ts";
import type { RunPhase } from "./status.ts";
import { awakeElapsed, careOf, type Sleep } from "./watch.ts";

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
	model_config?: () => { model: string; thinking: string };
	show(text: string): void; // to the owner, in the orchestrator's tab
	widget?: (lines: string[]) => void; // what is under way, for the orchestrator's session; [] for nothing
	phase?: (phase: RunPhase) => void; // what the run is for this host, for the session's program status
	draft?: () => string; // what the owner is typing there
	skills?: () => string[]; // the names of the skills this Pi has
	stuck?: () => void; // an aborted turn does not end, and only a new process helps
	env?: Record<string, string>; // carriedEnv, for every step
	flags?: string[]; // more flags for every step's pi
	tick_ms?: number; // 30_000
	retry_ms?: number; // 10_000: between two tries to start a plan, or to merge into the main branch, after a crash
	now?: () => number;
	recorded?: (event: RunEvent) => void; // after an event is saved
};
type Unsent = WithoutTime<RunEvent>;

const MIN_MS = 60_000;
const SLEPT_MS = 2 * MIN_MS; // a tick that is later than this: the computer slept
const STARTING_MS = MIN_MS; // a new window may need this long until its launch file has written its record
const IDLE_MS = MIN_MS; // a turn that was asked for and does not run for this long has ended, or never began
const ABORT_MS = 5 * MIN_MS; // a tool that does not listen can keep a turn going after its abort
const OWNER_STAYS_MS = 30 * MIN_MS; // after the last sign that the owner is there
const PI_END_POLLS = 100; // of 100 ms each
const MORE_TRIES = 5;
const FAILS_FAST_MS = 30_000;
const PANE_LINES = 20;
/**
 * Nothing has happened yet when they are recorded. One that cannot be saved is dropped: the next look decides again,
 * and of an order the model hears that it was not taken.
 */
const DECIDED: RunEvent["type"][] = ["intended", "reopening", "asked_model", "fell_back", "ruled", "fed_back", "ordered"];
const SETTLED = "This decision is settled without you now. End your turn.";

export class RunHost {
	readonly dir: RunDir;
	state: RunState;
	private readonly options: HostOptions;
	private readonly now: () => number;
	private readonly tick_ms: number;
	private readonly end = new AbortController();
	private readonly activity: Activity;
	private log: Promise<void> = Promise.resolve(); // the last of `tendLog`
	private widget = ""; // the lines that were set last, as one text

	private unsaved: Unsent[] = [];
	private readonly under_way = new Map<string, Promise<void>>(); // by workKey
	private readonly inherited: Set<string>; // what a host before this one had begun
	private readonly closed_because = new Map<string, string>(); // by step, for the message to go on
	private readonly told = new Set<string>();

	private turn: { decision: Decision; started: boolean; answered: boolean } | null = null; // the one that this host asked for
	private aborted: { at: number; told: boolean } | null = null; // the running turn, whoever started it; told: to `stuck`
	private ran_at: number; // the last time that a turn was seen running
	private quiet_from: number; // the last event of a turn, or the last time that the model was idle
	private owner_spoke = false; // since the last turn ended, and no order was taken for it
	private owner_at = -Infinity; // the last sign that the owner is there
	private draft = "";

	private looking = false;
	private again = false;
	private soon: NodeJS.Timeout | undefined;
	private timer: NodeJS.Timeout | undefined;
	private watchers: fs.FSWatcher[] = [];
	private ticked: number; // when the clock was last read
	private sleeps: Sleep[] = [];

	/** Throws when there is no run. */
	constructor(options: HostOptions) {
		this.options = options;
		this.dir = runDir(options.root);
		const state = loadState(this.dir);
		if (!state) throw new Error(`there is no run in ${this.dir.root}`);
		this.state = state;
		this.now = options.now ?? Date.now;
		this.activity = new Activity(this.dir.activity, { now: this.now, changed: () => this.showWidget() });
		this.tick_ms = options.tick_ms ?? 30_000;
		this.inherited = new Set(state.doing.map(({ work }) => workKey(work)));
		const started = this.now();
		this.sleeps = [{ from: 0, to: started }];
		this.ticked = this.ran_at = this.quiet_from = started;
	}

	start(): void {
		this.draft = this.options.draft?.() ?? "";
		const { decision } = this.state;
		if (decision?.turn) this.send({ type: "turn_ended", decision: decision.decision, ending: "restart" }); // of the host before
		this.send({ type: "turn_ok" }); // a decision that waits after an error is asked again now
		this.drive();
	}

	/** Looks at every tick, and when a step writes something, until the run ends. */
	private drive(): void {
		this.rest(); // the end of the run may not have done it yet
		if (!this.state.ended) this.tell("under_way");
		const started = this.now();
		this.sleeps = [{ from: 0, to: started }];
		this.ticked = this.ran_at = this.quiet_from = started;
		this.timer = setInterval(() => {
			this.clock();
			this.wake();
		}, this.tick_ms);
		this.watch(this.dir.steps, /report\.json$/);
		this.watch(this.dir.questions, /\.json$/);
		this.wake();
		this.tendLog();
	}

	/** At once: nothing is recorded or begun any more. Resolves when its commands have ended. */
	async stop(): Promise<void> {
		this.end.abort();
		this.tell("left");
		this.showWidget();
		this.rest();
		await Promise.all([...this.under_way.values(), this.log]);
	}

	/** Only shows, as the widget does: what it throws stops nothing. */
	private tell(phase: RunPhase): void {
		try {
			this.options.phase?.(phase);
		} catch {
			// the session's status stays as Pi reports it
		}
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
		this.soon = undefined; // an order can wake it again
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
		if (now - this.ticked > this.tick_ms + SLEPT_MS) this.sleeps.push({ from: this.ticked + this.tick_ms, to: now });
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
			this.showWidget(); // each tick: the minutes go on
			if (this.again) this.wake(); // it came while a pass failed
		}
	}

	private async pass(): Promise<void> {
		if (!this.flush()) return; // an event that is not saved: nothing new begins before it is
		this.takeQuestions();
		// After a restart this also picks up what the last host had begun.
		for (const { work } of this.state.doing) if (!this.under_way.has(workKey(work))) this.carry(work);

		this.lookAtTurn();
		this.lookAtTip();
		if (!this.flush()) return; // events can have come meanwhile
		const facts = { ...this.turnFacts(), behind: behind(this.state), stale: stale(this.state) };
		const action = decide(this.state, facts).find((a) => this.can(a)); // one, because it changes what is next
		const before = this.state;
		if (action) this.act(action);
		if (this.state !== before) this.again = true; // otherwise the same action would come again at once
	}

	/** Someone can commit to the integration branch while the run is at its end. The audit and the checks there have to be about that commit. */
	private lookAtTip(): void {
		const commit = tipCounts(this.state) ? movedTip(this.state) : null;
		if (commit !== null) this.send({ type: "tip_moved", commit });
	}

	private can(action: Action): boolean {
		if (action.do === "ask_model") return this.turn === null && !this.options.model.busy();
		return action.do !== "abort_turn" || this.aborted === null;
	}

	/** Of a work only `intended` is recorded here. The next pass carries it. */
	private act(action: Action): void {
		switch (action.do) {
			case "write_answer": return this.writeAnswer(action.question);
			case "ask_model": return this.askModel(action);
			case "abort_turn": return this.abortTurn();
			case "fall_back": return void this.send({ type: "fell_back", decision: action.decision });
		}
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
			case "start_plan":
			case "merge_main": return this.workOnAgain(work);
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
			const before = this.state;
			const next = apply(before, event);
			const changed = next !== before; // it can have come twice, or too late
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
			try {
				const line = workLine(before, event, next);
				if (line) this.activity.say(line.label, line.text);
			} catch {
				// a line that cannot be made is missing from the log, and the event is saved: what only shows the run stops none of it
			}
			if (changed) this.showWidget();
			if (next.ended && !before.ended) {
				this.tendLog();
				this.tell("ended");
			}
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

	/** The window `log`: opened while the run has work to do, left alone at its end, closed once it is merged. One call at a time. Never rejects. */
	private tendLog(): void {
		const { mux } = this.options;
		const tend = async () => {
			if (this.state.ended) {
				// Also by a host that was stopped meanwhile: nobody else closes it.
				if (mergedAs(this.state) !== null) await closeStep(this.dir.log, mux);
				return;
			}
			if (this.dead) return;
			let handle: string | null;
			try {
				handle = await openLog(this.state, this.dir, { mux, signal: this.end.signal });
			} catch (e) {
				return this.warn(`The tab \`log\` of the run's session could not be opened: ${(e as Error).message}. The log itself: \`${this.dir.activity}\``);
			}
			if (handle === null) return;
			if (!this.dead) return this.options.show(sessionLine(this.state, this.dir));
			// Stopped while it opened: nobody was told of the window, and its record may not have come. It is closed, and
			// the next host opens it and tells. By its handle: the record can be that of the next host's window by now.
			try {
				await mux.close(handle);
			} catch (e) {
				// A stopped host shows and records nothing. The log has its last lines too.
				this.activity.say(LOG_WINDOW, `the tab \`log\` opened while its host stopped, and it could not be closed: ${(e as Error).message}`);
			}
		};
		this.log = this.log.then(tend).catch(() => {}); // a window that stays open, or a line that is not shown, stops nothing
	}

	/** Sets the widget when its lines have changed. Nothing for a host that is stopped. Never throws. */
	private showWidget(): void {
		try {
			const lines = this.dead ? [] : widgetLines(this.state, this.activity.running(), this.now());
			const text = lines.join("\n");
			if (text === this.widget) return;
			this.widget = text;
			this.options.widget?.(lines);
		} catch {
			// what only shows the works stops none
		}
	}

	// The model's turns

	/** The model's answer to the open decision. [] when it is applied; otherwise what to change, and it counts as refused. */
	answer(answer: Answer): string[] {
		const open = this.dead ? null : this.coming.decision;
		if (!open) return ["No decision is open now."];
		const problems = answerProblems(this.coming, open.decision, answer, this.spec());
		if (problems.length) return [...problems, ...this.refuse(open.decision)];
		if (this.turn) this.turn.answered = true;
		this.send({ type: "decided", decision: open.decision, answer });
		this.wake();
		return [];
	}

	/** A call of a decision's tool was refused before it came here. Returns what the model has to know besides the reason. */
	refused(): string[] {
		const open = this.dead ? null : this.coming.decision;
		return open ? this.refuse(open.decision) : [];
	}

	/** What the owner decided in a message. [] when it is recorded. */
	note(note: { notes: string[]; changes: PlanChange[]; choices: Choice[]; setup?: SetupPatch }): string[] {
		if (this.dead || this.state.ended) return ["This is not recorded: the run has ended, or another process drives it."];
		const problems = noteProblems(this.coming, note, this.spec());
		if (problems.length) return problems;
		const { notes, changes, choices, setup } = note;
		this.send({ type: "noted", notes, changes, choices, ...(setup && { setup }) });
		this.wake();
		return [];
	}

	/** What the owner ordered after the report. [] when it is taken; otherwise what stands in the way. */
	order(order: Order, choices: Choice[] = []): string[] {
		if (this.dead) return ["This is not recorded: another process drives the run."];
		const problems = orderProblems(this.state, order);
		if (problems.length) return problems;
		if (order.do === "integrate" && order.target_branch !== undefined) {
			const target = order.target_branch.trim();
			if (!branchExists(this.state.main_checkout, target)) {
				return [`Branch "${target}" does not exist in ${this.state.main_checkout}.`];
			}
		}
		if (!this.owner_spoke) return ["Only a message that the owner types in this tab can start this."];
		if (!this.send(eventOf(order, choices))) return ["This cannot be saved now, so nothing has begun. This tab shows why: tell the owner."];
		this.owner_spoke = false; // one message is one order, also when a merge is refused in the same turn
		this.drive();
		return [];
	}

	turnStarted(): void {
		this.turnEvent();
		if (this.turn) this.turn.started = true;
	}

	/** Anything that shows the turn is alive. */
	turnEvent(): void {
		this.ran_at = this.quiet_from = this.clock();
	}

	/**
	 * Can come for any turn, also for one from before the host's question, which has not started then.
	 * One that completes and is not the host's shows that the model answers again.
	 */
	turnEnded(how: "completed" | "error" | "other"): void {
		const { owner_spoke } = this;
		this.owner_spoke = false;
		this.aborted = null;
		this.quiet_from = this.clock(); // the model can be busy a moment longer
		if (this.turn?.started) this.endTurn(how !== "completed" ? how : owner_spoke ? "restart" : "no_call");
		else if (how === "completed") this.send({ type: "turn_ok" });
		this.wake();
	}

	ownerSpoke(): void {
		this.owner_spoke = true;
		this.owner_at = this.clock();
	}

	/** The state once the events that wait are saved: what the model is told has to be true then too. */
	private get coming(): RunState {
		const at = new Date(this.now()).toISOString();
		return this.unsaved.reduce((state, event) => apply(state, { at, ...event } as RunEvent), this.state);
	}

	private spec(): string {
		return fs.readFileSync(this.dir.spec, "utf8");
	}

	/** After the last try the next look applies the fallback, and the model is told so. */
	private refuse(decision: Decision): string[] {
		this.send({ type: "call_refused", decision });
		this.wake();
		return (this.coming.decision?.refused ?? 0) >= MAX_REFUSED ? [SETTLED] : [];
	}

	private askModel({ decision, reminder }: Extract<Talk, { do: "ask_model" }>): void {
		const text = askText(this.state, this.dir, decision, reminder);
		if (!this.send({ type: "asked_model", decision })) return;
		this.turn = { decision, started: false, answered: false };
		this.turnEvent();
		this.options.model.ask(text);
	}

	/** Without effect when its decision is settled or went away. */
	private endTurn(ending: TurnEnding): void {
		const { decision } = this.turn!;
		this.turn = null;
		this.send({ type: "turn_ended", decision, ending });
	}

	private abortTurn(): void {
		this.aborted = { at: this.clock(), told: false };
		this.wake(); // the works that are next do not wait for its end
		this.options.model.abort();
	}

	/** Finds what no event tells: a turn that does not run any more, and one that nobody needs or that is stuck. */
	private lookAtTurn(): void {
		const now = this.clock();
		const draft = this.options.draft?.() ?? "";
		if (draft !== this.draft) this.owner_at = now;
		this.draft = draft;

		const busy = this.options.model.busy();
		if (busy) this.ran_at = now;
		else [this.quiet_from, this.aborted] = [now, null];
		if (this.turn && awakeElapsed(this.ran_at, now, this.sleeps) >= IDLE_MS) this.endTurn("other");
		const { turn_quiet_min, owner_present } = this.turnFacts();
		if (!busy || owner_present) return;
		if (this.aborted) return this.lookAtAborted(this.aborted, now);
		if (this.state.decision?.turn) return; // `talk` says when
		const unneeded = this.turn !== null && !this.turn.answered; // its decision went away
		if (unneeded || turn_quiet_min! >= QUIET_MIN) this.abortTurn();
	}

	/** While the turn goes on nothing can be asked, so the run could not end. */
	private lookAtAborted(aborted: { at: number; told: boolean }, now: number): void {
		if (aborted.told || awakeElapsed(aborted.at, now, this.sleeps) < ABORT_MS) return;
		if (this.turn) this.endTurn("other");
		if (!this.flush()) return; // the next process has to know that this turn counts
		aborted.told = true;
		this.options.stuck?.();
	}

	private turnFacts(): Pick<Facts, "turn_quiet_min" | "owner_present"> {
		const now = this.clock();
		const quiet_ms = awakeElapsed(this.quiet_from, now, this.sleeps);
		return {
			turn_quiet_min: this.options.model.busy() ? quiet_ms / MIN_MS : null,
			owner_present: now - this.owner_at < OWNER_STAYS_MS,
		};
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
		const { skills } = this.options;
		const warn = (text: string) => this.warn(text);
		return doWork(work, { run: this.state, dir: this.dir, skills, signal: this.end.signal, warn, activity: this.activity });
	}

	/**
	 * After a crash git of the host before may still be at work on it, or may have left something that goes in a moment.
	 * Any other refusal of a merge stands: a second one would hide its reason, which names the files that it changed.
	 */
	private async workOnAgain(work: Extract<Work, { do: "start_plan" | "merge_main" }>): Promise<Unsent> {
		for (let more = this.inherited.delete(workKey(work)) ? MORE_TRIES : 0; ; more--) {
			const begun = performance.now();
			const event = await this.workOn(work);
			const again = (event.type === "refused" && event.busy) || (event.type === "start_failed" && !event.leftover);
			if (!again || !more || performance.now() - begun >= FAILS_FAST_MS) return event;
			await pause(this.options.retry_ms ?? 10_000, undefined, { signal: this.end.signal });
		}
	}

	private writeReport(): Unsent {
		const choices = orNull(() => choicesText(this.state));
		if (choices) writeAtomic(this.dir.choices, choices);
		const text = this.composeReport(choices ? this.dir.choices : undefined);
		writeAtomic(this.dir.report, text);
		// He has read the report of a run that he then orders to merge.
		this.options.show(this.state.resumed.at(-1)?.by === "merge" ? mergeLine(this.state) : text);
		return { type: "report_written" };
	}

	/** Always a text: a run never ends without a report. */
	private composeReport(choices_file?: string): string {
		const run = this.state;
		const git = (...args: string[]) => orNull(() => runGit(["-C", run.main_checkout, ...args]).trim());
		const branch = branchRef(run.slug);
		const merged = mergedAs(run);
		const base = deliveryTarget(run, run.resumed.at(-1)?.by === "merge" ? run.deliveries.at(-1) : null);
		const changed = merged === null ? [`${branchRef(base)}...${branch}`] : orNull(() => [beforeMerge(run, merged), merged]);
		const facts = {
			head: git("rev-parse", branch) ?? run.head,
			diff_stat: changed && git("diff", "--stat", ...changed),
			report_dir: this.dir.root,
			report_of: (step: string) => this.dir.step(step).report,
			...(choices_file && { choices_file }),
		};
		try {
			return reportText(run, facts);
		} catch (e) {
			const known = orNull(() => outcome(run));
			return [
				`# ${run.slug}`,
				`Result: ${known?.result ?? "unknown"}`,
				...(known ? [`Open items:\n\n${fenced(JSON.stringify(known.items, null, 2))}`] : []),
				`The full report could not be composed: ${(e as Error).message}`,
				merged === null ? `Integration branch: \`${run.slug}\`.` : mergeLine(run),
				`Everything that is known about this run: \`${this.dir.state}\`\n`,
			].join("\n\n");
		}
	}

	// Steps

	/** Opens the step's session, watches it, or takes its report. Whatever it finds, the step's own report comes first. */
	private async lookAfter(work: Launch): Promise<Unsent | null> {
		const { step, plan } = stepOf(this.state, work.step)!;
		const files = this.dir.step(step.name);
		if (fs.existsSync(files.report)) return this.takeReport(work);
		if (step.handle === null) return this.openStep(work, step);

		const runs = await sessionRuns(files, this.options.mux);
		this.end.signal.throwIfAborted();
		if (fs.existsSync(files.report)) return this.takeReport(work); // it came meanwhile, and that is why its pi has ended
		const care = this.careFor(step, plan?.lane ?? 0, runs);
		if (care.do === "wait") return null;
		if (care.do === "reopen") {
			this.closed_because.set(step.name, care.why);
			return { type: "reopening", step: step.name, why: care.why }; // the next look opens it
		}
		await this.giveUp(step, care.why);
		return this.takeReport(work);
	}

	/** runs: null while its launch file has written no record. Without an `await`: what it looks at is from one moment. */
	private careFor({ name, session_id, opened, reopened }: Step, lane: number, runs: boolean | null) {
		const now = this.clock();
		const state = readIntact<StepState>(this.dir.step(name).state);
		const env = { ...process.env, ...this.options.env, ...laneEnv(this.state.setup, lane), ...runnerEnv(this.options.env) }; // as the step's launch file sets it
		const subagents = liveSubagents(session_id, env);
		return careOf({
			now,
			sleeps: this.sleeps,
			opened: Date.parse(opened),
			reopened,
			runs: runs ?? awakeElapsed(Date.parse(opened), now, this.sleeps) < STARTING_MS,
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
		// The setup changed after this step was decided: there is no prompt for it, and the checks run again in its place.
		// `apply` counts no failed launch for it. Asked again after the window is closed: the setup can change meanwhile.
		const command_now = () => work.check !== undefined && allCommands(this.state.setup!).some((c) => c.name === work.check);
		// The window of an earlier opening, or one that nobody needs any more.
		if (command_now() || (recorded !== null && recorded < Date.parse(opened))) await closeStep(files, mux);
		signal.throwIfAborted();
		if (fs.existsSync(files.report)) return this.takeReport(work); // its last act
		if (command_now()) return { type: "launch_failed", step: name, reason: `the check ${work.check} is a command now` };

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
		if (plan && (work.kind === "fix" || work.kind === "repair") && openFindings(plan).length)
			writeAtomic(findingsFile(this.dir, work.step), findingsText(plan));
		const session_file = readIntact<StepState>(this.dir.step(work.step).state)?.session_file;
		const launch = stepLaunch(run, this.dir, work, {
			first: !session_file || !fs.existsSync(session_file),
			why: this.closed_because.get(work.step) ?? "it had stopped",
			...(plan && work.kind === "sync" && { lacks: lacks(run, plan) }),
			...(plan && work.kind === "review" && { head: git(plan.worktree!, "rev-parse", "HEAD") }),
		});
		const live = this.options.model_config?.();
		return {
			...launch,
			carried: this.options.env,
			env: { ...launch.env, ...runnerEnv(this.options.env) },
			...(live && { model: live.model, thinking: live.thinking }),
			flags: this.options.flags,
		};
	}

	/** Ends the session, and reports for a step that did not do so itself. */
	private async giveUp({ name }: Step, why: string): Promise<void> {
		const { mux } = this.options;
		const files = this.dir.step(name);
		const shell = shellOf(files);
		const pane = shell ? await mux.tail(shell.handle) : ""; // later its handle can be another window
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

function eventOf(order: Order, choices: Choice[]): Unsent {
	switch (order.do) {
		case "rule": return { type: "ruled", ruling: order.ruling, choices, ...(order.setup && { setup: order.setup }) };
		case "feedback": return { type: "fed_back", scope: order.scope, paths: order.paths, choices };
		case "integrate": {
			const target = order.target_branch?.trim();
			return { type: "ordered", ...(target && { target }) };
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
