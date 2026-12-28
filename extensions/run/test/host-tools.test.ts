import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { orchestratorText, statusText } from "../host/ask.ts";
import { readIntact, runDir, runRoot, saveState, writeJson } from "../io/dir.ts";
import { bootId } from "../io/lease.ts";
import { ROLE_ENTRY } from "../role.ts";
import { aRun, commit, makeRepo, makeTmp, SPEC, write } from "./repo.ts";

const PEERS = new Set(["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox"]);
registerHooks({
	resolve(specifier, context, next) {
		if (PEERS.has(specifier)) {
			return {
				shortCircuit: true,
				url: "data:text/javascript,export const StringEnum=()=>({});export const getAgentDir=()=>'';export const Type=new Proxy({Object:(properties)=>({properties})},{get:(t,k)=>k in t?t[k]:()=>({})});",
			};
		}
		return next(specifier, context);
	},
});

const { createOrchestratorSlot, modelConfigOf, offerStart, tellLeft } = await import("../host/tools.ts");
const { default: registerExtension } = await import("../index.ts");

const ORCHESTRATOR_TOOLS = [
	"run_setup", "run_plans", "run_answer", "run_compare", "run_stop_check", "run_finish",
	"run_note", "run_rule", "run_feedback", "run_integrate", "run_status",
];

type RegisteredTool = {
	name: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }>;
};

function fakePi(cwd = "/tmp") {
	const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
	const tools = new Map<string, RegisteredTool>();
	const registerCounts = new Map<string, number>();
	const entries: { customType: string; data: unknown }[] = [];
	const notifications: { msg: string; level?: string }[] = [];
	const pi = {
		on: (event: string, fn: (...args: unknown[]) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), fn]);
		},
		registerTool: (tool: RegisteredTool) => {
			tools.set(tool.name, tool);
			registerCounts.set(tool.name, (registerCounts.get(tool.name) ?? 0) + 1);
		},
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ customType, data });
		},
		sendMessage() {},
		getCommands: () => [],
		getThinkingLevel: () => "high",
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd,
		model: { provider: "a", id: "b" },
		isProjectTrusted: () => false,
		sessionManager: {
			getSessionId: () => "s-test",
			getSessionFile: () => "/tmp/s-test.jsonl",
			getEntries: () => [],
		},
		ui: {
			notify: (msg: string, level?: string) => void notifications.push({ msg, level }),
			getEditorText: () => "",
		},
		isIdle: () => true,
		abort() {},
	} as unknown as ExtensionContext;
	const emitBeforeAgentStart = () => {
		const event = { type: "before_agent_start", systemPrompt: "", systemPromptOptions: { sections: {} as Record<string, string> } };
		for (const fn of handlers.get("before_agent_start") ?? []) fn(event, ctx);
		return event.systemPromptOptions.sections;
	};
	const emitSettled = (aborted = false) => {
		for (const fn of handlers.get("agent_settled") ?? []) fn({ aborted }, ctx);
	};
	const emitSessionStart = async () => {
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
	};
	const shutdown = async () => {
		for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	};
	return {
		pi, ctx, handlers, tools, registerCounts, entries, notifications,
		emitBeforeAgentStart, emitSettled, emitSessionStart, shutdown,
	};
}

test("slot.attach injects orchestratorText via before_agent_start sections['spec-runner'], writes contract.md, and wires tools/listeners once", async (t) => {
	const dir = runDir(makeTmp(t));
	const run = aRun(makeTmp(t));
	saveState(dir, run);
	const f = fakePi();
	const slot = createOrchestratorSlot(f.pi);
	t.after(() => f.shutdown());

	const ok = await slot.attach({ run: dir.root }, f.ctx);
	assert.equal(ok, true);
	assert.ok(slot.current);
	const expected = orchestratorText(slot.current.host.state, dir);
	assert.equal(fs.readFileSync(dir.orchestrator.contract, "utf8"), expected);
	assert.equal(f.emitBeforeAgentStart()["spec-runner"], expected);
	for (const name of ORCHESTRATOR_TOOLS) assert.equal(f.registerCounts.get(name), 1, name);
	assert.equal(f.handlers.get("before_agent_start")?.length, 1);

	// After the run ends, before_agent_start still injects sections["spec-runner"] for post-report guidance.
	slot.current.host.state.ended = "2026-01-02T00:00:00Z";
	assert.equal(f.emitBeforeAgentStart()["spec-runner"], orchestratorText(slot.current.host.state, dir));
});

