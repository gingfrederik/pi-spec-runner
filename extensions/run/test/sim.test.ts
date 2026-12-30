/** Whole runs in a real repo with a real check: only the sessions and the model are fakes. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { outcome } from "../core/outcome.ts";
import { isTail, planOf, stepOf } from "../core/plans.ts";
import type { RunEvent } from "../core/protocol.ts";
import type { RunState } from "../core/state.ts";
import { writeJson } from "../io/dir.ts";
import { blockers, draft, stopAt } from "./host.ts";
import { commit, git, until, write } from "./repo.ts";
import { aCheck, isOpen, LONG_MS, type Sim, simulate, type Simulated } from "./sim.ts";

const STOP = "Stop and report when the price is over 200 dollars.";
type Ended = Awaited<ReturnType<typeof simulate>>;

const statuses = (run: RunState) => run.plans.map((p) => p.status);
const steps = (run: RunState, n: number) => planOf(run, n).steps.map((s) => s.name);
const stages = (run: RunState, n: number) => planOf(run, n).check_runs.map((r) => [r.stage, r.after, r.results.every(({ ok }) => ok)]);
const merges = (repo: string) => git(repo, "log", "--first-parent", "--merges", "--reverse", "--format=%s", "demo").split("\n");
const branches = (repo: string) => git(repo, "branch", "--format=%(refname:short)").split("\n").sort();
const worktrees = (repo: string) => git(repo, "worktree", "list", "--porcelain").match(/^worktree .*/gm)!.length;
/** The part of the report that the owner sees first. */
const top = (report: string) => report.split("\n").slice(0, 10).join("\n");

/** What the step leaves in its worktree. Its commit takes it along. */
const leave = (sim: Sim, step: string, files: Record<string, string>) => write(stepOf(sim.run, step)!.plan!.worktree!, files);

/** Where in `events` something was recorded. */
function at(events: RunEvent[], is: (e: RunEvent) => boolean): number {
	const i = events.findIndex(is);
	assert.notEqual(i, -1);
	return i;
}
const launched = (events: RunEvent[], step: string) => at(events, (e) => e.type === "launched" && e.step === step);
const reported = (events: RunEvent[], step: string) => at(events, (e) => e.type === "reported" && e.step === step);
const mergedAt = (events: RunEvent[], n: number) => at(events, (e) => e.type === "merged" && e.plan === n);

function assertKept({ run, repo }: Ended, n: number): void {
	const { branch, worktree } = planOf(run, n);
	assert.ok(branches(repo).includes(branch!), `branch ${branch}`);
	assert.ok(fs.existsSync(`${worktree}/a.txt`), `worktree ${worktree}`);
}

