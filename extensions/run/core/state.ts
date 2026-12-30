/**
 * The state of a run: `run.json`, version 2. Plain JSON, changed only by `apply`.
 *
 * Each plan has one ledger of findings. Any of its steps can file one, a fix or a repair answers it,
 * and a later review rechecks the answer. A check that passes confirms the findings of its own earlier sessions.
 *
 * A check is a command, or a prompt that a step session of its own answers. Results refer to a check
 * by its name only.
 *
 * When every plan has ended, a round follows: the audit, then the checks for the end. One gap plan
 * closes what they found, and brings the next round.
 *
 * After the report the owner can order that the run goes on. A ruling on what halted it stays with the
 * step that stopped, which is done again under a new name, and reopens the plans that the halt had
 * ended. It also opens each problem again that ended in `halt` or `drop`, with its plan. Feedback
 * becomes a plan of its own. An order to merge becomes a delivery, with steps and checks of its own: it
 * changes no plan and no audit. Only what a session that merged the main branch left when it did not
 * end well is an open item, until another one ends well. After a delivery that merged, nothing more can
 * be ordered: the integration worktree is gone. After a refused one, everything can.
 */
import { MAX_GAP_PLANS } from "./end.ts";
import type { Decision, SetupPatch, Work } from "./protocol.ts";

/** ISO 8601 UTC. */
export type Time = string;
export type Executor = "subagent-driven-development" | "executing-plans";

type Asked = {
	name: string;
	source: string; // the file that asks for it
	at: ("plan" | "end")[]; // before every merge, or once at the end of the run
	paths: string[]; // run only when the diff touches one of them; [] = always
};
export type CommandCheck = Asked & {
	command: string;
	fresh: boolean; // its result must not be reused
	timeout_min: number;
};
export type PromptCheck = Asked & { prompt: string }; // runs as a step session of its own
export type Check = CommandCheck | PromptCheck;
export type CheckResult = {
	check: string; // Check.name
	command?: string; // the one that ran: the setup can have another one by now. Left out for a prompt check, and when the checks could not be done
	ok: boolean; // false after a timeout too
	timed_out: boolean;
	ending: string; // of a command: "exit 127", "stopped after 60 minutes", "did not start: …"; "exit 0" for a green result that is used again. "" for a prompt check, and when the checks could not be done
	log: string; // path of its output; "" for a prompt check
	step?: string; // the step that did a prompt check
	not_checked?: string[]; // what it could not check
};
export type Setup = {
	install_command: string | null;
	checks: Check[];
	env: Record<string, string>; // for every session and check
	lane_env: Record<string, string>[]; // added per lane; at least one object, default [{}]
	max_lanes?: number | null; // null or omitted: unbounded when lane_env is [{}], else lane_env.length
	pi_flags: string[]; // extra flags for every step session
};

/** Whether lane_env defines distinct per-lane resource slots rather than the empty default [{}]. */
export function hasLaneSlots(lane_env: Setup["lane_env"]): boolean {
	return lane_env.length > 1 || (lane_env.length === 1 && Object.keys(lane_env[0]).length > 0);
}

/** Maximum concurrent lanes allowed by setup; null means unbounded. */
export function maxLanes(setup: Setup | null): number | null {
	if (!setup) return 1;
	if (setup.max_lanes !== undefined && setup.max_lanes !== null) return setup.max_lanes;
	return hasLaneSlots(setup.lane_env) ? setup.lane_env.length : null;
}

/** Whether more than one plan may run concurrently. */
export function allowsParallel(state: RunState): boolean {
	return maxLanes(state.setup) !== 1;
}

