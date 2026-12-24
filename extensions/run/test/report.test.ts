import assert from "node:assert/strict";
import { test } from "node:test";
import { answerProblems } from "../core/answers.ts";
import type { Decision } from "../core/protocol.ts";
import { isEnglish, LABELS, reportText } from "../core/report.ts";
import type { RunState, StepReport } from "../core/state.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";

const FACTS = { head: "abc1234", diff_stat: " a.ts | 2 +-\n 1 file changed", report_dir: "/runs/demo" };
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
	const work = baseline.work.bind(baseline);
	baseline.work = (w) => (w.do === "baseline" ? baseline.send({ type: "baseline_failed", reason: "npm ci exited 1" }) : work(w));
	baseline.go();
	assertHalt(baseline, ["The run stopped: npm ci exited 1"]);
});

test("a halt for a branch left over says why it came", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.startFails[1] = { reason: "the branch demo-1 has commits", leftover: true };
	h.finish();
	assertHalt(h, ["The run stopped: the branch demo-1 has commits"]);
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
	assertHas(section(text, "Checks"), "| lint | AGENTS.md | `lint` | green | did not run, Plan 2 | `baseline.log` |");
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
		"- Plan 1 `a`: p1-plan blocked: no token\n  - Not in the audit: the parser",
		"  - Branch: `demo-1`\n  - Worktree: `/r/.worktrees/demo-1`",
		"- Plan 2 `b`: plan 1 is blocked\n  - Not in the audit: the printer");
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
	assertHas(section(text, "Choices made for you"), "- used SQLite (p1-execute)");
	const findings = section(text, "Findings not fixed");
	assertHas(findings, "- Plan 1 `a`, F1 (not blocking): f0 — rejected: it is intended",
		"- Plan 1 `a`, F3 (not blocking): f2 — not answered");
	assert.doesNotMatch(findings, /F2/);
});

test("the choices, the warnings, the leaked plan files, the run's files and the total time are listed", () => {
	const h = new Host({ plans: [draft("a")] });
	const work = h.work.bind(h);
	const leaked_plan_files = ["docs/superpowers/plans/a.md"];
	h.work = (w) => (w.do === "merge" ? h.send({ type: "merged", plan: 1, commit: "m1", leaked_plan_files }) : work(w));
	h.go();
	const choice = { choice: "SQLite", reason: "it is small", alternatives: ["files", "Redis"] };
	h.send({ type: "noted", notes: [], changes: [], choices: [choice] });
	h.send({ type: "warned", text: "the disk was full" });
	h.t += 2 * 60 * 60_000;
	h.finish();
	const text = report(h);
	assertHas(section(text, "Choices made for you"), "- SQLite — Reason: it is small — Alternatives: files; Redis");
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
	h.finish({ "end1-check1": blockers(1), "end1-check2": lost, "end1-check3": lost, "end1-check4": { not_checked: ["dark mode"] } });
	const open = section(report(h), "Open items").split("\n").slice(2);
	assert.deepEqual(open.filter(Boolean), [
		"- Check `load`: red, Log: `end.log`", "- Check `look`: red", "- Check `call`: not finished", "- Check walk: dark mode — not finished",
	]);
	assertHas(section(report(h), "Checks"), "| load | AGENTS.md | `load` | green | red | `end.log` |");
	assert.doesNotMatch(report(h), /Plan (null|end)/);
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
	const text = report(h, { head: null, diff_stat: null, report_dir: "/runs/demo" });
	assertHas(section(text, "Result"), "Head: git could not tell", "Changes: git could not tell");
	assert.doesNotMatch(text, /null/);
	assertHas(section(report(h, { ...FACTS, diff_stat: "" }), "Result"), "Changes: none");
});

/** A halted run whose report has every section, without a word of a label in what sessions and the repo wrote. */
function everything(): RunState {
	const plans = [draft("a", { paths: ["a"] }), draft("b"), draft("c", { depends_on: [2] })];
	const h = new Host({ plans, checks: ["t", "u", "v"], baselineRed: ["u"] });
	const results = h.results.bind(h);
	h.results = (key) => results(key).filter((x) => x.check !== "v");
	h.alwaysRed["p1 merge"] = ["u"];
	const work = h.work.bind(h);
	h.work = (w) => (w.do === "merge" ? h.send({ type: "merged", plan: w.plan, commit: "m1", leaked_plan_files: ["x.md"] }) : work(w));
	h.go();
	h.send({ type: "noted", notes: [], changes: [], choices: [{ choice: "c1", reason: "r1", alternatives: ["a1"] }] });
	h.send({ type: "warned", text: "w1" });
	const findings = blockers(1, 2);
	h.finish({
		"p1-execute": { decisions: ["d1"], manual_checks: ["m1"] },
		"p1-review1": findings, "p1-review2": findings, "p1-review3": findings,
		"p1-fix1": { answers: [{ id: "F2", result: "rejected", detail: "r2" }, { id: "F3", result: "deferred", detail: "r3" }] },
		"p2-plan": { status: "blocked", summary: "s1" },
		audit1: { gaps: ["g1"] },
		audit2: stopAt("z1"),
	});
	const why = (reason: string, plan: RunState["plans"][number]) => (plan.why ? { ...plan.why, reason } : null);
	return { ...h.state, plans: h.state.plans.map((p) => ({ ...p, why: why("r4", p) })) };
}

test("every heading and fixed word goes through the labels", () => {
	const state = everything();
	const labels = Object.fromEntries(LABELS.map((label) => [label, `«${label}»`]));
	const text = reportText({ ...state, opening: { text: "o1", labels } }, { ...FACTS, head: null, diff_stat: "" });
	const headings = ["Why the run halted", "Open items", "Checks", "Result", "Plans", "Audit", "Choices made for you",
		"Only you can do", "Findings not fixed", "Also"];
	for (const heading of headings) assertHas(text, `## «${heading}»`);
	const rest = text.replace(/«[^»]*»/g, "");
	const escaped = (label: string) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const left = LABELS.filter((label) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(label)}(?![\\p{L}\\p{N}])`, "u").test(rest));
	assert.deepEqual(left, [], rest);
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
