import assert from "node:assert/strict";
import { test } from "node:test";
import { openSync, orderProblems } from "../core/after.ts";
import { auditsDone, choiceItems, lastResults, outcome, ownerItems, plansDone } from "../core/outcome.ts";
import { verdict } from "../core/checks.ts";
import { working } from "../core/lanes.ts";
import { finalCommit, inTail, isTail, stepOf, workKey } from "../core/plans.ts";
import { allowed, problemOf, toReopen } from "../core/problems.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";

const of = (h: Host) => {
	const { result, items } = outcome(h.state);
	return [result, ...items.map((i) => `${i.kind}${i.plan ? ` p${i.plan}` : ""}: ${i.check ? `${i.check}: ` : ""}${i.text}`)];
};

test("complete: every plan merged, the audit of the final commit found nothing, every check green", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.finish({ audit1: { gaps: ["x"] } });
	assert.deepEqual(of(h), ["complete"]);
});

test("open items come in the order plans, audit, gaps, findings, checks", () => {
	const h = new Host({ plans: [draft("a"), draft("b"), draft("c", { depends_on: [2] })], checks: ["test", "lint"], baselineRed: ["lint"] });
	for (const n of [1, 4, 5]) h.alwaysRed[`p${n} merge`] = ["lint"];
	const gaps = { gaps: ["x"] };
	h.finish({
		"p1-review1": blockers(1), "p1-review2": blockers(1), "p1-review3": blockers(1), "p1-fix3": { answers: [] },
		"p2-plan": { status: "blocked", summary: "no token" }, audit1: gaps, audit2: gaps, audit3: gaps,
	});
	assert.deepEqual(of(h), [
		"complete with open items", "plan p2: blocked: p2-plan blocked: no token", "plan p3: skipped: plan 2 is blocked",
		"gap: x", "finding p1: f0", "check p5: lint",
	]);
});

test("an audit that did not finish is an open item", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish({ audit1: { status: "failed" }, "audit1-2": { status: "failed" } });
	assert.deepEqual(of(h), ["complete with open items", "audit: the audit did not finish"]);
});

test("the last merge decides about a check that was red before the run", () => {
	const h = new Host({ lanes: 2, plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], baselineRed: ["test"] });
	h.alwaysRed["p2 merge"] = ["test"];
	h.go();
	for (const step of ["p2-plan", "p2-execute", "p2-review1"]) h.report(step); // plan 2 merges first, still red
	h.finish(); // then plan 1, green
	assert.deepEqual(of(h), ["complete"]);
});

test("a check that never ran is an open item, and one that ran only in the baseline is not", () => {
	const h = new Host({ plans: [draft("a")], checks: ["test", "lint"] });
	const results = h.results.bind(h);
	h.results = (key) => results(key).filter((x) => x.check === "test"); // the diff touches nothing lint looks at
	h.answer = (d) => {
		const a = h.answerDefault(d);
		if (a.kind === "setup") {
			a.setup.checks[1].paths = ["src"];
			a.setup.checks.push({ ...a.setup.checks[1], name: "db" });
		}
		return a;
	};
	h.finish();
	assert.deepEqual(of(h), ["complete with open items", "check: db"]);
});

test("a check that has to run before every merge is an open item when the last merge has no result of it", () => {
	const without = (key: string) => {
		const h = new Host({ plans: [draft("a"), draft("b")], checks: ["test", "lint"] });
		const results = h.results.bind(h);
		h.results = (k) => results(k).filter((x) => k !== key || x.check !== "lint");
		h.finish();
		return of(h);
	};
	assert.deepEqual(without("p2 merge"), ["complete with open items", "check p2: lint"]);
	assert.deepEqual(without("p1 merge"), ["complete"]);
});

test("what a check could not check is open", () => {
	const h = new Host({ plans: [draft("a"), draft("b")], prompts: ["look"], endPrompts: ["call"] });
	h.finish({ "p1-check1": { not_checked: ["dark mode", "print"] }, "end1-check1": { not_checked: ["the pager"] } });
	assert.deepEqual(of(h), [
		"complete with open items", "unchecked p1: look: dark mode", "unchecked p1: look: print", "unchecked: call: the pager",
	]);
});

