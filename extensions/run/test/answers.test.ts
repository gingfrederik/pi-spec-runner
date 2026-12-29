import assert from "node:assert/strict";
import { test } from "node:test";
import { answerProblems, noteProblems, setupPatchProblems } from "../core/answers.ts";
import { newCheck } from "../core/checks.ts";
import { addProblem } from "../core/problems.ts";
import type { Answer, SetupPatch } from "../core/protocol.ts";
import type { Problem } from "../core/state.ts";
import { inSpec } from "../core/stop.ts";
import { draft, Host } from "./host.ts";

const SPEC = "# Demo\n\n- **Stop and report** when the frame\n  takes longer than 50 ms.\n\n> 若基準測試\n> 失敗,停止並回報。\n";
const at = (lanes: number | null) => {
	const h = new Host({ lanes, plans: [draft("a"), draft("b"), draft("c", { depends_on: [2] })] });
	h.go();
	return h;
};

test("stop words are found across line breaks, list and quote marks, emphasis, punctuation and case", () => {
	for (const words of ["Stop and report when the frame takes longer than 50 ms", "“stop and report when the frame”", "若基準測試失敗，停止並回報"])
		assert.equal(inSpec(words, SPEC), true, words);
	for (const words of ["", " ** ", "Stop when tests are red", "longer than 60 ms"]) assert.equal(inSpec(words, SPEC), false, words);
});

test("a number and a comparison are part of the stop words, and a few letters are not enough", () => {
	const spec = "- Stop when the scroll test shows fps\n  < 30 after 5.0 s, or 1,000 frames.\n\n> Stop when it takes\n> 5-10 s.\n\n失敗則停止,啟動時間 ≧ 50 ms 也停止。\n";
	const found = ["scroll test shows fps < 30 after 5.0 s", "shows **fps <30** after 5.0 s, or 1,000 frames", "stop when it takes 5-10 s", "失敗則停止", "啟動時間≧50 ms"];
	for (const words of found) assert.equal(inSpec(words, spec), true, words);
	const other = ["scroll test shows fps > 30 after 5.0 s", "scroll test shows fps 30", "shows fps < 30 after 50 s", "stop when it takes 510 s", "啟動時間 50 ms"];
	for (const words of other) assert.equal(inSpec(words, spec), false, words);
	for (const words of ["stop", "top", "5", "fps < 30", "停止"]) assert.equal(inSpec(words, spec), false, words);
});

test("a number that is cut off, or loses its minus sign, is not the spec's number", () => {
	const spec = "1. Stop when fps < 30\n2. Stop at a latency over 200.5 ms, or 1,000 errors.\n3. Stop below -5 degrees, or in phase-2.\n\n溫度低於-5度就停止並回報。\n";
	const found = [
		"Stop when fps < 30", "Stop when fps < 30. 2. Stop at a latency", "2. Stop at a latency over 200.5", "200.5 ms, or 1,000 errors",
		"Stop below -5 degrees", "stop below **−5** degrees", "-5 degrees, or in phase 2", "or 1,000 errors. 3. Stop below", "溫度低於 -5 度就停止",
	];
	for (const words of found) assert.equal(inSpec(words, spec), true, words);
	const other = [
		"Stop when fps < 3", "Stop at a latency over 200", "Stop at a latency over 20", "5 ms, or 1,000 errors", "000 errors. 3. Stop below",
		"200.5 ms, or 1", "Stop below 5 degrees", "5 degrees, or in phase-2", "溫度低於5度就停止",
	];
	for (const words of other) assert.equal(inSpec(words, spec), false, words);
	assert.equal(inSpec("Stop when fps < 3", `${spec}Stop when fps < 3.`), true);
});

test("an unequal sign is not an equal sign", () => {
	const spec = "Stop when the count != 10 rows. Stop when the exit code !== 0 twice. Stop when the total ≠ 5 files.\n";
	const found = ["when the count != 10 rows", "when the count ≠ 10 rows", "when the exit code !== 0 twice", "when the total != 5 files"];
	for (const words of found) assert.equal(inSpec(words, spec), true, words);
	const other = ["when the count = 10 rows", "when the count 10 rows", "when the exit code == 0 twice", "when the total = 5 files"];
	for (const words of other) assert.equal(inSpec(words, spec), false, words);
	assert.equal(inSpec("when the count != 10 rows", "Stop when the count = 10 rows"), false);
});

