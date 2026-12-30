import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { apply } from "../core/apply.ts";
import { dueDecisions } from "../core/decisions.ts";
import { newPlan, stepOf } from "../core/plans.ts";
import type { Answer, RunEvent } from "../core/protocol.ts";
import type { Check, RunState, Setup, StepReport } from "../core/state.ts";
import { type HostOptions, RunHost } from "../host/host.ts";
import { sessionLine } from "../host/start.ts";
import type { RunPhase } from "../host/status.ts";
import { loadState, readJson, writeJson } from "../io/dir.ts";
import type { StepProcess } from "../io/launch.ts";
import { bootId, isAlive } from "../io/lease.ts";
import type { StepState } from "../step/session.ts";
import type { QuestionFile } from "../step/wait.ts";
import { blockers, draft } from "./host.ts";
import { aDraft, commit, git, makeTmp, type T, until, write } from "./repo.ts";
import { atEnd, isOpen, Sim, simRun } from "./sim.ts";

const MIN = 60_000, HOUR = 60 * MIN;
const TICK = 30;
const ticks = (n: number) => new Promise((resolve) => setTimeout(resolve, n * TICK));

/** A run with a host that has not started, and a clock that the test moves. */
function setUp(t: T, x: Partial<RunState> = {}, options: Partial<HostOptions> = {}) {
	const s = simRun(t, x);
	const sim = new Sim(t, s.dir);
	const clock = { ahead: 0, asked: 0 };
	const [shown, told, recorded]: [string[], string[], RunEvent[]] = [[], [], []]; // told: the line about the log window
	const host = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: sim, model: { ask() {}, abort() {}, busy: () => false },
		show: (text) => void (text === sessionLine(s.run, s.dir) ? told : shown).push(text), tick_ms: TICK, now: () => (clock.asked++, Date.now() + clock.ahead),
		recorded: (event) => recorded.push(event), ...options,
	});
	atEnd(t, () => host.stop());
	const file = (step: string, name: "process" | "state" | "report") => s.dir.step(step)[name];
	return {
		...s, sim, clock, shown, told, recorded, host,
		/** The host sees each minute, or it would take them for a sleep. */
		async minutes(n: number) {
			for (let i = 0; i < n; i++) {
				const { asked } = clock;
				clock.ahead += MIN;
				await until(() => clock.asked > asked, "a look at the clock");
			}
		},
		step: (name: string) => stepOf(host.state, name)?.step,
		/** What the first problem is about. The model never answers, so it waits. */
		problem: () => host.state.problems?.[0]?.what,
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
		/** How many windows the step has had. When its plan ends the run goes on, and opens windows of other steps. */
		openings: (step: string) => sim.opened.filter((name) => name === step).length,
	};
}

const withChecks = (...commands: string[]): Setup => ({
	install_command: null, env: {}, lane_env: [{}], pi_flags: [],
	checks: commands.map((command, i): Check => ({ name: `c${i}`, source: "AGENTS.md", at: ["plan"], command, paths: [], fresh: false, timeout_min: 1 })),
});

test("the activity log has the commands of the works that the host does", async (t) => {
	const s = setUp(t, { setup: withChecks("echo checked-here") });
	s.host.start();
	await until(() => s.host.state.plans[0].status === "merged", "the merge");
	const log = fs.readFileSync(s.dir.activity, "utf8");
	assert.match(log, /\n\[p1 c0\] === started \S+: `echo checked-here` in \S+demo-1-a, log \S+\.log\n\[p1 c0\] checked-here\n\[p1 c0\] === green, \d+ s\n/);
	assert.match(log, /\n\[p1 merge\] === green, \d+ s\n/);
});

test("the activity log tells each work of the host from its start to its end", async (t) => {
	const s = setUp(t, { setup: withChecks("true") });
	s.host.start();
	await until(() => s.host.state.plans[0].status === "merged", "the merge");
	const log = fs.readFileSync(s.dir.activity, "utf8");
	for (const line of [/^\[p1 start\] === started$/m, /^\[p1 start\] === done: \S+demo-1-a, \d+ s$/m, /^\[p1 checks\] === green, \d+ s$/m,
		/^\[p1-plan\] === opened in @1$/m, /^\[p1-plan\] === reported done, \d+ s$/m, /^\[p1 merge\] === merged as [0-9a-f]{40}, \d+ s$/m])
		assert.match(log, line);
	// A work's own line comes after the lines of its commands.
	assert.ok(log.indexOf("[p1 c0] === green") < log.indexOf("[p1 checks] === green"), log);
});

test("the widget shows the work that is under way with its command, and nothing after the host has stopped", async (t) => {
	const flag = path.join(makeTmp(t), "go-on");
	const widgets: string[][] = [];
	const s = setUp(t, { setup: withChecks(`until [ -e '${flag}' ]; do sleep 0.05; done`) }, { widget: (lines) => widgets.push(lines) });
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => widgets.at(-1)?.[0] === `p1 checks · c0: \`until [ -e '${flag}' ]; do sleep 0.05; done\` · 0 min`.replace(/`(.{59}).{2,}`/, "`$1…`"), "the check in the widget");
	fs.writeFileSync(flag, "");
	await until(() => widgets.at(-1)?.[0] === "p1-plan · 0 min", "the step in the widget");
	const before = widgets.length;
	await ticks(5);
	assert.equal(widgets.length, before); // the same lines are not set again
	await s.host.stop();
	assert.deepEqual(widgets.at(-1), []);
});

