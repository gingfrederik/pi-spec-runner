import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { planOf } from "../core/plans.ts";
import type { Launch } from "../core/protocol.ts";
import type { CheckResult } from "../core/state.ts";
import { findingsFile, findingsText, type FromGit, stepLaunch, stepText } from "../host/prompts.ts";
import { runDir } from "../io/dir.ts";
import { roleEnv } from "../role.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";
import { makeTmp, write } from "./repo.ts";

const dir = runDir("/runs/demo");

/** The launch of a step that is running. */
function workOf(h: Host, step: string): Launch {
	const work = h.state.doing.map((d) => d.work).find((w) => w.do === "launch" && w.step === step);
	assert.ok(work?.do === "launch", `${step} is not running: ${h.running().join(", ")}`);
	return work;
}

const launchOf = (h: Host, step: string, x?: FromGit) => stepLaunch(h.state, dir, workOf(h, step), { first: true, why: "", ...x });
const textOf = (h: Host, step: string, x?: FromGit) => stepText(h.state, dir, workOf(h, step), x);

function started(h = new Host({ plans: [draft("a")] })): Host {
	h.go();
	return h;
}

/** A run that has reported each of these steps in turn. */
function after(steps: string[], h = started()): Host {
	for (const step of steps) h.report(step);
	return h;
}

const atSync = () => {
	const h = started();
	h.facts.behind = [1];
	return after(["p1-plan", "p1-execute"], h);
};
const atFix = () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.report("p1-review1", blockers(1));
	return h;
};
/** What the test host says to a problem of red checks. */
const REPAIR = "/skill:systematic-debugging Make every listed check pass.\n\nWhat happened (problem `P1`):\n";
const atRepair = () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	return h;
};

