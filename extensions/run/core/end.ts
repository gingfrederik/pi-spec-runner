/**
 * The round at the end of a run: the audit, then the checks that the repo wants at the end, then one
 * gap plan for what both found. One after the other, because they share the integration worktree.
 */
import { commandsAt, promptDue, promptsAt, verdict } from "./checks.ts";
import { oneLine } from "./markdown.ts";
import { newPlan, openAuditStop } from "./plans.ts";
import type { Launch, Work } from "./protocol.ts";
import type { Audit, RunState, StepKind } from "./state.ts";

export const MAX_GAP_PLANS = 2;

/** The next work once every plan has ended. */
export function endWork(state: RunState): Work | null {
	if (waits(state)) return null;
	const last = state.audits.at(-1);
	if (last && !last.closed) return roundWork(state, last);
	const g = (last?.g ?? 0) + 1;
	return { do: "launch", step: `audit${g}`, kind: "audit", plan: null, round: g };
}

/** Changes `s`: closes the round when it is over, and adds the gap plan. `apply` calls it after every event. */
export function closeRound(s: RunState): void {
	const round = s.audits.at(-1);
	if (!round || round.closed || s.halt || waits(s) || roundWork(s, round)) return;
	round.closed = true;
	const red = round.checks ? verdict(s, round.checks).failing : [];
	if ((!round.gaps?.length && !red.length) || !s.gap_plans_left) return;
	s.gap_plans_left--;
	round.gap_plan = Math.max(...s.plans.map((p) => p.n)) + 1;
	const scope = gapScope(round, red);
	s.plans.push(newPlan(round.gap_plan, "gap", { slug: `gaps-${round.g}`, scope, depends_on: [], paths: [], stop_point: null }));
}

/** Something is under way, or the model has to judge what the round brought. */
function waits(state: RunState): boolean {
	const checks = state.audits.at(-1)?.checks;
	return state.doing.length > 0 || openAuditStop(state) !== null || (!!checks && verdict(state, checks).undecided.length > 0);
}

/** What is left to do in a round. Null: nothing. */
function roundWork(state: RunState, { g, steps, gaps, incomplete, checks }: Audit): Work | null {
	const launch = (step: string, kind: StepKind, check: string | null = null): Launch => ({
		do: "launch", step, kind, plan: null, round: g, ...(check !== null && { check }),
	});
	const latest = steps.at(-1)!;
	if (!latest.report) return launch(latest.name, latest.kind, latest.check); // its session did not open
	if (!gaps && !incomplete) return launch(`audit${g}-2`, "audit");
	if (!checks) {
		const asked = commandsAt(state.setup!, "end").length + promptsAt(state.setup!, "end").length;
		return asked ? { do: "verify", plan: "end" } : null;
	}
	const due = promptDue(checks, steps);
	return due === null ? null : launch(`end${g}-check${steps.filter((s) => s.kind === "check").length + 1}`, "check", due);
}

/** red: the end checks that are, by name. */
function gapScope({ gaps, file, checks, steps }: Audit, red: string[]): string {
	const blocks = red.map((name) => {
		const { log, step } = checks!.results.find((r) => r.check === name)!;
		const found = steps.find((s) => s.name === step)?.report?.findings?.filter((f) => f.blocking) ?? [];
		const why = step ? ["It found:", ...found.map((f) => `\n- ${oneLine(f.text)}`)].join("") : `Its log: \`${log}\``;
		return `Make the check \`${name}\` pass: it is red at the end of the run. ${why}`;
	});
	return [...(gaps?.length ? [`Close the gaps listed in ${file}; read that file first.`] : []), ...blocks].join("\n");
}
