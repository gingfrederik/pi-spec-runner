/** What the run does next. No side effects: the host does it, and `apply` records it. */
import { deliveryWork, openDelivery } from "./after.ts";
import { beginsRed, lastRun, mayCheckAgain, outdatedIn, promptDue, redNow, verdict } from "./checks.ts";
import { dueDecisions, talk } from "./decisions.ts";
import { endWork } from "./end.ts";
import { nextPlan, working } from "./lanes.ts";
import { plansDone, runOver } from "./outcome.ts";
import { isDoing, isFinishedReview, isTail, lastReview, nextName, openFindings, stopIsOpen } from "./plans.ts";
import { aboutStep, isHeld, lastProblem, problemOf } from "./problems.ts";
import type { Action, Facts, Launch, Work } from "./protocol.ts";
import type { Finding, Plan, RunState, Step, StepKind } from "./state.ts";

const MAX_ROUNDS = 3;
/** Of one plan since the owner's last order. The run itself moves the integration branch under a plan at most once in that time. */
const MAX_SYNCS = 3;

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
	if (!state.baseline) return isDoing(state, "baseline") || isHeld(state, null) ? [] : [{ do: "baseline" }];
	if (plansDone(state)) {
		const work = endWork(state, facts);
		return work ? [work] : [];
	}
	// A ruling can open a plan with a stop point and another one again together. When the point is met, that one must not have gone on.
	if (state.plans.some((p) => p.status === "merged" && stopIsOpen(state, p))) return [];

	// Starting and merging a plan both change the git directory that all worktrees share: one at a time.
	const works: Work[] = [];
	const underWay = (kind: "start_plan" | "merge") => [...state.doing.map((d) => d.work), ...works].some((w) => w.do === kind);
	const gitBusy = () => underWay("start_plan") || underWay("merge");
	let holder = state.integrating;
	for (const plan of working(state)) {
		const busy = state.doing.some(({ work }) => "plan" in work && work.plan === plan.n);
		const work = busy ? null : planWork(state, plan, facts);
		if (!work || (isTail(work) && holder !== null && holder !== plan.n)) continue;
		if (isTail(work)) holder = plan.n;
		const waits = (work.do === "merge" && underWay("start_plan")) || (work.do === "start_plan" && gitBusy());
		if (!waits) works.push(work);
	}
	// What the last merge showed can halt the run or change the plans.
	const unsettled = dueDecisions(state).some((d) => d.kind === "stop_check" || d.kind === "revise");
	const next = gitBusy() || unsettled ? null : nextPlan(state);
	if (next) works.push({ do: "start_plan", ...next });
	return works;
}