test("every kind of step is launched with a filled contract and prompt, in its worktree and lane", () => {
	const atAudit = () => after(["p1-plan", "p1-execute", "p1-review1"]);
	const cases: [string, () => Host][] = [
		["p1-plan", started], ["p1-execute", () => after(["p1-plan"])], ["p1-sync", atSync],
		["p1-review1", () => after(["p1-plan", "p1-execute"])], ["p1-fix1", atFix], ["p1-repair", atRepair], ["audit1", atAudit],
	];
	for (const [step, at] of cases) {
		const h = at();
		const launch = launchOf(h, step);
		for (const text of [launch.contract, launch.prompt]) {
			assert.doesNotMatch(text, /\{\{/, step);
			assert.doesNotMatch(text, /<[a-z][a-z -]*>/, step);
			assert.doesNotMatch(text, /intercom|\.spec-runner\/|run-dir/, step);
		}
		assert.ok(launch.contract.startsWith(`You are step \`${step}\` of an automated spec-runner run. ${textOf(h, step).role}\n`), step);
		// Pi takes the skill's name up to the first space, also over the end of a line.
		if (launch.prompt.startsWith("/skill:")) assert.match(launch.prompt, /^\/skill:[a-z-]+ /, step);
		const audit = step === "audit1";
		assert.deepEqual(
			[launch.step, launch.session_id, launch.cwd, launch.lane],
			[step, `s-${step}`, audit ? h.state.integration_worktree : h.plan(1).worktree, audit ? 0 : h.plan(1).lane],
		);
		assert.deepEqual(launch.env, roleEnv({ role: "step", run: dir.root, step })); // the host adds what a tab does not get from us
	}
});

test("a step's contract names the checks that the run does in sessions of their own", () => {
	const h = started(new Host({ plans: [draft("a")], prompts: ["look"], endPrompts: ["call"] }));
	const { contract } = launchOf(h, "p1-plan");
	const line = "of a clean worktree. The run itself does these other checks, each in a session of its own, so they are nobody else's work: look (AGENTS.md), call (AGENTS.md).\n";
	assert.ok(contract.includes(line), contract);
	assert.ok(launchOf(started(), "p1-plan").contract.includes("of a clean worktree.\n"));
});

test("the contract of a session that does a check does not call that check the work of others", () => {
	const both = after(["p1-plan", "p1-execute", "p1-review1"], started(new Host({ plans: [draft("a")], prompts: ["look"], endPrompts: ["call"] })));
	assert.ok(launchOf(both, "p1-check1").contract.includes("so they are nobody else's work: call (AGENTS.md).\n"));
	const one = after(["p1-plan", "p1-execute", "p1-review1"], started(new Host({ plans: [draft("a")], prompts: ["look"] })));
	assert.ok(launchOf(one, "p1-check1").contract.includes("of a clean worktree.\n"));
});

test("every step's contract holds the rules of a step, and stays short", () => {
	const { contract } = launchOf(started(), "p1-plan");
	const rules = [
		"Never ask the user", "Never merge, push, rebase", "Never invoke `finishing-a-development-branch`", "`ask_run`", "`report_step`",
		"status `stop`", "`blocked`", "`manual_checks`", "Never throw away what you did not change yourself",
	];
	for (const rule of rules) assert.ok(contract.includes(rule), rule);
	assert.doesNotMatch(contract, /own words/);
	const left =
		"`manual_checks` is what is left for the owner after the whole run, also a review that the spec keeps for the owner. What the run does " +
		"itself is never in it: its own reviews, all these checks, its merges, the other plans, the check of a stop point.";
	assert.ok(contract.includes(left), contract);
	const findings =
		"**Findings.** Something broken, or much worse than before, that you see and do not fix goes into `findings` where `report_step` has " +
		"that field. `blocking`: a correctness problem, or a failed requirement of the spec or the plan. A blocking one holds the merge.";
	assert.ok(contract.includes(findings), contract);
	assert.ok(contract.trimEnd().split("\n").length <= 30, contract);
});

test("the planner gets the spec, its scope, and what earlier plans left over", () => {
	const h = started(new Host({ plans: [draft("a", { scope: "the parser" })] }));
	const prompt = "/skill:writing-plans /runs/demo/spec.md\nScope of this plan: the parser";
	assert.equal(launchOf(h, "p1-plan").prompt, prompt);
	h.state = { ...h.state, plans: [{ ...h.plan(1), carried_over: ["the old flag", "a test\nthat is slow"] }] };
	assert.equal(
		launchOf(h, "p1-plan").prompt,
		`${prompt}\nCarried over from earlier plans:\n- the old flag\n- a test that is slow`,
	);
	const { role } = textOf(h, "p1-plan");
	assert.match(role, /^Planner for plan `1` on branch `demo-1` \(base `demo`\)\./);
	assert.match(role, /Give every task a focused test command/);
	assert.match(role, /runs fewer tests than the full check/);
	assert.match(role, /that cannot be narrowed under `decisions`/);
});

test("the planner of a gap plan is sent to the audit's file", () => {
	const h = after(["p1-plan", "p1-execute", "p1-review1"]);
	h.report("audit1", { gaps: ["x"] });
	assert.equal(
		launchOf(h, "p2-plan").prompt,
		"/skill:writing-plans /runs/demo/spec.md\nScope of this plan: Close the gaps listed in /a/audit1.md; read that file first.",
	);
});

test("the planner is told of the checks that are red before its plan begins, with their logs", (t) => {
	const log = path.join(makeTmp(t), "test.log");
	write(path.dirname(log), { "test.log": "1 of 9 fails\n" });
	const h = new Host({ plans: [draft("a")], checks: ["test", "lint"], baselineRed: ["lint"] });
	h.finish();
	const results = h.results.bind(h);
	h.red["p2 start"] = ["test", "lint"]; // the second one was red before the run, too, for the same reason
	h.results = (key) => results(key).map((r) => ({ ...r, log }));
	h.feedBack("Make it blue.");
	const { prompt } = launchOf(h, "p2-plan");
	const told =
		"Red already, before this plan begins, and it cannot merge like that. So plan their repair too, without weakening tests:\n" +
		`Verification fails: test\nLog: ${log}\n\`\`\`\n1 of 9 fails\n\`\`\``;
	assert.ok(prompt.endsWith(`this wins.\n${told}`), prompt);
	assert.ok(!launchOf(started(), "p1-plan").prompt.includes("Red already"));
});

test("the executor gets the plan file and the skill its planner recommended", () => {
	const h = started();
	h.report("p1-plan", { recommended_executor: "subagent-driven-development" });
	assert.equal(launchOf(h, "p1-execute").prompt, "/skill:subagent-driven-development /plans/p1-plan.md");
	const { role } = textOf(h, "p1-execute");
	assert.match(role, /Skip the skill's final whole-branch review/);
	assert.match(role, /The plan file lies outside the worktree: do not copy it in\./);
});

test("the merger is told of exactly the plans its branch lacks", () => {
	const h = started(new Host({ plans: [draft("a"), draft("b"), draft("c")] }));
	h.report("p1-plan");
	h.report("p1-execute", { summary: "added\nthe parser" });
	h.report("p1-review1");
	after(["p2-plan", "p2-execute", "p2-review1", "p3-plan"], h);
	h.facts.behind = [3];
	h.report("p3-execute");
	const { prompt } = launchOf(h, "p3-sync", { lacks: [h.plan(1)] });
	assert.ok(prompt.startsWith("Merge `demo` into this branch with `git merge demo`; never rebase."), prompt);
	assert.ok(prompt.includes("these plans merged:\n- plan 1 `a`: added the parser\nResolve each conflict"), prompt);
	assert.doesNotMatch(prompt, /plan 2/);
	assert.ok(prompt.endsWith("Then make `run_checks` green."), prompt);
	assert.match(textOf(h, "p3-sync").role, /do not copy it in\. List the conflicted files under `notes`\./);
	// The integration branch can also move by a commit that is no plan's.
	assert.doesNotMatch(launchOf(h, "p3-sync", { lacks: [] }).prompt, /these plans merged/);
});

test("the merger is told what a repeated execution did, not the one that stopped", () => {
	const h = after(["p1-plan"], started(new Host({ plans: [draft("a"), draft("b")] })));
	h.report("p1-execute", { ...stopAt("x"), summary: "half of it" });
	h.rule();
	h.report("p1-execute-2", { summary: "all of it" });
	after(["p1-review1", "p2-plan"], h);
	h.facts.behind = [2];
	h.report("p2-execute");
	assert.match(launchOf(h, "p2-sync", { lacks: [h.plan(1)] }).prompt, /- plan 1 `a`: all of it\n/);
});

const ON_FILE = "These are on file: do not report one again under `findings`, also not one that you reject or defer.";
const LISTED = "The findings listed in the prompt are on file: do not report one again under `findings`, also not one that does not hold.";
const answer = (id: string, result: "fixed" | "rejected" | "deferred", detail: string) => ({ id, result, detail });

test("round 2 confirms the answered findings and reviews only what is new", () => {
	const h = after(["p1-plan", "p1-execute"]);
	assert.equal(launchOf(h, "p1-review1").prompt, "/skill:code-review high");
	const first = textOf(h, "p1-review1").role;
	assert.match(first, /The review scope is `git diff @\{upstream\}\.\.\.HEAD`/);
	assert.doesNotMatch(first, /rechecked|To confirm|on file/);
	h.report("p1-review1", { head: "abc1234", ...blockers(1, 3) });
	h.report("p1-fix1", {
		commits: ["def5678"],
		answers: [answer("F1", "fixed", "def5678"), answer("F2", "rejected", "it is\nintended"), answer("F3", "deferred", "cosmetic")],
	});
	assert.equal(
		launchOf(h, "p1-review2").prompt,
		[
			"/skill:code-review high abc1234..HEAD",
			"To confirm:",
			"- F1 (blocking) — f0 — fixed: def5678",
			"- F2 (not blocking) — f1 — rejected: it is intended",
			"Known, not to be reported again:",
			"- F3 (not blocking) — f2 — deferred: cosmetic",
			"- F4 (not blocking) — f3 — not answered",
		].join("\n"),
	);
	const { role } = textOf(h, "p1-review2");
	assert.ok(role.startsWith("Reviewer, round `2`, for plan `1`. Look for new problems only in `git diff abc1234..HEAD`."), role);
	assert.doesNotMatch(role, /upstream/);
	assert.ok(role.includes("in the code as it is now"), role);
	assert.ok(role.includes("under `rechecked` with its `id`, `holds` and `why`"), role);
	assert.ok(role.includes("`holds` is true when it is fixed, or when the reason of its rejection is right."), role);
	assert.equal(role.split(LISTED).length, 2, role); // once
	assert.ok(role.includes("Report every new finding with `report_step`."), role);
	assert.ok(role.includes("spec at `/runs/demo/spec.md` or of the plan `/plans/p1-plan.md`"), role);
});

test("round 1 is told what earlier steps have filed", () => {
	const h = after(["p1-plan"]);
	h.report("p1-execute", blockers(1));
	assert.equal(
		launchOf(h, "p1-review1").prompt,
		"/skill:code-review high\nKnown, not to be reported again:\n- F1 (blocking) — f0 — not answered",
	);
	assert.ok(textOf(h, "p1-review1").role.includes(LISTED));
});

test("a round that lists only known findings is told that they are on file", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.report("p1-review1", { head: "abc1234", ...blockers(0, 1) });
	h.report("p1-fix1", { commits: ["def5678"], answers: [answer("F1", "deferred", "cosmetic")], ...blockers(1) });
	assert.equal(
		launchOf(h, "p1-review2").prompt,
		[
			"/skill:code-review high abc1234..HEAD",
			"Known, not to be reported again:",
			"- F1 (not blocking) — f0 — deferred: cosmetic",
			"- F2 (blocking) — f0 — not answered",
		].join("\n"),
	);
	const { role } = textOf(h, "p1-review2");
	assert.ok(role.includes(LISTED), role);
	assert.doesNotMatch(role, /rechecked/);
});

test("a round after a late sync looks at the whole branch: since the last round it also got commits that are not the plan's", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.facts.behind = [1];
	h.report("p1-review1", { head: "abc1234" });
	h.facts.behind = [];
	h.report("p1-sync"); // names no commit
	assert.equal(launchOf(h, "p1-review2").prompt, "/skill:code-review high");
	assert.ok(textOf(h, "p1-review2").role.includes("The review scope is `git diff @{upstream}...HEAD`."));
	h.report("p1-review2", { head: "def5678", ...blockers(1) });
	h.report("p1-fix2", { commits: ["abc9999"] });
	assert.ok(launchOf(h, "p1-review3").prompt.startsWith("/skill:code-review high def5678..HEAD\n"));
});

test("a round after which nothing was committed only confirms", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.report("p1-review1", { head: "abc1234", ...blockers(1, 1) });
	h.report("p1-fix1", { answers: [answer("F1", "rejected", "no"), answer("F2", "rejected", "no")] });
	assert.equal(
		launchOf(h, "p1-review2", { head: "abc1234" }).prompt,
		[
			"Nothing has changed since the last round. Only confirm these findings.",
			"To confirm:",
			"- F1 (blocking) — f0 — rejected: no",
			"- F2 (not blocking) — f1 — rejected: no",
		].join("\n"),
	);
	const { role } = textOf(h, "p1-review2", { head: "abc1234" });
	assert.ok(role.includes("Nothing has changed since the last round: do not look for new problems."), role);
	assert.doesNotMatch(role, /git diff/);
});

