import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runDir, saveState, writeJson } from "../io/dir.ts";
import { bootId } from "../io/lease.ts";
import { leftFile } from "../io/orchestrator.ts";
import { aRun, makeTmp, write } from "./repo.ts";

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

const { modelConfigOf, offerStart, startOrchestrator, tellLeft } = await import("../host/tools.ts");

function fakePi() {
	const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
	const notifications: string[] = [];
	const pi = {
		on: (event: string, fn: (...args: unknown[]) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), fn]);
		},
		registerTool() {},
		sendMessage() {},
		getCommands: () => [],
	} as unknown as ExtensionAPI;
	const ctx = {
		sessionManager: { getSessionId: () => "s-test", getSessionFile: () => "/tmp/s-test.jsonl" },
		ui: { notify: (msg: string) => void notifications.push(msg), getEditorText: () => "" },
		isIdle: () => true,
		abort() {},
	} as unknown as ExtensionContext;
	const shutdown = async () => {
		for (const fn of handlers.get("session_shutdown") ?? []) await fn();
	};
	return { pi, ctx, notifications, shutdown };
}

test("startOrchestrator cleans up SIGTERM and does not set driven[LAST] when another process holds the lease", async (t) => {
	const dir = runDir(makeTmp(t));
	saveState(dir, aRun(makeTmp(t)));
	writeJson(dir.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });
	const before = process.listenerCount("SIGTERM");
	const { pi, ctx, notifications, shutdown } = fakePi();

	await startOrchestrator(pi, { run: dir.root }, ctx);
	assert.equal(process.listenerCount("SIGTERM"), before);
	assert.match(notifications[0] ?? "", new RegExp(`Process ${process.ppid} drives this run`));

	await shutdown();
	fs.rmSync(dir.owner, { force: true });
	notifications.length = 0;
	tellLeft(ctx);
	assert.deepEqual(notifications, []);
});

test("session_shutdown does not reject when takeLease rejects, and tellLeft handles empty owner.json", async (t) => {
	const dir = runDir(makeTmp(t));
	saveState(dir, aRun(makeTmp(t)));
	fs.mkdirSync(dir.owner, { recursive: true }); // forces EISDIR inside takeLease
	const { pi, ctx, shutdown } = fakePi();
	const before = process.listenerCount("SIGTERM");

	await assert.rejects(startOrchestrator(pi, { run: dir.root }, ctx), { code: "EISDIR" });
	assert.equal(process.listenerCount("SIGTERM"), before);
	await assert.doesNotReject(shutdown());

	// Also verify tellLeft treats a truncated owner.json as no driver rather than throwing NotJson.
	fs.rmSync(dir.owner, { recursive: true, force: true });
	write(dir.root, { "owner.json": "" });
	const LAST = Symbol.for("pi-spec-runner.last-run");
	const prev = (globalThis as Record<symbol, unknown>)[LAST];
	t.after(() => void ((globalThis as Record<symbol, unknown>)[LAST] = prev));
	(globalThis as Record<symbol, unknown>)[LAST] = dir.root;
	const { ctx: leftCtx, notifications } = fakePi();
	assert.doesNotThrow(() => tellLeft(leftCtx));
	assert.match(notifications[0] ?? "", /Nobody drives the run/);
});

test("tellLeft writes leftFile even after the run has ended, and startOrchestrator removes it", async (t) => {
	const dir = runDir(makeTmp(t));
	fs.mkdirSync(dir.orchestrator.root, { recursive: true });
	saveState(dir, { ...aRun(makeTmp(t)), ended: "2026-01-02T00:00:00Z" });
	const LAST = Symbol.for("pi-spec-runner.last-run");
	const prev = (globalThis as Record<symbol, unknown>)[LAST];
	t.after(() => void ((globalThis as Record<symbol, unknown>)[LAST] = prev));
	(globalThis as Record<symbol, unknown>)[LAST] = dir.root;

	const { ctx, notifications } = fakePi();
	tellLeft(ctx);
	assert.equal(fs.existsSync(leftFile(dir)), true);
	assert.deepEqual(notifications, []);

	const { pi, ctx: resumeCtx, shutdown } = fakePi();
	t.after(() => shutdown());
	await startOrchestrator(pi, { run: dir.root }, resumeCtx);
	assert.equal(fs.existsSync(leftFile(dir)), false);
});

test("session_shutdown writes leftFile when leaving via /resume (without tellLeft) or during settle, but not when lease was held by another", async (t) => {
	const LAST = Symbol.for("pi-spec-runner.last-run");
	const prev = (globalThis as Record<symbol, unknown>)[LAST];
	t.after(() => void ((globalThis as Record<symbol, unknown>)[LAST] = prev));

	// 1. Leaving an active orchestrator via /resume to a step session (tellLeft is not called):
	const dir = runDir(makeTmp(t));
	fs.mkdirSync(dir.orchestrator.root, { recursive: true });
	saveState(dir, aRun(makeTmp(t)));
	const first = fakePi();
	await startOrchestrator(first.pi, { run: dir.root }, first.ctx);
	assert.equal(fs.existsSync(leftFile(dir)), false);
	await first.shutdown();
	assert.equal(fs.existsSync(leftFile(dir)), true);

	// Resuming the orchestrator removes leftFile again:
	const resumed = fakePi();
	await startOrchestrator(resumed.pi, { run: dir.root }, resumed.ctx);
	assert.equal(fs.existsSync(leftFile(dir)), false);
	await resumed.shutdown();
	assert.equal(fs.existsSync(leftFile(dir)), true);

	// 2. Leaving during takeLease's settle window (before drive() sets drove = true):
	fs.rmSync(leftFile(dir), { force: true });
	const settling = fakePi();
	const starting = startOrchestrator(settling.pi, { run: dir.root }, settling.ctx);
	await settling.shutdown();
	await starting;
	assert.equal(fs.existsSync(leftFile(dir)), true);

	// 3. Another process holds the lease -> session_shutdown must NOT write leftFile:
	const other = runDir(makeTmp(t));
	fs.mkdirSync(other.orchestrator.root, { recursive: true });
	saveState(other, aRun(makeTmp(t)));
	writeJson(other.owner, { pid: process.ppid, boot_id: bootId(), session_id: "other", beat: new Date().toISOString() });
	const blocked = fakePi();
	await startOrchestrator(blocked.pi, { run: other.root }, blocked.ctx);
	await blocked.shutdown();
	assert.equal(fs.existsSync(leftFile(other)), false);
});

test("offerStart registers start_run with optional base_branch", () => {
	const tools: { name: string; parameters?: { properties?: Record<string, unknown> } }[] = [];
	const { pi } = fakePi();
	pi.registerTool = ((tool: { name: string; parameters?: { properties?: Record<string, unknown> } }) => {
		tools.push(tool);
	}) as ExtensionAPI["registerTool"];
	offerStart(pi);
	const start = tools.find((t) => t.name === "start_run");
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
