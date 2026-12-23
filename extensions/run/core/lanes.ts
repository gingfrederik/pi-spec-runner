/**
 * Which plan may start next, and in which lane.
 *
 * 1. Candidates are the pending plans whose dependencies are all merged, lowest number first.
 * 2. Without a free lane, none.
 * 3. While no plan runs, the first candidate starts in lane 0.
 * 4. None while a running plan must run alone or has no paths, or while another run is active.
 * 5. Otherwise the first candidate that has paths, need not run alone, and writes nowhere a running
 *    plan writes. It takes the lowest free lane.
 */
import type { Plan, RunState } from "./state.ts";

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

export function nextPlan(state: RunState, otherRunActive: boolean): { plan: number; lane: number } | null {
	const running = state.plans.filter((p) => p.status === "running");
	const taken = running.map((p) => p.lane ?? 0);
	const lanes = state.setup?.lane_env.length ?? 1;
	const lane = Array.from({ length: lanes }, (_, i) => i).find((i) => !taken.includes(i));
	if (lane === undefined) return null;

	const merged = new Set(state.plans.filter((p) => p.status === "merged").map((p) => p.n));
	const candidates = state.plans
		.filter((p) => p.status === "pending" && p.depends_on.every((n) => merged.has(n)))
		.sort((a, b) => a.n - b.n);
	if (!running.length) return candidates.length ? { plan: candidates[0].n, lane: 0 } : null;
	if (otherRunActive || running.some((p) => isExclusive(p) || !p.paths.length)) return null;

	const used = running.flatMap((p) => p.paths);
	const free = candidates.find(
		(p) => !isExclusive(p) && p.paths.length && !p.paths.some((path) => used.some((other) => overlap(path, other))),
	);
	return free ? { plan: free.n, lane } : null;
}
