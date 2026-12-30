/**
 * Which plan may start next, and in which lane.
 *
 * 1. Candidates are the pending plans whose dependencies are all merged, lowest number first.
 * 2. Without a free lane, none. A lane above a cap that was lowered counts as long as a plan runs in it.
 * 3. While no plan runs, the first candidate starts in lane 0.
 * 4. None while a running plan must run alone or has no paths.
 * 5. Otherwise the first candidate that has paths, need not run alone, and writes nowhere a running
 *    plan writes. It takes the lowest free lane.
 */
import { maxLanes, type Plan, type RunState } from "./state.ts";

/** A plan with a stop point runs alone: when the point is met, no other plan is half done. */
export function isExclusive(plan: Plan): boolean {
	return plan.stop_point !== null;
}

/** Same path, one inside the other, or the whole repo. */
function overlap(a: string, b: string): boolean {
	const [x, y] = [a, b].map((path) => path.replace(/^\.\//, "").replace(/\/$/, ""));
	const whole = (path: string) => path === "." || path === "";
	return x === y || whole(x) || whole(y) || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** Neither must run alone, both have paths, and they write nowhere the same. */
function fitTogether(a: Plan, b: Plan): boolean {
	return [a, b].every((p) => !isExclusive(p) && p.paths.length > 0) && !a.paths.some((x) => b.paths.some((y) => overlap(x, y)));
}

export function nextPlan(state: RunState): { plan: number; lane: number } | null {
	const running = state.plans.filter((p) => p.status === "running");
	const taken = new Set(running.map((p) => p.lane ?? 0));
	const cap = maxLanes(state.setup);
	let lane = 0;
	while (taken.has(lane)) lane++;
	if (cap !== null && taken.size >= cap) return null;

	const merged = new Set(state.plans.filter((p) => p.status === "merged").map((p) => p.n));
	const candidates = state.plans
		.filter((p) => p.status === "pending" && p.depends_on.every((n) => merged.has(n)))
		.sort((a, b) => a.n - b.n);
	if (!running.length) return candidates.length ? { plan: candidates[0].n, lane: 0 } : null;
	const free = candidates.find((p) => running.every((other) => fitTogether(p, other)));
	return free ? { plan: free.n, lane } : null;
}

/**
 * The running plans that may work now, lowest number first. A ruling can open plans again that ran one after the other, so
 * they do not all fit beside each other.
 *
 * 1. First come the plans that something is under way for, and the one that holds the steps up to its merge.
 * 2. Then the others. Both lowest number first.
 * 3. The first one works, and each later one that may run beside those taken so far, by the rules of `nextPlan`: its lane is
 *    free, none of them needs to run alone or lacks paths, and it writes nowhere they write.
 *
 * Without 1, a plan with a lower number that could work now would begin beside such a plan, or wait forever for its merge.
 */
export function working({ plans, doing, integrating }: RunState): Plan[] {
	const goesFirst = ({ n }: Plan) => n === integrating || doing.some(({ work }) => "plan" in work && work.plan === n);
	const running = plans.filter((p) => p.status === "running").sort((a, b) => a.n - b.n);
	const taken: Plan[] = [];
	for (const plan of [...running.filter(goesFirst), ...running.filter((p) => !goesFirst(p))])
		if (taken.every((p) => (p.lane ?? 0) !== (plan.lane ?? 0) && fitTogether(p, plan))) taken.push(plan);
	return taken.sort((a, b) => a.n - b.n);
}
