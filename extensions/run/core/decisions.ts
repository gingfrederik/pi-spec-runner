/** Which judgement the model has to make now. */
import { openDelivery } from "./after.ts";
import { lastRun, verdict } from "./checks.ts";
import { runOver } from "./outcome.ts";
import { isDoing, openAuditStop, revisionIsDue, stopIsOpen } from "./plans.ts";
import { isHeld, openProblems } from "./problems.ts";
import type { At, Decision, Facts, Talk } from "./protocol.ts";
import type { CheckRun, RunState, Time } from "./state.ts";

/** Reminders to turns that ended without an answer; after the last one the fallback applies. */
export const MAX_REMINDERS = 2;
/** Answers that could not be applied before the fallback applies. */
export const MAX_REFUSED = 5;
/** Minutes between two tries while the model cannot be reached. */
export const RETRY_MIN = 30;
/** Minutes without an event after which a turn is taken for stuck. */
export const QUIET_MIN = 30;
/** A try that fails this long after the first one brings the fallback. Longer than the window of a weekly usage limit. */
export const OUTAGE_DAYS = 8;

/** Every open judgement, the most urgent first. A question goes first: its step stands still. Then a problem: its plan does. */
export function dueDecisions(state: RunState): Decision[] {
	const due: Decision[] = [];
	const compare = (plan: At, run: number, checks: CheckRun | null) => {
		for (const check of checks ? verdict(state, checks).undecided : []) due.push({ kind: "compare", plan, run, check });
	};
	for (const { id, step, answer } of state.questions)
		if (answer === null && isDoing(state, step)) due.push({ kind: "answer", question: id });
	if (!state.halt) for (const { id } of openProblems(state)) due.push({ kind: "problem", id });
	if (runOver(state) && !state.opening) due.push({ kind: "finish" });
	const delivery = openDelivery(state);
	if (delivery) compare("main", delivery.d, delivery.checks);
	if (state.halt) return due;
	if (!state.setup) due.push({ kind: "setup" });
	if (state.baseline && !state.plans.length && !isHeld(state, null)) due.push({ kind: "split" });
	for (const plan of state.plans.filter((p) => stopIsOpen(state, p))) due.push({ kind: "stop_check", plan: plan.n });
	if (openAuditStop(state)) due.push({ kind: "stop_check", plan: null });
	for (const plan of state.plans.filter((p) => p.status === "running")) compare(plan.n, plan.check_runs.length, lastRun(plan));
	const round = state.audits.at(-1);
	if (round) compare("end", round.g, round.checks);
	for (const plan of state.plans.filter(revisionIsDue)) due.push({ kind: "revise", plan: plan.n });
	return due;
}

export function sameDecision(a: Decision, b: Decision): boolean {
	const key = (d: Decision) => JSON.stringify(Object.entries(d).sort());
	return key(a) === key(b);
}

export function isDue(state: RunState, decision: Decision): boolean {
	return dueDecisions(state).some((d) => sameDecision(d, decision));
}

const minutes = (from: Time, to: Time) => (Date.parse(to) - Date.parse(from)) / 60_000;

/** When to try again after the model could not be reached. */
export function retryAt(at: Time): Time {
	return new Date(Date.parse(at) + RETRY_MIN * 60_000).toISOString();
}

/** What to do about the open decision, or else about the first due one. The open one stays open while it is due. */
export function talk(state: RunState, { now, turn_quiet_min, owner_present }: Facts): Talk | null {
	const { decision: open, outage } = state;
	const decision = open?.decision ?? dueDecisions(state)[0];
	if (!decision) return null;
	if (open && (open.missed > MAX_REMINDERS || open.refused >= MAX_REFUSED)) return { do: "fall_back", decision };
	if (open?.turn) {
		const stuck = turn_quiet_min !== null && turn_quiet_min >= QUIET_MIN && !owner_present;
		return stuck ? { do: "abort_turn", decision } : null;
	}
	// Counted up to the last try, which was RETRY_MIN before `retry_at`: time without one, as when the computer sleeps, shows nothing.
	if (outage && minutes(outage.since, outage.retry_at) - RETRY_MIN >= OUTAGE_DAYS * 24 * 60) return { do: "fall_back", decision };
	if (outage && minutes(outage.retry_at, now) < 0) return null;
	return { do: "ask_model", decision, reminder: open?.missed ?? 0 };
}
