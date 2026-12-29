import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { nextPlan, working } from "../core/lanes.ts";
import { allowsParallel, maxLanes, newRun, type Plan, type RunState } from "../core/state.ts";

const info = {
	slug: "demo", spec: "/r/spec.md", references: [], notes: [], language: "en", owner_session: null, trust: true,
	main_checkout: "/r", main_branch: "main", integration_worktree: "/r/.worktrees/demo", base_commit: "c0",
	mux: "tmux" as const, model: "a/b", thinking: "high", started: "2026-01-01T00:00:00Z",
};
type Plans = Record<number, Plan>;
const plan = (n: number, status: string, depends_on: number[], paths: string[]) =>
	({ n, status, depends_on, paths, stop_point: null, lane: null }) as unknown as Plan;
const start = (p: Plan, lane = 0) => Object.assign(p, { status: "running", lane });

const cases: [string, string, (p: Plans, s: RunState) => void][] = [
	["nothing running", "2 0", () => {}],
	["second lane", "3 1", (p) => start(p[2])],
	["lowest free lane", "3 0", (p) => start(p[2], 1)],
	["both lanes taken", "", (p) => { start(p[2]); start(p[3], 1); }],
	["dependency not merged", "", (p) => { p[2].status = "merged"; p[5].status = "merged"; start(p[3]); }],
	["blocked dependency", "3 0", (p) => { p[2].status = "blocked"; }],
	["nested path", "", (p) => { start(p[2]); p[3].paths = ["src/a/x"]; p[5].status = "merged"; }],
	["sibling prefix", "3 1", (p) => { start(p[2]).paths = ["src/app"]; p[3].paths = ["src/application"]; }],
	["trailing slash", "", (p) => { start(p[2]); p[3].paths = ["src/a/"]; p[5].status = "merged"; }],
	["leading ./", "", (p) => { start(p[2]); p[3].paths = ["./src/a"]; p[5].status = "merged"; }],
	["whole repo", "", (p) => { start(p[2]); p[3].paths = ["."]; p[5].status = "merged"; }],
	["candidate without paths", "5 1", (p) => { start(p[2]); p[3].paths = []; }],
	["running without paths", "", (p) => { start(p[2]).paths = []; }],
	["a plan with a stop point is passed over", "5 1", (p) => { start(p[2]); p[3].stop_point = "stop"; }],
	["a plan with a stop point runs alone", "", (p) => { start(p[2]).stop_point = "stop"; }],
	["a plan with a stop point may start alone", "2 0", (p) => { p[2].stop_point = "stop"; }],
	["one lane", "", (p, s) => { s.setup!.lane_env = [{}]; s.setup!.max_lanes = 1; start(p[2]); }],
	["all merged", "", (p) => { for (const x of Object.values(p)) x.status = "merged"; }],
	["default unbounded opens lane 2", "5 2", (p, s) => { s.setup!.lane_env = [{}]; start(p[2], 0); start(p[3], 1); }],
	["default unbounded reuses lowest free lane", "5 1", (p, s) => { s.setup!.lane_env = [{}]; start(p[2], 0); start(p[3], 2); }],
	["max_lanes null is unbounded", "5 2", (p, s) => { s.setup!.lane_env = [{}]; s.setup!.max_lanes = null; start(p[2], 0); start(p[3], 1); }],
	["max_lanes caps unbounded lane_env", "", (p, s) => { s.setup!.lane_env = [{}]; s.setup!.max_lanes = 2; start(p[2], 0); start(p[3], 1); }],
	["lane_env length caps when > 1", "", (p, s) => { s.setup!.lane_env = [{ PORT: "1" }, { PORT: "2" }]; start(p[2], 0); start(p[3], 1); }],
	["single non-empty lane_env slot caps at 1", "", (p, s) => { s.setup!.lane_env = [{ PORT: "1" }]; start(p[2], 0); }],
	["max_lanes caps below lane_env length", "", (p, s) => { s.setup!.lane_env = [{}, {}, {}]; s.setup!.max_lanes = 2; start(p[2], 0); start(p[3], 1); }],
];
for (const [name, want, change] of cases)
	test(`next plan: ${name}`, () => {
		const s = newRun(info);
		s.setup = { install_command: null, checks: [], env: {}, lane_env: [{}, {}], pi_flags: [] };
		s.plans = [
			plan(1, "merged", [], ["src/x"]), plan(2, "pending", [1], ["src/a"]), plan(3, "pending", [1], ["src/b"]),
			plan(4, "pending", [2, 3], ["src"]), plan(5, "pending", [1], ["docs"]),
		];
		change(Object.fromEntries(s.plans.map((p) => [p.n, p])), s);
		const got = nextPlan(s);
		assert.equal(got ? `${got.plan} ${got.lane}` : "", want);
	});

