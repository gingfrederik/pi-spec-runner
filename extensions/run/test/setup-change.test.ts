/** The orchestrator changes the setup with its answer to a problem. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Answer, Decision, SetupPatch } from "../core/protocol.ts";
import { changeSetup, isEmptyPatch } from "../core/setup.ts";
import { draft, Host } from "./host.ts";

const check = (name: string, command = name) => ({ name, source: "AGENTS.md", command });
const failed = { status: "failed", summary: "no token" } as const;

/** Every problem waits for `resolve`. */
function held(opts: ConstructorParameters<typeof Host>[0]): Host {
	const h = new Host(opts);
	h.holdProblems();
	h.go();
	return h;
}

/** The names of the checks that a comparison is asked for from now on. */
function comparisons(h: Host): string[] {
	const names: string[] = [];
	const { answer } = h;
	h.answer = (d: Decision) => {
		if (d.kind === "compare") names.push(d.check);
		return answer(d);
	};
	return names;
}

test("before the first plan a change discards the baseline, and it runs again", () => {
	const h = held({ plans: [draft("a")], baselineRed: ["test"] });
	const setup: SetupPatch = { checks: [check("test", "npm test")] };
	assert.equal(h.resolve("again", { setup })[0], "baseline");
	const { at, ...resolution } = h.state.problems[0].resolution!;
	assert.deepEqual(resolution, { do: "again", why: "w" });
	assert.deepEqual(h.state.setup_changes, [{ at, problem: "P1", why: "w", patch: setup }]);
	assert.deepEqual(h.state.setup!.checks, [{ ...check("test", "npm test"), at: ["plan"], paths: [], fresh: false, timeout_min: 60 }]);
});

test("after the baseline a changed check has no baseline result, and an unchanged one keeps it", () => {
	const h = held({ plans: [draft("a")], checks: ["test", "lint"], baselineRed: ["test", "lint"] });
	h.resolve("accept");
	h.report("p1-plan", failed);
	assert.deepEqual(h.resolve("again", { setup: { checks: [check("test", "npm test"), check("lint")] } }), ["p1-plan-2"]);
	assert.deepEqual(h.state.baseline!.results.map((r) => r.check), ["lint"]);
	h.report("p1-plan-2");
	h.report("p1-execute");
	const compared = comparisons(h);
	h.red["p1 merge"] = ["test", "lint"];
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask compare p1", "ask problem"]);
	assert.deepEqual(compared, ["lint"]);
	assert.equal(h.state.problems.at(-1)!.what, "red before its merge: test\n- `test`: `npm test`, exit 1, log `p1 merge.log`");
});

test("a patch sets and deletes variables, replaces the install command and the flags, adds a check and removes none", () => {
	const h = new Host({ plans: [draft("a")], checks: ["test", "lint"], baselineRed: ["test"] });
	const { answer } = h;
	h.answer = (d) => {
		const usual = answer(d) as Extract<Answer, { kind: "setup" }>;
		return d.kind === "setup" ? { ...usual, setup: { ...usual.setup, env: { KEEP: "1", OLD: "1", MODE: "a" }, pi_flags: ["--old"] } } : usual;
	};
	h.holdProblems();
	h.go();
	const look = { name: "look", source: "AGENTS.md", prompt: "/skill:look" };
	h.resolve("again", {
		setup: {
			install_command: "pnpm i",
			env: { MODE: "b", NEW: "2", OLD: null, ABSENT: null },
			checks: [look, { ...check("test", "npm test"), timeout_min: 90 }],
			max_lanes: null,
			pi_flags: ["--new"],
		},
	});
	const always = { at: ["plan"], paths: [] };
	assert.deepEqual(h.state.setup, {
		install_command: "pnpm i",
		checks: [
			{ ...check("test", "npm test"), ...always, fresh: false, timeout_min: 90 },
			{ ...check("lint"), ...always, fresh: false, timeout_min: 60 },
			{ ...look, ...always },
		],
		env: { KEEP: "1", MODE: "b", NEW: "2" },
		lane_env: [{}],
		max_lanes: null,
		pi_flags: ["--new"],
	});
});

