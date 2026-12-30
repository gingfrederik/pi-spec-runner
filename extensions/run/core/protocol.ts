/** What `decide` takes and returns, and what `apply` takes. Types only. */
import type { CheckResult, CheckRun, Choice, Plan, Resolve, Setup, StepKind, StepReport, Time } from "./state.ts";

/** What a check run belongs to: a plan, the end of the run, or the merge into the main branch. */
export type At = number | "end" | "main";

type LeftOut = NonNullable<CheckRun["left_out"]>[number];

/** What the host looks up before it calls `decide`. */
export type Facts = {
	behind: number[]; // running plans whose branch lacks the integration branch's head
	stale: At[]; // running plans, and the end of the run, whose worktree is no longer what their last checks saw
	turn_quiet_min: number | null; // minutes without an event in the running decision turn
	owner_present: boolean; // the owner is typing or talking to the orchestrator
};

export type Launch = { do: "launch"; step: string; kind: StepKind; plan: number | null; round: number | null; check?: string; problem?: string };
/** Work with an effect. The host records it with `intended`, does it, and sends the result. */
export type Work =
	| { do: "baseline" }
	| { do: "start_plan"; plan: number; lane: number } // worktree, upstream, install unless warm
	| { do: "verify"; plan: number; stage: "start" | "merge" }
	| { do: "verify"; plan: "end" | "main" }
	| Launch
	| { do: "merge"; plan: number }
	| { do: "sync_main" } // merge the main branch into the integration branch
	| { do: "merge_main" }
	| { do: "write_report" };

/** A judgement the model makes. */
export type Decision =
	| { kind: "setup" }
	| { kind: "split" }
	| { kind: "answer"; question: string } // question: its id
	| { kind: "stop_check"; plan: number | null } // null: what the last step at the end of the run stopped for
	| { kind: "compare"; plan: At; run: number; check: string } // run: the length of the plan's check_runs, the audit's g, or the delivery's d
	| { kind: "problem"; id: string } // id: Problem.id
	| { kind: "revise"; plan: number } // plan: the one that merged
	| { kind: "finish" };
export type Talk =
	| { do: "ask_model"; decision: Decision; reminder: number } // reminder: 0 the first time
	| { do: "abort_turn"; decision: Decision }
	| { do: "fall_back"; decision: Decision };
export type Action = Work | Talk | { do: "write_answer"; question: string };

export type PlanDraft = Pick<Plan, "slug" | "scope" | "depends_on" | "paths" | "stop_point">;
/** Changes of the variables in the setup: a string sets one, null deletes it. */
export type EnvPatch = Record<string, string | null>;
/** Replaces the given fields of plan n and adds `carry` to its `carried_over`. */
export type PlanChange = { n: number; carry: string[] } & Partial<Omit<PlanDraft, "slug">>;
/** Either a command or a prompt. A blank one counts as left out, and `newCheck` fills in the rest. */
export type CheckDraft = {
	name: string;
	source: string;
	command?: string;
	prompt?: string;
	at?: ("plan" | "end")[];
	paths?: string[];
	fresh?: boolean;
	timeout_min?: number;
};
/** A change of the setup during the run. A field that is left out stays as it is. */
export type SetupPatch = {
	install_command?: string | null;
	env?: EnvPatch;
	checks?: CheckDraft[]; // by name: replaces or adds. No check is removed during a run
	max_lanes?: number | null;
	pi_flags?: string[];
};
export type Answer =
	| { kind: "setup"; setup: Omit<Setup, "checks"> & { checks: CheckDraft[] }; choices: Choice[] }
	| { kind: "split"; plans: PlanDraft[]; choices: Choice[] } // numbered from 1 in this order
	| { kind: "revise"; changes: PlanChange[]; choices: Choice[] }
	| { kind: "answer"; text: string; choices: Choice[] }
	| { kind: "compare"; new_reason: boolean; why: string }
	| { kind: "stop_check"; met: boolean; evidence: string }
	| { kind: "problem"; do: Resolve; why: string; note?: string; instructions?: string; setup?: SetupPatch }
	| {
			kind: "finish";
			opening: string;
			labels?: Record<string, string>; // the report's own words in the owner's language
			owner_tasks?: { text: string; from: number[] }[]; // from: the numbers of the `ownerItems` that it stands for, from 1
			no_tasks?: { item: number; why: string }[]; // the items that are no work for the owner
			key_choices?: { choice: string; reason: string; alternatives?: string[]; from: number[] }[]; // curated from `choiceItems`, 1-based
	  };

/** How a turn ended that brought no answer. */
export type TurnEnding = "no_call" | "error" | "other" | "restart";
export type RunEvent = { at: Time } & (
	| { type: "intended"; work: Work; session_id: string | null } // session_id: for a launch
	| { type: "baseline_done"; results: CheckResult[] }
	| { type: "baseline_failed"; reason: string }
	| { type: "plan_started"; plan: number; branch: string; worktree: string }
	| { type: "start_failed"; plan: number; reason: string; leftover: boolean } // leftover: the branch has commits
	// results: of every command that applies, a reused green one too; none of a check whose paths the diff does not touch.
	// prompts: the prompt checks that apply. left_out: the checks that do not, each with the paths that the diff does not touch.
	// commit: what was checked; not said at the start of a plan. not_done: why nothing could be checked, and then there is no commit
	| { type: "checked"; plan: At; results: CheckResult[]; prompts: string[]; left_out?: LeftOut[]; commit?: string; not_done?: string }
	| { type: "launched"; step: string; handle: string }
	| { type: "launch_failed"; step: string; reason: string }
	| { type: "reported"; step: string; report: StepReport }
	| { type: "merged"; plan: number; commit: string; leaked_plan_files: string[]; stayed: string | null }
	| { type: "merge_failed"; plan: number; reason: string; stale?: true } // stale: nothing was tried, because the plan is no longer what its checks saw
	| { type: "asked"; id: string; step: string; text: string }
	| { type: "answer_written"; question: string }
	| { type: "asked_model"; decision: Decision }
	| { type: "turn_ended"; decision: Decision; ending: TurnEnding }
	| { type: "turn_ok" } // a turn of the orchestrator's session ended without an error, or a host started on the run
	| { type: "call_refused"; decision: Decision }
	| { type: "decided"; decision: Decision; answer: Answer }
	| { type: "fell_back"; decision: Decision }
	| { type: "tip_moved"; commit: string } // the integration branch is there now, and no work of the run moved it
	| { type: "report_written" }
	| { type: "noted"; notes: string[]; changes: PlanChange[]; choices: Choice[]; setup?: SetupPatch } // the owner said it during the run
	| { type: "warned"; text: string } // the owner has to read it in the report
	| { type: "ruled"; ruling: string; choices: Choice[]; setup?: SetupPatch } // the owner, after the end, on what halted the run or was dropped
	| { type: "fed_back"; scope: string; paths: string[]; choices: Choice[] } // the owner, after the end
	| { type: "ordered"; target?: string } // the owner, after the end: merge the run into the target (or main) branch
	| { type: "synced"; moved: boolean }
	| { type: "sync_conflict"; reason: string }
	| { type: "delivered"; commit: string; stayed: string[] }
	| { type: "refused"; reason: string; busy?: true } // a work of the delivery that is no step could not be done. `busy`: another git command was in the way
	| { type: "reopening"; step: string; why: string } // its session is about to be opened again
);
