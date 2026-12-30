import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { addProblem, resolve } from "../core/problems.ts";
import type { Decision, PlanDraft, SetupPatch } from "../core/protocol.ts";
import { LABELS } from "../core/report.ts";
import type { RunState, StepReport } from "../core/state.ts";
import { askText, mergeLine, notedText, orchestratorText, orderedText, statusText } from "../host/ask.ts";
import { runDir } from "../io/dir.ts";
import { blockers, draft, finishAll, Host, stopAt } from "./host.ts";
import { makeTmp, write } from "./repo.ts";

const dir = runDir("/runs/demo");
const WORDS = "Stop and report when the price is over 200 dollars.";

type Asked = { state: RunState; decision: Decision };

/** Keeps the state at each decision the run asks for. */
function recording(h: Host, answer = h.answer): Asked[] {
	const asked: Asked[] = [];
	h.answer = (decision) => {
		asked.push({ state: h.state, decision });
		return answer(decision);
	};
	return asked;
}

function assertFilled(text: string): void {
	assert.doesNotMatch(text, /undefined|null|\[object|\{\{/, text);
}

/** The message of the first decision of this kind, which has its tool and each of `parts`. */
function textFor(asked: Asked[], kind: Decision["kind"], parts: string[]): string {
	const found = asked.find((a) => a.decision.kind === kind);
	assert.ok(found, `${kind} was not asked: ${asked.map((a) => a.decision.kind).join(", ")}`);
	const text = askText(found.state, dir, found.decision, 0);
	assertFilled(text);
	assert.ok(text.startsWith(`Decision: ${kind}. Answer with \`run_`), text);
	for (const part of parts) assert.ok(text.includes(part), `${part} is not in:\n${text}`);
	return text;
}

const twoPlans = (b: Partial<PlanDraft> = {}) => [draft("a", { scope: "the parser" }), draft("b", { scope: "the printer", ...b })];

test("the setup is asked with the main checkout and the rules for checks and lanes", () => {
	const h = new Host({ plans: twoPlans() });
	const asked = recording(h);
	h.go();
	textFor(asked, "setup", [
		"Answer with `run_setup`.",
		"in the main checkout `/r`",
		"`AGENTS.md` / `CLAUDE.md`", "`package.json` or its equivalent where they say nothing",
		"`install_command`", "`env`", "`pi_flags`",
		"every check the repo requires before a merge, none of your own",
		"`timeout_min` 60 unless the repo says more",
		"`max_lanes`",
		"run in parallel by default",
		"max_lanes: 1",
		"lane_env",
		"A check is a `command`, or a `prompt` where the repo's instructions name a skill or describe something that no command does.",
		"Take the repo's own words, and never make up a check.",
		"A command that these instructions name as the repo's verification or its tests, without saying when, is asked for before every merge.",
		"A check asked for at the end or before a release belongs here too, with `at: [\"end\"]`.",
	]);
});

test("a reminder says first that the answer is missing", () => {
	const h = new Host({ plans: twoPlans() });
	const text = askText(h.state, dir, { kind: "setup" }, 1);
	const first = "Reminder 1 of 2: your last turn ended without this answer.\n";
	assert.ok(text.startsWith(`${first}Decision: setup. Answer with \`run_setup\`.`), text);
});

test("the split is asked with the rules, and names the baseline's red checks", () => {
	const h = new Host({ plans: twoPlans(), checks: ["test", "lint", "types"], baselineRed: ["test", "types"] });
	const asked = recording(h);
	h.go();
	const text = textFor(asked, "split", [
		"Answer with `run_plans`.", "`plans`", "`/runs/demo/spec.md`",
		"1. **Backbone.**", "2. **Mergeable.**", "3. **Size.**", "4. **Stop points.**", "5. **Dependencies.**", "6. **Owner-only work.**",
		"7. **Spec-wide chores.**", "numbered from 1",
		"Quote the stop point's words from the spec in `stop_point`; you are asked about it right after the merge.\n5.",
		"A `scope` names the spec sections or requirement ids the plan covers",
		"Red before the run, in the baseline: `test`, `types`.",
	]);
	assert.doesNotMatch(text, /parallel lanes|8\. \*\*|section \d/);
});

test("with parallel lanes every plan of the split needs paths", () => {
	for (const lanes of [2, null] as const) {
		const h = new Host({ plans: twoPlans(), lanes });
		const asked = recording(h);
		h.go();
		const text = textFor(asked, "split", [
			"This run allows parallel lanes.",
			"Give every plan `paths`: the directories or files it will write, repo-relative, including generated files it regenerates",
			"when unsure, the wider directory (`." ,
		]);
		assert.doesNotMatch(text, /exclusive|in the baseline: /);
	}
});

test("a question is asked with its step, its plan and the run's plans", () => {
	const h = new Host({ plans: twoPlans() });
	const asked = recording(h);
	h.go();
	h.report("p1-plan");
	h.send({ type: "asked", id: "q7", step: "p1-execute", text: "Which parser?\nThe old one?" });
	h.go();
	textFor(asked, "answer", [
		"Answer with `run_answer`.", "question `q7`", "Step `p1-execute`", "Which parser?\nThe old one?",
		"plan 1 `a`", "the parser", "`/plans/p1-plan.md`",
		"- plan 1 `a`: running", "- plan 2 `b`: pending",
		"Never grant a merge, a push, or a change to `main`.",
		"- `/runs/demo/steps/p1-plan/report.json`",
	]);
	assert.doesNotMatch(textFor(asked, "answer", []), /p1-execute\/report\.json/);
});

test("a question of an audit's step has no plan and no reports of one", () => {
	const h = new Host({ plans: [draft("a")] });
	const asked = recording(h);
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	h.send({ type: "asked", id: "q1", step: "audit1", text: "which?" });
	h.go();
	const text = textFor(asked, "answer", ["Step `audit1`", "question `q1`"]);
	assert.doesNotMatch(text, /report\.json|Scope of that plan|reports/);
});

test("the opening in another language is asked with every label", () => {
	const h = new Host({ plans: [draft("a")] });
	const asked = recording(h);
	h.finish();
	const found = asked.find((a) => a.decision.kind === "finish")!;
	const ask = (language: string) => askText({ ...found.state, language }, dir, found.decision, 0);
	assert.doesNotMatch(ask("en-GB"), /labels/);
	const text = ask("Danish");
	assert.ok(text.includes("Give `labels`: each of these words in Danish:"), text);
	for (const label of LABELS) assert.ok(text.includes(`\n- ${label}\n`) || text.endsWith(`\n- ${label}`), `${label}:\n${text}`);
});

test("a plan's own stop point is checked in the integration worktree", () => {
	const h = new Host({ plans: twoPlans().map((p, i) => (i ? p : { ...p, stop_point: WORDS })) });
	const asked = recording(h);
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	const text = textFor(asked, "stop_check", [
		"Answer with `run_stop_check`.", "plan 1 `a`", `“${WORDS}”`, "`m1`", "Check it read-only in `/r/.worktrees/demo`.",
	]);
	assert.doesNotMatch(text, /Its words are not in the spec/);
});

test("a step's stop is asked with its words and evidence", () => {
	const h = new Host({ plans: twoPlans() });
	const asked = recording(h);
	h.go();
	h.report("p1-plan", stopAt("the price is too high", false));
	textFor(asked, "stop_check", [
		"Step `p1-plan`", "plan 1 `a`", "“the price is too high”", "the price is too high: seen",
		"Its words are not in the spec. `met: true` when the spec has this stop point in other words and the evidence meets it.",
	]);
});

test("a step's stop without words says that it gave none, and shows its summary", () => {
	const h = new Host({ plans: twoPlans() });
	const asked = recording(h);
	h.go();
	h.report("p1-plan", { status: "stop", summary: "too expensive" });
	const text = textFor(asked, "stop_check", ["Step `p1-plan`", "It gave no words of a stop point.", "too expensive"]);
	assert.doesNotMatch(text, /“/);
});

test("an audit's stop belongs to no plan", () => {
	const h = new Host({ plans: [draft("a")] });
	const asked = recording(h);
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	h.report("audit1", stopAt("the price is too high", false));
	const text = textFor(asked, "stop_check", ["Step `audit1`", "“the price is too high”", "Its words are not in the spec."]);
	assert.doesNotMatch(text, /plan/);
});

test("a red check that was red before is compared by its two logs", () => {
	const h = new Host({ plans: [draft("a")], baselineRed: ["test"] });
	h.red["p1 start"] = ["test"];
	const asked = recording(h);
	h.go();
	textFor(asked, "compare", [
		"Answer with `run_compare`.", "`test`", "plan 1 `a`", "`baseline.log`", "`p1 start.log`",
		"Does it fail now for a reason it did not have in the baseline?",
	]);
});

test("a red check at the end that was red before is compared by its two logs, and names no plan", () => {
	const h = new Host({ plans: [draft("a")], checks: [], endChecks: ["test"], baselineRed: ["test"] });
	h.red.end = ["test"];
	const asked = recording(h);
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1", "audit1"]) h.report(step);
	const text = textFor(asked, "compare", [
		"Answer with `run_compare`.", "`test`", "at the end of the run", "`baseline.log`", "`end.log`",
	]);
	assert.doesNotMatch(text, /plan/);
	const { state, decision } = asked.find((a) => a.decision.kind === "compare")!;
	const open = { ...state, decision: { decision, turn: true, missed: 0, refused: 0 } };
	assert.ok(statusText(open, h.now(), dir).includes("Open decision: compare (check `test` at the end of the run), with `run_compare`."));
});

test("a red check before the merge into the main branch is compared by its two logs", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["test"], checks: [], baselineRed: ["test"] });
	h.finish();
	h.red.main = ["test"];
	const asked = recording(h);
	h.integrate();
	textFor(asked, "compare", ["is red at the merge into `main`, and it was red in the baseline", "`baseline.log`", "`main.log`"]);
	const { state, decision } = asked[0];
	const open = { ...state, decision: { decision, turn: true, missed: 0, refused: 0 } };
	assert.ok(statusText(open, h.now(), dir).includes("Open decision: compare (check `test` at the merge into `main`), with `run_compare`."));
});

