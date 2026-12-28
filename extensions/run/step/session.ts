/** A step's session as files: its refusals and reminders, its report, and a state that the engine reads. */
import fs from "node:fs";
import path from "node:path";
import { openFindings, stepOf, toRecheck } from "../core/plans.ts";
import { type Delivery, deliveryTarget, type Plan, type RunState, type Step, type StepReport, type Time } from "../core/state.ts";
import { inSpec } from "../core/stop.ts";
import { loadState, readIntact, type RunDir, runDir, writeJson } from "../io/dir.ts";
import { branchRef } from "../io/git.ts";
import { laneEnv } from "../io/launch.ts";
import { liveSubagents } from "../io/subagents.ts";
import { checkReport, type Draft, SAYS_NOTHING, type Snapshot, snapshot } from "./report.ts";

export const MAX_REFUSALS = 5;
export const MAX_REMINDERS = 3;
const MINOR_MS = 10_000;

/** `steps/<step>/state.json`: written by the step's session, read by the engine. */
export type StepState = {
	session_id: string;
	session_file: string | null;
	at: Time; // of the last event
	busy: boolean; // from the start of a turn until the session settles
	tools: { id: string; name: string; since: Time }[]; // running now
	ending: "completed" | "aborted" | "error" | null; // of the last turn; null before the first ended
	error: string | null; // the last response's error message
	answered: Time | null; // when the model last gave a response without an error
	refusals: number;
	problems: string | null; // why the last refused report was refused
	reminders: number;
	refused_stop: { words: string; evidence: string } | null; // the last one that said what it saw
	start: Snapshot; // the worktree when the step first began
	told: string[]; // the changes that the last refused report was told about; a refused stop is told about none, and leaves them
};

export class StepSession {
	readonly dir: RunDir;
	readonly name: string;
	state: StepState;
	private saved = 0; // when the state file was written

	/** Throws when the run or the step is not there. */
	constructor(root: string, name: string, who: Pick<StepState, "session_id" | "session_file">) {
		this.dir = runDir(root);
		this.name = name;
		const { worktree, step } = this.place();
		const old = readIntact<StepState>(this.dir.step(name).state);
		const fresh = { ending: null, error: null, answered: null, refusals: 0, problems: null, reminders: 0, refused_stop: null, told: [] };
		const done = this.reported || step.ended !== null;
		if (!done && step.kind === "check") fs.mkdirSync(this.dir.step(name).evidence, { recursive: true }); // its prompt sends the model there
		const start = old?.start ?? (done ? { head: "", dirty: "" } : snapshot(worktree));
		this.state = {
			// fresh first: an older state file does not have every field
			...(old?.session_id === who.session_id ? { ...fresh, ...old } : { ...fresh, start }),
			...who, at: done ? (old?.at ?? "") : "", busy: false, tools: [],
		};
		if (!done) this.seen();
	}

	/** Read anew each time. base: what the engine's checks compare with. */
	place(): {
		run: RunState; step: Step; plan: Plan | null; delivery: Delivery | null;
		worktree: string; branch: string; env: Record<string, string>; base: string;
	} {
		const run = loadState(this.dir);
		const found = run && stepOf(run, this.name);
		if (!found) throw new Error(`there is no step ${this.name} in ${this.dir.state}`);
		const { step, plan, delivery } = found;
		const { worktree, branch } = plan ?? { worktree: run.integration_worktree, branch: run.slug };
		if (!worktree || !branch) throw new Error(`the plan of ${this.name} has no worktree`);
		const base = branchRef(plan ? run.slug : delivery ? deliveryTarget(run, delivery) : run.main_branch);
		return { run, step, plan, delivery, worktree, branch, env: laneEnv(run.setup, plan?.lane ?? 0), base };
	}

	/** `report.json` is there: the step is over. */
	get reported(): boolean {
		return fs.existsSync(this.dir.step(this.name).report);
	}

	/** The engine ended the step itself, for example after it had reopened it twice. */
	get givenUp(): boolean {
		return !this.reported && this.place().step.ended !== null;
	}

	/** Null: stored, the step is over. Otherwise the text for the model. The same holds for `refuse` and `remind`. */
	report(draft: Draft): string | null {
		const { step, plan, worktree, branch } = this.place();
		const open = plan ? openFindings(plan) : [];
		const recheck = plan && step.kind === "review" ? toRecheck(plan) : [];
		const spec = fs.readFileSync(this.dir.spec, "utf8");
		const subagents = liveSubagents(this.state.session_id);
		const { start, told: before } = this.state;
		const at = { kind: step.kind, worktree, branch, start, told: before, open, recheck, subagents, spec };
		const { report, problems, told } = checkReport(draft, at);
		if (problems.length) {
			this.state.told = told; // saved with the refusal
			return this.refuse(problems.join("\n"), draft);
		}
		const { stop, ...rest } = report;
		if (rest.evidence) rest.evidence = this.keep(rest.evidence);
		// Not HEAD: a commit that somebody made meanwhile may not have been read, and the next round looks at what came after this one.
		const reviewed = step.kind === "review" && { head: start.head };
		this.store({ ...rest, ...(rest.status === "stop" && stop && { stop: { ...stop, in_spec: true } }), ...reviewed });
		return null;
	}