const beside: [string, number[], (p: Plans, s: RunState) => void][] = [
	["nothing runs", [], (p) => { for (const x of Object.values(p)) x.status = "pending"; }],
	["each has its lane and its paths", [2, 3, 5], () => {}],
	["two of one lane", [2, 5], (p) => { p[3].lane = 0; }],
	["the lane of one that waits itself is free", [2, 5], (p) => { p[3].lane = 0; p[3].paths = ["docs"]; }],
	["paths that overlap", [2, 5], (p) => { p[3].paths = ["src/a/x"]; }],
	["a later one without paths", [2, 5], (p) => { p[3].paths = []; }],
	["the first one without paths", [2], (p) => { p[2].paths = []; }],
	["a later one with a stop point", [2, 5], (p) => { p[3].stop_point = "stop"; }],
	["the first one with a stop point", [2], (p) => { p[2].stop_point = "stop"; }],
	["the list is not in their order", [2, 3, 5], (p) => { [p[2].n, p[5].n] = [5, 2]; }],
	["one that something is under way for goes before a lower number", [3, 5], (p, s) => {
		p[2].paths = ["src/b/x"];
		s.doing = [{ work: { do: "launch", step: "p3-execute", kind: "execute", plan: 3, round: null }, since: info.started }];
	}],
	["one that holds the steps up to its merge goes before a lower number", [3, 5], (p, s) => { p[2].lane = 1; s.integrating = 3; }],
];
for (const [name, want, change] of beside)
	test(`plans that may work side by side: ${name}`, () => {
		const s = newRun(info);
		s.plans = [plan(1, "merged", [], ["src/a"]), plan(2, "running", [1], ["src/a"]), plan(3, "running", [1], ["src/b"]), plan(5, "running", [1], ["docs"])];
		[0, 1, 2].forEach((lane, i) => (s.plans[i + 1].lane = lane));
		change(Object.fromEntries(s.plans.map((p) => [p.n, p])), s);
		assert.deepEqual(working(s).map((p) => p.n), want);
	});

test("maxLanes and allowsParallel compute lane limits", () => {
	const base = { install_command: null, checks: [], env: {}, lane_env: [{}], pi_flags: [] };
	assert.equal(maxLanes(null), 1);
	assert.equal(maxLanes(base), null);
	assert.equal(maxLanes({ ...base, max_lanes: null }), null);
	assert.equal(maxLanes({ ...base, max_lanes: 1 }), 1);
	assert.equal(maxLanes({ ...base, max_lanes: 3 }), 3);
	assert.equal(maxLanes({ ...base, lane_env: [{ PORT: "1" }] }), 1);
	assert.equal(maxLanes({ ...base, lane_env: [{ PORT: "1" }], max_lanes: null }), 1);
	assert.equal(maxLanes({ ...base, lane_env: [{ PORT: "1" }, { PORT: "2" }] }), 2);
	assert.equal(maxLanes({ ...base, lane_env: [{}, {}, {}], max_lanes: 2 }), 2);
	const s = newRun(info);
	assert.equal(allowsParallel(s), false);
	s.setup = base;
	assert.equal(allowsParallel(s), true);
	s.setup = { ...base, max_lanes: 1 };
	assert.equal(allowsParallel(s), false);
	s.setup = { ...base, lane_env: [{ PORT: "1" }] };
	assert.equal(allowsParallel(s), false);
});

test("a new run survives JSON and names its version", () => {
	const s = newRun(info);
	assert.deepEqual([s.version, s.head], [2, "c0"]);
	assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
});

test("the core imports only itself and reads no clock, process or random number", () => {
	const dir = new URL("../core/", import.meta.url);
	for (const file of readdirSync(dir)) {
		const text = readFileSync(new URL(file, dir), "utf8");
		for (const [, from] of text.matchAll(/from "([^"]+)"/g)) assert.match(from, /^\.\/[a-z-]+\.ts$/, file);
		assert.doesNotMatch(text, /import\(|Date\.now|new Date\(\)|Math\.random|\b(process|console|fetch|setTimeout)\b/, file);
	}
});
