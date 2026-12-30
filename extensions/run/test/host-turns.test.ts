import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import type { Order } from "../core/after.ts";
import { apply } from "../core/apply.ts";
import { newPlan } from "../core/plans.ts";
import type { Answer, RunEvent } from "../core/protocol.ts";
import type { RunState, Setup } from "../core/state.ts";
import { type HostOptions, type Model, RunHost } from "../host/host.ts";
import { sessionLine } from "../host/start.ts";
import { loadState, writeJson } from "../io/dir.ts";
import type { QuestionFile } from "../step/wait.ts";
import { draft as planDraft, stopAt } from "./host.ts";
import { aDraft, type T, until } from "./repo.ts";
import { atEnd, Sim, SimModel, simRun } from "./sim.ts";

const MIN = 60_000, HOUR = 60 * MIN;
const TICK = 20;
const ticks = (n: number) => new Promise((resolve) => setTimeout(resolve, n * TICK));

/** A model that only takes notes. A turn begins with its text; how it goes on, the test says. */
class NotingModel implements Model {
	asked: string[] = [];
	aborted = 0;
	running = false;
	begins = true;
	host: RunHost | null = null;

	ask(text: string): void {
		this.asked.push(text);
		if (this.begins) this.begin();
	}
	/** Also for a turn that somebody else begins. */
	begin(): void {
		this.running = true;
		this.host!.turnStarted();
	}
	end(how: Parameters<RunHost["turnEnded"]>[0]): void {
		this.running = false;
		this.host!.turnEnded(how);
	}
	abort(): void {
		this.aborted++;
	}
	busy(): boolean {
		return this.running;
	}
}

/** With these a run begins with its first decision. */
const NEW: Partial<RunState> = { setup: null, baseline: null, plans: [] };

/** A run with a host that has not started, and a clock that the test moves. */
function setUp<M extends Model = NotingModel>(
	t: T,
	x: Partial<RunState> = NEW,
	{ model = new NotingModel() as Model as M, draft = () => "", ...options }: Partial<HostOptions> & { model?: M } = {},
) {
	const s = simRun(t, x);
	const sim = new Sim(t, s.dir);
	const clock = { ahead: 0, looks: 0 };
	const [shown, told, recorded]: [string[], string[], RunEvent[]] = [[], [], []]; // told: the line about the log window
	const host = new RunHost({
		root: s.dir.root, agent_dir: s.agent_dir, mux: sim, model, tick_ms: TICK,
		show: (text) => void (text === sessionLine(s.run, s.dir) ? told : shown).push(text),
		now: () => Date.now() + clock.ahead, draft: () => (clock.looks++, draft()), recorded: (event) => recorded.push(event), ...options,
	});
	const look = async () => {
		const { looks } = clock;
		await until(() => clock.looks > looks, "a look at the model's turn");
	};
	if (model instanceof NotingModel) model.host = host;
	atEnd(t, () => host.stop());
	return {
		...s, sim, clock, shown, told, recorded, host, model, look,
		/** The host sees each minute, or it would take them for a sleep. */
		async minutes(n: number) {
			for (let i = 0; i < n; i++) {
				clock.ahead += MIN;
				await look();
			}
		},
		endings: () => recorded.flatMap((e) => (e.type === "turn_ended" ? [e.ending] : [])),
		count: (type: RunEvent["type"]) => recorded.filter((e) => e.type === type).length,
		/** Nothing can be saved until the returned function is called. */
		fullDisk() {
			const free = () => fs.chmodSync(s.dir.root, 0o700);
			fs.chmodSync(s.dir.root, 0o500);
			atEnd(t, free);
			return free;
		},
	};
}

/** The host has asked its first question, and the model works on it. */
async function askedOnce(...[t, x, options]: Parameters<typeof setUp<NotingModel>>) {
	const s = setUp(t, x, options);
	s.host.start();
	await until(() => s.model.asked.length === 1, "the first question");
	return s;
}