export type StepKind = "plan" | "execute" | "sync" | "review" | "fix" | "repair" | "check" | "audit";
export type Filed = { text: string; category: string; blocking: boolean };
export type StepReport = {
	step: string;
	status: "done" | "blocked" | "failed" | "stop";
	summary: string;
	commits: string[];
	decisions: string[];
	manual_checks: string[]; // left to the owner
	notes: string;
	stop?: { words: string; evidence: string; in_spec: boolean }; // status stop; words: the stop point as the spec puts it
	plan_path?: string; // plan
	recommended_executor?: Executor; // plan
	recommended_executor_reason?: string; // plan
	findings?: Filed[]; // every kind but an audit; a review and a check say [] when they found nothing
	answers?: ({ id: string } & FindingAnswer)[]; // fix, repair; id: Finding.id
	rechecked?: { id: string; holds: boolean; why: string }[]; // a review from round 2 on
	head?: string; // a review: the commit it reviewed. Code adds it
	not_checked?: string[]; // check
	evidence?: string[]; // check: files in the run's folder
	audit_file?: string; // audit
	gaps?: string[]; // audit
};
export type Step = {
	name: string;
	kind: StepKind;
	round: number | null; // of a review, a fix or an audit; of a check: its number in the plan, or at the end the round's g; of a delivery's step: its d
	check: string | null; // Check.name, for kind check
	session_id: string;
	handle: string | null; // its tmux window or Rex tab; null until it is open
	started: Time;
	opened: Time; // the last start or reopening of its session
	ended: Time | null;
	launch_failures: number; // in a row
	reopened: number; // how often its session was opened again
	report: StepReport | null;
	ruling: string | null; // the owner's, on what this step stopped for
	problem?: string; // kind repair: the problem it works on
};
export type FindingAnswer = {
	result: "fixed" | "rejected" | "deferred";
	detail: string; // the commit or the reason
};
export type Finding = {
	id: string; // F1, F2, ... within the plan
	by: string; // the step that filed it
	text: string;
	category: string;
	blocking: boolean;
	answer: (FindingAnswer & { by: string }) | null; // null: open. by: the step
	rechecked: { by: string; holds: boolean; why: string } | null; // of its last answer. by: a review, or its check, which passes now; holds false: it is open again
};
export type CheckRun = {
	stage: "start" | "merge" | "end" | "main"; // before the plan's first step or its merge, at the end of the run, or before the merge into the main branch
	results: CheckResult[];
	prompts: string[]; // the prompt checks this run needs, by name
	compared: { check: string; new_reason: boolean; why: string }[]; // red now and red in the baseline
	after: string | null; // the last step of its plan, round or delivery when the checks ran
	changes: number; // how many changes the setup had when the checks were begun: what a later one brought is not in them
	left_out?: { check: string; paths: string[] }[]; // the checks that the host left out, because the diff touched none of these paths
	commit?: string; // what was checked, and nothing else may be merged
	not_done?: string; // why the checks could not be done at all; of a plan every result is red then, and at the end there may be none
};
export type Plan = {
	n: number;
	slug: string;
	kind: "split" | "gap" | "feedback";
	scope: string;
	depends_on: number[];
	paths: string[]; // what it will write; [] = unknown
	stop_point: string | null; // the spec's words for the stop point that ends this plan
	carried_over: string[]; // left over from earlier plans
	status: "pending" | "running" | "merged" | "blocked" | "skipped";
	why: { by: "step" | "checks" | "start" | "merge" | "stop" | "dependency" | "halt"; reason: string } | null; // blocked or skipped
	lane: number | null;
	branch: string | null;
	worktree: string | null;
	plan_path: string | null;
	executor: Executor | null;
	steps: Step[];
	findings: Finding[];
	unresolved_blocking: string[]; // ids, set at the merge: blocking, not fixed, and no recheck accepts the answer
	check_runs: CheckRun[];
	// stayed: its worktree or branch, and why. The clean-up after the merge into the main branch tries again
	merged: { commit: string; at: Time; leaked_plan_files: string[]; stayed: string | null } | null;
	stop_met: boolean | null; // null: its stop point is not checked yet, or it has none. true after a ruling on it, too
	revision: "none" | "due" | "done"; // of the later plans, after this one merged
};
/** One round at the end of the run: the audit, and the checks for the end after it. */
export type Audit = {
	g: number;
	commit: string; // the integration branch when its last audit step started
	every_check?: true; // that commit is no plan's merge, so the checks for plans did not see it: they run at the end too
	steps: Step[]; // of the audit, repeated when it did not finish or the owner ruled on its stop; then the sessions of the end checks
	file: string | null;
	gaps: string[] | null; // null until the audit finished
	checks: CheckRun | null; // of the end checks; null while they have not run, or when there are none
	closed: boolean; // nothing of this round is left to do
	overtaken?: true; // the integration branch moved since: a new round looks at everything again
	gap_plan: number | null; // the plan that closes the gaps, and the red end checks
	incomplete: boolean; // the audit did not finish, also not when repeated
	checked_stops: string[]; // its steps whose stop was no stop point
};
/** One order to merge the finished run into the main branch. */
export type Delivery = {
	d: number;
	target?: string; // local branch to merge into; defaults to run.main_branch
	moved: boolean | null; // the main branch had commits that this run lacked; null: not synced yet, or not since its session
	conflict: string | null; // git could not sync by itself
	steps: Step[]; // main<d>-sync, main<d>-check<k>; plan null
	checks: CheckRun | null;
	result: { commit: string; at: Time; stayed: string[] } | { refused: string } | null; // stayed: worktrees and branches, and why
};

