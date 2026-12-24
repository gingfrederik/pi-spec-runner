import assert from "node:assert/strict";
import { test } from "node:test";
import { outcome } from "../core/outcome.ts";
import { blockers, draft, Host, stopAt } from "./host.ts";

const of = (h: Host) => {
	const { result, items } = outcome(h.state);
	return [result, ...items.map((i) => `${i.kind}${i.plan ? ` p${i.plan}` : ""}: ${i.text}`)];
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

test("200 random runs all end, keep every limit, merge no plan twice, and call only clean runs complete", () => {
	for (let seed = 1; seed <= 200; seed++) {
		const r = random(seed);
		const p = (chance: number) => r() < chance;
		const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
		const plans = Array.from({ length: 1 + Math.floor(r() * 5) }, (_, i) => draft(`p${i + 1}`, {
			depends_on: Array.from({ length: i }, (_, j) => j + 1).filter(() => p(0.3)),
			paths: p(0.8) ? [pick(["a", "b", "c", "a/x"])] : [],
			stop_point: p(0.1) ? "stop" : null,
		}));
		const h = new Host({ plans, lanes: pick([1, 2]), checks: ["t", "u"], prompts: seed % 2 ? ["look", "call"] : [], baselineRed: p(0.3) ? ["u"] : [] });
		const green = h.results.bind(h);
		h.results = (key) => green(key).map((x) => ({ ...x, ok: x.ok && !p(0.1) }));
		h.answer = (d) => {
			const a = h.answerDefault(d);
			if (a.kind === "compare") a.new_reason = p(0.3);
			if (a.kind === "stop_check") a.met = p(0.3);
			return p(0.1) ? "none" : a;
		};
		h.go();
		for (let i = 0; !h.state.ended; i++) {
			const running = h.running();
			assert.ok(i < 400 && running.length, `seed ${seed} hangs after ${h.log.slice(-5).join(", ")}`);
			h.facts.behind = h.state.plans.filter(() => p(0.3)).map((x) => x.n);
			const step = pick(running);
			if (p(0.1)) h.send({ type: "asked", id: `q${i}`, step, text: "?" });
			if (p(0.05)) {
				h.send({ type: "launch_failed", step, reason: "no window" });
				h.go();
				continue;
			}
			const end = p(0.03) ? { status: "blocked" as const } : p(0.03) ? { status: "failed" as const } : p(0.02) ? stopAt("x", p(0.5)) : {};
			h.report(step, { ...(/review|check/.test(step) ? blockers(p(0.5) ? 1 : 0, p(0.5) ? 1 : 0) : {}), ...(step.startsWith("audit") && p(0.5) ? { gaps: ["g"] } : {}), ...end });
		}
		const merges = h.log.filter((x) => x.startsWith("merge"));
		assert.equal(new Set(merges).size, merges.length, `seed ${seed}`);
		assert.deepEqual([h.state.doing, h.log.filter((x) => /review4|check5|audit4/.test(x))], [[], []], `seed ${seed}`);
		const clean = h.state.plans.every((x) => x.status === "merged" && !x.unresolved_blocking.length) && h.state.audits.at(-1)?.gaps?.length === 0;
		if (outcome(h.state).result === "complete") assert.ok(clean && !h.state.halt, `seed ${seed}`);
	}
});
