/** A host that stops in the middle of a run is followed by one that ends it as if nothing had happened. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { outcome } from "../core/outcome.ts";
import { stepOf } from "../core/plans.ts";
import { runInThread } from "./crash-run.ts";
import { draft } from "./host.ts";
import { simulate, until } from "./sim.ts";

// Every event would take minutes.
const EVENTS = "any event up to the first merge, or every third one later";
test(`a host that stops after ${EVENTS}, is followed by one that ends the run the same way`, { concurrency: 4 }, async (t) => {
	const { essence: wanted, events } = await runInThread("one_lane");
	assert.equal(wanted.outcome.result, "complete");
	assert.equal(new Set(wanted.opened).size, wanted.opened.length);
	const merge = events.indexOf("merged") + 1;
	const stops = events.map((_, i) => i + 1).filter((n) => n <= merge || (n - merge) % 3 === 0);
	await Promise.all(stops.map((n) =>
		t.test(`after event ${n}, ${events[n - 1]}`, async () =>
			assert.deepEqual((await runInThread("one_lane", { stop_after: n })).essence, wanted)),
	));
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