test("what an earlier run of a plan's checks, or an earlier round, could not check is not open", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"], endPrompts: ["call"] });
	h.finish({ "p1-check1": { ...blockers(1), not_checked: ["x"] }, "end1-check1": { ...blockers(1), not_checked: ["y"] } });
	assert.deepEqual([h.state.audits.length, of(h)], [2, ["complete"]]);
});

/** `look` is asked for with paths. */
const withPaths = (opts: { prompts?: string[]; endPrompts?: string[] }) => {
	const h = new Host({ plans: [draft("a")], ...opts });
	h.answer = (d) => {
		const a = h.answerDefault(d);
		if (a.kind === "setup") a.setup.checks.find((c) => c.name === "look")!.paths = ["app"];
		return a;
	};
	return h;
};

test("a prompt check that nothing touched is not open", () => {
	for (const opts of [{ prompts: ["look"] }, { endPrompts: ["look"] }]) {
		const h = withPaths(opts);
		h.go();
		h.opts = { ...h.opts, prompts: [], endPrompts: [] }; // the diff touches nothing that it looks at
		h.finish();
		assert.deepEqual([of(h), lastResults(h.state).get("look")], [["complete"], { at: null, result: null, needed: false, sessions: [] }]);
	}
});

test("a prompt check for every merge is open when nothing merged", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	h.finish({ "p1-plan": { status: "blocked", summary: "no token" } });
	assert.deepEqual(of(h), ["complete with open items", "plan p1: blocked: p1-plan blocked: no token", "check: look"]);
});

test("a command that the last round had nothing for is as it was before the run", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"] });
	h.answer = (d) => {
		const a = h.answerDefault(d);
		if (a.kind === "setup") a.setup.checks.find((c) => c.name === "load")!.paths = ["app"];
		return a;
	};
	h.red.end = ["load"];
	h.go();
	for (const step of ["p1-plan", "p1-execute", "p1-review1", "audit1"]) h.report(step);
	assert.equal(lastResults(h.state).get("load")?.result?.ok, false);
	const results = h.results.bind(h);
	h.results = (key) => results(key).filter((x) => key !== "end" || x.check !== "load"); // the gap plan takes the change back
	h.finish();
	assert.deepEqual([of(h), lastResults(h.state).get("load")?.at], [["complete"], "baseline"]);
});

test("what the steps left to the owner is numbered once per text, in the order in which they started", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish({ "p1-execute": { manual_checks: ["b\nc", "a"] }, audit1: { manual_checks: ["b c", " ", "d"] } });
	h.feedBack();
	h.finish({ "p2-plan": { manual_checks: ["e", "a"] } });
	assert.deepEqual(ownerItems(h.state), [
		{ step: "p1-execute", text: "b c" }, { step: "p1-execute", text: "a" }, { step: "audit1", text: "d" }, { step: "p2-plan", text: "e" },
	]);
});

test("choices and step decisions are collected in order with whitespace normalized", () => {
	const h = new Host({ plans: [draft("a")] });
	h.go();
	h.send({
		type: "noted", notes: [], changes: [],
		choices: [{ choice: "Use\nSQLite", reason: "it is\nsmall", alternatives: ["files", " "] }],
	});
	h.finish({ "p1-plan": { decisions: ["split\nmodule", " "] }, "p1-execute": { decisions: ["added index"] } });
	assert.deepEqual(choiceItems(h.state), [
		{ source: null, choice: "Use SQLite", reason: "it is small", alternatives: ["files"] },
		{ source: "p1-plan", choice: "split module", reason: "", alternatives: [] },
		{ source: "p1-execute", choice: "added index", reason: "", alternatives: [] },
	]);
});

test("only a closed round of the last commit ends the run", () => {
	const h = new Host({ plans: [draft("a")] });
	h.finish();
	assert.equal(auditsDone(h.state), true);
	assert.equal(auditsDone({ ...h.state, head: "m2" }), false);
	assert.equal(auditsDone({ ...h.state, audits: h.state.audits.map((a) => ({ ...a, overtaken: true })) }), false);
	assert.deepEqual(outcome({ ...h.state, tip: "x1" }).items, [{ kind: "audit", plan: null, text: "no audit of the final commit" }]);
	assert.equal(auditsDone({ ...h.state, audits: h.state.audits.map((a) => ({ ...a, closed: false })) }), false);
});