	/** sent: what the model sent. It can be anything when it broke the schema, and is a text when it was no JSON. */
	refuse(why: string, sent?: unknown): string | null {
		const stop = stopIn(sent);
		// Whatever the step does next, the orchestrator has to hear of a stop.
		this.seen({ refusals: this.state.refusals + 1, problems: why, refused_stop: stop ?? this.state.refused_stop });
		const { refusals } = this.state;
		if (refusals < MAX_REFUSALS) return `Refused (${refusals} of ${MAX_REFUSALS}). Fix this and call report_step again:\n${why}`;
		return this.giveUp(`${refusals} reports were refused.`, stop !== null);
	}

	remind(): string | null {
		if (this.state.reminders >= MAX_REMINDERS) return this.giveUp(`the session stopped without a report, also after ${MAX_REMINDERS} reminders.`);
		this.seen({ reminders: this.state.reminders + 1 });
		return (
			"You stopped without a report. Finish the step, then call `report_step`. If you cannot finish it, report `blocked` or `failed` " +
			`and say why. (Reminder ${this.state.reminders} of ${MAX_REMINDERS})`
		);
	}

	/** Something happened. `minor`: saved at most every 10 s. */
	seen(change: Partial<StepState> = {}, minor = false): void {
		const now = Date.now();
		Object.assign(this.state, change, { at: new Date(now).toISOString() });
		if (minor && now - this.saved < MINOR_MS) return;
		this.saved = now;
		writeJson(this.dir.step(this.name).state, this.state);
	}

	/**
	 * Only `failed`, or the stop that the model reported: any other status would say something that code
	 * cannot know. stands: the stop is the last thing that the model said. One that it may have dropped
	 * does not halt the run by itself, also with words of the spec: the orchestrator looks at it.
	 */
	private giveUp(why: string, stands = false): null {
		const { refused_stop: stop, problems } = this.state;
		this.store({
			status: stop ? "stop" : "failed",
			summary: `Stored by spec-runner: ${why}${problems ? ` What was wrong with the last one it sent:\n${problems}` : ""}`,
			commits: [],
			decisions: [],
			manual_checks: [],
			notes: "",
			...(stop && { stop: { ...stop, in_spec: stands && this.hasWords(stop.words) } }),
		});
		return null;
	}

	/** Of a call that broke the schema nobody has looked at the words. Unknown counts as no: then the orchestrator looks. */
	private hasWords(words: string): boolean {
		try {
			return inSpec(words, fs.readFileSync(this.dir.spec, "utf8"));
		} catch {
			return false;
		}
	}

	/** Copies the files into the step's `evidence` folder, which outlives the worktree, and returns where they are there. */
	private keep(files: string[]): string[] {
		const { evidence } = this.dir.step(this.name);
		fs.mkdirSync(evidence, { recursive: true });
		const folder = fs.realpathSync.native(evidence); // the files are real paths
		return [...new Set(files)].map((file) => {
			if (file.startsWith(`${folder}${path.sep}`)) return file;
			const copy = freeName(folder, path.basename(file));
			fs.copyFileSync(file, copy);
			return copy;
		});
	}

	private store(report: Omit<StepReport, "step">): void {
		writeJson(this.dir.step(this.name).report, { ...report, step: this.name } satisfies StepReport); // last: the model can send a `step` too
	}
}

/** A path in the folder that nothing has: the name, or the name with a number. */
function freeName(folder: string, name: string): string {
	const { name: stem, ext } = path.parse(name);
	let file = path.join(folder, name);
	for (let n = 2; fs.existsSync(file); n++) file = path.join(folder, `${stem}-${n}${ext}`);
	return file;
}

/** In a text that is no JSON, whatever the quotes are and however they are escaped. */
const SAYS_STOP = /\bstatus["'\\]*\s*:\s*["'\\]*stop\b/;

/**
 * The stop in what the model sent, when it says what it saw. Models also write the object as a string,
 * or a field in another shape. What cannot be read as one is all evidence: the orchestrator looks at it.
 */
function stopIn(sent: unknown): StepState["refused_stop"] {
	if (typeof sent === "string") return SAYS_STOP.test(sent) ? { words: "", evidence: sent } : null;
	const { status, stop } = (sent ?? {}) as { status?: unknown; stop?: unknown };
	if (status !== "stop") return null;
	const said = typeof stop === "string" ? parsed(stop) : stop;
	const isObject = typeof said === "object" && said !== null && !Array.isArray(said);
	const { words, evidence } = (isObject ? said : { evidence: said }) as { words?: unknown; evidence?: unknown };
	const saw = asText(evidence);
	return SAYS_NOTHING.test(saw) ? null : { words: asText(words), evidence: saw };
}

/** The text itself when it is no JSON. */
function parsed(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function asText(value: unknown): string {
	if (typeof value === "string") return value;
	return value === undefined || value === null ? "" : JSON.stringify(value);
}
