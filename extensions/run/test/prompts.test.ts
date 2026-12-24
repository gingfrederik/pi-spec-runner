import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { planOf } from "../core/plans.ts";
import type { Launch } from "../core/protocol.ts";
import type { CheckResult, Plan } from "../core/state.ts";
import { findingsFile, findingsText, stepLaunch, stepText } from "../host/prompts.ts";
import { runDir } from "../io/dir.ts";
import { carriedEnv } from "../io/launch.ts";
import { roleEnv } from "../role.ts";
import { blockers, draft, Host } from "./host.ts";
import { makeTmp, write } from "./repo.ts";

const dir = runDir("/runs/demo");

/** The launch of a step that is running. */
function workOf(h: Host, step: string): Launch {
	const work = h.state.doing.map((d) => d.work).find((w) => w.do === "launch" && w.step === step);
	assert.ok(work?.do === "launch", `${step} is not running: ${h.running().join(", ")}`);
	return work;
}

const launchOf = (h: Host, step: string, lacks?: Plan[]) => stepLaunch(h.state, dir, workOf(h, step), { first: true, why: "", lacks });
const textOf = (h: Host, step: string, lacks?: Plan[]) => stepText(h.state, dir, workOf(h, step), lacks);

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
const atRedfix = () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	return h;
};

test("every kind of step is launched with a filled contract and prompt, in its worktree and lane", () => {
	const atAudit = () => after(["p1-plan", "p1-execute", "p1-review1"]);
	const cases: [string, () => Host][] = [
		["p1-plan", started], ["p1-execute", () => after(["p1-plan"])], ["p1-sync", atSync],
		["p1-review1", () => after(["p1-plan", "p1-execute"])], ["p1-fix1", atFix], ["p1-redfix", atRedfix], ["audit1", atAudit],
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
		assert.deepEqual(launch.env, { ...carriedEnv(), ...roleEnv({ role: "step", run: dir.root, step }) });
	}
});

test("every step's contract holds the rules of a step, and stays short", () => {
	const { contract } = launchOf(started(), "p1-plan");
	const rules = [
		"Never ask the user", "Never merge, push, rebase", "Never invoke `finishing-a-development-branch`", "`ask_run`", "`report_step`",
		"status `stop`", "`blocked`", "`manual_checks`",
	];
	for (const rule of rules) assert.ok(contract.includes(rule), rule);
	const whose =
		"The scope, what is carried over, the plan and the orchestrator's answers are the run's own words: never report them as a decision of the " +
		"owner or a rule of the spec.";
	assert.ok(contract.includes(whose), contract);
	const left =
		"`manual_checks` is what is left for the owner after the whole run, also a review that the spec keeps for the owner. What the run does " +
		"itself is never in it: its own reviews, its merges, the other plans, the check of a stop point.";
	assert.ok(contract.includes(left), contract);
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
	const { prompt } = launchOf(h, "p3-sync", [h.plan(1)]);
	assert.ok(prompt.startsWith("Merge `demo` into this branch with `git merge demo`; never rebase."), prompt);
	assert.ok(prompt.includes("these plans merged:\n- plan 1 `a`: added the parser\nResolve each conflict"), prompt);
	assert.doesNotMatch(prompt, /plan 2/);
	assert.ok(prompt.endsWith("Then make `run_checks` green."), prompt);
	assert.match(textOf(h, "p3-sync").role, /do not copy it in\. List the conflicted files under `notes`\./);
	// The integration branch can also move by a commit that is no plan's.
	assert.doesNotMatch(launchOf(h, "p3-sync", []).prompt, /these plans merged/);
});