test("a widget that cannot be set is no trouble of the run", async (t) => {
	const s = setUp(t, {}, {
		widget: () => {
			throw new Error("no ui");
		},
	});
	s.host.start();
	await until(() => s.host.state.plans[0].status === "merged", "the merge");
	assert.deepEqual(s.shown, []);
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
	assert.match(fs.readFileSync(path.join(s.dir.step("p1-fix1").root, "findings.md"), "utf8"), /## F1[\s\S]*f0/);
	s.say("p2-execute");
	await until(() => s.host.state.plans[1].status === "merged", "the second merge");
	assert.ok(s.sim.opened.includes("p2-sync"));
	const launch = fs.readFileSync(s.dir.step("p2-sync").launch, "utf8");
	assert.match(launch, /these plans merged:\n- plan 1 `a`: did p1-execute/);
	assert.match(launch, /export SIM='yes'\n[\s\S]*'--sim'/);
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

test("a question and a report are found long before the timer", async (t) => {
	const s = setUp(t, {}, { tick_ms: HOUR });
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the step");
	await ticks(10); // no look is due any more
	const id = "p1-plan-q1";
	const question: QuestionFile = { id, step: "p1-plan", text: "A or B?", asked: "2026-01-01T00:00:00Z", answer: null };
	writeJson(s.dir.question(id), question);
	await until(() => s.host.state.questions.length > 0, "the question in the state", 5000);
	await ticks(10);
	s.say("p1-plan", { status: "blocked" });
	await until(() => !!s.problem(), "the report in the state", 5000);
});

test("a step whose pi is gone is opened again twice, then it is failed", async (t) => {
	const s = setUp(t);
	const launches: string[] = [];
	const paused = path.join(s.agent_dir, "state/spec-runner-paused");
	s.sim.onOpen = (step) => {
		if (step !== "p1-plan") return;
		launches.push(fs.readFileSync(s.dir.step(step).launch, "utf8"));
		assert.ok(!fs.existsSync(path.join(paused, s.step(step)!.session_id)), "auto-resume's file is from the last time");
		write(paused, { [s.step(step)!.session_id]: "" });
	};
	s.sim.play = () => "gone";
	s.host.start();
	await until(() => !!s.problem(), "the problem");
	assert.equal(s.openings("p1-plan"), 3);
	const { session_id } = s.step("p1-plan")!;
	assert.ok(launches.every((text) => text.includes(`'--session-id' '${session_id}'`)));
	assert.deepEqual(launches.map((text) => text.includes("Your session was closed (its process is gone)")), [false, true, true]);
	const report = s.report("p1-plan")!;
	assert.deepEqual([report.status, report.notes], ["failed", "the pane of p1-plan"]);
	assert.match(report.summary, /its process is gone, after 2 reopenings/);
	assert.ok(!isOpen(s.sim, "p1-plan"));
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
	await s.minutes(31);
	await until(() => s.sim.opened.length === 2, "the second window");
	assert.deepEqual([lived, s.step("p1-plan")!.reopened], [[false], 1]);
});

test("a step whose subagents work in a folder that the setup names is not quiet", async (t) => {
	const tmp = makeTmp(t);
	const s = setUp(t, { setup: { ...withChecks(), env: { TMPDIR: "/not/there" }, lane_env: [{ TMPDIR: tmp }] } });
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the window");
	const status = { state: "running", pid: process.pid, bootId: bootId(), sessionId: s.step("p1-plan")!.session_id };
	write(tmp, { "pi-subagents-uid-1/async-subagent-runs/r1/status.json": JSON.stringify(status) });
	await s.minutes(20);
	const mtime = new Date(Date.now() + s.clock.ahead);
	fs.utimesSync(path.join(tmp, "pi-subagents-uid-1/async-subagent-runs/r1/status.json"), mtime, mtime);
	await s.minutes(20);
	await ticks(5);
	assert.deepEqual([s.sim.opened, s.step("p1-plan")!.reopened], [["p1-plan"], 0]);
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
		const alive = s.sim.alive.bind(s.sim);
		let looks = 0; // since the night, once it has come
		s.sim.alive = (handle) => (looks++, alive(handle));
		sleep(s, () => void ([s.clock.ahead, looks] = [9 * HOUR, 0]));
		// Not a fixed time: each look waits for `ps`, which is slow on a busy computer. The sixth begins when five have ended.
		await until(() => s.clock.ahead > 0 && looks > 5, "five looks after the night");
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

/**
 * Rex restarts after each open of `step`, before the host has the handle: it sees that window only as a restored one.
 * closes: the handles that `close` got. stuck: the windows of `step` do not close. close: the real one.
 */
function restarting(s: ReturnType<typeof setUp>, step: string, before = () => {}) {
	const [open, close] = [s.sim.open.bind(s.sim), s.sim.close.bind(s.sim)];
	const made = { closes: [] as string[], stuck: false, close };
	s.sim.open = async (...args) => {
		const handle = await open(...args);
		if (args[2] !== step) return handle;
		before();
		await s.sim.restart();
		return handle;
	};
	s.sim.close = async (handle) => {
		made.closes.push(handle);
		if (made.stuck && s.sim.windows.get(handle)?.step === step) throw new Error(`window ${handle} stays open`);
		await close(handle);
	};
	return made;
}

// A step that is given up is a problem that holds its plan: no other window opens. After a report the next step's does, so these tests name the step's own.
test("a Rex tab that came back as a shell is closed before its step is opened again, and when the step is given up", async (t) => {
	const s = setUp(t);
	s.sim.kind = "rex";
	const { closes } = restarting(s, "p1-plan");
	s.host.start();
	await until(() => !!s.problem(), "the problem");
	assert.deepEqual(closes.slice(0, 3), ["block:1", "block:2", "block:3"]);
	assert.deepEqual([s.openings("p1-plan"), isOpen(s.sim, "p1-plan"), s.report("p1-plan")!.status], [3, false, "failed"]);
});

test("a Rex tab that came back as a shell is closed when its step's report is taken", async (t) => {
	const s = setUp(t);
	s.sim.kind = "rex";
	const { closes } = restarting(s, "p1-execute", () => s.say("p1-execute"));
	s.host.start();
	await until(() => s.sim.opened.includes("p1-review1"), "the step after it");
	assert.ok(closes.includes("block:2"), `closed: ${closes}`);
	assert.deepEqual([isOpen(s.sim, "p1-execute"), s.step("p1-execute")!.reopened], [false, 0]);
});

test("a Rex tab that cannot be closed stops none of this: the reopening and the giving up", async (t) => {
	const s = setUp(t);
	s.sim.kind = "rex";
	const made = restarting(s, "p1-plan");
	made.stuck = true;
	s.host.start();
	await until(() => !!s.problem(), "the problem");
	assert.deepEqual([s.openings("p1-plan"), s.host.state.warnings], [3, []]);
	s.sim.close = made.close;
});

test("a Rex tab that cannot be closed stops none of this: the report", async (t) => {
	const s = setUp(t);
	s.sim.kind = "rex";
	const made = restarting(s, "p1-execute", () => s.say("p1-execute"));
	made.stuck = true;
	s.host.start();
	await until(() => s.sim.opened.includes("p1-review1"), "the step after it");
	assert.deepEqual([s.step("p1-execute")!.reopened, s.host.state.warnings], [0, []]);
	s.sim.close = made.close;
});

test("a tmux window whose shell has ended is left alone when its step is opened again", async (t) => {
	const s = setUp(t);
	const { closes } = restarting(s, "p1-plan");
	s.host.start();
	await until(() => !!s.problem(), "the problem");
	const own = ["@1", "@2", "@3"];
	assert.deepEqual([own.filter((handle) => closes.includes(handle)), own.filter((handle) => s.sim.windows.has(handle))], [[], own]);
});

test("a step whose window does not open is failed the second time", async (t) => {
	const s = setUp(t);
	s.sim.open = async () => {
		throw new Error("no server");
	};
	s.host.start();
	await until(() => !!s.problem(), "the problem");
	const failed = s.recorded.filter((e) => e.type === "launch_failed" && e.step === "p1-plan");
	assert.deepEqual(failed.map((e) => e.type === "launch_failed" && e.reason), ["no server", "no server"]);
});

test("an event whose line for the activity log cannot be made is recorded all the same, and is no trouble of the run", async (t) => {
	const s = setUp(t);
	const open = s.sim.open.bind(s.sim);
	s.sim.open = async (mux, session, step, cwd) => {
		if (step !== "log") throw "no server"; // no Error: the event's reason is no text, and its line cannot be made
		return open(mux, session, step, cwd);
	};
	s.host.start();
	await until(() => !!s.problem(), "the problem");
	assert.equal(s.recorded.filter((e) => e.type === "launch_failed").length, 2);
	assert.deepEqual(s.shown.filter((text) => /Cannot read|undefined/.test(text)), []);
});

test("a planner whose plan file is gone is a problem", async (t) => {
	const s = setUp(t);
	s.sim.play = () => ({ plan_path: path.join(s.repo, "gone.md") });
	s.host.start();
	await until(() => !!s.problem(), "the problem");
	assert.equal(s.problem(), "p1-plan names no plan file");
});

const skip = process.getuid?.() === 0 && "root writes everywhere";
test("an event that cannot be saved is saved later, and nothing starts before", { skip }, async (t) => {
	const s = setUp(t);
	s.sim.play = (step) => (step === "p1-plan" ? {} : "silent");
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

test("a step that waited for room on the disk is as old as its window", { skip }, async (t) => {
	const s = setUp(t, {}, {
		recorded: (event) => {
			if (event.type === "reported" && event.step === "p1-plan") fs.chmodSync(s.dir.root, 0o500);
		},
	});
	atEnd(t, () => fs.chmodSync(s.dir.root, 0o700));
	s.sim.play = (step) => (step === "p1-execute" ? "silent" : {});
	s.host.start();
	await until(() => s.shown.length > 0, "a word about it");
	await s.minutes(40);
	assert.deepEqual(s.sim.opened, ["p1-plan"]);
	fs.chmodSync(s.dir.root, 0o700);
	await until(() => !!s.step("p1-execute")?.handle, "the step");
	await ticks(10);
	assert.deepEqual([s.sim.opened, s.step("p1-execute")!.reopened], [["p1-plan", "p1-execute"], 0]);
	assert.deepEqual(s.log().reduce(apply, s.run), loadState(s.dir));
});

test("a reopening that could not be saved is thought over again", { skip }, async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the window");
	fs.chmodSync(s.dir.root, 0o500);
	atEnd(t, () => fs.chmodSync(s.dir.root, 0o700));
	await s.minutes(31);
	await until(() => s.shown.length > 0, "a word about it");
	const { asked } = s.clock;
	await ticks(10);
	assert.ok(s.clock.asked - asked < 60, `one try for each tick, not ${s.clock.asked - asked} looks at the clock`);
	const { state } = s.dir.step("p1-plan");
	writeJson(state, { ...readJson<StepState>(state), at: new Date(Date.now() + s.clock.ahead).toISOString() }); // it goes on working
	await ticks(3); // a look that saw it quiet ends
	fs.chmodSync(s.dir.root, 0o700);
	await ticks(10);
	assert.deepEqual([s.sim.opened, s.step("p1-plan")!.reopened], [["p1-plan"], 0]);
	assert.deepEqual(s.log().reduce(apply, s.run), loadState(s.dir));
});

test("a state file that is no JSON counts as missing", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "gone";
	s.sim.onOpen = (step) => fs.writeFileSync(s.dir.step(step).state, "");
	s.host.start();
	await until(() => !!s.problem(), "the problem");
	assert.deepEqual([s.openings("p1-plan"), s.report("p1-plan")!.status, s.shown], [3, "failed", []]);
});

test("a process file that is no JSON counts as no record", async (t) => {
	const s = setUp(t);
	s.sim.play = (step, time) => (step === "p1-plan" && time === 1 ? "silent" : {});
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the window");
	fs.writeFileSync(s.dir.step("p1-plan").process, "");
	await s.minutes(3);
	await until(() => s.sim.opened.includes("p1-execute"), "the next step");
	assert.deepEqual([s.sim.opened.slice(0, 3), s.step("p1-plan")!.reopened, s.shown], [["p1-plan", "p1-plan", "p1-execute"], 1, []]);
});

for (const refused_stop of [null, { words: "too dear", evidence: "it costs 250" }])
	test(`a report that is no JSON is a ${refused_stop ? "stop to look at, when one was refused" : "failed one"}`, async (t) => {
		const s = setUp(t);
		s.sim.play = () => "silent";
		s.host.start();
		await until(() => !!s.step("p1-plan")?.handle, "the window");
		const files = s.dir.step("p1-plan");
		writeJson(files.state, { ...readJson<StepState>(files.state), refused_stop });
		s.say("p1-plan");
		fs.writeFileSync(files.report, "{ torn");
		await until(() => s.step("p1-plan")!.report !== null, "the end of the step");
		const { status, summary, stop } = s.step("p1-plan")!.report!;
		assert.deepEqual([status, stop], refused_stop ? ["stop", { ...refused_stop, in_spec: false }] : ["failed", undefined]);
		assert.match(summary, /report\.json is not JSON/);
		assert.equal(fs.readFileSync(`${files.report}.bad`, "utf8"), "{ torn");
	});

test("an answer reaches its step also when the question's file is no JSON any more", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the step");
	const question: QuestionFile = { id: "p1-plan-q1", step: "p1-plan", text: "A or B?", asked: "2026-01-01T00:00:00Z", answer: null };
	const file = s.dir.question(question.id);
	writeJson(file, question);
	await until(() => s.host.state.questions.length > 0, "the question in the state");
	fs.writeFileSync(file, "");
	const answer: Answer = { kind: "answer", text: "B", choices: [] };
	s.host["send"]({ type: "decided", decision: { kind: "answer", question: question.id }, answer });
	await until(() => s.host.state.questions[0].delivered, "the answer's delivery");
	assert.deepEqual(readJson(file), { ...question, asked: s.host.state.questions[0].asked, answer: "B" });
});

test("a wake that came while a look failed is not lost", { skip }, async (t) => {
	let looks = 0;
	const s = setUp(t, {}, {
		tick_ms: HOUR,
		draft: () => {
			if (!fs.existsSync(s.dir.question("p1-plan-q1"))) return "";
			if (looks++) fs.chmodSync(s.dir.questions, 0o700);
			else s.host.wake();
			return "";
		},
	});
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the step");
	await ticks(5); // nothing is under way now
	atEnd(t, () => fs.chmodSync(s.dir.questions, 0o700));
	s.host["watchers"].splice(0).forEach((watcher) => watcher.close()); // only the wake counts here
	writeJson(s.dir.question("p1-plan-q1"), { id: "p1-plan-q1", step: "p1-plan", text: "?", asked: "", answer: null });
	fs.chmodSync(s.dir.questions, 0o500);
	s.host["send"]({ type: "asked", id: "p1-plan-q1", step: "p1-plan", text: "?" });
	s.host["send"]({
		type: "decided", decision: { kind: "answer", question: "p1-plan-q1" }, answer: { kind: "answer", text: "B", choices: [] },
	});
	s.host.wake();
	await until(() => s.host.state.questions[0].delivered, "a second look", 5000);
	assert.match(s.shown.join(), /EACCES/);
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

test("a plan that the host before had begun is tried again at most five times", async (t) => {
	const start = { do: "start_plan", plan: 1, lane: 0 } as const;
	const plan = { ...newPlan(1, "split", draft("a")), status: "running" as const, lane: 0 };
	const s = setUp(t, { plans: [plan], doing: [{ work: start, since: "2026-01-01T00:00:00Z" }] }, { retry_ms: 1 });
	write(s.repo, { ".worktrees/demo-1-a/a.txt": "" });
	const workOn = s.host["workOn"].bind(s.host);
	let tries = 0;
	s.host["workOn"] = (work) => {
		if (work.do === "start_plan") tries++;
		return workOn(work);
	};
	s.host.start();
	await until(() => s.recorded.some((e) => e.type === "start_failed"), "the failure");
	assert.deepEqual([tries, s.host.state.problems!.map((p) => [p.kind, p.plan])], [6, [["start", 1]]]);
});

test("a plan that this host starts is not tried again", async (t) => {
	const s = setUp(t, {}, { retry_ms: 1 });
	write(s.repo, { ".worktrees/demo-1-a/a.txt": "" });
	s.host.start();
	await until(() => s.recorded.some((e) => e.type === "start_failed"), "the failure");
	assert.deepEqual(s.host.state.problems!.map((p) => [p.kind, p.plan]), [["start", 1]]);
});

/** The host before had begun to merge the run into the main branch. The run changed a.txt. */
function mergingMain(t: T, retry_ms: number) {
	const at = "2026-01-01T00:00:00Z";
	const s = setUp(t, {
		plans: [{ ...newPlan(1, "split", draft("a")), status: "merged" }],
		resumed: [{ ended: at, at, by: "merge", text: "" }],
		deliveries: [{ d: 1, moved: false, conflict: null, steps: [], checks: { stage: "main", results: [], prompts: [], compared: [], changes: 0, after: null }, result: null }],
		doing: [{ work: { do: "merge_main" }, since: at }],
	}, { retry_ms });
	const head = commit(s.run.integration_worktree, { "a.txt": "run" });
	const audit = { g: 1, commit: head, steps: [], file: null, gaps: [], checks: null, closed: true, gap_plan: null, incomplete: false, checked_stops: [] };
	Object.assign(s.host.state, { head, audits: [audit], opening: { text: "Done." } });
	return s;
}

test("a merge into the main branch that git of the host before was still doing is waited for", async (t) => {
	const s = mergingMain(t, 1);
	const lock = path.join(s.repo, ".git/index.lock");
	fs.writeFileSync(lock, "");
	const workOn = s.host["workOn"].bind(s.host);
	s.host["workOn"] = async (work) => {
		const event = await workOn(work);
		fs.rmSync(lock, { force: true }); // that git ends after the first try
		return event;
	};
	s.host.start();
	await until(() => s.host.state.deliveries[0].result !== null, "the end of the merge");
	const { result } = s.host.state.deliveries[0];
	assert.ok(result && "commit" in result, JSON.stringify(result));
	assert.deepEqual([result.commit, fs.readFileSync(path.join(s.repo, "a.txt"), "utf8")], [git(s.repo, "rev-parse", "main"), "run"]);
});

for (const [name, file, first] of [
	["that git's lock refuses is tried again only when the host before had begun it", ".git/index.lock", 6],
	["that the owner's own file refuses is not tried again", "a.txt", 1],
] as const) test(`a merge into the main branch ${name}`, async (t) => {
	const s = mergingMain(t, 1);
	write(s.repo, { [file]: "mine" });
	const workOn = s.host["workOn"].bind(s.host);
	let tries = 0;
	s.host["workOn"] = (work) => {
		if (work.do === "merge_main") tries++;
		return workOn(work);
	};
	s.host.start();
	await until(() => s.host.state.ended !== null, "the refusal");
	assert.equal(tries, first);
	s.host.ownerSpoke();
	assert.deepEqual(s.host.order({ do: "integrate" }), []);
	await until(() => s.host.state.ended !== null, "the next refusal");
	assert.equal(tries, first + 1);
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

test("the next host on the run goes on in the same activity log", async (t) => {
	const s = setUp(t);
	s.sim.play = (step) => (step === "p1-plan" ? "silent" : {});
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the step");
	await s.host.stop();
	const first = fs.readFileSync(s.dir.activity, "utf8");
	assert.ok(first.endsWith("[p1-plan] === opened in @1\n"), first);

	const next = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, show() {}, tick_ms: TICK,
	});
	atEnd(t, () => next.stop());
	next.start();
	s.say("p1-plan"); // a report without a plan's path: the line names the problem too
	await until(() => stepOf(next.state, "p1-plan")!.step.report !== null, "its report");
	const log = fs.readFileSync(s.dir.activity, "utf8");
	assert.ok(log.startsWith(first) && /^\[p1-plan\] === reported done, \d+ s — problem P1\n/.test(log.slice(first.length)), log);
});

test("a host needs a run", (t) => {
	const s = setUp(t);
	fs.rmSync(s.dir.state);
	const options = { root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, show() {} };
	assert.throws(() => new RunHost(options), /there is no run in/);
});

test("host.note updates the variables of the setup for subsequent step launches", async (t) => {
	const s = setUp(t, { setup: { ...withChecks(), env: { OLD: "1", KEEP: "a" } } });
	s.sim.play = (step) => (step === "p1-plan" ? "silent" : {});
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "p1-plan launched");
	assert.deepEqual(s.host.note({ notes: ["Docker moved."], changes: [], choices: [], setup: { env: { DOCKER_HOST: "unix:///orb", OLD: null, KEEP: "b" } } }), []);
	assert.deepEqual(loadState(s.dir)!.setup!.env, { DOCKER_HOST: "unix:///orb", KEEP: "b" });
	const planFile = path.join(s.host.state.plans[0].worktree!, "docs/superpowers/plans/p1-plan.md");
	write(s.host.state.plans[0].worktree!, { "docs/superpowers/plans/p1-plan.md": "# plan\n" });
	s.say("p1-plan", { plan_path: planFile, recommended_executor: "executing-plans", recommended_executor_reason: "small" });
	await until(() => s.sim.opened.includes("p1-execute"), "p1-execute launched");
	const launch = fs.readFileSync(s.dir.step("p1-execute").launch, "utf8");
	assert.match(launch, /export DOCKER_HOST='unix:\/\/\/orb'/);
	assert.match(launch, /export KEEP='b'/);
	assert.doesNotMatch(launch, /export OLD=/);
});

/** The check `look`, first as a prompt, then as a command. */
const look = { name: "look", source: "AGENTS.md" };
const asPrompt: Setup = { ...withChecks(), checks: [{ ...look, at: ["plan"], paths: [], prompt: "/skill:look" }] };
const asCommand = { notes: ["A script looks now."], changes: [], choices: [], setup: { checks: [{ ...look, command: "true" }] } };

test("a check's session is not opened again once the check is a command: the command runs in its place", async (t) => {
	const s = setUp(t, { setup: asPrompt });
	s.sim.play = (step) => {
		if (step !== "p1-check1") return {};
		fs.rmSync(readJson<StepState>(s.dir.step(step).state)!.session_file!); // it had no conversation yet
		assert.deepEqual(s.host.note(asCommand), []);
		return "gone";
	};
	s.host.start();
	await until(() => s.host.state.plans[0].status === "merged", "the merge");
	assert.doesNotMatch(fs.readFileSync(s.dir.step("p1-check1").launch, "utf8"), /undefined/);
	assert.deepEqual([s.openings("p1-check1"), s.problem()], [1, undefined]);
	assert.deepEqual(s.host.state.plans[0].check_runs.at(-1)!.results.map((r) => [r.command, r.ok]), [["true", true]]);
});

test("a check's session that the host before had opened is closed when the check is a command by now", async (t) => {
	const s = setUp(t, { setup: asPrompt });
	s.sim.play = (step) => (step === "p1-check1" ? "silent" : {});
	s.sim.onOpen = (step) => void (step === "p1-check1" && s.host.stop());
	s.host.start();
	await until(() => s.sim.opened.includes("p1-check1"), "the window");
	await s.host.stop();
	const next = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, show() {}, tick_ms: TICK,
	});
	atEnd(t, () => next.stop());
	assert.deepEqual(next.note(asCommand), []);
	next.start();
	await until(() => next.state.plans[0].status === "merged", "the merge");
	assert.deepEqual([isOpen(s.sim, "p1-check1"), s.openings("p1-check1")], [false, 1]);
});

test("a check that became a command while its old window was closed gets no session", async (t) => {
	const look: Check = { name: "look", source: "AGENTS.md", at: ["plan"], paths: [], prompt: "/skill:look" };
	const s = setUp(t, { setup: { ...withChecks(), checks: [look] } });
	s.sim.play = (step, time) => {
		if (step !== "p1-check1" || time !== 1) return {};
		fs.rmSync(readJson<StepState>(s.dir.step(step).state)!.session_file!); // it had no conversation yet
		return "gone"; // so it is opened again, and its old window is closed first
	};
	const close = s.sim.close.bind(s.sim);
	let noted = false;
	s.sim.close = async (handle) => {
		if (!noted && s.sim.windows.get(handle)?.step === "p1-check1") {
			noted = true;
			const setup = { checks: [{ name: "look", source: "AGENTS.md", command: "true" }] };
			assert.deepEqual(s.host.note({ notes: ["look is a command now"], changes: [], choices: [], setup }), []);
		}
		return close(handle);
	};
	s.host.start();
	await until(() => s.host.state.plans[0].status === "merged", "the merge");
	const failed = s.recorded.flatMap((e) => (e.type === "launch_failed" ? [[e.step, e.reason]] : []));
	assert.deepEqual(failed, [["p1-check1", "the check look is a command now"]]);
	assert.equal(s.openings("p1-check1"), 1);
});

test("host.order validates target_branch existence and records ordered.target", async (t) => {
	const s = setUp(t, {
		head: "c1",
		plans: [{ ...newPlan(1, "split", draft("a")), status: "merged" }],
		opening: { text: "Done." },
		ended: "2026-01-02T00:00:00Z",
	});
	s.host.ownerSpoke();
	assert.match(s.host.order({ do: "integrate", target_branch: "missing" }).join(), /Branch "missing" does not exist/);
	assert.equal(s.recorded.some((e) => e.type === "ordered"), false);
	git(s.repo, "branch", "release", s.run.base_commit);
	assert.deepEqual(s.host.order({ do: "integrate", target_branch: "release" }), []);
	assert.equal(s.host.state.deliveries.at(-1)!.target, "release");
});

test("refused delivery to a custom target_branch diffs Changes against target_branch, not main_branch", async (t) => {
	const s = setUp(t, {
		setup: withChecks("false"),
		plans: [{ ...newPlan(1, "split", draft("a")), status: "merged" }],
		opening: { text: "Done." },
		ended: "2026-01-02T00:00:00Z",
	});
	const head = commit(s.run.integration_worktree, { "run-change.txt": "run" });
	const audit = { g: 1, commit: head, steps: [], file: null, gaps: [], checks: null, closed: true, gap_plan: null, incomplete: false, checked_stops: [] };
	Object.assign(s.host.state, { head, audits: [audit] });
	git(s.repo, "checkout", "-b", "release");
	commit(s.repo, { "release-only.txt": "from release" });
	git(s.repo, "checkout", "main");

	s.host.ownerSpoke();
	assert.deepEqual(s.host.order({ do: "integrate", target_branch: "release" }), []);
	s.host.start();
	await until(() => s.host.state.ended !== null, "the refused delivery");
	const report = fs.readFileSync(s.dir.report, "utf8");
	assert.ok(report.includes("Not merged into `release`"), report);
	assert.ok(report.includes("run-change.txt"), report);
	assert.ok(!report.includes("release-only.txt"), report);
});

test("RunHost applies carried < setup.env < lane_env < step-required & runner overrides, including careFor TMPDIR", async (t) => {
	const tmp = makeTmp(t);
	const s = setUp(
		t,
		{
			setup: {
				...withChecks(),
				env: { PORT: "4000", PI_HIDE_STATUS: "0", SPEC_RUNNER_ROLE: "bogus", PI_CODING_AGENT_DIR: "/repo" },
				lane_env: [{ TMPDIR: tmp }],
			},
		},
		{ env: { DOCKER_HOST: "unix:///orb", PORT: "3000", TMPDIR: "/shell-tmp", PI_CODING_AGENT_DIR: "/runner", SPEC_RUNNER_ROLE: "wrong" } },
	);
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "p1-plan launched");
	const launch = fs.readFileSync(s.dir.step("p1-plan").launch, "utf8");
	assert.match(launch, /^export DOCKER_HOST='unix:\/\/\/orb'$/m);
	assert.match(launch, /^export PORT='4000'$/m);
	assert.ok(launch.split("\n").includes(`export TMPDIR='${tmp}'`), launch);
	assert.match(launch, /^export PI_HIDE_STATUS='1'$/m);
	assert.match(launch, /^export PI_PROGRAM_STATUS='0'$/m);
	assert.match(launch, /^export PI_CODING_AGENT_DIR='\/runner'$/m);
	assert.match(launch, /^export SPEC_RUNNER_ROLE='\{.*"step":"p1-plan".*\}'$/m);

	// careFor must also let lane_env TMPDIR override carried TMPDIR when finding subagents:
	const status = { state: "running", pid: process.pid, bootId: bootId(), sessionId: s.step("p1-plan")!.session_id };
	const statusFile = path.join(tmp, "pi-subagents-uid-1/async-subagent-runs/r1/status.json");
	write(tmp, { "pi-subagents-uid-1/async-subagent-runs/r1/status.json": JSON.stringify(status) });
	await s.minutes(20);
	const mtime = new Date(Date.now() + s.clock.ahead);
	fs.utimesSync(statusFile, mtime, mtime);
	await s.minutes(20);
	await ticks(5);
	assert.equal(s.step("p1-plan")!.reopened, 0);
});

test("model_config takes effect on newly launched and reopened steps without restarting the run", async (t) => {
	let current = { model: "first/m1", thinking: "medium" };
	const s = setUp(t, {}, { model_config: () => current });
	s.sim.play = (step) => (step === "p1-plan" ? "gone" : "silent");
	s.host.start();
	await until(() => s.openings("p1-plan") === 1, "first open");
	assert.match(fs.readFileSync(s.dir.step("p1-plan").launch, "utf8"), /'--model' 'first\/m1' '--thinking' 'medium'/);

	// Change model/thinking before reopen:
	current = { model: "second/m2", thinking: "xhigh" };
	await until(() => s.openings("p1-plan") === 2, "reopened with new model");
	assert.match(fs.readFileSync(s.dir.step("p1-plan").launch, "utf8"), /'--model' 'second\/m2' '--thinking' 'xhigh'/);

	// Finish p1-plan and switch model again before p1-execute launches:
	current = { model: "third/m3", thinking: "low" };
	const planFile = path.join(s.host.state.plans[0].worktree!, "docs/superpowers/plans/p1-plan.md");
	write(s.host.state.plans[0].worktree!, { "docs/superpowers/plans/p1-plan.md": "# plan\n" });
	s.say("p1-plan", { plan_path: planFile, recommended_executor: "executing-plans", recommended_executor_reason: "small" });
	await until(() => s.sim.opened.includes("p1-execute"), "p1-execute launched");
	assert.match(fs.readFileSync(s.dir.step("p1-execute").launch, "utf8"), /'--model' 'third\/m3' '--thinking' 'low'/);
});

test("a brief sleep preserves prior awake quiet time instead of resetting it to zero", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the window");
	await s.minutes(25);
	assert.equal(s.step("p1-plan")!.reopened, 0);
	// 3-minute lid sleep (> tick_ms + SLEPT_MS = 2 min)
	s.clock.ahead += 3 * MIN;
	await ticks(3);
	await s.minutes(4);
	assert.equal(s.step("p1-plan")!.reopened, 0);
	await s.minutes(1);
	await until(() => s.step("p1-plan")!.reopened === 1, "reopened after 30 awake minutes");
});

test("a restarted RunHost does not count pre-startup downtime against running steps", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.step("p1-plan")?.handle, "the window");
	await s.host.stop();
	// 40 minutes pass with no host watching (or computer asleep)
	s.clock.ahead += 40 * MIN;
	const next = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false },
		show() {}, tick_ms: TICK, now: () => (s.clock.asked++, Date.now() + s.clock.ahead),
	});
	atEnd(t, () => next.stop());
	next.start();
	await ticks(5);
	assert.equal(stepOf(next.state, "p1-plan")!.step.reopened, 0);
	await s.minutes(29);
	assert.equal(stepOf(next.state, "p1-plan")!.step.reopened, 0);
	await s.minutes(1);
	await until(() => stepOf(next.state, "p1-plan")!.step.reopened === 1, "reopened after 30 awake minutes post-restart");
});

