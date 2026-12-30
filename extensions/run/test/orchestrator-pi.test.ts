import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newPlan } from "../core/plans.ts";
import type { RunEvent } from "../core/protocol.ts";
import { LABELS } from "../core/report.ts";
import type { Halt, RunState } from "../core/state.ts";
import { orchestratorText } from "../host/ask.ts";
import { loadState, readIntact, readJson, runDir, runRoot, saveState, writeJson } from "../io/dir.ts";
import { bootId, isAlive, type Owner } from "../io/lease.ts";
import { type Look, type Orchestrator, runInline, runOrchestrator, runStep, type Say, skip } from "./pi.ts";
import { aDraft, commit, makeRepo, makeStep, makeTmp, SPEC, type T, until, write } from "./repo.ts";
import { shellQuote } from "../../worktree/rewrite.ts";
import { aCheck } from "./sim.ts";

const DECIDING = ["run_setup", "run_plans", "run_answer", "run_compare", "run_stop_check", "run_resolve", "run_finish"];
const OWN = [...DECIDING, "run_note", "run_status", "run_rule", "run_feedback", "run_integrate"];
const haltIt: Say = [["run_resolve", { do: "halt", why: "Install the skill." }]];
const HANG: Say = { hang: "until aborted" };
const check = (command = "true") => ({ name: "health", source: "AGENTS.md", command });
const setup = (x: Record<string, unknown> = {}): Say => [
	["run_setup", { install_command: null, checks: [check()], env: {}, lane_env: [{}], pi_flags: [], choices: [], ...x }],
];
const note: Say = [["run_note", { notes: ["use SQLite"], changes: [], choices: [] }]];
/** Runs until `go`. */
const waiting = (file = "go") => `until [ -e '${file}' ]; do sleep 0.1; done`;
const untilGo: Say = [["bash", { command: waiting() }]];
const go = ({ look }: Orchestrator, file = "go") => fs.writeFileSync(path.join(look().run.main_checkout, file), "");
/** Its only check runs until `go`, and writes `begun`. */
const inBaseline = (run: RunState) => {
	const at = (name: string) => path.join(run.main_checkout, name); // the check runs in another folder
	const checks = [aCheck({ command: `touch '${at("begun")}'; ${waiting(at("go"))}` })];
	run.setup = { install_command: null, checks, env: {}, lane_env: [{}], pi_flags: [] };
	run.doing = [{ work: { do: "baseline" }, since: run.started }];
};
const halt: Halt = { why: "setup", plan: null, words: null, evidence: "no node", at: "2026-01-01T00:00:00Z" };
const isSplit = (text: string) => text.startsWith("Decision: split");
const count = ({ events }: Look, type: RunEvent["type"]) => events.filter((e) => e.type === type).length;
/** Its orchestrator's pi, by the pid in the run's own `owner.json`. */
const runs = ({ owner }: Look) => owner !== null && isAlive(owner);
const ofThisTest = (): Owner => ({ pid: process.pid, boot_id: bootId(), session_id: "s", beat: new Date().toISOString() });

