import assert from "node:assert/strict";
import { test } from "node:test";
import { answerProblems } from "../core/answers.ts";
import type { CheckDraft, Decision, SetupPatch } from "../core/protocol.ts";
import { isEnglish, LABELS, choicesText, reportText } from "../core/report.ts";
import type { RunState, StepReport } from "../core/state.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";

const FACTS = {
	head: "abc1234", diff_stat: " a.ts | 2 +-\n 1 file changed", report_dir: "/runs/demo",
	report_of: (step: string) => `/runs/demo/steps/${step}/report.json`,
	choices_file: "/runs/demo/choices.md",
};
const WORDS = "Stop and report when the price is over 200 dollars.";

const report = (h: Host, facts: Parameters<typeof reportText>[1] = FACTS) => reportText(h.state, facts);
const firstTen = (text: string) => text.split("\n").slice(0, 10).join("\n");

function assertHas(text: string, ...parts: string[]): void {
	for (const part of parts) assert.ok(text.includes(part), `${part} is not in:\n${text}`);
}

/** The lines below a heading, up to the next one. */
function section(text: string, heading: string): string {
	const from = text.indexOf(`## ${heading}\n`);
	assert.ok(from >= 0, `no section ${heading} in:\n${text}`);
	return text.slice(from).split("\n## ")[0];
}

/** Answers the decision of this kind with no call at all, so the fallback applies. */
function silent(h: Host, kind: Decision["kind"]): void {
	h.answer = (d) => (d.kind === kind ? "none" : h.answerDefault(d));
}

test("a clean run is complete, and its report says who asked for each check", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.finish();
	const text = report(h);
	assert.equal(text.split("\n")[0], "# demo: complete");
	assertHas(firstTen(text), "Nothing is open.", "Done.");
	assertHas(section(text, "Checks"), "| Check | Asked by | Command | Baseline | Last result | Log |",
		"| test | AGENTS.md | `test` | green | green, Plan 2 | `p2 merge.log` |", "Nothing else was checked.");
	assertHas(section(text, "Result"), "`demo`", "`abc1234`", "1 file changed", "Not merged into `main`.");
	assertHas(section(text, "Plans"), "| 1 | a | merged | ok | 0 (0 blocking) | — |", "| 2 | b | merged |");
	assertHas(section(text, "Audit"), "Audit 1", "Gaps: 0", "`/a/audit1.md`");
	assert.doesNotMatch(text, /## (Open items|Choices|Only you|Findings not fixed|Why the run halted)|null|undefined/);
});

test("without a check the report says that nobody checked, and without a setup that nobody knows", () => {
	const none = new Host({ plans: [draft("a")], checks: [] });
	none.finish();
	assertHas(section(report(none), "Checks"), "No file of this repo asks for a check: nobody checked this work.");
	const unknown = new Host({ plans: [draft("a")] });
	silent(unknown, "setup");
	unknown.go();
	assertHas(section(report(unknown), "Checks"), "It is not known what this repo checks: nobody checked this work.");
});

function assertHalt(h: Host, parts: string[]): string {
	assert.ok(h.state.ended);
	const text = report(h);
	assert.equal(text.split("\n")[0], "# demo: halted");
	assertHas(firstTen(text), ...parts);
	assert.doesNotMatch(text, /null|undefined/);
	return text;
}

test("a stop point with words says the words, the plan and the evidence at the top", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.go();
	h.report("p1-plan", stopAt(WORDS));
	const text = assertHalt(h, [`Stop point met at Plan 1: “${WORDS}” — ${WORDS}: seen`]);
	assertHas(section(text, "Why the run halted"), `${WORDS}: seen`);
});

test("a stop point without words says the plan and the evidence", () => {
	const h = new Host({ plans: [draft("a")] });
	h.answer = (d) => (d.kind === "stop_check" ? { kind: "stop_check", met: true, evidence: "it is" } : h.answerDefault(d));
	h.go();
	h.report("p1-plan", { status: "stop", summary: "too expensive" });
	assertHalt(h, ["Stop point met at Plan 1 — too expensive"]);
});

test("a stop point that an audit met has no plan", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	h.report("audit1", stopAt("the price is too high"));
	assertHalt(h, ["Stop point met at the audit: “the price is too high” — the price is too high: seen"]);
});

test("a long halt evidence is cut at the top and given in full below", () => {
	const evidence = `${"x".repeat(200)}\n${"y".repeat(200)} the end`;
	const h = new Host({ plans: [draft("a")] });
	h.go();
	h.report("p1-plan", { status: "stop", summary: "s", stop: { words: WORDS, evidence, in_spec: true } });
	const text = assertHalt(h, [`${"x".repeat(200)} ${"y".repeat(99)}…`]);
	assert.doesNotMatch(firstTen(text), /the end/);
	assertHas(section(text, "Why the run halted"), evidence);
	assertHas(section(text, "Plans"), `${"y".repeat(200)} the end`);
});

test("a halt before any plan says why it came", () => {
	const setup = new Host({ plans: [draft("a")] });
	silent(setup, "setup");
	setup.go();
	assertHalt(setup, ["The run stopped: it is not known what the repo checks, so nothing can be verified"]);
	const baseline = new Host({ plans: [draft("a")] });
	baseline.baselineFails = ["npm ci exited 1"];
	baseline.holdProblems();
	baseline.go();
	baseline.resolve("halt", { why: "npm ci needs a token" });
	assertHalt(baseline, ["The run stopped: npm ci needs a token"]);
});

test("a halt for a branch left over says why it came", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.startFails[1] = { reason: "the branch demo-1 has commits", leftover: true };
	h.holdProblems();
	h.go();
	h.resolve("halt", { why: "remove the branch demo-1" });
	assertHalt(h, ["The run stopped: remove the branch demo-1"]);
});

test("an open check that never ran reads differently from a red one", () => {
	const h = new Host({ plans: [draft("a")], checks: ["test", "lint"], baselineRed: ["lint"] });
	h.alwaysRed["p1 merge"] = ["lint"];
	const results = h.results.bind(h);
	h.results = (key) => results(key).filter((x) => x.check !== "db");
	h.answer = (d) => {
		const a = h.answerDefault(d);
		if (a.kind === "setup") a.setup.checks.push({ ...a.setup.checks[0], name: "db", command: "db", paths: ["sql"] });
		return a;
	};
	h.finish();
	const text = report(h);
	const open = section(text, "Open items");
	assertHas(open, "- Check `lint`: red, Log: `p1 merge.log`", "- Check `db`: never ran");
	assertHas(section(text, "Checks"), "| lint | AGENTS.md | `lint` | red | red, Plan 1 | `p1 merge.log` |",
		"| db | AGENTS.md | `db` | — | never ran | — |");
	assertHas(text.split("\n")[2], "Open items: 2", "Red in the baseline: `lint`");
});

test("an open check that ran earlier and not before the last merge says so", () => {
	const h = new Host({ plans: [draft("a"), draft("b")], checks: ["test", "lint"] });
	const results = h.results.bind(h);
	h.results = (key) => results(key).filter((x) => key !== "p2 merge" || x.check !== "lint");
	h.finish();
	const text = report(h);
	assertHas(section(text, "Open items"), "- Check `lint`: did not run before the merge of Plan 2");
	assertHas(section(text, "Checks"), "| lint | AGENTS.md | `lint` | green | did not run, Plan 2 | — |");
});

