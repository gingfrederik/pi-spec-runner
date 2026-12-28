import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Finding, StepReport } from "../core/state.ts";
import { readJson, saveState, writeJson } from "../io/dir.ts";
import { StepSession, type StepState } from "../step/session.ts";
import { aDraft, commit, git, makeStep, makeTmp, write } from "./repo.ts";

const who = (session_id = "s1") => ({ session_id, session_file: `/x/${session_id}.jsonl` });
const open = (s: ReturnType<typeof makeStep>, id?: string) => new StepSession(s.dir.root, s.name, who(id));
const stored = (s: ReturnType<typeof makeStep>) => readJson<StepReport>(s.dir.step(s.name).report);
const saved = (s: ReturnType<typeof makeStep>) => readJson<StepState>(s.dir.step(s.name).state)!;
const wrongStop = aDraft({ status: "stop", stop: { words: "the moon is full tonight", evidence: "seen" } });

test("a good report is stored under the step's name", (t) => {
	const s = makeStep(t, "execute");
	const step = open(s);
	assert.deepEqual([step.reported, step.report(aDraft({ commits: [s.commit] })), step.reported], [false, null, true]);
	assert.deepEqual(stored(s), { step: "p1-execute", ...aDraft({ commits: [s.commit] }) });
});
test("a report names the step that wrote it, also when the model names another one", (t) => {
	const s = makeStep(t, "execute");
	const sent = { ...aDraft(), step: "p1" };
	assert.equal(open(s).report(sent), null);
	assert.equal(stored(s)?.step, "p1-execute");
});
test("what says nothing does not get into the lists of a report", (t) => {
	for (const x of [{}, { status: "stop", stop: { words: "the price is over 200 dollars", evidence: "250" } }] as const) {
		const s = makeStep(t, "execute");
		// Pi makes a list of a single value: "[]" arrives as ["[]"].
		const sent = aDraft({ ...x, commits: ["[]"], decisions: ["None", "Kept the old name, none of the callers changes."], manual_checks: ["[]", ""] });
		assert.equal(open(s).report(sent), null);
		assert.deepEqual([stored(s)?.commits, stored(s)?.decisions, stored(s)?.manual_checks], [[], ["Kept the old name, none of the callers changes."], []]);
	}
});
test("a review's report names the commit it reviewed", (t) => {
	const answered: Finding = {
		id: "F1", by: "p1-execute", text: "x", category: "correctness", blocking: true,
		answer: { result: "fixed", detail: "x", by: "p1-fix1" }, rechecked: null,
	};
	const s = makeStep(t, "review", { findings: [answered] });
	const step = open(s);
	const sent = { ...aDraft({ findings: [] }), head: "0000000" };
	assert.match(step.report(sent)!, /F1 without/);
	assert.equal(step.report({ ...sent, rechecked: [{ id: "F1", holds: true, why: "" }] }), null);
	assert.equal(stored(s)?.head, s.commit);
});
for (const kind of ["review", "audit", "check"] as const)
	test(`the owner commits while a step of kind ${kind} works: it is asked once, and the commit stays`, (t) => {
		const s = makeStep(t, kind);
		const step = open(s);
		const theirs = commit(s.repo, { "owner.txt": "mine" }, "the owner's");
		const sent = aDraft(kind === "audit" ? { audit_file: path.join(s.repo, "a.txt"), gaps: [] } : { findings: [] });
		assert.match(step.report(sent)!, new RegExp(`^Refused \\(1 of 5\\)[^]*\ncommit ${theirs} the owner's\n`));
		assert.equal(open(s).report(sent), null); // a reopened session knows that it was told
		assert.deepEqual([stored(s)?.status, git(s.repo, "rev-parse", "HEAD")], ["done", theirs]);
		// A review may not have read that commit, so the next round has to look at it.
		assert.equal(stored(s)?.head, kind === "review" ? s.commit : undefined);
	});
