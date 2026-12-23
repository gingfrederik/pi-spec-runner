/** Which judgement the model has to make now. */
import { lastRun, verdict } from "./checks.ts";
import { runOver } from "./outcome.ts";
import { revisionIsDue, stopIsOpen } from "./plans.ts";
import type { Decision, Facts, Talk } from "./protocol.ts";
import type { RunState } from "./state.ts";

/** Every open judgement, the most urgent first. */
export function dueDecisions(state: RunState): Decision[] {
	const due: Decision[] = [];
	if (runOver(state) && !state.opening) return [{ kind: "finish" }];
	if (!state.setup) due.push({ kind: "setup" });
	if (state.baseline && !state.plans.length) due.push({ kind: "split" });
	if (state.halt) return due;
	for (const plan of state.plans.filter(stopIsOpen)) due.push({ kind: "stop_check", plan: plan.n });
	for (const plan of state.plans.filter((p) => p.status === "running")) {
		const run = lastRun(plan);
		for (const check of run ? verdict(state, run).undecided : [])
			due.push({ kind: "compare", plan: plan.n, run: plan.check_runs.length, check });
	}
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

/** What to do about the open decision, or else about the first due one. */
export function talk(state: RunState, _facts: Facts): Talk | null {
	const open = state.decision;
	const decision = open?.decision ?? dueDecisions(state)[0];
	if (!decision || open?.turn) return null;
	return { do: "ask_model", decision, reminder: 0 };
}