test("without opening lines the top still says the result and the first open items", () => {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })] });
	silent(h, "finish");
	h.go();
	h.report("p1-plan", { status: "blocked", summary: "no token" });
	h.report("audit1");
	assert.equal(h.state.opening?.text, null);
	assertHas(firstTen(report(h)), "# demo: complete with open items", "Open items: 2",
		"- Plan 1 `a`: blocked — p1-plan blocked: no token", "- Plan 2 `b`: skipped — plan 1 is blocked");
});

test("the opening's 5 lines, a halt and a red baseline all fit in the first 10 lines", () => {
	const h = new Host({ plans: [draft("a")], baselineRed: ["test"] });
	h.answer = (d) => (d.kind === "finish" ? { kind: "finish", opening: "one\ntwo\nthree\nfour\nfive" } : h.answerDefault(d));
	h.go();
	h.report("p1-plan", stopAt(WORDS));
	assertHalt(h, [`${WORDS}: seen`, "Red in the baseline: `test`", "one\ntwo\nthree\nfour\nfive"]);
});

test("a blocked plan shows its reason, branch and worktree, and its dependent is skipped", () => {
	const h = new Host({ plans: [draft("a", { scope: "the parser" }), draft("b", { depends_on: [1], scope: "the printer" })] });
	h.go();
	h.report("p1-plan", { status: "blocked", summary: "no token" });
	h.report("audit1");
	const plans = section(report(h), "Plans");
	assertHas(plans, "| 1 | a | blocked |", "| 2 | b | skipped |",
		"- Plan 1 `a`: p1-plan blocked: no token\n  - Not in the audit, except what a later plan took over: the parser",
		"  - Branch: `demo-1`\n  - Worktree: `/r/.worktrees/demo-1`",
		"- Plan 2 `b`: plan 1 is blocked\n  - Not in the audit, except what a later plan took over: the printer");
});

test("a plan's row has its summary, findings per round, what is unresolved, and its time", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish({
		"p1-execute": { summary: "built it" }, "p1-fix1": { summary: "renamed it" }, "p1-fix2": { summary: "moved it" },
		"p1-review1": blockers(1, 2), "p1-review2": blockers(1), "p1-review3": blockers(1), "p1-fix3": { answers: [] },
	});
	const [plan] = h.state.plans;
	const merged = { ...plan.merged!, at: new Date(Date.parse(plan.steps[0].started) + 85 * 60_000).toISOString() };
	h.state = { ...h.state, plans: [{ ...plan, merged }] };
	const rounds = "3 (1 blocking), 1 (1 blocking), 1 (1 blocking)";
	assertHas(section(report(h), "Plans"), `| 1 | a | merged | built it — p1-fix1: renamed it — p1-fix2: moved it — p1-fix3: ok | ${rounds} | F5 | 1 h 25 min |`);
});

test("the same manual check from two steps appears once, and a rejected finding with its reason", () => {
	const h = new Host({ plans: [draft("a")] });
	const manual: Partial<StepReport> = { manual_checks: ["try it on\na phone"] };
	h.finish({
		"p1-plan": manual, "p1-execute": { ...manual, decisions: ["used SQLite"] }, "p1-review1": blockers(0, 3),
		"p1-fix1": { answers: [{ id: "F1", result: "rejected", detail: "it is intended" }, { id: "F2", result: "fixed", detail: "c1" }] },
	});
	const text = report(h);
	assert.equal(text.split("try it on a phone").length, 2, text);
	assertHas(section(text, "Only you can do"), "- try it on a phone");
	assertHas(section(text, "Choices made for you"), "- **used SQLite (p1-execute)**\n  - Reason: p1-execute", "All choices (1): `/runs/demo/choices.md`");
	const findings = section(text, "Findings not fixed");
	assertHas(findings, "- Plan 1 `a`, F1 (not blocking, filed by p1-review1): f0 — rejected: it is intended",
		"- Plan 1 `a`, F3 (not blocking, filed by p1-review1): f2 — not answered");
	assert.doesNotMatch(findings, /F2/);
});

test("the choices, the warnings, the leaked plan files, the run's files and the total time are listed", () => {
	const h = new Host({ plans: [draft("a")] });
	const work = h.work.bind(h);
	const leaked_plan_files = ["docs/superpowers/plans/a.md"];
	h.work = (w) => (w.do === "merge" ? h.send({ type: "merged", plan: 1, commit: "m1", leaked_plan_files, stayed: null }) : work(w));
	h.go();
	const choice = { choice: "SQLite", reason: "it is small", alternatives: ["files", "Redis"] };
	h.send({ type: "noted", notes: [], changes: [], choices: [choice] });
	h.send({ type: "warned", text: "the disk was full" });
	h.t += 2 * 60 * 60_000;
	h.finish();
	const text = report(h);
	assertHas(
		section(text, "Choices made for you"),
		"- **SQLite**\n  - Reason: it is small\n  - Alternatives: files; Redis",
		"All choices (1): `/runs/demo/choices.md`",
	);
	assertHas(section(text, "Also"), "- the disk was full", "- Plan files merged with Plan 1 `a`: `docs/superpowers/plans/a.md`",
		"- Run files: `/runs/demo`");
	assert.match(text, /^- Total time: 2 h \d min$/m);
});

test("before the run has ended the total time counts to the writing of the report", () => {
	const h = new Host({ plans: [draft("a")] });
	const work = h.work.bind(h);
	h.work = (w) => (w.do === "write_report" ? undefined : work(w));
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	h.t += 3 * 60 * 60_000;
	h.report("audit1");
	assert.equal(h.state.ended, null);
	assertHas(report(h), "- Total time: 3 h 0 min");
});

test("what the checks at the end left open is said without a plan", () => {
	const lost = { status: "failed" as const };
	const h = new Host({ plans: [draft("a")], endChecks: ["load"], endPrompts: ["look", "call", "walk"] });
	h.state = { ...h.state, gap_plans_left: 0 };
	h.alwaysRed.end = ["load"];
	h.finish({
		"end1-check1": blockers(1), "end1-check2": lost, "end1-check3": { ...lost, summary: "no\ndevice", not_checked: ["the call"] },
		"end1-check4": { not_checked: ["dark mode"] },
	});
	const open = section(report(h), "Open items").split("\n").slice(2);
	assert.deepEqual(open.filter(Boolean), [
		"- Check `load`: red, Log: `end.log`",
		`- Check \`look\`: red, Log: \`${FACTS.report_of("end1-check1")}\``,
		`- Check \`call\`: did not finish, Log: \`${FACTS.report_of("end1-check3")}\` — no device; could not check: the call`,
		"- Check `walk`: could not check: dark mode — at the end",
	]);
	assertHas(section(report(h), "Checks"), "| load | AGENTS.md | `load` | green | red, at the end | `end.log` |",
		`| call | AGENTS.md | \`/skill:call\` | — | did not finish, at the end | \`${FACTS.report_of("end1-check3")}\` |`);
	assert.doesNotMatch(report(h), /Plan (null|end)|not finished/);
});

test("an audit round says its gaps or that it did not finish", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish({ audit1: { gaps: ["no\nprinter"] }, audit2: { status: "failed" }, "audit2-2": { status: "failed" } });
	const text = report(h);
	assertHas(section(text, "Audit"), "- Audit 1 — Gaps: 1 — `/a/audit1.md`", "- Audit 2 — not finished");
	assertHas(section(text, "Open items"), "- the audit did not finish");
	const left = new Host({ plans: [draft("a")] });
	const gaps = { gaps: ["no\nprinter"] };
	left.finish({ audit1: gaps, audit2: gaps, audit3: gaps });
	assertHas(section(report(left), "Audit"), "- Gaps left\n  - no printer");
	assertHas(section(report(left), "Open items"), "- Gap: no printer");
});

