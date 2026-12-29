/**
 * What did not end in a success that code recognises. An open problem holds its plan until the orchestrator says what
 * happens. Functions that take `s` change it.
 */
import { block, haltAt, planOf } from "./plans.ts";
import type { Problem, Resolution, Resolve, RunState, Time } from "./state.ts";

/** How often `again` and `repair` together are taken for one plan and kind. */
export const MAX_TRIES = 3;

export function problemOf(s: RunState, id: string): Problem | undefined {
	return s.problems.find((p) => p.id === id);
}

export function openProblems(s: RunState): Problem[] {
	return s.problems.filter((p) => !p.resolution);
}

/** The last one of this plan; `null`: of the run before its first plan. */
export function lastProblem(s: RunState, plan: number | null): Problem | null {
	return s.problems.findLast((p) => p.plan === plan) ?? null;
}

/** Its last problem is open. */
export function isHeld(s: RunState, plan: number | null): boolean {
	return lastProblem(s, plan)?.resolution === null;
}

/** The last problem of kind step about this step. */
export function aboutStep(s: RunState, step: string): Problem | null {
	return s.problems.findLast((p) => p.kind === "step" && p.step === step) ?? null;
}

export function addProblem(s: RunState, { plan, kind, step, what }: Pick<Problem, "plan" | "kind" | "step" | "what">, at: Time): Problem {
	const problem: Problem = { id: `P${s.problems.length + 1}`, at, plan, kind, step, what, resolution: null };
	s.problems.push(problem);
	return problem;
}

/**
 * How often `again` and `repair` were taken for this plan and kind since the start, or since the last ruling. A problem of the
 * baseline that the owner's change of the setup ended is none: nobody answered it.
 */
export function tries(s: RunState, p: Pick<Problem, "plan" | "kind">): number {
	const since = s.resumed.findLast((r) => r.by === "ruling")?.at ?? s.started;
	const unanswered = s.setup_changes.map((change) => change.ended);
	return s.problems.filter(({ id, plan, kind, resolution }) =>
		plan === p.plan && kind === p.kind && (resolution?.do === "again" || resolution?.do === "repair") && resolution.at >= since &&
		!unanswered.includes(id)).length;
}

export function allowed(s: RunState, p: Problem): Resolve[] {
	const answers: Resolve[] = [];
	if (tries(s, p) < MAX_TRIES) {
		answers.push("again");
		if (p.kind === "checks" || p.kind === "merge" || p.kind === "step") answers.push("repair");
	}
	if (p.kind === "baseline" && s.baseline) answers.push("accept"); // there is one only when the install worked
	if (p.plan !== null) answers.push("drop");
	answers.push("halt");
	return answers;
}

/** "the baseline", "the start of plan 2", "the checks of plan 2", "the merge of plan 2", "step `p2-execute` of plan 2". */
export function whereOf({ kind, plan, step }: Problem): string {
	if (kind === "baseline") return "the baseline";
	return kind === "step" ? `step \`${step}\` of plan ${plan}` : `the ${kind} of plan ${plan}`;
}

/** What the tries are counted for: a plan and a kind, so for a step all the steps of its plan. */
export function triedFor(p: Problem): string {
	return p.kind === "step" ? `the steps of plan ${p.plan}` : whereOf(p);
}

export function resolve(s: RunState, id: string, answer: Omit<Resolution, "at">, at: Time): void {
	const problem = problemOf(s, id)!;
	const { do: what, why, note, instructions } = answer;
	problem.resolution = { do: what, why, at, ...(note?.trim() && { note }), ...(instructions?.trim() && { instructions }) };
	s.choices.push({ choice: `Problem ${id}, ${whereOf(problem)}: ${what}.`, reason: why, alternatives: [] });
	if (what === "again" && problem.kind === "baseline") s.baseline = null;
	// Only a problem of a plan takes `drop`, and that is no baseline.
	if (what === "drop") block(s, planOf(s, problem.plan!), problem.kind as Exclude<Problem["kind"], "baseline">, problem.what.split("\n")[0]);
	if (what === "halt") haltAt(s, { why: "problem", plan: problem.plan, words: null, evidence: why, at });
}

/** Ended in `halt` or `drop`, and no later problem reopens it. */
export function toReopen(s: RunState): Problem[] {
	return s.problems.filter((p) =>
		(p.resolution?.do === "halt" || p.resolution?.do === "drop") && !s.problems.some((x) => x.reopens === p.id));
}

/** Adds an open copy of each of those, with `reopens`. Returns the copies. */
export function reopen(s: RunState, at: Time): Problem[] {
	return toReopen(s).map((ended) => {
		const copy = addProblem(s, ended, at);
		copy.reopens = ended.id;
		return copy;
	});
}
