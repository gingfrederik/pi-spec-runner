/**
 * The runs of the crash test, each in a thread of its own: git blocks the thread that calls it, so
 * within one thread many runs only wait for each other.
 */
import { once } from "node:events";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { outcome } from "../core/outcome.ts";
import type { RunEvent } from "../core/protocol.ts";
import { blockers, draft } from "./host.ts";
import { git } from "./repo.ts";
import { aCheck, isOpen, LONG_MS, simulate, type Simulated, until } from "./sim.ts";

const RUNS = {
	one_lane: {
		plans: [draft("a", { stop_point: null }), draft("b", { depends_on: [1] })],
		play: (step) => (step === "p1-review1" ? blockers(1) : step === "audit1" ? { gaps: ["g"] } : {}),
	},
	/** Both lanes are busy at once, and plan 1 is always the first to merge. */
	two_lanes: {
		lanes: 2,
		plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })],
		install: "echo installed", // with it, and with a check that always runs, no work is over at once
		checks: [aCheck({ fresh: true })],
		play: async (step, _, sim) => {
			if (step === "p1-plan") await until(() => isOpen(sim, "p2-plan"), "a step in the other lane", LONG_MS);
			if (step === "p2-execute") await until(() => sim.run.plans[0].status === "merged", "the first merge", LONG_MS);
			return {};
		},
	},
} satisfies Record<string, Simulated>;

/** What must be the same whenever the host was stopped: no times, ids, handles, hashes and logs. */
const essence = ({ run, sim, repo }: Awaited<ReturnType<typeof simulate>>) => ({
	outcome: outcome(run),
	plans: run.plans.map((p) => [
		p.slug, p.status, p.steps.map((s) => [s.name, s.report?.status, s.reopened]), p.findings.map((f) => [f.id, f.answer?.result]),
		p.check_runs.map((c) => [c.stage, c.after]),
	]),
	audits: run.audits.map((a) => [a.g, a.gaps, a.gap_plan, a.steps.length]),
	doing: run.doing,
	opened: sim.opened,
	merges: git(repo, "log", "--first-parent", "--merges", "--reverse", "--format=%s", "demo").split("\n"),
	files: git(repo, "ls-tree", "-r", "--name-only", "demo").split("\n"),
});

type Asked = { name: keyof typeof RUNS } & Pick<Simulated, "stop_after" | "stop_in">;
type Told = { essence: ReturnType<typeof essence>; events: RunEvent["type"][] };

/** Rejects with what went wrong in the thread. */
export async function runInThread(name: Asked["name"], stop: Omit<Asked, "name"> = {}): Promise<Told> {
	const thread = new Worker(new URL(import.meta.url), { workerData: { name, ...stop } satisfies Asked });
	const [[told]] = await Promise.all([once(thread, "message"), once(thread, "exit")]);
	return told;
}

if (!isMainThread) {
	const { name, ...stop }: Asked = workerData;
	const ends: (() => unknown)[] = [];
	try {
		const all = await simulate({ after: (fn) => void ends.push(fn) }, { ...RUNS[name], ...stop });
		parentPort!.postMessage({ essence: essence(all), events: all.events.map((e) => e.type) } satisfies Told);
	} finally {
		for (const end of ends) await end();
	}
}
