/** Which judgement the model has to make now. */
import type { Decision, Facts, Talk } from "./protocol.ts";
import type { RunState } from "./state.ts";

/** Every open judgement, the most urgent first. */
export function dueDecisions(state: RunState): Decision[] {
	const due: Decision[] = [];
	if (!state.setup) due.push({ kind: "setup" });
	if (state.baseline && !state.plans.length) due.push({ kind: "split" });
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
