/** What the run does next. No side effects: the host does it, and `apply` records it. */
import { hasRedfix, lastRun, promptDue, verdict } from "./checks.ts";
import { dueDecisions, talk } from "./decisions.ts";
import { nextPlan } from "./lanes.ts";
import { plansDone, runOver } from "./outcome.ts";
import { isDoing, isTail, lastReview, openAuditStop, openFindings } from "./plans.ts";
import type { Action, Facts, Launch, Work } from "./protocol.ts";
import type { Plan, RunState, StepKind } from "./state.ts";

const MAX_ROUNDS = 3;

export function decide(state: RunState, facts: Facts): Action[] {
	if (state.ended) return [];
	const answers = state.questions
		.filter((q) => q.answer !== null && !q.delivered && isDoing(state, q.step))
		.map((q): Action => ({ do: "write_answer", question: q.id }));
	const said = talk(state, facts);
	return [...answers, ...(said ? [said] : []), ...nextWorks(state, facts)];
}

function nextWorks(state: RunState, facts: Facts): Work[] {
	if (runOver(state)) return state.opening && !isDoing(state, "write_report") ? [{ do: "write_report" }] : [];
	if (!state.setup || state.halt) return [];
	if (!state.baseline) return isDoing(state, "baseline") ? [] : [{ do: "baseline" }];
	if (plansDone(state)) return state.doing.length || openAuditStop(state) ? [] : [auditWork(state)];

	// Starting and merging a plan both change the git directory that all worktrees share: one at a time.
	const starting = state.doing.some(({ work }) => work.do === "start_plan");
	const works: Work[] = [];
	let holder = state.integrating;
	for (const plan of state.plans.filter((p) => p.status === "running").sort((a, b) => a.n - b.n)) {
		const busy = state.doing.some(({ work }) => "plan" in work && work.plan === plan.n);
		const work = busy ? null : planWork(state, plan, facts);
		if (!work || (isTail(work) && holder !== null && holder !== plan.n)) continue;
		if (isTail(work)) holder = plan.n;
		if (work.do !== "merge" || !starting) works.push(work);
	}
	const gitBusy = starting || [...state.doing.map((d) => d.work), ...works].some((w) => w.do === "merge");
	// What the last merge showed can halt the run or change the plans.
	const unsettled = dueDecisions(state).some((d) => d.kind === "stop_check" || d.kind === "revise");
	const next = gitBusy || unsettled ? null : nextPlan(state, facts.other_run_active);
	if (next) works.push({ do: "start_plan", ...next });
	return works;
}

/** The next audit, or the last one again when its session did not open or it did not finish. */
function auditWork(state: RunState): Launch {
	const last = state.audits.at(-1);
	const step = last?.steps.at(-1);
	const launch = (name: string, round: number): Launch => ({ do: "launch", step: name, kind: "audit", plan: null, round });
	if (!last || !step || last.gaps) return launch(`audit${(last?.g ?? 0) + 1}`, (last?.g ?? 0) + 1);
	return launch(step.report ? `audit${last.g}-2` : step.name, last.g);
}

/** The next work of a running plan. It follows from what the plan did last. */
function planWork(state: RunState, plan: Plan, facts: Facts): Work | null {
	const { n } = plan;
	const launch = (kind: StepKind, round: number | null = null, check: string | null = null): Launch => ({
		do: "launch",
		step: `p${n}-${kind}${round ?? ""}`,
		kind,
		plan: n,
		round,
		...(check !== null && { check }),
	});
	const verify: Work = { do: "verify", plan: n, stage: "merge" };
	const run = lastRun(plan);
	const latest = plan.steps.at(-1);
	if (!run) return { do: "verify", plan: n, stage: "start" };
	const checks = verdict(state, run);
	if (!latest) return checks.green ? launch("plan") : null;
	if (!latest.report) return launch(latest.kind, latest.round, latest.check);
	if (latest.report.status !== "done") return null;
	const last = plan.steps.findLast((s) => s.kind !== "check")!; // a check changes nothing
	if (run.after === last.name) {
		if (checks.undecided.length) return null;
		const due = promptDue(run, plan.steps);
		if (due !== null) return launch("check", plan.steps.filter((s) => s.kind === "check").length + 1, due);
		if (checks.green) return { do: "merge", plan: n };
		return checks.failing.length && !hasRedfix(plan) ? launch("redfix") : null;
	}
	/** After a fix or a redfix: a blocking finding brings the next review round, while one is left. */
	const nextRound = (blocking: boolean): Work => {
		const round = lastReview(plan)?.round ?? 0;
		return blocking && round < MAX_ROUNDS ? launch("review", round + 1) : verify;
	};
	switch (last.kind) {
		case "plan":
			return launch("execute");
		case "execute":
			return facts.behind.includes(n) ? launch("sync") : launch("review", 1);
		case "sync":
			return launch("review", 1);
		case "review":
			return openFindings(plan).length ? launch("fix", last.round) : verify;
		case "fix":
			return nextRound(plan.findings.some((f) => f.blocking && (!f.answer || f.answer.by === last.name)));
		default: // a redfix
			return nextRound(openFindings(plan).some((f) => f.blocking));
	}
}
