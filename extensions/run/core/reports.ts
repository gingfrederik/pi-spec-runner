/** What a step's report means. */
import { MAX_AUDITS } from "./outcome.ts";
import { block, newPlan, stepOf, stopRun } from "./plans.ts";
import type { Audit, Filed, Plan, RunState, StepReport, Time } from "./state.ts";

/** Changes `s`. */
export function takeReport(s: RunState, name: string, report: StepReport, at: Time): void {
	const found = stepOf(s, name);
	if (!found) return;
	const { step, plan, audit } = found;
	step.report = report;
	step.ended = at;
	if (plan) file(plan, name, report.findings ?? []); // also those of a step that could not finish
	if (report.status === "stop" && report.stop?.in_spec) return stopRun(s, plan, report.stop, at);
	if (report.status === "stop") return; // its plan or audit waits for a `stop_check`
	if (audit) return takeAudit(s, audit, report);
	if (!plan) return;
	if (report.status !== "done") return block(s, plan, "step", `${name} ${report.status}: ${report.summary}`);
	switch (step.kind) {
		case "plan":
			return takePlan(s, plan, name, report);
		case "review":
			if (!report.findings) return block(s, plan, "step", `${name} does not say what it found`);
			return takeRechecks(plan, name, report.rechecked ?? []);
		case "fix":
		case "redfix":
			return takeAnswers(plan, name, report.answers ?? []);
	}
}

/** Changes `plan`: adds to its ledger. The ids go on counting. */
function file(plan: Plan, by: string, findings: Filed[]): void {
	for (const { text, category, blocking } of findings)
		plan.findings.push({ id: `F${plan.findings.length + 1}`, by, text, category, blocking, answer: null, rechecked: null });
}

/** Changes `plan`. A new answer is one that no review has looked at. */
function takeAnswers(plan: Plan, by: string, answers: NonNullable<StepReport["answers"]>): void {
	for (const { id, result, detail } of answers) {
		const finding = plan.findings.find((f) => f.id === id);
		if (finding) Object.assign(finding, { answer: { result, detail, by }, rechecked: null });
	}
}

/** Changes `plan`. An answer that does not hold leaves the finding open again. */
function takeRechecks(plan: Plan, by: string, rechecked: NonNullable<StepReport["rechecked"]>): void {
	for (const { id, holds, why } of rechecked) {
		const finding = plan.findings.find((f) => f.id === id);
		if (!finding) continue;
		finding.rechecked = { by, holds, why };
		if (!holds) finding.answer = null;
	}
}

/** An audit that did not finish is repeated once; after that it is incomplete. */
export function leaveUnfinished(audit: Audit): void {
	audit.incomplete = audit.steps.length > 1;
}

/** An audit counts as finished only when it says which gaps it found, and where they are written down. */
function takeAudit(s: RunState, audit: Audit, { status, audit_file, gaps }: StepReport): void {
	if (status !== "done" || !audit_file || !gaps) return leaveUnfinished(audit);
	Object.assign(audit, { file: audit_file, gaps });
	if (!gaps.length || audit.g >= MAX_AUDITS) return;
	audit.gap_plan = Math.max(...s.plans.map((p) => p.n)) + 1;
	const scope = `Close the gaps listed in ${audit_file}; read that file first.`;
	s.plans.push(newPlan(audit.gap_plan, "gap", { slug: `gaps-${audit.g}`, scope, depends_on: [], paths: [], stop_point: null }));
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
