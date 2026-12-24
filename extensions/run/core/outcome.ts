/** When a run is over, and what came out of it. Code says so, not the model. */
import { isPrompt, lastRun } from "./checks.ts";
import { revisionIsDue, stopIsOpen } from "./plans.ts";
import type { Check, CheckResult, CheckRun, RunState } from "./state.ts";

/** text: of a check its name; of `unchecked` "<check>: <what it could not check>". plan: null at the end of the run too. */
export type OpenItem = { kind: "plan" | "audit" | "gap" | "finding" | "check" | "unchecked"; plan: number | null; text: string };
export type Outcome = { result: "complete" | "halted" | "complete with open items"; items: OpenItem[] };

/** Every plan has ended, and nothing after a merge is still open. */
export function plansDone(state: RunState): boolean {
	const ended = state.plans.every((p) => p.status !== "pending" && p.status !== "running");
	return state.plans.length > 0 && ended && !state.plans.some((p) => stopIsOpen(p) || revisionIsDue(p));
}

/** The last round is closed, left nothing for a gap plan, or no gap plan was left, and nothing merged since. */
export function auditsDone({ audits, head }: RunState): boolean {
	const last = audits.at(-1);
	return !!last?.closed && last.gap_plan === null && last.commit === head;
}

/** Only the report is left to do. */
export function runOver(state: RunState): boolean {
	if (state.doing.some(({ work }) => work.do !== "write_report")) return false;
	return state.halt !== null || (plansDone(state) && auditsDone(state));
}

export function outcome(state: RunState): Outcome {
	const items = [...openPlans(state), ...openAudit(state), ...unresolvedFindings(state), ...redChecks(state), ...unchecked(state)];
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
	at: "baseline" | "end" | number | null; // number: the plan whose merge it was; null: it never ran
	result: CheckResult | null; // null: it has none from there
};

/**
 * What each check did the last time: in the baseline, before a merge, or at the end for a check that
 * is asked for there. A check that was needed there decides, also when it has no result: one without
 * `paths` always is.
 */
export function lastResults({ setup, baseline, plans, audits }: RunState): Map<string, LastResult> {
	const checks = setup?.checks ?? [];
	const last = new Map<string, LastResult>();
	for (const { name } of checks) {
		const result = baseline?.results.find((r) => r.check === name) ?? null;
		last.set(name, { at: result && "baseline", result });
	}
	const take = (at: "end" | number, asked: Check[], run: CheckRun | null) => {
		for (const { name, paths } of asked) {
			const result = run?.results.find((r) => r.check === name) ?? null;
			if (result || !paths.length || run?.prompts.includes(name)) last.set(name, { at, result });
		}
	};
	const when = (at: string | undefined) => Date.parse(at ?? "");
	const merged = plans.filter((p) => p.merged).sort((a, b) => when(a.merged?.at) - when(b.merged?.at));
	for (const plan of merged) take(plan.n, checks.filter((c) => c.at.includes("plan")), lastRun(plan));
	const round = audits.findLast((a) => a.closed);
	if (round) take("end", checks.filter((c) => c.at.includes("end")), round.checks);
	return last;
}

/** Red the last time, also when the baseline was red for the same reason. A check that did not run counts as red. */
function redChecks(state: RunState): OpenItem[] {
	const last = lastResults(state);
	const red = (state.setup?.checks ?? []).filter((check) => !last.get(check.name)!.result?.ok && !neverNeeded(state, check));
	return red.map(({ name }) => {
		const { at } = last.get(name)!;
		return { kind: "check", plan: typeof at === "number" ? at : null, text: name };
	});
}

/** No change touched what a prompt check looks at. A command has a result from the baseline. */
function neverNeeded({ plans, audits }: RunState, check: Check): boolean {
	const runs = [...plans.flatMap((p) => p.check_runs), ...audits.flatMap((a) => a.checks ?? [])];
	return isPrompt(check) && check.paths.length > 0 && !runs.some((run) => run.prompts.includes(check.name));
}

/** What the last checks of a merged plan and those of the last round could not check. */
function unchecked({ plans, audits }: RunState): OpenItem[] {
	const of = (plan: number | null, run: CheckRun | null | undefined): OpenItem[] =>
		(run?.results ?? []).flatMap(({ check, not_checked = [] }) => not_checked.map((what) => ({ kind: "unchecked", plan, text: `${check}: ${what}` })));
	return [...plans.filter((p) => p.status === "merged").flatMap((p) => of(p.n, lastRun(p))), ...of(null, audits.at(-1)?.checks)];
}