test("text with a pipe and a line break stays in its cell", () => {
	const h = new Host({ plans: [draft("a")] });
	h.answer = (d) => {
		const a = h.answerDefault(d);
		if (a.kind === "setup") a.setup.checks[0].command = "npm test |\ntee log";
		return a;
	};
	h.finish({ "p1-execute": { summary: "a | b\nand c" } });
	const text = report(h);
	assertHas(section(text, "Plans"), "| merged | a \\| b and c | 0 (0 blocking) |");
	assertHas(section(text, "Checks"), "| `npm test \\| tee log` |");
});

test("what git could not say is said", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish();
	const text = report(h, { ...FACTS, diff_stat: null });
	assertHas(section(text, "Result"), "Changes: git could not tell");
	assert.doesNotMatch(text, /null/);
	assertHas(section(report(h, { ...FACTS, diff_stat: "" }), "Result"), "Changes: none");
});

const endedPrompts = (opts: Partial<ConstructorParameters<typeof Host>[0]>, script: Record<string, Partial<StepReport>> = {}) => {
	const h = new Host({ plans: [draft("a")], ...opts });
	h.finish(script);
	return h;
};
/** The setup's check `name` is asked for with this in it. */
const withCheck = (h: Host, name: string, x: object) => {
	h.answer = (d) => {
		const a = h.answerDefault(d);
		if (a.kind === "setup") Object.assign(a.setup.checks.find((c) => c.name === name)!, x);
		return a;
	};
	return h;
};
const row = (h: Host, check: string) => section(report(h), "Checks").split("\n").find((line) => line.startsWith(`| ${check} |`));

test("a check that is a prompt shows it, where it ran last, and its step's report as its log", () => {
	const h = endedPrompts({ prompts: ["look"], endPrompts: ["call"] });
	assert.equal(row(h, "look"), `| look | AGENTS.md | \`/skill:look\` | — | green, Plan 1 | \`${FACTS.report_of("p1-check1")}\` |`);
	assert.equal(row(h, "call"), `| call | AGENTS.md | \`/skill:call\` | — | green, at the end | \`${FACTS.report_of("end1-check1")}\` |`);
});

test("the last result of a check stands beside the command that gave it, also when the setup has another one by now", () => {
	const h = new Host({ plans: [draft("a")], checks: ["test"], prompts: ["look"] });
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1", "p1-check1"]) h.report(step);
	assert.deepEqual(h.running(), ["audit1"]);
	const command = (name: string) => ({ name, source: "AGENTS.md", command: `npm run ${name}` });
	h.send({ type: "noted", notes: ["Use npm."], changes: [], choices: [], setup: { checks: [command("test"), command("look")] } });
	h.report("audit1");
	assert.ok(h.state.ended);
	assert.equal(row(h, "test"), "| test | AGENTS.md | `test` | — | green, Plan 1 | `p1 merge.log` |");
	// A session gave it, and nothing keeps the prompt that it had. Its report is named.
	assert.equal(row(h, "look"), `| look | AGENTS.md | — | — | green, Plan 1 | \`${FACTS.report_of("p1-check1")}\` |`);
});

test("a check that timed out says so", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"] });
	h.state = { ...h.state, gap_plans_left: 0 };
	const results = h.results.bind(h);
	h.results = (key) => results(key).map((x) => (key === "end" ? { ...x, ok: false, timed_out: true, ending: "stopped after 60 minutes" } : x));
	h.finish();
	assert.equal(row(h, "load"), "| load | AGENTS.md | `load` | green | timed out, at the end | `end.log` |");
	assertHas(section(report(h), "Open items"), "- Check `load`: timed out, Log: `end.log`");
});

test("a prompt check that nothing touched is not needed, also when an earlier round had needed it", () => {
	const never = withCheck(new Host({ plans: [draft("a")], prompts: ["look"] }), "look", { paths: ["app"] });
	never.go();
	never.opts = { ...never.opts, prompts: [] };
	never.finish();
	const plan = withCheck(new Host({ plans: [draft("a")], prompts: ["look"] }), "look", { paths: ["app"] });
	plan.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) plan.report(step);
	plan.opts = { ...plan.opts, prompts: [] }; // the repair takes the change back
	plan.finish({ "p1-check1": blockers(1) });
	const end = withCheck(new Host({ plans: [draft("a")], endPrompts: ["look"] }), "look", { paths: ["app"] });
	end.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1", "audit1"]) end.report(step);
	end.opts = { ...end.opts, endPrompts: [] };
	end.finish({ "end1-check1": blockers(1) });
	assert.equal(end.state.audits.length, 2);
	for (const h of [never, plan, end]) {
		assert.equal(row(h, "look"), "| look | AGENTS.md | `/skill:look` | — | not needed | — |");
		assert.equal(report(h).split("\n")[0], "# demo: complete");
	}
});

test("a check that nobody came to is not called unneeded, and one that only a blocked plan had says so", () => {
	const halted = withCheck(new Host({ plans: [draft("a")], endPrompts: ["look"] }), "look", { paths: ["app"] });
	halted.finish({ audit1: stopAt("x") });
	assert.equal(row(halted, "look"), "| look | AGENTS.md | `/skill:look` | — | never ran | — |");
	const blocked = endedPrompts({ prompts: ["look"] }, { "p1-check1": blockers(1), "p1-check2": blockers(1) });
	assert.equal(row(blocked, "look"), "| look | AGENTS.md | `/skill:look` | — | ran only for a plan that did not merge | — |");
	assertHas(section(report(blocked), "Open items"), "- Check `look`: ran only for a plan that did not merge\n");
});

test("a command with backticks stays code", () => {
	const h = withCheck(new Host({ plans: [draft("a")] }), "test", { command: "echo ``date`` | cat `x`" });
	h.finish();
	assert.ok(row(h, "test")!.includes("| ``` echo ``date`` \\| cat `x` ``` |"), row(h, "test"));
});

test("end checks that could not be done say why", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"], endPrompts: ["look"] });
	h.endNotDone = "the worktree has\nfiles";
	h.finish();
	const text = report(h);
	const why = "did not run: the worktree has files";
	assertHas(firstTen(text), "# demo: complete with open items", `- Check \`load\`: ${why}\n`, `- Check \`look\`: ${why}`);
	assert.equal(row(h, "load"), "| load | AGENTS.md | `load` | green | did not run, at the end | — |");
});

test("a stop point that an end check met names the check, and the one after it did not run", () => {
	const h = endedPrompts({ endPrompts: ["look", "call"] }, { "end1-check1": stopAt("the price is too high") });
	const text = assertHalt(h, ["Stop point met at the end check `look`: “the price is too high” — the price is too high: seen"]);
	assert.doesNotMatch(text, /the audit/);
	assertHas(section(text, "Open items"), "- Check `look`: did not finish, Log: ", "- Check `call`: did not run\n");
	assert.equal(row(h, "call"), "| call | AGENTS.md | `/skill:call` | — | did not run, at the end | — |");
});

test("what a plan's check could not check names the check, its words and the plan", () => {
	const h = endedPrompts({ prompts: ["look"] }, { "p1-check1": { not_checked: ["dark\nmode"] } });
	assertHas(section(report(h), "Open items"), "- Check `look`: could not check: dark mode — Plan 1 `a`\n");
});

const rounds = (h: Host) => section(report(h), "Plans").split("\n").find((line) => line.startsWith("| 1 |"))!.split(" | ")[4];

