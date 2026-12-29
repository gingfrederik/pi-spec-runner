/**
 * What the owner orders after the report. The same run goes on, by a ruling on what halted it or was
 * dropped, or by feedback, and ends in a new report. From here on `decide` finds the next work as always.
 *
 * Or the run is merged into the main branch: a delivery. It syncs, checks what came out of that, and
 * merges, or it is refused with a reason. Nothing is repaired here: the owner reads why, and can give
 * feedback and order the merge again.
 */
import { pathProblems, setupPatchProblems } from "./answers.ts";
import { promptDue, redNow, replacedIn, verdict } from "./checks.ts";
import { isBusy, launchOutside, MAX_GAP_PLANS, sessionDue } from "./end.ts";
import { working } from "./lanes.ts";
import { addPlan, haltAt, inTail, lastEndStep, planOf, stopOf } from "./plans.ts";
import { reopen, toReopen } from "./problems.ts";
import type { SetupPatch, Work } from "./protocol.ts";
import { allowsParallel, deliveryTarget, type Delivery, type Plan, type RunState, type Step, type Time } from "./state.ts";
import { sameStopPoint } from "./stop.ts";

export type Order =
	| { do: "rule"; ruling: string; setup?: SetupPatch }
	| { do: "feedback"; scope: string; paths: string[] }
	| { do: "integrate"; target_branch?: string };

/** What stands in the way of the order, one string each; [] when it can be taken. */
export function orderProblems(state: RunState, order: Order): string[] {
	if (!state.ended) return ["The run has not ended yet."];
	const last = state.deliveries.at(-1);
	if (last?.result && "commit" in last.result)
		return [`The run is merged into ${deliveryTarget(state, last)} already, as ${last.result.commit}. Anything more needs a new run.`];
	switch (order.do) {
		case "rule":
			return [
				...(state.halt || toReopen(state).length
					? []
					: ["The run did not halt and no plan was dropped, so there is nothing to rule on: take it as feedback."]),
				...(order.ruling.trim() ? [] : ["The ruling is empty: write what the owner decided."]),
				...setupPatchProblems(state, order.setup),
			];
		case "feedback":
			return [
				...(state.halt ? ["Record the owner's ruling first."] : []),
				...(order.scope.trim() ? [] : ["The scope is empty: write what the owner wants to be different."]),
				...(allowsParallel(state) && !order.paths.length
					? ['Feedback needs paths, because this run allows parallel lanes: name what it writes, "." when unsure.']
					: []),
				...pathProblems(state, order.paths),
			];
		case "integrate": {
			const problems = state.head === state.base_commit ? ["No plan was merged, so there is nothing to merge."] : [];
			if (order.target_branch !== undefined) {
				const target = order.target_branch.trim();
				if (!target) problems.push("target_branch is empty: name an existing local branch, or leave it out.");
				else if (target === state.slug) problems.push(`target_branch cannot be the integration branch "${state.slug}".`);
			}
			return problems;
		}
	}
}

/**
 * Changes `s`: the owner ruled on what halted the run, or was dropped. What the halt had ended goes on, what stopped is done
 * again, and the orchestrator is asked again about each problem that ended in `halt` or `drop`.
 */
export function rule(s: RunState, ruling: string, at: Time): void {
	const { halt } = s;
	resume(s, "ruling", ruling, at);
	anew(s);
	s.halt = null;
	const what = !halt ? "what was dropped" : halt.words ? `the stop point “${halt.words}”` : "the halt";
	s.notes.push(`The owner ruled on ${what}: ${ruling}`);
	for (const plan of s.plans.filter((p) => p.why?.by === "stop")) {
		const step = plan.steps.at(-1)!;
		const { words = null } = step.report?.stop ?? {};
		if (plan.n === halt?.plan || (words !== null && words === halt?.words)) {
			step.ruling = ruling;
			// The stop point that ends the plan has its ruling now: nobody has to look at it after the merge.
			if (words !== null && plan.stop_point !== null && sameStopPoint(words, plan.stop_point)) plan.stop_met = true;
		} else
			// In the other lane, at another stop point: the owner has not ruled on that one.
			haltAt(s, { why: "stop_point", plan: plan.n, words, evidence: plan.why!.reason, at });
	}
	if (halt?.why === "stop_point" && halt.plan === null) lastEndStep(s).ruling = ruling;

	// A plan that was skipped for a dropped one was in no revision since: what merged meanwhile can change it. One that the halt
	// skipped needs none: it was pending at every merge, so it was in that revision, or that one is still due.
	const lastMerged = s.plans.filter((p) => p.merged).sort((a, b) => Date.parse(a.merged!.at) - Date.parse(b.merged!.at)).at(-1);
	if (lastMerged && s.plans.some((p) => p.status === "skipped" && p.why?.by === "dependency")) lastMerged.revision = "due";
	for (const plan of s.plans) {
		if (plan.status === "skipped") Object.assign(plan, { status: "pending", why: null });
		else if (goesOn(plan)) Object.assign(plan, { status: "running", why: null });
	}
	for (const { plan } of reopen(s, at)) if (plan !== null) Object.assign(planOf(s, plan), { status: "running", why: null });
	// It must merge before another plan moves the integration branch. A refused delivery can have moved that already: then it syncs again.
	// One that waits for its turn to work holds no place: a plan before it could need that.
	s.integrating = working(s).find((p) => p.steps.some(inTail))?.n ?? null;
}