test("a round with nothing new and nothing to confirm says so", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1", { head: "abc1234" });
	h.report("p1-repair", blockers(1));
	assert.equal(
		launchOf(h, "p1-review2", { head: "abc1234" }).prompt,
		[
			"Nothing has changed since the last round, and there is nothing to confirm: report `findings: []`.",
			"Known, not to be reported again:",
			"- F1 (blocking) — f0 — not answered",
		].join("\n"),
	);
});

test("commits that no report names are new: git tells it, not the steps", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1", { head: "abc1234" });
	h.report("p1-repair", blockers(1)); // and its repair is not under `commits`
	const { prompt, contract } = launchOf(h, "p1-review2", { head: "def5678" });
	assert.equal(prompt, "/skill:code-review high abc1234..HEAD\nKnown, not to be reported again:\n- F1 (blocking) — f0 — not answered");
	assert.ok(contract.includes("Look for new problems only in `git diff abc1234..HEAD`."), contract);
});

test("a commit from before the last round is not new, and what a recheck accepted is not confirmed again", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.report("p1-review1", { head: "abc1234", ...blockers(1, 1) });
	h.report("p1-fix1", { commits: ["def5678"], answers: [answer("F1", "fixed", "def5678"), answer("F2", "rejected", "no")] });
	h.report("p1-review2", { head: "def5678", ...blockers(1) });
	h.report("p1-fix2", { answers: [answer("F3", "rejected", "never")] });
	// F1 is confirmed as fixed, so it is not listed at all.
	assert.equal(
		launchOf(h, "p1-review3", { head: "def5678" }).prompt,
		[
			"Nothing has changed since the last round. Only confirm these findings.",
			"To confirm:",
			"- F3 (blocking) — f0 — rejected: never",
			"Known, not to be reported again:",
			"- F2 (not blocking) — f1 — rejected: no",
		].join("\n"),
	);
});

