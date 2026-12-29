import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Launch } from "../core/protocol.ts";
import type { Check, Finding } from "../core/state.ts";
import { stepText } from "../host/prompts.ts";
import { readJson, saveState, writeJson } from "../io/dir.ts";
import type { Draft } from "../step/report.ts";
import type { QuestionFile } from "../step/wait.ts";
import { runStep, type Say, skip } from "./pi.ts";
import { aDraft, makeStep, makeTmp, type T, write } from "./repo.ts";

const report = (x: Partial<Draft> = {}): Say => [["report_step", aDraft(x)]];
const bash = (command: string): [string, Record<string, unknown>] => ["bash", { command }];
const F1: Finding = { id: "F1", by: "p1-review1", text: "x", category: "correctness", blocking: true, answer: null, rechecked: null };

test("a step in a real Pi with a scripted model", { skip, concurrency: 4 }, (t) => {
	const it = (name: string, fn: (t: T) => Promise<void>) => void t.test(name, fn);

	it("guard, refusal, corrected report, exit code 0", async (t) => {
		const s = makeStep(t, "execute");
		const ran = await runStep(t, s, ["I am done", report({ commits: ["1234567"] }), report({ commits: [s.commit] })]);
		assert.deepEqual([ran.exit, ran.report?.status, ran.state?.reminders, ran.state?.refusals, ran.state?.busy], [0, "done", 1, 1, false]);
		assert.match(ran.seen[1], /report_step/);
		assert.match(ran.seen[2], /^Refused \(1 of 5\)[\s\S]*1234567/);
		assert.equal(ran.seen.length, 3);
	});

	it("an executor files a finding", async (t) => {
		const s = makeStep(t, "execute");
		const findings = [{ text: "the total is wrong in a.ts", category: "correctness", blocking: true }];
		// The schema asks for all of a finding.
		const ran = await runStep(t, s, [[["report_step", { ...aDraft(), findings: [{ text: "x" }] }]], report({ findings })]);
		assert.match(ran.seen[1], /findings/);
		assert.deepEqual([ran.exit, ran.report], [0, { step: s.name, ...aDraft({ findings }) }]);
	});

	it("a field that the step's schema lacks does not hold up its report", async (t) => {
		const s = makeStep(t, "execute");
		const sent = { ...aDraft(), evidence: "250", not_checked: "all", plan_path: "no.md" };
		const ran = await runStep(t, s, [[["report_step", sent]]]);
		assert.deepEqual([ran.exit, ran.state?.refusals, ran.report], [0, 0, { step: s.name, ...aDraft() }]);
	});

	it("nothing runs after the report", async (t) => {
		const s = makeStep(t, "execute");
		const ran = await runStep(t, s, [[["report_step", aDraft()], bash("touch late")], "more"]);
		assert.deepEqual([ran.exit, ran.seen.length, fs.existsSync(path.join(s.repo, "late"))], [0, 1, false]);
	});
	it("a call before the report does not keep the session open", async (t) => {
		const s = makeStep(t, "execute");
		const ran = await runStep(t, s, [[bash("true"), ["report_step", aDraft()]], [bash("touch late")], "more"]);
		assert.deepEqual([ran.exit, ran.seen.length, fs.existsSync(path.join(s.repo, "late"))], [0, 2, false]);
	});

	it("calls that break the schema count as refusals", async (t) => {
		const ran = await runStep(t, makeStep(t, "execute"), Array(7).fill([["report_step", { status: "maybe" }]]));
		assert.deepEqual([ran.exit, ran.report?.status, ran.state?.refusals, ran.seen.length], [0, "failed", 5, 5]);
	});
	it("reports that cannot be checked count as refusals", async (t) => {
		const s = makeStep(t, "execute");
		fs.rmSync(s.dir.spec);
		const ran = await runStep(t, s, Array(7).fill(report()));
		assert.deepEqual([ran.exit, ran.report?.status, ran.state?.refusals, ran.seen.length], [0, "failed", 5, 5]);
	});
	const stop = { words: "the price is over 200 dollars", evidence: "it costs 250" };
	it("a stop in a call that breaks the schema is kept", async (t) => {
		const ran = await runStep(t, makeStep(t, "execute"), [[["report_step", { status: "stop", summary: "too dear", stop }]], "a", "b", "c", "d"]);
		assert.deepEqual([ran.exit, ran.report?.status, ran.report?.stop], [0, "stop", { ...stop, in_spec: false }]);
	});
	it("a stop that is written as a string is kept", async (t) => {
		const sent = { ...aDraft({ status: "stop" }), stop: JSON.stringify(stop) };
		const ran = await runStep(t, makeStep(t, "execute"), Array(7).fill([["report_step", sent]]));
		assert.deepEqual([ran.exit, ran.report?.status, ran.report?.stop, ran.state?.refusals], [0, "stop", { ...stop, in_spec: true }, 5]);
	});
	it("a stop in a call that is no JSON is kept", async (t) => {
		const sent = JSON.stringify(aDraft({ status: "stop", stop: { ...stop, evidence: "the page says 'it costs 250'" } })).replaceAll("'", '"');
		const ran = await runStep(t, makeStep(t, "execute"), Array(7).fill([["report_step", sent]]));
		assert.deepEqual([ran.exit, ran.report?.status, ran.report?.stop?.words, ran.report?.stop?.in_spec, ran.state?.refusals], [0, "stop", "", false, 5]);
		assert.match(ran.report!.stop!.evidence, /the page says "it costs 250"/);
	});
	it("a stop that the output limit cut off is kept", async (t) => {
		const sent = JSON.stringify(aDraft({ status: "stop", stop })).slice(0, -5);
		const ran = await runStep(t, makeStep(t, "execute"), [{ cut: [["report_step", sent]] }, "a", "b", "c", "d"]);
		assert.deepEqual([ran.exit, ran.report?.status, ran.report?.stop?.in_spec], [0, "stop", false]);
		assert.match(ran.report!.stop!.evidence, /it costs/);
	});
	it("a stop in a report that cannot be checked is kept", async (t) => {
		const s = makeStep(t, "execute");
		fs.rmSync(s.dir.spec);
		const ran = await runStep(t, s, Array(7).fill(report({ status: "stop", stop })));
		assert.deepEqual([ran.exit, ran.report?.status, ran.report?.stop, ran.state?.refusals], [0, "stop", { ...stop, in_spec: false }, 5]);
	});

	it("a report whose fields ended up in the text of another one is taken", async (t) => {
		const s = makeStep(t, "fix", { findings: [F1] });
		const answers = [{ id: "F1", result: "rejected" as const, detail: "holds not" }];
		const { commits, ...sent } = aDraft();
		const swallowed = `</summary>\n<parameter name="commits">${JSON.stringify(commits)}</parameter>\n<parameter name="answers">${JSON.stringify(answers)}`;
		const ran = await runStep(t, s, [[["report_step", { ...sent, summary: `${sent.summary}${swallowed}` }]]]);
		assert.deepEqual([ran.exit, ran.state?.refusals, ran.report], [0, 0, { step: s.name, ...aDraft({ answers }) }]);
	});
	it("a stop that ended up in the text of another field is kept", async (t) => {
		const summary = `too dear</summary>\n<parameter name="stop">${JSON.stringify(stop)}`;
		const ran = await runStep(t, makeStep(t, "execute"), [[["report_step", { status: "stop", summary }]], "a", "b", "c", "d"]);
		assert.deepEqual([ran.exit, ran.report?.status, ran.report?.stop], [0, "stop", { ...stop, in_spec: false }]);
	});

	it("a session that only talks fails after 3 reminders", async (t) => {
		const ran = await runStep(t, makeStep(t, "execute"), ["a", "b", "c", "d", "e"]);
		assert.deepEqual([ran.exit, ran.report?.status, ran.seen.length], [0, "failed", 4]);
	});

	it("an error brings no reminder, and the reopened session is still the step", async (t) => {
		const s = makeStep(t, "execute");
		const session_id = randomUUID();
		let ran = await runStep(t, s, [report({ commits: ["1234567"] }), { error: "invalid api key" }], {
			session_id, until: (now) => now.state?.ending === "error" && !now.state.busy,
		});
		assert.deepEqual([ran.exit, ran.report, ran.state?.reminders, ran.state?.error], [null, null, 0, "invalid api key"]);
		const { answered, at } = ran.state!;
		assert.ok(answered && answered < at, `the refused report was answered, the error is no answer: ${answered}, ${at}`);
		ran = await runStep(t, s, [report()], { session_id, role: null });
		assert.deepEqual([ran.exit, ran.report?.status, ran.state?.refusals], [0, "done", 1]);
	});

	it("an error is no answer of the model", async (t) => {
		const ran = await runStep(t, makeStep(t, "execute"), [{ error: "invalid api key" }], {
			until: (now) => now.state?.ending === "error" && !now.state.busy,
		});
		assert.deepEqual([ran.exit, ran.state?.error, ran.state?.answered], [null, "invalid api key", null]);
	});

	it("a live subagent keeps the guard quiet", async (t) => {
		const s = makeStep(t, "execute");
		const session_id = randomUUID();
		const status = { state: "running", pid: process.pid, sessionId: session_id };
		write(path.dirname(s.dir.root), { "subagents/async-subagent-runs/r1/status.json": JSON.stringify(status) });
		const ran = await runStep(t, s, ["waiting for it", "x"], { session_id, until: (now) => now.state?.ending === "completed" && !now.state.busy });
		assert.deepEqual([ran.exit, ran.report, ran.state?.reminders, ran.seen.length], [null, null, 0, 1]);
	});

	it("a step is not done before its subagents are", async (t) => {
		const s = makeStep(t, "execute");
		const session_id = randomUUID();
		const file = path.join(path.dirname(s.dir.root), "subagents/async-subagent-runs/r1/status.json");
		write(path.dirname(file), { "status.json": JSON.stringify({ state: "running", pid: process.pid, sessionId: session_id }) });
		const ran = await runStep(t, s, [report(), [bash(`echo '{"state":"complete"}' > '${file}'`)], report()], { session_id });
		assert.match(ran.seen[1], /^Refused \(1 of 5\)[\s\S]* r1\b/);
		assert.deepEqual([ran.exit, ran.report?.status, ran.state?.refusals, ran.seen.length], [0, "done", 1, 3]);
	});

	it("the owner can talk to a step that the engine ended without a report", async (t) => {
		const s = makeStep(t, "execute");
		s.run.plans[0].steps[0].ended = "2026-01-01T01:00:00Z";
		saveState(s.dir, s.run);
		let looks = 0;
		const ran = await runStep(t, s, ["it hung", "x"], { until: (now) => now.seen.length > 0 && ++looks > 20 }); // a second for a reminder to come
		assert.deepEqual([ran.exit, ran.report, ran.seen], [null, null, ["go"]]);
	});

	it("the owner can talk to a step that already reported, and its tools are not blocked", async (t) => {
		const s = makeStep(t, "execute");
		writeJson(s.dir.step(s.name).report, { step: s.name, ...aDraft() });
		s.run.plans[0].steps[0].ended = "2026-01-01T01:00:00Z";
		saveState(s.dir, s.run);
		const ran = await runStep(t, s, [[bash("echo reopened-ok")], "done"], { until: (now) => now.seen.length === 2 });
		assert.match(ran.seen[1], /reopened-ok/);
		assert.doesNotMatch(ran.seen[1], /This step has reported/);
		assert.equal(ran.state, null); // state.json was not written
	});

	it("what a step starts has no role", async (t) => {
		const ran = await runStep(t, makeStep(t, "execute"), [[bash("echo role=[$SPEC_RUNNER_ROLE]")], report()]);
		assert.match(ran.seen[1], /role=\[\]/);
	});

	it("an ordinary session has none of the tools", async (t) => {
		const ran = await runStep(t, makeStep(t, "execute"), [report(), "x"], { role: null, until: (now) => now.seen.length === 2 });
		assert.match(ran.seen[1], /report_step not found/);
		assert.deepEqual([ran.report, ran.state], [null, null]);
	});

	it("a question and the checks reach the model", async (t) => {
		const unit: Check = { name: "unit", source: "AGENTS.md", at: ["plan"], command: "echo broken; exit 1", paths: [], fresh: false, timeout_min: 1 };
		const s = makeStep(t, "execute", { setup: { checks: [unit] } });
		const file = s.dir.question("p1-execute-q1");
		const answer = () => {
			const question = readJson<QuestionFile>(file);
			if (question && question.answer === null) writeJson(file, { ...question, answer: "B" });
			return false;
		};
		const ran = await runStep(t, s, [[["ask_run", { question: "A or B?" }]], [["run_checks", {}]], report()], { until: answer });
		assert.equal(ran.seen[1], "B");
		assert.match(ran.seen[2], /^red: unit[\s\S]*broken/);
		assert.equal(ran.exit, 0);
	});

	/** A check step of plan 1 with this text, and the prompt that the host starts its session with. ruling: on the step before it. */
	const aCheckStep = (t: T, text: string, ruling?: string) => {
		const check: Check = { name: "look", source: "AGENTS.md", at: ["plan"], paths: [], prompt: text };
		const s = makeStep(t, "check", { setup: { checks: [check] } });
		const work: Launch = { do: "launch", step: s.name, kind: "check", plan: 1, round: 1, check: "look" };
		const [plan] = s.run.plans;
		const [step] = plan.steps;
		const report = { ...aDraft({ status: "stop" }), step: "before", stop: { words: "", evidence: "250", in_spec: true } };
		const steps = ruling ? [{ ...step, name: "before", report, ruling }, step] : [step];
		return { s, prompt: stepText({ ...s.run, plans: [{ ...plan, steps }] }, s.dir, work).prompt };
	};
	it("a check gets the skill that its prompt names, and a folder for its evidence", async (t) => {
		const skill = makeTmp(t);
		write(skill, { "SKILL.md": "---\nname: look\ndescription: Look at the app.\n---\nThe words of the skill.\n" });
		const { s, prompt } = aCheckStep(t, "/skill:look\nmore words");
		const shot = path.join(s.dir.step(s.name).evidence, "shot.txt");
		// A single value becomes a list, by the schema.
		const sent = { ...aDraft(), findings: [], not_checked: "the phone: none here", evidence: shot };
		const says: Say[] = [[bash(`echo seen > '${shot}'`)], [["report_step", sent]]];
		const ran = await runStep(t, s, says, { prompt, flags: ["--skill", skill] });
		assert.match(ran.seen[0], /The words of the skill\.[\s\S]*\n\nmore words$/);
		assert.deepEqual([ran.exit, ran.report?.not_checked, ran.report?.evidence], [0, ["the phone: none here"], [shot]]);
		assert.equal(fs.readFileSync(shot, "utf8"), "seen\n");
	});
	it("a check that is only a skill gets the skill's words also after a ruling", async (t) => {
		const skill = makeTmp(t);
		write(skill, { "SKILL.md": "---\nname: look\ndescription: Look at the app.\n---\nThe words of the skill.\n" });
		const { s, prompt } = aCheckStep(t, "/skill:look", "250 is fine.");
		const ran = await runStep(t, s, [report({ findings: [] })], { prompt, flags: ["--skill", skill] });
		assert.match(ran.seen[0], /The words of the skill\.[\s\S]*\n\nThe step before you, `before`, stopped: 250\nThe owner ruled on that: 250 is fine\.\nGo on/);
		assert.equal(ran.exit, 0);
	});
	it("a check's text that begins with a dash is a message to Pi", async (t) => {
		const { s, prompt } = aCheckStep(t, "- open the app");
		const ran = await runStep(t, s, [report({ findings: [] })], { prompt });
		assert.deepEqual([ran.exit, ran.seen[0].trim()], [0, "- open the app"]);
	});

	for (const [kind, drafted] of [
		["review", () => ({ findings: [{ text: "x", category: "correctness", blocking: true }], rechecked: [{ id: "F1", holds: true, why: "" }] })],
		["fix", () => ({ answers: [{ id: "F1", result: "rejected", detail: "holds not" }] })],
		["repair", () => ({ answers: [{ id: "F1", result: "rejected", detail: "holds not" }] })],
		["redfix", () => ({ answers: [{ id: "F1", result: "rejected", detail: "holds not" }] })], // of a run from before
		["audit", (s) => ({ audit_file: path.join(s.dir.step("audit1").root, "audit.md"), gaps: ["g"] })],
		["plan", (s) => ({ plan_path: path.join(s.repo, "docs/p.md"), recommended_executor: "executing-plans", recommended_executor_reason: "small" })],
		["check", () => ({ findings: [{ text: "x", category: "correctness", blocking: true }], not_checked: ["the phone: none here"] })],
	] as ["review" | "fix" | "repair" | "redfix" | "audit" | "plan" | "check", (s: ReturnType<typeof makeStep>) => Partial<Draft>][])
		it(`each kind can send what the engine takes: ${kind}`, async (t) => {
			const fixed: Finding = { ...F1, answer: { result: "fixed", detail: "x", by: "p1-fix1" } };
			const s = makeStep(t, kind, { findings: ["fix", "repair", "redfix"].includes(kind) ? [F1] : kind === "review" ? [fixed] : [] });
			if (kind === "audit") write(s.dir.step("audit1").root, { "audit.md": "x" });
			if (kind === "plan") write(s.repo, { "docs/p.md": "x" });
			const x = drafted(s);
			const ran = await runStep(t, s, [report(x)]);
			assert.deepEqual([ran.exit, ran.report], [0, { step: s.name, ...aDraft(x), ...(kind === "review" && { head: s.commit }) }]);
		});
});