test("one lane, two plans, one finding, and a later plan that is revised", async (t) => {
	const { run, repo, sim, report, events } = await simulate(t, {
		plans: [draft("a"), draft("b", { depends_on: [1] })],
		play: (step) => (step === "p1-review1" ? blockers(0, 1) : {}),
		answer: (d) => {
			const changes = [{ n: 2, carry: ["mind a"], scope: "b and more" }];
			return d.kind === "revise" ? { kind: "revise", changes, choices: [] } : undefined;
		},
	});
	assert.deepEqual(sim.opened, [
		"p1-plan", "p1-execute", "p1-review1", "p1-fix1", "p2-plan", "p2-execute", "p2-review1", "audit1",
	]);
	assert.deepEqual(merges(repo), ["Merge plan 1: a", "Merge plan 2: b"]);
	assert.equal(git(repo, "rev-parse", "main"), run.base_commit);
	assert.deepEqual([branches(repo), worktrees(repo), git(repo, "status", "--porcelain")], [["demo", "main"], 2, ""]);
	assert.deepEqual([planOf(run, 2).scope, planOf(run, 2).carried_over], ["b and more", ["mind a"]]);
	assert.ok(mergedAt(events, 1) < at(events, (e) => e.type === "decided" && e.decision.kind === "revise"));
	assert.deepEqual(stages(run, 1), [["start", null, true], ["merge", "p1-fix1", true]]);
	assert.deepEqual(outcome(run), { result: "complete", items: [] });
	assert.match(report, /^# demo: complete\n/);
});

test("a finding of the executor holds the merge", async (t) => {
	const { run, sim, dir } = await simulate(t, { plans: [draft("a")], play: (step) => (step === "p1-execute" ? blockers(1) : {}) });
	assert.deepEqual(sim.opened, ["p1-plan", "p1-execute", "p1-review1", "p1-fix1", "p1-review2", "audit1"]);
	assert.match(fs.readFileSync(path.join(dir.step("p1-fix1").root, "findings.md"), "utf8"), /## F1\n[\s\S]*filed by: p1-execute\n\nf0\n/);
	const { head } = stepOf(run, "p1-review1")!.step.report!;
	assert.match(fs.readFileSync(dir.step("p1-review2").launch, "utf8"), new RegExp(`/skill:code-review high ${head}\\.\\.HEAD\n`));
	assert.deepEqual(planOf(run, 1).unresolved_blocking, []);
});

/** The step rejects the finding and commits nothing. A fake session always commits, so this writes the report itself. */
function rejects(sim: Sim, step: string, id: string): "gone" {
	const answers = [{ id, result: "rejected", detail: "it is meant so" }];
	const report = { step, status: "done", summary: "", commits: [], decisions: [], manual_checks: [], notes: "", answers };
	writeJson(sim.dir.step(step).report, report);
	return "gone";
}

test("a review looks at what git has since the last round, whatever the steps' reports say", async (t) => {
	const { run, dir } = await simulate(t, {
		plans: [draft("a")],
		play: (step, time, sim) => {
			if (step === "p1-execute") leave(sim, step, { "health.txt": "bad\n" });
			if (step === "p1-repair") leave(sim, step, { "health.txt": "good\n" });
			if (step === "p1-repair") return { commits: [], ...blockers(1) };
			return step === "p1-fix2" ? rejects(sim, step, "F1") : {};
		},
	});
	assert.deepEqual(steps(run, 1), ["p1-plan", "p1-execute", "p1-review1", "p1-repair", "p1-review2", "p1-fix2", "p1-review3"]);
	const { head } = stepOf(run, "p1-review1")!.step.report!;
	const prompt = (step: string) => fs.readFileSync(dir.step(step).launch, "utf8");
	assert.match(prompt("p1-review2"), new RegExp(`/skill:code-review high ${head}\\.\\.HEAD\n`));
	assert.match(prompt("p1-review3"), /Nothing has changed since the last round\. Only confirm these findings\./);
});

test("a commit that the owner makes before a ruling is reviewed", async (t) => {
	const { run, dir } = await simulate(t, {
		plans: [draft("a")],
		play: (step, _, sim) => {
			if (step === "p1-review1") return blockers(1);
			if (step === "p1-fix1") return rejects(sim, step, "F1");
			if (step !== "p1-review2") return {};
			commit(stepOf(sim.run, step)!.plan!.worktree!, { "mine.txt": "" }, "the owner's");
			return stopAt(STOP);
		},
		then: [{ do: "rule", ruling: "Go on." }],
	});
	const { head } = stepOf(run, "p1-review1")!.step.report!;
	assert.match(fs.readFileSync(dir.step("p1-review2-2").launch, "utf8"), new RegExp(`/skill:code-review high ${head}\\.\\.HEAD\n`));
});

test("two lanes, three plans", async (t) => {
	const { run, repo, events } = await simulate(t, {
		lanes: 2,
		plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { paths: ["c"], depends_on: [1, 2] })],
		play: async (step, _, sim) => {
			if (step === "p1-plan") await until(() => isOpen(sim, "p2-plan"), "a step in the other lane", LONG_MS);
			return {};
		},
	});
	assert.deepEqual([run.plans[0].lane, run.plans[1].lane], [0, 1]);
	assert.ok(launched(events, "p2-plan") < reported(events, "p1-plan"));

	const tail = (n: number) => [
		at(events, (e) => e.type === "intended" && isTail(e.work) && "plan" in e.work && e.work.plan === n), mergedAt(events, n),
	];
	const [first, second] = [1, 2].sort((a, b) => mergedAt(events, a) - mergedAt(events, b));
	assert.ok(tail(first)[1] < tail(second)[0], `${tail(first)} and ${tail(second)}`);
	assert.deepEqual([first, second, 3].map((n) => steps(run, n).includes(`p${n}-sync`)), [false, true, false]);
	assert.ok(tail(second)[1] < at(events, (e) => e.type === "intended" && e.work.do === "start_plan" && e.work.plan === 3));
	assert.deepEqual(merges(repo), [first, second, 3].map((n) => `Merge plan ${n}: ${planOf(run, n).slug}`));
	assert.deepEqual([outcome(run).result, branches(repo), worktrees(repo)], ["complete", ["demo", "main"], 2]);
});

test("a step in the only lane meets a stop point", async (t) => {
	const ended = await simulate(t, { plans: [draft("a"), draft("b")], play: (step) => (step === "p1-execute" ? stopAt(STOP) : {}) });
	const { run, sim, report } = ended;
	assert.deepEqual(sim.opened, ["p1-plan", "p1-execute"]);
	assert.deepEqual([outcome(run).result, statuses(run), run.audits], ["halted", ["blocked", "skipped"], []]);
	assertKept(ended, 1);
	assert.match(top(report), new RegExp(`${STOP}: seen`));
});

for (const [stops, goes_on] of [[1, 2], [2, 1]])
	test(`of two lanes, a step in lane ${stops} meets a stop point`, async (t) => {
		const ended = await simulate(t, {
			lanes: 2,
			plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { paths: ["c"] })],
			play: async (step, _, sim) => {
				if (step === `p${goes_on}-execute`) await until(() => sim.run.halt !== null, "the halt", LONG_MS);
				if (step !== `p${stops}-execute`) return {};
				await until(() => isOpen(sim, `p${goes_on}-execute`), "a step in the other lane", LONG_MS);
				return stopAt(STOP);
			},
		});
		const { run, sim, report, events } = ended;
		assert.equal(outcome(run).result, "halted");
		assert.deepEqual(sim.opened.toSorted(), ["p1-execute", "p1-plan", "p2-execute", "p2-plan"]);
		assert.ok(reported(events, `p${stops}-execute`) < reported(events, `p${goes_on}-execute`));
		assert.equal(stepOf(run, `p${goes_on}-execute`)!.step.report!.status, "done");
		assert.deepEqual([stops, goes_on, 3].map((n) => [planOf(run, n).status, planOf(run, n).why!.by]), [
			["blocked", "stop"], ["blocked", "halt"], ["skipped", "halt"],
		]);
		assert.deepEqual(run.audits, []);
		assertKept(ended, stops);
		assertKept(ended, goes_on);
		assert.match(top(report), new RegExp(`${STOP}: seen`));
	});

