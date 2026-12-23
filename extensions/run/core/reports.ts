/** What a step's report means. */
import { stepOf } from "./plans.ts";
import type { Plan, RunState, StepReport, Time } from "./state.ts";

/** Changes `s`. */
export function takeReport(s: RunState, name: string, report: StepReport, at: Time): void {
	const found = stepOf(s, name);
	if (!found) return;
	const { step, plan } = found;
	step.report = report;
	step.ended = at;
	if (!plan) return;
	switch (step.kind) {
		case "plan":
			return takePlan(s, plan, report);
	}
}

function takePlan(s: RunState, plan: Plan, report: StepReport): void {
	plan.plan_path = report.plan_path ?? null;
	plan.executor = report.recommended_executor ?? "executing-plans";
	if (!report.recommended_executor)
		s.choices.push({
			choice: `Plan ${plan.n} runs with executing-plans.`,
			reason: "Its planner recommended no way to execute it.",
			alternatives: ["subagent-driven-development"],
		});
}
