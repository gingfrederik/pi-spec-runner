/** Whether a plan's checks let it go on. A check that was red before the run does not count against it. */
import { block } from "./plans.ts";
import type { CheckRun, Plan, RunState } from "./state.ts";

export function lastRun(plan: Plan): CheckRun | null {
	return plan.check_runs.at(-1) ?? null;
}

/**
 * `failing`: red, and green or unknown in the baseline, or red there for another reason.
 * `undecided`: red here and in the baseline, and nobody compared the two yet.
 */
export function verdict(state: RunState, run: CheckRun): { green: boolean; failing: string[]; undecided: string[] } {
	const failing: string[] = [];
	const undecided: string[] = [];
	for (const { check } of run.results.filter((r) => !r.ok)) {
		const redBefore = state.baseline?.results.some((r) => r.check === check && !r.ok);
		const compared = run.compared.find((c) => c.check === check);
		if (!redBefore || compared?.new_reason) failing.push(check);
		else if (!compared) undecided.push(check);
	}
	return { green: !failing.length && !undecided.length, failing, undecided };
}

export function hasRedfix(plan: Plan): boolean {
	return plan.steps.some((step) => step.kind === "redfix");
}

/** Changes `s`: blocks a plan whose last checks are red when no redfix can follow. */
export function blockWhenRed(s: RunState, plan: Plan): void {
	const run = lastRun(plan);
	if (!run) return;
	const { green, failing, undecided } = verdict(s, run);
	if (green || undecided.length) return;
	if (run.stage === "start") block(s, plan, "checks", `red before its first step: ${failing.join(", ")}`);
	else if (hasRedfix(plan)) block(s, plan, "checks", `still red after redfix: ${failing.join(", ")}`);
}
