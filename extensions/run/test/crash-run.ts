/**
 * The runs of the crash test, each in a thread of its own: git blocks the thread that calls it, so
 * within one thread many runs only wait for each other.
 */
import { once } from "node:events";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { outcome } from "../core/outcome.ts";
import { stepOf } from "../core/plans.ts";
import type { RunEvent } from "../core/protocol.ts";
import type { CheckRun, Delivery, PromptCheck, Step } from "../core/state.ts";
import { blockers, draft } from "./host.ts";
import { commit, git } from "./repo.ts";
import { aCheck, isOpen, LONG_MS, type Sim, simulate, type Simulated, until } from "./sim.ts";

/** Only plan 1 needs it, and each round at the end. */
const look = (at: PromptCheck["at"]): PromptCheck => ({ name: "look", source: "AGENTS.md", at, paths: ["p1-*"], prompt: "/skill:look" });
const load = aCheck({ name: "load", at: ["end"], command: "test -f p1-execute.txt" });

/** The owner commits to the main branch while the run is at its first audit. */
const ownerCommits = (sim: Sim, files: Record<string, string>) => void commit(sim.run.main_checkout, files, "the owner's");

const RUNS = {
	/** After the report the owner gives feedback, and then orders the merge into a main branch that has moved. */
	one_lane: {
		plans: [draft("a", { stop_point: null }), draft("b", { depends_on: [1] })],
		checks: [aCheck(), load, look(["plan", "end"])],
		play: (step, _, sim) => {
			if (step === "p1-review1" || step === "p1-check1") return blockers(1);
			if (step !== "audit1") return {};
			ownerCommits(sim, { "other.txt": "x\n" });
			return { gaps: ["g"] };
		},
		then: [{ do: "feedback", scope: "Make it blue.", paths: [] }, { do: "integrate" }],
	},
	/** Its merge into the main branch needs a session for the conflict, and two for the prompt check: the first one fails. */
	delivery: {
		plans: [draft("a")],
		checks: [aCheck({ fresh: true }), look(["plan"])],
		play: async (step, _, sim) => {
			if (step === "audit1") ownerCommits(sim, { "p1-execute.txt": "the owner's\n", "other.txt": "x\n" });
			// So that a session of the merge is still at work when the next host comes.
			else if (step.startsWith("main1-")) await until(() => stepOf(sim.run, step)!.step.handle !== null, "its host", LONG_MS);
			return step === "main1-check1" ? { status: "failed" } : {};
		},
		then: [{ do: "integrate" }],
	},
	/** The same with a main branch that git merges by itself. */
	easy_delivery: {
		plans: [draft("a")],
		play: (step, _, sim) => {
			if (step === "audit1") ownerCommits(sim, { "other.txt": "x\n" });
			return {};
		},
		then: [{ do: "integrate" }],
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

const stepsOf = (steps: Step[]) => steps.map((s) => [s.name, s.report?.status, s.reopened]);
const checksOf = (run: CheckRun | null) =>
	run && [run.stage, run.after, run.prompts, run.compared, run.results.map((r) => [r.check, r.ok, r.step])];
const deliveryOf = ({ moved, conflict, steps, checks, result }: Delivery) =>
	[moved, conflict, stepsOf(steps), checksOf(checks), result && "commit" in result ? { stayed: result.stayed } : result];
const lines = (repo: string, ...args: string[]) => git(repo, ...args).split("\n");

/** The report without what no two runs have in common: commits, times, durations and paths. Of a step's file the part from `steps/` on stays. */
const reportOf = (text: string) =>
	text
		.replace(/(?<=[\s`(])\/[^\s`)]+(?=\/steps\/)/g, "<path>")
		.replace(/(?<=[\s`(])\/[^\s`)]+\/[^\s`)]+/g, "<path>")
		.replace(/\b[0-9a-f]{40}\b/g, "<commit>")
		.replace(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "<time>")
		.replace(/(\d+ h )?\d+ min\b/g, "<duration>");

/** An event's type, and the step or plan that it is about. */
const named = (e: RunEvent) => [e.type, "step" in e ? e.step : "plan" in e ? e.plan : ""].join(" ").trim();

/** What must be the same whenever the host was stopped: no times, ids, handles, commits and logs. */
function essence({ run, sim, repo, report }: Awaited<ReturnType<typeof simulate>>) {
	const demo = run.deliveries.length ? "main^2" : "demo"; // that merge removes the branch
	return {
		outcome: outcome(run),
		plans: run.plans.map((p) => [
			p.slug, p.status, stepsOf(p.steps), p.findings.map((f) => [f.id, f.by, f.answer?.result, f.rechecked]), p.check_runs.map(checksOf),
		]),
		audits: run.audits.map((a) => [a.g, a.gaps, a.gap_plan, a.closed, a.incomplete, stepsOf(a.steps), checksOf(a.checks)]),
		orders: run.resumed.map(({ by, text }) => [by, text]),
		deliveries: run.deliveries.map(deliveryOf),
		warnings: run.warnings,
		choices: run.choices,
		doing: run.doing,
		report: reportOf(report),
		opened: sim.opened,
		merges: lines(repo, "log", "--first-parent", "--merges", "--reverse", "--format=%s", demo),
		files: lines(repo, "ls-tree", "-r", "--name-only", demo),
		main: lines(repo, "log", "--first-parent", "--reverse", "--format=%s", "main"),
		main_files: lines(repo, "ls-tree", "-r", "main"), // with a hash of each file's text
		branches: lines(repo, "branch", "--format=%(refname:short)"),
		worktrees: lines(repo, "worktree", "list", "--porcelain").filter((line) => line.startsWith("worktree ")).length,
		status: git(repo, "status", "--porcelain"),
	};
}

export type RunName = keyof typeof RUNS;
type Asked = { name: RunName } & Pick<Simulated, "stop_after" | "stop_in" | "then">;
type Told = { essence: ReturnType<typeof essence>; events: string[] };

/** Rejects with what went wrong in the thread. */
export async function runInThread(name: RunName, stop: Omit<Asked, "name"> = {}): Promise<Told> {
	const thread = new Worker(new URL(import.meta.url), { workerData: { name, ...stop } satisfies Asked });
	const [[told]] = await Promise.all([once(thread, "message"), once(thread, "exit")]);
	return told;
}

if (!isMainThread) {
	const { name, ...stop }: Asked = workerData;
	const ends: (() => unknown)[] = [];
	try {
		const all = await simulate({ after: (fn) => void ends.push(fn) }, { ...RUNS[name], ...stop });
		parentPort!.postMessage({ essence: essence(all), events: all.events.map(named) } satisfies Told);
	} finally {
		for (const end of ends) await end();
	}
}