test("the findings per round count what a recheck opened again, and those of other steps apart", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	h.finish({
		"p1-execute": blockers(0, 1), "p1-review1": blockers(1, 1), "p1-check1": blockers(1),
		"p1-review2": { ...blockers(0, 1), rechecked: [{ id: "F2", holds: false, why: "it is\nstill there" }] },
	});
	assert.equal(rounds(h), "2 (1 blocking), 2 (1 blocking, 1 opened again), 0 (0 blocking), other steps: 2 (1 blocking)");
});

test("a review that is done again after a ruling is the same round, with what the stopped one found", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish({ "p1-review1": { ...stopAt("x"), ...blockers(1) } });
	assert.equal(rounds(h), "1 (1 blocking)");
	h.rule();
	h.finish({ "p1-review1-2": blockers(0, 1) });
	assert.equal(rounds(h), "2 (1 blocking), 0 (0 blocking)");
	const none = new Host({ plans: [draft("a")] });
	none.finish({ "p1-review1": stopAt("x") });
	assert.equal(rounds(none), "—");
});

test("a round's recheck counts from the review that says what it found, not from the one before it that did not", () => {
	const h = new Host({ plans: [draft("a")] });
	h.holdProblems();
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	h.report("p1-review1", blockers(1));
	h.report("p1-fix1");
	h.report("p1-review2", { findings: undefined, rechecked: undefined });
	h.resolve("again");
	h.report("p1-review2-2", { rechecked: [{ id: "F1", holds: false, why: "it is still there" }] });
	h.finish();
	assert.equal(rounds(h), "1 (1 blocking), 1 (1 blocking, 1 opened again), 0 (0 blocking)");
});

test("a finding that was opened again says why, and one of a check that passes now is not listed", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	const again = { rechecked: [{ id: "F1", holds: false, why: "it is\nstill there" }] };
	h.finish({
		"p1-review1": blockers(1), "p1-review2": again, "p1-review3": again, "p1-fix3": { answers: [] },
		"p1-check1": blockers(1), "p1-repair": { answers: [] },
	});
	const lines = section(report(h), "Findings not fixed").split("\n").slice(2).filter(Boolean);
	assert.deepEqual(lines, ["- Plan 1 `a`, F1 (blocking, filed by p1-review1): f0 — opened again (p1-review3): it is still there"]);
});

test("what the last end checks found is listed with the check and its step, and what an earlier round found is not", () => {
	const text = (one: string) => ({ findings: [{ text: one, category: "correctness", blocking: true }] });
	const h = endedPrompts({ endPrompts: ["look", "call"] }, {
		"end1-check1": text("old"), "end2-check1": text("older"), "end3-check1": text("the list\nis empty"),
		"end1-check2": text("gone"),
	});
	const lines = section(report(h), "Findings not fixed").split("\n").slice(2).filter(Boolean);
	assert.deepEqual(lines, ["- Check `look`, at the end (blocking, filed by end3-check1): the list is empty"]);
	const lost = { status: "failed" as const };
	const unfinished = endedPrompts({ endPrompts: ["look"] }, { "end1-check1": { ...lost, ...text("a") }, "end1-check2": { ...lost, ...text("b") } });
	assertHas(section(report(unfinished), "Findings not fixed"), "filed by end1-check1): a", "filed by end1-check2): b");
});

const DAY = 24 * 60 * 60_000;

test("what the owner ordered after the report is listed with its time, and waiting for him is no time of the run", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish({ "p1-execute": stopAt("x") });
	h.t = Date.parse("2026-01-03T10:00:00Z") - 1000;
	h.rule("250 is\nfine");
	h.t += 60 * 60_000;
	h.finish();
	h.t = Date.parse("2026-01-05T11:30:00Z") - 1000;
	h.feedBack("Make it blue.");
	h.finish();
	const text = report(h);
	assert.deepEqual(section(text, "After the report").split("\n").slice(2).filter(Boolean), [
		"- 2026-01-03 10:00 UTC — Ruling: 250 is fine", "- 2026-01-05 11:30 UTC — Feedback: Make it blue.",
	]);
	assertHas(text, "- Total time: 1 h ");
	assert.match(section(text, "Plans"), /\| 1 \| a \| merged .*\| 1 h \d min \|/);
	assert.doesNotMatch(report(endedPrompts({})), /After the report/);
});

/** The lines of the section, and that none of the report still says that nothing was merged. */
const mergedLines = (h: Host) => {
	const text = report(h);
	assert.doesNotMatch(text, /Not merged|not merged|Integration branch|could not tell|null|undefined/);
	return section(text, "Result").split("\n");
};

test("after the merge the report says as which commit, and what stayed", () => {
	const h = endedPrompts({});
	const { t } = h;
	h.t += DAY;
	h.integrate();
	assertHas(report(h).split("\n")[2], "Nothing is open. · Merged into `main`");
	assert.deepEqual(mergedLines(h).slice(2, 5), ["- Merged into `main` as `main1`.", "", "Changes:"]);
	assertHas(section(report(h), "Result"), "1 file changed");
	assertHas(section(report(h), "After the report"), "- 2026-01-02 00:00 UTC — Merge into `main`: merged\n");
	const minutes = Math.round((t - Date.parse(h.state.started)) / 60_000);
	assert.ok(minutes < 5);
	assert.match(report(h), /^- Total time: [0-5] min$/m);
	const [delivery] = h.state.deliveries;
	h.state = { ...h.state, deliveries: [{ ...delivery, result: { ...delivery.result!, stayed: ["demo is there:\nlocked", "x"] } }] } as RunState;
	assert.deepEqual(mergedLines(h).slice(2, 6), ["- Merged into `main` as `main1`.", "- Still there: demo is there: locked", "- Still there: x", ""]);
});

test("after a refusal the report says why, and the reason is once in the list of orders when more was ordered since", () => {
	const h = endedPrompts({});
	h.mainFails = "main moved";
	h.integrate();
	assertHas(firstTen(report(h)), "# demo: complete", "Nothing is open. · Not merged into `main`: main moved");
	assertHas(section(report(h), "Result"), "- Head: `abc1234`", "- Not merged into `main`: main moved\n");
	assertHas(section(report(h), "After the report"), "Merge into `main`: refused\n");
	h.mainFails = "git said:\nlocked";
	h.integrate();
	assertHas(section(report(h), "After the report"), "Merge into `main`: refused: main moved\n", "Merge into `main`: refused\n");
	assertHas(section(report(h), "Result"), "- Not merged into `main`:\n\n```\ngit said:\nlocked\n```\n");
	h.feedBack();
	h.finish();
	assertHas(section(report(h), "Result"), "- Not merged into `main`.\n");
	assertHas(section(report(h), "After the report"), "refused: main moved\n", "refused: git said: locked\n", "Feedback: make it blue");
	assert.doesNotMatch(report(h).split("\n")[2], /merged/);
});

test("the last result of a check is the one before the merge into the main branch, and the outcome stays the run's", () => {
	const h = endedPrompts({ checks: ["test", "lint"], prompts: ["look"], endPrompts: ["call"], baselineRed: ["lint"] });
	assert.equal(report(h).split("\n")[0], "# demo: complete");
	h.syncs = [{ moved: true }];
	h.integrate();
	h.report("main1-check1", { not_checked: ["dark mode"], ...blockers(1) });
	const text = report(h);
	assert.equal(text.split("\n")[0], "# demo: complete");
	assertHas(text.split("\n")[2], "Not merged into `main`: red: look");
	assert.equal(row(h, "test"), "| test | AGENTS.md | `test` | green | green, at the merge into `main` | `main.log` |");
	assert.equal(row(h, "look"), `| look | AGENTS.md | \`/skill:look\` | — | red, at the merge into \`main\` | \`${FACTS.report_of("main1-check1")}\` |`);
	assert.match(row(h, "call")!, /green, at the end/);
	assertHas(section(text, "Checks"), "- Check `look`: could not check: dark mode — at the merge into `main`\n");
	assertHas(section(text, "Findings not fixed"), "- Check `look`, at the merge into `main` (blocking, filed by main1-check1): f0");
	h.syncs = [{ moved: true }];
	h.red.main = ["test"];
	h.integrate();
	assert.match(row(h, "test")!, /red, at the merge into `main`/);
	assert.match(row(h, "look")!, /did not run, at the merge into `main` \| — \|$/);
	h.feedBack();
	h.finish();
	assert.equal(row(h, "test"), "| test | AGENTS.md | `test` | green | green, Plan 2 | `p2 merge.log` |");
});