const AT = "2026-01-02T00:00:00Z";

/** The checks before the merge of plan 1 were red. */
function redAtMerge(): Host {
	const h = new Host({ plans: twoPlans() });
	h.holdProblems();
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	h.alwaysRed["p1 merge"] = ["test"];
	h.report("p1-review1");
	return h;
}

test("a problem is asked with what happened, what was done before, the answers it takes and the count", () => {
	const h = redAtMerge();
	h.resolve("again", { why: "the machine\nwas busy" });
	const s = h.state;
	const what = "red before its merge: test\n- `test`: `test`, exit 1, log `p1 merge.log`";
	const decision: Decision = { kind: "problem", id: "P2" };
	const text = askText(s, dir, decision, 0);
	assertFilled(text);
	assert.ok(text.startsWith("Decision: problem. Answer with `run_resolve`.\n\nProblem `P2`: the checks of plan 1."), text);
	for (const part of [
		`\`\`\`\n${what}\n\`\`\``, "The log of `test`, `p1 merge.log`, is empty or could not be read.",
		"- `P1` (checks): red before its merge: test - `test`: `test`, exit 1, log `p1 merge.log` — `again`: the machine was busy\n",
		"- `again`: The failed work is done again: the checks.", "- `repair`:", "- `drop`:", "- `halt`:", "taken 1 of 3 times for the checks of plan 1.",
	])
		assert.ok(text.includes(part), `${part} is not in:\n${text}`);
	assert.doesNotMatch(text, /- `accept`:|owner's notes|are left/);
	const open = { ...s, decision: { decision, turn: true, missed: 0, refused: 0 } };
	assert.ok(statusText(open, AT, dir).includes("Open decision: problem (`P2`, the checks of plan 1), with `run_resolve`."));
});

test("the status lists the open problems", () => {
	const h = redAtMerge();
	const status = () => statusText(h.state, h.now(), dir);
	assert.ok(status().includes("Open problems:\n- P1: the checks of plan 1\n"), status());
	h.resolve("again");
	assert.ok(status().includes("Open problems:\n- P2: the checks of plan 1\n"), status());
	assert.doesNotMatch(status(), /- P1:/);
	h.resolve("drop");
	assert.doesNotMatch(status(), /Open problems/);
});

test("a problem's message has the last 40 lines of a red command's log, and the owner's notes", (t) => {
	const root = makeTmp(t);
	const log = path.join(root, "test.log");
	write(root, { "test.log": Array.from({ length: 50 }, (_, i) => `line ${i + 1}\n`).join("") });
	const s = structuredClone(redAtMerge().state);
	s.plans[0].check_runs.at(-1)!.results[0].log = log;
	s.notes = ["The owner ruled: the price may rise"];
	const text = askText(s, dir, { kind: "problem", id: "P1" }, 0);
	assertFilled(text);
	assert.ok(text.includes(`\`${log}\`:\n\`\`\`\nline 11\n`) && text.includes("\nline 50\n```"), text);
	assert.ok(text.includes("The owner's notes:\n- The owner ruled: the price may rise\n"), text);
	assert.doesNotMatch(text, /Earlier problems|line 10\n/);
});

test("the message of a problem says how to change the setup, and shows a command's log also after its check became a prompt", (t) => {
	const root = makeTmp(t);
	const log = path.join(root, "test.log");
	write(root, { "test.log": "no token\n" });
	const h = redAtMerge();
	const s = structuredClone(h.state);
	s.plans[0].check_runs.at(-1)!.results[0].log = log;
	h.state = s;
	const ask = () => askText(h.state, dir, { kind: "problem", id: "P1" }, 0);
	const shown = `The end of the log of \`test\`, \`${log}\`:\n\`\`\`\nno token\n\`\`\`\n`;
	for (const part of [shown, "With `again` or `repair`, `setup` changes the setup first", "A check that was stopped at its limit gets a longer `timeout_min` this way."])
		assert.ok(ask().includes(part), `${part} is not in:\n${ask()}`);
	const look = { name: "test", source: "AGENTS.md", prompt: "/skill:test" };
	h.send({ type: "noted", notes: ["A session tests now."], changes: [], choices: [], setup: { checks: [look] } });
	assert.ok(ask().includes(shown), ask());

	for (let i = 0; i < 3; i++) resolve(s, addProblem(s, s.problems[0], AT).id, { do: "again", why: "w" }, AT);
	const spent = askText(s, dir, { kind: "problem", id: "P1" }, 0);
	assert.doesNotMatch(spent, /`setup`/);

	const baseline = structuredClone(h.state);
	addProblem(baseline, { plan: null, kind: "baseline", step: null, what: "npm ci fails" }, AT);
	assert.ok(askText(baseline, dir, { kind: "problem", id: "P2" }, 0).includes("\nWith `again`, `setup` changes the setup first"));
});

test("the message of a problem shows each red check as the setup has it, so that a change of one field leaves the others", () => {
	const load = { name: "load", source: "AGENTS.md", at: ["end"], paths: ["api/"], command: "npm run load", fresh: false, timeout_min: 60 };
	const test = { name: "test", source: "AGENTS.md", at: ["plan"], paths: [], command: "test", fresh: false, timeout_min: 60 };
	const how = "To change one with `setup`, give it like this, with what you change:";
	const shown = (...checks: object[]) => `\`\`\`\n${checks.map((c) => JSON.stringify(c)).join("\n")}\n\`\`\`\n`;
	const h = new Host({ plans: [draft("a")], endChecks: ["load"], baselineRed: ["load"] });
	h.holdProblems();
	h.go();
	h.send({ type: "decided", decision: { kind: "problem", id: "P1" }, answer: { kind: "problem", do: "again", why: "w", setup: { checks: [load] } } });
	h.go();
	const ask = (s: RunState, id: string) => askText(s, dir, { kind: "problem", id }, 0);
	const red = ask(h.state, "P2");
	assert.ok(red.includes(`\nThe red check as the setup has it now. ${how}\n${shown(load)}`), red);
	assert.ok(red.includes("give all its fields: one that you leave out gets its default, not what the check has now. `run_status` shows every check"), red);

	// The install failed, or a skill is not there: no check has a result, and any of them can be what has to change.
	const failed = structuredClone(h.state);
	failed.baseline = null;
	assert.ok(ask(failed, "P2").includes(`\nThe checks as the setup has them now. ${how}\n${shown(test, load)}`), ask(failed, "P2"));

	const merge = redAtMerge();
	assert.ok(ask(merge.state, "P1").includes(`\nThe red check as the setup has it now. ${how}\n${shown(test)}`), ask(merge.state, "P1"));
	const step = structuredClone(merge.state);
	addProblem(step, { plan: 1, kind: "step", step: "p1-review1", what: "p1-review1 failed" }, AT);
	assert.doesNotMatch(ask(step, "P2"), /To change one with/); // no check is red there
});

test("checks that could not be done have one log, and it is shown once", () => {
	const s = structuredClone(redAtMerge().state);
	const run = s.plans[0].check_runs.at(-1)!;
	const none = { ok: false, timed_out: false, ending: "", log: "error.log" };
	Object.assign(run, { not_done: "files", results: [{ check: "test", ...none }, { check: "lint", ...none }] });
	const text = askText(s, dir, { kind: "problem", id: "P1" }, 0);
	assert.ok(text.includes("The log of `test` and `lint`, `error.log`, is empty or could not be read."), text);
	assert.equal(text.split("`error.log`").length, 2, text);
});

test("what a red prompt check found is in the message of its problem also after the check became a command", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	h.holdProblems();
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	h.report("p1-check1", blockers(1));
	h.send({ type: "noted", notes: ["A script does it."], changes: [], choices: [], setup: { checks: [{ name: "look", source: "AGENTS.md", command: "sh look.sh" }] } });
	const text = askText(h.state, dir, { kind: "problem", id: "P1" }, 0);
	assert.ok(text.includes("What `p1-check1` found for `look`, with its report in `/runs/demo/steps/p1-check1/report.json`:\n- F1 (blocking) — f0 — not answered\n"), text);
});