test("a cap below the lanes that run stops new plans and leaves the running ones", () => {
	const h = held({ lanes: 2, plans: ["a", "b", "c"].map((name) => draft(name, { paths: [name] })) });
	h.report("p1-plan", failed);
	assert.deepEqual(h.resolve("again", { setup: { max_lanes: 1 } }), ["p1-plan-2"]);
	assert.deepEqual(h.state.plans.map((p) => p.lane), [0, 1, null]);
	assert.deepEqual(h.report("p2-plan"), ["p2-execute"]);
	h.report("p1-plan-2");
	h.report("p1-execute");
	// Plan 1 leaves the lane under the cap, and plan 2 still runs in the one above it.
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "merge p1", "ask revise p1"]);
	assert.deepEqual(h.report("p2-execute"), ["p2-review1"]);
	const did = h.report("p2-review1");
	assert.ok(did.indexOf("start p3 lane 0") > did.indexOf("merge p2"), did.join(", "));
	assert.deepEqual(h.state.plans.map((p) => p.status), ["merged", "merged", "running"]);

	const other = held({ lanes: 2, plans: ["a", "b", "c"].map((name) => draft(name, { paths: [name] })) });
	other.report("p2-plan", failed);
	other.resolve("again", { setup: { max_lanes: 1 } });
	for (const step of ["p2-plan-2", "p2-execute"]) other.report(step);
	assert.deepEqual(other.report("p2-review1"), ["verify p2 merge", "merge p2", "ask revise p2"]); // plan 1 runs in the lane under the cap
	for (const step of ["p1-plan", "p1-execute"]) other.report(step);
	assert.ok(other.report("p1-review1").includes("start p3 lane 0"));
});

test("an empty patch changes and records nothing", () => {
	const h = held({ plans: [draft("a")], baselineRed: ["test"] });
	const s = structuredClone(h.state);
	changeSetup(s, {}, { problem: "P1", why: "w" }, h.now());
	assert.deepEqual(s, h.state);
	const { setup } = h.state;
	for (const nothing of [{}, { env: {} }, { env: {}, checks: [] }]) h.resolve("again", { setup: nothing });
	assert.deepEqual([h.state.setup, h.state.setup_changes], [setup, []]);
	assert.ok(!isEmptyPatch({ pi_flags: [] }) && !isEmptyPatch({ install_command: null }) && !isEmptyPatch({ max_lanes: null }));
});

/** Plan 1 is at its merge, which failed. Its check `test` is red as in the baseline, and that was compared. */
function mergeFailed(): Host {
	const h = held({ plans: [draft("a")], baselineRed: ["test"] });
	h.resolve("accept");
	h.report("p1-plan");
	h.report("p1-execute");
	h.red["p1 merge"] = ["test"];
	h.mergeFails[1] = "conflict";
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask compare p1", "merge p1", "ask problem"]);
	h.mergeFails = {};
	return h;
}

test("a red result that was compared does not stand for another command: the checks run again before the merge", () => {
	const green = mergeFailed();
	const npmTest = { checks: [check("test", "npm test")] };
	assert.deepEqual(green.resolve("again", { setup: npmTest }).slice(0, 2), ["verify p1 merge", "merge p1"]);
	const red = mergeFailed();
	red.red["p1 merge"] = ["test"];
	assert.deepEqual(red.resolve("again", { setup: npmTest }), ["verify p1 merge", "ask problem"]);
	assert.equal(red.state.problems.at(-1)!.what, "red before its merge: test\n- `test`: `npm test`, exit 1, log `p1 merge.log`");
});