/** The branch a delivery merges into: its own target, or the run's base branch. */
export function deliveryTarget(run: Pick<RunInfo, "main_branch">, delivery?: Pick<Delivery, "target"> | null): string {
	return delivery?.target || run.main_branch;
}
export type Question = {
	id: string;
	step: string;
	text: string;
	asked: Time;
	answer: string | null;
	delivered: boolean; // the step can read the answer
};
export type Choice = { choice: string; reason: string; alternatives: string[] };
export type Resolve = "again" | "repair" | "accept" | "drop" | "halt";
/** note: with `again` or `repair` for a step, for the step that is done again. instructions: with `repair`. */
export type Resolution = { do: Resolve; why: string; at: Time; note?: string; instructions?: string };
export type Problem = {
	id: string; // P1, P2, …
	at: Time;
	plan: number | null; // null: before the first plan
	kind: "baseline" | "start" | "checks" | "merge" | "step";
	step: string | null; // kind step: the step it is about
	what: string;
	resolution: Resolution | null; // null: open
	reopens?: string; // the id of the problem that ended in `halt` or `drop`, and that a ruling opened again as this one
};
/**
 * problem: whose answer brought it; null: the owner's word. patch: only what differs from the setup before. was: the checks
 * that it replaced, as they were. ended: the open problems that the owner's change ended, by id, because the baseline or the
 * checks of their plan run again with it (`endsProblem`).
 */
export type SetupChange = { at: Time; problem: string | null; why: string; patch: SetupPatch; was: Check[]; ended?: string[] };
export type Halt = {
	why: "stop_point" | "setup" | "split" | "problem";
	plan: number | null; // null for a stop point too, when an audit or an end check met it
	words: string | null; // the stop point's; also null when a step stopped without naming it
	evidence: string;
	at: Time;
};
export type OpenDecision = {
	decision: Decision;
	turn: boolean; // the model is working on it now
	missed: number; // turns that ended without an answer
	refused: number; // answers that could not be applied
	errored?: true; // its last turn ended with an error: asked again after a turn of this session that ends without one, or when a host starts
};

export type RunInfo = {
	slug: string; // also the integration branch
	spec: string;
	references: { path: string; about: string }[];
	notes: string[]; // decided in the owner's conversation and not in the spec
	language: string; // of the report
	owner_session: string | null; // the session file of the owner's conversation
	trust: boolean; // open sessions with the project trusted
	main_checkout: string;
	main_branch: string;
	integration_worktree: string;
	base_commit: string; // the integration branch when the run started
	mux: "tmux" | "rex";
	model: string;
	thinking: string;
	started: Time;
};
export type RunState = RunInfo & {
	version: 2;
	setup: Setup | null; // as it is now
	setup_changes: SetupChange[]; // since it was settled
	baseline: { results: CheckResult[]; at: Time } | null;
	head: string; // the integration branch after the last plan merged
	tip?: string; // the same branch at the end of the run, once someone committed there after that merge
	plans: Plan[];
	integrating: number | null; // the plan that holds the steps from sync to merge
	audits: Audit[];
	deliveries: Delivery[]; // the last one counts
	gap_plans_left: number; // since the start, or since the owner's last ruling or feedback
	// intended and not finished; a running step stays here until its report. changes: of a `verify`, see `CheckRun`
	doing: { work: Work; since: Time; changes?: number }[];
	decision: OpenDecision | null; // the one the model was asked for
	questions: Question[];
	choices: Choice[]; // made for the owner
	warnings: string[]; // for the owner to read in the report
	problems: Problem[];
	halt: Halt | null;
	// The model's share of the report. text: its first lines, null when it wrote none. owner_tasks: what is left to the owner, in
	// short; without it the report has what the steps wrote. key_choices: curated choices for the report; without it all choices show
	opening: { text: string | null; labels?: Record<string, string>; owner_tasks?: string[]; key_choices?: Choice[] } | null;
	ended: Time | null;
	resumed: { ended: Time; at: Time; by: "ruling" | "feedback" | "merge"; text: string }[]; // what the owner ordered after a report; text: "" for a merge
};

export function newRun(info: RunInfo): RunState {
	return {
		...info,
		version: 2,
		setup: null,
		setup_changes: [],
		baseline: null,
		head: info.base_commit,
		plans: [],
		integrating: null,
		audits: [],
		deliveries: [],
		gap_plans_left: MAX_GAP_PLANS,
		doing: [],
		decision: null,
		questions: [],
		choices: [],
		warnings: [],
		problems: [],
		halt: null,
		opening: null,
		ended: null,
		resumed: [],
	};
}