test("a red baseline is asked with its log, and can be accepted", () => {
	const h = new Host({ plans: twoPlans(), checks: ["test", "lint"], baselineRed: ["lint"] });
	h.go();
	const s = structuredClone(h.state);
	addProblem(s, { plan: null, kind: "baseline", step: null, what: "red in the baseline: lint" }, AT);
	const text = askText(s, dir, { kind: "problem", id: "P1" }, 0);
	assertFilled(text);
	for (const part of ["Problem `P1`: the baseline.", "The log of `lint`, `baseline.log`", "- `accept`:", "taken 0 of 3 times for the baseline."])
		assert.ok(text.includes(part), `${part} is not in:\n${text}`);
	assert.doesNotMatch(text, /- `(repair|drop)`:|log of `test`/i);
});

test("a step's problem is asked with its report, and after 3 tries only the other answers are left", () => {
	const s = structuredClone(redAtMerge().state);
	s.problems = [];
	const failed = { plan: 1, kind: "step", step: "p1-execute", what: "p1-execute failed: no disk" } as const;
	for (let i = 0; i < 3; i++) resolve(s, addProblem(s, failed, AT).id, { do: "again", why: "w" }, AT);
	addProblem(s, failed, AT);
	const text = askText(s, dir, { kind: "problem", id: "P4" }, 0);
	assertFilled(text);
	for (const part of ["Problem `P4`: step `p1-execute` of plan 1.", "`/runs/demo/steps/p1-execute/report.json`", "taken 3 of 3 times for the steps of plan 1. So only the other answers are left."])
		assert.ok(text.includes(part), `${part} is not in:\n${text}`);
	assert.doesNotMatch(text, /- `(again|repair|accept)`:|p1 merge\.log/);
	const first = askText({ ...s, problems: s.problems!.slice(3) }, dir, { kind: "problem", id: "P4" }, 0);
	assert.match(first, /- `again`: The step is done again under its next name, with `note` in its prompt\./);
});

test("the tries of a step's problem are counted for the steps of its plan, and the message says so", () => {
	const h = new Host({ plans: twoPlans() });
	h.holdProblems();
	h.go();
	h.report("p1-plan", { status: "failed", summary: "no token" });
	h.resolve("again");
	h.report("p1-plan-2");
	h.report("p1-execute", { status: "failed", summary: "no disk" });
	const text = askText(h.state, dir, { kind: "problem", id: "P2" }, 0);
	assert.ok(text.startsWith("Decision: problem. Answer with `run_resolve`.\n\nProblem `P2`: step `p1-execute` of plan 1."), text);
	assert.ok(text.endsWith("`again` and `repair` were taken 1 of 3 times for the steps of plan 1."), text);
});

test("a red prompt check is asked with what its session found, and where its report is", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	h.holdProblems();
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	assert.deepEqual(h.report("p1-check1", blockers(2, 1)), ["ask problem"]);
	const text = askText(h.state, dir, { kind: "problem", id: "P1" }, 0);
	assertFilled(text);
	const found = [
		"What `p1-check1` found for `look`, with its report in `/runs/demo/steps/p1-check1/report.json`:",
		"- F1 (blocking) — f0 — not answered",
		"- F2 (blocking) — f1 — not answered",
		"",
	].join("\n");
	assert.ok(text.includes(found), text);
	assert.doesNotMatch(text, /F3|— f2|log of `look`/);
	// Done again and red again: only what the last session found.
	h.resolve("again");
	h.report("p1-check2", blockers(1));
	const second = askText(h.state, dir, { kind: "problem", id: "P2" }, 0);
	assert.ok(second.includes("What `p1-check2` found for `look`, with its report in `/runs/demo/steps/p1-check2/report.json`:\n- F4 (blocking) — f0 — not answered\n"), second);
	assert.doesNotMatch(second, /What `p1-check1` found|- F1 /);
});

test("the problem of a step whose session did not open names no report: there is none", () => {
	const h = new Host({ plans: twoPlans() });
	h.holdProblems();
	h.go();
	h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	h.send({ type: "intended", work: { do: "launch", step: "p1-plan", kind: "plan", plan: 1, round: null }, session_id: "s2" });
	h.send({ type: "launch_failed", step: "p1-plan", reason: "no window" });
	const text = askText(h.state, dir, { kind: "problem", id: "P1" }, 0);
	assertFilled(text);
	assert.ok(text.includes("Problem `P1`: step `p1-plan` of plan 1.\n```\np1-plan failed: no window\n```\n"), text);
	assert.doesNotMatch(text, /report/);
});

