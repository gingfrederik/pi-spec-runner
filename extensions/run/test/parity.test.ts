/**
 * Replays the owner's past runs, which the old skill drove, through the engine, and compares each
 * recorded step with the one the engine wants. The records are private: they stay outside this
 * repo, and nothing from them may be written here. Without them the test is skipped.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { blockers, draft, Host, stopAt } from "./host.ts";

type OldReport = { status: "done" | "blocked" | "failed" | "stop"; findings: string[]; blocking_count?: number | null };
/** A step's report, or its launch when no report of it came later. */
type Entry = { t: string; step: string; report: OldReport | null };

const DIR = join(homedir(), ".pi/agent/state/spec-runner-parity");
const RULES_SINCE = "2026-11-24T08:27:06Z"; // the first commit of the old skill

const AFTER_STOP = "the old run went on after a stop";
const REPEATED = "the old run repeated a finished step";
const OPEN_PLANS = "not recorded: dependencies, or a second plan was open";
const OWN_STEP = "the old run took a step the rules do not have";
const OWN_REVIEW = "the old run reviewed again without a reason";
const THIRD_GAP = "the old run made a third gap round";
const BLOCKED_PLANS = "not recorded: which plans were blocked or skipped";
const LEFT_OUT = "not recorded: gaps the orchestrator left out";
const CUT_OFF = "the record was cut off";
const OLD_RULES = "the rules of that time are not recorded";

const tally = { equal: 0, explained: new Map<string, number>(), different: [] as { run: string; step: string; wanted: string }[] };
const explain = (reason: string, steps = 1): void => {
	tally.explained.set(reason, (tally.explained.get(reason) ?? 0) + steps);
};

function readRuns(): Map<string, Entry[]> {
	const read = (file: string) => JSON.parse(readFileSync(join(DIR, file), "utf8"));
	const runs = new Map<string, Entry[]>();
	const add = (run: string, entry: Entry) => runs.set(run, [...(runs.get(run) ?? []), entry]);
	for (const { t, frm, rep } of read("reports.json")) {
		const [run, step] = frm.split(" ");
		add(run, { t, step, report: rep });
	}
	for (const { slug, step, t0 } of read("steps2.json")) add(slug, { t: t0, step, report: null });
	for (const [run, entries] of runs) {
		entries.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
		const reported = (step: string, from: number) => entries.slice(from).some((e) => e.report && e.step === step);
		runs.set(run, entries.filter((e, i) => e.report || !reported(e.step, i)));
	}
	return runs;
}

const isAudit = ({ step }: Entry) => step.startsWith("audit");
const planNumber = ({ step }: Entry) => Number(/^p(\d+)-/.exec(step)?.[1]);
/** The step's name as if its plan had the number n. An execute step that was run again had a number, and a repair was called redfix. */
const nameIn = (n: number, { step }: Entry) => step.replace(/^p\d+-/, `p${n}-`).replace(/execute\d+$/, "execute").replace(/-redfix$/, "-repair");

const blockingIn = ({ findings, blocking_count }: OldReport) =>
	blocking_count ?? findings.filter((f) => /blocking\W{0,3}(true|yes)/i.test(f)).length;

/** Why the old run left the rules at entry i of a plan. Read from the record alone. */
function ownWay(entries: Entry[], i: number, began: string): string | null {
	const name = nameIn(1, entries[i]);
	if (!/^p1-(plan|execute|sync|repair|(review|fix)[1-9]\d*)$/.test(name)) return OWN_STEP;
	const round = Number(/review(\d+)$/.exec(name)?.[1] ?? 1);
	const before = entries.slice(0, i).findLast((e) => e.report && nameIn(1, e) === `p1-review${round - 1}`)?.report;
	if (round > 3 || (before && !blockingIn(before))) return OWN_REVIEW;
	const afterExecute = i > 0 && nameIn(1, entries[i - 1]) === "p1-execute";
	if (name === "p1-sync" && !afterExecute && Date.parse(began) < Date.parse(RULES_SINCE)) return OLD_RULES;
	return null;
}

/** Within a plan: every step, and the merge at its end. */
function replayPlan(run: string, entries: Entry[], all: Entry[]): void {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	let putBack: string | null = null; // why the engine was not told the last report as it was
	for (const [i, entry] of entries.entries()) {
		const name = nameIn(1, entry);
		const wanted = h.running()[0] ?? "nothing";
		if (wanted !== name) {
			const reason = ownWay(entries, i, all[0].t);
			if (reason) explain(reason, entries.length - i);
			else tally.different.push({ run, step: entry.step, wanted });
			return;
		}
		if (putBack) explain(putBack);
		else tally.equal++;
		putBack = null;

		const next = entries[i + 1] && nameIn(1, entries[i + 1]);
		const status = entry.report?.status ?? "done";
		if (!entry.report && entry === all.at(-1)) return explain(CUT_OFF);
		if (status === "done" && next === name) {
			putBack = REPEATED;
			continue;
		}
		if (status === "stop") {
			const before = h.state;
			h.report(name, stopAt("x"));
			assert.deepEqual([h.state.halt?.why, h.running()], ["stop_point", []], `${run} ${entry.step}`);
			if (!next) {
				if (entry === all.at(-1)) tally.equal++;
				else explain(AFTER_STOP);
				return;
			}
			h.state = before;
			putBack = AFTER_STOP;
			if (next === name) continue;
		}
		// What the record shows only by its effect.
		h.facts.behind = name === "p1-execute" && next === "p1-sync" ? [1] : [];
		if (next === "p1-repair") h.red["p1 merge"] = ["test"];
		const { findings = [] } = entry.report ?? {};
		const blocking = entry.report ? blockingIn(entry.report) : 0;
		h.report(name, {
			...(name.includes("review") ? blockers(blocking, findings.length - blocking) : {}),
			...(status === "stop" ? {} : { status }),
		});
	}
	const end = (entries.at(-1)?.report?.status ?? "done") === "done" ? "merged" : "blocked";
	if (h.plan(1).status === end) tally.equal++;
	else if (entries.at(-1) === all.at(-1)) explain(CUT_OFF);
	else tally.different.push({ run, step: `end of plan ${planNumber(entries[0])}`, wanted: h.running()[0] ?? "nothing" });
}