/** p1-execute runs and waits for the answer to its question, and the model works on it. */
async function questionOfExecute(t: T, { begins = true, ...options }: Pick<HostOptions, "draft"> & { begins?: boolean } = {}) {
	const s = setUp(t, {}, options);
	s.model.begins = begins;
	s.sim.play = (step) => (step === "p1-execute" ? "silent" : {});
	s.host.start();
	await until(() => !!s.host.state.plans[0].steps[1]?.handle, "the step");
	const question: QuestionFile = { id: "q1", step: "p1-execute", text: "A or B?", asked: "2026-01-01T00:00:00Z", answer: null };
	writeJson(s.dir.question("q1"), question);
	await until(() => s.model.asked.length === 1, "the question");
	return {
		...s,
		/** Its report leaves another decision. */
		async stops() {
			const report = { ...aDraft(stopAt("too dear", false)), step: "p1-execute" };
			writeJson(s.dir.step("p1-execute").report, report);
			await s.sim.close(s.host.state.plans[0].steps[1].handle!);
			await until(() => !!s.host.state.plans[0].steps[1].report, "the step's end");
		},
	};
}

const noChecks: Setup = { install_command: null, checks: [], env: {}, lane_env: [{}], pi_flags: [] };
const setupAnswer: Answer = { kind: "setup", setup: noChecks, choices: [] };
const wrongAnswer: Answer = { kind: "split", plans: [], choices: [] };

test("the first decision is asked once, with its files", async (t) => {
	const s = await askedOnce(t);
	await ticks(5);
	assert.equal(s.model.asked.length, 1);
	assert.match(s.model.asked[0], /^Decision: setup\. Answer with `run_setup`/);
	assert.ok(s.model.asked[0].includes(s.repo));
	assert.deepEqual(s.host.state.decision, { decision: { kind: "setup" }, turn: true, missed: 0, refused: 0 });
});

