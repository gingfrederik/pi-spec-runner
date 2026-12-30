/** What an event means for the state. The only place that changes it. */
import { deliver, feedBack, openDelivery, orderProblems, refuse, refuseWhenRed, rule, takeConflict } from "./after.ts";
import { setupPatchProblems } from "./answers.ts";
import { allCommands, mayCheckAgain, problemWhenRed, redLines } from "./checks.ts";
import { isDue, sameDecision } from "./decisions.ts";
import { closeRound } from "./end.ts";
import { tipCounts } from "./outcome.ts";
import {
	changePlans, didNotOpen, endPlansOfHalt, finalCommit, isDoing, isTail, planOf, stepOf, unresolvedBlocking, workKey,
} from "./plans.ts";
import { addProblem } from "./problems.ts";
import type { Launch, RunEvent, Work } from "./protocol.ts";
import { takeReport } from "./reports.ts";
import { settle } from "./settle.ts";
import { changeSetup } from "./setup.ts";
import type { Audit, CheckRun, RunState, Step, Time } from "./state.ts";

/** What the owner orders after the end. */
const ORDERS: RunEvent["type"][] = ["ruled", "fed_back", "ordered"];

/** Returns `state` itself when the event changes nothing, for example because it came twice. */
export function apply(state: RunState, event: RunEvent): RunState {
	if (state.ended && !ORDERS.includes(event.type)) return state;
	const s = structuredClone(state);
	// As JSON, because the state keeps parts of the event: it must not share them, nor hold an `undefined`.
	if (!change(s, JSON.parse(JSON.stringify(event)))) return state;
	endPlansOfHalt(s);
	closeRound(s);
	refuseWhenRed(s);
	if (s.decision && !isDue(s, s.decision.decision)) s.decision = null;
	return s;
}

