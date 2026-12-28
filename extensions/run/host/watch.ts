/** What to do about a step's session: leave it, open it again, or give the step up. */
import type { StepState } from "../step/session.ts";
import { isOutage } from "./outage.ts";

export const MAX_REOPENED = 2;
const MIN_MS = 60_000;
const QUIET_MS = 30 * MIN_MS;
const WORKING_QUIET_MS = 30 * MIN_MS;
const OUTAGE_MS = 8 * 24 * 60 * MIN_MS; // longer than the window of a weekly limit

export type Sleep = { from: number; to: number };

/** Elapsed ms in [from, now] excluding the union of sleep intervals. */
export function awakeElapsed(from: number, now: number, sleeps: readonly Sleep[] = []): number {
	if (now <= from) return 0;
	const clipped = sleeps
		.map(({ from: s, to: e }) => [Math.max(s, from), Math.min(e, now)] as const)
		.filter(([s, e]) => e > s)
		.sort(([a], [b]) => a - b);
	let slept = 0;
	let end = from;
	for (const [s, e] of clipped) {
		if (s > end) {
			slept += e - s;
			end = e;
		} else if (e > end) {
			slept += e - end;
			end = e;
		}
	}
	return Math.max(0, now - from - slept);
}

export type Seen = {
	now: number; // ms, as all times here
	sleeps?: readonly Sleep[]; // intervals when the computer slept or no host looked
	started: number; // Step.started
	opened: number; // Step.opened
	reopened: number; // Step.reopened
	runs: boolean; // its pi runs in an open window
	paused: boolean; // auto-resume waits to continue it
	subagents: number; // alive
	written: number; // when the session's file or its subagents' files last changed
	state: StepState | null;
};

/** counts: the reopening is one of the MAX_REOPENED. */
export type Care = { do: "wait" } | { do: "reopen"; counts: boolean; why: string } | { do: "give_up"; why: string };

export function careOf(seen: Seen): Care {
	const why = troubleOf(seen);
	if (why === null) return { do: "wait" };
	const { now, started, opened, reopened, state } = seen;
	// An error from before it was opened says nothing about this time: its pi can hang before it loads our extension.
	const heard = state !== null && Date.parse(state.at) >= opened;
	if (heard && state.error && isOutage(state.error) && now - opened >= QUIET_MS) {
		// Up to the last try, not up to now: while nobody tries, as when the computer sleeps, nothing shows that it lasts.
		const lasted = Date.parse(state.at) - (state.answered ? Date.parse(state.answered) : started);
		if (lasted >= OUTAGE_MS) return { do: "give_up", why: `${why}, and the model has not answered for 8 days: ${state.error}` };
		return { do: "reopen", counts: false, why: `${why}: ${state.error}` };
	}
	if (reopened >= MAX_REOPENED) return { do: "give_up", why: `${why}, after ${MAX_REOPENED} reopenings` };
	return { do: "reopen", counts: true, why };
}

/** Null: the session is fine, or somebody else will continue it. */
function troubleOf({ now, sleeps, opened, runs, paused, subagents, written, state }: Seen): string | null {
	if (!runs) return "its process is gone";
	if (paused) return null;
	const working = subagents > 0 || (state?.tools.length ?? 0) > 0;
	const last = Math.max(opened, state ? Date.parse(state.at) : 0, working ? written : 0);
	const limit = working ? WORKING_QUIET_MS : QUIET_MS;
	return awakeElapsed(last, now, sleeps) < limit ? null : `nothing happened in it for ${limit / MIN_MS} minutes`;
}
