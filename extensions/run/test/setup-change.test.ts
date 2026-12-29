/** The orchestrator changes the setup with its answer to a problem. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Answer, Decision, SetupPatch } from "../core/protocol.ts";
import { changeSetup } from "../core/setup.ts";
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
	assert.match(h.state.problems.at(-1)!.what, /^red before its merge: test\n/);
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
	h.resolve("again", { setup: {} });
	assert.deepEqual([h.state.setup, h.state.setup_changes], [setup, []]);
});

test("a red result that was compared before the change does not hold the plan after it", () => {
	const h = held({ plans: [draft("a")], baselineRed: ["test"] });
	h.resolve("accept");
	h.report("p1-plan");
	h.report("p1-execute");
	h.red["p1 merge"] = ["test"];
	h.mergeFails[1] = "conflict";
	assert.deepEqual(h.report("p1-review1"), ["verify p1 merge", "ask compare p1", "merge p1", "ask problem"]);
	h.mergeFails = {};
	assert.equal(h.resolve("again", { setup: { checks: [check("test", "npm test")] } })[0], "merge p1");
});

test("a red result of another plan that nobody compared yet is a problem once its check has no baseline result", () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], baselineRed: ["test"] });
	h.holdProblems();
	h.go();
	h.startFails[1] = { reason: "install failed", leftover: false };
	h.red["p2 start"] = ["test"];
	h.resolve("accept");
	assert.deepEqual([h.next(), h.plan(2).check_runs[0].compared], [[], []]); // the problem of plan 1 is asked first
	h.startFails = {};
	const compared = comparisons(h);
	const did = h.resolve("again", { setup: { checks: [check("test", "npm test")] } });
	assert.ok(did.includes("ask problem") && did.includes("p1-plan"), did.join(", "));
	assert.deepEqual(compared, []);
	assert.deepEqual(h.state.problems.slice(2).map((p) => [p.plan, p.kind, p.what.split("\n")[0]]), [[2, "checks", "red before its first step: test"]]);
});

test("an open comparison with a baseline result that goes is dropped, and an answer to it changes nothing", () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], checks: ["test", "lint"], baselineRed: ["test", "lint"] });
	h.red["p2 start"] = ["test", "lint"];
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
	// `lint` is still to compare, and until then it is too early to say what is red.
	assert.deepEqual([h.state.problems.length, h.go().includes("ask compare p2")], [2, true]);
	h.send({ type: "decided", decision: { ...compare, check: "lint" }, answer: { kind: "compare", new_reason: false, why: "the same" } });
	assert.match(h.state.problems[2].what, /^red before its first step: test\n/);
});

test("a prompt check that becomes a command runs with the checks of its plan, and no session is opened for it", () => {
	const h = held({ plans: [draft("a")], prompts: ["look"] });
	for (const step of ["p1-plan", "p1-execute", "p1-review1"]) h.report(step);
	assert.deepEqual(h.report("p1-check1", failed), ["ask problem"]);
	Object.assign(h.opts, { checks: ["test", "look"], prompts: [] });
	assert.deepEqual(h.resolve("again", { setup: { checks: [check("look", "sh look.sh")] } }).slice(0, 2), ["verify p1 merge", "merge p1"]);
});