test("one that was needed and has no result is open, with paths too", () => {
	const lost = { status: "failed" as const };
	const h = withPaths({ endPrompts: ["look"] });
	h.finish({ "end1-check1": lost, "end1-check2": lost });
	assert.deepEqual(of(h), ["complete with open items", "check: look"]);
	const halted = withPaths({ endPrompts: ["look"] });
	halted.finish({ "end1-check1": stopAt("x") });
	assert.deepEqual(of(halted), ["halted", "check: look"]);
});

test("a check for the end only is judged by the end", () => {
	const h = new Host({ plans: [draft("a")], endChecks: ["load"], baselineRed: ["load"] });
	h.finish();
	assert.deepEqual([of(h), lastResults(h.state).get("load")?.at, lastResults(h.state).get("test")?.at], [["complete"], "end", 1]);
	const both = new Host({ plans: [draft("a")], checks: ["test"], endChecks: ["test"], baselineRed: ["test"] });
	both.alwaysRed.end = ["test"];
	both.finish();
	assert.deepEqual([of(both), lastResults(both.state).get("test")?.at], [["complete with open items", "check: test"], "end"]);
});

test("a halt does not hide what the last commands at the end found", () => {
	const halted = (step: string) => {
		const h = new Host({ plans: [draft("a")], endChecks: ["load"], endPrompts: ["look"] });
		h.red.end = ["load"]; // the first time only
		h.finish({ [step]: stopAt("x") });
		return [of(h), lastResults(h.state).get("load")?.at, lastResults(h.state).get("load")?.result?.ok];
	};
	assert.deepEqual(halted("end1-check1"), [["halted", "check: load", "check: look"], "end", false]);
	assert.deepEqual(halted("end2-check1"), [["halted", "check: look"], "end", true]);
});

test("a merge after the last checks at the end decides about a check for both places", () => {
	const h = new Host({ plans: [draft("a")], checks: ["test"], endChecks: ["test"] });
	h.red.end = ["test"];
	h.finish({ audit2: stopAt("x") });
	assert.deepEqual([of(h), lastResults(h.state).get("test")?.at], [["halted"], 2]);
});

test("a stop point, and a run that could not start, are halted", () => {
	const h = new Host({ plans: [draft("a"), draft("b")] });
	h.go();
	h.report("p1-plan", stopAt("x"));
	assert.deepEqual(of(h), ["halted", "plan p1: blocked: x: seen", "plan p2: skipped: run halted at plan 1's stop point"]);
	const none = new Host({ plans: [draft("a")] });
	none.answer = () => "none";
	none.go();
	assert.deepEqual(of(none), ["halted"]);
});

test("before the end the outcome is never complete", () => {
	const h = new Host({ plans: [draft("a")] });
	assert.notEqual(outcome(h.state).result, "complete");
	h.go();
	assert.notEqual(outcome(h.state).result, "complete");
});

/** The same numbers for the same seed, so a failure can be repeated. */
const random = (seed: number) => () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;