test("a stop point after a merge is met", async (t) => {
	const { run, repo, sim, report } = await simulate(t, {
		plans: [draft("a", { stop_point: STOP }), draft("b")],
		answer: (d) => (d.kind === "stop_check" ? { kind: "stop_check", met: true, evidence: "it costs 250" } : undefined),
	});
	assert.deepEqual([outcome(run).result, statuses(run), merges(repo)], ["halted", ["merged", "skipped"], ["Merge plan 1: a"]]);
	assert.deepEqual([sim.opened.at(-1), run.audits, run.halt!.why], ["p1-review1", [], "stop_point"]);
	assert.match(top(report), /it costs 250/);
});

test("a stop for words that are not in the spec, and nothing is met", async (t) => {
	const ended = await simulate(t, {
		plans: [draft("a"), draft("b")],
		play: (step) => (step === "p1-execute" ? stopAt("it feels too dear", false) : {}),
	});
	const { run, repo } = ended;
	assert.deepEqual([statuses(run), run.halt, merges(repo)], [["blocked", "merged"], null, ["Merge plan 2: b"]]);
	assert.match(planOf(run, 1).why!.reason, /it feels too dear: seen\. No stop point of the spec: it is not/);
	assert.equal(outcome(run).result, "complete with open items");
	assertKept(ended, 1);
});

for (const status of ["blocked", "failed"] as const)
	test(`a ${status} step`, async (t) => {
		const ended = await simulate(t, {
			plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c")],
			play: (step) => (step === "p1-execute" ? { status, summary: "no licence" } : {}),
		});
		const { run, repo, report } = ended;
		assert.deepEqual([statuses(run), merges(repo)], [["blocked", "skipped", "merged"], ["Merge plan 3: c"]]);
		assert.equal(planOf(run, 1).why!.reason, `p1-execute ${status}: no licence`);
		assertKept(ended, 1);
		assert.deepEqual([outcome(run).result, run.audits.length], ["complete with open items", 1]);
		assert.match(report, /no licence/);
	});

const redAfterExecute = (repair: Record<string, string>): Simulated => ({
	plans: [draft("a")],
	play: (step, _, sim) => {
		if (step === "p1-execute") leave(sim, step, { "health.txt": "bad\n" });
		if (step === "p1-repair") leave(sim, step, repair);
		return {};
	},
});

test("a check that stays red after a repair", async (t) => {
	const ended = await simulate(t, redAfterExecute({ "try.txt": "" }));
	const { run, repo } = ended;
	assert.deepEqual(steps(run, 1), ["p1-plan", "p1-execute", "p1-review1", "p1-repair"]);
	assert.deepEqual(stages(run, 1), [["start", null, true], ["merge", "p1-review1", false], ["merge", "p1-repair", false]]);
	assert.deepEqual([statuses(run), merges(repo)], [["blocked"], [""]]);
	assert.equal(planOf(run, 1).why!.reason, "red before its merge: health");
	assertKept(ended, 1);
});