test("a later review round lists what was found before and what was answered", () => {
	const h = after(["p1-plan", "p1-execute"]);
	assert.doesNotMatch(launchOf(h, "p1-review1").prompt, /Earlier rounds/);
	assert.equal(launchOf(h, "p1-review1").prompt, "/skill:code-review high");
	h.report("p1-review1", blockers(1, 3));
	h.report("p1-fix1", {
		answers: [
			{ id: "F1", result: "fixed", detail: "abc1234" },
			{ id: "F2", result: "rejected", detail: "it is\nintended" },
			{ id: "F3", result: "deferred", detail: "cosmetic" },
		],
	});
	assert.equal(
		launchOf(h, "p1-review2").prompt,
		[
			"/skill:code-review high",
			"Earlier rounds:",
			"F1 — f0 — fixed: abc1234",
			"F2 — f1 — rejected: it is intended",
			"F3 — f2 — deferred: cosmetic",
			"F4 — f3 — not answered",
		].join("\n"),
	);
	const { role } = textOf(h, "p1-review2");
	assert.ok(role.startsWith("Reviewer, round `2`, for plan `1`."), role);
	assert.match(role, /The review scope is `git diff @\{upstream\}\.\.\.HEAD`/);
	assert.ok(role.includes("spec at `/runs/demo/spec.md` or of the plan `/plans/p1-plan.md`"), role);
});

test("the fixer reads the review's findings, each with its id, category and whether it blocks", () => {
	const h = after(["p1-plan", "p1-execute"]);
	h.report("p1-review1", blockers(1, 1));
	assert.equal(findingsFile(dir, "p1-review1"), path.join("/runs/demo/steps/p1-review1/findings.md"));
	assert.equal(launchOf(h, "p1-fix1").prompt, `/skill:receiving-code-review ${findingsFile(dir, "p1-review1")}`);
	const text = findingsText(h.plan(1), "p1-review1");
	assert.match(text, /## F1\ncategory: correctness\nblocking: true\n\nf0\n/);
	assert.match(text, /## F2\ncategory: correctness\nblocking: false\n\nf1\n/);
});

test("the fixer of a red check gets each failing command with its log, fenced", (t) => {
	const tmp = makeTmp(t);
	const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
	write(tmp, { "test.log": `${lines.join("\n")}\n\`\`\`\nafter\n`, "lint.log": "lint says no\n", "types.log": "fine\n" });
	const h = started(new Host({ plans: [draft("a")], checks: ["test", "lint", "types"] }));
	after(["p1-plan", "p1-execute"], h);
	const green = h.results.bind(h);
	h.results = (key): CheckResult[] =>
		green(key).map((r) => ({ ...r, ok: key !== "p1 merge" || r.check === "types", log: path.join(tmp, `${r.check}.log`) }));
	h.report("p1-review1");
	const { prompt } = launchOf(h, "p1-redfix");
	const tail = [...lines.slice(22), "```", "after"].join("\n"); // the last 80
	assert.equal(
		prompt,
		[
			`/skill:systematic-debugging Verification fails: test\nLog: ${path.join(tmp, "test.log")}\n\`\`\`\`\n${tail}\n\`\`\`\``,
			`Verification fails: lint\nLog: ${path.join(tmp, "lint.log")}\n\`\`\`\nlint says no\n\`\`\``,
		].join("\n"),
	);
});

test("the auditor is told to leave out the blocked and skipped plans, when there are some", () => {
	const h = started(new Host({ plans: [draft("a"), draft("b", { depends_on: [1] }), draft("c")] }));
	h.report("p1-plan", { status: "blocked" });
	after(["p3-plan", "p3-execute", "p3-review1"], h);
	const { prompt } = launchOf(h, "audit1");
	assert.ok(prompt.startsWith("Audit the spec `/runs/demo/spec.md` against `git diff main...HEAD` on this branch"), prompt);
	assert.ok(prompt.includes("Leave out requirements of these blocked or skipped plans: plan 1 `a`, plan 2 `b`. "), prompt);
	assert.ok(prompt.endsWith("Write `/runs/demo/steps/audit1/audit.md`."), prompt);
	assert.ok(prompt.includes("`manual_checks`"), prompt);
	assert.equal(
		textOf(h, "audit1").role,
		"Auditor, round `1`. Read only. Report each gap in one line under `gaps`, and the file as `audit_file`. Its file lies outside " +
			"the worktree: write it there, and nothing in the worktree.",
	);
	const merged = after(["p1-plan", "p1-execute", "p1-review1"]);
	assert.doesNotMatch(launchOf(merged, "audit1").prompt, /Leave out/);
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