test("an open check says too what it did before the merge into the main branch", () => {
	const h = new Host({ plans: [draft("a")], checks: ["lint"], baselineRed: ["lint"] });
	h.alwaysRed["p1 merge"] = ["lint"];
	h.finish();
	h.integrate();
	assertHas(section(report(h), "Open items"), "- Check `lint`: red, Log: `p1 merge.log` — green, at the merge into `main`\n");
});

test("a check that ran at the end after a refused merge has that result, also in a round that a ruling reopened", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"], endChecks: ["load"], endPrompts: ["look"] });
	h.finish({ audit1: stopAt("x") });
	h.syncs = [{ moved: true }];
	h.integrate();
	h.report("main1-check1", blockers(1));
	h.red.main = ["load"];
	h.integrate();
	assert.match(row(h, "load")!, /red, at the merge into `main`/);
	h.rule();
	h.finish();
	assert.equal(h.state.audits.length, 1);
	assert.match(row(h, "load")!, /green, at the end \| `end\.log` \|$/);
	assert.match(row(h, "look")!, /green, at the end \| `[^`]*end1-check1/);
	assert.doesNotMatch(report(h), /Findings not fixed/);
});

test("a round at the end that went on after a refused merge is newer only for what ran after it", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"], endPrompts: ["look"] });
	h.finish({ "end1-check1": stopAt("x") });
	h.red.main = ["load"];
	h.integrate();
	h.rule();
	h.finish();
	assert.match(row(h, "load")!, /red, at an earlier, refused merge into `main` \| `main\.log` \|$/);
	assert.match(row(h, "look")!, /green, at the end \| `[^`]*end1-check2/);
});

test("what two sessions of a check found and could not check is said once", () => {
	const lost = { status: "failed" as const, not_checked: ["dark mode"], ...blockers(1) };
	const h = endedPrompts({ prompts: ["look"] });
	h.syncs = [{ moved: true }];
	h.integrate();
	h.report("main1-check1", lost);
	h.report("main1-check2", { ...lost, ...blockers(1, 1) });
	assert.equal(section(report(h), "Checks").match(/could not check: dark mode/g)!.length, 1);
	assert.deepEqual(section(report(h), "Findings not fixed").trim().split("\n").slice(2), [
		"- Check `look`, at the merge into `main` (blocking, filed by main1-check1, main1-check2): f0",
		"- Check `look`, at the merge into `main` (not blocking, filed by main1-check2): f1",
	]);
});

test("a check whose session did not open has no log", () => {
	const h = new Host({ plans: [draft("a")], endPrompts: ["look"] });
	const work = h.work.bind(h);
	h.work = (w) => (w.do === "launch" && w.kind === "check" ? h.send({ type: "launch_failed", step: w.step, reason: "no window" }) : work(w));
	h.finish();
	assert.match(row(h, "look")!, /did not finish, at the end \| — \|$/);
	assert.match(section(report(h), "Open items"), /- Check `look`: did not finish — .*no window/);
	assert.doesNotMatch(report(h), /report\.json/);
});

test("what a merge that was refused before had found says so once more was ordered", () => {
	const h = endedPrompts({ prompts: ["look"] });
	h.syncs = [{ conflict: "a.txt" }, { moved: true }];
	h.integrate();
	h.report("main1-sync", blockers(0, 1));
	h.report("main1-check1", blockers(1));
	const found = () => section(report(h), "Findings not fixed").trim().split("\n").slice(2);
	assert.match(row(h, "look")!, /red, at the merge into `main`/);
	assert.deepEqual(found(), [
		"- Check `look`, at the merge into `main` (blocking, filed by main1-check1): f0",
		"- at the merge into `main` (not blocking, filed by main1-sync): f0",
	]);
	h.integrate(); // the main branch did not move, so that no prompt check runs again
	assert.ok("commit" in h.state.deliveries[1].result!);
	assert.match(row(h, "look")!, /red, at an earlier, refused merge into `main`/);
	assert.match(row(h, "test")!, /green, at the merge into `main`/);
	assert.deepEqual(found(), [
		"- Check `look`, at an earlier, refused merge into `main` (blocking, filed by main1-check1): f0",
		"- at an earlier, refused merge into `main` (not blocking, filed by main1-sync): f0",
	]);
});

test("what a sync session found that must not merge is settled by the next one that ends well", () => {
	const h = endedPrompts({});
	h.syncs = [{ conflict: "a.txt" }, { moved: true }, { moved: true }];
	h.integrate();
	h.report("main1-sync", blockers(1, 1));
	const found = () => section(report(h), "Findings not fixed").trim().split("\n").slice(2);
	assert.deepEqual(found(), [
		"- at the merge into `main` (blocking, filed by main1-sync): f0",
		"- at the merge into `main` (not blocking, filed by main1-sync): f1",
	]);
	h.integrate();
	h.report("main2-sync");
	assert.ok("commit" in h.state.deliveries[1].result!);
	assert.deepEqual(found(), ["- at an earlier, refused merge into `main` (not blocking, filed by main1-sync): f1"]);
});

test("a sync session that did not end well is an open item of the next report", () => {
	const h = endedPrompts({});
	h.syncs = [{ conflict: "a.txt" }];
	h.integrate();
	h.report("main1-sync", { status: "failed", summary: "lost\nit" });
	h.feedBack();
	h.finish();
	assertHas(firstTen(report(h)), "# demo: complete with open items", "Open items: 1", "- Merge into `main`: main1-sync failed: lost it");
});

test("what stayed of a merged plan is said until the clean-up after the merge into the main branch, which tries again", () => {
	const there = "the branch of plan 1 is still there: locked";
	for (const stayed of [[there], []]) {
		const h = new Host({ plans: [draft("a")] });
		const work = h.work.bind(h);
		h.work = (w) => {
			if (w.do === "merge") return h.send({ type: "merged", plan: 1, commit: "m1", leaked_plan_files: [], stayed: there });
			if (w.do === "merge_main" && !h.mainFails) return h.send({ type: "delivered", commit: "main2", stayed });
			work(w);
		};
		h.finish();
		assertHas(section(report(h), "Also"), `- ${there}\n`);
		h.mainFails = "main moved";
		h.integrate();
		assertHas(section(report(h), "Also"), `- ${there}\n`);
		h.mainFails = null;
		h.integrate();
		assert.equal(report(h).split(there).length - 1, stayed.length);
		assert.doesNotMatch(section(report(h), "Also"), /still there/);
	}
});

test("what the steps of a merge decided, found and left to the owner is in the report", () => {
	const h = endedPrompts({});
	h.syncs = [{ conflict: "a.txt" }];
	h.integrate();
	h.report("main1-sync", { decisions: ["kept both"], manual_checks: ["look at a.txt"], ...blockers(0, 1) });
	const text = report(h);
	assertHas(section(text, "Choices made for you"), "- **kept both** (`main1-sync`)", "All choices (1): `/runs/demo/choices.md`");
	assertHas(section(text, "Only you can do"), "- look at a.txt");
	assertHas(section(text, "Findings not fixed"), "- at the merge into `main` (not blocking, filed by main1-sync): f0");
});