test("a repair gets the finding that is still open, and answers it", async (t) => {
	const x = redAfterExecute({ "health.txt": "good\n" });
	const { run, dir } = await simulate(t, {
		...x,
		play: async (step, time, sim) => {
			await x.play!(step, time, sim);
			return step === "p1-execute" || step === "p1-fix1" ? blockers(0, 1) : {};
		},
	});
	assert.deepEqual(steps(run, 1), ["p1-plan", "p1-execute", "p1-review1", "p1-fix1", "p1-repair"]);
	assert.match(fs.readFileSync(path.join(dir.step("p1-repair").root, "findings.md"), "utf8"), /## F2\n[\s\S]*filed by: p1-fix1\n/);
	assert.deepEqual(planOf(run, 1).findings.map((f) => f.answer?.by), ["p1-fix1", "p1-repair"]);
});

test("a red check that is repaired", async (t) => {
	const { run, repo, dir } = await simulate(t, redAfterExecute({ "health.txt": "good\n" }));
	assert.deepEqual(stages(run, 1), [["start", null, true], ["merge", "p1-review1", false], ["merge", "p1-repair", true]]);
	assert.deepEqual([outcome(run).result, git(repo, "show", "demo:health.txt")], ["complete", "good"]);
	assert.match(fs.readFileSync(dir.step("p1-repair").launch, "utf8"), /Verification fails: sh check\.sh[\s\S]*bad/);
	assert.ok(!fs.existsSync(path.join(dir.step("p1-repair").root, "findings.md")));
});

for (const [name, files] of [["the old", {}], ["a new", { "reason.txt": "worse\n" }]] as const)
	test(`red in the baseline and red now, for ${name} reason`, async (t) => {
		const { run } = await simulate(t, {
			plans: [draft("a")],
			checks: [aCheck({ command: "echo old; cat reason.txt 2> /dev/null; exit 1" })],
			play: (step, _, sim) => {
				if (step === "p1-execute") leave(sim, step, files);
				return {};
			},
			answer: (d, state) => {
				if (d.kind !== "compare") return undefined;
				const logs = [state.baseline!.results, state.plans[0].check_runs[d.run - 1].results].map(([{ log }]) => fs.readFileSync(log, "utf8"));
				return { kind: "compare", new_reason: logs[0] !== logs[1], why: "I read both logs" };
			},
		});
		const compared = planOf(run, 1).check_runs.map((r) => r.compared[0].new_reason);
		if (name === "the old") {
			assert.deepEqual([statuses(run), compared, steps(run, 1).length], [["merged"], [false, false], 3]);
			assert.deepEqual(outcome(run), { result: "complete with open items", items: [{ kind: "check", plan: 1, text: "health" }] });
		} else {
			assert.deepEqual([statuses(run), compared, steps(run, 1).at(-1)], [["blocked"], [false, true, true], "p1-repair"]);
		}
	});

const look = (at: ("plan" | "end")[]) => ({ name: "look", source: "AGENTS.md", at, paths: [], prompt: "/skill:look" });

test("a prompt check that fails once and then passes", async (t) => {
	const { run, sim, dir } = await simulate(t, {
		plans: [draft("a")],
		checks: [look(["plan"])],
		play: (step) => (step === "p1-check1" ? blockers(1) : {}),
	});
	assert.deepEqual(sim.opened, ["p1-plan", "p1-execute", "p1-review1", "p1-check1", "p1-repair", "p1-check2", "audit1"]);
	assert.deepEqual(stages(run, 1), [["start", null, true], ["merge", "p1-review1", false], ["merge", "p1-repair", true]]);
	assert.deepEqual([outcome(run), planOf(run, 1).unresolved_blocking], [{ result: "complete", items: [] }, []]);
	const file = path.join(dir.step("p1-repair").root, "findings.md");
	assert.ok(fs.readFileSync(dir.step("p1-repair").launch, "utf8").includes(`What it found: ${file}`));
	assert.match(fs.readFileSync(file, "utf8"), /## F1\n[\s\S]*filed by: p1-check1\n\nf0\n/);
});

/** What the owner commits in the worktree of the step's plan, or at the end of the run in the integration worktree. */
const ownerCommits = ({ run }: Sim, step: string, files: Record<string, string>) =>
	void commit(stepOf(run, step)!.plan?.worktree ?? run.integration_worktree, files, "the owner's");

test("the owner commits before the ruling on a check's stop: the commands judge that commit too", async (t) => {
	const { run, repo, sim } = await simulate(t, {
		plans: [draft("a")],
		checks: [aCheck(), look(["plan"])],
		play: (step, _, sim) => {
			if (step === "p1-repair") leave(sim, step, { "health.txt": "good\n" });
			if (step !== "p1-check1") return {};
			ownerCommits(sim, step, { "health.txt": "bad\n" });
			return stopAt(STOP);
		},
		then: [{ do: "rule", ruling: "Go on." }],
	});
	assert.deepEqual(sim.opened.slice(3), ["p1-check1", "p1-repair", "p1-check2", "audit1"]);
	assert.deepEqual(stages(run, 1).slice(1), [["merge", "p1-review1", true], ["merge", "p1-check1", false], ["merge", "p1-repair", true]]);
	assert.deepEqual([outcome(run).result, git(repo, "show", "demo:health.txt")], ["complete", "good"]);
});

/** Which check each session did that saw this file. */
function whoSaw(file: string) {
	const saw: string[] = [];
	const note = (sim: Sim, step: string) => {
		const { step: { check }, plan } = stepOf(sim.run, step)!;
		if (check && fs.existsSync(path.join(plan?.worktree ?? sim.run.integration_worktree, file))) saw.push(check);
	};
	return { saw, note };
}
const asked = (name: string, at: ("plan" | "end")[]) => ({ ...look(at), name, prompt: `/skill:${name}` });

for (const [where, at, stops] of [["a plan", "plan", "p1-check2"], ["the end of the run", "end", "end1-check2"]] as const)
	test(`the owner commits before the ruling on a check's stop: every prompt check of ${where} sees that commit`, async (t) => {
		const { saw, note } = whoSaw("owner.txt");
		const { run, sim } = await simulate(t, {
			plans: [draft("a")],
			checks: [asked("security", [at]), asked("style", [at])],
			play: (step, _, sim) => {
				note(sim, step);
				if (step !== stops) return {};
				ownerCommits(sim, step, { "owner.txt": "" });
				return stopAt(STOP);
			},
			then: [{ do: "rule", ruling: "Go on." }],
		});
		assert.deepEqual([saw, outcome(run).result], [["security", "style"], "complete"]);
		assert.equal(sim.opened.filter((step) => /-check/.test(step)).length, 4);
	});

test("the other lane halts the run while a check works, and the owner commits there: the checks judge that commit", async (t) => {
	const { saw, note } = whoSaw("owner.txt");
	const { run } = await simulate(t, {
		lanes: 2,
		plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })],
		checks: [asked("security", ["plan"]), asked("style", ["plan"])],
		play: async (step, _, sim) => {
			note(sim, step);
			if (step === "p2-execute") {
				await until(() => isOpen(sim, "p1-check1"), "a check in the other lane", LONG_MS);
				return stopAt(STOP);
			}
			if (step === "p1-check1") {
				await until(() => sim.run.halt !== null, "the halt", LONG_MS);
				ownerCommits(sim, step, { "owner.txt": "" });
			}
			return {};
		},
		then: [{ do: "rule", ruling: "Go on." }],
	});
	assert.deepEqual(saw.slice(0, 2), ["security", "style"]);
	assert.deepEqual([outcome(run).result, statuses(run)], ["complete", ["merged", "merged"]]);
});