test("two reminders, then the fallback", async (t) => {
	const model = new SimModel();
	model.answer = () => "none";
	const s = setUp(t, NEW, { model });
	model.use(s.host);
	s.host.start();
	await until(() => s.host.state.ended !== null, "the end");
	assert.deepEqual(model.asked.map((text) => text.split(":")[0]), [
		"Decision", "Reminder 1 of 2", "Reminder 2 of 2", "Decision", "Reminder 1 of 2", "Reminder 2 of 2",
	]);
	assert.match(model.asked[2], /Decision: setup/);
	assert.match(model.asked[3], /^Decision: finish/);
	assert.equal(s.host.state.halt?.why, "setup");
	assert.match(fs.readFileSync(s.dir.report, "utf8"), /^# demo: halted/);
});

test("five refused answers bring the fallback in the middle of the turn", async (t) => {
	const s = await askedOnce(t);
	const said = Array.from({ length: 5 }, () => s.host.answer(wrongAnswer));
	const wrong = "The open decision is setup, not split.";
	const settled = "This decision is settled without you now. End your turn.";
	assert.deepEqual(said, [[wrong], [wrong], [wrong], [wrong], [wrong, settled]]);
	await until(() => s.model.aborted > 0, "the end of the turn");
	await ticks(5);
	assert.deepEqual([s.model.aborted, s.host.state.halt?.why, s.model.asked.length], [1, "setup", 1]);
	s.model.end("other");
	await until(() => s.model.asked.length === 2, "the next decision");
	assert.match(s.model.asked[1], /^Decision: finish/);
	assert.equal(s.host.state.decision?.missed, 0);
});

test("a call that Pi refused counts", async (t) => {
	const s = await askedOnce(t);
	const said = Array.from({ length: 5 }, () => s.host.refused());
	assert.deepEqual(said, [[], [], [], [], ["This decision is settled without you now. End your turn."]]);
	await until(() => s.host.state.halt !== null, "the fallback");
	assert.deepEqual([s.host.state.halt?.why, s.count("call_refused")], ["setup", 5]);
	assert.deepEqual(s.host.refused(), []);
	assert.equal(s.count("call_refused"), 5);
});

test("a good answer is applied, and its turn may end as it likes", async (t) => {
	const s = await askedOnce(t);
	assert.deepEqual(s.host.answer(setupAnswer), []);
	assert.deepEqual([s.host.state.setup, s.host.state.decision], [noChecks, null]);
	await until(() => s.host.state.baseline !== null, "the baseline");
	await ticks(5);
	assert.deepEqual([s.model.aborted, s.model.asked.length], [0, 1]);
	s.model.end("completed");
	await until(() => s.model.asked.length === 2, "the next decision");
	assert.match(s.model.asked[1], /^Decision: split/);
	assert.deepEqual(s.endings(), []);
});

test("an error after the answer was applied marks nothing: the next decision is asked", async (t) => {
	const s = await askedOnce(t);
	assert.deepEqual(s.host.answer(setupAnswer), []);
	await until(() => s.host.state.baseline !== null, "the baseline");
	s.model.end("error");
	await until(() => s.model.asked.length === 2, "the next decision");
	assert.match(s.model.asked[1], /^Decision: split/);
	assert.deepEqual([s.endings(), s.host.state.decision?.errored], [[], undefined]);
});

test("a turn that ends with an error is asked again after a turn that completes, and not after one that errors or is aborted", async (t) => {
	const s = await questionOfExecute(t);
	s.model.end("error");
	await s.minutes(40);
	for (const how of ["error", "other"] as const) {
		s.model.begin(); // not the host's
		s.model.end(how);
		await ticks(5);
	}
	const { missed, errored } = s.host.state.decision!;
	assert.deepEqual([s.model.asked.length, missed, errored], [1, 0, true]);
	s.model.begin();
	s.model.end("completed");
	await until(() => s.model.asked.length === 2, "the question once more");
	assert.equal(s.model.asked[1], s.model.asked[0]); // without a reminder
	assert.deepEqual([s.endings(), s.count("turn_ok")], [["error"], 1]);
	s.model.end("error");
	await s.stops(); // its report is taken all the same
});

test("auto-resume can answer in a turn of its own", async (t) => {
	const s = await askedOnce(t);
	s.model.end("error");
	s.model.begin();
	assert.deepEqual(s.host.answer(setupAnswer), []);
	s.model.end("completed");
	await until(() => s.model.asked.length === 2, "the next decision");
	assert.deepEqual(s.endings(), ["error"]);
});

test("a turn for the owner does not count", async (t) => {
	const s = await askedOnce(t);
	s.model.end("completed");
	await until(() => s.model.asked.length === 2, "the reminder");
	s.host.ownerSpoke();
	s.model.end("completed");
	await until(() => s.model.asked.length === 3, "the same again");
	assert.match(s.model.asked[2], /^Reminder 1 of 2/);
	s.model.end("completed");
	await until(() => s.model.asked.length === 4, "the next reminder");
	assert.match(s.model.asked[3], /^Reminder 2 of 2/);
	assert.deepEqual(s.endings(), ["no_call", "restart", "no_call"]);
});

test("a decision that goes away takes its turn with it", async (t) => {
	const s = await questionOfExecute(t, { draft: () => "nobody touches this" });
	await s.stops();
	await until(() => s.model.aborted > 0, "the end of the turn");
	await ticks(5);
	assert.deepEqual([s.model.aborted, s.model.asked.length], [1, 1]);
	s.host.turnEnded("other");
	await ticks(5);
	assert.equal(s.model.asked.length, 1, "the model is still busy");
	s.model.running = false;
	await until(() => s.model.asked.length === 2, "the next decision");
	assert.match(s.model.asked[1], /^Decision: stop_check/);
	assert.deepEqual([s.host.state.decision?.missed, s.endings(), s.model.aborted], [0, [], 1]);
});

test("a decision that goes away before its turn has begun takes the turn with it too", async (t) => {
	const s = await questionOfExecute(t, { begins: false });
	await s.stops();
	await ticks(5);
	assert.deepEqual([s.model.aborted, s.model.asked.length], [0, 1]);
	s.model.begin();
	await until(() => s.model.aborted > 0, "the end of the turn");
	s.model.end("other");
	await until(() => s.model.asked.length === 2, "the next decision");
	assert.deepEqual([s.model.aborted, s.host.state.decision?.missed, s.endings()], [1, 0, []]);
});

test("a turn whose decision went away goes on while the owner is there", async (t) => {
	const s = await questionOfExecute(t);
	s.host.ownerSpoke();
	await s.stops();
	await s.minutes(28);
	assert.equal(s.model.aborted, 0);
	await s.minutes(3);
	assert.equal(s.model.aborted, 1);
});

test("a quiet turn is ended once, and an event keeps it alive", async (t) => {
	const s = await askedOnce(t);
	await s.minutes(20);
	s.host.turnEvent();
	await s.minutes(28);
	assert.equal(s.model.aborted, 0);
	await s.minutes(5);
	assert.equal(s.model.aborted, 1);
	s.model.end("other");
	await until(() => s.model.asked.length === 2, "the reminder");
	assert.match(s.model.asked[1], /^Reminder 1 of 2/);
	await s.minutes(31);
	assert.equal(s.model.aborted, 2);
});

test("a quiet turn is not ended while the owner types", async (t) => {
	let typed = "a draft from before";
	const s = await askedOnce(t, NEW, { draft: () => typed });
	await s.minutes(20);
	typed += "!";
	await s.look();
	await s.minutes(28);
	assert.equal(s.model.aborted, 0);
	await s.minutes(3);
	assert.equal(s.model.aborted, 1);
});

test("the end of a quiet turn is not taken for a second quiet one", async (t) => {
	const s = await askedOnce(t);
	await s.minutes(30);
	assert.equal(s.model.aborted, 1);
	s.host.turnEnded("other"); // the model is busy a moment longer
	await ticks(5);
	assert.deepEqual([s.model.aborted, s.model.asked.length], [1, 1]);
	s.model.running = false;
	await until(() => s.model.asked.length === 2, "the reminder");
});

/** A quiet turn has just been aborted. `calls`: what was saved as missed at each call of `stuck`. */
async function abortedOnce(t: T, options: Pick<HostOptions, "draft"> = {}) {
	const calls: (number | undefined)[] = [];
	const s = await askedOnce(t, NEW, { ...options, stuck: () => calls.push(loadState(s.dir)!.decision?.missed) });
	await s.minutes(30);
	assert.equal(s.model.aborted, 1);
	return { ...s, calls };
}

test("a turn that goes on for 5 minutes after its abort is told once, when it is saved as missed", async (t) => {
	const s = await abortedOnce(t);
	await s.minutes(4);
	assert.deepEqual([s.calls, s.endings()], [[], []]);
	await s.minutes(1);
	assert.deepEqual([s.calls, s.endings()], [[1], ["other"]]);
	await s.minutes(40);
	assert.deepEqual([s.calls, s.endings(), s.model.aborted, s.model.asked.length], [[1], ["other"], 1, 1]);
});

test("a stuck turn that is not the host's is told too", async (t) => {
	let calls = 0;
	const s = setUp(t, NEW, { stuck: () => calls++ });
	s.model.begin();
	s.host.start();
	await s.minutes(34);
	assert.deepEqual([s.model.aborted, calls], [1, 0]);
	await s.minutes(2);
	assert.deepEqual([calls, s.endings()], [1, []]);
});

test("a turn that ends in time after its abort is not stuck", async (t) => {
	const s = await abortedOnce(t);
	await s.minutes(4);
	s.model.end("other");
	await until(() => s.model.asked.length === 2, "the reminder");
	await s.minutes(20);
	assert.deepEqual([s.calls, s.host.state.decision?.missed], [[], 1]);
});

test("an aborted turn whose end is not told does not make the next one stuck", async (t) => {
	const s = await abortedOnce(t);
	s.model.running = false;
	await s.look();
	await s.minutes(1);
	await until(() => s.model.asked.length === 2, "the reminder");
	await s.minutes(20);
	assert.deepEqual([s.calls, s.endings()], [[], ["other"]]);
});

test("a stuck turn is left alone while the owner types", async (t) => {
	let typed = "";
	const s = await abortedOnce(t, { draft: () => typed });
	typed = "what is it doing?";
	await s.look();
	await s.minutes(28);
	assert.deepEqual([s.calls, s.endings()], [[], []]);
	await s.minutes(3);
	assert.deepEqual(s.calls, [1]);
});

test("a sleep right after the abort is no time in which the turn could end", async (t) => {
	const s = await abortedOnce(t);
	s.clock.ahead += 9 * HOUR;
	await s.look();
	await s.minutes(4);
	assert.deepEqual([s.calls, s.endings()], [[], []]);
	await s.minutes(1);
	assert.deepEqual(s.calls, [1]);
});

test("a night of sleep is no quiet turn, and none that did not begin", async (t) => {
	const s = await askedOnce(t);
	await ticks(3);
	s.clock.ahead += 9 * HOUR;
	await ticks(5);
	assert.deepEqual([s.model.aborted, s.endings()], [0, []]);
	s.model.begins = false;
	s.model.end("completed");
	await until(() => s.model.asked.length === 2, "the reminder");
	s.clock.ahead += 9 * HOUR;
	await ticks(5);
	assert.deepEqual(s.endings(), ["no_call"]);
});

test("a turn that nobody ends holds up no decision for ever", async (t) => {
	const model = new NotingModel();
	const s = setUp(t, NEW, { model });
	model.begin(); // not the host's
	s.host.start();
	await s.minutes(28);
	assert.deepEqual([model.aborted, model.asked], [0, []]);
	await s.minutes(5);
	assert.equal(model.aborted, 1);
	model.end("other");
	model.begin(); // at once another one
	await s.minutes(31);
	assert.equal(model.aborted, 2);
	model.end("other");
	await until(() => model.asked.length === 1, "the decision");
	assert.deepEqual([s.endings(), s.host.state.decision?.missed], [[], 0]);
});

test("a turn that begins after a long rest is not quiet", async (t) => {
	const plans = [{ ...newPlan(1, "split", planDraft("a")), status: "running" as const, lane: 0 }];
	const work = { do: "launch", step: "p1-plan", kind: "plan", plan: 1, round: null } as const;
	const doing = [{ work, since: "2026-01-01T00:00:00Z" }];
	const s = setUp(t, { plans, doing });
	s.host["carry"] = () => {}; // the step says nothing
	s.host.start();
	await s.minutes(40);
	s.model.running = true; // Pi says so before it tells of the turn
	await ticks(5);
	assert.equal(s.model.aborted, 0);
});

test("a host that starts in the middle of a turn asks again without a reminder", async (t) => {
	const s = await askedOnce(t, { ...NEW, decision: { decision: { kind: "setup" }, turn: true, missed: 1, refused: 0 } });
	assert.match(s.model.asked[0], /^Reminder 1 of 2/);
	assert.deepEqual(s.recorded.map((e) => e.type), ["turn_ended", "asked_model"]);
	assert.deepEqual(s.endings(), ["restart"]);
});

test("a host that starts on a run whose decision waits after an error asks at once", async (t) => {
	const s = await askedOnce(t, { ...NEW, decision: { decision: { kind: "setup" }, turn: false, missed: 0, refused: 0, errored: true } });
	assert.match(s.model.asked[0], /^Decision: setup/);
	assert.deepEqual(s.recorded.map((e) => e.type), ["turn_ok", "asked_model"]);
});

test("an answer without a question is told so", async (t) => {
	const s = setUp(t, {});
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.host.state.plans[0].steps[0]?.handle, "the step");
	const { state } = s.host;
	assert.deepEqual(s.host.answer(setupAnswer), ["No decision is open now."]);
	s.host.refused();
	assert.equal(s.host.state, state);
});