test("a line that starts with `>` is quoted, unless a sentence goes on there with \"greater than\"", () => {
	const spec = [
		"# Demo", "", "Stop when the p95 latency is", "> 200 ms after the change.", "",
		"- Stop when the bundle is", "  > the budget of 5 MB.", "",
		"> Stop when the first start", "> takes 5 s or more.", "",
		"## Memory", "> Stop when it needs", "> 300 MB.",
	];
	const found = [
		"Stop when the p95 latency is > 200 ms after the change", "p95 latency is\n> 200 ms after", "when the bundle is > the budget",
		"stop when the first start takes 5 s", "> Stop when the first start\n> takes 5 s", "the first start\n> takes 5 s or more",
		"Memory: stop when it needs 300 MB",
	];
	const other = ["the p95 latency is 200 ms after the change", "the p95 latency is < 200 ms", "the bundle is the budget of 5 MB", "stop when it needs > 300 MB"];
	for (const end of ["\n", "\r\n"]) {
		for (const words of found) assert.equal(inSpec(words, spec.join(end)), true, words);
		for (const words of other) assert.equal(inSpec(words, spec.join(end)), false, words);
	}
});

test("a revision may quote a stop point from the middle of a quote", () => {
	const h = new Host({ plans: [draft("a"), draft("b", { stop_point: "若基準測試失敗,停止並回報" }), draft("c")] });
	h.go();
	const changes = [{ n: 2, stop_point: null, carry: [] }, { n: 3, stop_point: "若基準測試\n> 失敗,停止並回報", carry: [] }];
	assert.deepEqual(answerProblems(h.state, { kind: "revise", plan: 1 }, { kind: "revise", changes, choices: [] }, SPEC), []);
});

test("a split is accepted, or answered with what to change", () => {
	const split = (h: Host, plans: any[]) => answerProblems(h.state, { kind: "split" }, { kind: "split", plans, choices: [] }, SPEC).join("\n");
	const h = at(1);
	assert.equal(split(h, [draft("a"), draft("b-2", { depends_on: [1], stop_point: "takes longer than 50 ms" })]), "");
	const cases: [any[], RegExp][] = [
		[[], /at least one plan/],
		[[draft("A b")], /slug/],
		[[draft("a"), draft("a")], /slug/],
		[[draft("a", { scope: " " })], /no scope/],
		[[draft("a", { depends_on: [2] })], /plan 2, which does not exist/],
		[[draft("a", { depends_on: [1] })], /plans 1 wait for each other/],
		[[draft("a", { depends_on: [2] }), draft("b", { depends_on: [1] })], /plans 1, 2 wait for each other/],
		[[draft("a", { stop_point: "when it feels slow" })], /not in the spec/],
	];
	for (const [plans, want] of cases) assert.match(split(h, plans), want);
	assert.match(split(at(null), [draft("a")]), /needs paths/);
	assert.match(split(at(2), [draft("a")]), /needs paths/);
});

test("a stop point too short to tell is accepted with the words next to it, and the answer says so", () => {
	const { state } = at(1);
	const split = (stop_point: string) =>
		answerProblems(state, { kind: "split" }, { kind: "split", plans: [draft("a", { stop_point })], choices: [] }, "# Stop\n\nThen the tests. **Stop on red.** Go on when green.\n").join("\n");
	assert.match(split("Stop on red"), /too short to tell.*add the words next to it/);
	assert.match(split("Stop"), /too short to tell/);
	assert.equal(split("Stop on red. Go on when green."), "");
});