/** Only the halt had blocked it, or the stop that has its ruling now. */
function goesOn({ why, steps }: Plan): boolean {
	return why?.by === "halt" || (why?.by === "stop" && steps.at(-1)!.ruling !== null);
}

/** Changes `s`: what the owner wants to be different becomes a plan. Reviews and audits hold the work against the notes too. */
export function feedBack(s: RunState, scope: string, paths: string[], at: Time): void {
	resume(s, "feedback", scope, at);
	anew(s);
	s.notes.push(scope);
	const k = s.plans.filter((p) => p.kind === "feedback").length + 1;
	addPlan(s, "feedback", { slug: `feedback-${k}`, scope, paths });
}

/** Changes `s`: the run goes on. */
function resume(s: RunState, by: RunState["resumed"][number]["by"], text: string, at: Time): void {
	s.resumed.push({ ended: s.ended!, at, by, text });
	s.ended = null;
}

/** Changes `s`: there is work on the plans again. */
function anew(s: RunState): void {
	Object.assign(s, { opening: null, gap_plans_left: MAX_GAP_PLANS });
}

/** Changes `s`: the owner wants the run merged into the target (or main) branch. The report keeps its opening lines. */
export function deliver(s: RunState, at: Time, target?: string): void {
	resume(s, "merge", "", at);
	const trimmed = target?.trim();
	s.deliveries.push({
		d: s.deliveries.length + 1,
		...(trimmed && { target: trimmed }),
		moved: null,
		conflict: null,
		steps: [],
		checks: null,
		result: null,
	});
}

/** The last one, while it has no result. */
export function openDelivery(state: RunState): Delivery | null {
	const last = state.deliveries.at(-1);
	return last && !last.result ? last : null;
}

/** How a session that merged the main branch ended, when that was not well. Null: it is done, and found nothing that must not merge. */
export function badSync(step: Step): string | null {
	const { name, report } = step;
	const stop = stopOf(step);
	if (stop) return `${name} stopped: ${stop.evidence}`;
	const { status, summary, findings = [] } = report!;
	if (status !== "done") return `${name} ${status}: ${summary}`;
	const blocking = findings.filter((f) => f.blocking).map((f) => f.text);
	return blocking.length ? `${name} found: ${blocking.join("; ")}` : null;
}

/** The delivery whose sync step ran last and reported. */
export function lastSyncDelivery({ deliveries }: RunState): Delivery | undefined {
	return deliveries.findLast((d) => d.steps.some((s) => s.kind === "sync" && s.report));
}

/**
 * The same for the last such session of the run. Its merge can be in the integration branch: then git has nothing left to do,
 * and no check needs to see what is wrong with it. So the next order has a session look at it, whatever was done since.
 */
export function openSync({ deliveries }: RunState): string | null {
	const last = deliveries.flatMap((d) => d.steps).findLast((s) => s.kind === "sync" && s.report);
	return last ? badSync(last) : null;
}

/** The next work of the open delivery. */
export function deliveryWork(state: RunState): Work | null {
	const delivery = openDelivery(state);
	if (!delivery || isBusy(state, delivery.checks)) return null;
	const { d, moved, conflict, steps, checks } = delivery;
	if (checks && replacedIn(state, checks).length) return { do: "verify", plan: "main" };
	const session = sessionDue(`main${d}`, d, delivery);
	if (session) return session;
	// Git goes first: it also ends what an earlier session left unfinished.
	const needs_session = conflict !== null || (moved !== null && openSync(state) !== null);
	if (needs_session && !steps.length) return launchOutside(d, `main${d}-sync`, "sync");
	if (moved === null) return { do: "sync_main" };
	if (!checks) return { do: "verify", plan: "main" };
	return verdict(state, checks).green ? { do: "merge_main" } : null;
}

/** Changes `delivery`: git could not sync by itself. After its session that is the end. */
export function takeConflict(delivery: Delivery, reason: string): void {
	const { steps } = delivery;
	if (steps.length) refuse(delivery, `still a conflict after ${steps.at(-1)!.name}: ${reason}`);
	else delivery.conflict = reason;
}

/** Changes `delivery`: the main branch stays as it is. */
export function refuse(delivery: Delivery, reason: string): void {
	delivery.result = { refused: reason };
}

/** Changes `s`: refuses the delivery when its checks are not green. `apply` calls it after every event. */
export function refuseWhenRed(s: RunState): void {
	const delivery = openDelivery(s);
	if (!delivery?.checks || s.doing.length || replacedIn(s, delivery.checks).length) return; // replaced: they run again first
	const { checks, steps } = delivery;
	const red = redNow(s, checks, steps);
	const lost = promptDue(checks, steps) === null ? verdict(s, checks).missing : [];
	const why = [...(red.length ? [`red: ${red.join(", ")}`] : []), ...(lost.length ? [`did not finish: ${lost.join(", ")}`] : [])];
	if (why.length) refuse(delivery, why.join("; "));
}