const ownerLines = (h: Host) => section(report(h), "Only you can do").split("\n").slice(2).filter(Boolean);

test("the owner's list is the model's, and what a later merge leaves to him is added as it is", () => {
	const h = new Host({ plans: [draft("a")] });
	const left = { manual_checks: ["try it on a phone", "test it on\na device", "the reviews"] };
	h.answer = (d) => (d.kind !== "finish" ? h.answerDefault(d) : {
		kind: "finish", opening: "Done.", owner_tasks: [{ text: "Try it on\na phone.", from: [1, 2] }], no_tasks: [{ item: 3, why: "the run did them" }],
	});
	h.finish({ "p1-execute": left });
	assert.deepEqual(h.state.opening, { text: "Done.", owner_tasks: ["Try it on a phone."] });
	assert.deepEqual(ownerLines(h), ["- Try it on a phone."]);
	h.syncs = [{ conflict: "a.txt" }];
	h.mainFails = "main moved";
	h.integrate();
	h.report("main1-sync", { manual_checks: ["the reviews", "look at\na.txt"] });
	h.integrate();
	assert.deepEqual(ownerLines(h), ["- Try it on a phone.", "- the reviews", "- look at a.txt"]);
	// The next report is about the whole run again, and nobody shortens it.
	h.feedBack();
	silent(h, "finish");
	h.finish({ "p2-execute": { manual_checks: ["check the blue"] } });
	assert.deepEqual(ownerLines(h), [
		"- try it on a phone", "- test it on a device", "- the reviews", "- look at a.txt", "- check the blue",
	]);
});

test("when nothing of it is work for the owner, the report has no such list", () => {
	const h = new Host({ plans: [draft("a")] });
	h.answer = (d) => (d.kind !== "finish" ? h.answerDefault(d) : { kind: "finish", opening: "Done.", no_tasks: [{ item: 1, why: "the run did it" }] });
	h.finish({ "p1-execute": { manual_checks: ["the review"] } });
	assert.doesNotMatch(report(h), /Only you can do|the review/);
});

test("an opening that an older version stored shows what the steps wrote", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish({ "p1-execute": { manual_checks: ["try it"] } });
	h.state = { ...h.state, opening: { text: "Done." } };
	assert.deepEqual(ownerLines(h), ["- try it"]);
});

test("a second report does not say that it has no opening lines, when only the first one had none", () => {
	const h = new Host({ plans: [draft("a")] });
	silent(h, "finish");
	h.finish();
	const { ended } = h.state;
	h.answer = (d) => h.answerDefault(d);
	h.feedBack();
	h.finish();
	assert.ok(h.state.opening!.text);
	assert.match(section(report(h), "Choices made for you"), /- \*\*The report of 2026-01-01 00:0\d UTC has no opening lines\.\*\*\n  - Reason: /);
	assert.ok(ended);
});

test("a report without opening lines says that the owner's list is the steps' only when they left something", () => {
	const h = new Host({ plans: [draft("a")] });
	silent(h, "finish");
	h.finish({ "p1-execute": { manual_checks: ["try it"] } });
	assert.match(section(report(h), "Choices made for you"), /has no opening lines, and lists what only you can do as the steps wrote it\.\*\*\n  - Reason: /);
});

test("a run that ended without a setup and went on says when that was", () => {
	const h = new Host({ plans: [draft("a")] });
	silent(h, "setup");
	h.go();
	h.answer = (d) => h.answerDefault(d);
	h.rule();
	h.finish();
	assert.equal(report(h).split("\n")[0], "# demo: complete");
	assert.match(section(report(h), "Choices made for you"), /- \*\*At 2026-01-01 00:0\d UTC the run ended before its first plan\.\*\*\n  - Reason: /);
});

test("key choices are curated in the report, separated by blank lines, and all raw choices stay in choices.md", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	h.send({
		type: "noted", notes: [], changes: [],
		choices: [
			{ choice: "Single lane", reason: "no parallel rule", alternatives: [] },
			{ choice: "Use SQLite for *local* cache", reason: "zero dependencies", alternatives: ["Redis", "files"] },
		],
	});
	h.answer = (d) => (d.kind !== "finish" ? h.answerDefault(d) : {
		kind: "finish",
		opening: "Done.",
		key_choices: [
			{ choice: "Use SQLite for *local* cache", reason: "zero dependencies", alternatives: ["Redis", "files"], from: [2, 3] },
		],
	});
	h.finish({
		"p1-plan": { decisions: ["placed helper in `cache/*.ts`", "renamed err variable"] },
		"p1-execute": { decisions: ["split long test function"] },
	});
	const choicesSection = section(report(h), "Choices made for you");
	assertHas(
		choicesSection,
		"- **Use SQLite for \\*local\\* cache**\n  - Reason: zero dependencies\n  - Alternatives: Redis; files",
		"All choices (5): `/runs/demo/choices.md`",
	);
	assert.doesNotMatch(choicesSection, /Single lane|renamed err|split long test/);

	// Post-report merge step decisions are appended after curated key choices.
	h.syncs = [{ conflict: "a.txt" }];
	h.integrate();
	h.report("main1-sync", { decisions: ["kept both sides"] });
	const afterMerge = section(report(h), "Choices made for you");
	assertHas(
		afterMerge,
		"- **Use SQLite for \\*local\\* cache**\n  - Reason: zero dependencies\n  - Alternatives: Redis; files\n\n- **kept both sides** (`main1-sync`)",
		"All choices (6): `/runs/demo/choices.md`",
	);

	// choices.md preserves every raw orchestrator choice and step decision, grouped clearly.
	const full = choicesText(h.state);
	assertHas(
		full,
		"# demo: All choices",
		"## Orchestrator",
		"- **Single lane**\n  - Reason: no parallel rule",
		"- **Use SQLite for \\*local\\* cache**\n  - Reason: zero dependencies\n  - Alternatives: Redis; files",
		"## Step decisions",
		"### `p1-plan`\n\n- placed helper in `cache/*.ts`\n- renamed err variable",
		"### `p1-execute`\n\n- split long test function",
		"### `main1-sync`\n\n- kept both sides",
	);
});

test("when no choices are key, the report says so and still links all choices", () => {
	const h = new Host({ plans: [draft("a")] });
	h.answer = (d) => (d.kind !== "finish" ? h.answerDefault(d) : { kind: "finish", opening: "Done.", key_choices: [] });
	h.finish({ "p1-execute": { decisions: ["renamed err", "formatted imports"] } });
	assert.equal(
		section(report(h), "Choices made for you"),
		"## Choices made for you\n\nNo key choices.\n\nAll choices (2): `/runs/demo/choices.md`\n",
	);
	assert.equal(choicesText(new Host({ plans: [draft("a")] }).state), "");
});

test("an opening without key_choices falls back to all recorded choices formatted cleanly", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	h.send({ type: "noted", notes: [], changes: [], choices: [{ choice: "Use SQLite", reason: "small", alternatives: [] }] });
	h.finish({ "p1-execute": { decisions: ["added index"] } });
	h.state = { ...h.state, opening: { text: "Done." } };
	assertHas(
		section(report(h), "Choices made for you"),
		"- **Use SQLite**\n  - Reason: small\n\n- **added index** (`p1-execute`)\n\nAll choices (2): `/runs/demo/choices.md`",
	);
});