test("a stop is looked at with the owner's notes, and what they rule on does not stop the run again", () => {
	const rule = "What the owner has ruled on in them does not stop the run again: then it is `met: false`.";
	const h = new Host({ plans: twoPlans().map((p, i) => (i ? p : { ...p, stop_point: WORDS })) });
	const asked = recording(h);
	h.go();
	h.report("p1-plan", stopAt("the price is too high", true));
	h.rule("up to 300\ndollars is fine");
	h.report("p1-plan-2", stopAt("it got dearer", false));
	const note = "- The owner ruled on the stop point “the price is too high”: up to 300 dollars is fine";
	textFor(asked, "stop_check", ["Step `p1-plan-2`", note, rule]);

	const merged = new Host({ plans: h.opts.plans });
	const later = recording(merged);
	merged.go();
	merged.report("p1-plan", stopAt("the price is too high", true));
	merged.rule("fine");
	for (const step of ["p1-plan-2", "p1-execute", "p1-review1"]) merged.report(step);
	textFor(later, "stop_check", ["The merged plan 1 `a` ends at a stop point.", "“the price is too high”: fine", rule]);
	const first = new Host({ plans: h.opts.plans });
	const none = recording(first);
	first.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) first.report(step);
	assert.doesNotMatch(textFor(none, "stop_check", []), /owner/);
});

test("the revision is asked with the merged plan's reports and open findings, and every pending plan", () => {
	const h = new Host({ plans: [...twoPlans({ depends_on: [1], paths: ["src/print"] }), draft("c", { stop_point: WORDS })] });
	const asked = recording(h);
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	h.report("p1-review1", blockers(1, 2));
	h.report("p1-fix1", {
		answers: [
			{ id: "F1", result: "rejected", detail: "it is\nintended" },
			{ id: "F2", result: "fixed", detail: "abc1234" },
		],
	});
	h.state = { ...h.state, plans: h.state.plans.map((p) => (p.n === 2 ? { ...p, carried_over: ["the old flag"] } : p)) };
	h.report("p1-review2");
	h.report("p1-fix2", { answers: [] }); // F3 stays open
	const text = textFor(asked, "revise", [
		"Answer with `run_plans`.", "plan 1 `a`", "`m1`",
		"- `/runs/demo/steps/p1-plan/report.json`", "- `/runs/demo/steps/p1-execute/report.json`",
		"- `/runs/demo/steps/p1-review1/report.json`", "- `/runs/demo/steps/p1-fix1/report.json`",
		"- `/runs/demo/steps/p1-review2/report.json`",
		"- F1 (blocking) — f0 — rejected: it is intended", "- F3 (not blocking) — f2 — not answered",
		"- plan 2 `b`: the printer", "depends on: 1", "paths: src/print", "carried over:", "the old flag",
		"- plan 3 `c`: c", `stop point: “${WORDS}”`,
		"Give a later plan what it needs to know as `carry`, and change its scope, dependencies or paths when this merge changed them.",
		"`changes: []` when nothing changes.",
	]);
	assert.doesNotMatch(text, /F2/);
});

test("the opening is asked with the computed result, the open items and the report's language", () => {
	const h = new Host({ plans: [draft("a"), draft("b", { depends_on: [1] })] });
	h.state = { ...h.state, language: "German" };
	const asked = recording(h);
	h.go();
	h.report("p1-plan", { status: "blocked", summary: "no account" });
	h.report("audit1", { gaps: ["no printer"] });
	h.finish();
	const text = textFor(asked, "finish", [
		"Answer with `run_finish`.", "complete with open items",
		"- plan 1 is blocked: p1-plan blocked: no account", "- plan 2 is skipped: plan 1 is blocked",
		"Write `opening`, at most 5 lines: what was built and what to look at first.",
		"Do not repeat the result or call the run complete when it is not.", "German",
	]);
	assert.doesNotMatch(text, /The run halted/);
});

test("the finish names what the checks at the end left open", () => {
	const h = new Host({ plans: [draft("a")], endPrompts: ["look", "call"] });
	const asked = recording(h);
	h.go();
	h.state = { ...h.state, gap_plans_left: 0 };
	h.finish({ "end1-check1": blockers(1), "end1-check2": { not_checked: ["dark mode"] } });
	textFor(asked, "finish", ["- check `look`: red\n", "- not checked by call: dark mode\n"]);
});

test("the finish says what a session that merged the main branch left", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish();
	h.syncs = [{ conflict: "a.txt" }];
	h.integrate();
	h.report("main1-sync", blockers(1));
	const asked = recording(h);
	h.feedBack();
	h.finish();
	textFor(asked, "finish", ["complete with open items", "- merge of `main` into the run's branch: main1-sync found: f0\n"]);
});

test("the finish says why a check at the end did not run", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"] });
	h.endNotDone = "files are not committed";
	const asked = recording(h);
	h.finish();
	textFor(asked, "finish", ["- check `load`: did not run: files are not committed\n"]);
});

test("the finish of a halted run says that a check did not run", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	const asked = recording(h);
	h.go();
	h.finish({ "p1-plan": stopAt(WORDS) });
	textFor(asked, "finish", ["- check `look`: never ran\n"]);
});

test("the finish says of a check that only a blocked plan had what the report says of it", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	const asked = recording(h);
	h.go();
	h.finish({ "p1-check1": blockers(1), "p1-check2": blockers(1) });
	const text = textFor(asked, "finish", ["- check `look`: ran only for a plan that did not merge\n"]);
	assert.doesNotMatch(text, /They passed/);
});

test("the finish says that a check at the end did not finish", () => {
	const h = new Host({ plans: [draft("a")], endPrompts: ["look"] });
	const asked = recording(h);
	h.go();
	h.finish({ "end1-check1": { status: "failed" }, "end1-check2": { status: "failed" } });
	textFor(asked, "finish", ["- check `look`: did not finish\n"]);
});

test("the finish says how each plan ended, also one that merged after the model was last asked", () => {
	const h = new Host({ plans: twoPlans() });
	const asked = recording(h);
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1", "p2-plan"]) h.report(step);
	h.report("p2-execute", { summary: "the printer prints\nin colour" });
	h.finish();
	textFor(asked, "finish", [
		"How the plans ended:", "- plan 1 `a`: merged, reviews: 1 — ", "- plan 2 `b`: merged, reviews: 1 — the printer prints in colour\n",
	]);
});

test("the finish says in full what a plan built that merged after a blocked one", () => {
	const h = new Host({ plans: twoPlans() });
	const asked = recording(h);
	h.go();
	h.finish({ "p1-plan": { status: "blocked" }, "p2-execute": { summary: "the printer" } });
	textFor(asked, "finish", ["these later plans built and merged:\n- plan 2 `b`: the printer\n"]);
	asked.length = 0;
	h.feedBack("do the work of plan 1");
	const summary = `${"the parser, without the token; ".repeat(20)}\nand its tests`;
	h.finish({ "p3-execute": { summary }, "p3-review1": blockers(1), "p3-fix1": { summary: `${"x".repeat(400)}\nthe tests taken back` } });
	textFor(asked, "finish", [
		"- plan 1 `a`: blocked",
		"\nThat a plan is blocked or skipped does not say that its work is not built: a later plan can have done it. Before you write that " +
			`something is not built, look for it in what these later plans built and merged:\n- plan 2 \`b\`: the printer\n- plan 3 \`feedback-1\`: ` +
			`${summary.replace("\n", "")} — then p3-fix1: ${"x".repeat(400)} the tests taken back\n`,
	]);
	const alone = new Host({ plans: [draft("a")] });
	const last = recording(alone);
	alone.go();
	alone.finish({ "p1-plan": { status: "blocked" } });
	assert.doesNotMatch(textFor(last, "finish", ["- plan 1 `a`: blocked"]), /these later plans/);
});

test("the finish names the checks that passed in the end, also one that was red before", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look", "call"] });
	const asked = recording(h);
	h.go();
	h.finish({ "p1-check1": blockers(1) });
	assert.equal(h.state.plans[0].status, "merged");
	textFor(asked, "finish", [
		"The run does these checks by itself, so never write that someone has to run them. They passed: `test` at the merge of plan 1, `look` at the merge of plan 1, `call` at the merge of plan 1.\n\nWrite `opening`",
	]);
});

