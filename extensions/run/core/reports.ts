/** What a step's report means. */
import { MAX_ROUNDS } from "./decide.ts";
import { block, foundBy, stepOf, stopRun } from "./plans.ts";
import type { Plan, RunState, StepReport, Time } from "./state.ts";

/** Changes `s`. */
export function takeReport(s: RunState, name: string, report: StepReport, at: Time): void {
	const found = stepOf(s, name);
	if (!found) return;
	const { step, plan } = found;
	step.report = report;
	step.ended = at;
	if (!plan) return;
	if (report.status === "stop" && report.stop) {
		if (report.stop.in_spec) stopRun(s, plan, report.stop, at);
		return; // else the plan waits for a `stop_check`
	}
	if (report.status !== "done") return block(s, plan, "step", `${name} ${report.status}: ${report.summary}`);
	switch (step.kind) {
		case "plan":
			return takePlan(s, plan, name, report);
		case "review":
			for (const { text, category, blocking } of report.findings ?? [])
				plan.findings.push({ id: `F${plan.findings.length + 1}`, by: name, text, category, blocking, answer: null });
			return;
		case "fix":
			for (const { id, result, detail } of report.answers ?? []) {
				const finding = plan.findings.find((f) => f.id === id);
				if (finding) finding.answer = { result, detail };
			}
			// No round checks the last fix, so its word that a finding does not hold is not taken.
			if (step.round === MAX_ROUNDS)
				plan.unresolved_blocking = foundBy(plan, `p${plan.n}-review${MAX_ROUNDS}`)
					.filter((f) => f.blocking && f.answer?.result !== "fixed")
					.map((f) => f.id);
			return;
	}
}

function takePlan(s: RunState, plan: Plan, name: string, report: StepReport): void {
	if (!report.plan_path) return block(s, plan, "step", `${name} names no plan file`);
	plan.plan_path = report.plan_path;
	plan.executor = report.recommended_executor ?? "executing-plans";
	if (!report.recommended_executor)
		s.choices.push({
			choice: `Plan ${plan.n} runs with executing-plans.`,
			reason: "Its planner recommended no way to execute it.",
			alternatives: ["subagent-driven-development"],
		});
}