/** Between plans: the first step of every plan, every audit, and the end of the run. */
function replayRun(run: string, all: Entry[]): void {
	const starts = all.filter((e, i) => isAudit(e) || all.findIndex((x) => planNumber(x) === planNumber(e)) === i);
	const kindOf = (i: number): "audit" | "split" | "gap" | "added" => {
		if (isAudit(starts[i])) return "audit";
		const before = starts.slice(0, i);
		if (!before.some(isAudit) || before.some((e) => planNumber(e) > planNumber(starts[i]))) return "split";
		return isAudit(starts[i - 1]) ? "gap" : "added";
	};
	const kinds = starts.map((_, i) => kindOf(i));

	// The engine counts plans from 1 without a hole: first the split in order of number, then the gap plans.
	const split = starts.filter((_, i) => kinds[i] === "split").sort((a, b) => planNumber(a) - planNumber(b));
	const order = [...split, ...starts.filter((_, i) => kinds[i] === "gap")];
	const numberOf = (e: Entry) => order.indexOf(e) + 1;
	const h = new Host({
		plans: split.map((e) => draft(`p${numberOf(e)}`, {
			// Its dependencies are not recorded. It started after a plan with a higher number, so it waited for it.
			depends_on: split.filter((x) => numberOf(x) > numberOf(e) && starts.indexOf(x) < starts.indexOf(e)).map(numberOf),
		})),
	});
	h.go();

	const why = (i: number): string | null => {
		if (kinds[i] === "added") return OWN_STEP;
		if (kinds[i] === "audit") return split.some((e) => starts.indexOf(e) > i) ? BLOCKED_PLANS : null;
		return i > 0 && isAudit(starts[i - 1]) && Number(starts[i - 1].step.slice("audit".length)) >= 3 ? THIRD_GAP : null;
	};
	for (const [i, entry] of starts.entries()) {
		const wanted = h.running()[0] ?? "nothing";
		const name = isAudit(entry) ? entry.step : nameIn(numberOf(entry), entry);
		if (wanted !== name) {
			const reason = why(i);
			if (reason) explain(reason, starts.length - i);
			else tally.different.push({ run, step: entry.step, wanted });
			return;
		}
		if (isAudit(entry)) {
			tally.equal++;
			h.report(name, { gaps: entry.report?.findings ?? [] });
			continue;
		}
		const n = planNumber(entry);
		const earlier = starts.slice(0, i).filter((e) => !isAudit(e)).map(planNumber);
		const lowerLater = starts.slice(i).some((e) => planNumber(e) < n);
		const earlierOpen = all.slice(all.indexOf(entry)).some((e) => earlier.includes(planNumber(e)));
		// The dependencies above make the engine start this plan now, so being equal proves nothing.
		if (lowerLater || earlierOpen) explain(OPEN_PLANS);
		else tally.equal++;
		for (const step of ["plan", "execute", "review1"]) h.report(`p${numberOf(entry)}-${step}`);
	}
	const last = starts[starts.length - 1];
	if (h.state.ended) tally.equal++;
	else if (!isAudit(all[all.length - 1])) explain(CUT_OFF);
	else if (/^audit[12]$/.test(last.step) && last.report?.findings.length) explain(LEFT_OUT);
	else tally.different.push({ run, step: "end of the run", wanted: h.running()[0] ?? "nothing" });
}

test("the engine takes the steps the past runs took", { skip: existsSync(DIR) ? false : "no recorded runs on this computer" }, (t) => {
	for (const [run, all] of readRuns()) {
		replayRun(run, all);
		for (const n of new Set(all.filter((e) => !isAudit(e)).map(planNumber)))
			replayPlan(run, all.filter((e) => planNumber(e) === n), all);
	}
	const explained = [...tally.explained.values()].reduce((a, b) => a + b, 0);
	t.diagnostic(`${tally.equal} equal, ${explained} explained, ${tally.different.length} different`);
	for (const [reason, steps] of tally.explained) t.diagnostic(`${steps}: ${reason}`);
	assert.deepEqual(tally.different, []);
	assert.ok(explained < 0.15 * (tally.equal + explained), "too much is explained away");
});