/** The start of plan 1 failed, and that is asked. The checks of plan 2 were red as in the baseline, and nobody compared that yet. */
function comparisonWaits(checks: string[]): Host {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], checks, baselineRed: checks });
	h.holdProblems();
	h.go();
	h.startFails[1] = { reason: "install failed", leftover: false };
	h.red["p2 start"] = checks;
	h.resolve("accept");
	assert.deepEqual([h.next(), h.plan(2).check_runs[0].compared], [[], []]);
	h.startFails = {};
	return h;
}

test("a red result of another plan that waits for its comparison is not compared once its command is replaced: the checks run again", () => {
	const h = comparisonWaits(["test"]);
	h.red["p2 start"] = ["test"];
	const compared = comparisons(h);
	const did = h.resolve("again", { setup: { checks: [check("test", "npm test")] } });
	assert.ok(did.includes("p1-plan") && did.includes("verify p2 start"), did.join(", "));
	assert.deepEqual(compared, []);
	assert.deepEqual(h.state.problems.slice(2).map((p) => [p.plan, p.kind, p.what]), [
		[2, "checks", "red before its first step: test\n- `test`: `npm test`, exit 1, log `p2 start.log`"],
	]);
	const green = comparisonWaits(["test"]);
	assert.ok(green.resolve("again", { setup: { checks: [check("test", "npm test")] } }).includes("p2-plan"));
});

test("a check that gets another limit and keeps its command: what was compared stands, and what waits for it runs again", () => {
	const longer = { checks: [{ ...check("test"), timeout_min: 90 }] };
	assert.equal(mergeFailed().resolve("again", { setup: longer })[0], "merge p1");
	const h = comparisonWaits(["test"]);
	h.red["p2 start"] = ["test"];
	const compared = comparisons(h);
	assert.ok(h.resolve("again", { setup: longer }).includes("verify p2 start"));
	assert.deepEqual([compared, h.state.problems.slice(2).map((p) => [p.plan, p.kind])], [[], [[2, "checks"]]]);
});

test("an open comparison with a baseline result that goes is dropped, and an answer to it changes nothing", () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], checks: ["test", "lint"], baselineRed: ["test", "lint"] });
	h.alwaysRed["p2 start"] = ["test", "lint"];
	const { answer } = h;
	h.answer = (d) => (d.kind === "compare" ? "wait" : answer(d));
	h.go();
	const compare = { kind: "compare", plan: 2, run: 1, check: "test" } as const;
	assert.deepEqual(h.state.decision?.decision, compare);
	h.send({ type: "reported", step: "p1-plan", report: { step: "p1-plan", ...failed, commits: [], decisions: [], manual_checks: [], notes: "" } });
	const setup = { checks: [check("test", "npm test")] };
	h.send({ type: "decided", decision: { kind: "problem", id: "P2" }, answer: { kind: "problem", do: "again", why: "w", setup } });
	assert.equal(h.state.decision, null);
	const before = h.state;
	h.send({ type: "decided", decision: compare, answer: { kind: "compare", new_reason: false, why: "the same" } });
	assert.equal(h.state, before);
	// The checks run again. `lint` is compared then, and until that it is too early to say what is red.
	const did = h.go();
	assert.ok(did.indexOf("ask compare p2") > did.indexOf("verify p2 start"), did.join(", "));
	assert.equal(h.state.problems.length, 2);
	h.send({ type: "decided", decision: { ...compare, run: 2, check: "lint" }, answer: { kind: "compare", new_reason: false, why: "the same" } });
	assert.equal(h.state.problems[2].what, "red before its first step: test\n- `test`: `npm test`, exit 1, log `p2 start.log`");
});