test("a step that takes back its own commit as told is not asked about it again, and the report says that it is taken back", (t) => {
	const s = makeStep(t, "review");
	const step = open(s);
	const theirs = commit(s.repo, { "owner.txt": "mine" }, "the owner's");
	const own = commit(s.repo, { "step.txt": "x" }, "the step's");
	assert.match(step.report(aDraft({ findings: [] }))!, new RegExp(`commit ${own} the step's\n`));
	git(s.repo, "revert", "--no-edit", own);
	assert.equal(step.report(aDraft())!.split("\n")[1].split(":")[0], "findings"); // refused for something else, it still knows
	assert.equal(step.report(aDraft({ findings: [] })), null);
	const back = git(s.repo, "log", "-1", "--format=commit %H %s");
	assert.deepEqual([stored(s)?.decisions, saved(s).refusals], [[
		`Changed in the worktree meanwhile, by the step's word not by it: commit ${theirs} the owner's`,
		`Committed in the worktree meanwhile and taken back: ${back}, commit ${own} the step's`,
	], 2]);
});
test("a refused stop does not make the step forget what it was told", (t) => {
	const s = makeStep(t, "review");
	const step = open(s);
	commit(s.repo, { "owner.txt": "mine" }, "the owner's");
	assert.match(step.report(aDraft({ findings: [] }))!, /the owner's/);
	assert.match(step.report(wrongStop)!, /not in the spec/);
	assert.equal(step.report(aDraft({ findings: [] })), null);
});
test("a stop of the spec is marked as one", (t) => {
	const s = makeStep(t, "execute");
	const stop = { words: "the price is over 200 dollars", evidence: "250" };
	assert.equal(open(s).report(aDraft({ status: "stop", stop })), null);
	assert.deepEqual(stored(s)?.stop, { ...stop, in_spec: true });
});
test("evidence is kept in the run's folder", (t) => {
	const s = makeStep(t, "check");
	const step = open(s);
	const folder = s.dir.step(s.name).evidence;
	assert.deepEqual(fs.readdirSync(folder), []); // it is there before the session writes into it
	const elsewhere = makeTmp(t);
	write(elsewhere, { "one/shot.png": "1", "two/shot.png": "2" });
	write(folder, { "kept.txt": "kept" });
	const [one, two, kept] = [path.join(elsewhere, "one/shot.png"), path.join(elsewhere, "two/shot.png"), path.join(folder, "kept.txt")];
	// a.txt: from the worktree.
	const evidence = [one, kept, two, "a.txt", one];
	assert.match(step.report(aDraft({ findings: [], evidence: [...evidence, "no.png"] }))!, /no file .*no\.png/);
	const locked = path.join(elsewhere, "locked.png");
	fs.writeFileSync(locked, "3");
	fs.chmodSync(locked, 0);
	assert.match(step.report(aDraft({ findings: [], evidence: [...evidence, locked] }))!, /locked\.png cannot be read/);
	assert.deepEqual(fs.readdirSync(folder), ["kept.txt"]); // nothing is copied for a report that does not hold
	assert.equal(step.report(aDraft({ findings: [], evidence })), null);
	const stored_at = ["shot.png", "kept.txt", "shot-2.png", "a.txt"].map((name) => path.join(folder, name));
	assert.deepEqual(stored(s)?.evidence, stored_at);
	assert.deepEqual(stored_at.map((file) => fs.readFileSync(file, "utf8")), ["1", "kept", "2", "a\n"]);
	assert.equal(fs.readdirSync(folder).length, 4);
});
test("the fifth bad report is stored as failed", (t) => {
	const s = makeStep(t, "review");
	const step = open(s);
	for (const n of [1, 2, 3, 4]) assert.match(step.report(aDraft())!, new RegExp(`^Refused \\(${n} of 5\\)[\\s\\S]*findings`));
	assert.equal(stored(s), null);
	assert.equal(step.report(aDraft()), null);
	assert.equal(stored(s)?.status, "failed");
	assert.match(stored(s)!.summary, /^Stored by spec-runner: [\s\S]*findings/);
});
test("three reminders, then a failed report", (t) => {
	const s = makeStep(t, "execute");
	const step = open(s);
	for (const n of [1, 2, 3]) assert.match(step.remind()!, new RegExp(`report_step[\\s\\S]*${n} of 3`));
	assert.equal(step.remind(), null);
	assert.deepEqual([stored(s)?.status, stored(s)?.stop], ["failed", undefined]);
});
for (const [name, rest] of [
	["refused five times", (s: StepSession) => { for (let i = 0; i < 4; i++) s.report(wrongStop); }],
	["then calls that break the schema", (s: StepSession) => { for (let i = 0; i < 4; i++) s.refuse("no summary"); }],
	["then silence", (s: StepSession) => { for (let i = 0; i < 4; i++) s.remind(); }],
] as const) test(`a refused stop goes to the orchestrator: ${name}`, (t) => {
	const s = makeStep(t, "execute");
	const step = open(s);
	assert.match(step.report(wrongStop)!, /not in the spec/);
	rest(step);
	assert.equal(stored(s)?.status, "stop");
	assert.deepEqual(stored(s)?.stop, { ...wrongStop.stop, in_spec: false });
});
test("a stop in a call that nothing could check goes to the orchestrator", (t) => {
	for (const [stop, kept] of [
		[{ words: "the moon is full tonight", evidence: "seen" }, { words: "the moon is full tonight", evidence: "seen", in_spec: false }],
		[{ words: "the price is over 200 dollars", evidence: "250" }, { words: "the price is over 200 dollars", evidence: "250", in_spec: true }],
		[{ evidence: "250" }, { words: "", evidence: "250", in_spec: false }],
		// Models write a nested object as a string, or its fields in another shape.
		['{"words":"the price is over 200 dollars","evidence":"250"}', { words: "the price is over 200 dollars", evidence: "250", in_spec: true }],
		['{"words":"the price is over 200 dollars","evid', { words: "", evidence: '{"words":"the price is over 200 dollars","evid', in_spec: false }],
		["it costs 250", { words: "", evidence: "it costs 250", in_spec: false }],
		["250", { words: "", evidence: "250", in_spec: false }],
		[{ words: "the price is over 200 dollars", evidence: 250 }, { words: "the price is over 200 dollars", evidence: "250", in_spec: true }],
		[{ words: "the price is over 200 dollars", evidence: ["a", "b"] }, { words: "the price is over 200 dollars", evidence: '["a","b"]', in_spec: true }],
		[[{ words: "x", evidence: "250" }], { words: "", evidence: '[{"words":"x","evidence":"250"}]', in_spec: false }],
	] as const) {
		const s = makeStep(t, "execute");
		const step = open(s);
		for (let i = 0; i < 5; i++) step.refuse("no commits", { status: "stop", stop });
		assert.deepEqual([stored(s)?.status, stored(s)?.stop], ["stop", kept], JSON.stringify(stop));
	}
});
test("a stop of the spec that the step may have dropped goes to the orchestrator", (t) => {
	const stop = { words: "the price is over 200 dollars", evidence: "250" };
	const sent = { status: "stop", stop };
	for (const [name, in_spec, rest] of [
		["then silence", false, (s: StepSession) => { for (let i = 0; i < 4; i++) s.remind(); }],
		["then other reports", false, (s: StepSession) => { for (let i = 0; i < 4; i++) s.refuse("no commits", { status: "done" }); }],
		["then a stop without evidence", false, (s: StepSession) => { for (let i = 0; i < 4; i++) s.refuse("no commits", { status: "stop" }); }],
		["and again after another report", true, (s: StepSession) => { for (const x of [{ status: "done" }, sent, { status: "done" }, sent]) s.refuse("no commits", x); }],
	] as const) {
		const s = makeStep(t, "execute");
		const step = open(s);
		step.refuse("no commits", sent);
		rest(step);
		assert.deepEqual([stored(s)?.status, stored(s)?.stop], ["stop", { ...stop, in_spec }], name);
	}
});
test("a stop in a call that Pi could not read goes to the orchestrator with the whole text", (t) => {
	for (const text of ['{"status": "stop", "stop": {"evidence": "it says "250""}}', '"{\\"status\\":\\"stop\\"}"', "{'status': 'stop'}", '{status:"stop"']) {
		const s = makeStep(t, "execute");
		const step = open(s);
		for (let i = 0; i < 5; i++) step.refuse("no JSON", text);
		assert.deepEqual([stored(s)?.status, stored(s)?.stop], ["stop", { words: "", evidence: text, in_spec: false }], text);
	}
	for (const text of ['{"status": "failed", "summary": "no "stop" here"}', '{"summary": "the status: stopped "now""}', "{"]) {
		const s = makeStep(t, "execute");
		const step = open(s);
		for (let i = 0; i < 5; i++) step.refuse("no JSON", text);
		assert.deepEqual([stored(s)?.status, stored(s)?.stop], ["failed", undefined], text);
	}
});
test("a call that nothing could check and that says no stop with evidence ends as failed", (t) => {
	for (const sent of [undefined, null, "stop", {}, { status: "stop" }, { status: "stop", stop: { words: "x", evidence: " " } },
		{ status: "stop", stop: { words: "x", evidence: null } }, { status: "stop", stop: " " }, { status: "stop", stop: "null" }, { status: "stop", stop: '{"words":"x"}' },
		{ status: "failed", stop: { words: "x", evidence: "250" } }]) {
		const s = makeStep(t, "execute");
		const step = open(s);
		for (let i = 0; i < 5; i++) step.refuse("no commits", sent);
		assert.deepEqual([stored(s)?.status, stored(s)?.stop], ["failed", undefined], JSON.stringify(sent));
	}
});
test("a stop is stored also when the spec cannot be read", (t) => {
	const s = makeStep(t, "execute");
	const step = open(s);
	fs.rmSync(s.dir.spec);
	for (let i = 0; i < 5; i++) step.refuse("no spec", wrongStop);
	assert.deepEqual(stored(s)?.stop, { ...wrongStop.stop, in_spec: false });
});
test("a stop without evidence is no stop", (t) => {
	for (const evidence of ["", "null", "N/A"]) {
		const s = makeStep(t, "execute");
		const step = open(s);
		for (let i = 0; i < 5; i++) step.report(aDraft({ status: "stop", stop: { words: "the price is over 200 dollars", evidence } }));
		assert.deepEqual([stored(s)?.status, stored(s)?.stop], ["failed", undefined], evidence);
	}
});
test("after a refused stop the step can still finish", (t) => {
	const s = makeStep(t, "execute");
	const step = open(s);
	step.report(wrongStop);
	assert.equal(step.report(aDraft()), null);
	assert.deepEqual([stored(s)?.status, stored(s)?.stop], ["done", undefined]);
});
test("a reopened session goes on with its counts, another one starts anew", (t) => {
	const s = makeStep(t, "review");
	const first = open(s);
	first.report(aDraft());
	first.remind();
	first.seen({ busy: true, tools: [{ id: "1", name: "bash", since: "x" }] });
	const { start } = first.state;
	commit(s.repo, { "by-review.txt": "x" });
	const again = open(s).state;
	assert.deepEqual([again.refusals, again.reminders, again.busy, again.tools, again.start], [1, 1, false, [], start]);
	const other = open(s, "s2").state;
	assert.deepEqual([other.refusals, other.reminders, other.session_file, other.start], [0, 0, "/x/s2.jsonl", start]);
});
test("a reopened session keeps when the model last answered, also from a state file that does not say", (t) => {
	const s = makeStep(t, "execute");
	assert.equal(open(s).state.answered, null);
	open(s).seen({ answered: "2026-01-01T00:00:00Z" });
	assert.equal(open(s).state.answered, "2026-01-01T00:00:00Z");
	assert.equal(open(s, "s2").state.answered, null);
	const { answered: _, ...older } = saved(s);
	writeJson(s.dir.step(s.name).state, older);
	assert.equal(open(s, "s2").state.answered, null);
	assert.equal(saved(s).answered, null);
});
test("a session is reopened also when its state file is no JSON", (t) => {
	const s = makeStep(t, "execute");
	open(s).refuse("bad");
	fs.writeFileSync(s.dir.step(s.name).state, "");
	const { state } = open(s);
	assert.deepEqual([state.refusals, state.start.head, saved(s)], [0, s.commit, state]);
});
test("a reopened session that only talks still says what was wrong with its last report", (t) => {
	const s = makeStep(t, "review");
	open(s).report(aDraft());
	const again = open(s);
	for (let i = 0; i < 4; i++) again.remind();
	assert.match(stored(s)!.summary, /^Stored by spec-runner: the session stopped[\s\S]*findings: list what you found/);
	const other = open(s, "s2");
	for (let i = 0; i < 4; i++) other.remind();
	assert.doesNotMatch(stored(s)!.summary, /findings/);
});
test("the state file has the last event, and streaming does not write it each time", (t) => {
	const s = makeStep(t, "execute");
	const step = open(s);
	step.seen({ busy: true });
	assert.equal(saved(s).busy, true);
	step.seen({ error: "x" }, true);
	assert.equal(saved(s).error, null);
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11_000 });
	step.seen({}, true);
	assert.deepEqual([saved(s).error, saved(s).at], ["x", new Date().toISOString()]);
});
test("a step works in its plan's worktree and lane, an audit in the integration worktree", (t) => {
	const s = makeStep(t, "execute", { lane: 1, setup: { env: { A: "1" }, lane_env: [{}, { B: "2" }] } });
	const { worktree, branch, env, base } = open(s).place();
	assert.deepEqual([worktree, branch, env, base], [s.repo, "demo-1-a", { A: "1", B: "2" }, "refs/heads/demo"]);
	const a = makeStep(t, "audit");
	const audit = open(a).place();
	assert.deepEqual([audit.worktree, audit.branch, audit.plan, audit.base], [a.run.integration_worktree, "demo", null, "refs/heads/main"]);
});
test("a step of the merge into the main branch compares with that branch", (t) => {
	const s = makeStep(t, "audit");
	const { audits: [{ steps }] } = s.run;
	const delivery = { d: 1, moved: true, conflict: null, steps, checks: null, result: null };
	saveState(s.dir, { ...s.run, audits: [], deliveries: [delivery] });
	const { worktree, branch, base } = open(s).place();
	assert.deepEqual([worktree, branch, base], [s.run.integration_worktree, "demo", "refs/heads/main"]);
});
for (const [kind, branch] of [["execute", "demo-1-a"], ["audit", "demo"]] as const) test(`a report is refused off the branch of the step: ${kind}`, (t) => {
	const s = makeStep(t, kind);
	const step = open(s);
	git(s.repo, "switch", "-q", "-c", "feature/x");
	assert.match(step.report(aDraft({ status: "blocked" }))!, new RegExp(`on feature/x, not on ${branch}`));
	git(s.repo, "switch", "-q", branch);
	assert.equal(step.report(aDraft({ status: "blocked" })), null);
});
test("a run or a step that is not there", (t) => {
	const s = makeStep(t, "execute");
	assert.throws(() => new StepSession(s.dir.root, "p9-plan", who()), /p9-plan/);
	assert.throws(() => new StepSession(makeTmp(t), "p1-plan", who()), /p1-plan/);
});