test("with two lanes a path that would overlap nothing is refused, in a split and in a revision", () => {
	const h = at(2);
	const split = (path: string) => answerProblems(h.state, { kind: "split" }, { kind: "split", plans: [draft("a", { paths: ["docs", path] })], choices: [] }, SPEC).join("\n");
	for (const path of ["src/**", "src/*.ts", "src/{a,b}", "/r/src", "src//a", "../a", "src/../a", "src/./a", " src"]) assert.match(split(path), /cannot be compared/, path);
	for (const path of [".", "./src/a", "src/a/", "app/[id]", ".github", "src/a..b", "src/.env"]) assert.equal(split(path), "", path);
	const changes = [{ n: 3, paths: ["src/**"], carry: [] }];
	assert.match(answerProblems(h.state, { kind: "revise", plan: 1 }, { kind: "revise", changes, choices: [] }, SPEC).join(), /"src\/\*\*" of plan 3 cannot be compared/);
	assert.match(answerProblems(at(null).state, { kind: "split" }, { kind: "split", plans: [draft("a", { paths: ["src/**"] })], choices: [] }, SPEC).join(), /cannot be compared/);
	assert.deepEqual(answerProblems(at(1).state, { kind: "split" }, { kind: "split", plans: [draft("a", { paths: ["src/**"] })], choices: [] }, SPEC), []);
});

test("a revision changes pending plans only, and never makes one wait for a plan that will not merge", () => {
	const h = at(1);
	h.report("p1-plan", { status: "blocked" });
	const revise = (changes: any[]) => answerProblems(h.state, { kind: "revise", plan: 1 }, { kind: "revise", changes, choices: [] }, SPEC).join("\n");
	assert.equal(revise([{ n: 3, scope: "less", carry: [] }]), "");
	assert.match(revise([{ n: 2, carry: [] }]), /plan 2 is running/);
	assert.match(revise([{ n: 9, carry: [] }]), /plan 9 is unknown/);
	assert.match(revise([{ n: 3, depends_on: [1], carry: [] }]), /which is blocked and will never merge/);
	assert.match(revise([{ n: 3, depends_on: [3], carry: [] }]), /wait for each other/);
});

test("a revision may move a stop point to another pending plan, but not drop it", () => {
	const stop_point = "Stop and report when the frame takes longer than 50 ms";
	const h = new Host({ plans: [draft("a"), draft("b", { stop_point }), draft("c")] });
	h.go();
	const revise = (changes: any[]) => answerProblems(h.state, { kind: "revise", plan: 1 }, { kind: "revise", changes, choices: [] }, SPEC).join("\n");
	const lost = /stop point of plan 2 would be lost/;
	assert.match(revise([{ n: 2, stop_point: null, carry: [] }]), lost);
	assert.match(revise([{ n: 2, stop_point: "若基準測試失敗,停止並回報", carry: [] }]), lost);
	assert.match(revise([{ n: 2, stop_point: null, carry: [] }, { n: 3, stop_point: "takes longer than 50 ms", carry: [] }]), lost);
	assert.equal(revise([{ n: 2, stop_point: null, carry: [] }, { n: 3, stop_point: `**${stop_point}.**`, carry: [] }]), "");
	assert.equal(revise([{ n: 2, scope: "less", carry: [] }, { n: 3, scope: "more", carry: [] }]), "");
});

test("a bad setup is answered with what to change", () => {
	const h = new Host({ plans: [draft("a")] });
	const good = h.answerDefault({ kind: "setup" }) as any;
	const setup = (x: object) => answerProblems(h.state, { kind: "setup" }, { ...good, setup: { ...good.setup, ...x } }, SPEC).join("\n");
	const [check] = good.setup.checks;
	assert.equal(setup({}), "");
	assert.equal(setup({ checks: [] }), "");
	assert.match(setup({ checks: [check, check] }), /unique/);
	assert.match(setup({ checks: [{ ...check, command: "" }] }), /no command/);
	assert.match(setup({ checks: [{ ...check, source: "" }] }), /no source/);
	assert.match(setup({ checks: [{ ...check, timeout_min: 0 }] }), /timeout/);
	assert.match(setup({ checks: [{ ...check, at: [] }] }), /at/);
	assert.match(setup({ lane_env: [] }), /^lane_env needs one object per lane/);
	assert.equal(setup({ lane_env: [{ PORT: "3001" }] }), "");
	assert.equal(setup({ lane_env: [{ PORT: "3001" }], max_lanes: 1 }), "");
	assert.match(setup({ lane_env: [{ PORT: "3001" }], max_lanes: 2 }), /max_lanes.*lane_env/);
	assert.equal(setup({ lane_env: [{ PORT: "3001" }, { PORT: "3002" }, { PORT: "3003" }] }), "");
	assert.equal(setup({ lane_env: [{}], max_lanes: null }), "");
	assert.equal(setup({ lane_env: [{}], max_lanes: 1 }), "");
	assert.equal(setup({ lane_env: [{}], max_lanes: 4 }), "");
	assert.equal(setup({ lane_env: [{}, {}, {}], max_lanes: 2 }), "");
	for (const max_lanes of [0, -1, 1.5, Number.NaN]) assert.match(setup({ max_lanes }), /max_lanes/);
	assert.match(setup({ lane_env: [{}, {}], max_lanes: 3 }), /max_lanes.*lane_env/);
	for (const bad of [{ env: { "MY-VAR": "1" } }, { env: { "": "1" } }, { env: { "1A": "1" } }, { lane_env: [{}, { "A B": "1" }] }])
		assert.match(setup(bad), /^The variable name ".*" cannot be exported: use letters, digits and _, and no digit first\.$/);
	assert.equal(setup({ env: { _A1: "1" }, lane_env: [{}, { PORT: "2" }] }), "");
});