test("the log window opens once when a host starts on the run, and the conversation gets one line", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => s.told.length === 1, "the line");
	assert.deepEqual([s.sim.logs, s.told], [1, [sessionLine(s.run, s.dir)]]);
	assert.equal(
		s.told[0],
		"The run's session is open: `tmux attach -t '=demo:'`. Its tab `log` follows what the run does, and every step gets a tab there. " +
			`The tab stays after the run, until the run is merged. The log itself: \`${s.dir.activity}\``,
	);
	s.host.start(); // as an order does
	await s.host.stop();

	const told: string[] = [];
	const next = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, show: (text) => told.push(text), tick_ms: TICK,
	});
	atEnd(t, () => next.stop());
	next.start();
	await ticks(10);
	assert.deepEqual([s.sim.logs, told, s.sim.log !== null], [1, [], true]); // it is there: not opened again, and no line
});

test("a log window that cannot be opened is a warning, and the run goes on", async (t) => {
	const s = setUp(t);
	const open = s.sim.open.bind(s.sim);
	s.sim.open = async (mux, session, step, cwd) => {
		if (step === "log") throw new Error("no server");
		return open(mux, session, step, cwd);
	};
	s.host.start();
	await until(() => s.host.state.plans[0].status === "merged", "the merge");
	const warning = `The tab \`log\` of the run's session could not be opened: no server. The log itself: \`${s.dir.activity}\``;
	assert.deepEqual([s.host.state.warnings, s.shown, s.told], [[warning], [warning], []]);
});