test("a note is recorded once, and a wrong one is refused", async (t) => {
	const s = setUp(t, { plans: [newPlan(1, "split", planDraft("a", { paths: ["a"] })), newPlan(2, "split", planDraft("b", { depends_on: [1], paths: ["b"] }))] });
	s.sim.play = () => "silent";
	s.host.start();
	await until(() => !!s.host.state.plans[0].steps[0]?.handle, "the step");
	assert.deepEqual(s.host.note({ notes: ["Use blue."], changes: [{ n: 2, carry: ["blue"] }], choices: [] }), []);
	assert.match(s.host.note({ notes: ["x"], changes: [{ n: 1, carry: [], scope: "c" }], choices: [] }).join(), /plan 1 is running/);
	assert.deepEqual([s.host.state.notes, s.host.state.plans[1].carried_over, s.count("noted")], [["Use blue."], ["blue"], 1]);
});

test("a host that has stopped takes neither answers nor notes", async (t) => {
	const s = await askedOnce(t);
	await s.host.stop();
	assert.deepEqual(s.host.answer(setupAnswer), ["No decision is open now."]);
	assert.match(s.host.note({ notes: ["Use blue."], changes: [], choices: [] }).join(), /not recorded/);
	assert.deepEqual([loadState(s.dir)!.setup, loadState(s.dir)!.notes], [null, []]);
});