test("the finish says where a check passed that is red since, for a plan that did not merge", () => {
	const h = new Host({ plans: twoPlans(), prompts: ["look"] });
	const asked = recording(h);
	h.go();
	h.finish({ "p2-check1": blockers(1), "p2-check2": blockers(1) });
	assert.deepEqual(h.state.plans.map((p) => p.status), ["merged", "blocked"]);
	textFor(asked, "finish", ["They passed: `test` at the merge of plan 1, `look` at the merge of plan 1.\n", "- plan 2 `b`: blocked"]);
});

test("the finish names the round of a check at the end, and does not call one passed that only the baseline had", () => {
	const ended = (reports: Record<string, object>) => {
		const h = new Host({ plans: [draft("a")], endChecks: ["load"] });
		const asked = recording(h);
		h.go();
		h.finish(reports);
		return textFor(asked, "finish", []);
	};
	assert.ok(ended({}).includes("They passed: `test` at the merge of plan 1, `load` at the end, in round 1.\n"));
	assert.ok(ended({ audit1: stopAt(WORDS) }).includes("They passed: `test` at the merge of plan 1.\n"));
});

test("the finish says what the fixes changed after the executor's summary", () => {
	const h = new Host({ plans: [draft("a")] });
	const asked = recording(h);
	h.go();
	h.report("p1-plan");
	h.report("p1-execute", { summary: "two splitters" });
	h.report("p1-review1", blockers(1));
	h.report("p1-fix1", { summary: "one splitter is gone", answers: [{ id: "F1", result: "fixed", detail: "abc1234" }] });
	h.finish();
	textFor(asked, "finish", ["reviews: 2 — two splitters\n  - then p1-fix1: one splitter is gone\n"]);
});

test("the finish does not count a review that did not say what it found", () => {
	const h = new Host({ plans: [draft("a")] });
	const asked = recording(h);
	h.holdProblems();
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	h.report("p1-review1", { findings: undefined });
	h.resolve("again");
	h.finish();
	textFor(asked, "finish", ["reviews: 1 — ok\n"]);
});

test("the finish cuts a long summary, and says that the owner's own work is not open", () => {
	const h = new Host({ plans: [draft("a")] });
	const asked = recording(h);
	h.go();
	h.report("p1-plan");
	h.report("p1-execute", { summary: "x".repeat(1000) });
	h.finish();
	const text = textFor(asked, "finish", [
		`reviews: 1 — ${"x".repeat(300)}…\n`, "Work that only the owner can do is not open", "“Only you can do”",
	]);
	assert.ok(!text.includes("x".repeat(301)), text);
});

test("the finish numbers what the steps left to the owner, and asks for no list when that is nothing", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.state = { ...h.state, language: "German" };
	const asked = recording(h);
	h.finish({
		"p1-execute": { manual_checks: ["try it on\na phone"] }, audit1: { manual_checks: ["try it on a phone", "order the domain"] },
		"p2-review1": blockers(1), "p2-fix1": { summary: "the domain is gone" }, "p2-review2": { status: "blocked", summary: "s" },
	});
	textFor(asked, "finish", [
		"What the steps left to the owner:\n1. p1-execute: try it on a phone\n2. audit1: order the domain\n",
		"`owner_tasks`", "`from`", "`no_tasks`", "in one short line in German",
		"what the run did itself", "what belongs to another plan of the run", "what a later step took back",
		"- plan 2 `b`: blocked\n  - then p2-fix1: the domain is gone\n",
	]);
	const none = new Host({ plans: [draft("a")] });
	const alone = recording(none);
	none.finish();
	assert.doesNotMatch(textFor(alone, "finish", []), /owner_tasks|no_tasks|left to the owner|key_choices/);
});

test("the finish numbers recorded choices and step decisions for curation", () => {
	const h = new Host({ plans: [draft("a")] });
	h.state = { ...h.state, language: "Traditional Chinese" };
	const asked = recording(h);
	h.go();
	h.send({
		type: "noted", notes: [], changes: [],
		choices: [{ choice: "Use SQLite", reason: "small", alternatives: ["Redis"] }],
	});
	h.finish({ "p1-execute": { decisions: ["renamed err"] } });
	textFor(asked, "finish", [
		"1. [orchestrator] Use SQLite — Reason: small — Alternatives: Redis",
		"2. [p1-execute] renamed err",
		"`key_choices`",
		"in Traditional Chinese",
		"separate log file",
	]);
});

test("a stop that an end check met is told as one, and not as the audit's", () => {
	const h = new Host({ plans: [draft("a")], endPrompts: ["look"] });
	const asked = recording(h, (d) => (d.kind === "stop_check" ? { kind: "stop_check", met: true, evidence: "it is" } : h.answerDefault(d)));
	h.finish({ "end1-check1": stopAt("the price is too high", false) });
	assert.doesNotMatch(textFor(asked, "finish", ["The run halted at the end check `look`: a stop point of the spec is met"]), /at the audit/);
	const { state, decision } = asked.find((a) => a.decision.kind === "stop_check")!;
	const open = { ...state, decision: { decision, turn: true, missed: 0, refused: 0 } };
	assert.ok(statusText(open, h.now(), dir).includes("Open decision: stop_check (the end check `look`), with `run_stop_check`."));
	const audit = new Host({ plans: [draft("a")] });
	audit.finish({ audit1: stopAt("x") });
	assert.ok(statusText(audit.state, audit.now(), dir).includes("The run halted at the audit: "));
});

test("a halt without words shows its evidence", () => {
	const h = new Host({ plans: [draft("a")] });
	const met = { kind: "stop_check", met: true, evidence: "it is" } as const;
	const asked = recording(h, (d) => (d.kind === "stop_check" ? met : h.answerDefault(d)));
	h.go();
	h.report("p1-plan", { status: "stop", summary: "too expensive" });
	textFor(asked, "finish", ["halted", "at plan 1", "too expensive", "- plan 1 is blocked: too expensive"]);
});

test("a halt that is no stop point says why it came", () => {
	const h = new Host({ plans: [draft("a")] });
	h.startFails[1] = { reason: "the branch demo-1 has commits", leftover: true };
	const halt = { kind: "problem", do: "halt", why: "remove the branch demo-1" } as const;
	const asked = recording(h, (d) => (d.kind === "problem" ? halt : h.answerDefault(d)));
	h.finish();
	textFor(asked, "finish", ["The run halted (`problem`)", "remove the branch demo-1"]);
});

const minutesAfter = (time: string, minutes: number) => new Date(Date.parse(time) + minutes * 60_000).toISOString();

test("the status lists the plans, the running steps, the open decision and that its turn ended with an error", () => {
	const plans = [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] }), draft("c", { depends_on: [1] })];
	const h = new Host({ plans, lanes: 2 });
	h.go();
	const early = statusText(h.state, h.now(), dir);
	assert.doesNotMatch(early, /Open decision|error|halted|report/);
	h.send({ type: "asked", id: "q1", step: "p1-plan", text: "which?" });
	const decision: Decision = { kind: "answer", question: "q1" };
	h.send({ type: "asked_model", decision });
	h.send({ type: "turn_ended", decision, ending: "error" });
	const text = statusText(h.state, minutesAfter(h.state.doing[0].since, 12.5), dir);
	assertFilled(text);
	for (const part of [
		"- plan 1 `a`: running, lane 0", "- plan 2 `b`: running, lane 1", "- plan 3 `c`: pending\n",
		"- p1-plan: 12 min", "- p2-plan: 12 min",
		"Open decision: answer (question `q1`), with `run_answer`.",
		"Its last turn ended with an error. It is asked again after the next turn of this session that ends without one.",
	])
		assert.ok(text.includes(part), `${part} is not in:\n${text}`);
});