test("slot.attach does not set driven[LAST] or wire tools when another process holds the lease, and rejects when throwOnHeld is true", async (t) => {
	const LAST = Symbol.for("pi-spec-runner.last-run");
	const prev = (globalThis as Record<symbol, unknown>)[LAST];
	t.after(() => void ((globalThis as Record<symbol, unknown>)[LAST] = prev));
	(globalThis as Record<symbol, unknown>)[LAST] = undefined;

	const dir = runDir(makeTmp(t));
	saveState(dir, aRun(makeTmp(t)));
	writeJson(dir.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });

	const f = fakePi();
	const slot = createOrchestratorSlot(f.pi);
	const ok = await slot.attach({ run: dir.root }, f.ctx);
	assert.equal(ok, false);
	assert.equal(slot.current, null);
	assert.match(f.notifications[0]?.msg ?? "", new RegExp(`Process ${process.ppid} drives this run`));
	assert.equal(f.tools.size, 0);

	await f.shutdown();
	fs.rmSync(dir.owner, { force: true });
	f.notifications.length = 0;
	tellLeft(f.ctx);
	assert.deepEqual(f.notifications, []);

	// Race case (Review Focus #5): throwOnHeld rejects and must NOT append ROLE_ENTRY or wire tools.
	writeJson(dir.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });
	const r = fakePi();
	const slot2 = createOrchestratorSlot(r.pi);
	await assert.rejects(
		slot2.attach({ run: dir.root }, r.ctx, {
			record: { role: "orchestrator", run: dir.root, session_id: "s-test" },
			throwOnHeld: true,
		}),
		new RegExp(`Process ${process.ppid} drives this run`),
	);
	assert.deepEqual(r.entries, []);
	assert.equal(r.tools.size, 0);
	assert.equal(slot2.current, null);
});

test("session_shutdown releases lease cleanly when leaving during takeLease settle or when takeLease rejects, and tellLeft handles empty owner.json", async (t) => {
	const LAST = Symbol.for("pi-spec-runner.last-run");
	const prev = (globalThis as Record<symbol, unknown>)[LAST];
	t.after(() => void ((globalThis as Record<symbol, unknown>)[LAST] = prev));

	// 1. EISDIR inside takeLease rejects attach and shutdown does not reject.
	const dir = runDir(makeTmp(t));
	saveState(dir, aRun(makeTmp(t)));
	fs.mkdirSync(dir.owner, { recursive: true });
	const f = fakePi();
	const slot = createOrchestratorSlot(f.pi);
	await assert.rejects(slot.attach({ run: dir.root }, f.ctx), { code: "EISDIR" });
	await assert.doesNotReject(f.shutdown());

	// 2. Truncated owner.json notifies "Nobody drives the run" in tellLeft (with updated guidance).
	fs.rmSync(dir.owner, { recursive: true, force: true });
	write(dir.root, { "owner.json": "" });
	(globalThis as Record<symbol, unknown>)[LAST] = dir.root;
	const left = fakePi();
	assert.doesNotThrow(() => tellLeft(left.ctx));
	assert.match(left.notifications[0]?.msg ?? "", /Nobody drives the run/);
	assert.match(left.notifications[0]?.msg ?? "", /\/resume/);

	// 3. Leaving during takeLease's settle window releases the lease on shutdown.
	fs.rmSync(dir.owner, { force: true });
	const settling = fakePi();
	const slot2 = createOrchestratorSlot(settling.pi);
	const attaching = slot2.attach({ run: dir.root }, settling.ctx);
	await settling.shutdown();
	const attached = await attaching;
	assert.equal(attached, false);
	assert.equal(fs.existsSync(dir.owner), false);

	// 4. Cancellation during settle releases at most once: a replacement session's lease written right after shutdown survives.
	const settling2 = fakePi();
	const slot3 = createOrchestratorSlot(settling2.pi);
	const attaching2 = slot3.attach({ run: dir.root }, settling2.ctx);
	await settling2.shutdown();
	const replacement = { pid: process.pid, boot_id: bootId(), session_id: "replacement", beat: new Date().toISOString() };
	writeJson(dir.owner, replacement);
	assert.equal(await attaching2, false);
	assert.deepEqual(readIntact(dir.owner), replacement);

	// 5. attach() called after session_shutdown returns false without touching dir.owner.
	assert.equal(await slot3.attach({ run: dir.root }, settling2.ctx), false);
	assert.deepEqual(readIntact(dir.owner), replacement);
});

