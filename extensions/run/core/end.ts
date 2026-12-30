/**
 * The round at the end of a run: the audit, then the checks that the repo wants at the end, then one
 * gap plan for what both found. One after the other, because they share the integration worktree.
 */
import { askedAt, outdatedIn, promptDue, verdict } from "./checks.ts";
import { oneLine } from "./markdown.ts";
import { auditsDone, tipCounts } from "./outcome.ts";
import { addPlan, nextName, openAuditStop } from "./plans.ts";
import type { Facts, Launch, Work } from "./protocol.ts";
import type { Audit, CheckRun, RunState, Step, StepKind } from "./state.ts";

export const MAX_GAP_PLANS = 2;
/** Of the rounds since the owner's last ruling or feedback. An end check that commits overtakes its round each time. */
const MAX_OVERTAKEN = 2;

/** The next work once every plan has ended. */
export function endWork(state: RunState, { stale }: Pick<Facts, "stale">): Work | null {
	if (waits(state)) return null;
	const last = state.audits.at(-1);
	if (last && !last.closed) return stale.includes("end") && ruledSince(last) ? { do: "verify", plan: "end" } : roundWork(state, last);
	const g = (last?.g ?? 0) + 1;
	return launchOutside(g, `audit${g}`, "audit");
}

/** Changes `s`: closes the round when it is over, and adds the gap plan. Or opens it again (`checksAgain`). `apply` calls it after every event. */
export function closeRound(s: RunState): void {
	const round = s.audits.at(-1);
	if (!round || s.halt || waits(s)) return;
	if (isOvertaken(s, round)) return void Object.assign(round, { closed: true, overtaken: true });
	if (checksAgain(s, round)) {
		round.closed = false;
		s.opening = null; // it was about the old result
	}
	if (round.closed || roundWork(s, round)) return;
	round.closed = true;
	const red = round.checks && round.checks.not_done === undefined ? verdict(s, round.checks).failing : [];
	if ((!round.gaps?.length && !red.length) || !s.gap_plans_left) return;
	s.gap_plans_left--;
	round.gap_plan = addPlan(s, "gap", { slug: `gaps-${round.g}`, scope: gapScope(round, red), paths: [] });
}

/**
 * The setup got or changed one of its checks or a variable since the round was closed (`outdatedIn`), or got the first check for
 * the end, and only the report was left to do.
 */
function checksAgain(s: RunState, round: Audit): boolean {
	const { closed, checks } = round;
	if (!closed || !auditsDone(s) || !tipCounts(s)) return false;
	return checks ? outdatedIn(s, checks).length > 0 : asksForChecks(s, round);
}

/** The setup has a check that this round has to run. */
function asksForChecks({ setup }: RunState, { every_check }: Audit): boolean {
	const { commands, prompts } = askedAt(setup!, "end", every_check);
	return commands.length + prompts.length > 0;
}

/** The last step, while its session did not open and has to be opened again. A check's is given up when the checks ran again after it. */
function toOpenAgain({ steps, checks }: { steps: Step[]; checks: CheckRun | null }): Step | null {
	const latest = steps.at(-1);
	const settled = latest?.kind === "check" && checks?.after === latest.name;
	return latest && !latest.report && !settled ? latest : null;
}

/**
 * The branch is at another commit than the one that this round's audit saw, also after the round was closed. An audit that
 * did not finish is repeated within its round, and a session that did not open is opened again first.
 */
function isOvertaken(s: RunState, round: Audit): boolean {
	const { commit, gaps, incomplete, gap_plan } = round;
	if (s.tip === undefined || commit === s.tip || gap_plan !== null || !(gaps || incomplete) || toOpenAgain(round)) return false;
	const since = s.resumed.findLast(({ by }) => by !== "merge")?.at ?? s.started;
	return s.audits.filter((a) => a.overtaken && a.steps[0].started >= since).length < MAX_OVERTAKEN;
}

/** The owner ruled on the stop of an end check, and can have committed in the integration worktree before that. Once for each ruling. */
function ruledSince({ steps, checks }: Audit): boolean {
	const latest = steps.at(-1);
	return checks !== null && !!latest?.ruling && checks.after !== latest.name;
}

/** Something is under way, or the model has to judge what the round brought. */
function waits(state: RunState): boolean {
	return openAuditStop(state) !== null || isBusy(state, state.audits.at(-1)?.checks ?? null);
}

/** Something is under way, or a red check has to be compared with the baseline first. */
export function isBusy(state: RunState, checks: CheckRun | null): boolean {
	return state.doing.length > 0 || (checks !== null && verdict(state, checks).undecided.length > 0);
}

/** A step that belongs to no plan. round: the round's g, or the delivery's d. */
export function launchOutside(round: number, step: string, kind: StepKind, check: string | null = null): Launch {
	return { do: "launch", step, kind, plan: null, round, ...(check !== null && { check }) };
}

/** The step to launch again because its session did not open, or else the session for the next prompt check: `<name>-check<k>`. */
export function sessionDue(name: string, round: number, place: { steps: Step[]; checks: CheckRun | null }): Launch | null {
	const { steps, checks } = place;
	const unopened = toOpenAgain(place);
	if (unopened) return launchOutside(round, unopened.name, unopened.kind, unopened.check);
	const due = checks && promptDue(checks, steps);
	return due === null ? null : launchOutside(round, `${name}-check${steps.filter((s) => s.kind === "check").length + 1}`, "check", due);
}

/** What is left to do in a round. Null: nothing. */
function roundWork(state: RunState, round: Audit): Work | null {
	const { g, steps, gaps, incomplete, checks } = round;
	if (checks && outdatedIn(state, checks).length) return { do: "verify", plan: "end" };
	const session = sessionDue(`end${g}`, g, round);
	if (session) return session;
	if (!gaps && !incomplete) return launchOutside(g, nextName(`audit${g}`, steps, "audit", g), "audit");
	if (checks) return null;
	return asksForChecks(state, round) ? { do: "verify", plan: "end" } : null;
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