test("the fixer reads the open findings, each with its id, category, whether it blocks and who filed it", () => {
	const h = after(["p1-plan"]);
	h.report("p1-execute", blockers(1));
	h.report("p1-review1", blockers(0, 1));
	assert.equal(findingsFile(dir, "p1-fix1"), path.join("/runs/demo/steps/p1-fix1/findings.md"));
	assert.equal(launchOf(h, "p1-fix1").prompt, `/skill:receiving-code-review ${findingsFile(dir, "p1-fix1")}`);
	const { role } = textOf(h, "p1-fix1");
	assert.ok(role.includes("Answer every finding under `answers` by its `id`"), role);
	assert.ok(role.includes(ON_FILE), role);
	assert.equal(
		findingsText(h.plan(1)),
		"# Open findings of plan 1\n\n" +
			"## F1\ncategory: correctness\nblocking: true\nfiled by: p1-execute\n\nf0\n\n" +
			"## F2\ncategory: correctness\nblocking: false\nfiled by: p1-review1\n\nf0\n",
	);
});

test("a reopened finding says why", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.report("p1-review1", blockers(1, 1));
	h.report("p1-fix1");
	h.report("p1-review2", { rechecked: [{ id: "F1", holds: false, why: "it still\nfails" }, { id: "F2", holds: true, why: "" }] });
	assert.equal(launchOf(h, "p1-fix2").prompt, `/skill:receiving-code-review ${findingsFile(dir, "p1-fix2")}`);
	assert.equal(
		findingsText(h.plan(1)),
		"# Open findings of plan 1\n\n## F1\ncategory: correctness\nblocking: true\nfiled by: p1-review1\n" +
			"not accepted by p1-review2: it still fails\n\nf0\n",
	);
});

test("a repair is told of findings only when one is open", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1", blockers(0, 1));
	h.report("p1-fix1", blockers(0, 1));
	const { role, prompt } = textOf(h, "p1-repair");
	assert.ok(role.includes(`\`${findingsFile(dir, "p1-repair")}\` lists the open findings.`), role);
	assert.ok(role.includes("Answer every finding under `answers` by its `id`"), role);
	assert.ok(role.includes(ON_FILE), role);
	assert.ok(prompt.startsWith(REPAIR), prompt);
	const plain = textOf(atRepair(), "p1-repair");
	assert.doesNotMatch(plain.role + plain.prompt, /finding|answers/);
});

test("a repair is told what the orchestrator asks for, what happened, and what is red", () => {
	const h = started();
	h.holdProblems();
	after(["p1-plan", "p1-execute"], h);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	h.resolve("repair", { instructions: "Mend the parser." });
	const { role, prompt } = textOf(h, "p1-repair");
	assert.match(role, /^Repairer for plan `1`\./);
	assert.match(role, /without weakening tests/);
	assert.match(prompt, /^\/skill:systematic-debugging Mend the parser\.\n\nWhat happened \(problem `P1`\):\nred before its merge: test\n[\s\S]*Verification fails: test/);
});

test("the repairer of a red check gets each failing command with its log, fenced", (t) => {
	const tmp = makeTmp(t);
	const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
	write(tmp, { "test.log": `${lines.join("\n")}\n\`\`\`\nafter\n`, "lint.log": "lint says no\n", "types.log": "fine\n" });
	const h = started(new Host({ plans: [draft("a")], checks: ["test", "lint", "types"] }));
	after(["p1-plan", "p1-execute"], h);
	const green = h.results.bind(h);
	h.results = (key): CheckResult[] =>
		green(key).map((r) => {
			const ok = key !== "p1 merge" || r.check === "types";
			return { ...r, ok, ending: ok ? "exit 0" : "exit 1", log: path.join(tmp, `${r.check}.log`) };
		});
	h.report("p1-review1");
	const { prompt } = launchOf(h, "p1-repair");
	const tail = [...lines.slice(22), "```", "after"].join("\n"); // the last 80
	assert.equal(
		prompt,
		[
			`${REPAIR}red before its merge: test, lint`,
			`- \`test\`: \`test\`, exit 1, log \`${path.join(tmp, "test.log")}\``,
			`- \`lint\`: \`lint\`, exit 1, log \`${path.join(tmp, "lint.log")}\``,
			`Verification fails: test\nLog: ${path.join(tmp, "test.log")}\n\`\`\`\`\n${tail}\n\`\`\`\``,
			`Verification fails: lint\nLog: ${path.join(tmp, "lint.log")}\n\`\`\`\nlint says no\n\`\`\``,
		].join("\n"),
	);
});

test("a repair for a prompt check that could not be done gets the check's name and the log", (t) => {
	const log = path.join(makeTmp(t), "error.log");
	write(path.dirname(log), { "error.log": "the checks could not be done: no lane\n" });
	const h = new Host({ plans: [draft("a")], checks: [], prompts: ["look"] });
	const work = h.work.bind(h);
	h.work = (w) => {
		if (w.do !== "verify" || !("stage" in w) || w.stage === "start") return work(w);
		const result = { check: "look", ok: false, timed_out: false, ending: "", log };
		h.send({ type: "checked", plan: w.plan, results: [result], prompts: ["look"] });
	};
	after(["p1-plan", "p1-execute", "p1-review1"], started(h));
	assert.equal(
		launchOf(h, "p1-repair").prompt,
		`${REPAIR}red before its merge: look\n- \`look\`, log \`${log}\`\nVerification fails: look\nLog: ${log}\n\`\`\`\nthe checks could not be done: no lane\n\`\`\``,
	);
});

/** A run whose plan is at its check `look`, which the repo wants before the merge or at the end. */
const atCheck = (where: "prompts" | "endPrompts") =>
	after(["p1-plan", "p1-execute", "p1-review1", ...(where === "endPrompts" ? ["audit1"] : [])], started(new Host({ plans: [draft("a")], checks: [], [where]: ["look"] })));