/** A host that starts on the run of `s` after its first one, and the lines about the log window that it shows. */
function nextHost(t: T, s: ReturnType<typeof setUp>) {
	const told: string[] = [];
	const host = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, tick_ms: TICK,
		show: (text) => void (text === sessionLine(s.run, s.dir) && told.push(text)),
	});
	atEnd(t, () => host.stop());
	return { host, told };
}

test("a host that is stopped before the log window's shell has written its record does not wait for it: it closes the window, and the next host opens it and tells", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	const open = s.sim.open.bind(s.sim);
	s.sim.open = async (mux, session, step, cwd) => {
		const handle = await open(mux, session, step, cwd);
		if (step === "log") fs.rmSync(s.dir.log.process); // its shell is not that far yet
		return handle;
	};
	s.host.start();
	await until(() => s.sim.logs === 1, "the window");
	const from = Date.now();
	await s.host.stop();
	assert.ok(Date.now() - from < 2000, `stopped after ${Date.now() - from} ms`);
	assert.deepEqual([s.sim.log, s.told], [null, []]);

	s.sim.open = open;
	const next = nextHost(t, s);
	next.host.start();
	await until(() => next.told.length === 1, "the line");
	assert.deepEqual([s.sim.logs, s.sim.log !== null], [2, true]); // one window, and a line about it
});