test("start_run attaches inline, returns statusText when re-called on same active run, handles same ended run, refuses other active run, and switches cleanly after end", async (t) => {
	const main = makeRepo(t);
	commit(main, { "docs/first.md": SPEC, "docs/second.md": "# Second\n\nBuild two.\n" }, "specs");
	const home = makeTmp(t);
	const prevHome = process.env.SPEC_RUNNER_HOME;
	process.env.SPEC_RUNNER_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.SPEC_RUNNER_HOME;
		else process.env.SPEC_RUNNER_HOME = prevHome;
	});

	const f = fakePi(main);
	const slot = createOrchestratorSlot(f.pi);
	offerStart(f.pi, slot);
	t.after(() => f.shutdown());

	const startTool = f.tools.get("start_run")!;
	assert.ok(startTool);

	const hand = (spec: string) => ({ spec, references: [], notes: [], language: "English" });

	// 1. Start first run inline.
	const res1 = await startTool.execute("c1", hand("docs/first.md"), undefined, undefined, f.ctx);
	assert.match(res1.content[0].text, /Run `first` has started in this session\./);
	const dir1 = runDir(runRoot(home, main, "first"));
	assert.equal(slot.current?.dir.root, dir1.root);
	assert.equal(fs.existsSync(dir1.owner), true);
	assert.equal(fs.readFileSync(dir1.orchestrator.contract, "utf8"), orchestratorText(slot.current!.host.state, dir1));
	assert.equal(f.entries.length, 1);
	assert.deepEqual(f.entries[0], {
		customType: ROLE_ENTRY,
		data: { role: "orchestrator", run: dir1.root, session_id: "s-test" },
	});
	for (const name of ORCHESTRATOR_TOOLS) assert.equal(f.registerCounts.get(name), 1, name);
	assert.equal(f.handlers.get("before_agent_start")?.length, 1);
	assert.equal(f.emitBeforeAgentStart()["spec-runner"], orchestratorText(slot.current!.host.state, dir1));

	// 2. Re-calling start_run on same active run returns statusText without re-attaching or duplicating tools.
	const resAgain = await startTool.execute("c2", hand("docs/first.md"), undefined, undefined, f.ctx);
	assert.equal(resAgain.content[0].text, statusText(slot.current!.host.state, new Date().toISOString(), dir1));
	assert.equal(f.entries.length, 1);
	assert.equal(f.registerCounts.get("run_setup"), 1);

	// 3. Calling start_run for another spec while active refuses.
	await assert.rejects(
		startTool.execute("c3", hand("docs/second.md"), undefined, undefined, f.ctx),
		/already driving active run `first`/,
	);

	// 4. Mark first ended: re-calling start_run on first returns already_attached with report (Review Focus #2).
	slot.current!.host.state.ended = "2026-01-02T00:00:00Z";
	const resEnded = await startTool.execute("c4", hand("docs/first.md"), undefined, undefined, f.ctx);
	assert.match(resEnded.content[0].text, /already attached to this session/);
	assert.match(resEnded.content[0].text, /Its report:/);

	// 5. Call start_run for second: detaches first, attaches second, no duplicate tools/listeners (Review Focus #4).
	const res2 = await startTool.execute("c5", hand("docs/second.md"), undefined, undefined, f.ctx);
	assert.match(res2.content[0].text, /Run `second` has started in this session\./);
	const dir2 = runDir(runRoot(home, main, "second"));
	assert.equal(fs.existsSync(dir1.owner), false);
	assert.equal(slot.current?.dir.root, dir2.root);
	assert.equal(fs.existsSync(dir2.owner), true);
	assert.equal(f.entries.length, 2);
	assert.deepEqual(f.entries[1], {
		customType: ROLE_ENTRY,
		data: { role: "orchestrator", run: dir2.root, session_id: "s-test" },
	});
	for (const name of ORCHESTRATOR_TOOLS) assert.equal(f.registerCounts.get(name), 1, name);
	assert.equal(f.handlers.get("before_agent_start")?.length, 1);
	assert.equal(f.emitBeforeAgentStart()["spec-runner"], orchestratorText(slot.current!.host.state, dir2));
});

