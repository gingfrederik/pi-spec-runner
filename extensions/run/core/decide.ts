/** What the run does next. No side effects: the host does it, and `apply` records it. */
import { deliveryWork, openDelivery } from "./after.ts";
import { hasRedfix, lastRun, promptDue, verdict } from "./checks.ts";
import { dueDecisions, talk } from "./decisions.ts";
import { endWork } from "./end.ts";
import { nextPlan } from "./lanes.ts";
import { plansDone, runOver } from "./outcome.ts";
import { isDoing, isTail, lastReview, nextName, openFindings } from "./plans.ts";
import type { Action, Facts, Launch, Work } from "./protocol.ts";
import type { Finding, Plan, RunState, StepKind } from "./state.ts";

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
	// The run is over, or halted: the owner ordered this all the same.
	if (openDelivery(state)) {
		const work = deliveryWork(state);
		return work ? [work] : [];
	}
	if (runOver(state)) return state.opening && !isDoing(state, "write_report") ? [{ do: "write_report" }] : [];
	if (!state.setup || state.halt) return [];
	if (!state.baseline) return isDoing(state, "baseline") ? [] : [{ do: "baseline" }];
	if (plansDone(state)) {
		const work = endWork(state);
		return work ? [work] : [];
	}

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

/** The next work of a running plan. It follows from what the plan did last. */
function planWork(state: RunState, plan: Plan, facts: Facts): Work | null {
	const { n } = plan;
	const launch = (kind: StepKind, round: number | null = null, check: string | null = null): Launch => ({
		do: "launch",
		step: nextName(`p${n}-${kind}${round ?? ""}`, plan.steps, kind, round),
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
	const { kind, round, check, report, ruling } = latest;
	if (!report) return { ...launch(kind, round, check), step: latest.name }; // its session did not open
	if (report.status !== "done" && ruling === null) return null;
	// A check that is done again is still due below, under its next number.
	if (ruling !== null && kind !== "check") return launch(kind, round);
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
	const answeredNow = (f: Finding) => f.answer?.by === last.name;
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
			return nextRound(plan.findings.some((f) => f.blocking && (!f.answer || answeredNow(f))));
		default: {
			// A redfix that is done again answers what the stopped one filed, and no check looks at that. A check's own findings it does.
			const redfixes = plan.steps.filter((s) => s.kind === "redfix").map((s) => s.name);
			return nextRound(plan.findings.some((f) => f.blocking && (!f.answer || (answeredNow(f) && redfixes.includes(f.by)))));
		}
	}
}