/** The same run with another text for its check. */
function asking(h: Host, prompt: string): Host {
	const setup = h.state.setup!;
	h.state = { ...h.state, setup: { ...setup, checks: setup.checks.map((check) => ({ ...check, prompt })) } };
	return h;
}

const AS_ASKED = "The prompt is a check that the repo asks for: do what it says and nothing more.";

test("a check's prompt is the repo's own", () => {
	const h = atCheck("prompts");
	const launch = launchOf(h, "p1-check1");
	assert.deepEqual([launch.prompt, launch.cwd, launch.lane], ["/skill:look", h.plan(1).worktree, h.plan(1).lane]);
	const { role } = textOf(h, "p1-check1");
	assert.ok(role.startsWith("Checker for plan `1`. You wrote none of this code: edit nothing. The change is `git diff @{upstream}...HEAD`."), role);
	assert.ok(role.includes(AS_ASKED), role);
	assert.ok(
		role.includes("`blocking` is true when by the check's own words the work must not merge like this, or for a correctness problem or a failed requirement."),
		role,
	);
	const unchecked = "What the prompt asks for and you cannot check goes into `not_checked`, and nothing else does. It is no reason to report `failed`.";
	assert.ok(role.includes(unchecked), role);
	assert.ok(role.includes("under `findings`, [] for nothing"), role);
	assert.ok(role.includes(`in \`${dir.step("p1-check1").evidence}\` and name them under \`evidence\``), role);
	assert.ok(launch.contract.includes(role), launch.contract);

	const end = atCheck("endPrompts");
	const last = launchOf(end, "end1-check1");
	assert.deepEqual([last.prompt, last.cwd, last.lane], ["/skill:look", end.state.integration_worktree, 0]);
	const ending = textOf(end, "end1-check1").role;
	// The integration branch has no upstream. After a refused merge it can have the owner's commits: they are not this run's change.
	assert.ok(ending.startsWith("Checker for the finished run. You wrote none of this code: edit nothing. The change is `git diff main...HEAD`."), ending);
	assert.ok(ending.includes(dir.step("end1-check1").evidence), ending);
});

test("a check's prompt reaches Pi as the repo wrote it, and its skill is expanded", () => {
	const sent = (prompt: string) => launchOf(asking(atCheck("prompts"), prompt), "p1-check1").prompt;
	// Pi takes the skill's name up to a space or the end, not up to a new line or a tab.
	assert.equal(sent("/skill:look\nmore words"), "/skill:look more words");
	assert.equal(sent("/skill:look\t\n\nmore\nwords"), "/skill:look more\nwords");
	assert.equal(sent("/skill:look the app\nand more"), "/skill:look the app\nand more");
	assert.equal(sent("Open the app.\nThen /skill:look."), "Open the app.\nThen /skill:look.");
	// The prompt is an argument of pi: with one of these first it would be read as an option or a file.
	assert.equal(sent("- open the app"), " - open the app");
	assert.equal(sent("@docs/check.md says how"), " @docs/check.md says how");
});

test("a repair of a red prompt check gets what the check found", () => {
	const h = started(new Host({ plans: [draft("a")], prompts: ["look"] }));
	after(["p1-plan", "p1-execute", "p1-review1"], h);
	h.report("p1-check1", blockers(1));
	const { role } = textOf(h, "p1-repair");
	const file = findingsFile(dir, "p1-repair");
	assert.equal(
		launchOf(h, "p1-repair").prompt,
		`${REPAIR}red before its merge: look\n- \`look\`: its session \`p1-check1\` found what must not merge\nVerification fails: look\nWhat it found: ${file}`,
	);
	assert.ok(role.includes("`run_checks` cannot run a check that is a prompt: the run does it again after you."), role);
	assert.ok(role.includes(`\`${file}\` lists the open findings.`), role);
	const plain = textOf(atRepair(), "p1-repair").role;
	assert.ok(plain.endsWith("without weakening tests."), plain);
});

test("a repair whose answer also replaced the red check gets what that check said", () => {
	const setup = { checks: [{ name: "test", source: "AGENTS.md", command: "npm test" }, { name: "look", source: "AGENTS.md", command: "sh look.sh" }] };
	const atMerge = () => {
		const h = new Host({ plans: [draft("a")], prompts: ["look"] });
		h.holdProblems();
		return after(["p1-plan", "p1-execute"], started(h));
	};
	const command = atMerge();
	command.red["p1 merge"] = ["test"];
	command.report("p1-review1");
	assert.deepEqual(command.resolve("repair", { setup }), ["p1-repair"]);
	const { prompt } = textOf(command, "p1-repair");
	assert.ok(prompt.includes("\nVerification fails: test\nLog: p1 merge.log\n"), prompt);

	const session = atMerge();
	session.report("p1-review1");
	session.report("p1-check1", blockers(1));
	assert.deepEqual(session.resolve("repair", { setup }), ["p1-repair"]);
	assert.ok(textOf(session, "p1-repair").prompt.endsWith(`\nVerification fails: look\nWhat it found: ${findingsFile(dir, "p1-repair")}`));
});