test("losing the lease stops injecting spec-runner section and allows start_run to start a new run", async (t) => {
	const main = makeRepo(t);
	commit(main, { "docs/first.md": SPEC, "docs/second.md": "# Second\n\nBuild two.\n" }, "specs");
	const home = makeTmp(t);
	const prevHome = process.env.SPEC_RUNNER_HOME;
	process.env.SPEC_RUNNER_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.SPEC_RUNNER_HOME;
		else process.env.SPEC_RUNNER_HOME = prevHome;
	});

	const f = fakePi(main);
	const slot = createOrchestratorSlot(f.pi);
	offerStart(f.pi, slot);
	t.after(() => f.shutdown());

	const startTool = f.tools.get("start_run")!;
	const hand = (spec: string) => ({ spec, references: [], notes: [], language: "English" });

	await startTool.execute("c1", hand("docs/first.md"), undefined, undefined, f.ctx);
	assert.ok(f.emitBeforeAgentStart()["spec-runner"]);

	// Simulate lease loss (Review Focus #3).
	slot.current!.lost = true;
	assert.equal(f.emitBeforeAgentStart()["spec-runner"], undefined);

	// run_status after lease loss reports lease loss and reads current disk state instead of stale pre-loss state.
	const dir1 = slot.current!.dir;
	const runStatus = f.tools.get("run_status")!;
	saveState(dir1, { ...slot.current!.host.state, ended: "2026-01-03T00:00:00Z" });
	writeJson(dir1.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });
	const lostWithDriver = await runStatus.execute("st1", {}, undefined, undefined, f.ctx);
	assert.match(lostWithDriver.content[0].text, new RegExp(`lost its lease; process ${process.ppid} drives this run now`));
	assert.match(lostWithDriver.content[0].text, /The run ended at 2026-01-03T00:00:00Z/);

	fs.rmSync(dir1.owner, { force: true });
	const lostNoDriver = await runStatus.execute("st2", {}, undefined, undefined, f.ctx);
	assert.match(lostNoDriver.content[0].text, /lost its lease and no longer drives this run/);
	assert.match(lostNoDriver.content[0].text, /The run ended at 2026-01-03T00:00:00Z/);

	fs.rmSync(dir1.state, { force: true });
	await assert.rejects(runStatus.execute("st3", {}, undefined, undefined, f.ctx), /lost its lease/);

	// Starting a new run succeeds instead of refusing as active.
	const res2 = await startTool.execute("c2", hand("docs/second.md"), undefined, undefined, f.ctx);
	assert.match(res2.content[0].text, /Run `second` has started in this session\./);
	assert.ok(f.emitBeforeAgentStart()["spec-runner"]?.includes("`second`"));
});

test("switching runs keeps the previous run attached on attach failure, detaches both pending and active on shutdown, and re-attaches a lost run cleanly", async (t) => {
	const main = makeRepo(t);
	commit(main, { "docs/first.md": SPEC, "docs/second.md": "# Second\n\nBuild two.\n" }, "specs");
	const home = makeTmp(t);
	const prevHome = process.env.SPEC_RUNNER_HOME;
	process.env.SPEC_RUNNER_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.SPEC_RUNNER_HOME;
		else process.env.SPEC_RUNNER_HOME = prevHome;
	});

	const f = fakePi(main);
	const slot = createOrchestratorSlot(f.pi);
	offerStart(f.pi, slot);
	t.after(() => f.shutdown());

	const startTool = f.tools.get("start_run")!;
	const hand = (spec: string) => ({ spec, references: [], notes: [], language: "English" });

	// 1. Attach Run A and mark it ended.
	await startTool.execute("c1", hand("docs/first.md"), undefined, undefined, f.ctx);
	const dir1 = runDir(runRoot(home, main, "first"));
	slot.current!.host.state.ended = "2026-01-02T00:00:00Z";

	// 2. Prepare existing Run B and race its lease during takeLease's settle window so startRun succeeds and slot.attach rejects (throwOnHeld).
	const dir2 = runDir(runRoot(home, main, "second"));
	saveState(dir2, { ...aRun(main), slug: "second", spec: `${main}/docs/second.md` });
	const racer = setTimeout(() => {
		writeJson(dir2.owner, { pid: process.ppid, boot_id: bootId(), session_id: "racer", beat: new Date().toISOString() });
	}, 50);
	t.after(() => clearTimeout(racer));

	await assert.rejects(
		startTool.execute("c2", hand("docs/second.md"), undefined, undefined, f.ctx),
		new RegExp(`Process ${process.ppid} drives this run`),
	);
	// Run A must remain attached with its lease and prompt section intact.
	assert.equal(slot.current?.dir.root, dir1.root);
	assert.equal(fs.existsSync(dir1.owner), true);
	assert.ok(f.emitBeforeAgentStart()["spec-runner"]?.includes("`first`"));
	const statusRes = await f.tools.get("run_status")!.execute("s1", {}, undefined, undefined, f.ctx);
	assert.match(statusRes.content[0].text, /Run `first`/);

	// 3. Direct slot.attach to Run B detaches Run A only after Run B succeeds.
	fs.rmSync(dir2.owner, { force: true });
	assert.equal(await slot.attach({ run: dir2.root }, f.ctx), true);
	assert.equal(slot.current?.dir.root, dir2.root);
	assert.equal(fs.existsSync(dir1.owner), false);
	assert.equal(fs.existsSync(dir2.owner), true);

	// 4. Re-attaching a lost entry for the same dir.root detaches upfront so the new lease is not deleted.
	slot.current!.lost = true;
	fs.rmSync(dir2.owner, { force: true });
	const reattachRes = await startTool.execute("c3", hand("docs/second.md"), undefined, undefined, f.ctx);
	assert.match(reattachRes.content[0].text, /exists and is now attached/);
	assert.equal(slot.current?.dir.root, dir2.root);
	assert.equal(slot.current?.lost, false);
	assert.equal(readIntact<{ pid: number }>(dir2.owner)?.pid, process.pid);

	// 5. Shutdown while switching from active Run B to pending Run A cleans up BOTH pending and active.
	const switching = slot.attach({ run: dir1.root }, f.ctx);
	await f.shutdown();
	assert.equal(await switching, false);
	assert.equal(slot.current, null);
	assert.equal(fs.existsSync(dir1.owner), false);
	assert.equal(fs.existsSync(dir2.owner), false);
});