test("the report lists each problem: what happened, what was done each time, and how it ended", () => {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })] });
	h.holdProblems();
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	h.resolve("again");
	h.report("p2-plan", { status: "failed", summary: "no token" });
	h.resolve("drop", { why: "there is\nno token" });
	h.finish();
	h.rule();
	h.resolve("again");
	h.finish();
	const text = report(h);
	const problems = text.split("## Problems\n\n")[1]?.split("\n\n## ")[0];
	assert.ok(problems, `no section Problems in:\n${text}`);
	assert.equal(problems.split("\n").filter((line) => line.startsWith("- ")).length, 3, problems);
	assertHas(problems, "P1", "`checks`", "red before its merge: test", "`again`: w", "P2", "`drop`: there is no token", "P3", "opened again: P2");
	assert.ok(text.indexOf("## Problems") < text.indexOf("## Checks"), text);
});

test("a run without problems has no such section", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish();
	assert.doesNotMatch(report(h), /## Problems/);
});

test("the report lists each change of the setup with its reason, and no value of a variable", () => {
	const h = new Host({ plans: [draft("a")] });
	h.holdProblems();
	h.go();
	h.send({ type: "noted", notes: ["OLD is set."], changes: [], choices: [], setup: { env: { OLD: "1" } } });
	h.report("p1-plan", { status: "failed", summary: "no token" });
	const check = { name: "test", source: "AGENTS.md", command: "npm run test" };
	h.resolve("again", { why: "the token\nwas missing", setup: { checks: [check], env: { TOKEN: "s3cret", OLD: null } } });
	h.send({ type: "noted", notes: ["Use two lanes."], changes: [], choices: [], setup: { install_command: null, max_lanes: 2 } });
	const text = report(h);
	assert.deepEqual(section(text, "Setup changes").trim().split("\n").slice(2), [
		"- 2026-01-01 00:00 UTC: `env`: `OLD` — Reason: OLD is set.",
		"- 2026-01-01 00:00 UTC, P1: Check `test`: `npm run test`; `env`: `TOKEN`, `OLD` — Reason: the token was missing",
		"- 2026-01-01 00:00 UTC: `install_command`: none; `max_lanes`: 2 — Reason: Use two lanes.",
	]);
	assert.ok(text.indexOf("## Problems") < text.indexOf("## Setup changes"), text);
	assert.ok(text.indexOf("## Setup changes") < text.indexOf("## Checks"), text);
	assert.doesNotMatch(text, /s3cret/);
});

test("a change of the setup names each field it changes, and only those", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	const look = { name: "look", source: "AGENTS.md", prompt: "/skill:look" };
	const changed = (setup: SetupPatch) => {
		h.send({ type: "noted", notes: ["n"], changes: [], choices: [], setup });
		return section(report(h), "Setup changes").trim().split("\n").at(-1);
	};
	const line = (parts: string) => `- 2026-01-01 00:00 UTC: ${parts} — Reason: n`;
	assert.equal(changed({ install_command: "pnpm i", checks: [look], env: {}, max_lanes: null, pi_flags: ["-a", "-b"] }),
		line("`install_command`: `pnpm i`; Check `look`: `/skill:look`; `max_lanes`: none; `pi_flags`: `-a -b`"));
	// What the setup has already is no change.
	assert.equal(changed({ install_command: "pnpm i", checks: [look], max_lanes: null, pi_flags: [] }), line("`pi_flags`: none"));
});

test("a changed check is listed with what changed in it, an added one with what is not the default, and one that was sent as it is not at all", () => {
	const h = new Host({ plans: [draft("a")], checks: ["test", "lint"] });
	h.go();
	const check = (name: string, x: Partial<CheckDraft> = {}) => ({ name, source: "AGENTS.md", command: name, ...x });
	const changed = (checks: CheckDraft[]) => {
		h.send({ type: "noted", notes: ["n"], changes: [], choices: [], setup: { checks } });
		return section(report(h), "Setup changes").trim().split("\n").at(-1);
	};
	const line = (parts: string) => `- 2026-01-01 00:00 UTC: ${parts} — Reason: n`;
	assert.equal(changed([check("test", { timeout_min: 240 }), check("lint")]), line("Check `test`: `timeout_min` 60 → 240"));
	assert.equal(changed([check("test", { command: "npm test", timeout_min: 240, paths: ["api/", "web/"], fresh: true })]),
		line("Check `test`: `npm test`, `paths` none → `api/ web/`, `fresh` false → true"));
	assert.equal(changed([check("lint", { at: ["end"], source: "README.md" }), check("load", { at: ["plan", "end"], paths: ["api/"], timeout_min: 90 })]),
		line("Check `lint`: `source` `AGENTS.md` → `README.md`, `at` `plan` → `end`; Check `load`: `load`, `at` `plan end`, `paths` `api/`, `timeout_min` 90"));
	// A command that becomes a prompt has no limit any more, and a prompt that becomes a command gets the defaults.
	assert.equal(changed([{ name: "test", source: "AGENTS.md", prompt: "/skill:test" }]), line("Check `test`: `/skill:test`, `paths` `api/ web/` → none"));
	assert.equal(changed([check("test", { command: "/skill:test", timeout_min: 90 })]), line("Check `test`: `/skill:test`, `timeout_min` 90"));
});

test("a run whose setup did not change has no such section", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish();
	assert.doesNotMatch(report(h), /## Setup changes/);
});

