import assert from "node:assert/strict";
import { test } from "node:test";
import { awakeElapsed, careOf, type Seen, type Sleep } from "../host/watch.ts";
import type { StepState } from "../step/session.ts";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.parse("2026-01-10T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const LIMIT = "You're out of extra usage";
const st = (x: Partial<StepState> & { quiet?: number } = {}) =>
	({ at: iso(NOW - (x.quiet ?? 0)), tools: [], error: null, ...x }) as StepState;
const tool = [{ id: "1", name: "bash", since: iso(NOW - 5 * HOUR) }];
const seen = (x: Partial<Seen> = {}): Seen => ({
	now: NOW, sleeps: [] as readonly Sleep[], opened: NOW - 9 * DAY, reopened: 0,
	runs: true, paused: false, subagents: 0, written: 0, state: st(), ...x,
});
const care = (x: Partial<Seen>) => careOf(seen(x)).do;

for (const [name, x, want] of [
	["it works", {}, "wait"],
	["quiet for 29 minutes", { state: st({ quiet: 29 * MIN }) }, "wait"],
	["quiet for 30 minutes", { state: st({ quiet: 30 * MIN }) }, "reopen"],
	["quiet, but it was opened 5 minutes ago", { state: st({ quiet: 40 * MIN }), opened: NOW - 5 * MIN }, "wait"],
	["quiet for a night in which the computer slept", { state: st({ quiet: 8 * HOUR }), sleeps: [{ from: NOW - 8 * HOUR + MIN, to: NOW }] }, "wait"],
	["no state file, and opened 30 minutes ago", { state: null, opened: NOW - 30 * MIN }, "reopen"],
	["quiet, and auto-resume will continue it", { state: st({ quiet: 5 * HOUR, error: LIMIT }), paused: true }, "wait"],
	["a tool that says nothing for 29 minutes", { state: st({ quiet: 29 * MIN, tools: tool }) }, "wait"],
	["a tool that says nothing for 30 minutes", { state: st({ quiet: 30 * MIN, tools: tool }) }, "reopen"],
	["a subagent that wrote 29 minutes ago", { state: st({ quiet: 5 * HOUR }), subagents: 1, written: NOW - 29 * MIN }, "wait"],
	["a subagent that wrote nothing for 30 minutes", { state: st({ quiet: 5 * HOUR }), subagents: 1, written: NOW - 30 * MIN }, "reopen"],
	["25 min quiet, 3 min sleep, 4 min awake (29 min awake total)", { state: st({ quiet: 32 * MIN }), sleeps: [{ from: NOW - 7 * MIN, to: NOW - 4 * MIN }] }, "wait"],
	["25 min quiet, 3 min sleep, 5 min awake (30 min awake total)", { state: st({ quiet: 33 * MIN }), sleeps: [{ from: NOW - 8 * MIN, to: NOW - 5 * MIN }] }, "reopen"],
	["its process is gone", { runs: false }, "reopen"],
	["its process is gone, whatever auto-resume planned", { runs: false, paused: true }, "reopen"],
	["gone, after two reopenings", { runs: false, reopened: 2 }, "give_up"],
	["quiet, after two reopenings", { state: st({ quiet: HOUR }), reopened: 2 }, "give_up"],
	["a usage limit, after two reopenings", { state: st({ quiet: 30 * MIN, error: LIMIT }), reopened: 2 }, "give_up"],
	["a network drop", { state: st({ quiet: 30 * MIN, error: "fetch failed" }) }, "reopen"],
	["a model at capacity, after two reopenings",
		{ state: st({ quiet: 30 * MIN, error: "Selected model is at capacity. Please try a different model." }), reopened: 2 }, "give_up"],
	["a server error that names authentication, after two reopenings",
		{ state: st({ quiet: 30 * MIN, error: "503 Authentication backend unavailable." }), reopened: 2 }, "give_up"],
	["a lasting error with a number like a server error's, after two reopenings",
		{ state: st({ quiet: 30 * MIN, error: "400 Invalid 'input[512].id': string too long." }), reopened: 2 }, "give_up"],
	["a failure of the provider's upstream that comes as a refused request, after two reopenings",
		{ state: st({ quiet: 30 * MIN, error: '400: {"type":"server_error","message":"Upstream request failed: Invalid request parameters."}' }),
			reopened: 2 }, "give_up"],
	["gone after a network drop", { runs: false, state: st({ error: "fetch failed" }) }, "reopen"],
	["gone again right after it was opened for one", { runs: false, opened: NOW - MIN, state: st({ error: "fetch failed" }) }, "reopen"],
	["a network drop long ago, and nothing was heard since it was opened",
		{ state: st({ quiet: HOUR, error: "fetch failed" }), opened: NOW - 30 * MIN }, "reopen"],
	["the same after two reopenings", { state: st({ quiet: HOUR, error: LIMIT }), opened: NOW - 30 * MIN, reopened: 2 }, "give_up"],
	["a network drop right when it was opened", { state: st({ quiet: 30 * MIN, error: "fetch failed" }), opened: NOW - 30 * MIN }, "reopen"],
	["an expired login", { state: st({ quiet: 30 * MIN, error: "401 authentication_error: token expired" }) }, "reopen"],
] as [string, Partial<Seen>, string][])
	test(`a step: ${name} → ${want}`, () => assert.equal(care(x), want));

test("a session whose last response was an error is opened again as any other, and the reason names the error", () => {
	const state = st({ error: LIMIT });
	assert.deepEqual(careOf(seen({ runs: false, state })), { do: "reopen", why: `its process is gone; its last response was an error: ${LIMIT}` });
	assert.deepEqual(careOf(seen({ runs: false, reopened: 2, state })),
		{ do: "give_up", why: `its process is gone, after 2 reopenings; its last response was an error: ${LIMIT}` });
	// An error from before it was opened is not named.
	assert.deepEqual(careOf(seen({ runs: false, opened: NOW, state: st({ error: LIMIT, quiet: HOUR }) })), { do: "reopen", why: "its process is gone" });
});

test("awakeElapsed subtracts the union of sleep overlaps within [from, now] and never goes negative", () => {
	assert.equal(awakeElapsed(100, 100, []), 0);
	assert.equal(awakeElapsed(200, 100, []), 0);
	assert.equal(awakeElapsed(0, 100, []), 100);
	// Sleep entirely outside [from, now]
	assert.equal(awakeElapsed(50, 100, [{ from: 0, to: 40 }, { from: 110, to: 150 }]), 50);
	// Partial overlaps on both ends + interior sleep
	assert.equal(awakeElapsed(10, 100, [{ from: 0, to: 20 }, { from: 40, to: 50 }, { from: 90, to: 120 }]), 60);
	// Overlapping / unsorted sleep intervals must not double-subtract
	assert.equal(awakeElapsed(0, 100, [{ from: 30, to: 70 }, { from: 10, to: 50 }]), 40);
});