test("stuck turn notifies warning instead of calling process.exit, and index.ts registers start_run on non-step sessions without giveUp", async (t) => {
	const dir = runDir(makeTmp(t));
	saveState(dir, aRun(makeTmp(t)));
	fs.mkdirSync(dir.owner, { recursive: true }); // forces EISDIR on attach

	const prevRole = process.env.SPEC_RUNNER_ROLE;
	process.env.SPEC_RUNNER_ROLE = JSON.stringify({ role: "orchestrator", run: dir.root });
	t.after(() => {
		if (prevRole === undefined) delete process.env.SPEC_RUNNER_ROLE;
		else process.env.SPEC_RUNNER_ROLE = prevRole;
	});

	const origExit = process.exit;
	let exited = false;
	process.exit = ((() => {
		exited = true;
	}) as unknown) as typeof process.exit;
	t.after(() => {
		process.exit = origExit;
	});

	const f = fakePi();
	registerExtension(f.pi);
	await f.emitSessionStart();
	assert.equal(exited, false);
	assert.ok(f.tools.has("start_run"));
	assert.equal(f.notifications[0]?.level, "warning");
	assert.match(f.notifications[0]?.msg ?? "", /EISDIR/);
	await f.shutdown();

	// Exercise createHost's stuck callback end-to-end when an aborted turn never settles.
	const dirStuck = runDir(makeTmp(t));
	saveState(dirStuck, aRun(makeTmp(t), { setup: null }));
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	let aborted = false;
	const fStuck = fakePi();
	fStuck.ctx.isIdle = () => false;
	fStuck.ctx.abort = () => {
		aborted = true;
	};
	const slotStuck = createOrchestratorSlot(fStuck.pi);
	t.after(() => fStuck.shutdown());
	const attaching = slotStuck.attach({ run: dirStuck.root }, fStuck.ctx);
	t.mock.timers.tick(200);
	assert.equal(await attaching, true);

	for (let i = 0; i < 80 && fStuck.notifications.length === 0; i++) {
		t.mock.timers.tick(30_000);
		t.mock.timers.tick(10);
		await new Promise<void>((r) => queueMicrotask(r));
	}
	assert.equal(aborted, true);
	assert.equal(exited, false);
	assert.equal(fStuck.notifications[0]?.level, "warning");
	assert.match(fStuck.notifications[0]?.msg ?? "", /an aborted turn is stuck/);
});