test("a model that does not start is a missed turn, also when its turn comes late", async (t) => {
	const model = new NotingModel();
	model.begins = false;
	const s = await askedOnce(t, NEW, { model });
	await ticks(5);
	assert.equal(s.host.state.decision?.missed, 0);
	await s.minutes(1);
	await until(() => model.asked.length === 2, "the reminder");
	assert.deepEqual([s.host.state.decision?.missed, s.endings()], [1, ["other"]]);
	s.host.turnEnded("completed"); // of the one that was given up, whose start nobody told
	assert.deepEqual([s.host.state.decision?.missed, s.host.state.decision?.turn], [1, true]);
	model.begin();
	assert.deepEqual(s.host.answer(setupAnswer), []);
	model.end("completed");
	await until(() => model.asked.length === 3, "the next decision");
	assert.deepEqual(s.endings(), ["other"]);
});

test("a turn that Pi prepares for long, for example by compacting, has begun", async (t) => {
	const model = new NotingModel();
	model.begins = false;
	const s = await askedOnce(t, NEW, { model });
	model.running = true;
	await s.minutes(5);
	assert.deepEqual([s.endings(), model.asked.length], [[], 1]);
});

test("a turn whose end is not told has ended when the model is idle", async (t) => {
	const s = await askedOnce(t);
	await s.minutes(5);
	s.model.running = false;
	await ticks(5);
	assert.deepEqual(s.endings(), []);
	await s.minutes(2);
	await until(() => s.model.asked.length === 2, "the reminder");
	assert.deepEqual(s.endings(), ["other"]);
});