test("reopening an already-reported or ended step leaves state.json untouched, even after its worktree is gone", (t) => {
	for (const kind of ["reported", "givenUp"] as const) {
		const s = makeStep(t, "check");
		const first = open(s);
		if (kind === "reported") assert.equal(first.report(aDraft({ findings: [] })), null);
		else {
			s.run.plans[0].steps[0].ended = "2026-01-01T01:00:00Z";
			saveState(s.dir, s.run);
		}
		const before = fs.readFileSync(s.dir.step(s.name).state, "utf8");
		fs.rmSync(s.repo, { recursive: true, force: true }); // as after the plan merged
		const reopened = open(s, "s2");
		assert.deepEqual([reopened.reported, reopened.givenUp], [kind === "reported", kind === "givenUp"]);
		assert.equal(fs.readFileSync(s.dir.step(s.name).state, "utf8"), before);
		// Also works without state.json when the worktree is gone.
		fs.rmSync(s.dir.step(s.name).state);
		assert.doesNotThrow(() => open(s, "s3"));
		assert.equal(fs.existsSync(s.dir.step(s.name).state), false);
	}
});

test("StepSession.place uses Delivery.target as base for delivery steps", (t) => {
	const s = makeStep(t, "audit");
	const step = { ...s.run.audits[0].steps[0], name: "main1-check1", kind: "check" as const, check: "look" };
	const delivery = { d: 1, target: "release", moved: true, conflict: null, steps: [step], checks: null, result: null };
	saveState(s.dir, { ...s.run, audits: [], deliveries: [delivery] });
	assert.equal(new StepSession(s.dir.root, "main1-check1", who()).place().base, "refs/heads/release");
	saveState(s.dir, { ...s.run, audits: [], deliveries: [{ ...delivery, target: undefined }] });
	assert.equal(new StepSession(s.dir.root, "main1-check1", who()).place().base, "refs/heads/main");
});