test("index.ts does not append ROLE_ENTRY for an orchestrator when attach fails, and appends it when attach succeeds", async (t) => {
	const prevRole = process.env.SPEC_RUNNER_ROLE;
	t.after(() => {
		if (prevRole === undefined) delete process.env.SPEC_RUNNER_ROLE;
		else process.env.SPEC_RUNNER_ROLE = prevRole;
	});

	// 1. Missing run directory: attach returns false, ROLE_ENTRY must NOT be appended.
	const missingRoot = `${makeTmp(t)}/missing`;
	process.env.SPEC_RUNNER_ROLE = JSON.stringify({ role: "orchestrator", run: missingRoot });
	const fMissing = fakePi();
	registerExtension(fMissing.pi);
	await fMissing.emitSessionStart();
	assert.deepEqual(fMissing.entries, []);
	await fMissing.shutdown();

	// 2. Lease held by another process: attach returns false, ROLE_ENTRY must NOT be appended.
	const dirHeld = runDir(makeTmp(t));
	saveState(dirHeld, aRun(makeTmp(t)));
	writeJson(dirHeld.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });
	process.env.SPEC_RUNNER_ROLE = JSON.stringify({ role: "orchestrator", run: dirHeld.root });
	const fHeld = fakePi();
	registerExtension(fHeld.pi);
	await fHeld.emitSessionStart();
	assert.deepEqual(fHeld.entries, []);
	await fHeld.shutdown();

	// 3. Attach throws EISDIR: ROLE_ENTRY must NOT be appended.
	const dirErr = runDir(makeTmp(t));
	saveState(dirErr, aRun(makeTmp(t)));
	fs.mkdirSync(dirErr.owner, { recursive: true });
	process.env.SPEC_RUNNER_ROLE = JSON.stringify({ role: "orchestrator", run: dirErr.root });
	const fErr = fakePi();
	registerExtension(fErr.pi);
	await fErr.emitSessionStart();
	assert.deepEqual(fErr.entries, []);
	await fErr.shutdown();

	// 4. Attach succeeds: ROLE_ENTRY IS appended once.
	const dirOk = runDir(makeTmp(t));
	saveState(dirOk, aRun(makeTmp(t)));
	process.env.SPEC_RUNNER_ROLE = JSON.stringify({ role: "orchestrator", run: dirOk.root });
	const fOk = fakePi();
	t.after(() => fOk.shutdown());
	registerExtension(fOk.pi);
	await fOk.emitSessionStart();
	assert.deepEqual(fOk.entries, [
		{ customType: ROLE_ENTRY, data: { role: "orchestrator", run: dirOk.root, session_id: "s-test" } },
	]);

	// 5. Reload during takeLease settle after winning the lease: ROLE_ENTRY IS appended before shutdown completes so reload re-attaches.
	const dirReload = runDir(makeTmp(t));
	saveState(dirReload, aRun(makeTmp(t)));
	process.env.SPEC_RUNNER_ROLE = JSON.stringify({ role: "orchestrator", run: dirReload.root });
	const fReload = fakePi();
	registerExtension(fReload.pi);
	const starting = fReload.emitSessionStart();
	await fReload.shutdown();
	await starting;
	assert.deepEqual(fReload.entries, [
		{ customType: ROLE_ENTRY, data: { role: "orchestrator", run: dirReload.root, session_id: "s-test" } },
	]);
	assert.equal(fs.existsSync(dirReload.owner), false);
});

test("losing the lease before active is assigned stops host, skips ROLE_ENTRY, and currentHost rejects mutating tools after lease loss", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	const tickAndFlush = async (ms: number) => {
		t.mock.timers.tick(ms);
		await new Promise<void>((r) => setImmediate(r));
	};

	const dirA = runDir(makeTmp(t));
	saveState(dirA, aRun(makeTmp(t), { slug: "run-a" }));
	const dirB = runDir(makeTmp(t));
	saveState(dirB, aRun(makeTmp(t), { slug: "run-b" }));

	const f = fakePi();
	const slot = createOrchestratorSlot(f.pi);
	t.after(() => f.shutdown());

	// 1. Attach Run A.
	const attachA = slot.attach({ run: dirA.root }, f.ctx);
	await tickAndFlush(200);
	assert.equal(await attachA, true);
	assert.equal(slot.current?.dir.root, dirA.root);

	// Pause Run A's host.stop() so Run B's lease can be lost while detachActive() is awaiting.
	const hostA = slot.current!.host;
	const origStop = hostA.stop.bind(hostA);
	let resumeStop!: () => void;
	let stopEntered!: () => void;
	const entered = new Promise<void>((r) => {
		stopEntered = r;
	});
	const gate = new Promise<void>((r) => {
		resumeStop = r;
	});
	hostA.stop = async () => {
		stopEntered();
		await gate;
		await origStop();
	};

	// 2. Start switching to Run B; overwrite dirB.owner and fire heartbeat during detachActive().
	const attachB = slot.attach({ run: dirB.root }, f.ctx, {
		record: { role: "orchestrator", run: dirB.root, session_id: "s-test" },
	});
	await tickAndFlush(200);
	await entered;
	writeJson(dirB.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });
	await tickAndFlush(30_000);
	resumeStop();

	assert.equal(await attachB, false);
	assert.equal(slot.current, null);
	assert.deepEqual(f.entries, []);

	// 3. Same race with throwOnHeld: true rejects instead of returning true/false.
	fs.rmSync(dirB.owner, { force: true });
	const reattachA = slot.attach({ run: dirA.root }, f.ctx);
	await tickAndFlush(200);
	assert.equal(await reattachA, true);

	const hostA2 = slot.current!.host;
	const origStop2 = hostA2.stop.bind(hostA2);
	let resumeStop2!: () => void;
	let stopEntered2!: () => void;
	const entered2 = new Promise<void>((r) => {
		stopEntered2 = r;
	});
	const gate2 = new Promise<void>((r) => {
		resumeStop2 = r;
	});
	hostA2.stop = async () => {
		stopEntered2();
		await gate2;
		await origStop2();
	};

	const attachBThrow = slot.attach({ run: dirB.root }, f.ctx, {
		record: { role: "orchestrator", run: dirB.root, session_id: "s-test" },
		throwOnHeld: true,
	});
	await tickAndFlush(200);
	await entered2;
	writeJson(dirB.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });
	await tickAndFlush(30_000);
	resumeStop2();

	await assert.rejects(attachBThrow, new RegExp(`Process ${process.ppid} drives this run`));
	assert.equal(slot.current, null);
	assert.deepEqual(f.entries, []);

	// 4. After normal attach and subsequent lease loss, mutating tools reject and write no events.
	const attachA3 = slot.attach({ run: dirA.root }, f.ctx);
	await tickAndFlush(200);
	assert.equal(await attachA3, true);
	const eventsBefore = fs.existsSync(dirA.events) ? fs.readFileSync(dirA.events, "utf8") : "";
	slot.current!.lost = true;
	await assert.rejects(
		f.tools.get("run_note")!.execute("n1", { notes: ["should not write"], changes: [], choices: [] }, undefined, undefined, f.ctx),
		/lost its lease/,
	);
	const eventsAfter = fs.existsSync(dirA.events) ? fs.readFileSync(dirA.events, "utf8") : "";
	assert.equal(eventsAfter, eventsBefore);
});

