import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { dueDecisions } from "../core/decisions.ts";
import { newPlan, stepOf } from "../core/plans.ts";
import type { RunEvent } from "../core/protocol.ts";
import type { Check, RunState, Setup, StepReport } from "../core/state.ts";
import { type HostOptions, RunHost } from "../host/host.ts";
import { loadState, readJson, writeJson } from "../io/dir.ts";
import type { StepProcess } from "../io/launch.ts";
import { bootId, isAlive } from "../io/lease.ts";
import type { StepState } from "../step/session.ts";
import type { QuestionFile } from "../step/wait.ts";
import { blockers, draft } from "./host.ts";
import { aDraft, git, type T, write } from "./repo.ts";
import { atEnd, Sim, simRun, until } from "./sim.ts";

const MIN = 60_000, HOUR = 60 * MIN;
const TICK = 30;
const ticks = (n: number) => new Promise((resolve) => setTimeout(resolve, n * TICK));

/** A run with a host that has not started, and a clock that the test moves. */
function setUp(t: T, x: Partial<RunState> = {}, options: Partial<HostOptions> = {}) {
	const s = simRun(t, x);
	const sim = new Sim(t, s.dir);
	const clock = { ahead: 0, asked: 0 };
	const [shown, recorded]: [string[], RunEvent[]] = [[], []];
	const host = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: sim, model: { ask() {}, abort() {}, busy: () => false },
		show: (text) => shown.push(text), tick_ms: TICK, now: () => (clock.asked++, Date.now() + clock.ahead),
		recorded: (event) => recorded.push(event), other_run_active: async () => false, ...options,
	});
	atEnd(t, () => host.stop());
	const file = (step: string, name: "process" | "state" | "report") => s.dir.step(step)[name];
	return {
		...s, sim, clock, shown, recorded, host,
		step: (name: string) => stepOf(host.state, name)?.step,
		pid: (step: string) => readJson<StepProcess>(file(step, "process"))!.pid,
		report: (step: string) => readJson<StepReport>(file(step, "report")),
		/** Its step says so itself, and its pi goes on for `ms`. */
		say(step: string, x: Partial<StepReport> = {}, ms = 0) {
			writeJson(file(step, "report"), { ...aDraft(x), step });
			const end = () => writeJson(file(step, "process"), { ...readJson<StepProcess>(file(step, "process")), exit_code: 0 });
			if (!ms) return end();
			const timer = setTimeout(end, ms);
			atEnd(t, () => clearTimeout(timer));
		},
		log: (): RunEvent[] => fs.readFileSync(s.dir.events, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
	};
}

const withChecks = (...commands: string[]): Setup => ({
	install_command: null, env: {}, lane_env: [{}], pi_flags: [],
	checks: commands.map((command, i): Check => ({ name: `c${i}`, source: "AGENTS.md", command, paths: [], fresh: false, timeout_min: 1 })),
});

test("a plan goes from its worktree to its merge", async (t) => {
	const s = setUp(t);
	s.host.start();
	await until(() => s.host.state.audits[0]?.gaps?.length === 0, "the audit's report");
	assert.deepEqual(s.sim.opened, ["p1-plan", "p1-execute", "p1-review1", "audit1"]);
	assert.equal(git(s.repo, "log", "--merges", "--format=%s", "demo"), "Merge plan 1: a");
	assert.equal(git(s.repo, "show", "demo:p1-execute.txt"), "1");
	const [plan] = s.host.state.plans;
	assert.deepEqual([plan.status, plan.plan_path], ["merged", s.dir.plan(1)]);
	assert.equal(fs.readFileSync(s.dir.plan(1), "utf8"), "# p1-plan\n");
	assert.match(fs.readFileSync(s.dir.step("p1-execute").launch, "utf8"), /\/plans\/1\.md/);
	assert.equal(s.sim.windows.size, 0);
	assert.deepEqual([s.log(), s.shown], [s.recorded, []]);
	assert.deepEqual(s.log().reduce(apply, s.run), loadState(s.dir));
	assert.deepEqual(s.host.state, loadState(s.dir));
});

