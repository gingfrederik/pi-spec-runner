/** Look-ups in the state, and changes to one plan. Functions that take `s` change it. */
import type { PlanChange, PlanDraft, Work } from "./protocol.ts";
import type { Audit, Delivery, Finding, Halt, Plan, RunState, Step, StepKind, Time } from "./state.ts";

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

/** Changes `s`: adds a plan that waits for no other one. Returns its number. */
export function addPlan(s: RunState, kind: Plan["kind"], what: Pick<PlanDraft, "slug" | "scope" | "paths">): number {
	const n = Math.max(...s.plans.map((p) => p.n)) + 1;
	s.plans.push(newPlan(n, kind, { ...what, depends_on: [], stop_point: null }));
	return n;
}

/** A copy of the plan with the change in it. */
export function changed(plan: Plan, { carry, scope, depends_on, paths, stop_point }: PlanChange): Plan {
	return {
		...plan,
		scope: scope ?? plan.scope,
		depends_on: depends_on ?? plan.depends_on,
		paths: paths ?? plan.paths,
		stop_point: stop_point === undefined ? plan.stop_point : stop_point,
		carried_over: [...plan.carried_over, ...carry],
	};
}

/** Changes `s`. */
export function changePlans(s: RunState, changes: PlanChange[]): void {
	for (const change of changes) Object.assign(planOf(s, change.n), changed(planOf(s, change.n), change));
}

export function planOf(s: RunState, n: number): Plan {
	const plan = s.plans.find((p) => p.n === n);
	if (!plan) throw new Error(`there is no plan ${n}`);
	return plan;
}

/**
 * Changes `s`: ends a plan that cannot go on. Its branch and worktree stay. What depends on it is
 * skipped, unless the whole run halts: then every plan that is left ends because of the halt, and a
 * revision stays due for when a ruling reopens them.
 */
export function block(s: RunState, plan: Plan, by: NonNullable<Plan["why"]>["by"], reason: string): void {
	plan.status = "blocked";
	plan.why = { by, reason };
	if (s.integrating === plan.n) s.integrating = null;
	if (by === "stop" || by === "halt") return;
	skipDependents(s, plan);
	// No pending plan is left to revise. A gap plan that comes later is not what a merge asked about.
	if (!s.plans.some((p) => p.status === "pending"))
		for (const p of s.plans) if (p.revision === "due") p.revision = "none";
}

/** Changes `s`: skips every pending plan that waits for `plan`, which will not merge, also through another one. */
export function skipDependents(s: RunState, plan: Plan): void {
	const lost = [plan];
	for (const from of lost)
		for (const p of s.plans.filter((p) => p.status === "pending" && p.depends_on.includes(from.n))) {
			p.status = "skipped";
			p.why = { by: "dependency", reason: `plan ${from.n} is ${from.status}` };
			lost.push(p);
		}
}

/** Changes `s`: nothing new starts from now on. The first halt stays. */
export function haltAt(s: RunState, halt: Halt): void {
	s.halt ??= halt;
}

/** Changes `s`: a step met a stop point of the spec. An audit's step has no plan. */
export function stopRun(s: RunState, plan: Plan | null, { words, evidence }: { words: string | null; evidence: string }, at: Time): void {
	if (plan) block(s, plan, "stop", evidence);
	haltAt(s, { why: "stop_point", plan: plan?.n ?? null, words, evidence, at });
}

/** Its session did not open, also not at the second try: `apply` wrote its report, and there is no file of it. */
export const didNotOpen = (step: Step) => step.launch_failures > 1;

type OpenStop = { step: string; words: string | null; evidence: string };

/** A stop that does not say which stop point it met has no words: its summary is all there is. One with a ruling is settled. */
export function stopOf(step: Step | undefined): OpenStop | null {
	if (!step || step.ruling !== null || step.report?.status !== "stop") return null;
	const { name, report } = step;
	return { step: name, words: report.stop?.words ?? null, evidence: report.stop?.evidence ?? report.summary };
}

/** Where the integration branch is, as far as the run knows. */
export const finalCommit = ({ tip, head }: RunState) => tip ?? head;

/** What a running plan's last step stopped for, when it is not in the spec word for word. Once a problem is about that step, somebody has looked. */
export function openStop(s: RunState, plan: Plan): OpenStop | null {
	const stop = plan.status === "running" ? stopOf(plan.steps.at(-1)) : null;
	return stop && !s.problems?.some((p) => p.kind === "step" && p.step === stop.step) ? stop : null;
}

