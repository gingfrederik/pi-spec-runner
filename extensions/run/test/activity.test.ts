import assert from "node:assert/strict";
import { test } from "node:test";
import { placeName, widgetLines, workLine, workName } from "../core/activity.ts";
import type { RunEvent, Work } from "../core/protocol.ts";
import { draft, Host } from "./host.ts";

/** The lines of everything that happens to the host from now on. */
function follow(h: Host): string[] {
	const said: string[] = [];
	const send = h.send.bind(h);
	h.send = (event) => {
		const before = h.state;
		send(event);
		const line = workLine(before, { at: h.now(), ...event } as RunEvent, h.state);
		if (line) said.push(`[${line.label}] ${line.text}`);
	};
	return said;
}

test("a work has a name, and its commands a place", () => {
	const works: [Work, string, string][] = [
		[{ do: "baseline" }, "baseline", "baseline"],
		[{ do: "start_plan", plan: 2, lane: 0 }, "p2 start", "p2"],
		[{ do: "verify", plan: 2, stage: "start" }, "p2 checks", "p2"],
		[{ do: "verify", plan: 2, stage: "merge" }, "p2 checks", "p2"],
		[{ do: "verify", plan: "end" }, "end checks", "end"],
		[{ do: "verify", plan: "main" }, "main checks", "main"],
		[{ do: "merge", plan: 2 }, "p2 merge", "p2"],
		[{ do: "sync_main" }, "main sync", "main"],
		[{ do: "merge_main" }, "main merge", "main"],
		[{ do: "launch", step: "p2-repair", kind: "repair", plan: 2, round: null, problem: "P3" }, "p2-repair", "p2-repair"],
		[{ do: "write_report" }, "report", "report"],
	];
	for (const [work, name, place] of works) assert.deepEqual([workName(work), placeName(work)], [name, place], JSON.stringify(work));
});

test("each work of a run has a line when it starts and one when it ends, with the problem that it opened", () => {
	const h = new Host({ plans: [draft("a")] });
	const said = follow(h);
	h.red["p1 merge"] = ["test"];
	h.finish();
	// The host's clock goes one second with each event, and a work's result is the event after its `intended`.
	const whole = [
		"[baseline] started", "[baseline] green, 1 s",
		"[p1 start] started", "[p1 start] done: /r/.worktrees/demo-1, 1 s",
		"[p1 checks] started", "[p1 checks] green, 1 s",
		"[p1-plan] opened in @p1-plan",
		"[p1 checks] red: test (exit 1), 1 s — problem P1",
		"[p1-repair] opened in @p1-repair for problem P1",
		"[p1 merge] started", "[p1 merge] merged as m1, 1 s",
		"[audit1] opened in @audit1",
		"[report] started", "[report] written, 1 s",
	];
	for (const line of whole) assert.ok(said.includes(line), `${line}\n${said.join("\n")}`);
	assert.ok(said.some((line) => /^\[p1-repair\] reported done, \d+ s$/.test(line)), said.join("\n"));
	assert.ok(said.indexOf("[p1 checks] red: test (exit 1), 1 s — problem P1") < said.indexOf("[p1-repair] opened in @p1-repair for problem P1"));
	assert.ok(!said.some((line) => line.includes("undefined") || line.includes("\n")), said.join("\n"));
});

test("a work that fails says its reason in one line, and an event that came twice says nothing", () => {
	const h = new Host({ plans: [draft("a")] });
	const said = follow(h);
	h.baselineFails = ["the install command failed (exit 127): npm ci\nnpm: command not found\nlog: /x.log"];
	h.holdProblems();
	h.go();
	assert.deepEqual(said, ["[baseline] started", "[baseline] failed: the install command failed (exit 127): npm ci, 1 s — problem P1"]);
	const before = h.state;
	const again: RunEvent = { at: h.now(), type: "baseline_failed", reason: "again" };
	assert.equal(workLine(before, again, before), null);
});

test("checks that could not be done, and checks that a session each follows, say so", () => {
	const h = new Host({ plans: [draft("a")], prompts: ["look"] });
	const said = follow(h);
	h.go();
	h.report("p1-plan");
	h.report("p1-execute");
	h.report("p1-review1");
	assert.ok(said.includes("[p1 checks] green; a session each for look, 1 s"), said.join("\n"));

	const end = new Host({ plans: [draft("a")], endChecks: ["load"] });
	const at_end = follow(end);
	end.endNotDone = "files that are not committed:\n- x.txt";
	end.holdProblems();
	end.finish();
	assert.ok(at_end.includes("[end checks] not done: files that are not committed:, 1 s"), at_end.join("\n"));
});

test("the widget has one line for each work under way: the plan, the work, the command, its minutes", () => {
	const h = new Host({ plans: [draft("a", { paths: ["a"] }), draft("b", { paths: ["b"] })], lanes: 2 });
	h.go();
	const [first, second] = h.running(); // a step of each plan
	const at = Date.parse(h.now());
	assert.deepEqual(widgetLines(h.state, [], at + 125_000), [`${first} · 2 min`, `${second} · 2 min`]);

	const checking = new Host({ plans: [draft("a")] });
	checking.answer = () => "wait";
	checking.go();
	checking.send({ type: "decided", decision: { kind: "setup" }, answer: checking.answerDefault({ kind: "setup" }) });
	const [baseline] = checking.decide();
	checking.send({ type: "intended", work: baseline as Work, session_id: null });
	const now = Date.parse(checking.now());
	const long = `npm test -- ${"x".repeat(80)}`;
	assert.deepEqual(widgetLines(checking.state, [], now), ["baseline · 0 min"]);
	assert.deepEqual(widgetLines(checking.state, [{ at: "baseline", name: "unit", command: "npm\n  test", since: now }], now + 60_000), ["baseline · unit: `npm test` · 1 min"]);
	assert.deepEqual(widgetLines(checking.state, [{ at: "p9", name: "unit", command: "npm test", since: now }], now), ["baseline · 0 min"]); // another work's command
	assert.deepEqual(widgetLines(checking.state, [{ at: "baseline", name: "unit", command: long, since: now }], now), [`baseline · unit: \`${long.slice(0, 59)}…\` · 0 min`]);
	assert.deepEqual(widgetLines({ ...checking.state, ended: checking.now() }, [], now), []);
});