test("the auditor is told to leave out the blocked and skipped plans, when there are some", () => {
	const h = started(new Host({ plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c")] }));
	h.report("p1-plan", { status: "blocked" });
	after(["p3-plan", "p3-execute", "p3-review1"], h);
	const { prompt } = launchOf(h, "audit1");
	assert.ok(prompt.startsWith("Audit the spec `/runs/demo/spec.md` against `git diff main...HEAD` on this branch"), prompt);
	const left_out =
		"Leave out what belongs to these blocked or skipped plans, in the spec and in the notes: plan 1 `a`, plan 2 `b`. None of it is a " +
		"gap: do not list it under `gaps`, not even as out of scope. Do audit what these later plans had to do";
	assert.ok(prompt.includes(left_out), prompt);
	assert.ok(prompt.endsWith("Write `/runs/demo/steps/audit1/audit.md`."), prompt);
	assert.ok(prompt.includes("`manual_checks`"), prompt);
	assert.equal(
		textOf(h, "audit1").role,
		"Auditor, round `1`. Read only. Report each gap in one line under `gaps`, and the file as `audit_file`. Its file lies outside " +
			"the worktree: write it there, and nothing in the worktree.",
	);
	assert.ok(prompt.includes("\n- plan 3 `c`: c\nWrite "), prompt);
	const alone = started(new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })] }));
	alone.report("p1-plan", { status: "blocked" });
	assert.doesNotMatch(launchOf(alone, "audit1").prompt, /later plans/);
	const merged = after(["p1-plan", "p1-execute", "p1-review1"]);
	assert.doesNotMatch(launchOf(merged, "audit1").prompt, /Leave out|later plans/);
	merged.finish();
	merged.feedBack();
	after(["p2-plan", "p2-execute", "p2-review1"], merged);
	assert.doesNotMatch(launchOf(merged, "audit2").prompt, /Leave out|later plans/); // nothing is left out
});

test("the auditor is told to audit what a later plan took over from a blocked one", () => {
	const h = started(new Host({ plans: [draft("a"), draft("b")] }));
	h.report("p1-plan", { status: "blocked" });
	after(["p2-plan", "p2-execute", "p2-review1"], h);
	h.finish();
	h.feedBack("do the work of plan 1,\nwithout the token");
	after(["p3-plan", "p3-execute", "p3-review1"], h);
	const { prompt } = launchOf(h, "audit2");
	assert.ok(prompt.includes("in the spec and in the notes: plan 1 `a`. None of it is a gap"), prompt);
	const taken =
		"not even as out of scope. Do audit what these later plans had to do, also where it is work of a plan that you leave out. What is " +
		"missing of it is a gap. Where two of them differ, the later one counts:\n- plan 2 `b`: b\n" +
		"- plan 3 `feedback-1`: do the work of plan 1, without the token\nWrite `/runs/demo/steps/audit2/audit.md`.";
	assert.ok(prompt.endsWith(taken), prompt);
});