test("an orchestrator in a real Pi with a scripted model", { skip, concurrency: 4 }, (t) => {
	const it = (name: string, fn: (t: T) => Promise<void>) => void t.test(name, fn);

	it("a model that answers nothing still ends with a report", async (t) => {
		const o = await runOrchestrator(t, { says: [] });
		const { run, seen, owner, pid } = await o.until(({ run }) => run.ended !== null, "the end of the run");
		assert.equal(run.halt?.why, "setup");
		assert.match(fs.readFileSync(o.dir.report, "utf8"), /^# demo: halted/);
		assert.ok(seen.some((text) => text.startsWith("Reminder 2 of 2")), seen.join("\n\n"));

		const now = o.look();
		assert.ok(runs(now) && pid !== null && isAlive({ pid, boot_id: bootId() }) && (await o.mux.alive(o.handle)));
		assert.deepEqual([now.owner!.pid, now.owner!.session_id], [owner!.pid, o.session_id]);
		assert.equal(now.seen.length, 6); // three times each of the two questions, and no turn for the report
	});

	it("Pi's program status is working until the run has ended, and done once then", async (t) => {
		const o = await runOrchestrator(t, { says: [], env: { PI_PROGRAM_STATUS: "1" } });
		const raw = path.join(makeTmp(t), "pane.raw");
		assert.equal(spawnSync("tmux", [...o.tmux, "pipe-pane", "-t", o.handle, `cat > ${shellQuote(raw)}`]).status, 0);
		const states = () => [...fs.readFileSync(raw, "utf8").matchAll(/\x1b\]7501;state=([a-z]+)/g)].map((m) => m[1]);
		const { seen } = await o.until(({ run }) => run.ended !== null, "the end of the run");
		assert.equal(seen.length, 6); // six turns ended while the run was under way
		await until(() => states().at(-1) === "done", "the done of the end");
		// Pi says `idle` once when it starts, before the run is attached; the pipe may or may not have been on by then.
		const all = states();
		const during = all.slice(Math.max(0, all.indexOf("working")));
		assert.deepEqual(during.filter((state) => state !== "working"), ["done"]);
	});

	it("a refused answer comes back, and a good one is applied and ends the turn", async (t) => {
		const o = await runOrchestrator(t, { says: [setup({ lane_env: [] }), setup({ checks: "x" }), setup(), HANG] });
		const now = await o.until(({ seen }) => seen.some(isSplit), "the question about the split");
		assert.deepEqual(now.run.setup, {
			install_command: null, checks: [aCheck({ command: "true", timeout_min: 60 })], env: {}, lane_env: [{}], pi_flags: [],
		});
		assert.deepEqual(now.run.baseline?.results.map(({ ok }) => ok), [true]);
		assert.equal(count(now, "call_refused"), 2);
		assert.match(now.seen[0], /^Decision: setup/);
		assert.match(now.seen[1], /^lane_env needs one object per lane/);
		assert.match(now.seen[2], /checks/);
		assert.deepEqual(now.seen.slice(3).map(isSplit), [true]);
	});

	it("a setup with a prompt check is stored with its defaults", async (t) => {
		const skill = makeTmp(t);
		write(skill, { "SKILL.md": "---\nname: look\ndescription: Look at the app.\n---\nLook at the app.\n" });
		const asked = { source: "AGENTS.md" };
		const checks = [
			{ ...asked, name: "health", command: "true", prompt: " " },
			{ ...asked, name: "look", command: "", prompt: "/skill:look at the app", at: ["plan", "end"] },
			{ ...asked, name: "call", prompt: "Call the app.", at: ["end"] },
		];
		const o = await runOrchestrator(t, { says: [setup({ checks }), HANG], flags: ["--skill", skill] });
		const now = await o.until(({ seen }) => seen.some(isSplit), "the question about the split");
		assert.deepEqual(now.run.setup?.checks, [
			aCheck({ command: "true", timeout_min: 60 }),
			{ ...asked, name: "look", at: ["plan", "end"], paths: [], prompt: "/skill:look at the app" },
			{ ...asked, name: "call", at: ["end"], paths: [], prompt: "Call the app." },
		]);
		assert.deepEqual([count(now, "call_refused"), now.run.baseline?.results.map((r) => r.check)], [0, ["health"]]);
	});

	it("a setup with a prompt check whose skill is not there is a problem of the baseline, and the model can halt the run", async (t) => {
		const checks = [{ name: "look", source: "AGENTS.md", prompt: "/skill:no-such-skill" }];
		const o = await runOrchestrator(t, { says: [setup({ checks }), haltIt, HANG] });
		const { run, seen } = await o.until(({ run }) => run.halt !== null, "the halt");
		assert.match(seen[1], /^Decision: problem/);
		assert.equal(run.problems![0].what, "the check look cannot run: there is no skill no-such-skill here");
		assert.deepEqual([run.halt?.why, run.halt?.evidence], ["problem", "Install the skill."]);
	});

	it("plans and changes together, or none of them, are a refused answer", async (t) => {
		const plan = { slug: "a", scope: "all", depends_on: [], paths: ["."], stop_point: null };
		const o = await runOrchestrator(t, {
			says: [setup(), [["run_plans", { plans: [plan], changes: [{ n: 1, carry: [] }], choices: [] }]], [["run_plans", { choices: [] }]], HANG],
		});
		const now = await o.until(({ seen }) => seen.length === 4, "the two refusals");
		assert.equal(now.run.decision?.refused, 2);
		for (const text of now.seen.slice(2)) assert.match(text, /either `plans` .* or `changes`/);
	});

	it("an empty list next to the plans or the changes counts as left out", async (t) => {
		const plan = { slug: "No branch", scope: "all", depends_on: [], paths: ["."], stop_point: null };
		const both = (plans: unknown[], changes: unknown[]): Say => [["run_plans", { plans, changes, choices: [] }]];
		const o = await runOrchestrator(t, { says: [setup(), both([plan], []), both([], [{ n: 1, carry: ["x"] }]), both([], []), HANG] });
		const { seen } = await o.until(({ seen }) => seen.length === 5, "the three answers");
		assert.match(seen[2], /The slug of plan 1 becomes a branch name/); // read as a split
		for (const text of seen.slice(3)) assert.match(text, /The open decision is split, not revise/); // no change is an answer to a revise
	});

	it("a turn that ends with an error is not counted, and the decision is asked again after the owner's next turn", async (t) => {
		const o = await runOrchestrator(t, { says: [{ error: "invalid api key" }, "hello", HANG] });
		const { run, seen, events } = await o.until(({ run }) => run.decision?.errored === true, "the error");
		assert.deepEqual(events.flatMap((e) => (e.type === "turn_ended" ? [e.ending] : [])), ["error"]);
		assert.deepEqual([run.decision?.missed, seen.length], [0, 1]);
		await o.mux.send(o.handle, "Hi");
		const after = await o.until(({ seen }) => seen.length === 3, "the question once more");
		assert.match(after.seen[2], /^Decision: setup/); // without a reminder
	});

	it("run_finish gives the report its first lines and its words", async (t) => {
		const labels = Object.fromEntries(LABELS.map((label) => [label, `${label} (de)`]));
		const o = await runOrchestrator(t, {
			says: [[["run_finish", { opening: "Nichts gebaut." }]], [["run_finish", { opening: "Nichts gebaut.", labels }]]],
			prepare: (run) => void Object.assign(run, { halt, language: "German" }),
		});
		const { seen } = await o.until(({ run }) => run.ended !== null, "the end of the run");
		assert.deepEqual([seen.length, /^labels lacks these words/.test(seen[1])], [2, true]);
		const report = fs.readFileSync(o.dir.report, "utf8");
		assert.match(report, /Nichts gebaut\./);
		assert.match(report, /\(de\)/);
	});

	it("resuming a session re-attaches via ROLE_ENTRY without SPEC_RUNNER_ROLE", async (t) => {
		const o = await runOrchestrator(t, { says: [setup(), HANG, HANG] });
		const before = await o.until(({ seen }) => seen.some(isSplit), "the question about the split");
		await o.close();
		assert.equal(o.look().owner, null);
		assert.ok(before.pid !== null && !isAlive({ pid: before.pid, boot_id: bootId() }));
		await o.reopen();
		const after = await o.until(({ seen }) => seen.filter((s) => s.includes("Decision: split")).length === 2, "the question once more");
		assert.ok(runs(after) && after.owner!.pid !== before.owner!.pid);
		assert.equal(after.owner!.session_id, o.session_id);
		assert.equal(count(after, "baseline_done"), 1);
		assert.ok(after.section?.includes(orchestratorText(after.run, o.dir)), after.section ?? "null");
		assert.equal(after.run.decision?.turn, true);
	});

	it("a new session in the orchestrator's tab says that nobody drives the run, and an ended run says nothing", async (t) => {
		const o = await runOrchestrator(t, { says: ["hello"], prepare: inBaseline });
		await o.until(runs, "the lease");
		await o.mux.send(o.handle, "Hi"); // Pi keeps a session once it has an answer
		await o.shows("hello");
		await o.mux.send(o.handle, "/new");
		await o.shows("Nobody drives the run demo now");
		assert.equal(o.look().owner, null);

		const ended = await runOrchestrator(t, { says: [], prepare: (run) => void (run.ended = "2026-01-02T00:00:00Z") });
		await ended.until(runs, "the lease");
		await ended.mux.send(ended.handle, "/new");
		await ended.shows("New session started");
		assert.doesNotMatch(await ended.mux.tail(ended.handle), /Nobody drives/);
	});

	it("an error at attach notifies a warning and keeps Pi open without exiting", async (t) => {
		const o = await runOrchestrator(t, {
			says: ["hello"],
			prepare: (_run, dir) => fs.mkdirSync(dir.owner, { recursive: true }),
		});
		await o.shows("EISDIR");
		const pid = o.look().pid;
		assert.ok(pid !== null && isAlive({ pid, boot_id: bootId() }));
		await o.mux.send(o.handle, "Hi");
		const after = await o.until(({ seen }) => seen.length === 1, "response after attach error");
		assert.ok(after.tools.includes("start_run"));
		assert.deepEqual(OWN.filter((name) => after.tools.includes(name)), []);
		assert.ok(isAlive({ pid, boot_id: bootId() }));
	});

	it("an error after the lease is taken gives it back and keeps Pi open without exiting", async (t) => {
		const o = await runOrchestrator(t, { says: ["hello"], env: { SPEC_RUNNER_FLAGS: "no json" } });
		await o.shows("Unexpected token");
		await o.until(({ owner }) => owner === null, "the free lease");
		const pid = o.look().pid;
		assert.ok(pid !== null && isAlive({ pid, boot_id: bootId() }));
		await o.mux.send(o.handle, "Hi");
		const after = await o.until(({ seen }) => seen.length === 1, "response after post-lease error");
		assert.ok(after.tools.includes("start_run"));
		assert.deepEqual(OWN.filter((name) => after.tools.includes(name)), []);
	});

	/**
	 * A run that is over when its check ends, whose model then gives 5 refused answers and goes on. The host
	 * ends that turn, because its decision is settled, but not while the owner is there. `typed` comes before all that.
	 */
	const settledWith = async (t: T, typed: string, flags: string[] = []) => {
		const none: Say = [["run_plans", { choices: [] }]];
		const o = await runOrchestrator(t, {
			says: ["hello", none, none, none, none, none, [["bash", { command: waiting("go on") }]], "bye"],
			prepare: (run) => inBaseline(Object.assign(run, { halt })),
			flags,
		});
		// The host's first look is over then. One that sees what is typed takes the owner for present, and rightly so.
		await until(() => fs.existsSync(path.join(o.look().run.main_checkout, "begun")), "the check", 60_000);
		await o.mux.send(o.handle, typed);
		await o.until(({ seen }) => seen.length === 1, "the turn before the question");
		await o.shows("hello");
		go(o);
		const { seen } = await o.until(({ run }) => run.ended !== null, "the end of the run");
		assert.match(seen[1], /^Decision: finish/);
		return o;
	};
	it("the turn that the owner is at is not ended, and the last refusal says that the decision is settled", async (t) => {
		const o = await settledWith(t, "Hi");
		const { seen } = await o.until(({ seen }) => seen.length === 7, "the last refusal");
		assert.equal(seen[0], "Hi");
		assert.deepEqual(seen.slice(2).map((text) => text.includes("This decision is settled")), [false, false, false, false, true]);
		go(o, "go on");
		await o.until(({ seen }) => seen.length === 8, "the rest of the turn");
	});
	it("what another extension takes from the owner, and what it sends itself, is no message of his", async (t) => {
		const file = path.join(makeTmp(t), "takes.ts");
		fs.writeFileSync(file, `export default (pi) => pi.on("input", ({ source }) => {
			if (source !== "interactive") return;
			setTimeout(() => pi.sendUserMessage("from an extension"), 100);
			return { action: "handled" };
		});`);
		const o = await settledWith(t, "Hi", ["-e", file]);
		await o.shows("Operation aborted");
		assert.equal(o.look().seen[0], "from an extension");
	});

	it("a stuck aborted turn notifies the owner and marks the turn ended without exiting Pi", async (t) => {
		const o = await runOrchestrator(t, { says: [{ hang: "for ever" }], env: { FAUX_SPEED: "150" } });
		const before = await o.until(({ seen }) => seen.length === 1, "the question about the setup");
		await o.until(({ events }) => events.some((e) => e.type === "turn_ended" && e.ending === "other"), "turn_ended other");
		await o.shows("aborted turn is stuck");
		const after = o.look();
		assert.ok(runs(after) && after.owner!.pid === before.owner!.pid);
	});

	it("a message of the owner reaches the notes, and the turn that he joins is not a missed one", async (t) => {
		const o = await runOrchestrator(t, { says: [untilGo, note, "noted", HANG] });
		await o.until(({ seen }) => seen.length === 1, "the question about the setup");
		await o.mux.send(o.handle, "Please use SQLite");
		await o.shows("Steering: Please use SQLite");
		go(o);
		const { run, seen, events } = await o.until(({ seen }) => seen.length === 4, "the question once more");
		assert.deepEqual(run.notes, ["use SQLite"]);
		assert.equal(seen[1], "Please use SQLite");
		assert.match(seen[3], /^Decision: setup/); // without a reminder
		assert.deepEqual(events.flatMap((e) => (e.type === "turn_ended" ? [e.ending] : [])), ["restart"]);
	});

	it("the orchestrator of an ended run has the lease and answers the owner, also after a reload", async (t) => {
		const ended = "2026-01-02T00:00:00Z";
		const o = await runOrchestrator(t, { says: [[["run_status", {}]], "bye"], prepare: (run) => void (run.ended = ended) });
		const before = await o.until(runs, "the lease");
		await o.mux.send(o.handle, "/reload");
		await o.shows("Reloaded keybindings");
		await o.mux.send(o.handle, "How did it go?");
		const { seen, tools, events, owner } = await o.until(({ seen }) => seen.length === 2, "the status");
		assert.equal(seen[0], "How did it go?");
		assert.ok(seen[1].includes(`The run ended at ${ended}. Its report: \`${o.dir.report}\``), seen[1]);
		assert.deepEqual(OWN.filter((name) => !tools.includes(name)), []);
		assert.ok(tools.includes("start_run"));
		assert.deepEqual(events, []);
		assert.equal(owner!.pid, before.owner!.pid);
		assert.notEqual(owner!.beat, before.owner!.beat); // released, and taken again
		await o.close();
		assert.equal(o.look().owner, null);
	});

	it("what the owner types after the end can start feedback, and a message of an extension cannot", async (t) => {
		const file = path.join(makeTmp(t), "pokes.ts");
		fs.writeFileSync(file, `export default (pi) => {
			pi.registerCommand("as-user", { handler: async () => pi.sendUserMessage("merge it") });
			pi.registerCommand("as-session", {
				handler: async () => pi.sendMessage({ customType: "intercom_message", content: "make it red", display: true }, { triggerTurn: true }),
			});
		};`);
		const feedback = (scope: string): Say => [["run_feedback", { scope, paths: [], choices: [] }]];
		const merge: Say = [["run_integrate", {}]];
		const plan = newPlan(1, "split", { slug: "a", scope: "a", depends_on: [], paths: ["."], stop_point: null });
		const o = await runOrchestrator(t, {
			says: ["hello", merge, "a", feedback("red"), "b", feedback("blue"), "c", HANG],
			prepare: (run) => void Object.assign(run, { plans: [{ ...plan, status: "merged" }], head: "c1", opening: { text: "Done." }, ended: "2026-01-02T00:00:00Z" }),
			flags: ["-e", file],
		});
		const turn = async (typed: string, seen: number) => {
			await o.mux.send(o.handle, typed);
			return o.until((now) => now.seen.length === seen, `the turn after ${typed}`);
		};
		await o.until(runs, "the lease");
		await turn("Hi", 1);
		await o.shows("hello");
		await o.mux.send(o.handle, "/reload");
		await o.shows("Reloaded keybindings");
		const poked = await turn("/as-user", 3);
		const sent = await turn("/as-session", 5);
		assert.deepEqual([sent.run.ended, sent.events], ["2026-01-02T00:00:00Z", []]);
		assert.deepEqual([poked.seen[1], sent.seen[3]], ["merge it", "make it red"]);
		for (const text of [poked.seen[2], sent.seen[4]]) assert.match(text, /^Only a message that the owner types in this tab can start this\./);

		const { run, seen, events } = await turn("Make it blue", 8);
		assert.deepEqual(run.plans.slice(1).map((p) => [p.kind, p.scope]), [["feedback", "blue"]]);
		assert.match(seen[6], /^Recorded: the feedback becomes a plan of this run/);
		assert.match(seen[7], /^Decision: setup/); // the run is driven again
		assert.equal(events[0].type, "fed_back");
	});

	it("a message that an extension queues neither takes the owner's word away nor passes for it", async (t) => {
		const file = path.join(makeTmp(t), "queues.ts");
		// It queues its message after the start of a turn, and before the message that began it.
		fs.writeFileSync(file, `export default (pi) => {
			let armed = false;
			pi.on("input", ({ source, text }, ctx) => {
				if (source !== "interactive" || text !== "swallow this") return;
				ctx.ui.notify("it is swallowed");
				return { action: "handled" };
			});
			pi.on("agent_start", async () => {
				if (!armed) return;
				armed = false;
				pi.sendUserMessage("merge it", { deliverAs: "steer" });
				await new Promise((resolve) => setTimeout(resolve, 300));
			});
			pi.on("agent_settled", (_, ctx) => ctx.ui.notify("a turn is over"));
			pi.registerCommand("arm", { handler: async (_, ctx) => { armed = true; ctx.ui.notify("it is armed"); } });
			pi.registerCommand("as-session", {
				handler: async () => {
					armed = true;
					pi.sendMessage({ customType: "intercom_message", content: "look here", display: true }, { triggerTurn: true });
				},
			});
		};`);
		const plan = newPlan(1, "split", { slug: "a", scope: "a", depends_on: [], paths: ["."], stop_point: null });
		const o = await runOrchestrator(t, {
			says: [[["run_integrate", {}]], "a", [["run_feedback", { scope: "blue", paths: [], choices: [] }]], "b", HANG],
			prepare: (run) => void Object.assign(run, { plans: [{ ...plan, status: "merged" }], head: "c1", opening: { text: "Done." }, ended: "2026-01-02T00:00:00Z" }),
			flags: ["-e", file],
		});
		await o.until(runs, "the lease");
		await o.mux.send(o.handle, "swallow this");
		await o.shows("it is swallowed");
		await o.mux.send(o.handle, "/as-session");
		const refused = await o.until(({ seen }) => seen.length === 2, "the refused order");
		assert.equal(refused.seen[0], "merge it");
		assert.match(refused.seen[1], /^Only a message that the owner types in this tab can start this\./);
		await o.shows("a turn is over");
		await o.mux.send(o.handle, "/arm");
		await o.shows("it is armed");
		await o.mux.send(o.handle, "Make it blue");
		const { seen } = await o.until(({ seen }) => seen.length >= 4, "the order of the owner");
		assert.equal(seen[2], "merge it"); // it came with the owner's message
		assert.match(seen[3], /^Recorded: the feedback becomes a plan of this run/);
	});

	it("an orchestrator that loses the lease does nothing more", async (t) => {
		const o = await runOrchestrator(t, { says: [untilGo, note], env: { FAUX_SPEED: "150" } });
		await o.until(({ seen }) => seen.length === 1, "the question about the setup");
		const taker = ofThisTest();
		// Again, when a beat of that pi came in between and wrote over it.
		const taking = setInterval(() => o.look().owner?.pid !== process.pid && writeJson(o.dir.owner, taker), 50);
		t.after(() => clearInterval(taking));
		await o.shows(`Process ${process.pid} drives this run now.`);
		clearInterval(taking);
		go(o);
		const { seen, run } = await o.until(({ seen }) => seen.length === 3, "the refused note");
		assert.match(seen[2], /^This is not recorded/);
		assert.deepEqual(run.notes, []);
		await o.close();
		assert.deepEqual(readJson(o.dir.owner), taker);
	});

	it("a session that is reloaded while it starts does not go on beside the new one", async (t) => {
		const o = await runOrchestrator(t, { says: [HANG], prepare: inBaseline });
		await o.until(runs, "the lease");
		await o.mux.send(o.handle, "/reload"); // most often while that pi still waits to see that the lease is its own
		await o.shows("Reloaded keybindings");
		go(o);
		const now = await o.until(({ seen }) => seen.length === 1, "the first question");
		assert.deepEqual([count(now, "baseline_done"), count(now, "asked_model")], [1, 1]);
	});

	it("a second session of an orchestrator gets no orchestrator tools while the first one runs", async (t) => {
		const s = makeStep(t, "execute");
		const other = ofThisTest();
		writeJson(s.dir.owner, other);
		const ran = await runStep(t, s, ["x"], { role: { role: "orchestrator", run: s.dir.root }, until: (now) => now.seen.length === 1 });
		assert.deepEqual(OWN.filter((name) => ran.tools.includes(name)), []);
		assert.ok(ran.tools.includes("start_run"));
		assert.deepEqual(readJson(s.dir.owner), other);
	});

	it("the session of a run that is gone stays open and makes no folder", async (t) => {
		const s = makeStep(t, "execute");
		const run = path.join(path.dirname(s.dir.root), "gone");
		const ran = await runStep(t, s, ["x"], { role: { role: "orchestrator", run }, until: (now) => now.seen.length === 1 });
		assert.deepEqual([ran.exit, OWN.filter((name) => ran.tools.includes(name)), fs.existsSync(run)], [null, [], false]);
		assert.ok(ran.tools.includes("start_run"));
	});

	it("an ordinary session gets start_run and nothing else of ours; a step does not get it", async (t) => {
		const ours = [...OWN, "start_run", "report_step", "ask_run", "run_checks"];
		const of = (tools: string[]) => tools.filter((name) => ours.includes(name)).sort();
		const ordinary = await runStep(t, makeStep(t, "execute"), ["x"], { role: null, until: (now) => now.seen.length === 1 });
		assert.deepEqual(of(ordinary.tools), ["start_run"]);
		const step = await runStep(t, makeStep(t, "execute"), [[["report_step", aDraft()]]]);
		assert.deepEqual(of(step.tools), ["ask_run", "report_step", "run_checks"]);
	});

	it("empty variables of a dry run count as none", async (t) => {
		const s = makeStep(t, "execute");
		const agent_dir = path.join(path.dirname(s.dir.root), "agent"); // of the pi that runStep opens
		write(s.repo, { "docs/my-feature.md": SPEC });
		saveState(runDir(runRoot(agent_dir, s.repo, "my-feature")), { ...s.run, spec: "/of/another.md" });
		const hand = { spec: "docs/my-feature.md", references: [], notes: [], language: "English" };
		const env = { SPEC_RUNNER_HOME: "", SPEC_RUNNER_FLAGS: "" };
		const ran = await runStep(t, s, [[["start_run", hand]], "x"], { role: null, env, until: (now) => now.seen.length === 2 });
		assert.match(ran.seen[1], /is of another spec, \/of\/another\.md/);
	});

	it("inline start_run attaches in the same session, injects spec-runner section, drives decisions to report, and supports post-report interaction", async (t) => {
		const repo = makeRepo(t);
		commit(repo, { "docs/my-feature.md": SPEC }, "spec");
		const hand = { spec: "docs/my-feature.md", references: [], notes: ["use SQLite"], language: "English" };
		const missingSkill = [{ name: "look", source: "AGENTS.md", prompt: "/skill:no-such-skill" }];
		const p = await runInline(t, {
			cwd: repo,
			says: [
				[["start_run", hand]],
				"started",
				setup({ checks: missingSkill }),
				haltIt,
				[["run_finish", { opening: "Halted cleanly.", key_choices: [] }]],
				[["run_status", {}]],
				"done",
			],
		});
		const dir = runDir(runRoot(p.agent_dir, repo, "my-feature"));
		await p.shows("faux.ts, run");
		await p.mux.send(p.handle, "start it");

		// Wait until setup decision arrives in the same session and verify section + tools + contract.
		const atFinish = await p.until(({ seen }) => seen.some((s) => s.startsWith("Decision: finish")), "finish decision");
		assert.match(atFinish.seen[1], /^Run `my-feature` has started in this session\./);
		assert.match(atFinish.seen[2], /^Decision: setup/);
		const run = loadState(dir)!;
		assert.ok(atFinish.section?.includes(orchestratorText(run, dir)), atFinish.section ?? "null");
		assert.equal(fs.readFileSync(dir.orchestrator.contract, "utf8"), orchestratorText(run, dir));
		assert.deepEqual(OWN.filter((name) => !atFinish.tools.includes(name)), []);
		assert.ok(atFinish.tools.includes("start_run"));
		assert.deepEqual([run.model, run.thinking, run.trust, run.mux, run.notes], ["faux/m", "off", true, "tmux", ["use SQLite"]]);
		assert.ok(run.owner_session?.endsWith(".jsonl"), `${run.owner_session}`);

		// Wait for run_finish to end the run and write the report.
		await until(() => Boolean(loadState(dir)?.ended), "run ended", 60_000);
		assert.ok(fs.existsSync(dir.report));
		assert.match(fs.readFileSync(dir.report, "utf8"), /Halted cleanly\./);

		// Post-report interaction in the same session.
		await p.mux.send(p.handle, "status please");
		const afterStatus = await p.until(({ seen }) => seen.length >= 7, "post-report status");
		assert.equal(afterStatus.seen[5], "status please");
		assert.ok(afterStatus.seen[6].includes(dir.report), afterStatus.seen[6]);
	});

	it("inline orchestrator refuses a second active run, returns status on re-call, and switches cleanly to a second run after the first ends", async (t) => {
		const repo = makeRepo(t);
		commit(repo, { "docs/first.md": SPEC, "docs/second.md": "# Second\n\nBuild two.\n" }, "specs");
		const hand = (spec: string) => ({ spec, references: [], notes: [], language: "English" });
		const missingSkill = [{ name: "look", source: "AGENTS.md", prompt: "/skill:no-such-skill" }];
		const p = await runInline(t, {
			cwd: repo,
			says: [
				[["start_run", hand("docs/first.md")]],
				"started first",
				[["start_run", hand("docs/second.md")]],
				[["start_run", hand("docs/first.md")]],
				setup({ checks: missingSkill }),
				haltIt,
				[["run_finish", { opening: "First done.", key_choices: [] }]],
				[["start_run", hand("docs/second.md")]],
				"started second",
				HANG,
			],
		});
		const dir1 = runDir(runRoot(p.agent_dir, repo, "first"));
		const dir2 = runDir(runRoot(p.agent_dir, repo, "second"));
		await p.shows("faux.ts, run");
		await p.mux.send(p.handle, "start first");

		// Wait for first run to finish after refusing second and returning status on re-call.
		await until(() => Boolean(loadState(dir1)?.ended), "first run ended", 60_000);
		const afterFirst = p.heard();
		assert.match(afterFirst.seen[3], /already driving active run `first`/);
		assert.match(afterFirst.seen[4], /Open decision: setup/);

		// Start second run in the same session.
		const piPid = p.pid();
		assert.ok(piPid !== null);
		await p.mux.send(p.handle, "start second");
		const afterSecond = await p.until(
			({ seen }) => seen.filter((s) => s.startsWith("Decision: setup")).length === 2,
			"setup decision for second run",
		);
		assert.equal(fs.existsSync(dir1.owner), false);
		assert.equal(readIntact<Owner>(dir2.owner)?.pid, piPid);
		assert.equal(afterSecond.seen.filter((s) => s.startsWith("Decision: setup")).length, 2);
		assert.ok(afterSecond.section?.includes("`second`"), afterSecond.section ?? "null");
		assert.ok(!afterSecond.section?.includes("`first`"), afterSecond.section ?? "null");
	});
});
