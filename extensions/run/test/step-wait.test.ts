import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Check } from "../core/state.ts";
import { runChecks } from "../io/checks.ts";
import { readJson, saveState, writeJson } from "../io/dir.ts";
import { StepSession } from "../step/session.ts";
import { ask, Checks, checksText, type QuestionFile, waitLimit } from "../step/wait.ts";
import { makeStep, makeTmp, type T } from "./repo.ts";

const check = (name: string, command: string, x: Partial<Check> = {}): Check => ({ name, source: "AGENTS.md", at: ["plan"], command, paths: [], fresh: false, timeout_min: 1, ...x });
const setUp = (t: T, checks: Check[] = []) => {
	const s = makeStep(t, "execute", { setup: { checks } });
	return { ...s, step: new StepSession(s.dir.root, s.name, { session_id: "s1", session_file: null }) };
};

test("the longest wait", () => {
	assert.deepEqual(["antigravity-acp", "anthropic", undefined].map(waitLimit), [150_000, 2_700_000, 2_700_000]);
});
test("a question waits for its answer, over several calls", async (t) => {
	const { step, dir } = setUp(t);
	assert.equal(await ask(step, "A or B?", 5, undefined, 1), null);
	const file = dir.question("p1-execute-q1");
	const { asked, ...rest } = readJson<QuestionFile>(file)!;
	assert.deepEqual(rest, { id: "p1-execute-q1", step: "p1-execute", text: "A or B?", answer: null });
	const waiting = ask(step, "A or B?", 5000, undefined, 1);
	writeJson(file, { ...rest, asked, answer: "B" });
	assert.equal(await waiting, "B");
	assert.equal(await ask(step, "A or B?", 0), "B");
	assert.equal(await ask(step, "C?", 0), null);
	assert.deepEqual(fs.readdirSync(dir.questions).sort(), ["p1-execute-q1.json", "p1-execute-q2.json"]);
});
test("a torn question file of the same step does not stop the next question", async (t) => {
	const { step, dir } = setUp(t);
	fs.mkdirSync(dir.questions, { recursive: true });
	fs.writeFileSync(dir.question("p1-execute-q1"), "");
	const waiting = ask(step, "A?", 5000, undefined, 1);
	const file = dir.question("p1-execute-q2");
	writeJson(file, { ...readJson<QuestionFile>(file)!, answer: "yes" });
	assert.equal(await waiting, "yes");
});
test("an aborted question ends at once and stays asked", async (t) => {
	const { step, dir } = setUp(t);
	const stop = new AbortController();
	const waiting = ask(step, "A?", 60_000, stop.signal);
	stop.abort();
	await assert.rejects(waiting);
	assert.ok(fs.existsSync(dir.question("p1-execute-q1")));
});
test("checks: what applies runs, and a name picks one", async (t) => {
	const { step } = setUp(t, [check("ok", "true"), check("bad", "echo no; exit 1"), check("web", "true", { paths: ["web"] })]);
	const checks = new Checks(step);
	const all = await checks.run(undefined, 30_000);
	assert.deepEqual([all.names, all.earlier, all.results?.map((r) => [r.check, r.ok])], [["ok", "bad", "web"], false, [["ok", true], ["bad", false]]]);
	assert.match(checksText(all), /^green: ok\nred: bad, log \/.*\.log\nno\n[\s\S]*not needed: web/);
	assert.deepEqual((await checks.run(["bad"], 30_000)).results?.map((r) => r.check), ["bad"]);
	await assert.rejects(checks.run(["lint"], 30_000), /lint[\s\S]*ok, bad, web/);
});
test("a green result of a step counts for the engine too", async (t) => {
	const ran = path.join(makeTmp(t), "ran");
	const s = setUp(t, [check("ok", `echo x >> ${ran}`)]);
	await new Checks(s.step).run(undefined, 30_000);
	const { worktree, env, base, run } = s.step.place();
	const [result] = await runChecks(run.setup!.checks, base, { dir: s.dir, worktree, env, put_back: true });
	assert.deepEqual([result.ok, fs.readFileSync(ran, "utf8")], [true, "x\n"]);
});
test("checks that outlive a call: the next one gets their results and says how old they are", async (t) => {
	const tmp = makeTmp(t);
	const { step } = setUp(t, [check("slow", `echo x >> ${tmp}/ran; until [ -e ${tmp}/go ]; do sleep 0.05; done`)]);
	const checks = new Checks(step);
	const first = await checks.run(undefined, 50);
	assert.deepEqual([first.results, checksText(first)], [null, "Still running: slow. Call run_checks again to go on waiting."]);
	fs.writeFileSync(`${tmp}/go`, "");
	const second = await checks.run(["slow"], 30_000);
	assert.deepEqual([second.results?.[0].ok, second.earlier, second.started], [true, true, first.started]);
	assert.match(checksText(second), /^Started .* by an earlier call: what you changed since then is not in these results\.\ngreen: slow/);
	assert.equal(fs.readFileSync(`${tmp}/ran`, "utf8"), "x\n");
	assert.equal((await checks.run(undefined, 30_000)).earlier, false);
});
test("a call that asks for other checks than the ones under way says that they did not run", async (t) => {
	const tmp = makeTmp(t);
	const { step } = setUp(t, [check("slow", `until [ -e ${tmp}/go ]; do sleep 0.05; done`), check("unit", "true"), check("web", "true", { paths: ["web"] })]);
	const checks = new Checks(step);
	await checks.run(["slow"], 50);
	await assert.rejects(checks.run(["lint"], 50), /lint[\s\S]*slow, unit, web/);
	const waiting = checksText(await checks.run(["slow", "unit"], 50));
	assert.equal(waiting, "Still running: slow. Call run_checks again to go on waiting.\nnot run: unit. The checks of an earlier call came first: call run_checks for the others when they have ended.");
	fs.writeFileSync(`${tmp}/go`, "");
	assert.match(checksText(await checks.run(undefined, 30_000)), /^Started .*\ngreen: slow\nnot run: unit, web\. The checks of an earlier call/);
	assert.equal(checksText(await checks.run(["unit"], 30_000)), "green: unit");
});
for (const how of ["the call is aborted", "the session ends"]) test(`checks end when ${how}`, async (t) => {
	const tmp = makeTmp(t);
	const { step } = setUp(t, [check("slow", `echo $$ > ${tmp}/pid; sleep 60`)]);
	const checks = new Checks(step);
	const call = new AbortController();
	const waiting = checks.run(undefined, 30_000, call.signal);
	waiting.catch(() => {});
	while (!fs.existsSync(`${tmp}/pid`) || !fs.readFileSync(`${tmp}/pid`, "utf8")) await new Promise((r) => setTimeout(r, 20));
	if (how === "the session ends") await checks.stop();
	else call.abort();
	await assert.rejects(waiting);
	const pid = Number(fs.readFileSync(`${tmp}/pid`, "utf8"));
	assert.throws(() => process.kill(pid, 0), /ESRCH/);
});
test("a check that a session does is not one of the step's", async (t) => {
	const look: Check = { name: "look", source: "AGENTS.md", at: ["plan"], paths: [], prompt: "/skill:look" };
	const { step } = setUp(t, [check("test", "true"), check("load", "false", { at: ["end"] }), look]);
	const checks = new Checks(step);
	assert.deepEqual((await checks.run(undefined, 30_000)).names, ["test"]);
	await assert.rejects(checks.run(["look"], 30_000), /^Error: `run_checks` does not run look: the run does that itself\./);
	await assert.rejects(checks.run(["test", "load"], 30_000), /`run_checks` does not run load: the run does that itself\./);
	await assert.rejects(checks.run(["lint"], 30_000), /There is no check lint\. `run_checks` runs: test\./);
});
test("a step of the merge into the main branch runs the commands for the end too: all of them can refuse the merge", async (t) => {
	const look: Check = { name: "look", source: "AGENTS.md", at: ["plan"], paths: [], prompt: "/skill:look" };
	const { dir, run, name } = makeStep(t, "audit", { setup: { checks: [check("test", "true"), check("load", "true", { at: ["end"] }), look] } });
	saveState(dir, { ...run, audits: [], deliveries: [{ d: 1, moved: true, conflict: null, steps: run.audits[0].steps, checks: null, result: null }] });
	const checks = new Checks(new StepSession(dir.root, name, { session_id: "s1", session_file: null }));
	assert.deepEqual((await checks.run(undefined, 30_000)).names, ["test", "load"]);
	await assert.rejects(checks.run(["look"], 30_000), /`run_checks` does not run look/);
});
test("a run without checks", async (t) => {
	assert.equal(checksText(await new Checks(setUp(t).step).run(undefined, 1000)), "This run has no command to run before a merge.");
});
test("ask emits minor step heartbeats while polling and refreshes state.json", async (t) => {
	const { step, dir } = setUp(t);
	const calls: [unknown, boolean | undefined][] = [];
	const orig = step.seen.bind(step);
	step.seen = (change, minor) => {
		calls.push([change, minor]);
		// Simulate MINOR_MS having elapsed so the real seen() writes fresh state.at to disk
		(step as unknown as { saved: number }).saved = 0;
		orig(change, minor);
	};
	const before = readJson<{ at: string }>(dir.step(step.name).state)!.at;
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(await ask(step, "waiting?", 25, undefined, 5), null);
	assert.ok(calls.length >= 2, `expected >= 2 heartbeats, got ${calls.length}`);
	assert.ok(calls.every(([change, minor]) => Object.keys(change as object).length === 0 && minor === true));
	const after = readJson<{ at: string }>(dir.step(step.name).state)!.at;
	assert.ok(Date.parse(after) > Date.parse(before));
});
test("ask keeps polling and returns the answer after a transient step.seen throw", async (t) => {
	const { step, dir } = setUp(t);
	const orig = step.seen.bind(step);
	let calls = 0;
	step.seen = (change, minor) => {
		calls++;
		if (calls === 1) throw new Error("transient disk error");
		orig(change, minor);
	};
	const waiting = ask(step, "still there?", 5000, undefined, 5);
	const file = dir.question("p1-execute-q1");
	setTimeout(() => writeJson(file, { ...readJson<QuestionFile>(file)!, answer: "yes" }), 15);
	assert.equal(await waiting, "yes");
	assert.ok(calls >= 2, `expected >= 2 heartbeat attempts, got ${calls}`);
});
test("Checks.run emits periodic heartbeats while waiting and clears the timer on finish, timeout, and abort", async (t) => {
	const tmp = makeTmp(t);
	const { step } = setUp(t, [check("slow", `until [ -e ${tmp}/go ]; do sleep 0.02; done`, { fresh: true })]);
	let beats = 0;
	const orig = step.seen.bind(step);
	let failNext = true;
	step.seen = (change, minor) => {
		beats++;
		assert.deepEqual([change, minor], [{}, true]);
		if (failNext) {
			failNext = false;
			throw new Error("transient disk error");
		}
		orig(change, minor);
	};
	const checks = new Checks(step, 15);
	t.after(() => checks.stop());

	// 1. Timeout path emits heartbeats and stops firing once run() returns null results:
	const timedOut = await checks.run(undefined, 200);
	assert.equal(timedOut.results, null);
	const afterTimeout = beats;
	assert.ok(afterTimeout >= 2, `expected >= 2 heartbeats during wait, got ${afterTimeout}`);
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(beats, afterTimeout, "heartbeat interval leaked after timeout");

	// 2. Completion path emits heartbeats and stops firing once results arrive:
	setTimeout(() => fs.writeFileSync(`${tmp}/go`, ""), 55);
	const done = await checks.run(undefined, 5000);
	assert.equal(done.results?.[0].ok, true);
	const afterDone = beats;
	assert.ok(afterDone > afterTimeout, "expected heartbeats while finishing");
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(beats, afterDone, "heartbeat interval leaked after completion");

	// 3. Abort path clears interval:
	fs.rmSync(`${tmp}/go`);
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 50);
	await assert.rejects(checks.run(undefined, 5000, ac.signal));
	const afterAbort = beats;
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(beats, afterAbort, "heartbeat interval leaked after abort");
});
