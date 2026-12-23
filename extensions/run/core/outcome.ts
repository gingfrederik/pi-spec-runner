/** When a run is over. */
import { revisionIsDue, stopIsOpen } from "./plans.ts";
import type { RunState } from "./state.ts";

export const MAX_AUDITS = 3;

/** Every plan has ended, and nothing after a merge is still open. */
export function plansDone(state: RunState): boolean {
	const ended = state.plans.every((p) => p.status !== "pending" && p.status !== "running");
	return state.plans.length > 0 && ended && !state.plans.some((p) => stopIsOpen(p) || revisionIsDue(p));
}

/** The last audit found nothing, could not finish, or is the last one allowed. */
export function auditsDone(state: RunState): boolean {
	const last = state.audits.at(-1);
	if (!last?.gaps) return last?.incomplete ?? false;
	return !last.gaps.length || last.g >= MAX_AUDITS;
}

/** Only the report is left to do. */
export function runOver(state: RunState): boolean {
	if (state.doing.some(({ work }) => work.do !== "write_report")) return false;
	return state.halt !== null || (plansDone(state) && auditsDone(state));
}