test("the status of a halted run says why, and after the end where the report is", () => {
	const h = new Host({ plans: [draft("a", { stop_point: WORDS })] });
	const halted = () => statusText(h.state, h.now(), dir);
	h.go();
	h.report("p1-plan", stopAt(WORDS));
	const text = halted();
	assertFilled(text);
	assert.ok(h.state.ended);
	for (const part of ["- plan 1 `a`: blocked", "at plan 1", `“${WORDS}”`, `${WORDS}: seen`, "`/runs/demo/report.md`"])
		assert.ok(text.includes(part), `${part} is not in:\n${text}`);
});

/** A run that has ended, with plan 2 blocked. */
const ended = (h = new Host({ plans: twoPlans() })) => {
	h.finish({ "p2-plan": { status: "blocked", summary: "no account" } });
	return h;
};

test("the status after an order to merge says what came of it", () => {
	const status = (h: Host) => {
		const text = statusText(h.state, h.now(), dir);
		assertFilled(text);
		return text;
	};
	const h = ended();
	assert.doesNotMatch(status(h), /main/);
	h.mainFails = "main moved\nagain";
	h.send({ type: "ordered" });
	assert.ok(status(h).includes("The merge into `main` is under way."), status(h));
	assert.doesNotMatch(status(h), /has ended|ended at/);
	h.go();
	assert.ok(status(h).includes("The last order to merge into `main` was refused:\n```\nmain moved\nagain\n```"), status(h));
	h.mainFails = null;
	h.integrate();
	assert.ok(status(h).includes("Merged into `main` as `main2`."), status(h));
	assert.doesNotMatch(status(h), /refused|under way|Still there/);
	h.state = { ...h.state, deliveries: [{ ...h.state.deliveries[1], result: { commit: "c9", at: h.now(), stayed: ["demo is still there:\nlocked"] } }] };
	assert.ok(status(h).includes("Still there:\ndemo is still there:\nlocked"), status(h));
	assert.equal(mergeLine(h.state), "Merged into `main` as `c9`. Still there: demo is still there: locked");
});

test("the owner's line about a refused merge is one line, and names what he can do", () => {
	const refused = (script: Record<string, Partial<StepReport>> = {}) => {
		const h = new Host({ plans: twoPlans() });
		h.finish(script);
		h.mainFails = "main moved\nagain";
		h.integrate();
		return mergeLine(h.state);
	};
	const line = "Not merged into `main`: main moved again. Set that right and order the merge again, or ";
	assert.equal(refused(), `${line}give feedback that repairs it.`);
	assert.equal(refused({ "p2-plan": stopAt(WORDS) }), `${line}rule on what halted the run.`);
	const dropped = refused({ "p2-plan": { status: "blocked", summary: "no account" } });
	assert.equal(dropped, `${line}rule on what was dropped, or give feedback that repairs it.`);
});

test("the answer to an order to merge names each plan that is left out, and says that it is the last word", () => {
	const text = orderedText(ended().state, { do: "integrate" });
	assertFilled(text);
	assert.ok(text.includes("Not in the merge:\n- plan 2 `b`: blocked, branch `demo-2`\nName them to the owner."), text);
	assert.ok(text.includes("after the merge no ruling and no feedback is possible in this run"), text);
	const complete = new Host({ plans: twoPlans() });
	complete.finish();
	assert.doesNotMatch(orderedText(complete.state, { do: "integrate" }), /Not in the merge|no ruling/);
	const skipped = new Host({ plans: twoPlans() });
	skipped.finish({ "p1-execute": stopAt(WORDS) });
	assert.ok(orderedText(skipped.state, { do: "integrate" }).includes("- plan 2 `b`: skipped, no branch\n"));
});

test("the answer to a ruling says that the problems are asked about again, and nothing of a new run", () => {
	const again = "You are asked again about each problem that ended in `halt` or `drop`.";
	const ruling = { do: "rule", ruling: "x" } as const;
	const halted = new Host({ plans: twoPlans() });
	halted.baselineFails = ["npm ci fails"];
	halted.finish();
	const dropped = new Host({ plans: twoPlans() });
	dropped.finish({ "p1-plan": { status: "failed", summary: "no token" } });
	assert.deepEqual([halted.state.halt!.why, dropped.state.halt], ["problem", null]);
	for (const { state } of [halted, dropped]) {
		const text = orderedText(state, ruling);
		assert.ok(text.includes(again), text);
		assert.ok(!text.includes("only a new run helps"), text);
	}
	const stopped = new Host({ plans: twoPlans() });
	stopped.finish({ "p1-plan": stopAt(WORDS) });
	assert.ok(!orderedText(stopped.state, ruling).includes(again));
	assert.ok(!orderedText(dropped.state, { do: "feedback", scope: "x", paths: [] }).includes(again));
	// The ruling opens the dropped plan's problem again, and the other stop halts the run before anyone is asked about it.
	const twice = new Host({ plans: ["a", "b", "c"].map((name) => draft(name, { paths: [name] })), lanes: 3 });
	twice.finish({ "p1-plan": { status: "failed", summary: "no token" }, "p2-plan": stopAt("x"), "p3-plan": stopAt("y") });
	twice.rule();
	assert.deepEqual([twice.state.halt!.words, twice.state.problems!.map((p) => p.resolution?.do)], ["y", ["drop", undefined]]);
	const open = "You are asked now about each problem that is still open.";
	const text = orderedText(twice.state, ruling);
	assert.ok(text.includes(open) && !text.includes(again), text);
	assert.ok(twice.rule().includes("ask problem"));
	for (const { state } of [halted, dropped, stopped]) assert.ok(!orderedText(state, ruling).includes(open));
});

test("the answer to a ruling tells a problem that was never answered from one that ended", () => {
	const again = "You are asked again about each problem that ended in `halt` or `drop`.";
	const open = "You are asked now about each problem that is still open.";
	// Plan 1 has an open problem when the stop point of plan 2 halts the run.
	const h = new Host({ plans: ["a", "b"].map((name) => draft(name, { paths: [name] })), lanes: 2 });
	h.holdProblems();
	h.go();
	h.report("p1-plan", { status: "failed", summary: "no token" });
	h.report("p2-plan", stopAt(WORDS));
	h.finish();
	assert.deepEqual([h.state.halt!.why, h.state.problems!.map((p) => p.resolution)], ["stop_point", [null]]);
	const text = orderedText(h.state, { do: "rule", ruling: "x" });
	assert.ok(text.includes(open) && !text.includes(again), text);
	// Both: one ended in `drop`, and the other was never answered.
	const both = structuredClone(h.state);
	resolve(both, addProblem(both, { plan: 2, kind: "start", step: null, what: "no worktree" }, AT).id, { do: "drop", why: "w" }, AT);
	assert.ok(orderedText(both, { do: "rule", ruling: "x" }).includes(`${again}\n${open}\n`));
});

test("the answer to a ruling says that the setup is changed, when it is", () => {
	const h = new Host({ plans: twoPlans() });
	h.finish({ "p1-plan": { status: "failed", summary: "no token" } });
	const text = (setup?: SetupPatch) => orderedText(h.state, { do: "rule", ruling: "x", setup });
	assert.ok(text({ env: { TOKEN: "1" } }).includes("\nThe setup is changed as you gave it.\nYou are asked again"), text({ env: { TOKEN: "1" } }));
	for (const nothing of [undefined, {}, { env: {} }]) assert.doesNotMatch(text(nothing), /setup/);
	const same = text({ install_command: "npm ci", pi_flags: [] });
	assert.ok(same.includes("\nThe setup stays as it is: what you gave is what it has.\nYou are asked again"), same);
});

