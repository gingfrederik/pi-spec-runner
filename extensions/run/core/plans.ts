/** Look-ups in the state, and changes to one plan. Functions that take `s` change it. */
import type { PlanDraft, Work } from "./protocol.ts";
import type { Audit, Finding, Plan, RunState, Step } from "./state.ts";

export function newPlan(n: number, kind: Plan["kind"], { slug, scope, depends_on, paths, stop_point }: PlanDraft): Plan {
	return {
		n,
		slug,
		kind,
		scope,
		depends_on,
		paths,
		stop_point,
		carried_over: [],
		status: "pending",
		why: null,
		lane: null,
		branch: null,
		worktree: null,
		plan_path: null,
		executor: null,
		steps: [],
		findings: [],
		unresolved_blocking: [],
		check_runs: [],
		merged: null,
		stop_met: null,
		revision: "none",
	};
}

export function planOf(s: RunState, n: number): Plan {
	const plan = s.plans.find((p) => p.n === n);
	if (!plan) throw new Error(`there is no plan ${n}`);
	return plan;
}

/** A step by its name, with the plan or the audit it belongs to. */
export function stepOf(s: RunState, name: string): { step: Step; plan: Plan | null; audit: Audit | null } | null {
	for (const plan of s.plans) {
		const step = plan.steps.find((x) => x.name === name);
		if (step) return { step, plan, audit: null };
	}
	for (const audit of s.audits) {
		const step = audit.steps.find((x) => x.name === name);
		if (step) return { step, plan: null, audit };
	}
	return null;
}

/** The findings a step filed. */
export function foundBy(plan: Plan, step: string): Finding[] {
	return plan.findings.filter((f) => f.by === step);
}

/** Two works with the same key are the same work. A plan never has two of one kind at a time. */
export function workKey(work: Work): string {
	if (work.do === "launch") return work.step;
	return "plan" in work ? `${work.do} ${work.plan}` : work.do;
}

export function isDoing(s: RunState, key: string): boolean {
	return s.doing.some((d) => workKey(d.work) === key);
}

/** The work after a plan's execute step, up to its merge. One plan at a time does it. */
export function isTail(work: Work): boolean {
	if (work.do === "launch") return work.plan !== null && work.kind !== "plan" && work.kind !== "execute";
	return work.do === "merge" || (work.do === "verify" && work.stage === "merge");
}