/** The next work of a running plan. It follows from what the plan did last, and from what the orchestrator said about its last problem. */
function planWork(state: RunState, plan: Plan, facts: Facts): Work | null {
	const { n, steps } = plan;
	if (isHeld(state, n)) return null;
	const launch = (kind: StepKind, round: number | null = null, check: string | null = null, problem?: string): Launch => ({
		do: "launch",
		step: nextName(`p${n}-${kind}${round ?? ""}`, steps, kind, round),
		kind,
		plan: n,
		round,
		...(check !== null && { check }),
		...(problem !== undefined && { problem }),
	});
	const verify = (stage: "start" | "merge"): Work => ({ do: "verify", plan: n, stage });
	if (!plan.worktree) return { do: "start_plan", plan: n, lane: plan.lane ?? 0 }; // it could not start, and that is done again
	const run = lastRun(plan);
	if (!run) return verify("start");
	/** The setup got or changed one of the checks, or a variable, since they ran (`outdatedIn`): they all run again, and no session opens for this run. */
	const outdated = outdatedIn(state, run).length > 0;
	const launchCheck = (name: string | null) => (outdated ? verify("merge") : launch("check", steps.filter((s) => s.kind === "check").length + 1, name));
	/** The same step under its next name. */
	const redo = (step: Step) => (step.kind === "check" ? launchCheck(step.check) : launch(step.kind, step.round, null, step.problem));
	const latest = steps.at(-1);
	// The checks ran again after a check's session that did not end well, or did not open. That run says what is left to do.
	const settled = latest?.kind === "check" && run.after === latest.name;
	if (latest?.kind === "check" && !latest.report && outdated) return verify("merge");
	if (latest && !settled && !latest.report) return { ...launch(latest.kind, latest.round, latest.check, latest.problem), step: latest.name }; // its session did not open
	const problem = lastProblem(state, n);
	if (problem?.resolution?.do === "repair" && !steps.some((s) => s.problem === problem.id)) return launch("repair", null, null, problem.id);
	if (latest && !settled && aboutStep(state, latest.name)?.resolution?.do === "again") return redo(latest);
	if (latest && !settled && latest.report!.status !== "done" && latest.ruling === null) return null;
	// After a ruling a check is still due below, under its next number.
	if (latest && latest.ruling !== null && latest.kind !== "check") return redo(latest);

	const checks = verdict(state, run);
	// What is red here has no open problem, or the plan would be held. It was answered with `again`, or the setup changed: the checks run again.
	if (steps.every((s) => s.kind === "repair")) {
		// The plan has not begun: whatever a repair did, nothing is built.
		if (outdated || (latest && run.after !== latest.name)) return verify("start");
		if (checks.undecided.length) return null;
		return checks.green || beginsRed(state, plan) ? launch("plan") : verify("start");
	}
	const last = steps.findLast((s) => s.kind !== "check")!; // a check changes nothing
	const since = steps.slice(steps.findIndex((s) => s.name === run.after) + 1);
	if (since.every((s) => s.kind === "check")) {
		if (outdated) return verify("merge");
		if (checks.undecided.length) return null;
		// A red command is asked about before the prompt checks. They would not make it green.
		if (redNow(state, run, steps).length) return verify("merge");
		const due = promptDue(run, steps);
		// The owner can have worked there, for example before a ruling. A repair is followed by the checks anyway.
		if ((due !== null || checks.green) && facts.stale.includes(n) && mayCheckAgain(state, plan)) return verify("merge");
		if (due !== null) return launchCheck(due);
		if (!checks.green) return null;
		return facts.behind.includes(n) && maySync(state, plan) ? launch("sync") : { do: "merge", plan: n };
	}
	/** The next review round, while one is left: after a sync, and after a fix or a repair when there is a blocking finding. */
	const nextRound = (due: boolean): Work => {
		const round = lastReview(plan)?.round ?? 0;
		return due && round < MAX_ROUNDS ? launch("review", round + 1) : verify("merge");
	};
	const unseen = steps.slice(steps.findLastIndex(isFinishedReview) + 1).map((s) => s.name);
	/** By a step after the last review. That can be an earlier one than the last: a repair answers what is open for the fix that failed. */
	const answeredSince = (f: Finding) => f.answer !== null && unseen.includes(f.answer.by);
	switch (last.kind) {
		case "plan":
			return launch("execute");
		case "execute":
			return facts.behind.includes(n) ? launch("sync") : launch("review", 1);
		case "sync":
			return nextRound(true);
		case "review":
			return openFindings(plan).length ? launch("fix", last.round) : verify("merge");
		case "fix":
			return nextRound(plan.findings.some((f) => f.blocking && (!f.answer || answeredSince(f))));
		default: {
			// A repair for a step is followed by that step. For a check's session the checks run again, as after any other repair.
			const about = problemOf(state, last.problem!)!;
			const failed = about.kind === "step" ? steps.find((s) => s.name === about.step)! : null;
			if (failed && failed.kind !== "check") return redo(failed);
			// It can answer what an earlier repair filed, and no check looks at that. A check's own findings it does.
			const repairs = steps.filter((s) => s.kind === last.kind).map((s) => s.name);
			return nextRound(plan.findings.some((f) => f.blocking && (!f.answer || (answeredSince(f) && repairs.includes(f.by)))));
		}
	}
}

/**
 * A plan can stay behind: someone else commits to the integration branch, or a sync session did not merge it. After the last
 * sync it merges all the same, and git says whether it can.
 */
function maySync({ started, resumed }: RunState, { steps }: Plan): boolean {
	const since = resumed.at(-1)?.at ?? started;
	return steps.filter((s) => s.kind === "sync" && s.started >= since).length < MAX_SYNCS;
}