/** Changes `s`, or returns false. A result counts only while its work is in `doing`. */
function change(s: RunState, e: RunEvent): boolean {
	switch (e.type) {
		case "intended":
			return intend(s, e.work, e.session_id, e.at);

		case "baseline_done": {
			if (!finished(s, "baseline")) return false;
			s.baseline = { results: e.results, at: e.at };
			const red = e.results.filter((r) => !r.ok).map((r) => r.check);
			if (red.length) {
				const what = [`red in the baseline: ${red.join(", ")}`, ...redLines(s.setup!, e.results)].join("\n");
				addProblem(s, { plan: null, kind: "baseline", step: null, what }, e.at);
			}
			return true;
		}

		case "baseline_failed":
			if (!finished(s, "baseline")) return false;
			addProblem(s, { plan: null, kind: "baseline", step: null, what: e.reason }, e.at);
			return true;

		case "plan_started":
			if (!finished(s, `start_plan ${e.plan}`)) return false;
			Object.assign(planOf(s, e.plan), { branch: e.branch, worktree: e.worktree });
			return true;

		case "start_failed":
			if (!finished(s, `start_plan ${e.plan}`)) return false;
			addProblem(s, { plan: e.plan, kind: "start", step: null, what: e.reason }, e.at); // it keeps its lane
			return true;

		case "checked": {
			const begun = s.doing.find(({ work }) => work.do === "verify" && work.plan === e.plan);
			if (!begun || !finished(s, workKey(begun.work))) return false;
			const { work, changes = 0 } = begun;
			const { results, prompts } = e;
			const checked = (stage: CheckRun["stage"], steps: Step[]): CheckRun => ({
				stage, results, prompts, compared: [], after: steps.at(-1)?.name ?? null, changes,
				...(e.left_out?.length ? { left_out: e.left_out } : {}),
				...(e.commit !== undefined && { commit: e.commit }), ...(e.not_done !== undefined && { not_done: e.not_done }),
			});
			if ("stage" in work) {
				const plan = planOf(s, work.plan);
				plan.check_runs.push(checked(work.stage, plan.steps));
				problemWhenRed(s, plan, e.at);
			}
			if (work.plan === "end") {
				const round = s.audits.at(-1)!;
				round.checks = checked("end", round.steps);
			}
			if (work.plan === "main") {
				const delivery = openDelivery(s)!;
				delivery.checks = checked("main", delivery.steps);
			}
			return true;
		}

		case "launched": {
			const step = isDoing(s, e.step) ? stepOf(s, e.step)?.step : null;
			if (!step || step.handle === e.handle) return false;
			step.handle = e.handle;
			step.launch_failures = 0;
			return true;
		}

		case "launch_failed": {
			const step = stepOf(s, e.step)?.step;
			if (!step || !finished(s, e.step)) return false;
			// Nobody needs the session of a check that is a command now: the checks run again in its place, and that is no failure.
			if (step.kind === "check" && allCommands(s.setup!).some((c) => c.name === step.check)) return true;
			step.launch_failures++;
			if (didNotOpen(step))
				takeReport(s, e.step, {
					step: e.step, status: "failed", summary: e.reason, commits: [], decisions: [], manual_checks: [], notes: "",
				}, e.at);
			return true;
		}

		case "reported":
			if (!finished(s, e.step)) return false;
			takeReport(s, e.step, e.report, e.at);
			return true;

		case "merged":
			if (!finished(s, `merge ${e.plan}`)) return false;
			Object.assign(planOf(s, e.plan), {
				status: "merged",
				merged: { commit: e.commit, at: e.at, leaked_plan_files: e.leaked_plan_files, stayed: e.stayed },
				revision: s.plans.some((p) => p.status === "pending") ? "due" : "none",
				unresolved_blocking: unresolvedBlocking(planOf(s, e.plan)),
			});
			s.head = e.commit;
			delete s.tip;
			s.integrating = null;
			return true;

		case "merge_failed":
			if (!finished(s, `merge ${e.plan}`)) return false;
			if (e.stale && mayCheckAgain(s, planOf(s, e.plan))) return true; // the checks come first
			addProblem(s, { plan: e.plan, kind: "merge", step: null, what: e.reason }, e.at);
			return true;

		case "tip_moved":
			if (!tipCounts(s) || e.commit === finalCommit(s)) return false;
			s.tip = e.commit;
			s.opening = null; // it was about another commit
			return true;

		case "report_written":
			if (!finished(s, "write_report")) return false;
			s.ended = e.at;
			return true;

		case "asked": {
			const { id, step, text } = e;
			if (!isDoing(s, step) || s.questions.some((q) => q.id === id)) return false;
			s.questions.push({ id, step, text, asked: e.at, answer: null, delivered: false });
			return true;
		}

		case "answer_written": {
			const question = s.questions.find((q) => q.id === e.question);
			if (!question || question.answer === null || question.delivered) return false;
			question.delivered = true;
			return true;
		}

		case "asked_model": {
			const due = s.decision ? sameDecision(s.decision.decision, e.decision) : isDue(s, e.decision);
			if (!due || s.decision?.turn) return false;
			s.decision ??= { decision: e.decision, turn: true, missed: 0, refused: 0 };
			s.decision.turn = true;
			delete s.decision.errored;
			return true;
		}

		case "turn_ended": {
			const open = s.decision;
			if (!open?.turn || !sameDecision(open.decision, e.decision)) return false;
			open.turn = false;
			if (e.ending === "error") open.errored = true;
			if (e.ending === "no_call" || e.ending === "other") open.missed++;
			return true;
		}

		case "turn_ok":
			if (!s.decision?.errored) return false;
			delete s.decision.errored;
			return true;

		case "call_refused":
			if (!s.decision || !sameDecision(s.decision.decision, e.decision)) return false;
			s.decision.refused++;
			return true;

		case "decided":
			if (!isDue(s, e.decision)) return false;
			settle(s, e.decision, e.answer, e.at);
			return true;

		case "fell_back":
			if (!isDue(s, e.decision)) return false;
			settle(s, e.decision, null, e.at);
			return true;

		case "noted":
			if (setupPatchProblems(s, e.setup).length) return false;
			s.notes.push(...e.notes);
			s.choices.push(...e.choices);
			changePlans(s, e.changes);
			if (e.setup) changeSetup(s, e.setup, { problem: null, why: e.notes.join(" ") }, e.at);
			return true;

		case "warned":
			if (s.warnings.includes(e.text)) return false;
			s.warnings.push(e.text);
			return true;

		case "ruled":
			if (orderProblems(s, { do: "rule", ruling: e.ruling, setup: e.setup }).length) return false;
			s.choices.push(...e.choices);
			rule(s, e.ruling, e.at);
			if (e.setup) changeSetup(s, e.setup, { problem: null, why: e.ruling }, e.at);
			return true;

		case "fed_back":
			if (orderProblems(s, { do: "feedback", scope: e.scope, paths: e.paths }).length) return false;
			s.choices.push(...e.choices);
			feedBack(s, e.scope, e.paths, e.at);
			return true;

		case "ordered":
			if (orderProblems(s, { do: "integrate", ...(e.target !== undefined && { target_branch: e.target }) }).length) return false;
			deliver(s, e.at, e.target);
			return true;

		case "synced":
			if (!finished(s, "sync_main")) return false;
			openDelivery(s)!.moved = e.moved;
			return true;

		case "sync_conflict":
			if (!finished(s, "sync_main")) return false;
			takeConflict(openDelivery(s)!, e.reason);
			return true;

		case "delivered":
			if (!finished(s, "merge_main")) return false;
			openDelivery(s)!.result = { commit: e.commit, at: e.at, stayed: e.stayed };
			return true;

		case "refused":
			if (!["sync_main", "verify main", "merge_main"].some((key) => finished(s, key))) return false;
			refuse(openDelivery(s)!, e.reason);
			return true;

		case "reopening": {
			const step = isDoing(s, e.step) ? stepOf(s, e.step)?.step : null;
			if (!step) return false;
			Object.assign(step, { handle: null, opened: e.at });
			step.reopened++;
			return true;
		}
	}
}