test("a result of the command before does not let a plan merge, also when the setup changed while it ran", () => {
	const plans = [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })];
	for (const red of [[], ["test"]]) {
		const h = held({ lanes: 2, plans });
		h.report("p2-plan");
		h.report("p2-execute");
		const go = h.go.bind(h);
		h.go = () => []; // the test does each work itself
		h.report("p2-review1");
		h.send({ type: "intended", work: { do: "verify", plan: 2, stage: "merge" }, session_id: null });
		h.red["p2 merge"] = red;
		const results = h.results("p2 merge");
		h.report("p1-plan", failed);
		h.perform(h.decide()[0]); // the problem is asked
		h.resolve("again", { setup: { checks: [check("test", "npm test")] } });
		h.send({ type: "checked", plan: 2, results, prompts: [] });
		assert.equal(h.state.problems.length, 1);
		assert.ok(h.next().includes("verify p2 merge") && !h.next().includes("merge p2"), h.next().join(", "));
		go();
		assert.deepEqual([h.plan(2).status, h.plan(2).check_runs.slice(1).map((r) => r.results[0].command)], ["merged", ["test", "npm test"]]);
	}
});

test("checks that run again because the setup changed are no try for the commit that they saw", () => {
	const h = held({ plans: [draft("a")] });
	h.report("p1-plan");
	h.report("p1-execute");
	h.facts.stale = [1];
	h.mergeFails[1] = "conflict";
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "verify p1 merge", "verify p1 merge", "merge p1", "ask problem"]);
	const setup = { checks: [check("test", "npm test")] };
	assert.deepEqual(h.resolve("again", { setup }), ["verify p1 merge", "verify p1 merge", "verify p1 merge", "merge p1", "ask problem"]);
});

/** The session of its prompt check `look` is due or runs, and `look` is a command from the next change on. */
function atLook(): Host {
	const h = held({ plans: [draft("a"), draft("b")], prompts: ["look"] });
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	assert.deepEqual(h.running(), ["p1-check1"]);
	return h;
}
const lookIsACommand = { checks: [check("look", "sh look.sh")] };

test("a prompt check that becomes a command runs with the checks of its plan, and no session is opened for it", () => {
	const h = atLook();
	assert.deepEqual(h.report("p1-check1", failed), ["ask problem"]);
	Object.assign(h.opts, { checks: ["test", "look"], prompts: [] });
	assert.deepEqual(h.resolve("again", { setup: lookIsACommand }).slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("a check's session that did not open is not opened again once the check is a command", () => {
	const h = atLook();
	h.send({ type: "launch_failed", step: "p1-check1", reason: "no window" });
	const s = structuredClone(h.state);
	changeSetup(s, lookIsACommand, { problem: null, why: "w" }, h.now());
	h.state = s;
	Object.assign(h.opts, { checks: ["test", "look"], prompts: [] });
	assert.deepEqual(h.go().slice(0, 2), ["verify p1 merge", "merge p1"]);
});

test("at the end of the run and before the merge into the main branch, too, a replaced command does not count", () => {
	const change = (h: Host) => {
		const s = structuredClone(h.state);
		changeSetup(s, { checks: [check("test", "npm test"), check("load", "npm run load")] }, { problem: null, why: "w" }, h.now());
		h.state = s;
	};
	const end = new Host({ plans: [draft("a")], endChecks: ["load"], endPrompts: ["look"] });
	end.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) end.report(step);
	assert.deepEqual(end.report("audit1"), ["verify end", "end1-check1"]);
	end.send({ type: "launch_failed", step: "end1-check1", reason: "no window" });
	change(end);
	assert.deepEqual(end.go(), ["verify end", "end1-check2"]);

	const main = new Host({ plans: [draft("a")] });
	main.finish();
	main.syncs = [{ moved: true }];
	const work = main.work.bind(main);
	main.work = (w) => {
		if (w.do !== "verify" || w.plan !== "main") return work(w);
		const results = main.results("main");
		if (main.state.setup_changes.length === 0) change(main);
		main.send({ type: "checked", plan: "main", results, prompts: [] });
	};
	assert.deepEqual(main.integrate().slice(0, 4), ["sync_main", "verify main", "verify main", "merge_main"]);
});
