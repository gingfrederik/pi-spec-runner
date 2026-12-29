/** What to do about a step's session: leave it, open it again, or give the step up. */
import type { StepState } from "../step/session.ts";

export const MAX_REOPENED = 2;
const MIN_MS = 60_000;
const QUIET_MS = 30 * MIN_MS;
const WORKING_QUIET_MS = 30 * MIN_MS;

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
	opened: number; // Step.opened
	reopened: number; // Step.reopened
	runs: boolean; // its pi runs in an open window
	paused: boolean; // auto-resume waits to continue it
	subagents: number; // alive
	written: number; // when the session's file or its subagents' files last changed
	state: StepState | null;
};

export type Care = { do: "wait" } | { do: "reopen"; why: string } | { do: "give_up"; why: string };

export function careOf(seen: Seen): Care {
	const why = troubleOf(seen);
	if (why === null) return { do: "wait" };
	const { opened, reopened, state } = seen;
	// An error from before it was opened says nothing about this time: its pi can hang before it loads our extension.
	const heard = state !== null && Date.parse(state.at) >= opened;
	// Whatever the error says: the reason carries it to the orchestrator, which can read that a limit is spent.
	const error = heard && state.error ? `; its last response was an error: ${state.error}` : "";
	if (reopened >= MAX_REOPENED) return { do: "give_up", why: `${why}, after ${MAX_REOPENED} reopenings${error}` };
	return { do: "reopen", why: `${why}${error}` };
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