test("a fix gets the findings in a file, and a sync is told what merged", async (t) => {
	const two = [newPlan(1, "split", draft("a", { paths: ["a"] })), newPlan(2, "split", draft("b", { paths: ["b"] }))];
	const s = setUp(t, { plans: two, setup: { ...withChecks(), lane_env: [{}, {}] } }, { env: { SIM: "yes" }, flags: ["--sim"] });
	const both = () => ["p1-plan", "p2-plan"].every((step) => s.sim.opened.includes(step));
	s.sim.play = (step) => (step === "p1-review1" ? blockers(0, 1) : step === "p2-execute" ? "silent" : {});
	s.host.start();
	await until(() => s.host.state.plans[0].status === "merged", "the first merge");
	assert.ok(both());
	assert.match(fs.readFileSync(path.join(s.dir.step("p1-review1").root, "findings.md"), "utf8"), /## F1[\s\S]*f0/);
	s.say("p2-execute");
	await until(() => s.host.state.plans[1].status === "merged", "the second merge");
	assert.ok(s.sim.opened.includes("p2-sync"));
	const launch = fs.readFileSync(s.dir.step("p2-sync").launch, "utf8");
	assert.match(launch, /these plans merged:\n- plan 1 `a`: did p1-execute/);
	assert.match(launch, /export SIM='yes'\n[\s\S]*'--sim'/);
});

test("a second plan waits when nobody can say whether another run is active", async (t) => {
	let asked = 0;
	const other_run_active = async () => {
		asked++;
		throw new Error("no pgrep");
	};
	const plans = [newPlan(1, "split", draft("a", { paths: ["a"] })), newPlan(2, "split", draft("b", { paths: ["b"] }))];
	const s = setUp(t, { plans, setup: { ...withChecks(), lane_env: [{}, {}] } }, { other_run_active });
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle && asked > 5, "a look at the other runs");
	assert.deepEqual([s.sim.opened, s.host.state.plans[1].status], [["p1-plan"], "pending"]);
});

test("a question reaches the state, and its answer reaches the file with its other fields", async (t) => {
	const s = setUp(t);
	s.sim.play = (step) => (step === "p1-execute" ? "silent" : {});
	s.host.start();
	await until(() => s.sim.opened.includes("p1-execute"), "the step");
	write(s.dir.questions, { "torn.json": "{" });
	const id = "p1-execute-q1";
	const question: QuestionFile = { id, step: "p1-execute", text: "A or B?", asked: "2026-01-01T00:00:00Z", answer: null };
	writeJson(s.dir.question(id), question);
	await until(() => s.host.state.questions[0]?.text === "A or B?", "the question in the state");
	s.host["send"]({ type: "decided", decision: { kind: "answer", question: id }, answer: { kind: "answer", text: "B", choices: [] } });
	await until(() => s.host.state.questions[0].delivered, "the answer's delivery");
	assert.deepEqual(readJson(s.dir.question(id)), { ...question, answer: "B" });
	assert.equal(s.recorded.filter((e) => e.type === "asked").length, 1);
	assert.deepEqual([s.shown.length, /torn\.json is not JSON/.test(s.shown[0])], [1, true]);
});

test("a step whose pi is gone is opened again twice, then it is failed", async (t) => {
	const s = setUp(t);
	const launches: string[] = [];
	const paused = path.join(s.agent_dir, "state/spec-runner-paused");
	s.sim.onOpen = (step) => {
		launches.push(fs.readFileSync(s.dir.step(step).launch, "utf8"));
		assert.ok(!fs.existsSync(path.join(paused, s.step(step)!.session_id)), "auto-resume's file is from the last time");
		write(paused, { [s.step(step)!.session_id]: "" });
	};
	s.sim.play = () => "gone";
	s.host.start();
	await until(() => s.host.state.plans[0].status === "blocked", "the end of the plan");
	assert.deepEqual(s.sim.opened, ["p1-plan", "p1-plan", "p1-plan"]);
	const { session_id } = s.step("p1-plan")!;
	assert.ok(launches.every((text) => text.includes(`'--session-id' '${session_id}'`)));
	assert.deepEqual(launches.map((text) => text.includes("Your session was closed (its process is gone)")), [false, true, true]);
	const report = s.report("p1-plan")!;
	assert.deepEqual([report.status, report.notes], ["failed", "the pane of p1-plan"]);
	assert.match(report.summary, /its process is gone, after 2 reopenings/);
	assert.equal(s.sim.windows.size, 0);
});