/** Takes work out of `doing`; false when it is not there. */
function finished(s: RunState, key: string): boolean {
	const at = s.doing.findIndex((d) => workKey(d.work) === key);
	if (at < 0) return false;
	s.doing.splice(at, 1);
	return true;
}

function intend(s: RunState, work: Work, session_id: string | null, at: Time): boolean {
	if (isDoing(s, workKey(work))) return false;
	// The host reads the setup when it does the work, so what a change brings before that can be in the checks: `outdatedIn` looks at what ran.
	s.doing.push({ work, since: at, ...(work.do === "verify" && { changes: s.setup_changes.length }) });
	if (work.do === "start_plan") Object.assign(planOf(s, work.plan), { status: "running", lane: work.lane });
	if (work.do === "launch") openStep(s, work, session_id ?? "", at);
	if (isTail(work) && "plan" in work && typeof work.plan === "number") s.integrating = work.plan;
	return true;
}

/** Adds the step's record, or renews it when the step is launched again. */
function openStep(s: RunState, { step: name, kind, plan, round, check, problem }: Launch, session_id: string, at: Time): void {
	if (kind === "audit") lookAtTip(s, auditOf(s, round ?? 1));
	const old = stepOf(s, name)?.step;
	const fresh = { started: at, ended: null, launch_failures: 0, reopened: 0, report: null, ruling: null };
	if (old) return void Object.assign(old, old.ended ? fresh : {}, { session_id, opened: at, handle: null });
	const { steps } = plan === null ? (openDelivery(s) ?? auditOf(s, round ?? 1)) : planOf(s, plan);
	steps.push({ name, kind, round, check: check ?? null, session_id, handle: null, opened: at, ...fresh, ...(problem && { problem }) });
}

/** Changes `audit`: its next step looks at what is there now. */
function lookAtTip(s: RunState, audit: Audit): void {
	audit.commit = finalCommit(s);
	if (audit.commit === s.head) delete audit.every_check;
	else audit.every_check = true;
}

/** The record of audit `g`, added when it is new. */
function auditOf(s: RunState, g: number): Audit {
	const old = s.audits.find((a) => a.g === g);
	if (old) return old;
	const audit: Audit = {
		g, commit: s.head, steps: [], file: null, gaps: null, checks: null, closed: false, gap_plan: null, incomplete: false, checked_stops: [],
	};
	s.audits.push(audit);
	return audit;
}