test("the auditor is told to audit what a plan of the split took over from a blocked one before it started", () => {
	const h = started(new Host({ plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c"), draft("d", { depends_on: [3] })] }));
	h.report("p1-plan", { status: "blocked" });
	h.send({ type: "noted", notes: [], changes: [{ n: 4, carry: ["the tests of plan 1"], scope: "the work of plan 1" }], choices: [] });
	after(["p3-plan", "p3-execute", "p3-review1", "p4-plan", "p4-execute", "p4-review1"], h);
	const { prompt } = launchOf(h, "audit1");
	assert.ok(prompt.includes("\n- plan 3 `c`: c\n- plan 4 `d`: the work of plan 1; carried over from earlier plans: the tests of plan 1\nWrite "), prompt);
});

test("the auditor is told that the owner's notes win, when there are some", () => {
	const audit = (h: Host) => launchOf(after(["p1-plan", "p1-execute", "p1-review1"], h), "audit1");
	const text = "The owner's notes in your contract win over the spec. Audit them too.";
	assert.ok(!audit(started()).prompt.includes(text));
	const h = started();
	h.send({ type: "noted", notes: ["Use blue."], changes: [], choices: [] });
	assert.ok(audit(h).prompt.includes(text));
});

/** What a step is told after its usual prompt when the owner ruled on the step before it. */
const ruled = (step: string, saw: string) => `\n\n${ruling(step, saw)}`;
const ruling = (step: string, saw: string) => `The step before you, \`${step}\`, stopped: ${saw}\nThe owner ruled on that: up to 300 dollars\nis fine\nGo on from what is already done.`;
const RULING = "up to 300 dollars\nis fine";

test("the step after one with a ruling gets the stop and the ruling, and the ones after it do not", () => {
	const h = after(["p1-plan"]);
	h.report("p1-execute", stopAt("the price is over 200 dollars"));
	h.rule(RULING);
	const saw = "“the price is over 200 dollars”. the price is over 200 dollars: seen";
	assert.equal(launchOf(h, "p1-execute-2").prompt, `/skill:executing-plans /plans/p1-plan.md${ruled("p1-execute", saw)}`);
	h.report("p1-execute-2");
	assert.equal(launchOf(h, "p1-review1").prompt, "/skill:code-review high");
});

test("a review, a check and an audit that are done again get the ruling too", () => {
	const review = after(["p1-plan", "p1-execute"]);
	review.report("p1-review1", stopAt("the price"));
	review.rule(RULING);
	assert.ok(launchOf(review, "p1-review1-2").prompt.endsWith(ruled("p1-review1", "“the price”. the price: seen")));

	for (const [asked, sent] of [
		["/skill:look", "/skill:look "], // Pi takes the skill's name up to a space: no line break may follow it
		["/skill:look\n", "/skill:look "],
		["/skill:look\nthe app", "/skill:look the app\n\n"],
		["Open the app.", "Open the app.\n\n"],
		["- open the app", " - open the app\n\n"],
	]) {
		const check = asking(atCheck("prompts"), asked);
		check.report("p1-check1", stopAt("the price"));
		check.rule(RULING);
		assert.equal(launchOf(check, "p1-check2").prompt, `${sent}${ruling("p1-check1", "“the price”. the price: seen")}`);
	}

	const audit = after(["p1-plan", "p1-execute", "p1-review1"]);
	audit.report("audit1", stopAt("the price"));
	audit.rule(RULING);
	assert.ok(launchOf(audit, "audit1-2").prompt.endsWith(ruled("audit1", "“the price”. the price: seen")));
});

test("a stop without words is told by its summary", () => {
	const h = new Host({ plans: [draft("a")] });
	h.answer = (d) => (d.kind === "stop_check" ? { kind: "stop_check", met: true, evidence: "it is" } : h.answerDefault(d));
	started(h).report("p1-plan", { status: "stop", summary: "too expensive" });
	h.rule(RULING);
	assert.ok(launchOf(h, "p1-plan-2").prompt.endsWith(ruled("p1-plan", "too expensive")), launchOf(h, "p1-plan-2").prompt);
});

test("the planner of feedback is told that the owner asked for it, and that it wins", () => {
	const h = after(["p1-plan", "p1-execute", "p1-review1", "audit1"]);
	const told = "The owner asked for this after the report. Where the spec says otherwise, this wins.";
	h.feedBack("Make it blue.");
	assert.equal(launchOf(h, "p2-plan").prompt, `/skill:writing-plans /runs/demo/spec.md\nScope of this plan: Make it blue.\n${told}`);
	assert.ok(!launchOf(started(), "p1-plan").prompt.includes(told));
});

test("the merger of the main branch gets that branch and git's conflict", () => {
	const h = after(["p1-plan", "p1-execute", "p1-review1", "audit1"]);
	h.syncs = [{ conflict: "main does not merge into demo: conflicts in a.txt" }];
	h.integrate();
	const { prompt, contract, cwd } = launchOf(h, "main1-sync");
	assert.equal(cwd, h.state.integration_worktree);
	assert.ok(prompt.startsWith("Merge `main` into this branch with `git merge main`; never rebase."), prompt);
	assert.ok(prompt.includes("main does not merge into demo: conflicts in a.txt"), prompt);
	assert.ok(prompt.includes("Nothing that `main` has may be lost."), prompt);
	assert.ok(prompt.endsWith("Then make `run_checks` green."), prompt);
	assert.ok(contract.includes("Merger for the merge into `main`. Never weaken or delete a test"), contract);
	assert.doesNotMatch(prompt + contract, /undefined|null|plan file/);
});

test("the merger after one that did not end well is told how that ended, and to look at the merge as it is", () => {
	const h = after(["p1-plan", "p1-execute", "p1-review1", "audit1"]);
	h.syncs = [{ conflict: "conflicts in a.txt" }, { moved: true }];
	h.integrate();
	h.report("main1-sync", { findings: [{ text: "the owner's\nexport is lost", category: "correctness", blocking: true }] });
	h.integrate();
	const { prompt } = launchOf(h, "main2-sync");
	assert.ok(prompt.startsWith("Merge `main` into this branch with `git merge main`; never rebase.\nAn earlier session did this merge"), prompt);
	assert.ok(prompt.includes("and it did not end well: main1-sync found: the owner's export is lost\n"), prompt);
	assert.ok(prompt.includes("can be in this branch already, committed or not"), prompt);
	assert.ok(prompt.endsWith("Then make `run_checks` green."), prompt);
	assert.doesNotMatch(prompt, /undefined|null|by itself/);
});

test("the checker of a merge into the main branch judges the diff to that branch", () => {
	const h = after(["p1-plan", "p1-execute", "p1-review1", "p1-check1", "audit1"], started(new Host({ plans: [draft("a")], prompts: ["look"] })));
	h.syncs = [{ moved: true }];
	h.integrate();
	const { role, prompt } = textOf(h, "main1-check1");
	assert.equal(prompt, "/skill:look");
	assert.ok(role.startsWith("Checker for the merge into `main`. You wrote none of this code: edit nothing. The change is `git diff main...HEAD`."), role);
});

test("a stop point that the owner has ruled on does not stop a step again", () => {
	const { contract } = launchOf(started(), "p1-plan");
	const stops = contract.split("\n").find((line) => line.startsWith("**Stop points.**"))!;
	assert.ok(stops.includes("One that the owner has ruled on, in the notes below, does not stop you again."), stops);
});

test("a session that is opened again is told why, and to go on", () => {
	const h = started();
	const launch = stepLaunch(h.state, dir, workOf(h, "p1-plan"), { first: false, why: "no event for 30 minutes" });
	assert.equal(
		launch.prompt,
		"Your session was closed (no event for 30 minutes) and is open again. Look at what is already done, go on from there, " +
			"and end the step with `report_step`.",
	);
	assert.equal(launch.contract, launchOf(h, "p1-plan").contract);
});

test("the contract has the spec, the report's language, the owner's notes and the references", () => {
	const h = new Host({ plans: [draft("a")] });
	const references = [{ path: "/runs/demo/references/a.png", about: "the home page" }];
	h.state = { ...h.state, language: "German", notes: ["Use SQLite.", "No new\ndependency."], references };
	const { contract } = launchOf(started(h), "p1-plan");
	assert.ok(contract.includes("findings and gaps in German: the owner reads them."), contract);
	assert.ok(
		contract.includes(
			"**Sources.** The spec is `/runs/demo/spec.md`. The owner also decided, in a conversation the spec does not contain:" +
				"\n\n- Use SQLite.\n- No new dependency.\n",
		),
		contract,
	);
	assert.ok(contract.endsWith("\n- `/runs/demo/references/a.png`: the home page\n"), contract);
	const plain = launchOf(started(), "p1-plan").contract;
	assert.ok(plain.endsWith("**Sources.** The spec is `/runs/demo/spec.md`.\n"), plain);
	assert.doesNotMatch(plain, /The owner also decided|References/);
});

test("delivery sync and check prompts name Delivery.target instead of main_branch", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	h.finish();
	h.syncs = [{ conflict: "conflict in a.txt" }];
	h.integrate("release/v2");
	const syncLaunch = stepLaunch(h.state, dir, { do: "launch", step: "main1-sync", kind: "sync", plan: null, round: 1 }, { first: true, why: "" });
	assert.ok(syncLaunch.contract.includes("Merger for the merge into `release/v2`."), syncLaunch.contract);
	assert.ok(syncLaunch.prompt.includes("git merge release/v2") && syncLaunch.prompt.includes("Nothing that `release/v2` has may be lost."), syncLaunch.prompt);
	h.syncs = [{ moved: true }];
	h.report("main1-sync");
	const checkLaunch = stepLaunch(h.state, dir, { do: "launch", step: "main1-check1", kind: "check", plan: null, round: 1, check: "look" }, { first: true, why: "" });
	assert.ok(checkLaunch.contract.includes("Checker for the merge into `release/v2`."), checkLaunch.contract);
	assert.ok(checkLaunch.contract.includes("`git diff release/v2...HEAD`"), checkLaunch.contract);
});

test("the merger names the earlier target branch when a prior failed sync merged a different branch", () => {
	const h = after(["p1-plan", "p1-execute", "p1-review1", "audit1"]);
	h.syncs = [{ conflict: "conflicts in a.txt" }, { moved: true }];
	h.integrate("release/v1");
	h.report("main1-sync", { status: "failed", summary: "could not resolve" });
	h.integrate("release/v2");
	const { prompt } = launchOf(h, "main2-sync");
	assert.ok(prompt.startsWith("Merge `release/v2` into this branch with `git merge release/v2`; never rebase.\n"), prompt);
	assert.ok(
		prompt.includes("An earlier session merged `release/v1` into this branch, and it did not end well: main1-sync failed: could not resolve\n"),
		prompt,
	);
	assert.ok(!prompt.includes("An earlier session did this merge"), prompt);
});

/** The execute step failed, and its problem waits. */
function executeFailed(): Host {
	const h = started();
	h.holdProblems();
	h.report("p1-plan");
	h.report("p1-execute", { status: "failed", summary: "no\ntoken" });
	return h;
}
const GO_ON = "Go on from what is already done.";

test("a step that is done again is told what happened, and what the orchestrator says", () => {
	const failed = "\n\nThe step `p1-execute` did not finish: p1-execute failed: no token\n";
	const usual = "/skill:executing-plans /plans/p1-plan.md";
	const again = executeFailed();
	again.resolve("again", { note: "Use the mirror." });
	assert.equal(launchOf(again, "p1-execute-2").prompt, `${usual}${failed}The orchestrator says: Use the mirror.\n${GO_ON}`);
	again.report("p1-execute-2");
	assert.equal(launchOf(again, "p1-review1").prompt, "/skill:code-review high"); // only the step itself

	const plain = executeFailed();
	plain.resolve("again");
	assert.equal(launchOf(plain, "p1-execute-2").prompt, `${usual}${failed}${GO_ON}`);

	const repaired = executeFailed();
	repaired.resolve("repair");
	assert.doesNotMatch(launchOf(repaired, "p1-repair").prompt, /did not finish/); // it has its problem already
	repaired.report("p1-repair");
	assert.equal(launchOf(repaired, "p1-execute-2").prompt, `${usual}${failed}\`p1-repair\` then did this: Mend it.\n${GO_ON}`);
});

test("a repair that is done again has its instructions, and is told that it did not finish", () => {
	const h = started();
	h.holdProblems();
	after(["p1-plan", "p1-execute"], h);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	h.resolve("repair", { instructions: "Mend the parser." });
	h.report("p1-repair", { status: "failed", summary: "died" });
	h.resolve("again");
	const { prompt } = launchOf(h, "p1-repair-2");
	assert.ok(prompt.startsWith("/skill:systematic-debugging Mend the parser.\n\nWhat happened (problem `P1`):\n"), prompt);
	assert.ok(prompt.endsWith(`\n\nThe step \`p1-repair\` did not finish: p1-repair failed: died\n${GO_ON}`), prompt);
});

test("a check after the repair for its session is told of both, and one that is done again of the first", () => {
	const checkFailed = () => {
		const h = started(new Host({ plans: [draft("a")], prompts: ["look"] }));
		h.holdProblems();
		after(["p1-plan", "p1-execute", "p1-review1"], h);
		h.report("p1-check1", { status: "failed", summary: "no browser" });
		return h;
	};
	const failed = "/skill:look The step `p1-check1` did not finish: p1-check1 failed: no browser\n";
	const again = checkFailed();
	again.resolve("again");
	assert.equal(launchOf(again, "p1-check2").prompt, `${failed}${GO_ON}`);
	const repaired = checkFailed();
	repaired.resolve("repair");
	repaired.report("p1-repair");
	assert.equal(launchOf(repaired, "p1-check2").prompt, `${failed}\`p1-repair\` then did this: Mend it.\n${GO_ON}`);
});

test("a repair for a new problem is not told that it redoes an earlier one", () => {
	const h = new Host({ plans: [draft("a")] });
	h.holdProblems();
	h.alwaysRed["p1 start"] = ["test"];
	h.go();
	h.resolve("repair");
	h.report("p1-repair", { status: "failed", summary: "died" }); // P2
	h.resolve("repair");
	assert.deepEqual(h.report("p1-repair-2"), ["verify p1 start", "ask problem"]); // P3
	h.resolve("repair");
	const { prompt } = launchOf(h, "p1-repair-3");
	assert.match(prompt, /What happened \(problem `P3`\)/);
	assert.doesNotMatch(prompt, /did not finish/);
});

test("a review after one that did not say what it found looks at everything again", () => {
	const h = started();
	h.holdProblems();
	after(["p1-plan", "p1-execute"], h);
	h.report("p1-review1", { findings: undefined, head: "abc1234" });
	h.resolve("again");
	const { prompt } = launchOf(h, "p1-review1-2", { head: "abc1234" });
	assert.equal(prompt, `/skill:code-review high\n\nThe step \`p1-review1\` did not finish: p1-review1 does not say what it found\n${GO_ON}`);
});
