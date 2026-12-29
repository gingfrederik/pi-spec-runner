/** What a step's report means. */
import { badSync, refuse } from "./after.ts";
import { lastRun, problemWhenRed } from "./checks.ts";
import { stepOf, stopOf, stopRun } from "./plans.ts";
import { addProblem } from "./problems.ts";
import type { Audit, CheckRun, Delivery, Filed, Plan, RunState, Step, StepReport, Time } from "./state.ts";

/** Changes `s`. */
export function takeReport(s: RunState, name: string, report: StepReport, at: Time): void {
	const found = stepOf(s, name);
	if (!found) return;
	const { step, plan, audit, delivery } = found;
	step.report = report;
	step.ended = at;
	if (delivery) return takeDeliveryStep(delivery, step, report);
	if (plan) file(plan, name, report.findings ?? []); // also those of a step that could not finish
	if (report.status === "stop" && report.stop?.in_spec) return stopRun(s, plan, report.stop, at);
	if (report.status === "stop") return; // its plan or round waits for a `stop_check`
	if (audit) return step.kind === "check" ? takeCheckOutside(audit, step, report) : takeAudit(audit, report);
	if (!plan) return;
	const undone = (what: string) => void addProblem(s, { plan: plan.n, kind: "step", step: name, what }, at);
	if (report.status !== "done") return undone(`${name} ${report.status}: ${report.summary}`);
	switch (step.kind) {
		case "plan":
			if (!report.plan_path) return undone(`${name} names no plan file`);
			return takePlan(s, plan, report.plan_path, report);
		case "review":
			if (!report.findings) return undone(`${name} does not say what it found`);
			return takeRechecks(plan, name, report.rechecked ?? []);
		case "check":
			if (!report.findings) return undone(`${name} does not say what it found`);
			return takeCheck(s, plan, step, report.findings, report.not_checked, at);
		case "fix":
		case "repair":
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

/** Changes `run`: adds the result of a prompt check. Says whether it is green. */
function addResult(run: CheckRun, { name, check }: Step, findings: Filed[], not_checked: string[] | undefined): boolean {
	const ok = !findings.some((f) => f.blocking);
	run.results.push({ check: check!, ok, timed_out: false, log: "", limit_min: null, step: name, ...(not_checked && { not_checked }) });
	return ok;
}

/** Changes `s`: takes the result of a prompt check. Green, it settles what its earlier runs had against the plan. */
function takeCheck(s: RunState, plan: Plan, step: Step, findings: Filed[], not_checked: string[] | undefined, at: Time): void {
	const { name, check } = step;
	const ok = addResult(lastRun(plan)!, step, findings, not_checked);
	const runs = plan.steps.filter((x) => x.check === check).map((x) => x.name);
	const settled = ok ? plan.findings.filter((f) => f.blocking && runs.includes(f.by)) : [];
	for (const finding of settled) finding.rechecked = { by: name, holds: true, why: "the check passes now" };
	problemWhenRed(s, plan, at);
}

/** Changes `place`. Without a result the check's session did not finish, and `promptDue` repeats it once. Its findings stay in its report. */
function takeCheckOutside(place: Audit | Delivery, step: Step, { status, findings, not_checked }: StepReport): void {
	if (status === "done" && findings) addResult(place.checks!, step, findings, not_checked);
}

/** Changes `delivery`. Any stop refuses it, and halts nothing: the run is over, and the owner reads why. */
function takeDeliveryStep(delivery: Delivery, step: Step, report: StepReport): void {
	if (step.kind === "sync") {
		const bad = badSync(step);
		if (bad !== null) return refuse(delivery, bad);
		delivery.moved = null; // git looks again: the main branch can have moved meanwhile, and what the session merged can need an install
		return;
	}
	const stop = stopOf(step);
	if (stop) return refuse(delivery, `${step.name} stopped: ${stop.evidence}`);
	takeCheckOutside(delivery, step, report);
}

/** An audit that did not finish is repeated once; after that it is incomplete. One whose stop got a ruling is no try. An end check's session changes nothing here. */
export function leaveUnfinished(audit: Audit): void {
	audit.incomplete = !audit.gaps && audit.steps.filter((s) => s.kind === "audit" && s.ruling === null).length > 1;
}

/** An audit counts as finished only when it says which gaps it found, and where they are written down. */
function takeAudit(audit: Audit, { status, audit_file, gaps }: StepReport): void {
	if (status !== "done" || !audit_file || !gaps) return leaveUnfinished(audit);
	Object.assign(audit, { file: audit_file, gaps });
}

function takePlan(s: RunState, plan: Plan, plan_path: string, report: StepReport): void {
	plan.plan_path = plan_path;
	plan.executor = report.recommended_executor ?? "executing-plans";
	if (!report.recommended_executor)
		s.choices.push({
			choice: `Plan ${plan.n} runs with executing-plans.`,
			reason: "Its planner recommended no way to execute it.",
			alternatives: ["subagent-driven-development"],
		});
}