test("start_run rejects when slot.attach returns false and slot.attach rejects on missing state when throwOnHeld is true", async (t) => {
	// 1. slot.attach with throwOnHeld: true rejects when run.json is missing.
	const missingDir = runDir(`${makeTmp(t)}/missing`);
	const fMissing = fakePi();
	const slotMissing = createOrchestratorSlot(fMissing.pi);
	await assert.rejects(
		slotMissing.attach({ run: missingDir.root }, fMissing.ctx, { throwOnHeld: true }),
		new RegExp(`There is no run in ${missingDir.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
	);
	assert.deepEqual(fMissing.notifications, []);

	// 2. start_run rejects when session is already shut down (slot.attach returns false).
	const main = makeRepo(t);
	commit(main, { "docs/first.md": SPEC, "docs/second.md": "# Second\n\nBuild two.\n" }, "specs");
	const home = makeTmp(t);
	const prevHome = process.env.SPEC_RUNNER_HOME;
	process.env.SPEC_RUNNER_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.SPEC_RUNNER_HOME;
		else process.env.SPEC_RUNNER_HOME = prevHome;
	});

	const hand = (spec: string) => ({ spec, references: [], notes: [], language: "English" });

	const fClosed = fakePi(main);
	const slotClosed = createOrchestratorSlot(fClosed.pi);
	offerStart(fClosed.pi, slotClosed);
	await fClosed.shutdown();
	await assert.rejects(
		fClosed.tools.get("start_run")!.execute("c1", hand("docs/first.md"), undefined, undefined, fClosed.ctx),
		/Could not attach/,
	);
	assert.equal(slotClosed.current, null);

	// 3. start_run rejects when cancelled during takeLease settle via slot.detach().
	const fCancel = fakePi(main);
	const slotCancel = createOrchestratorSlot(fCancel.pi);
	let attachStarted!: () => void;
	const enteredAttach = new Promise<void>((r) => {
		attachStarted = r;
	});
	const observedSlot = {
		get current() {
			return slotCancel.current;
		},
		attach: (...args: Parameters<typeof slotCancel.attach>) => {
			attachStarted();
			return slotCancel.attach(...args);
		},
		detach: () => slotCancel.detach(),
	};
	offerStart(fCancel.pi, observedSlot);
	t.after(() => fCancel.shutdown());

	const starting = fCancel.tools.get("start_run")!.execute("c2", hand("docs/second.md"), undefined, undefined, fCancel.ctx);
	await enteredAttach;
	await slotCancel.detach();
	await assert.rejects(starting, /Could not attach/);
	assert.equal(slotCancel.current, null);
});

test("cancelling a pending slot.attach via detach() or superseding attach() does not persist ROLE_ENTRY", async (t) => {
	// 1. Cancelled during takeLease settle via slot.detach().
	const dir1 = runDir(makeTmp(t));
	saveState(dir1, aRun(makeTmp(t), { slug: "run-1" }));
	const f1 = fakePi();
	const slot1 = createOrchestratorSlot(f1.pi);
	t.after(() => f1.shutdown());

	const attaching1 = slot1.attach({ run: dir1.root }, f1.ctx, {
		record: { role: "orchestrator", run: dir1.root, session_id: "s-test" },
	});
	await slot1.detach();
	assert.equal(await attaching1, false);
	assert.equal(slot1.current, null);
	assert.deepEqual(f1.entries, []);
	assert.equal(fs.existsSync(dir1.owner), false);

	// 2. Cancelled during takeLease settle via superseding slot.attach() whose target is held.
	const dir2 = runDir(makeTmp(t));
	saveState(dir2, aRun(makeTmp(t), { slug: "run-2" }));
	writeJson(dir2.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });
	const f2 = fakePi();
	const slot2 = createOrchestratorSlot(f2.pi);
	t.after(() => f2.shutdown());

	const first = slot2.attach({ run: dir1.root }, f2.ctx, {
		record: { role: "orchestrator", run: dir1.root, session_id: "s-test" },
	});
	const second = await slot2.attach({ run: dir2.root }, f2.ctx, {
		record: { role: "orchestrator", run: dir2.root, session_id: "s-test" },
	});
	assert.equal(await first, false);
	assert.equal(second, false);
	assert.equal(slot2.current, null);
	assert.deepEqual(f2.entries, []);
	assert.equal(fs.existsSync(dir1.owner), false);
});

test("session_shutdown clears driven[LAST] when shutting down unattached or after lease loss", async (t) => {
	const LAST = Symbol.for("pi-spec-runner.last-run");
	const prev = (globalThis as Record<symbol, unknown>)[LAST];
	t.after(() => void ((globalThis as Record<symbol, unknown>)[LAST] = prev));
	delete (globalThis as Record<symbol, unknown>)[LAST];

	const dirA = runDir(makeTmp(t));
	saveState(dirA, aRun(makeTmp(t), { slug: "run-a" }));
	const dirB = runDir(makeTmp(t));
	saveState(dirB, aRun(makeTmp(t), { slug: "run-b" }));

	// 1. Session 1 drives Run A and shuts down -> Session 2 warns once.
	const s1 = fakePi();
	const slot1 = createOrchestratorSlot(s1.pi);
	assert.equal(await slot1.attach({ run: dirA.root }, s1.ctx), true);
	await s1.shutdown();

	const s2 = fakePi();
	createOrchestratorSlot(s2.pi);
	tellLeft(s2.ctx);
	assert.equal(s2.notifications.length, 1);
	assert.match(s2.notifications[0].msg, /Nobody drives the run run-a/);

	// 2. Session 2 shuts down unattached -> Session 3 must NOT repeat the stale warning.
	await s2.shutdown();
	const s3 = fakePi();
	tellLeft(s3.ctx);
	assert.deepEqual(s3.notifications, []);

	// 3. Session 4 drives Run A and shuts down -> Session 5 drives Run B, loses lease, and shuts down -> Session 6 must NOT warn about Run A.
	const s4 = fakePi();
	const slot4 = createOrchestratorSlot(s4.pi);
	assert.equal(await slot4.attach({ run: dirA.root }, s4.ctx), true);
	await s4.shutdown();

	const s5 = fakePi();
	const slot5 = createOrchestratorSlot(s5.pi);
	assert.equal(await slot5.attach({ run: dirB.root }, s5.ctx), true);
	slot5.current!.lost = true;
	await s5.shutdown();

	const s6 = fakePi();
	tellLeft(s6.ctx);
	assert.deepEqual(s6.notifications, []);
});

test("offerStart registers start_run with optional base_branch", () => {
	const f = fakePi();
	const slot = createOrchestratorSlot(f.pi);
	offerStart(f.pi, slot);
	const start = f.tools.get("start_run");
	assert.ok(start && start.parameters?.properties && "base_branch" in start.parameters.properties);
});

test("modelConfigOf reads live ctx.model and pi.getThinkingLevel with fallback to run model", () => {
	let thinking = "high";
	const pi = { getThinkingLevel: () => thinking } as Pick<ExtensionAPI, "getThinkingLevel">;
	const ctx: { model?: { provider: string; id: string } } = { model: { provider: "anthropic", id: "claude-a" } };
	const read = modelConfigOf(pi, ctx as Pick<ExtensionContext, "model">, () => "fallback/m");
	assert.deepEqual(read(), { model: "anthropic/claude-a", thinking: "high" });
	ctx.model = { provider: "openai", id: "gpt-b" };
	thinking = "low";
	assert.deepEqual(read(), { model: "openai/gpt-b", thinking: "low" });
	ctx.model = undefined;
	assert.deepEqual(read(), { model: "fallback/m", thinking: "low" });
});