test("a change of the setup is refused with what to change", () => {
	const { state } = at(2);
	const patch = (setup: SetupPatch, s = state) => setupPatchProblems(s, setup).join("\n");
	const look = { name: "look", source: "AGENTS.md" };
	const good: SetupPatch = { install_command: null, env: { A: "1", OLD: null }, checks: [{ ...look, command: "sh look.sh" }], max_lanes: 2, pi_flags: [] };
	assert.equal(patch(good), "");
	assert.equal(patch({ max_lanes: null }), "");
	assert.equal(patch({ checks: [{ ...look, command: "npm test", prompt: "/skill:look" }] }), "Check look has a command and a prompt: give it only one of them.");
	assert.equal(patch({ checks: [{ ...look, command: "a" }, { ...look, command: "b" }] }), "Check names must be unique.");
	assert.equal(patch({ max_lanes: 3 }), "max_lanes (3) cannot exceed the number of lane_env entries (2).");
	assert.equal(patch({ max_lanes: 0 }), "max_lanes must be a positive integer, or null for unlimited.");
	assert.equal(patch({ env: { "MY-VAR": "1" } }), 'The variable name "MY-VAR" cannot be exported: use letters, digits and _, and no digit first.');

	const h = new Host({ plans: [draft("a")] });
	assert.match(patch(good, h.state), /^There is no setup yet/);
	h.perform(h.decide()[0]); // the setup
	h.send({ type: "intended", work: { do: "baseline" }, session_id: null });
	assert.equal(patch({ install_command: "npm i" }, h.state), "The baseline runs with the setup as it was. Send the change again when it has ended.");
	h.work({ do: "baseline" });
	assert.equal(patch({ install_command: "npm i" }, h.state), "");
});

test("A change of the setup needs its reason", () => {
	const { state } = at(1);
	const note = (notes: string[], setup: SetupPatch) => noteProblems(state, { notes, changes: [], setup }, SPEC);
	const needs = "A change of the setup needs its reason: say in a note what the owner decided.";
	const setup: SetupPatch = { install_command: "npm i" };
	assert.deepEqual(note([], setup), [needs]);
	assert.equal(note([" "], setup).at(-1), needs); // not only that the blank one can be left out
	assert.deepEqual(note(["Use npm."], setup), []);
	assert.deepEqual(note(["No cap."], { max_lanes: 0 }), ["max_lanes must be a positive integer, or null for unlimited."]);
	assert.deepEqual(note([], { env: {}, checks: [] }), ["There is nothing to record: give a note, a change of a plan, or a change of the setup."]);
});

