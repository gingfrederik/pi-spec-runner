import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
	lastWrite, loadState, logEvent, readIntact, readJson, runDir, runRoot, saveEvent, saveState, slugOf, writeJson,
} from "../io/dir.ts";
import { aRun, makeTmp, write } from "./repo.ts";

test("a run's folder lies in the agent dir, apart for each checkout", () => {
	const root = runRoot("/a", "/code/app", "port");
	assert.match(root, /^\/a\/state\/spec-runner\/app-[0-9a-f]{8}\/port$/);
	assert.notEqual(root, runRoot("/a", "/other/app", "port"));
	const dir = runDir(root);
	assert.deepEqual([dir.state, dir.plan(2), dir.step("p1-fix1").contract, dir.question("q1")].map((f) => f.slice(root.length)),
		["/run.json", "/plans/2.md", "/steps/p1-fix1/contract.md", "/questions/q1.json"]);
	assert.deepEqual([dir.orchestrator.contract, dir.orchestrator.process].map((f) => f.slice(root.length)),
		["/orchestrator/contract.md", "/orchestrator/process.json"]);
});

for (const [spec, slug] of [
	["docs/2026-11-01-webgpu-port-design.md", "webgpu-port"],
	["v1.2-port.md", "v1.2-port"],
	["2026-01-02-my feature (new).md", "my-feature-new"],
	["yarn.lock.md", "yarn-lock"], // git refuses a branch that ends in .lock
]) test(`slug of ${spec}`, () => assert.equal(slugOf(spec), slug));

test("a name that a branch cannot hold gets a hash, so two specs never share a slug", () => {
	const names = ["登入頁-v2.md", "設定頁-v2.md", "登入頁.md", `${"long-".repeat(20)}a.md`, `${"long-".repeat(20)}b.md`];
	const slugs = names.map(slugOf);
	assert.equal(new Set(slugs).size, names.length);
	for (const slug of slugs) assert.match(slug, /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/);
});

test("the state survives a write and is never half written", (t) => {
	const dir = runDir(makeTmp(t));
	assert.equal(loadState(dir), null);
	const run = aRun("/r");
	saveState(dir, run);
	assert.deepEqual(loadState(dir), run);
	assert.deepEqual(fs.readdirSync(dir.root), ["run.json"]); // no temp file left
	writeJson(dir.state, { ...run, version: 1 });
	assert.throws(() => loadState(dir), /version 1/);
	fs.writeFileSync(dir.state, "{");
	assert.throws(() => readJson(dir.state), /run\.json is not JSON/);
});

test("an event after a torn line gets a line of its own", (t) => {
	const dir = runDir(makeTmp(t));
	const event = { at: "2026-01-01T00:00:00Z", type: "report_written" } as const;
	logEvent(dir, event);
	fs.appendFileSync(dir.events, '{"at":"20'); // the machine died here
	logEvent(dir, event);
	const line = JSON.stringify(event);
	assert.equal(fs.readFileSync(dir.events, "utf8"), `${line}\n{"at":"20\n${line}\n`);
});

test("an event is in the log only when its state is saved", (t) => {
	const dir = runDir(makeTmp(t));
	const event = { at: "2026-01-01T00:00:00Z", type: "report_written" } as const;
	saveEvent(dir, event, aRun("/r"));
	const before = fs.readFileSync(dir.events, "utf8");
	fs.rmSync(dir.state);
	fs.mkdirSync(dir.state); // a file cannot take its place
	assert.throws(() => saveEvent(dir, event, aRun("/r")));
	assert.equal(fs.readFileSync(dir.events, "utf8"), before);
});

test("readIntact takes a file that is no JSON for a missing one, and no other error", (t) => {
	const root = makeTmp(t);
	write(root, { "torn.json": "", "good.json": "{}" });
	const read = (name: string) => readIntact(path.join(root, name));
	assert.deepEqual([read("torn.json"), read("gone.json"), read("good.json")], [null, null, {}]);
	assert.throws(() => read(""), { code: "EISDIR" });
});

test("lastWrite is the newest change of the files and of what the folders hold", (t) => {
	const root = makeTmp(t);
	write(root, { "session.jsonl": "", "runs/a/status.json": "", "runs/a/logs/out.log": "" });
	const at = (name: string) => path.join(root, name);
	const names = ["session.jsonl", "runs/a/status.json", "runs/a/logs/out.log", "runs/a/logs", "runs/a", "runs"];
	const set = (name: string, seconds: number) => fs.utimesSync(at(name), seconds, seconds);
	for (const name of names) set(name, 1000);
	set("session.jsonl", 2000);
	assert.equal(lastWrite([at("session.jsonl"), at("runs"), at("gone")]), 2_000_000);
	set("runs/a/logs/out.log", 3000);
	assert.equal(lastWrite([at("session.jsonl"), at("runs")]), 3_000_000);
	assert.deepEqual([lastWrite([at("gone")]), lastWrite([])], [0, 0]);
});

test("a folder that cannot be read does not count as one without files", { skip: process.getuid?.() === 0 && "root reads everything" }, (t) => {
	const root = makeTmp(t);
	const locked = path.join(root, "runs/a");
	write(locked, { "status.json": "" });
	fs.chmodSync(locked, 0o000);
	try {
		assert.throws(() => lastWrite([path.join(root, "runs")]), { code: "EACCES" });
	} finally {
		fs.chmodSync(locked, 0o700);
	}
});
