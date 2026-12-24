/** A host that stops in the middle of a run is followed by one that ends it as if nothing had happened. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { outcome } from "../core/outcome.ts";
import { stepOf } from "../core/plans.ts";
import { type RunName, runInThread } from "./crash-run.ts";
import { draft } from "./host.ts";
import { simulate, until } from "./sim.ts";

// Every event would take minutes.
const EVENTS = "any event up to the first merge, or every fifth one later";
test(`a host that stops after ${EVENTS}, is followed by one that ends the run the same way`, { concurrency: 4 }, async (t) => {
	const [{ essence: wanted, events }, { essence: before_orders }] = await Promise.all([runInThread("one_lane"), runInThread("one_lane", { then: [] })]);
	assert.equal(wanted.outcome.result, "complete");
	assert.equal(new Set(wanted.opened).size, wanted.opened.length);
	const merge = events.indexOf("merged") + 1;
	const stops = events.map((_, i) => i + 1).filter((n) => n <= merge || (n - merge) % 5 === 0);
	await Promise.all(stops.map((n) =>
		t.test(`after event ${n}, ${events[n - 1]}`, async () => {
			// The first order comes long after the first merge: up to there a run ends with its first report, to save time.
			const early = n <= merge;
			const { essence } = await runInThread("one_lane", { stop_after: n, ...(early && { then: [] }) });
			assert.deepEqual(essence, early ? before_orders : wanted);
		}),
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

const MERGED_ONCE = { main: ["init", "spec", "the owner's", "Merge demo"], branches: ["main"], worktrees: 1, status: "" };
for (const [name, stops, events_too] of [
	["delivery", ["sync_main", "main1-sync", "verify main", "main1-check1", "main1-check2", "merge_main"], true],
	["easy_delivery", ["sync_main"], false], // there git is at work on a merge of its own; the rest is as above
] as [RunName, string[], boolean][])
	test(`a host that stops while it merges into the main branch is followed by one that merges once: ${name}`, { concurrency: 4 }, async (t) => {
		const { essence: wanted, events } = await runInThread(name);
		const { main, branches, worktrees, status } = wanted;
		assert.deepEqual({ main, branches, worktrees, status }, MERGED_ONCE);
		// Not after an `intended`: a stop in the middle of that work comes later, and is above.
		const after = events.flatMap((type, i) => (events_too && i >= events.indexOf("ordered") && type !== "intended" ? [i + 1] : []));
		await Promise.all([
			...stops.map((stop_in) => t.test(`in ${stop_in}`, async () => assert.deepEqual((await runInThread(name, { stop_in })).essence, wanted))),
			...after.map((n) => t.test(`after event ${n}, ${events[n - 1]}`, async () =>
				assert.deepEqual((await runInThread(name, { stop_after: n })).essence, wanted))),
		]);
	});