test("the answer to a ruling or a note that changes the setup before the first plan says that the baseline runs again", () => {
	const h = new Host({ plans: [draft("a")], baselineRed: ["test"] });
	h.holdProblems();
	h.go();
	const env = { env: { TOKEN: "1" } };
	assert.equal(
		notedText(h.state, env),
		"Recorded.\nThe setup is changed as you gave it.\nThe baseline runs again with it.\n" +
			"Problem `P1` has ended with that: it was about the baseline before. Do not answer it.",
	);
	assert.equal(notedText(h.state, { pi_flags: [] }), "Recorded.\nThe setup stays as it is: what you gave is what it has.");
	for (const nothing of [undefined, {}, { env: {} }]) assert.equal(notedText(h.state, nothing), "Recorded.");

	h.resolve("halt");
	assert.ok(h.state.ended);
	const ruled = orderedText(h.state, { do: "rule", ruling: "x", setup: env });
	assert.ok(ruled.includes("\nThe setup is changed as you gave it.\nThe baseline runs again with it.\nOne message is one order."), ruled);
	assert.ok(orderedText(h.state, { do: "rule", ruling: "x" }).includes("\nYou are asked again about each problem that ended in `halt` or `drop`.\n"));

	// Once there are plans, the baseline stays, and so does a problem.
	const later = new Host({ plans: [draft("a")] });
	later.go();
	assert.equal(notedText(later.state, env), "Recorded.\nThe setup is changed as you gave it.");
});

test("the answer to a note that changes the setup says what became of each open problem", () => {
	// The checks of plan 1 are red, and a step of plan 2 failed.
	const h = new Host({ plans: ["a", "b"].map((name) => draft(name, { paths: [name] })), lanes: 2 });
	h.holdProblems();
	h.go();
	for (const step of ["p1-plan", "p1-execute"]) h.report(step);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	h.report("p2-plan", { status: "failed", summary: "no token" });
	assert.deepEqual(h.state.problems.map((p) => [p.id, p.kind, p.resolution]), [["P1", "checks", null], ["P2", "step", null]]);
	const open = "The change answers no other problem. Still open, and each waits for your answer with `run_resolve`: ";
	assert.equal(
		notedText(h.state, { env: { TOKEN: "1" } }),
		"Recorded.\nThe setup is changed as you gave it.\n" +
			"Problem `P1` has ended with that: the checks of plan 1 run again with it, and that is none of the tries. Do not answer it.\n" +
			`${open}\`P2\` (step \`p2-plan\` of plan 2).`,
	);
	// Nothing that a check runs with.
	assert.equal(
		notedText(h.state, { max_lanes: 3 }),
		`Recorded.\nThe setup is changed as you gave it.\n${open}\`P1\` (the checks of plan 1), \`P2\` (step \`p2-plan\` of plan 2).`,
	);
	assert.equal(notedText(h.state, { max_lanes: null }), "Recorded.\nThe setup stays as it is: what you gave is what it has.");
	assert.equal(notedText(h.state), "Recorded.");
});

test("the answer to a note that changes the setup of a halted run promises nothing before the ruling", () => {
	const env = { env: { TOKEN: "1" } };
	const now = "Recorded.\nThe setup is changed as you gave it.\nThe run has halted, so the baseline does not run again with it now";
	// The baseline is red, the answer is `halt`, and the run waits for its report.
	const h = new Host({ plans: [draft("a")], baselineRed: ["test"] });
	const { answer } = h;
	h.answer = (d) => (d.kind === "finish" ? "wait" : answer(d));
	h.holdProblems();
	h.go();
	h.resolve("halt");
	assert.deepEqual([h.state.halt?.why, h.state.ended, h.state.decision?.decision.kind], ["problem", null, "finish"]);
	assert.equal(
		notedText(h.state, env),
		`${now}. After the owner's ruling you are asked about the problem of the baseline again: \`again\` runs it then, and there is nothing to \`accept\` before that.`,
	);
	h.send({ type: "noted", notes: ["A token."], changes: [], choices: [], setup: env });
	assert.deepEqual([h.state.baseline, h.next()], [null, []]);

	// No split came: nobody is asked about the baseline after the ruling.
	const split = new Host({ plans: [draft("a")] });
	split.answer = (d) => (d.kind === "split" ? "none" : d.kind === "finish" ? "wait" : split.answerDefault(d));
	split.go();
	assert.deepEqual([split.state.halt?.why, split.state.ended], ["split", null]);
	assert.equal(notedText(split.state, env), `${now}: it does after the owner's ruling.`);

	// The checks of plan 1 are red, and the stop point of plan 2 halts the run.
	const plan = new Host({ plans: ["a", "b"].map((name) => draft(name, { paths: [name] })), lanes: 2 });
	plan.answer = (d) => (d.kind === "finish" || d.kind === "problem" ? "wait" : d.kind === "stop_check" ? { kind: "stop_check", met: true, evidence: "seen" } : plan.answerDefault(d));
	plan.go();
	for (const step of ["p1-plan", "p1-execute"]) plan.report(step);
	plan.red["p1 merge"] = ["test"];
	plan.report("p1-review1");
	plan.report("p2-plan", stopAt(WORDS));
	assert.deepEqual([plan.state.halt?.why, plan.state.ended, plan.state.problems.map((p) => p.resolution)], ["stop_point", null, [null]]);
	assert.equal(
		notedText(plan.state, env),
		"Recorded.\nThe setup is changed as you gave it.\n" +
			"Problem `P1` has ended with that: the checks of plan 1 run again with it after the owner's ruling, and that is none of the tries. Do not answer it.",
	);
	plan.send({ type: "noted", notes: ["A token."], changes: [], choices: [], setup: env });
	plan.send({ type: "decided", decision: { kind: "finish" }, answer: finishAll(plan.state) });
	plan.go();
	assert.ok(plan.state.ended);
	assert.deepEqual(plan.rule().slice(0, 1), ["verify p1 merge"]);
});

test("the answer to a ruling that changes a check says that the checks run again, and asks about the other problems", () => {
	const h = new Host({ plans: ["a", "b"].map((name) => draft(name, { paths: [name] })), lanes: 2 });
	h.holdProblems();
	h.go();
	for (const step of ["p1-plan", "p1-execute"]) h.report(step);
	h.red["p1 merge"] = ["test"];
	h.report("p1-review1");
	h.resolve("halt");
	h.answer = h.answerDefault.bind(h);
	h.finish();
	const text = (setup?: SetupPatch) => orderedText(h.state, { do: "rule", ruling: "x", setup });
	const changed = text({ checks: [{ name: "test", source: "AGENTS.md", command: "npm test" }] });
	assert.ok(
		changed.includes(
			"\nThe setup is changed as you gave it.\n" +
				"The checks of plan 1 run again with it: that is none of the tries, and you are not asked about their problem.\nOne message is one order.",
		),
		changed,
	);
	assert.ok(text({ max_lanes: 3 }).includes("\nThe setup is changed as you gave it.\nYou are asked again about each problem that ended in `halt` or `drop`.\n"));

	// Another problem ended in `drop`: the ruling opens it again too.
	const both = structuredClone(h.state);
	resolve(both, addProblem(both, { plan: 2, kind: "start", step: null, what: "no worktree" }, AT).id, { do: "drop", why: "w" }, AT);
	const other = orderedText(both, { do: "rule", ruling: "x", setup: { env: { TOKEN: "1" } } });
	assert.ok(other.includes("their problem.\nYou are asked again about each other problem that ended in `halt` or `drop`.\n"), other);
});

test("the answer to an order says that anything else in the message was not taken", () => {
	const { state } = ended();
	const later = "One message is one order. If the owner asked for more, say that it waits for the next report.";
	assert.ok(orderedText(state, { do: "rule", ruling: "x" }).includes(later));
	assert.ok(orderedText(state, { do: "feedback", scope: "x", paths: [] }).includes(later));
	const merge = orderedText(state, { do: "integrate" });
	assert.ok(merge.includes("One message is one order. If the owner asked for more, say that it was not taken."), merge);
	assert.doesNotMatch(merge, /next report/); // after the merge there is none
});

