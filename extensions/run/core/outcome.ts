/** When a run is over, and what came out of it. Code says so, not the model. */
import { revisionIsDue, stopIsOpen } from "./plans.ts";
import type { CheckResult, RunState } from "./state.ts";

export const MAX_AUDITS = 3;

export type OpenItem = { kind: "plan" | "audit" | "gap" | "finding" | "check"; plan: number | null; text: string };
export type Outcome = { result: "complete" | "halted" | "complete with open items"; items: OpenItem[] };

/** Every plan has ended, and nothing after a merge is still open. */
export function plansDone(state: RunState): boolean {
	const ended = state.plans.every((p) => p.status !== "pending" && p.status !== "running");
	return state.plans.length > 0 && ended && !state.plans.some((p) => stopIsOpen(p) || revisionIsDue(p));
}

/** The last audit found nothing, could not finish, or is the last one allowed. */
export function auditsDone(state: RunState): boolean {
	const last = state.audits.at(-1);
	if (!last?.gaps) return last?.incomplete ?? false;
	return !last.gaps.length || last.g >= MAX_AUDITS;
}

/** Only the report is left to do. */
export function runOver(state: RunState): boolean {
	if (state.doing.some(({ work }) => work.do !== "write_report")) return false;
	return state.halt !== null || (plansDone(state) && auditsDone(state));
}

export function outcome(state: RunState): Outcome {
	const items = [...openPlans(state), ...openAudit(state), ...unresolvedFindings(state), ...redChecks(state)];
	if (state.halt) return { result: "halted", items };
	return { result: items.length ? "complete with open items" : "complete", items };
}

function openPlans({ plans }: RunState): OpenItem[] {
	return plans
		.filter((p) => p.status !== "merged")
		.map((p) => ({ kind: "plan", plan: p.n, text: `${p.status}: ${p.why?.reason ?? "not finished"}` }));
}

/** The last audit counts: a gap that an earlier one found and it did not is closed. A halted run skips it. */
function openAudit({ audits, halt, head }: RunState): OpenItem[] {
	const last = audits.at(-1);
	const item = (kind: "audit" | "gap", text: string): OpenItem => ({ kind, plan: null, text });
	const items = (last?.gaps ?? []).map((gap) => item("gap", gap));
	if (halt) return items;
	if (!last?.gaps) return [item("audit", "the audit did not finish")];
	return last.commit === head ? items : [item("audit", "no audit of the final commit"), ...items];
}

function unresolvedFindings({ plans }: RunState): OpenItem[] {
	return plans
		.filter((p) => p.status === "merged")
		.flatMap((p) => p.findings.filter((f) => p.unresolved_blocking.includes(f.id)).map((f) => ({ kind: "finding", plan: p.n, text: f.text })));
}

export type LastResult = {
	plan: number | null; // the plan whose merge it was; null: the baseline, or no run at all
	result: CheckResult | null; // null: it did not run
};

/**
 * What each check did the last time: in the baseline, or before a merge. A check without `paths` has
 * to run before every merge, so the last merge decides about it, also when it has no result of it.
 */
export function lastResults({ setup, baseline, plans }: RunState): Map<string, LastResult> {
	const checks = setup?.checks ?? [];
	const last = new Map<string, LastResult>(checks.map(({ name }) => [name, { plan: null, result: null }]));
	const take = (plan: number | null, results: CheckResult[]) => {
		for (const result of results) last.set(result.check, { plan, result });
	};
	take(null, baseline?.results ?? []);
	const when = (at: string | undefined) => Date.parse(at ?? "");
	const merged = plans.filter((p) => p.merged).sort((a, b) => when(a.merged?.at) - when(b.merged?.at));
	for (const plan of merged) {
		for (const { name, paths } of checks) if (!paths.length) last.set(name, { plan: plan.n, result: null });
		take(plan.n, plan.check_runs.at(-1)?.results ?? []);
	}
	return last;
}

/** Red the last time, also when the baseline was red for the same reason. A check that did not run counts as red. */
function redChecks(state: RunState): OpenItem[] {
	const red = [...lastResults(state)].filter(([, { result }]) => !result?.ok);
	return red.map(([check, { plan }]) => ({ kind: "check", plan, text: check }));
}
