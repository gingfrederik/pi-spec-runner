/** A host that stops in the middle of a run is followed by one that ends it as if nothing had happened. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { outcome } from "../core/outcome.ts";
import { stepOf } from "../core/plans.ts";
import { type RunName, runInThread } from "./crash-run.ts";
import { draft } from "./host.ts";
import { until } from "./repo.ts";
import { simulate, type Simulated } from "./sim.ts";

/** Runs it with a stop after the event `n`, which has to be the one that the run without a stop has there. */
async function stopAfter(name: RunName, n: number, events: string[], x: Pick<Simulated, "then"> = {}) {
	const told = await runInThread(name, { stop_after: n, ...x });
	assert.equal(told.events[n - 1], events[n - 1]);
	return told.essence;
}

// Every event would take minutes. After an `intended` the next host only begins that work, which the first events show;
// and as every second or third event is one, a fixed step over all events can hit little else.
const EVENTS = "any event up to the first merge, or every fourth one later that is no `intended`";
test(`a host that stops after ${EVENTS}, is followed by one that ends the run the same way`, { concurrency: 4 }, async (t) => {
	const [{ essence: wanted, events }, { essence: before_orders }] = await Promise.all([runInThread("one_lane"), runInThread("one_lane", { then: [] })]);
	assert.equal(wanted.outcome.result, "complete");
	assert.deepEqual(wanted.opened, [
		"p1-plan", "p1-execute", "p1-review1", "p1-fix1", "p1-review2", "p1-check1", "p1-repair", "p1-check2",
		"p2-plan", "p2-execute", "p2-review1", "audit1", "end1-check1",
		"p3-plan", "p3-execute", "p3-review1", "audit2", "end2-check1", // plan 3 closes the gap
		"p4-plan", "p4-execute", "p4-review1", "audit3", "end3-check1", // plan 4 is the feedback
		"main1-check1",
	]);
	const merge = events.indexOf("merged 1") + 1;
	const numbers = events.map((_, i) => i + 1);
	const later = numbers.filter((n) => n > merge && !events[n - 1].startsWith("intended")).filter((_, i) => (i + 1) % 4 === 0);
	const once = ["reported audit1", "report_written"].map((name) => events.indexOf(name) + 1); // it finds the gap; the first one
	const stops = [...new Set([...numbers.slice(0, merge), ...later, ...once])];
	// A change of the run moves every later event: these kinds have to stay among the stops.
	for (const kind of [/^reported audit1$/, /^launched end/, /^reported end/, /^report_written$/, /^fed_back$/])
		assert.ok(stops.some((n) => n > merge && kind.test(events[n - 1])), `no stop after ${kind}`);
	await Promise.all([
		...stops.map((n) => t.test(`after event ${n}, ${events[n - 1]}`, async () => {
			// The first order comes long after the first merge: up to there a run ends with its first report, to save time.
			const early = n <= merge;
			assert.deepEqual(await stopAfter("one_lane", n, events, early ? { then: [] } : {}), early ? before_orders : wanted);
		})),
		t.test("in verify end", async () => assert.deepEqual((await runInThread("one_lane", { stop_in: "verify end" })).essence, wanted)),
	]);
});

test("a host that dies after it opened a window takes that window over", async (t) => {
	const { run, sim, events } = await simulate(t, {
		plans: [draft("a")],
		play: async (step, _, sim) => {
			if (step === "p1-execute") await until(() => stepOf(sim.run, step)!.step.handle !== null, "the takeover");
			return {};
		},
		stop_in: "p1-execute",
	});
	const { step } = stepOf(run, "p1-execute")!;
	assert.deepEqual(sim.opened, ["p1-plan", "p1-execute", "p1-review1", "audit1"]);
	assert.deepEqual([step.handle, step.reopened, step.launch_failures], ["@2", 0, 0]);
	assert.equal(events.filter((e) => e.type === "launched" && e.step === "p1-execute").length, 1);
	assert.equal(outcome(run).result, "complete");
});

test("with two lanes, a host that stops in the middle of a work is followed by one that ends it the same way", {
	concurrency: 4,
}, async (t) => {
	const inThread = async (stop_in?: string) => {
		const { essence } = await runInThread("two_lanes", { stop_in });
		return { ...essence, opened: essence.opened.toSorted() }; // the lanes do not wait for each other
	};
	const wanted = await inThread();
	assert.equal(wanted.outcome.result, "complete");
	assert.deepEqual(wanted.opened, [
		"audit1", "p1-execute", "p1-plan", "p1-review1", "p2-execute", "p2-plan", "p2-review1", "p2-sync",
	]);
	await Promise.all(["start_plan 2", "verify 2", "merge 1", "write_report", "p2-execute"].map((stop_in) =>
		t.test(stop_in, async () => assert.deepEqual(await inThread(stop_in), wanted)),
	));
});

const MERGED_ONCE = { main: ["init", "spec", "the owner's", "Merge demo"], branches: ["main"], worktrees: 1, status: "" };
/** The conflict and the merge into the main branch are done without any waiting: no stop of this test comes in their middle. */
const LOST = "is done, before its event is saved";
for (const [name, stops, events_too] of [
	["delivery", {
		[`when sync_main ${LOST}`]: "sync_main",
		"in main1-sync": "main1-sync",
		"in verify main": "verify main",
		"in main1-check1": "main1-check1",
		"in main1-check2": "main1-check2",
		[`when merge_main, with its clean-up, ${LOST}`]: "merge_main",
	}, true],
	["easy_delivery", { "in sync_main": "sync_main" }, false], // there git is at work on a merge of its own; the rest is as above
] as [RunName, Record<string, string>, boolean][])
	test(`a host that stops while it merges into the main branch is followed by one that merges once: ${name}`, { concurrency: 4 }, async (t) => {
		const { essence: wanted, events } = await runInThread(name);
		const { main, branches, worktrees, status } = wanted;
		assert.deepEqual({ main, branches, worktrees, status }, MERGED_ONCE);
		// Not after an `intended`: a stop within that work comes later, and is above.
		const after = events.flatMap((event, i) => (events_too && i >= events.indexOf("ordered") && !event.startsWith("intended") ? [i + 1] : []));
		await Promise.all([
			...Object.entries(stops).map(([when, stop_in]) =>
				t.test(when, async () => assert.deepEqual((await runInThread(name, { stop_in })).essence, wanted))),
			...after.map((n) => t.test(`after event ${n}, ${events[n - 1]}`, async () => assert.deepEqual(await stopAfter(name, n, events), wanted))),
		]);
	});