/** The same for the last step at the end of the run, of an audit or an end check, until someone looked at it. A halt ends the looking. */
export function openAuditStop(s: RunState): OpenStop | null {
	const audit = s.audits.at(-1);
	const stop = s.halt ? null : stopOf(audit?.steps.at(-1));
	return stop && !audit?.checked_stops.includes(stop.step) ? stop : null;
}

/** The step that halted the run at a stop point, when that is no plan's: nothing starts after it. */
export function lastEndStep(s: RunState): Step {
	return s.audits.at(-1)!.steps.at(-1)!;
}

/** Changes `s`: ends the plans a halted run has left, once nothing is under way any more. */
export function endPlansOfHalt(s: RunState): void {
	if (!s.halt || s.doing.length) return;
	const { why, plan, evidence } = s.halt;
	const reason = why === "stop_point" ? `run halted at plan ${plan}'s stop point` : `run halted: ${evidence}`;
	for (const p of s.plans.filter((p) => p.status === "pending")) {
		p.status = "skipped";
		p.why = { by: "halt", reason };
	}
	for (const p of s.plans.filter((p) => p.status === "running")) {
		const stop = openStop(s, p); // nobody looks any more whether it is met
		block(s, p, "halt", stop ? `${reason}; ${stop.step} stopped: ${stop.evidence}` : reason);
	}
}

/** A step by its name, with the plan, the audit or the delivery it belongs to. */
export function stepOf(s: RunState, name: string): { step: Step; plan: Plan | null; audit: Audit | null; delivery: Delivery | null } | null {
	for (const plan of s.plans) {
		const step = plan.steps.find((x) => x.name === name);
		if (step) return { step, plan, audit: null, delivery: null };
	}
	for (const audit of s.audits) {
		const step = audit.steps.find((x) => x.name === name);
		if (step) return { step, plan: null, audit, delivery: null };
	}
	for (const delivery of s.deliveries) {
		const step = delivery.steps.find((x) => x.name === name);
		if (step) return { step, plan: null, audit: null, delivery };
	}
	return null;
}

/** Someone has to look whether a stop point is met: after a merge, or because a step says so. */
export function stopIsOpen(s: RunState, plan: Plan): boolean {
	return openStop(s, plan) !== null || (plan.status === "merged" && plan.stop_point !== null && plan.stop_met === null);
}

/** Merged, and the later plans are not revised yet. */
export function revisionIsDue(plan: Plan): boolean {
	return plan.status === "merged" && plan.revision === "due";
}

/** A step that is done again, after a ruling or because it did not finish, gets a number behind its name: `p1-execute-2`. */
export function nextName(name: string, steps: Step[], kind: StepKind, round: number | null): string {
	const before = steps.filter((s) => s.kind === kind && s.round === round).length;
	return before ? `${name}-${before + 1}` : name;
}

export function openFindings(plan: Plan): Finding[] {
	return plan.findings.filter((f) => !f.answer);
}

/** Fixed or rejected, and no review has looked at that answer yet. */
export function toRecheck(plan: Plan): Finding[] {
	return plan.findings.filter((f) => f.answer && f.answer.result !== "deferred" && !f.rechecked);
}

/** The ids of the blocking findings that are not fixed, and whose answer no recheck accepts. */
export function unresolvedBlocking(plan: Plan): string[] {
	return plan.findings.filter((f) => f.blocking && f.answer?.result !== "fixed" && !f.rechecked?.holds).map((f) => f.id);
}

/** A review that is done and says what it found. Any other one is done again, as the same round. */
export function isFinishedReview({ kind, report }: Step): boolean {
	return kind === "review" && report?.status === "done" && !!report.findings;
}

/** The last finished one. Its `round` says how many review rounds have run. */
export function lastReview(plan: Plan): Step | null {
	return plan.steps.findLast(isFinishedReview) ?? null;
}

/** The steps that changed what the executor had built: its own summary knows nothing of them. */
export function changedBy(plan: Plan): Step[] {
	return plan.steps.filter((s) => ["sync", "fix", "repair"].includes(s.kind) && s.report?.status === "done");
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
	if (work.do === "launch") return work.plan !== null && inTail(work);
	return work.do === "merge" || ("stage" in work && work.stage === "merge");
}

/** The same for a step of a plan. A repair is none: a plan can need one before its first step, and in between it holds the place already. */
export function inTail({ kind }: { kind: StepKind }): boolean {
	return kind !== "plan" && kind !== "execute" && kind !== "repair";
}