test("a turn that ends twice counts once", async (t) => {
	const s = await askedOnce(t);
	s.model.begins = false;
	s.model.end("completed");
	s.model.end("completed");
	await until(() => s.model.asked.length === 2, "the reminder");
	s.model.end("completed"); // before the second turn has begun
	await ticks(5);
	assert.deepEqual([s.endings(), s.host.state.decision?.missed, s.model.asked.length], [["no_call"], 1, 2]);
});

/** A run after its report. Its integration branch does not have `head`, so an order to merge is refused at once. */
const ENDED: Partial<RunState> = {
	plans: [{ ...newPlan(1, "split", planDraft("a")), status: "merged", merged: { commit: "c1", at: "2026-01-01T00:00:00Z", leaked_plan_files: [], stayed: null } }],
	head: "0000000000000000000000000000000000000000", opening: { text: "Done." }, ended: "2026-01-01T00:00:00Z",
};
const blue: Order = { do: "feedback", scope: "Make it blue.", paths: ["a"] };
const NOT_HIS = ["Only a message that the owner types in this tab can start this."];

for (const [name, before, taken] of [
	["none", [], false],
	["one in an earlier turn", ["owner", "completed"], false],
	["one now", ["owner"], true],
	["one now, after a turn of somebody else", ["completed", "owner"], true],
	["one in a turn that ended with an error", ["owner", "error"], false],
	["one in a turn that was aborted", ["owner", "other"], false],
] as [string, ("owner" | "completed" | "error" | "other")[], boolean][])
	test(`an order needs a message of the owner: ${name}`, (t) => {
		const s = setUp(t, ENDED);
		s.sim.play = () => "silent";
		s.host.start();
		for (const what of before) {
			if (what === "owner") s.host.ownerSpoke();
			else s.host.turnEnded(what);
		}
		assert.deepEqual(s.host.order(blue), taken ? [] : NOT_HIS);
		assert.deepEqual([s.host.state.ended === null, s.count("fed_back")], [taken, taken ? 1 : 0]);
	});