test("a quiet step is closed, and opened only when its pi has ended", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	let first = 0;
	const lived: boolean[] = [];
	s.sim.onOpen = () => {
		if (first) lived.push(isAlive({ pid: first, boot_id: bootId() }));
		else first = s.pid("p1-plan");
	};
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the window");
	// The host sees each minute, or it would take them for a sleep.
	for (let i = 0; i < 31; i++) {
		const { asked } = s.clock;
		s.clock.ahead += MIN;
		await until(() => s.clock.asked > asked, "a look at the clock");
	}
	await until(() => s.sim.opened.length === 2, "the second window");
	assert.deepEqual([lived, s.step("p1-plan")!.reopened], [[false], 1]);
});

for (const [name, tick_ms, sleep] of [
	["between two looks", TICK, (s, night) => night()],
	["and a file wakes the host before its timer", 200, (s, night) => (night(), s.host.wake())],
	["while the host looks at the step", TICK, (s, night) => {
		const alive = s.sim.alive.bind(s.sim);
		s.sim.alive = async (handle) => {
			s.sim.alive = alive;
			await new Promise((resolve) => setTimeout(resolve, 5));
			night();
			return alive(handle);
		};
	}],
] as [string, number, (s: ReturnType<typeof setUp>, night: () => void) => void][])
	test(`a night of sleep reopens nothing: ${name}`, async (t) => {
		const s = setUp(t, {}, { tick_ms });
		s.sim.play = () => "silent";
		s.host.start();
		await until(() => !!s.step("p1-plan")?.handle, "the window");
		await ticks(3);
		sleep(s, () => void (s.clock.ahead += 9 * HOUR));
		await new Promise((resolve) => setTimeout(resolve, 5 * tick_ms));
		assert.ok(s.clock.ahead);
		assert.deepEqual([s.sim.opened, s.step("p1-plan")!.reopened, s.sim.windows.size], [["p1-plan"], 0, 1]);
	});

for (const [name, closes] of [["reopened", 1], ["given up", 3]] as const)
	test(`a report that comes while the step is ${name} counts`, async (t) => {
		const s = setUp(t);
		s.sim.play = (step) => (step === "p1-execute" ? "gone" : {});
		const close = s.sim.close.bind(s.sim);
		let closed = 0;
		s.sim.close = async (handle) => {
			if (s.sim.windows.get(handle)?.step === "p1-execute" && ++closed === closes) s.say("p1-execute", { summary: "just in time" });
			await close(handle);
		};
		s.host.start();
		await until(() => s.sim.opened.includes("p1-review1"), "the step after it");
		const { report, reopened } = s.step("p1-execute")!;
		assert.deepEqual([report?.summary, reopened, closed], ["just in time", closes === 1 ? 1 : 2, closes]);
	});

test("a step's window is closed when its pi has ended by itself", async (t) => {
	const s = setUp(t);
	s.sim.play = (step) => (step === "p1-execute" ? "silent" : {});
	const codes: (number | null)[] = [];
	const close = s.sim.close.bind(s.sim);
	s.sim.close = async (handle) => {
		codes.push(readJson<StepProcess>(s.dir.step(s.sim.windows.get(handle)!.step).process)!.exit_code);
		await close(handle);
	};
	s.host.start();
	await until(() => !!s.step("p1-execute")?.handle, "the step");
	s.say("p1-execute", {}, 200);
	await until(() => s.sim.opened.includes("p1-review1"), "the step after it");
	assert.deepEqual(codes.slice(0, 2), [0, 0]);
});