test("a host that is stopped while the multiplexer opens the log window closes it by its handle, so that the next host tells of the window it opens", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	const open = s.sim.open.bind(s.sim);
	let opening = false;
	let go = () => {};
	s.sim.open = async (mux, session, step, cwd) => {
		if (step === "log") await new Promise<void>((resolve) => ([opening, go] = [true, resolve]));
		return open(mux, session, step, cwd);
	};
	s.host.start();
	await until(() => opening, "the call that opens it");
	const stopped = s.host.stop();
	go();
	await stopped;
	assert.deepEqual([s.sim.logs, s.sim.log, s.told], [1, null, []]); // its record was there: closed all the same, nobody was told of it

	s.sim.open = open;
	const next = nextHost(t, s);
	next.host.start();
	await until(() => next.told.length === 1, "the line");
	assert.deepEqual([s.sim.logs, s.sim.log !== null], [2, true]);
});

test("a log window that a stopped host cannot close stays, and the activity log says so", async (t) => {
	const s = setUp(t);
	s.sim.play = () => "silent";
	const open = s.sim.open.bind(s.sim);
	let opening = false;
	let go = () => {};
	s.sim.open = async (mux, session, step, cwd) => {
		if (step === "log") await new Promise<void>((resolve) => ([opening, go] = [true, resolve]));
		return open(mux, session, step, cwd);
	};
	const close = s.sim.close.bind(s.sim);
	s.sim.close = async (handle) => {
		if (handle === "@log1") throw new Error("no server");
		return close(handle);
	};
	s.host.start();
	await until(() => opening, "the call that opens it");
	const stopped = s.host.stop();
	go();
	await stopped;
	assert.deepEqual([s.sim.log !== null, s.told, s.shown, s.host.state.warnings], [true, [], [], []]); // a stopped host shows and records nothing
	const lines = fs.readFileSync(s.dir.activity, "utf8").split("\n");
	assert.ok(lines.includes("[log] === the tab `log` opened while its host stopped, and it could not be closed: no server"), lines.join("\n"));
});