test("a repair in a plan's worktree that nobody committed makes no check green, and the repair step takes it along", async (t) => {
	const { run, repo, dir } = await simulate(t, {
		plans: [draft("a")],
		play: (step, _, sim) => {
			if (step === "p1-execute") leave(sim, step, { "health.txt": "bad\n" });
			if (step !== "p1-review1") return {};
			leave(sim, step, { "health.txt": "good\n" });
			return stopAt(STOP);
		},
		then: [{ do: "rule", ruling: "I repaired it." }],
	});
	assert.deepEqual(steps(run, 1).slice(2), ["p1-review1", "p1-review1-2", "p1-repair"]);
	assert.match(fs.readFileSync(dir.step("p1-repair").launch, "utf8"), /demo-1-a has files that are not committed \(health\.txt\)/);
	assert.deepEqual([outcome(run).result, git(repo, "show", "demo:health.txt")], ["complete", "good"]);
});

test("a file that nobody committed is no old failure of a check that was red in the baseline: the plan does not merge unchecked", async (t) => {
	const { run, repo } = await simulate(t, {
		plans: [draft("a")],
		checks: [aCheck({ command: "exit 1" })],
		play: (step, _, sim) => {
			if (step !== "p1-review1") return {};
			leave(sim, step, { "mine.txt": "mine\n" });
			return stopAt(STOP);
		},
		then: [{ do: "rule", ruling: "Go on." }],
	});
	assert.deepEqual(steps(run, 1).slice(2), ["p1-review1", "p1-review1-2", "p1-repair"]);
	assert.deepEqual(planOf(run, 1).check_runs.map(({ commit, not_done }) => [commit !== undefined, not_done !== undefined]), [[false, false], [false, true], [true, false]]);
	assert.deepEqual([statuses(run), git(repo, "show", "demo:mine.txt")], [["merged"], "mine"]); // the repair took it along
});

test("an edit that nobody committed after the repair keeps the plan from merging, and stays when it is dropped", async (t) => {
	const ended = await simulate(t, {
		plans: [draft("a")],
		checks: [look(["plan"])],
		play: (step, _, sim) => {
			if (step === "p1-check2") leave(sim, step, { "mine.txt": "mine\n" });
			return step === "p1-check1" ? blockers(1) : {};
		},
	});
	const { why, worktree } = planOf(ended.run, 1);
	assert.match(why!.reason, /^red before its merge: look; the checks could not be done: .*demo-1-a has files that are not committed \(mine\.txt\)/);
	assert.equal(fs.readFileSync(path.join(worktree!, "mine.txt"), "utf8"), "mine\n");
	assertKept(ended, 1);
});

test("in a repo without checks a file that nobody committed stays, and every report names it", async (t) => {
	const { run, repo, shown, report } = await simulate(t, {
		plans: [draft("a"), draft("b")],
		checks: [],
		play: (step, _, sim) => {
			if (step === "p1-review1") leave(sim, step, { "mine.txt": "mine\n" });
			return {};
		},
		then: [{ do: "integrate" }],
	});
	const { worktree } = planOf(run, 1);
	const { result } = run.deliveries[0];
	const stays = `the worktree of plan 1 is still there: ${worktree} has files that are not committed (mine.txt)`;
	assert.deepEqual([statuses(run), result && "stayed" in result && result.stayed], [["merged", "merged"], [stays]]);
	assert.equal(fs.readFileSync(path.join(worktree!, "mine.txt"), "utf8"), "mine\n");
	assert.deepEqual([branches(repo), worktrees(repo)], [["demo-1-a", "main"], 2]);
	for (const text of [shown[0], report]) assert.ok(text.includes(stays), text);
});

test("a red end check brings a gap plan", async (t) => {
	const { run, sim, dir } = await simulate(t, {
		plans: [draft("a")],
		checks: [look(["end"])],
		play: (step) => (step === "end1-check1" ? blockers(1) : {}),
	});
	assert.deepEqual(sim.opened.filter((step) => /^(audit|end|p2-plan)/.test(step)), ["audit1", "end1-check1", "p2-plan", "audit2", "end2-check1"]);
	assert.match(fs.readFileSync(dir.step("p2-plan").launch, "utf8"), /Make the check `look` pass[\s\S]*- f0/);
	assert.deepEqual([statuses(run), outcome(run)], [["merged", "merged"], { result: "complete", items: [] }]);
});

test("a check session that dies three times blocks the plan", async (t) => {
	const { run, sim } = await simulate(t, {
		plans: [draft("a")],
		checks: [look(["plan"])],
		play: (step) => (step === "p1-check1" ? "gone" : {}),
	});
	assert.deepEqual(sim.opened, ["p1-plan", "p1-execute", "p1-review1", "p1-check1", "p1-check1", "p1-check1", "audit1"]);
	assert.deepEqual(statuses(run), ["blocked"]);
	assert.match(planOf(run, 1).why!.reason, /^p1-check1 failed: /);
});

test("a blocking finding in every round", async (t) => {
	const { run, sim, report } = await simulate(t, {
		plans: [draft("a")],
		play: (step) => {
			const round = /^p1-(review|fix)(\d+)$/.exec(step);
			if (!round) return {};
			if (round[1] === "fix") return { answers: [{ id: `F${round[2]}`, result: "rejected", detail: "it is fine" }] };
			const before = Number(round[2]) - 1; // its one finding, whose rejection this round accepts
			return { ...blockers(1), rechecked: before ? [{ id: `F${before}`, holds: true, why: "" }] : [] };
		},
	});
	assert.deepEqual(sim.opened, [
		"p1-plan", "p1-execute", "p1-review1", "p1-fix1", "p1-review2", "p1-fix2", "p1-review3", "p1-fix3", "audit1",
	]);
	assert.deepEqual([statuses(run), planOf(run, 1).unresolved_blocking], [["merged"], ["F3"]]);
	assert.deepEqual(outcome(run), { result: "complete with open items", items: [{ kind: "finding", plan: 1, text: "f0" }] });
	assert.match(report, /it is fine/);
});