test("a window that does not close when its pi has ended holds up nothing", async (t) => {
	const s = setUp(t);
	const close = s.sim.close.bind(s.sim);
	s.sim.close = async (handle) => {
		if (s.sim.windows.get(handle)?.step !== "p1-plan") return close(handle);
		throw new Error(`window ${handle} stays open`);
	};
	s.host.start();
	await until(() => s.sim.opened.includes("p1-execute"), "the next step");
	assert.deepEqual([s.host.state.warnings.length, s.shown], [1, s.host.state.warnings]);
	assert.match(s.shown[0], /p1-plan.*@1 stays open/);
	s.sim.close = close;
});

test("a step whose window does not open is failed the second time", async (t) => {
	const s = setUp(t);
	s.sim.open = async () => {
		throw new Error("no server");
	};
	s.host.start();
	await until(() => s.host.state.plans[0].status === "blocked", "the end of the plan");
	assert.deepEqual(s.recorded.filter((e) => e.type === "launch_failed").map((e) => e.reason), ["no server", "no server"]);
});

test("a planner whose plan file is gone blocks its plan", async (t) => {
	const s = setUp(t);
	s.sim.play = () => ({ plan_path: path.join(s.repo, "gone.md") });
	s.host.start();
	await until(() => s.host.state.plans[0].status === "blocked", "the end of the plan");
	assert.match(s.host.state.plans[0].why!.reason, /names no plan file/);
});

const skip = process.getuid?.() === 0 && "root writes everywhere";
test("an event that cannot be saved is saved later, and nothing starts before", { skip }, async (t) => {
	const s = setUp(t);
	s.sim.play = (step) => (step === "p1-execute" ? "silent" : {});
	s.host.start();
	await until(() => !!s.step("p1-execute")?.handle, "the step");
	fs.chmodSync(s.dir.root, 0o500);
	atEnd(t, () => fs.chmodSync(s.dir.root, 0o700));
	s.say("p1-execute");
	await until(() => s.shown.length > 0, "a word about it");
	await ticks(10);
	assert.deepEqual([s.sim.opened, s.step("p1-execute")!.report], [["p1-plan", "p1-execute"], null]);
	assert.equal(s.shown.length, 1);
	assert.match(s.shown[0], /EACCES/);
	fs.chmodSync(s.dir.root, 0o700);
	await until(() => s.sim.opened.includes("p1-review1"), "the next step");
	assert.equal(s.log().filter((e) => e.type === "reported" && e.step === "p1-execute").length, 1);
	assert.deepEqual([s.sim.opened.length, s.recorded.filter((e) => e.type === "reported").length], [3, 2]);
});

test("a given-up step with a refused stop is a stop to look at", async (t) => {
	const s = setUp(t);
	const refused_stop = { words: "too dear", evidence: "it costs 250" };
	s.sim.play = () => "gone";
	s.sim.onOpen = (step) => {
		const { state } = s.dir.step(step);
		writeJson(state, { ...readJson<StepState>(state), refused_stop });
	};
	s.host.start();
	await until(() => dueDecisions(s.host.state).length > 0, "a decision");
	assert.deepEqual(dueDecisions(s.host.state), [{ kind: "stop_check", plan: 1 }]);
	assert.deepEqual(s.report("p1-plan")!.stop, { ...refused_stop, in_spec: false });
});

test("a plan that git was still starting is tried again", async (t) => {
	const start = { do: "start_plan", plan: 1, lane: 0 } as const;
	const plan = { ...newPlan(1, "split", draft("a")), status: "running" as const, lane: 0 };
	const s = setUp(t, { plans: [plan], doing: [{ work: start, since: "2026-01-01T00:00:00Z" }] }, { retry_ms: 100 });
	const folder = path.join(s.repo, ".worktrees/demo-1-a");
	write(folder, { "a.txt": "" });
	setTimeout(() => fs.rmSync(folder, { recursive: true }), 150);
	s.host.start();
	await until(() => s.sim.opened.length > 0, "the plan's first step");
	assert.ok(!s.recorded.some((e) => e.type === "start_failed"));
});