test("a text that is cut inside a code span ends before the span", () => {
	const h = new Host({ plans: [draft("a")] });
	h.holdProblems();
	h.go();
	h.report("p1-plan", { status: "failed" });
	const what = `${"x".repeat(290)}\`${"y".repeat(40)}\``;
	h.state = { ...h.state, problems: h.state.problems.map((p) => ({ ...p, what })) };
	const line = section(report(h), "Problems").trim().split("\n").at(-1)!;
	assertHas(line, `${"x".repeat(290)}… — open`);
	assert.equal((line.split("…")[0].match(/`/g) ?? []).length % 2, 0, line);
});

test("a problem that is still open when another lane halts the run is listed as open", () => {
	const h = new Host({ plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], lanes: 2 });
	h.holdProblems();
	h.go();
	h.report("p1-plan", { status: "failed", summary: "no token" });
	h.report("p2-plan", stopAt("x"));
	h.finish();
	const lines = section(report(h), "Problems").trim().split("\n").slice(2);
	assert.equal(lines.length, 1, lines.join("\n"));
	assert.match(lines[0], /^- P1, Plan 1 `a`, `step`: .*no token.* — open$/);
});

test("a problem before the first plan says so in the report", () => {
	const h = new Host({ plans: [draft("a")], baselineRed: ["test"] });
	h.finish();
	assert.match(section(report(h), "Problems"), /^- P1, before the first plan, `baseline`: .* — `accept`: the usual answer$/m);
});

/** Runs whose reports have every section and every label between them, without a word of a label in what sessions and the repo wrote. */
function everything(): RunState[] {
	const plans = [draft("a", { paths: ["a"] }), draft("b"), draft("c", { depends_on: [2] })];
	const h = new Host({ plans, checks: ["t", "u", "v"], prompts: ["k"], baselineRed: ["u"] });
	h.answer = (d) => ({ ...h.answerDefault(d), ...(d.kind === "problem" && { why: "r6" }) });
	const results = h.results.bind(h);
	h.results = (key) => results(key).filter((x) => x.check !== "v");
	h.alwaysRed["p1 merge"] = ["u"];
	const work = h.work.bind(h);
	h.work = (w) => (w.do === "merge" ? h.send({ type: "merged", plan: w.plan, commit: "m1", leaked_plan_files: ["x.md"], stayed: null }) : work(w));
	h.go();
	const running = h.state;
	const setup = { install_command: null, checks: [{ name: "t", source: "AGENTS.md", command: "t" }] };
	h.send({ type: "noted", notes: ["o2"], changes: [], choices: [{ choice: "c1", reason: "r1", alternatives: ["a1"] }], setup });
	h.send({ type: "warned", text: "w1" });
	const findings = blockers(1, 2);
	h.finish({
		"p1-execute": { decisions: ["d1"], manual_checks: ["m1"], ...findings },
		"p1-review1": findings, "p1-review2": { ...findings, rechecked: [{ id: "F1", holds: false, why: "h1" }] }, "p1-review3": findings,
		"p1-fix1": { answers: [{ id: "F1", result: "fixed", detail: "r1" }, { id: "F2", result: "rejected", detail: "r2" }, { id: "F3", result: "deferred", detail: "r3" }] },
		"p1-fix2": { answers: [] }, "p1-fix3": { answers: [] },
		"p1-check1": { not_checked: ["n1"] },
		"p2-plan": { status: "blocked", summary: "s1" },
		audit1: { gaps: ["g1"] },
		audit2: stopAt("z1"),
	});
	const halted = h.state;
	h.mainFails = "e1";
	h.syncs = [{ conflict: "e2" }];
	h.integrate();
	h.report("main1-sync", findings);
	const refused = h.state;
	h.rule("r5");
	h.finish(Object.fromEntries(["audit2-2", "audit3", "audit4"].map((step) => [step, { gaps: ["g1"] }])));

	const e = new Host({ plans: [draft("a")], prompts: ["i"], endChecks: ["l"], endPrompts: ["k", "j"] });
	const checked = e.results.bind(e);
	e.results = (key) => checked(key).map((x) => (key === "end" ? { ...x, ok: false, timed_out: true, ending: "stopped after 60 minutes" } : x));
	e.state = { ...e.state, gap_plans_left: 0 };
	withCheck(e, "i", { paths: ["x"] });
	e.go();
	e.opts = { ...e.opts, prompts: [] };
	e.finish({ "end1-check1": { status: "failed" }, "end1-check2": { ...stopAt("z1"), ...findings } });

	const m = new Host({ plans: [draft("a")] });
	m.finish();
	m.feedBack("f1");
	m.finish();
	m.integrate();
	const [delivery] = m.state.deliveries;
	const merged = { ...m.state, deliveries: [{ ...delivery, result: { ...delivery.result!, stayed: ["y1"] } }] } as RunState;

	const b = endedPrompts({ prompts: ["k"] }, { "p1-check1": blockers(1), "p1-check2": blockers(1) });
	const without = (key: string) => {
		const h = new Host({ plans: [draft("a"), draft("b")], checks: ["t"] });
		const all = h.results.bind(h);
		h.results = (k) => all(k).filter(() => k !== key);
		h.finish();
		return h.state;
	};
	const failed = new Host({ plans: [draft("a")] });
	silent(failed, "setup");
	failed.go();
	const audit = new Host({ plans: [draft("a")] });
	audit.finish({ audit1: { status: "failed" }, "audit1-2": { status: "failed" } });
	const noKey = new Host({ plans: [draft("a")] });
	noKey.answer = (d) => (d.kind !== "finish" ? noKey.answerDefault(d) : { kind: "finish", opening: "o1", key_choices: [] });
	noKey.finish({ "p1-execute": { decisions: ["d2"] } });
	// A problem that nobody answered, and the one a ruling made of another.
	const held = new Host({ plans: [draft("a")] });
	held.finish({ "p1-plan": { status: "failed" } });
	held.holdProblems();
	held.rule("r8");
	const states = [
		running, halted, refused, h.state, e.state, merged, b.state, without("p2 merge"), endedPrompts({ checks: [] }).state, failed.state,
		audit.state, { ...m.state, head: "m9" }, noKey.state, held.state,
	];
	// Code's own reasons are in English.
	const why = (reason: string, plan: RunState["plans"][number]) => (plan.why ? { ...plan.why, reason } : null);
	const problems = (s: RunState) => s.problems.map((p) => ({ ...p, what: "p9", resolution: p.resolution && { ...p.resolution, why: "r7" } }));
	const plain = (s: RunState) => ({
		...s, choices: s.choices.slice(0, 1), plans: s.plans.map((p) => ({ ...p, scope: "s2", why: why("r4", p) })), halt: s.halt && { ...s.halt, evidence: "v1" },
		problems: problems(s),
	});
	return states.map(plain);
}

test("every heading and fixed word goes through the labels", () => {
	const labels = Object.fromEntries(LABELS.map((label) => [label, `«${label}»`]));
	const texts = everything().flatMap((state) =>
		["", null].map((diff_stat) =>
			reportText({ ...state, opening: { text: "o1", labels, ...(state.opening?.key_choices && { key_choices: state.opening.key_choices }) } }, { ...FACTS, diff_stat }),
		),
	);
	const escaped = (label: string) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	for (const text of texts) {
		const rest = text.replace(/«[^»]*»/g, "");
		const left = LABELS.filter((label) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(label)}(?![\\p{L}\\p{N}])`, "u").test(rest));
		assert.deepEqual(left, [], rest);
	}
	assert.deepEqual(LABELS.filter((label) => !texts.some((text) => text.includes(`«${label}»`))), [], "no report has them");
});

test("English needs no labels, another language needs every one", () => {
	for (const language of ["en", "en-GB", "en_US", "English", "english"]) assert.ok(isEnglish(language), language);
	for (const language of ["da", "Danish", "German", "eno"]) assert.ok(!isEnglish(language), language);
	const h = new Host({ plans: [draft("a")] });
	const problems = (language: string, labels?: Record<string, string>) =>
		answerProblems({ ...h.state, language }, { kind: "finish" }, { kind: "finish", opening: "x", labels }, "spec");
	const all = Object.fromEntries(LABELS.map((label) => [label, `da ${label}`]));
	assert.deepEqual(problems("en-US"), []);
	assert.deepEqual(problems("Danish", all), []);
	const [missing, ...more] = problems("Danish");
	assert.deepEqual(more, []);
	assertHas(missing, "Danish", ...LABELS.map((label) => JSON.stringify(label)));
	const [some] = problems("Danish", { ...all, Plans: " ", Audit: "" });
	assertHas(some, `"Plans"`, `"Audit"`);
	assert.doesNotMatch(some, /"Checks"/);
});

test("report uses each delivery's target branch across headline, Result, Checks, Open items, and After the report", () => {
	const h = endedPrompts({ checks: ["test"], prompts: ["look"] });
	h.syncs = [{ conflict: "conflict" }];
	h.integrate("release/v1");
	h.report("main1-sync", { status: "failed", summary: "could not merge" });
	assertHas(section(report(h), "Open items"), "- Merge into `release/v1`: main1-sync failed: could not merge");
	assertHas(section(report(h), "Result"), "- Not merged into `release/v1`:");
	h.syncs = [{ moved: true }];
	h.integrate("release/v2");
	h.report("main2-sync");
	h.report("main2-check1");
	const text = report(h);
	assertHas(text.split("\n")[2], "Merged into `release/v2`");
	assertHas(section(text, "Result"), "- Merged into `release/v2` as `main2`.");
	assertHas(section(text, "Checks"), "at the merge into `release/v2`");
	assertHas(section(text, "After the report"), "Merge into `release/v1`: refused", "Merge into `release/v2`: merged");
});
