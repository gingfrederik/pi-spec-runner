import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { bootId } from "../io/lease.ts";
import { liveSubagents } from "../io/subagents.ts";
import { makeTmp, write } from "./repo.ts";

const live = { state: "running", pid: process.pid, bootId: bootId(), sessionId: "/x/2026_s1.jsonl" };
for (const [name, status, found] of [
	["running, by session file", live, true],
	["queued, by session id, without a boot id", { state: "queued", pid: process.pid, sessionId: "s1" }, true],
	["ended", { ...live, state: "completed" }, false],
	["of another session", { ...live, sessionId: "/x/2026_s11.jsonl" }, false],
	["of an earlier boot", { ...live, bootId: "other" }, false],
	["without a pid", { ...live, pid: undefined }, false],
	["with pid 0", { ...live, pid: 0 }, false],
	["half written", "{\"state\":", false],
] as const) test(`a subagent run: ${name}`, (t) => {
	const root = makeTmp(t);
	const folder = path.join(root, "async-subagent-runs", "r1");
	write(folder, { "status.json": typeof status === "string" ? status : JSON.stringify(status) });
	assert.deepEqual(liveSubagents("s1", { PI_SUBAGENTS_TEMP_ROOT: root }), found ? [folder] : []);
});
test("no pi-subagents on this machine", (t) => assert.deepEqual(liveSubagents("s1", { PI_SUBAGENTS_TEMP_ROOT: makeTmp(t) }), []));

test("a subagent run in the temporary folder that a session's own variables name", (t) => {
	const tmp = makeTmp(t);
	const folder = path.join(tmp, "pi-subagents-uid-1", "async-subagent-runs", "r1");
	write(folder, { "status.json": JSON.stringify(live) });
	for (const env of [{ TMPDIR: tmp }, { TMPDIR: "", TMP: tmp }, { TEMP: tmp }]) assert.deepEqual(liveSubagents("s1", env), [folder]);
	assert.deepEqual(liveSubagents("s1", { TMPDIR: makeTmp(t), TMP: tmp }), []);
});
