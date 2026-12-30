import assert from "node:assert/strict";
import { test } from "node:test";
import { holdStatus, type Status, type StatusTerminal } from "../host/status.ts";
import { FakeTerminal } from "./sim.ts";

const PI = { app: "pi", message: "demo" };
const WORKING: Status = { state: "working", ...PI };
const DONE: Status = { state: "done", ...PI };
const IDLE: Status = { state: "idle", app: "pi" };
const ERROR: Status = { state: "error", app: "pi", message: "boom" };
const hold = (initial?: Status) => {
	const terminal = new FakeTerminal(initial);
	return { terminal, phase: holdStatus(terminal, () => "demo") };
};
const wrapped = (terminal: FakeTerminal) => Object.hasOwn(terminal, "setProgramStatus");

test("while the run is under way Pi's done and idle leave as working, and its other reports as they are", () => {
	const { terminal, phase } = hold();
	const blocked: Status = { state: "blocked", app: "pi", kind: "question", message: "Pick" };
	phase("under_way");
	for (const status of [WORKING, DONE, IDLE, blocked, ERROR, DONE]) terminal.setProgramStatus(status);
	assert.deepEqual(terminal.got, [{ state: "working", message: "demo" }, WORKING, blocked, ERROR, WORKING]);
});

test("a host that begins while Pi rests says working with Pi's app, and nothing while Pi works", () => {
	const resting = hold(DONE);
	resting.phase("under_way");
	assert.deepEqual(resting.terminal.got, [WORKING]);

	const working = hold(WORKING);
	working.phase("under_way");
	assert.deepEqual(working.terminal.got, []);
});

test("the end of the run is one done", () => {
	const resting = hold();
	resting.phase("under_way");
	resting.terminal.setProgramStatus(IDLE);
	resting.phase("ended");
	assert.deepEqual(resting.terminal.got.at(-1), DONE);
	const before = resting.terminal.got.length;
	resting.terminal.setProgramStatus(IDLE);
	resting.terminal.setProgramStatus(DONE);
	assert.deepEqual(resting.terminal.got.slice(before), [IDLE, DONE]);

	const inTurn = hold();
	inTurn.phase("under_way");
	inTurn.terminal.setProgramStatus(WORKING);
	const length = inTurn.terminal.got.length;
	inTurn.phase("ended");
	assert.equal(inTurn.terminal.got.length, length);
	inTurn.terminal.setProgramStatus(DONE);
	assert.deepEqual(inTurn.terminal.got.filter(({ state }) => state === "done"), [DONE]);

	const failed = hold();
	failed.phase("under_way");
	failed.terminal.setProgramStatus(ERROR);
	failed.phase("ended");
	assert.deepEqual(failed.terminal.got.at(-1), ERROR);
	assert.equal(failed.terminal.got.some(({ state }) => state === "done"), false);
});

test("an order after the end holds the status again", () => {
	const { terminal, phase } = hold(DONE);
	phase("under_way");
	phase("ended");
	phase("under_way");
	assert.deepEqual(terminal.got, [WORKING, DONE, WORKING]);
});

test("a host that stops takes its wrap off, and a done that it held leaves as idle", () => {
	const { terminal, phase } = hold();
	phase("under_way");
	assert.equal(wrapped(terminal), true);
	terminal.setProgramStatus(DONE);
	phase("left");
	assert.deepEqual(terminal.got.at(-1), IDLE);
	assert.equal(wrapped(terminal), false);
	const length = terminal.got.length;
	phase("left");
	assert.equal(terminal.got.length, length);
	terminal.setProgramStatus(DONE);
	assert.deepEqual(terminal.got.slice(length), [DONE]);

	const ended = hold(DONE);
	ended.phase("under_way");
	ended.phase("ended");
	ended.phase("left");
	assert.deepEqual(ended.terminal.got, [WORKING, DONE]);
	assert.equal(wrapped(ended.terminal), false);
});

test("a second hold after the first has left", () => {
	const { terminal, phase } = hold(DONE);
	phase("under_way");
	phase("left");
	const second = holdStatus(terminal, () => "demo");
	second("under_way");
	assert.deepEqual(terminal.got, [WORKING, IDLE, WORKING]);
	second("left");
	assert.equal(wrapped(terminal), false);
});

test("a session without a name has no message", () => {
	const terminal = new FakeTerminal(IDLE);
	holdStatus(terminal, () => undefined)("under_way");
	assert.deepEqual(terminal.got, [{ state: "working", app: "pi" }]);
});

test("a terminal that throws stops no phase", () => {
	let asked = 0;
	const terminal: StatusTerminal = {
		setProgramStatus() {
			asked++;
			throw new Error("no terminal");
		},
	};
	const phase = holdStatus(terminal, () => "demo");
	for (const next of ["under_way", "ended", "under_way", "left"] as const) assert.doesNotThrow(() => phase(next));
	assert.equal(asked, 4); // working, done, working, idle
	assert.equal(Object.hasOwn(terminal, "setProgramStatus"), true); // its own method is back
	assert.throws(() => terminal.setProgramStatus({ state: "done" }), /no terminal/);
	assert.equal(asked, 5);
});

test("a wrap that someone put around this one stays", () => {
	const { terminal, phase } = hold();
	phase("under_way");
	const ours = terminal.setProgramStatus;
	terminal.setProgramStatus = (status) => ours.call(terminal, status);
	terminal.setProgramStatus(DONE);
	assert.deepEqual(terminal.got.at(-1), WORKING); // held through the other wrap
	phase("left");
	assert.deepEqual(terminal.got.at(-1), IDLE);
	const length = terminal.got.length;
	terminal.setProgramStatus(DONE);
	assert.deepEqual(terminal.got.slice(length), [DONE]);
	assert.equal(wrapped(terminal), true);

	phase("under_way"); // the same hold again: its wrap is still in the chain, and is not put on twice
	assert.deepEqual(terminal.got.slice(length), [DONE, WORKING]);
	terminal.setProgramStatus(ERROR);
	phase("ended");
	assert.deepEqual(terminal.got.slice(length), [DONE, WORKING, ERROR]); // it knows Pi's error, not what it sent on
});