test("gaps in every audit", async (t) => {
	const { run, sim } = await simulate(t, { plans: [draft("a")], play: (step) => (step.startsWith("audit") ? { gaps: ["no docs"] } : {}) });
	assert.deepEqual(sim.opened.filter((step) => step.startsWith("audit")), ["audit1", "audit2", "audit3"]);
	assert.deepEqual(run.plans.map((p) => [p.kind, p.status]), [["split", "merged"], ["gap", "merged"], ["gap", "merged"]]);
	assert.deepEqual(outcome(run), { result: "complete with open items", items: [{ kind: "gap", plan: null, text: "no docs" }] });
});

test("an audit that fails twice", async (t) => {
	const { run, sim, report } = await simulate(t, {
		plans: [draft("a")],
		play: (step) => (step.startsWith("audit") ? { status: "failed", summary: "lost" } : {}),
	});
	assert.deepEqual(sim.opened.slice(-2), ["audit1", "audit1-2"]);
	assert.equal(outcome(run).result, "complete with open items");
	assert.match(top(report), /the audit did not finish/);
});

test("the model answers nothing at all", async (t) => {
	const { run, sim, model, report } = await simulate(t, { plans: [draft("a")], answer: () => "none" });
	assert.deepEqual([outcome(run).result, run.halt!.why, sim.opened], ["halted", "setup", []]);
	assert.equal(model.asked.length, 6); // `setup` and `finish`, each with two reminders
	assert.match(report, /^# demo: halted\n/);
});

const treeOf = (repo: string, commit: string) => git(repo, "rev-parse", `${commit}^{tree}`);

test("a stop, a ruling, feedback and the merge", async (t) => {
	const { run, repo, dir, sim, shown, events } = await simulate(t, {
		plans: [draft("a"), draft("b")],
		play: (step) => (step === "p1-execute" ? stopAt(STOP) : {}),
		then: [{ do: "rule", ruling: "250 is fine." }, { do: "feedback", scope: "Make it blue.", paths: [] }, { do: "integrate" }],
	});
	assert.deepEqual(sim.opened, [
		"p1-plan", "p1-execute", "p1-execute-2", "p1-review1", "p2-plan", "p2-execute", "p2-review1", "audit1",
		"p3-plan", "p3-execute", "p3-review1", "audit2",
	]);
	assert.deepEqual([statuses(run), run.resumed.map(({ by }) => by)], [["merged", "merged", "merged"], ["ruling", "feedback", "merge"]]);
	assert.deepEqual([branches(repo), worktrees(repo), git(repo, "status", "--porcelain")], [["main"], 1, ""]);
	assert.equal(treeOf(repo, "main"), treeOf(repo, run.head));
	const { result } = run.deliveries[0];
	assert.ok(result && "commit" in result);
	assert.equal(result.commit, git(repo, "rev-parse", "main"));

	assert.match(fs.readFileSync(dir.step("p1-execute-2").launch, "utf8"), /The owner ruled on that: 250 is fine\./);
	assert.match(fs.readFileSync(dir.step("p3-plan").launch, "utf8"), /Make it blue\.\nThe owner asked for this after the report/);
	assert.equal(events.filter((e) => e.type === "report_written").length, 4);
	assert.deepEqual(shown.map((text) => text.split("\n")[0]), [
		"# demo: halted", "# demo: complete", "# demo: complete", `Merged into \`main\` as \`${result.commit}\`.`,
	]);
	const text = fs.readFileSync(dir.report, "utf8");
	for (const part of [shown[3], "p1-execute.txt", "p3-execute.txt", "Feedback: Make it blue."]) assert.ok(text.includes(part), text);
	assert.doesNotMatch(text, /git could not tell|Not merged into/);
});

test("a merge that the main branch stands in the way of", async (t) => {
	const { run, repo, sim, dir } = await simulate(t, {
		plans: [draft("a")],
		play: (step, _, sim) => {
			if (step === "audit1") commit(sim.run.main_checkout, { "p1-execute.txt": "the owner's\n", "other.txt": "x\n" });
			return {};
		},
		then: [{ do: "integrate" }],
	});
	assert.deepEqual([sim.opened.at(-1), run.deliveries.length, run.deliveries[0].moved], ["main1-sync", 1, true]);
	assert.match(fs.readFileSync(dir.step("main1-sync").launch, "utf8"), /git merge main[\s\S]*p1-execute\.txt/);
	assert.deepEqual([branches(repo), worktrees(repo)], [["main"], 1]);
	assert.deepEqual([git(repo, "show", "main:other.txt"), git(repo, "show", "main:p1-execute.txt")], ["x", "1"]);
	assert.deepEqual(git(repo, "log", "--first-parent", "--format=%s", "-1", "main"), "Merge demo");
	// The changes are the run's: not what the owner committed.
	const changes = fs.readFileSync(dir.report, "utf8").split("\nChanges:")[1].split("\n## ")[0];
	assert.match(changes, /p1-execute\.txt/);
	assert.doesNotMatch(changes, /other\.txt/);
});

/** The owner commits what plan 1 has written too, so that a session has to merge it. */
const conflicting = (sim: Sim, files: Record<string, string> = {}) =>
	void commit(sim.run.main_checkout, { "p1-execute.txt": "the owner's\n", ...files });
const results = (run: RunState) => run.deliveries.map(({ result }) => (result && "refused" in result ? result.refused : "merged"));

test("a sync session that fails and leaves a repair that is not committed: that repair does not pass for what is merged", async (t) => {
	const { run, repo, sim } = await simulate(t, {
		plans: [draft("a")],
		play: (step, _, sim) => {
			const demo = sim.run.integration_worktree;
			if (step === "audit1") conflicting(sim, { "health.txt": "bad\n" });
			if (step !== "main1-sync") return {};
			git(demo, "merge", "-q", "--no-edit", "-X", "ours", "main");
			write(demo, { "health.txt": "good\n" });
			return { status: "failed", summary: "lost" };
		},
		then: [{ do: "integrate" }, { do: "integrate" }],
	});
	assert.deepEqual(sim.opened.slice(-2), ["main1-sync", "main2-sync"]);
	const [first, second] = results(run);
	assert.equal(first, "main1-sync failed: lost");
	assert.match(second, /demo has files that are not committed \(health\.txt\)/);
	assert.equal(git(repo, "show", "main:health.txt"), "bad"); // as the owner has it
	assert.equal(git(repo, "log", "-1", "--format=%s", "main"), "change");
});

test("a sync session whose merge is lost work: the next order has it repaired before it merges", async (t) => {
	const { run, repo, sim, report } = await simulate(t, {
		plans: [draft("a")],
		play: (step, _, sim) => {
			const demo = sim.run.integration_worktree;
			if (step === "audit1") conflicting(sim, { "export.txt": "x\n" });
			if (step === "main1-sync") {
				git(demo, "merge", "-q", "--no-edit", "-X", "ours", "main");
				git(demo, "rm", "-q", "export.txt");
				git(demo, "commit", "-q", "--amend", "--no-edit");
				return { findings: [{ text: "the owner's export is lost", category: "correctness", blocking: true }] };
			}
			if (step === "main2-sync") commit(demo, { "export.txt": "x\n" }, "bring it back");
			return {};
		},
		then: [{ do: "integrate" }, { do: "integrate" }],
	});
	assert.deepEqual(sim.opened.slice(-2), ["main1-sync", "main2-sync"]);
	assert.deepEqual(results(run), ["main1-sync found: the owner's export is lost", "merged"]);
	assert.equal(git(repo, "show", "main:export.txt"), "x");
	assert.doesNotMatch(report, /## Findings not fixed/);
});

test("a repair that nobody committed in the integration worktree: the checks at the end are not green on it", async (t) => {
	const { run, sim, report } = await simulate(t, {
		plans: [draft("a")],
		checks: [aCheck({ at: ["end"] })],
		play: (step, _, sim) => {
			const demo = sim.run.integration_worktree;
			if (step === "audit1") conflicting(sim, { "health.txt": "bad\n" });
			if (step !== "main1-sync") return {};
			git(demo, "merge", "-q", "--no-edit", "-X", "ours", "main");
			write(demo, { "health.txt": "good\n" });
			return { status: "failed", summary: "lost" };
		},
		then: [{ do: "integrate" }, { do: "feedback", scope: "Make it blue.", paths: [] }],
	});
	assert.deepEqual(sim.opened.slice(-4), ["p2-plan", "p2-execute", "p2-review1", "audit2"]); // no gap plan: it could not clean that worktree
	assert.ok(outcome(run).items.some(({ kind, text }) => kind === "check" && text === "health"));
	assert.match(top(report), /^# demo: complete with open items\n/);
	assert.match(top(report), /Check `health`: did not run: the integration worktree \S+demo has files that are not committed \(health\.txt\)/);
	assert.equal(fs.readFileSync(path.join(run.integration_worktree, "health.txt"), "utf8"), "good\n");
});

test("the owner edits the integration worktree before the ruling on an end check's stop: the report says that nobody could check it", async (t) => {
	const { report } = await simulate(t, {
		plans: [draft("a")],
		checks: [aCheck({ at: ["end"] }), look(["end"])],
		play: (step, _, sim) => {
			if (step !== "end1-check1") return {};
			write(sim.run.integration_worktree, { "mine.txt": "" });
			return stopAt(STOP);
		},
		then: [{ do: "rule", ruling: "Go on." }],
	});
	for (const check of ["health", "look"]) assert.match(report, new RegExp(`Check \`${check}\`: did not .*: the integration worktree .*\\(mine\\.txt\\)`));
});

for (const stops of [true, false])
	test(`the owner commits in the integration worktree ${stops ? "before the ruling on" : "during"} an end check: the audit and every check judge that commit`, async (t) => {
		const { saw, note } = whoSaw("health.txt");
		const { run, repo, sim } = await simulate(t, {
			plans: [draft("a")],
			checks: [aCheck(), asked("style", ["end"])],
			play: (step, _, sim) => {
				note(sim, step);
				if (step === "p2-execute") leave(sim, step, { "health.txt": "good\n" });
				if (step !== "end1-check1") return {};
				ownerCommits(sim, step, { "health.txt": "bad\n" });
				return stops ? stopAt(STOP) : {};
			},
			then: stops ? [{ do: "rule", ruling: "Go on." }] : [],
		});
		assert.deepEqual(sim.opened.slice(3), [
			"audit1", "end1-check1", "audit2", "end2-check1", "p2-plan", "p2-execute", "p2-review1", "audit3", "end3-check1",
		]);
		assert.deepEqual(saw, ["style", "style"]);
		const [, second, third] = run.audits;
		assert.deepEqual(second.checks!.results.map(({ check, ok }) => [check, ok]), [["health", false], ["style", true]]);
		assert.equal(third.commit, git(repo, "rev-parse", "demo"));
		assert.deepEqual([outcome(run), git(repo, "show", "demo:health.txt")], [{ result: "complete", items: [] }, "good"]);
	});

test("feedback repairs what the main branch's commits made red, and the next order merges", async (t) => {
	const { run, repo, sim, dir } = await simulate(t, {
		plans: [draft("a")],
		play: (step, _, sim) => {
			if (step === "audit1") commit(sim.run.main_checkout, { "health.txt": "bad\n" });
			if (step === "p2-execute") leave(sim, step, { "health.txt": "good\n" });
			return {};
		},
		then: [{ do: "integrate" }, { do: "feedback", scope: "Make the check health pass.", paths: [] }, { do: "integrate" }],
	});
	assert.deepEqual(results(run), ["red: health", "merged"]);
	assert.deepEqual(sim.opened.slice(-4), ["p2-plan", "p2-execute", "p2-review1", "audit2"]);
	assert.deepEqual(stages(run, 2), [["start", null, false], ["merge", "p2-review1", true]]);
	assert.match(fs.readFileSync(dir.step("p2-plan").launch, "utf8"), /Verification fails: sh check\.sh\nLog: /);
	assert.deepEqual([outcome(run).result, git(repo, "show", "main:health.txt"), branches(repo)], ["complete", "good", ["main"]]);
});

test("a blocked plan keeps its branch after the merge", async (t) => {
	const ended = await simulate(t, {
		plans: [draft("a"), draft("b")],
		play: (step) => (step === "p1-execute" ? { status: "blocked", summary: "no licence" } : {}),
		then: [{ do: "integrate" }],
	});
	const { run, repo } = ended;
	assert.deepEqual([statuses(run), branches(repo), worktrees(repo)], [["blocked", "merged"], ["demo-1-a", "main"], 2]);
	assertKept(ended, 1);
});

test("choices.md holds every choice while report.md shows the curated key choices", async (t) => {
	const { dir, report } = await simulate(t, {
		plans: [draft("a")],
		play: (step) => (step === "p1-execute" ? { decisions: ["renamed err", "used SQLite"] } : {}),
		answer: (d) =>
			d.kind === "finish"
				? {
						kind: "finish",
						opening: "Built a.",
						key_choices: [{ choice: "Use SQLite", reason: "keeps it local", alternatives: ["Redis"], from: [2] }],
					}
				: undefined,
	});
	assert.ok(fs.existsSync(dir.choices), "choices.md was written");
	const full = fs.readFileSync(dir.choices, "utf8");
	assert.match(full, /### `p1-execute`\n\n- renamed err\n- used SQLite/);
	assert.match(report, /- \*\*Use SQLite\*\*\n  - Reason: keeps it local\n  - Alternatives: Redis\n\nAll choices \(2\): `.*choices\.md`/);
	assert.doesNotMatch(report, /renamed err/);
});

test("unbounded default runs three independent plans in parallel", async (t) => {
	const open = new Set<string>();
	const { run, repo, events } = await simulate(t, {
		lanes: null,
		plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { paths: ["c"] })],
		play: async (step, _, sim) => {
			if (step === "p1-plan" || step === "p2-plan" || step === "p3-plan") {
				open.add(step);
				if (open.size === 3) assert.ok(isOpen(sim, "p1-plan") && isOpen(sim, "p2-plan") && isOpen(sim, "p3-plan"));
				await until(() => open.size === 3, "all three lanes open", LONG_MS);
			}
			return {};
		},
	});
	assert.deepEqual(run.plans.map((p) => p.lane), [0, 1, 2]);
	assert.ok(launched(events, "p3-plan") < reported(events, "p1-plan"));
	assert.deepEqual([outcome(run).result, branches(repo)], ["complete", ["demo", "main"]]);
});

test("run_integrate with target_branch merges into that branch and leaves main untouched", async (t) => {
	const { run, repo, report } = await simulate(t, {
		plans: [draft("a")],
		play: (step, _, sim) => {
			if (step === "audit1") git(sim.run.main_checkout, "branch", "release", sim.run.base_commit);
			return {};
		},
		then: [{ do: "integrate", target_branch: "release" }],
	});
	assert.equal(run.deliveries[0].target, "release");
	assert.equal(git(repo, "rev-parse", "main"), run.base_commit);
	assert.equal(git(repo, "show", "release:p1-execute.txt"), "1");
	assert.deepEqual([branches(repo).sort(), worktrees(repo)], [["main", "release"], 1]);
	assert.match(report, /Merged into `release`/);
});

test("the log window stays through the owner's feedback, and is closed when the run is merged into the main branch", async (t) => {
	const fed = await simulate(t, { plans: [draft("a")], then: [{ do: "feedback", scope: "Make it blue.", paths: [] }] });
	assert.deepEqual([fed.sim.logs, fed.sim.log !== null, fed.told.length], [1, true, 1]);
	const merged = await simulate(t, { plans: [draft("a")], then: [{ do: "integrate" }] });
	assert.deepEqual([merged.sim.logs, merged.sim.log, merged.told.length], [1, null, 1]);
});