test("the host tells the run's phase: under way from its start, ended with the report, left when it stops", async (t) => {
	const phases: RunPhase[] = [];
	const s = setUp(t, { opening: { text: "Look at a.txt." } }, { phase: (phase) => phases.push(phase) });
	s.host.start();
	await until(() => s.host.state.ended !== null, "the end");
	assert.deepEqual(phases, ["under_way", "ended"]);
	assert.equal(s.shown.length, 1); // the report is there when `ended` is told
	await s.host.stop();
	assert.deepEqual(phases, ["under_way", "ended", "left"]);

	const later: RunPhase[] = [];
	const next = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, tick_ms: TICK,
		show() {}, phase: (phase) => later.push(phase),
	});
	atEnd(t, () => next.stop());
	next.start();
	await ticks(10);
	assert.deepEqual(later, []); // a host on a run that has ended
	next.ownerSpoke();
	assert.deepEqual(next.order({ do: "feedback", scope: "Make it blue.", paths: ["."] }), []);
	assert.deepEqual(later, ["under_way"]);
});

test("a phase that cannot be told stops nothing", async (t) => {
	let asked = 0;
	const s = setUp(t, { opening: { text: "Look at a.txt." } }, { phase: () => { asked++; throw new Error("no terminal"); } });
	s.host.start();
	await until(() => s.host.state.ended !== null, "the end");
	assert.deepEqual(s.shown, [fs.readFileSync(s.dir.report, "utf8")]);
	await s.host.stop();
	assert.equal(asked, 3);
});

test("the log window stays when the run has ended; a host that starts on the ended run does not open it again, and an order that makes the run go on does", async (t) => {
	const s = setUp(t, { opening: { text: "Look at a.txt." } });
	s.host.start();
	await until(() => s.host.state.ended !== null, "the end");
	await s.host.stop();
	assert.deepEqual([s.sim.logs, s.sim.log !== null, s.told.length], [1, true, 1]);

	await s.sim.close(readJson<StepProcess>(s.dir.log.process)!.handle); // the owner closes it
	const told: string[] = [];
	const next = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: s.sim, model: { ask() {}, abort() {}, busy: () => false }, tick_ms: TICK,
		show: (text) => void (text === sessionLine(s.run, s.dir) && told.push(text)),
	});
	atEnd(t, () => next.stop());
	next.start();
	await ticks(10);
	assert.deepEqual([s.sim.logs, s.sim.log, told], [1, null, []]);

	next.ownerSpoke();
	assert.deepEqual(next.order({ do: "feedback", scope: "Make it blue.", paths: ["."] }), []);
	await until(() => told.length === 1, "the line");
	assert.deepEqual([s.sim.logs, s.sim.log !== null], [2, true]);
});
