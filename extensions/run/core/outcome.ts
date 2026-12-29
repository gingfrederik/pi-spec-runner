/** When a run is over, and what came out of it. Code says so, not the model. */
import { openSync } from "./after.ts";
import { isPrompt, lastRun } from "./checks.ts";
import { oneLine } from "./markdown.ts";
import { finalCommit, revisionIsDue, stopIsOpen } from "./plans.ts";
import type { Audit, Check, CheckResult, CheckRun, RunState, Step, Time } from "./state.ts";

/** text: of a check its name; of `unchecked` what the `check` could not check. plan: null at the end of the run too. */
export type OpenItem = { kind: "plan" | "audit" | "gap" | "finding" | "sync" | "check" | "unchecked"; plan: number | null; text: string; check?: string };
export type Outcome = { result: "complete" | "halted" | "complete with open items"; items: OpenItem[] };

/** Every plan has ended, and nothing after a merge is still open. */
export function plansDone(state: RunState): boolean {
	const ended = state.plans.every((p) => p.status !== "pending" && p.status !== "running");
	return state.plans.length > 0 && ended && !state.plans.some((p) => stopIsOpen(state, p) || revisionIsDue(p));
}

/** The last round is closed, left nothing for a gap plan, or no gap plan was left, and nothing merged since. Of a later commit `overtaken` tells. */
export function auditsDone({ audits, head, tip }: RunState): boolean {
	const last = audits.at(-1);
	return !!last?.closed && last.gap_plan === null && !last.overtaken && (tip !== undefined || last.commit === head);
}

/**
 * A commit on the integration branch counts for how the run ends. Before that the plans take it in; a halted run is not
 * audited; and the merge into the main branch moves the branch itself.
 */
export function tipCounts(state: RunState): boolean {
	const writes = state.doing.some(({ work }) => work.do === "write_report");
	return !state.ended && !state.halt && !writes && plansDone(state) && state.resumed.at(-1)?.by !== "merge";
}

/** Only the report is left to do. */
export function runOver(state: RunState): boolean {
	if (state.doing.some(({ work }) => work.do !== "write_report")) return false;
	return state.halt !== null || (plansDone(state) && auditsDone(state));
}

export function outcome(state: RunState): Outcome {
	const items = [
		...openPlans(state), ...openAudit(state), ...unresolvedFindings(state), ...openMerge(state), ...redChecks(state), ...unchecked(state),
	];
	if (state.halt) return { result: "halted", items };
	return { result: items.length ? "complete with open items" : "complete", items };
}

function openPlans({ plans }: RunState): OpenItem[] {
	return plans
		.filter((p) => p.status !== "merged")
		.map((p) => ({ kind: "plan", plan: p.n, text: `${p.status}: ${p.why?.reason ?? "not finished"}` }));
}

/** The last audit counts: a gap that an earlier one found and it did not is closed. A halted run skips it. */
function openAudit(state: RunState): OpenItem[] {
	const { audits, halt } = state;
	const last = audits.at(-1);
	const item = (kind: "audit" | "gap", text: string): OpenItem => ({ kind, plan: null, text });
	const items = (last?.gaps ?? []).map((gap) => item("gap", gap));
	if (halt) return items;
	if (!last?.gaps) return [item("audit", "the audit did not finish")];
	return last.commit === finalCommit(state) ? items : [item("audit", "no audit of the final commit"), ...items];
}

function unresolvedFindings({ plans }: RunState): OpenItem[] {
	return plans
		.filter((p) => p.status === "merged")
		.flatMap((p) => p.findings.filter((f) => p.unresolved_blocking.includes(f.id)).map((f) => ({ kind: "finding", plan: p.n, text: f.text })));
}

/** What a session that merged the main branch left can be in the integration branch, whatever became of the order to merge. */
function openMerge(state: RunState): OpenItem[] {
	const text = openSync(state);
	return text === null ? [] : [{ kind: "sync", plan: null, text }];
}

export type LastResult = {
	at: "baseline" | "end" | "main" | number | null; // number: the plan whose merge it was; main: the merge into the main branch; null: it never ran
	result: CheckResult | null; // null: it has none from there
	needed: boolean; // false: what merged touches nothing that a prompt check looks at. A command has a result from the baseline
	sessions: Step[]; // of a prompt check: the one with the result, or else all that brought none there
	not_done?: string; // why no check could be done there
};

/**
 * What each check did the last time that it was needed: in the baseline, before a merge, or at the end.
 * The newest of these decides, also when it has no result: a check without `paths` is always needed.
 */
