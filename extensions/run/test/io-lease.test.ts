import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runDir, runRoot, runsRoot, writeJson } from "../io/dir.ts";
import { bootId, holds, isAlive, otherRunActive, type Owner, startOf, takeLease } from "../io/lease.ts";
import { makeTmp, write } from "./repo.ts";

const dead = spawnSync("true").pid;
const now = new Date().toISOString();
const owner = (x: Partial<Owner>): Owner => ({ pid: process.ppid, boot_id: bootId(), session_id: "other", beat: now, ...x });
const quick = { beat_ms: 20, settle_ms: 1 };
const read = (file: string): Owner => JSON.parse(fs.readFileSync(file, "utf8"));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const never = () => assert.fail("lost the lease");

test("a process is alive only in the boot it started in", () => {
	assert.ok(bootId());
	assert.deepEqual([owner({}), owner({ pid: dead }), owner({ boot_id: "earlier" })].map(isAlive), [true, false, false]);
	assert.equal(isAlive(owner({ pid: 1 })), true); // not ours: the signal is refused, the process lives
	assert.deepEqual([owner({ boot_id: "" }), owner({ pid: dead, boot_id: "" })].map(isAlive), [true, false]); // unknown: only the pid tells
});

test("a live holder keeps the lease, however old its beat", async (t) => {
	const { owner: file } = runDir(makeTmp(t));
	const old = owner({ beat: new Date(startOf(process.ppid) + 60_000).toISOString() });
	writeJson(file, old);
	assert.deepEqual(await takeLease(file, "me", never, quick), { held_by: old });
	assert.deepEqual(read(file), old);
});

test("a program that got the holder's id later does not hold the lease", async (t) => {
	const child = spawn("sleep", ["60"]);
	t.after(() => void child.kill());
	const late = owner({ pid: child.pid!, beat: "2020-01-01T00:00:00Z" }); // the beat is older than the program
	assert.equal(holds(late), false);
	assert.equal(holds({ ...late, beat: new Date().toISOString() }), true);
	const { owner: file } = runDir(makeTmp(t));
	writeJson(file, late);
	const got = await takeLease(file, "me", never, quick);
	assert.ok("lease" in got);
	got.lease.release();
});

test("a holder of an earlier boot, or one that has ended, holds nothing", () => {
	assert.deepEqual([owner({}), owner({ pid: dead }), owner({ boot_id: "earlier" })].map(holds), [true, false, false]);
});

for (const [name, holder] of Object.entries({
	"no holder": null, "a dead one": owner({ pid: dead }), "one of an earlier boot": owner({ boot_id: "earlier" }), "this process": owner({ pid: process.pid }),
}))
	test(`the lease is free with ${name}`, async (t) => {
		const { owner: file } = runDir(makeTmp(t));
		if (holder) writeJson(file, holder);
		const got = await takeLease(file, "me", never, quick);
		assert.ok("lease" in got);
		const first = read(file);
		assert.deepEqual([first.pid, first.boot_id, first.session_id], [process.pid, bootId(), "me"]);
		await wait(80);
		assert.ok(read(file).beat > first.beat);
		got.lease.release();
		await wait(40);
		assert.equal(fs.existsSync(file), false); // and no later beat brings it back
	});

test("two takers at once: one gets the lease", async (t) => {
	const { owner: file } = runDir(makeTmp(t));
	const taking = takeLease(file, "me", never, { settle_ms: 50 });
	writeJson(file, owner({})); // the other one wrote last
	assert.deepEqual(await taking, { held_by: owner({}) });
});

test("a holder that lost the lease is told once, and leaves the file alone", async (t) => {
	const { owner: file } = runDir(makeTmp(t));
	const lost: string[] = [];
	const got = await takeLease(file, "me", (by) => lost.push(by.session_id), quick);
	assert.ok("lease" in got);
	writeJson(file, owner({}));
	await wait(80);
	got.lease.release();
	assert.deepEqual([lost, read(file)], [["other"], owner({})]);
});

test("another run is active: a live lease, or a watchdog of the old version", async (t) => {
	const agent = makeTmp(t);
	const pgrep = (code: number) => async (cmd: string) => (assert.equal(cmd, "pgrep"), { code, stdout: "", stderr: "" });
	const [own, other] = ["/code/app", "/code/service"].map((repo) => runDir(runRoot(agent, repo, "demo")));
	assert.equal(await otherRunActive(agent, own.root, pgrep(1)), false); // no runs folder yet
	assert.equal(await otherRunActive(agent, own.root, pgrep(0)), true);
	writeJson(own.owner, owner({}));
	writeJson(other.owner, owner({ pid: dead }));
	for (const folder of [runsRoot(agent), path.dirname(other.root)]) write(folder, { ".DS_Store": "" }); // no folder of a run
	assert.equal(await otherRunActive(agent, own.root, pgrep(1)), false);
	writeJson(other.owner, owner({ beat: "2020-01-01T00:00:00Z" })); // another program has the id now
	assert.equal(await otherRunActive(agent, own.root, pgrep(1)), false);
	writeJson(other.owner, owner({}));
	assert.equal(await otherRunActive(agent, own.root, pgrep(1)), true); // its run.json is not there

	// The tab of an ended run stays open and keeps the lease.
	for (const [ended, active] of [[null, true], [now, false]] as const) {
		writeJson(other.state, { version: 2, ended });
		assert.equal(await otherRunActive(agent, own.root, pgrep(1)), active);
	}
	write(other.root, { "run.json": "" });
	assert.equal(await otherRunActive(agent, own.root, pgrep(1)), true);
});

test("an empty or corrupt owner.json is treated as missing, while non-JSON I/O errors still throw", async (t) => {
	const agent = makeTmp(t);
	const pgrep = async () => ({ code: 1, stdout: "", stderr: "" });
	const [own, other] = ["/code/app", "/code/service"].map((repo) => runDir(runRoot(agent, repo, "demo")));
	write(own.root, { "owner.json": "" });
	write(other.root, { "owner.json": "{bad" });
	assert.equal(await otherRunActive(agent, own.root, pgrep), false);
	const got = await takeLease(own.owner, "me", never, quick);
	assert.ok("lease" in got);
	write(own.root, { "owner.json": "" });
	assert.doesNotThrow(() => got.lease.release());
	const broken = runDir(makeTmp(t));
	fs.mkdirSync(broken.owner, { recursive: true });
	await assert.rejects(takeLease(broken.owner, "me", never, quick), { code: "EISDIR" });
});
