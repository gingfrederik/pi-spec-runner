/**
 * What the owner orders after the report. The same run goes on, by a ruling on what halted it or by
 * feedback, and ends in a new report. From here on `decide` finds the next work as always.
 */
import { pathProblems } from "./answers.ts";
import { MAX_GAP_PLANS } from "./end.ts";
import { addPlan, haltAt, inTail, skipDependents } from "./plans.ts";
import type { Plan, RunState, Time } from "./state.ts";
import { sameStopPoint } from "./stop.ts";

export type Order = { do: "rule"; ruling: string } | { do: "feedback"; scope: string; paths: string[] } | { do: "integrate" };

/** What stands in the way of the order, one string each; [] when it can be taken. */
export function orderProblems(state: RunState, order: Order): string[] {
	if (!state.ended) return ["The run has not ended yet."];
	switch (order.do) {
		case "rule":
			return [
				...(state.halt ? [] : ["The run did not halt, so there is nothing to rule on: take it as feedback."]),
				...(order.ruling.trim() ? [] : ["The ruling is empty: write what the owner decided."]),
			];
		case "feedback":
			return [
				...(state.halt ? ["Record the owner's ruling first."] : []),
				...(order.scope.trim() ? [] : ["The scope is empty: write what the owner wants to be different."]),
				...pathProblems(state, order.paths),
			];
		case "integrate":
			return [];
	}
}

/** Changes `s`: the owner ruled on what halted the run. What the halt had ended goes on, and what stopped or failed is done again. */
export function rule(s: RunState, ruling: string, at: Time): void {
	const halt = s.halt!;
	resume(s, "ruling", ruling, at);
	s.halt = null;
	s.notes.push(`The owner ruled on ${halt.words ? `the stop point “${halt.words}”` : "the halt"}: ${ruling}`);
	for (const plan of s.plans.filter((p) => p.why?.by === "stop")) {
		const step = plan.steps.at(-1)!;
		const { words = null } = step.report?.stop ?? {};
		if (plan.n === halt.plan || (words !== null && words === halt.words)) {
			step.ruling = ruling;
			// The stop point that ends the plan has its ruling now: nobody has to look at it after the merge.
			if (words !== null && plan.stop_point !== null && sameStopPoint(words, plan.stop_point)) plan.stop_met = true;
		} else
			// In the other lane, at another stop point: the owner has not ruled on that one.
			haltAt(s, { why: "stop_point", plan: plan.n, words, evidence: plan.why!.reason, at });
	}
	if (halt.why === "stop_point" && halt.plan === null) s.audits.at(-1)!.steps.at(-1)!.ruling = ruling;

	const start_again = halt.why === "leftover_branch" ? halt.plan : null;
	for (const plan of s.plans) {
		if (plan.status === "skipped" || plan.n === start_again) Object.assign(plan, { status: "pending", why: null });
		else if (goesOn(plan)) Object.assign(plan, { status: "running", why: null });
	}
	for (const plan of s.plans.filter((p) => p.status === "blocked" && p.why?.by !== "stop")) skipDependents(s, plan);
	// It has the integration branch's head and must merge before another plan moves that.
	s.integrating = s.plans.find((p) => p.status === "running" && p.steps.some(inTail))?.n ?? null;
}

/** Only the halt had blocked it, or the stop that has its ruling now. */
function goesOn({ why, steps }: Plan): boolean {
	return why?.by === "halt" || (why?.by === "stop" && steps.at(-1)!.ruling !== null);
}

/** Changes `s`: what the owner wants to be different becomes a plan. Reviews and audits hold the work against the notes too. */
export function feedBack(s: RunState, scope: string, paths: string[], at: Time): void {
	resume(s, "feedback", scope, at);
	s.notes.push(scope);
	const k = s.plans.filter((p) => p.kind === "feedback").length + 1;
	addPlan(s, "feedback", { slug: `feedback-${k}`, scope, paths });
}

/** Changes `s`. The model has just passed the order on, so it can be reached. */
function resume(s: RunState, by: "ruling" | "feedback", text: string, at: Time): void {
	s.resumed.push({ ended: s.ended!, at, by, text });
	Object.assign(s, { ended: null, opening: null, outage: null, gap_plans_left: MAX_GAP_PLANS });
}