export function lastResults({ setup, baseline, plans, audits, deliveries, resumed }: RunState): Map<string, LastResult> {
	const checks = setup?.checks ?? [];
	const before = (check: Check, needed: boolean): LastResult => {
		const result = baseline?.results.find((r) => r.check === check.name) ?? null;
		return { at: result && "baseline", result, needed, sessions: [] };
	};
	const last = new Map(checks.map((check) => [check.name, before(check, true)]));
	const orders = resumed.filter((r) => r.by === "merge"); // one for each delivery
	// A halt closes no round, but what its checks found until then counts.
	const places = [
		...plans.flatMap((p) => (p.merged ? { at: p.n, every: false, run: lastRun(p), steps: p.steps, when: () => p.merged!.at } : [])),
		...audits.flatMap((a) =>
			a.checks ? { at: "end" as const, every: a.every_check, run: a.checks, steps: a.steps, when: (check: string) => endTime(a, check) } : []),
		...deliveries.flatMap((d, i) => (d.checks ? { at: "main" as const, every: true, run: d.checks, steps: d.steps, when: () => orders[i].at } : [])),
	];
	for (const check of checks) {
		const { name, paths } = check;
		for (const { at, every, run, steps } of places.toSorted((a, b) => Date.parse(a.when(name)) - Date.parse(b.when(name)))) {
			const asked = every || check.at.includes(at === "end" ? "end" : "plan");
			const result = run?.results.find((r) => r.check === name) ?? null;
			const not_done = run?.not_done; // then nobody looked which checks apply
			const always = at !== "main" && (!paths.length || not_done !== undefined); // that merge does not repeat every prompt check
			if (asked && (result || always || run?.prompts.includes(name))) {
				const sessions = steps.filter((s) => s.check === name && s.report && (!result || s.name === result.step));
				last.set(name, { at, result, needed: true, sessions, ...(not_done !== undefined && { not_done }) });
			} else if (asked && at !== "main" && (at === "end" || last.get(name)!.at === null)) {
				// The diff at the end is the whole run's: what it does not touch is as it was before the run.
				last.set(name, before(check, !isPrompt(check)));
			}
		}
	}
	return last;
}

/**
 * When a round at the end came to a check: at its last session, or else after the step that the commands followed. That step has
 * no end when its session never opened, because its check became a command.
 * A ruling opens the round again, and the owner can have ordered a merge before it.
 */
function endTime({ steps, checks }: Audit, check: string): Time {
	const session = steps.findLast((s) => s.check === check && s.report);
	if (session) return session.started;
	const { started, ended } = steps.find((s) => s.name === checks!.after)!;
	return ended ?? started;
}

/** The same without the merge into the main branch: the outcome is that of the run. */
export const ownResults = (state: RunState) => lastResults({ ...state, deliveries: [] });

/** Red the last time, also when the baseline was red for the same reason. A check that did not run counts as red. */
function redChecks(state: RunState): OpenItem[] {
	const red = [...ownResults(state)].filter(([, { result, needed }]) => needed && !result?.ok);
	return red.map(([name, { at }]) => ({ kind: "check", plan: typeof at === "number" ? at : null, text: name }));
}

/** What the last checks of a merged plan and the last ones at the end could not check. */
function unchecked({ plans, audits }: RunState): OpenItem[] {
	const of = (plan: number | null, run: CheckRun | null | undefined): OpenItem[] =>
		(run?.results ?? []).flatMap(({ check, not_checked = [] }) => not_checked.map((text) => ({ kind: "unchecked", plan, text, check })));
	return [...plans.filter((p) => p.status === "merged").flatMap((p) => of(p.n, lastRun(p))), ...of(null, audits.findLast((a) => a.checks)?.checks)];
}

/** Every step of the run, in the order in which they started. */
export function allSteps({ plans, audits, deliveries }: RunState): Step[] {
	const steps = [...plans, ...audits, ...deliveries].flatMap((x) => x.steps);
	return steps.sort((a, b) => Date.parse(a.started) - Date.parse(b.started));
}

/** What steps left to the owner, each text once, in the order of the steps. */
export function ownerItems(state: RunState): { step: string; text: string }[] {
	const items = allSteps(state).flatMap(({ name, report }) => (report?.manual_checks ?? []).map((text) => ({ step: name, text: oneLine(text) })));
	return items.filter(({ text }, i) => text && items.findIndex((x) => x.text === text) === i);
}

/** One choice made by the orchestrator (`source: null`) or a step (`source: step.name`). */
export type ChoiceItem = { source: string | null; choice: string; reason: string; alternatives: string[] };

/** Every choice of the orchestrator and every decision of the steps, in order. */
export function choiceItems(state: RunState): ChoiceItem[] {
	const made: ChoiceItem[] = state.choices
		.filter(({ choice }) => oneLine(choice))
		.map(({ choice, reason, alternatives }) => ({
			source: null,
			choice: oneLine(choice),
			reason: oneLine(reason),
			alternatives: alternatives.map(oneLine).filter(Boolean),
		}));
	const decided: ChoiceItem[] = allSteps(state).flatMap(({ name, report }) =>
		(report?.decisions ?? [])
			.map(oneLine)
			.filter(Boolean)
			.map((choice) => ({ source: name, choice, reason: "", alternatives: [] })),
	);
	return [...made, ...decided];
}