test("the status of a new run has no plans yet", () => {
	const h = new Host({ plans: [draft("a")] });
	const text = statusText(h.state, h.now(), dir);
	assertFilled(text);
	assert.match(text, /No plans yet\./);
	assert.doesNotMatch(text, /To change one with/);
});

test("the status shows each check as the setup has it, in the shape that `setup` takes", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"], prompts: ["look"] });
	h.go();
	const checks = [
		{ name: "test", source: "AGENTS.md", at: ["plan"], paths: [], command: "test", fresh: false, timeout_min: 60 },
		{ name: "load", source: "AGENTS.md", at: ["end"], paths: [], command: "load", fresh: false, timeout_min: 60 },
		{ name: "look", source: "AGENTS.md", at: ["plan"], paths: [], prompt: "/skill:look" },
	];
	const text = statusText(h.state, h.now(), dir);
	const shown = `\nThe checks as the setup has them now. To change one with \`setup\`, give it like this, with what you change:\n\`\`\`\n${checks.map((c) => JSON.stringify(c)).join("\n")}\n\`\`\``;
	assert.ok(text.includes(shown), text);
});

test("the orchestrator's instructions name the run, the spec and the language, without references and notes", () => {
	const h = new Host({ plans: [draft("a")] });
	const text = orchestratorText(h.state, dir);
	assertFilled(text);
	assert.ok(text.startsWith("You are the orchestrator of the unattended spec-runner run `demo`."), text);
	assert.ok(text.includes("1. the spec `/runs/demo/spec.md`, and the owner's references and notes below;"), text);
	assert.ok(text.includes("and the report's opening lines, in en."), text);
	assert.ok(text.endsWith("**Owner's references.** None.\n\n**Owner's notes.** None.\n"), text);
});

test("the orchestrator's instructions say what the owner can order after the report, and that only he can", () => {
	const text = orchestratorText(new Host({ plans: [draft("a")] }).state, dir);
	const after = /\*\*After the report\.\*\*[\s\S]*?(?=\n\n\*\*)/.exec(text)?.[0] ?? "";
	for (const part of [
		"`run_rule`", "`run_feedback`", "`run_integrate`", "`scope`", "Never call one of these on your own",
		"after the merge no ruling and no feedback is possible", "A question is answered without a tool", "One message is one order",
	])
		assert.ok(after.includes(part), `${part} is not in:\n${text}`);
});

test("the orchestrator's instructions list the files that the owner approved, each with what it is", () => {
	const h = new Host({ plans: [draft("a")] });
	const references = [
		{ path: "/runs/demo/references/1-api.yaml", about: "the API the app calls" },
		{ path: "/runs/demo/references/2-home.png", about: "the home page\nas approved" },
	];
	const text = orchestratorText({ ...h.state, references }, dir);
	assertFilled(text);
	const list = "- `/runs/demo/references/1-api.yaml`: the API the app calls\n- `/runs/demo/references/2-home.png`: the home page as approved";
	const about = "The owner approved these files for this run. Read the ones that a decision touches.";
	assert.ok(text.includes(`**Owner's references.** ${about}\n\n${list}\n\n**Owner's notes.** None.\n`), text);
});

test("the orchestrator's instructions list the notes and point to the owner's conversation", () => {
	const h = new Host({ plans: [draft("a")] });
	const conversation =
		"The conversation this run came from is in `/s/x.jsonl`. Search it for one specific point when the spec and the notes leave a " +
		"question open. Never read it whole: such files can be huge.";
	const text = orchestratorText({ ...h.state, notes: ["Use SQLite.", "No new\ndependency."], owner_session: "/s/x.jsonl" }, dir);
	assertFilled(text);
	assert.ok(text.endsWith(`**Owner's notes.** \n\n- Use SQLite.\n- No new dependency.\n\n${conversation}\n`), text);
	const alone = orchestratorText({ ...h.state, owner_session: "/s/x.jsonl" }, dir);
	assert.ok(alone.endsWith(`**Owner's notes.** None.\n\n${conversation}\n`), alone);
});

test("the orchestrator's instructions say what to do when something does not work", () => {
	const text = orchestratorText(new Host({ plans: [draft("a")] }).state, dir);
	for (const part of [
		"You make the judgements it asks for. When something does not work, code tells you, and you decide what happens.",
		"**When something does not work.** The decision `problem` says what happened. Read the log. Find out whether the command, the setup, the step or the code is wrong, and answer with `run_resolve`. You may run commands to find out.",
		"You do not edit product code: `repair` opens a step that does. You do not repair the machine: for a full disk, a service that is down or a tool that is not installed, answer `halt` and say what the owner has to do.",
		"(`setup`, `split`, `answer`, `problem`, `compare`, `stop_check`, `revise`, `finish`)",
		"A ruling on what halted the run, or on a plan that was dropped: `run_rule`. It can also change the setup (`setup`), for example the command of a check.",
		"record it with `run_note`; it can also change plans that have not started, or the setup (`setup`): the install command, variables, checks, the cap on lanes, the flags of the steps' `pi`.",
	]) assert.ok(text.includes(part), part);
});

test("the orchestrator's instructions distinguish autonomous decisions from direct owner requests", () => {
	const text = orchestratorText(new Host({ plans: [draft("a")] }).state, dir);
	assert.doesNotMatch(text, /\*\*Boundaries\.\*\* Read only\./);
	for (const part of [
		"During an unattended run",
		"setup",
		"step sessions",
		"running step's tab",
		"When the owner asks you directly",
		"not read-only",
		"rebasing",
		"worktrees",
		"`run_status`",
		"Do not reject owner requests",
	]) {
		assert.ok(text.includes(part), `${part} is not in:\n${text}`);
	}
	const prohibited = /Never call one of these on your own:[\s\S]*?(?=\nOne message is one order\.)/.exec(text)?.[0] ?? "";
	assert.ok(prohibited.includes("`run_rule`") && prohibited.includes("`run_feedback`") && prohibited.includes("`run_integrate`"));
	assert.equal(prohibited.includes("`run_status`"), false, `run_status must not be under "Never call one of these on your own":\n${prohibited}`);
});

test("orderedText, statusText, mergeLine, compareFacts, and answerFacts name the delivery's target branch", () => {
	const h = new Host({ plans: [draft("a")], baselineRed: ["test"] });
	h.finish();
	assert.match(orderedText(h.state, { do: "integrate", target_branch: "release/v2" }), /merge into `release\/v2`/);
	h.mainFails = "moved";
	h.integrate("release/v1");
	assert.match(statusText(h.state, h.now(), dir), /merge into `release\/v1` was refused/);
	assert.match(mergeLine(h.state), /^Not merged into `release\/v1`: moved\./);

	// Compare on plan: "main" and answer from main2-sync both name release/v2.
	h.mainFails = null;
	h.syncs = [{ conflict: "conflict" }];
	const asked = recording(h);
	h.integrate("release/v2");
	h.send({ type: "asked", id: "q9", step: "main2-sync", text: "Keep ours?" });
	h.go();
	textFor(asked, "answer", ["Never grant a merge, a push, or a change to `release/v2`."]);
	h.syncs = [{ moved: true }];
	h.red.main = ["test"];
	h.report("main2-sync");
	textFor(asked, "compare", ["is red at the merge into `release/v2`, and it was red in the baseline"]);
	const openCompare = asked.find((a) => a.decision.kind === "compare")!;
	assert.ok(
		statusText({ ...openCompare.state, decision: { decision: openCompare.decision, turn: false, missed: 0, refused: 0 } }, h.now(), dir).includes(
			"Open decision: compare (check `test` at the merge into `release/v2`), with `run_compare`.",
		),
	);
	assert.match(statusText(h.state, h.now(), dir), /Merged into `release\/v2` as `main2`\./);
	assert.equal(mergeLine(h.state), "Merged into `release/v2` as `main2`.");
});