test("a plan that this host starts is not tried again", async (t) => {
	const s = setUp(t, {}, { retry_ms: 1 });
	write(s.repo, { ".worktrees/demo-1-a/a.txt": "" });
	s.host.start();
	await until(() => s.recorded.some((e) => e.type === "start_failed"), "the failure");
	assert.equal(s.host.state.plans[0].status, "blocked");
});

const halted = (status: "blocked" | "merged", findings: null | []): Partial<RunState> => ({
	plans: [{ ...newPlan(1, "split", draft("a")), status, findings: findings as [], why: { by: "step", reason: "it broke" } }],
	halt: { why: "stop_point", plan: 1, words: "too dear", evidence: "250", at: "2026-01-01T00:00:00Z" },
	opening: { text: "Look at plan 1." },
});
for (const [status, says] of [["blocked", /Result: halted[\s\S]*it broke/], ["merged", /could not be composed/]] as const)
	test(`a report that cannot be composed is written all the same, for a ${status} plan`, async (t) => {
		const s = setUp(t, halted(status, null));
		s.host.start();
		await until(() => s.host.state.ended !== null, "the end");
		const text = fs.readFileSync(s.dir.report, "utf8");
		assert.match(text, says);
		assert.ok(text.includes(s.dir.state) && /null/.test(text), text);
		assert.deepEqual(s.shown, [text]);
	});

test("the end of the run is told, and nothing runs after it", async (t) => {
	const s = setUp(t, { opening: { text: "Look at a.txt." } });
	s.host.start();
	await until(() => s.host.state.ended !== null, "the end");
	const text = fs.readFileSync(s.dir.report, "utf8");
	assert.deepEqual(s.shown, [text]);
	assert.match(text, /^# demo: complete\n/);
	assert.ok(text.includes("Look at a.txt.") && text.includes(git(s.repo, "rev-parse", "demo")) && text.includes("p1-execute.txt"));
	assert.deepEqual([s.host.state.doing, s.sim.windows.size], [[], 0]);
	await ticks(2);
	const { asked } = s.clock;
	s.host.wake();
	await ticks(5);
	assert.equal(s.clock.asked, asked);
});

test("a stopped host records nothing more", async (t) => {
	const s = setUp(t, { setup: withChecks("echo $$ > pid.tmp; mv pid.tmp pid; sleep 60") });
	s.host.start();
	const file = path.join(s.repo, ".worktrees/demo-1-a/pid");
	await until(() => fs.existsSync(file), "the check");
	const pid = Number(fs.readFileSync(file, "utf8"));
	const lines = s.log().length;
	await s.host.stop();
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	await ticks(5);
	assert.equal(s.log().length, lines);
	assert.deepEqual([s.sim.opened, s.shown, s.host.state.doing.length], [[], [], 1]);
});

test("a host that is stopped while a window opens leaves it to the next one", async (t) => {
	const s = setUp(t);
	s.sim.play = (step) => (step === "p1-execute" ? "silent" : {});
	s.sim.onOpen = (step) => void (step === "p1-execute" && s.host.stop());
	s.host.start();
	await until(() => s.sim.opened.includes("p1-execute"), "the window");
	await s.host.stop();
	assert.equal(loadState(s.dir)!.plans[0].steps[1].handle, null);
	const pause = path.join(s.agent_dir, "state/spec-runner-paused");
	const { session_id } = s.step("p1-execute")!;
	write(pause, { [session_id]: "" }); // its session has hit a limit meanwhile, and auto-resume will continue it
	const next = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, show() {}, tick_ms: TICK,
	});
	atEnd(t, () => next.stop());
	next.start();
	await until(() => next.state.plans[0].steps[1].handle !== null, "the takeover");
	assert.deepEqual([next.state.plans[0].steps[1].handle, s.sim.opened.length], ["@2", 2]);
	assert.ok(fs.existsSync(path.join(pause, session_id)));
});

test("a host needs a run", (t) => {
	const s = setUp(t);
	fs.rmSync(s.dir.state);
	const options = { root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, show() {} };
	assert.throws(() => new RunHost(options), /there is no run in/);
});