test("200 random runs all end, also after what the owner orders, keep every limit, merge no plan twice, and call only clean runs complete", () => {
	const taken = { ruled: 0, ruled_on_a_drop: 0, fed_back: 0, merged: 0, refused: 0, late_syncs: 0, overtaken: 0 };
	for (let seed = 1; seed <= 200; seed++) {
		const r = random(seed);
		const p = (chance: number) => r() < chance;
		const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
		const plans = Array.from({ length: 1 + Math.floor(r() * 5) }, (_, i) => draft(`p${i + 1}`, {
			depends_on: Array.from({ length: i }, (_, j) => j + 1).filter(() => p(0.3)),
			paths: p(0.8) ? [pick(["a", "b", "c", "a/x"])] : [],
			stop_point: p(0.1) ? "stop" : null,
		}));
		const lanes = pick([1, 2]);
		const h = new Host({ plans, lanes, checks: ["t", "u"], prompts: seed % 2 ? ["look", "call"] : [],
			endChecks: seed % 3 ? ["u", "v"] : [], endPrompts: seed % 5 < 2 ? ["look", "walk"] : [], baselineRed: p(0.3) ? ["u"] : [] });
		const green = h.results.bind(h);
		h.results = (key) => green(key).map((x) => ({ ...x, ok: x.ok && !p(0.1) }));
		h.answer = (d) => {
			const a = h.answerDefault(d);
			if (a.kind === "compare") a.new_reason = p(0.3);
			if (a.kind === "stop_check") a.met = p(0.3);
			if (d.kind === "problem" && a.kind === "problem") {
				const problem = problemOf(h.state, d.id)!;
				if (problem.reopens && allowed(h.state, problem).includes("again") && p(0.7)) a.do = "again";
			}
			return p(0.1) ? "none" : a;
		};
		let syncs: string[] = []; // since the last order
		const work = h.work.bind(h);
		h.work = (w) => {
			if (w.do === "launch" && w.kind === "sync" && w.plan !== null) {
				syncs.push(w.step);
				if (h.plan(w.plan).steps.some((s) => s.kind === "review")) taken.late_syncs++;
			}
			if (w.do === "merge" && h.facts.behind.includes(w.plan)) {
				const own = syncs.filter((step) => step.startsWith(`p${w.plan}-`));
				assert.ok(own.length >= 3, `seed ${seed}: plan ${w.plan} merges without the integration branch's commits`);
			}
			work(w);
		};
		const reported = new Set<string>();
		let orders = 0;
		const drive = () => {
			for (let i = 0; !h.state.ended; i++) {
				const running = h.running();
				assert.ok(i < 400 && running.length, `seed ${seed} hangs after ${h.log.slice(-5).join(", ")}`);
				const inTails = h.state.plans.filter((x) => x.status === "running" && x.steps.some(inTail));
				const roundsClosed = h.state.audits.every((a) => a.closed) || plansDone(h.state);
				if (!h.state.problems!.some((x) => x.reopens)) {
					assert.ok(inTails.length < 2, `seed ${seed}: two plans between review and merge`);
					assert.ok(roundsClosed, `seed ${seed}: a plan runs beside a round`);
				}
				// A ruling opens dropped plans again where they were, also when a round halted. But one goes on after the other.
				const now = working(h.state).map((x) => x.n);
				for (const { work: w } of h.state.doing) {
					const ofRound = w.do === "launch" ? stepOf(h.state, w.step)!.audit !== null : w.do === "verify" && w.plan === "end";
					assert.ok(roundsClosed || !ofRound, `seed ${seed}: ${workKey(w)} beside a plan`);
					if (!("plan" in w) || typeof w.plan !== "number") continue;
					assert.ok(now.includes(w.plan), `seed ${seed}: ${workKey(w)} beside a plan that it does not fit`);
					if (isTail(w)) assert.equal(w.plan, h.state.integrating, `seed ${seed}: ${workKey(w)} while another plan is there`);
				}
				// Between its review and its merge a plan can only be behind after a refused merge into the main branch.
				const late = h.state.deliveries.length ? 0.7 : 0;
				h.facts.behind = h.state.plans.filter((x) => p(x.steps.some(inTail) ? late : 0.3)).map((x) => x.n);
				const step = pick(running);
				if (p(plansDone(h.state) ? 0.2 : 0.05)) h.tip = `x${orders}-${i}`;
				if (p(0.1)) h.send({ type: "asked", id: `q${reported.size}-${i}`, step, text: "?" });
				if (p(0.05)) {
					h.send({ type: "launch_failed", step, reason: "no window" });
					h.go();
					continue;
				}
				assert.ok(!reported.has(step), `seed ${seed}: ${step} runs twice`);
				reported.add(step);
				const end = p(0.03) ? { status: "blocked" as const } : p(0.03) ? { status: "failed" as const } : p(0.02) ? stopAt("x", p(0.5)) : {};
				h.report(step, { ...(/review|check/.test(step) ? blockers(p(0.5) ? 1 : 0, p(0.5) ? 1 : 0) : {}), ...(step.startsWith("audit") && p(0.5) ? { gaps: ["g"] } : {}), ...end });
			}
		};
		const gapPlans = () => h.state.plans.filter((x) => x.kind === "gap").length;
		/** What an order to merge leaves as it was: all but what its own session left. */
		const ofTheWork = () => {
			const { result, items } = outcome(h.state);
			return [result === "halted", items.filter((x) => x.kind !== "sync")];
		};
		const holds = (gapsBefore: number) => {
			const merges = h.log.filter((x) => x.startsWith("merge p"));
			assert.equal(new Set(merges).size, merges.length, `seed ${seed}`);
			const names = [...h.state.plans, ...h.state.audits, ...h.state.deliveries].flatMap((x) => x.steps.map((s) => s.name));
			assert.equal(new Set(names).size, names.length, `seed ${seed}`);
			assert.deepEqual([h.state.doing, h.state.integrating, h.log.filter((x) => /review4/.test(x))], [[], null, []], `seed ${seed}`);
			// A round for the first audit and for each gap plan, and two more because of commits. Every check is up to three prompts.
			if (!orders) assert.deepEqual(h.log.filter((x) => /^(p\d+-check5|end\d+-check7|audit6)/.test(x)), [], `seed ${seed}`);
			assert.ok(gapPlans() - gapsBefore <= 2, `seed ${seed}`);
			assert.equal(h.state.resumed.length, orders, `seed ${seed}`);
			if (h.state.audits.some((a) => a.overtaken)) taken.overtaken++;
			if (outcome(h.state).result !== "complete") return;
			const merges_main = h.state.resumed.at(-1)?.by === "merge"; // that is no work on the plans, and it moves the branch
			assert.equal(h.state.audits.at(-1)!.commit, merges_main ? finalCommit(h.state) : h.tip, `seed ${seed}: nobody audited the final commit`);
			const clean = h.state.plans.every((x) => x.status === "merged" && !x.unresolved_blocking.length) && h.state.audits.at(-1)?.gaps?.length === 0;
			assert.ok(clean && !h.state.halt && openSync(h.state) === null, `seed ${seed}`);
			const { results, prompts } = h.state.audits.at(-1)!.checks ?? { results: [], prompts: [] };
			assert.ok(results.every((x) => x.ok) && prompts.every((name) => results.some((x) => x.check === name)), `seed ${seed}`);
		};
		h.go();
		drive();
		holds(0);
		for (orders = 1; orders <= 6 && p(0.85); orders++) {
			const [before, gapsBefore] = [ofTheWork(), gapPlans()];
			syncs = [];
			if (p(0.5) && !orderProblems(h.state, { do: "integrate" }).length) {
				h.syncs = Array.from({ length: 2 }, () => (p(0.3) ? { conflict: "a.txt" } : p(0.05) ? { reason: "git" } : { moved: p(0.5) }));
				h.mainFails = p(0.1) ? "in the way" : null;
				h.integrate();
				drive();
				assert.deepEqual([ofTheWork(), gapPlans()], [before, gapsBefore], `seed ${seed}`);
				taken["commit" in h.state.deliveries.at(-1)!.result! ? "merged" : "refused"]++;
			} else {
				const dropped = !h.state.halt && toReopen(h.state).length > 0 && p(0.4);
				taken[h.state.halt ? "ruled" : dropped ? "ruled_on_a_drop" : "fed_back"]++;
				if (h.state.halt || dropped) h.rule();
				else h.feedBack("more", lanes > 1 || p(0.5) ? ["a"] : []);
				drive();
			}
			holds(gapsBefore);
			assert.ok(h.state.deliveries.every((x) => x.result), `seed ${seed}`);
			const [merged, ...more] = h.state.deliveries.filter((x) => "commit" in x.result!);
			assert.equal(more.length, 0, `seed ${seed}`);
			if (!merged) continue;
			assert.ok(merged === h.state.deliveries.at(-1) && verdict(h.state, merged.checks!).green, `seed ${seed}`);
			break; // nothing can be ordered after it
		}
	}
	assert.ok(taken.ruled > 30 && taken.ruled_on_a_drop > 20 && taken.fed_back > 100 && taken.merged > 50 && taken.refused > 50 && taken.late_syncs > 20 && taken.overtaken > 50, JSON.stringify(taken));
});