test("a setup that an answer would not apply is refused, and one that it applies is looked at", () => {
	const s = structuredClone(at(1).state);
	const refused = ({ id }: Problem, answer: Omit<Extract<Answer, { kind: "problem" }>, "kind" | "why">) =>
		answerProblems(s, { kind: "problem", id }, { kind: "problem", why: "w", ...answer }, SPEC);
	const setup: SetupPatch = { install_command: "npm i" };
	const checks = addProblem(s, { plan: 1, kind: "checks", step: null, what: "red before its merge: test" }, s.started);
	const baseline = addProblem(s, { plan: null, kind: "baseline", step: null, what: "red in the baseline: test" }, s.started);
	const notApplied = (what: string) => `setup is not applied with \`${what}\`: it changes the setup before the failed work is done again. Leave it out`;
	for (const what of ["halt", "drop"] as const) assert.deepEqual(refused(checks, { do: what, setup }), [`${notApplied(what)}, or answer \`again\`.`]);
	assert.deepEqual(refused(baseline, { do: "accept", setup }), [`${notApplied("accept")}, or answer \`again\`.`]);
	for (const nothing of [{}, { env: {} }, { env: {}, checks: [] }])
		for (const what of ["halt", "drop"] as const) assert.deepEqual(refused(checks, { do: what, setup: nothing }), []);
	assert.deepEqual(refused(baseline, { do: "accept", setup: { checks: [] } }), []);
	assert.equal(refused(checks, { do: "halt", setup: { pi_flags: [] } }).length, 1); // it would clear the flags
	assert.deepEqual(refused(checks, { do: "again", setup }), []);
	assert.deepEqual(refused(checks, { do: "repair", instructions: "Mend it.", setup }), []);
	assert.deepEqual(refused(checks, { do: "again", setup: { max_lanes: 0 } }), ["max_lanes must be a positive integer, or null for unlimited."]);
	assert.match(refused(checks, { do: "again", note: "PATH needs /opt/bin" }).join(), /What a command or a check needs, change with `setup`\.$/);

	for (let i = 0; i < 3; i++) addProblem(s, checks, s.started).resolution = { do: "again", why: "w", at: s.started };
	assert.deepEqual(refused(checks, { do: "halt", setup }), [`${notApplied("halt")}.`]); // it takes `again` no more
});

test("a check is a command or a prompt, and a blank one counts as left out", () => {
	const { state } = new Host({ plans: [draft("a")] });
	const problems = (x: object) => {
		const setup = { install_command: null, checks: [{ name: "look", source: "AGENTS.md", ...x }], env: {}, lane_env: [{}], pi_flags: [] };
		return answerProblems(state, { kind: "setup" }, { kind: "setup", setup, choices: [] }, SPEC).join("\n");
	};
	const cases: [object, RegExp][] = [
		[{ command: "npm test" }, /^$/],
		[{ prompt: "/skill:look" }, /^$/],
		[{ command: " ", prompt: "/skill:look", timeout_min: 0 }, /^$/], // the limit is a command's
		[{ command: "npm test", prompt: "" }, /^$/],
		[{ prompt: "/skill:look", at: ["plan", "end"] }, /^$/],
		[{ prompt: "/skill:look", at: [] }, /at of check look is empty/],
		[{}, /Check look has no command and no prompt/],
		[{ command: "", prompt: "\n" }, /Check look has no command and no prompt/],
		[{ command: "npm test", prompt: "/skill:look" }, /Check look has a command and a prompt/],
	];
	for (const [x, want] of cases) assert.match(problems(x), want, JSON.stringify(x));
});

test("a check gets its defaults", () => {
	const asked = { name: "look", source: "AGENTS.md" };
	assert.deepEqual(newCheck({ ...asked, command: "npm test", prompt: " " }), {
		...asked, at: ["plan"], paths: [], command: "npm test", fresh: false, timeout_min: 60,
	});
	assert.deepEqual(newCheck({ ...asked, command: "", prompt: "/skill:look", fresh: true, timeout_min: 5 }), {
		...asked, at: ["plan"], paths: [], prompt: "/skill:look",
	});
	const given = { ...asked, at: ["end" as const], paths: ["src"], command: "npm test", fresh: true, timeout_min: 5 };
	assert.deepEqual(newCheck(given), given);
});

test("the wrong kind of answer and a blank text are refused", () => {
	const { state } = new Host({ plans: [draft("a")] });
	assert.match(answerProblems(state, { kind: "setup" }, { kind: "finish", opening: "x" }, SPEC).join(), /open decision is setup/);
	assert.equal(answerProblems(state, { kind: "finish" }, { kind: "finish", opening: " " }, SPEC).length, 1);
	const lines = (n: number) => answerProblems(state, { kind: "finish" }, { kind: "finish", opening: "x\n".repeat(n) }, SPEC).join();
	assert.equal(lines(5), "");
	assert.match(lines(6), /at most 5 lines/);
	assert.equal(answerProblems(state, { kind: "stop_check", plan: 1 }, { kind: "stop_check", met: false, evidence: "" }, SPEC).length, 1);
	assert.equal(answerProblems(state, { kind: "compare", plan: 1, run: 1, check: "t" }, { kind: "compare", new_reason: true, why: "" }, SPEC).length, 1);
	assert.equal(answerProblems(state, { kind: "answer", question: "q" }, { kind: "answer", text: "", choices: [] }, SPEC).length, 1);
});