test("one message is one order, and one that cannot be taken can be corrected", async (t) => {
	const s = setUp(t, ENDED);
	s.host.start();
	s.host.ownerSpoke();
	assert.deepEqual(s.host.order({ do: "feedback", scope: " ", paths: ["a"] }), ["The scope is empty: write what the owner wants to be different."]);
	assert.deepEqual(s.host.order({ do: "integrate" }), []);
	assert.deepEqual(s.host.order(blue), ["The run has not ended yet."]); // the true reason: he did type it
	await until(() => s.host.state.ended !== null, "the end of the refused order");
	assert.deepEqual(s.host.order({ do: "integrate" }), NOT_HIS);
	s.host.ownerSpoke();
	assert.deepEqual(s.host.order({ do: "integrate" }), []);
	s.host.ownerSpoke();
	assert.deepEqual(s.host.order({ do: "integrate" }), ["The run has not ended yet."]);
});

test("a merge that is refused is one line for the owner, with what can be done", async (t) => {
	const s = setUp(t, ENDED);
	s.host.start();
	s.host.ownerSpoke();
	s.host.order({ do: "integrate" });
	await until(() => s.shown.length > 0, "the answer");
	assert.match(s.shown.join(), /^Not merged into `main`: demo no longer has .*\. Set that right and order the merge again, or give feedback that repairs it\.$/);
	assert.match(fs.readFileSync(s.dir.report, "utf8"), /^# demo/); // the whole report is there
});

test("a run that goes on is driven again, and its choices are kept", async (t) => {
	const s = setUp(t, ENDED);
	s.sim.play = async () => {
		await ticks(10); // by then no work of the host brings the next look
		return {};
	};
	s.host.start();
	await ticks(5);
	assert.equal(s.clock.looks, 1); // at the start only: nobody drives an ended run
	s.host.ownerSpoke();
	const choice = { choice: "dark blue", reason: "he likes it", alternatives: [] };
	assert.deepEqual(s.host.order(blue, [choice]), []);
	await until(() => s.sim.opened.length > 1, "the second step of the new plan");
	assert.deepEqual([s.sim.opened.slice(0, 2), s.host.state.choices], [["p2-plan", "p2-execute"], [choice]]);
	await s.look(); // at every tick
});

test("an order that comes before the host has seen the end leaves one timer, and its look comes", async (t) => {
	let read = 0;
	const s = setUp(t, NEW, { now: () => (read++, Date.now()) });
	s.host.start();
	await until(() => s.model.asked.length === 1, "the first question");
	s.model.end("completed"); // a look is due
	s.host.state = { ...s.host.state, ...ENDED, decision: null };
	s.host.ownerSpoke();
	assert.deepEqual(s.host.order(blue), []);
	await until(() => s.model.asked.length === 2, "the question of the run that goes on");
	await s.host.stop();
	const before = read;
	await ticks(5);
	assert.equal(read, before);
});

test("a look that was due when the run ended does not hold up the ones after an order", async (t) => {
	const s = await askedOnce(t);
	s.host.wake();
	s.host.state = { ...s.host.state, ...ENDED, decision: null };
	s.model.end("completed"); // the host sees the end
	s.host.ownerSpoke();
	assert.deepEqual(s.host.order(blue), []);
	await until(() => s.model.asked.length === 2, "the question of the run that goes on");
});

test("a host that has stopped takes no order", async (t) => {
	const s = setUp(t, ENDED);
	s.host.start();
	s.host.ownerSpoke();
	await s.host.stop();
	assert.match(s.host.order(blue).join(), /^This is not recorded/);
	assert.equal(loadState(s.dir)!.ended, ENDED.ended);
});

const skip = process.getuid?.() === 0 && "root writes everywhere";
test("a question that is not saved starts no turn", { skip }, async (t) => {
	const s = setUp(t);
	const free = s.fullDisk();
	s.host.start();
	await until(() => s.shown.length > 0, "a word about it");
	await ticks(5);
	assert.deepEqual([s.model.asked, s.host.state.decision], [[], null]);
	free();
	await until(() => s.model.asked.length === 1, "the question");
	assert.equal(s.count("asked_model"), 1);
});

test("an answer that cannot be saved yet is not lost", { skip }, async (t) => {
	const s = await askedOnce(t);
	const free = s.fullDisk();
	assert.deepEqual(s.host.answer(setupAnswer), []);
	assert.deepEqual(s.host.answer(setupAnswer), ["No decision is open now."]);
	s.model.end("completed");
	await ticks(5);
	assert.deepEqual([s.host.state.setup, s.model.asked.length], [null, 1]);
	free();
	await until(() => s.model.asked.length === 2, "the next decision");
	assert.match(s.model.asked[1], /^Decision: split/);
	assert.deepEqual([s.host.state.setup, s.count("decided"), s.endings()], [noChecks, 1, []]);
	const log = fs.readFileSync(s.dir.events, "utf8").trim().split("\n").map((line): RunEvent => JSON.parse(line));
	assert.deepEqual(log.reduce(apply, s.run), loadState(s.dir));
});

test("an order that cannot be saved is refused, and does not come later by itself", { skip }, async (t) => {
	const s = setUp(t, ENDED);
	s.sim.play = () => "silent";
	s.host.start();
	s.host.ownerSpoke();
	const free = s.fullDisk();
	assert.match(s.host.order(blue).join(), /^This cannot be saved now, so nothing has begun/);
	free();
	await ticks(5);
	assert.deepEqual([s.host.state.ended, s.count("fed_back"), s.shown.length], [ENDED.ended, 0, 1]);
	assert.deepEqual(s.host.order({ ...blue, scope: "Make it green." }), []); // the same message still counts
	assert.deepEqual([s.count("fed_back"), s.host.state.plans[1].scope], [1, "Make it green."]);
});

test("a stuck turn is told only when its end is saved", { skip }, async (t) => {
	const s = await abortedOnce(t);
	await s.minutes(4);
	const free = s.fullDisk();
	await s.minutes(1);
	await until(() => s.shown.length > 0, "a word about it");
	await ticks(5);
	assert.deepEqual(s.calls, []);
	free();
	await until(() => s.calls.length > 0, "the call");
	assert.deepEqual([s.calls, s.endings()], [[1], ["other"]]);
});

/** The fallback is due, and the disk is full. */
async function fallbackWaits(t: T) {
	const s = await askedOnce(t);
	for (let i = 0; i < 5; i++) s.host.refused();
	const free = s.fullDisk();
	await until(() => s.shown.length > 0, "a word about it");
	await ticks(5);
	assert.deepEqual([s.host.state.halt, s.host.state.decision?.refused, s.count("fell_back")], [null, 5, 0]);
	return { ...s, free };
}

test("a fallback that cannot be saved applies later, once", { skip }, async (t) => {
	const s = await fallbackWaits(t);
	s.free();
	await until(() => s.host.state.halt !== null, "the fallback");
	await ticks(5);
	assert.deepEqual([s.host.state.halt?.why, s.count("fell_back")], ["setup", 1]);
});

test("a good answer counts while the fallback cannot be saved", { skip }, async (t) => {
	const s = await fallbackWaits(t);
	assert.deepEqual(s.host.answer(setupAnswer), []);
	s.free();
	await until(() => s.host.state.setup !== null, "the answer");
	await ticks(5);
	assert.deepEqual([s.host.state.halt, s.count("fell_back"), s.count("decided")], [null, 0, 1]);
});

test("a brief sleep preserves prior awake quiet and abort time on orchestrator turns", async (t) => {
	const stuck: number[] = [];
	const s = await askedOnce(t, NEW, { stuck: () => stuck.push(1) });
	await s.minutes(25);
	assert.equal(s.model.aborted, 0);
	s.clock.ahead += 3 * MIN; // > tick_ms + SLEPT_MS
	await s.look();
	await s.minutes(4);
	assert.equal(s.model.aborted, 0);
	await s.minutes(1);
	assert.equal(s.model.aborted, 1);

	// 2 min awake after abort + 3 min sleep + 2 min awake = 4 min (< 5 min ABORT_MS), then +1 min triggers stuck:
	await s.minutes(2);
	assert.deepEqual(stuck, []);
	s.clock.ahead += 3 * MIN;
	await s.look();
	await s.minutes(2);
	assert.deepEqual(stuck, []);
	await s.minutes(1);
	assert.deepEqual(stuck, [1]);
});