test("the finish accounts for every item that the steps left to the owner", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish({ "p1-execute": { manual_checks: ["a", "b", "c"] } });
	const none = new Host({ plans: [draft("a")] }).state;
	const problems = (x: object, state = h.state) =>
		answerProblems(state, { kind: "finish" }, { kind: "finish", opening: "x", ...x }, SPEC).join("\n");
	const task = (from: number[], text = "Do it.") => ({ text, from });
	const drop = (item: number, why = "the run did it") => ({ item, why });
	const cases: [object, RegExp][] = [
		[{ owner_tasks: [task([1, 3])], no_tasks: [drop(2)] }, /^$/],
		[{ owner_tasks: [task([1, 2, 3])] }, /^$/],
		[{ owner_tasks: [], no_tasks: [drop(3), drop(1), drop(2)] }, /^$/],
		[{}, /^Not accounted for: 1, 2, 3\./],
		[{ owner_tasks: [], no_tasks: [] }, /^Not accounted for: 1, 2, 3\./],
		[{ owner_tasks: [task([1])], no_tasks: [drop(2)] }, /^Not accounted for: 3\./],
		[{ owner_tasks: [task([1, 2, 3, 4])], no_tasks: [drop(0)] }, /^There is no item 4, 0: they go from 1 to 3\.$/],
		[{ owner_tasks: [task([1, 2, 1]), task([3])] }, /^Named more than once: 1\./],
		[{ owner_tasks: [task([1, 2]), task([2, 3])] }, /^Named more than once: 2\./],
		[{ owner_tasks: [task([1, 2, 3])], no_tasks: [drop(3)] }, /^Named more than once: 3\./],
		[{ owner_tasks: [task([1, 2], " "), task([3])] }, /^The owner task for 1, 2 has no text/],
		[{ owner_tasks: [task([1, 2, 3]), task([])] }, /^The owner task "Do it\." names no item/],
		[{ owner_tasks: [task([1, 2])], no_tasks: [drop(3, "")] }, /^Item 3 in no_tasks has no reason/],
	];
	for (const [x, want] of cases) assert.match(problems(x), want, JSON.stringify(x));
	for (const x of [{}, { owner_tasks: [], no_tasks: [] }]) assert.equal(problems(x, none), "");
	assert.match(problems({ no_tasks: [drop(1)] }, none), /^There is no item 1: the steps left nothing to the owner\. Leave out/);
});

test("the finish validates key_choices against recorded choices and step decisions", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	h.send({ type: "noted", notes: [], changes: [], choices: [{ choice: "SQLite", reason: "small", alternatives: [] }] });
	h.finish({ "p1-execute": { decisions: ["renamed err"] } });
	const none = new Host({ plans: [draft("a")] }).state;
	const problems = (x: object, state = h.state) =>
		answerProblems(state, { kind: "finish" }, { kind: "finish", opening: "x", ...x }, SPEC).join("\n");
	const key = (from: number[], choice = "Use SQLite", reason = "small") => ({ choice, reason, from });
	const cases: [object, RegExp][] = [
		[{ key_choices: [key([1])] }, /^$/],
		[{ key_choices: [key([1, 2])] }, /^$/],
		[{ key_choices: [] }, /^$/],
		[{}, /^key_choices is missing/],
		[{ key_choices: [key([1], " ")] }, /^A key choice has no text/],
		[{ key_choices: [key([1], "SQLite", " ")] }, /^The key choice "SQLite" has no reason/],
		[{ key_choices: [key([])] }, /^The key choice "Use SQLite" names no item/],
		[{ key_choices: [key([1, 3, 0])] }, /^There is no choice item 3, 0: they go from 1 to 2\.$/],
	];
	for (const [x, want] of cases) assert.match(problems(x), want, JSON.stringify(x));
	for (const x of [{}, { key_choices: [] }]) assert.equal(problems(x, none), "");
	assert.match(problems({ key_choices: [key([1])] }, none), /^There are no recorded choices/);
});
