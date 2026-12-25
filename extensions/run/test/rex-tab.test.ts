/** The command of an orchestrator's tab in Rex, `bin/rex-tab.sh`, in a terminal that script(1) gives it. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { shellQuote } from "../../worktree/rewrite.ts";
import { makeTmp, type T, write } from "./repo.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const SCRIPT = path.join(ROOT, "extensions/run/bin/rex-tab.sh");
const TOKEN = "a-token";
const WITH = { OSC7577_TOKEN: TOKEN };
/** script(1) gives its command a terminal. By its path: one test gives the script a PATH without it. */
const TERMINAL = spawnSync("which", ["script"]).stdout.toString().trim();
/** BSD takes the command as arguments, util-linux as one string. */
const terminal = (argv: string[]) =>
	process.platform === "darwin" ? ["-q", "/dev/null", ...argv] : ["-qec", argv.map(shellQuote).join(" "), "/dev/null"];
const skip = (!TERMINAL || spawnSync(TERMINAL, terminal(["true"]), { stdio: "ignore" }).status !== 0) && "no script(1)";

/** Runs `argv` in a terminal. reports: the body of each OSC 7577 sequence; text: what else was written. */
function inTerminal(argv: string[], { env = {}, cwd }: { env?: Record<string, string>; cwd: string }) {
	// stdin is not a pipe: BSD script fails on one. The environment is exactly this one.
	const child = spawn(TERMINAL, terminal(argv), { cwd, env: { PATH: process.env.PATH!, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	const chunks: Buffer[] = [];
	child.stdout.on("data", (chunk) => chunks.push(chunk));
	return once(child, "close").then(([code]) => {
		const all = Buffer.concat(chunks).toString("latin1");
		const sequence = /\x1b\]7577;([^\x1b]*)\x1b\\/g;
		const text = all.replace(sequence, "").replace(/^\^D\x08\x08/, "").replaceAll("\r", ""); // BSD script writes ^D first
		return { code: code as number | null, reports: [...all.matchAll(sequence)].map(([, body]) => body), text };
	});
}

/** The fields of a report in their order. Its mac is the one that Rex works out from the token. */
function fieldsOf(report: string): Record<string, string> {
	const [, body, mac] = /^(.*):mac=([0-9a-f]{64})$/s.exec(report) ?? [];
	assert.ok(body, `no report with a mac: ${report}`);
	assert.equal(mac, createHash("sha256").update(`${body}:${TOKEN}`).digest("hex"));
	return Object.fromEntries(body.split(":").map((field) => [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)]));
}

/**
 * An orchestrator's launch file that notes its pid, its parent's, which is the script's, and its token, then runs `body`.
 * noted: the three words, and none when the file never ran.
 */
function aLaunch(t: T, body: string, folder = "run") {
	let note = "";
	const noted = () => (fs.existsSync(note) ? fs.readFileSync(note, "utf8").trim().split(" ") : []);
	// Before the hook that removes the folder: hooks run in the order in which they were given.
	t.after(() => {
		const [pid] = noted();
		try {
			if (pid) process.kill(Number(pid), "SIGKILL");
		} catch {
			// it has ended
		}
	});
	const tmp = makeTmp(t);
	note = path.join(tmp, "noted");
	const launch = path.join(tmp, folder, "orchestrator/launch.sh");
	const [temp, file] = [`${note}.tmp`, note].map(shellQuote);
	// mv by its path: one test has a PATH without it.
	write(tmp, { [path.relative(tmp, launch)]: `#!/bin/bash\necho "$$ $PPID \${OSC7577_TOKEN-unset}" > ${temp} && /bin/mv ${temp} ${file}\n${body}\n` });
	fs.chmodSync(launch, 0o755);
	return { tmp, launch, noted };
}

const b64 = (text: string) => Buffer.from(text).toString("base64");

async function until(what: string, ok: () => boolean, limit_ms = 5000): Promise<void> {
	for (const end = Date.now() + limit_ms; !ok(); ) {
		if (Date.now() >= end) throw new Error(`never happened: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function runs(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Starts the script with a launch file that does not return. The pids are there once that file runs. */
async function looping(t: T) {
	const { tmp, launch, noted } = aLaunch(t, "while :; do sleep 0.1; done");
	const ended = inTerminal([SCRIPT, launch], { env: WITH, cwd: tmp });
	await until("the launch file runs", () => noted().length > 0);
	const [launchPid, scriptPid] = noted().map(Number);
	return { ended, launchPid, scriptPid };
}

for (const code of [0, 7])
	test(`the report names the script, the launch file and the folder, and clear=1 follows a launch file that returns ${code}`, { skip }, async (t) => {
		const { tmp, launch, noted } = aLaunch(t, `exit ${code}`, `run 'd' "$q"`);
		const copy = path.join(tmp, `a 'b' "c"`, "rex-tab.sh");
		const cwd = path.join(tmp, `w 'x' "y"`);
		for (const folder of [path.dirname(copy), cwd]) fs.mkdirSync(folder);
		fs.copyFileSync(SCRIPT, copy);
		fs.chmodSync(copy, 0o755);
		const ran = await inTerminal([copy, launch], { env: WITH, cwd });
		const [, scriptPid, token] = noted();
		assert.deepEqual([ran.code, ran.reports.length, token, ran.text], [code, 2, "unset", ""]);
		const [first, last] = ran.reports.map(fieldsOf);
		assert.deepEqual(Object.keys(first), ["pid", "time", "argv", "cwd"]);
		assert.deepEqual([first.pid, first.argv, first.cwd], [scriptPid, `${b64(copy)},${b64(launch)}`, b64(cwd)]);
		assert.ok(Math.abs(Date.now() / 1000 - Number(first.time)) < 60, `time=${first.time}`);
		assert.deepEqual(last, { pid: scriptPid, time: last.time, clear: "1" });
	});

test("the launch file gets the token under no name, also when the tab has a variable named as one of the script's", { skip }, async (t) => {
	const { tmp, launch } = aLaunch(t, 'env > "$0.env"');
	// bash keeps the export of a variable that it was given.
	const own = Object.fromEntries(["token", "launch", "code", "body", "mac"].map((name) => [name, "x"]));
	const { reports } = await inTerminal([SCRIPT, launch], { env: { ...WITH, ...own }, cwd: tmp });
	assert.equal(reports.length, 2);
	assert.doesNotMatch(fs.readFileSync(`${launch}.env`, "utf8"), new RegExp(TOKEN));
});

test("without a token nothing is sent", { skip }, async (t) => {
	const { tmp, launch, noted } = aLaunch(t, "exit 7");
	const { code, reports } = await inTerminal([SCRIPT, launch], { cwd: tmp });
	assert.deepEqual([code, reports, noted()[2]], [7, [], "unset"]);
});

test("with a token and no terminal nothing is sent and nothing is printed", { skip }, async (t) => {
	const { launch, noted } = aLaunch(t, "exit 7");
	// A session of its own has no terminal.
	const child = spawn(SCRIPT, [launch], { detached: true, env: { PATH: process.env.PATH, ...WITH }, stdio: ["ignore", "pipe", "pipe"] });
	const [stdout, stderr, [code]] = await Promise.all([child.stdout.toArray(), child.stderr.toArray(), once(child, "close")]);
	assert.deepEqual([code, `${Buffer.concat(stdout)}`, `${Buffer.concat(stderr)}`, noted()[2]], [7, "", "", "unset"]);
});

test("without shasum and sha256sum nothing is sent; sha256sum alone is enough", { skip }, async (t) => {
	const { tmp, launch } = aLaunch(t, "exit 7");
	const bin = path.join(tmp, "bin");
	fs.mkdirSync(bin);
	const found = (name: string) => spawnSync("which", [name]).stdout.toString().trim();
	for (const name of ["base64", "tr", "date", "cut"]) fs.symlinkSync(found(name), path.join(bin, name));
	const given = { env: { ...WITH, PATH: bin }, cwd: tmp };
	const none = await inTerminal([SCRIPT, launch], given);
	assert.deepEqual([none.code, none.reports], [7, []]);

	const own = found("sha256sum");
	if (own) fs.symlinkSync(own, path.join(bin, "sha256sum"));
	else {
		fs.writeFileSync(path.join(bin, "sha256sum"), `#!/bin/bash\nPATH=${shellQuote(process.env.PATH!)} exec shasum -a 256\n`);
		fs.chmodSync(path.join(bin, "sha256sum"), 0o755);
	}
	const some = await inTerminal([SCRIPT, launch], given);
	assert.deepEqual([some.code, some.reports.length], [7, 2]);
	some.reports.forEach(fieldsOf);
});

for (const [signal, code] of [["SIGHUP", 129], ["SIGTERM", 143], ["SIGKILL", 137]] as const)
	test(`no clear=1 after a launch file that ${signal} ended`, { skip }, async (t) => {
		const { ended, launchPid } = await looping(t);
		process.kill(launchPid, signal);
		const ran = await ended;
		assert.deepEqual([ran.reports.length, ran.code], [1, code]);
	});

for (const signal of ["SIGHUP", "SIGTERM"] as const)
	test(`${signal} to the script itself ends it at once, with no clear=1`, { skip }, async (t) => {
		const { ended, launchPid, scriptPid } = await looping(t);
		process.kill(scriptPid, signal);
		await until("the script has ended", () => !runs(scriptPid), 2000);
		// Under util-linux script the launch file lives on, and holds the terminal.
		try {
			process.kill(launchPid, "SIGKILL");
		} catch {
			// the terminal took it along
		}
		assert.equal((await ended).reports.length, 1); // the code is script(1)'s own
	});

/** Ctrl-C as the terminal sends it: to the tab's whole group. Under util-linux script that is not the script's pid. */
function ctrlC(scriptPid: number): () => void {
	const groupOf = (pid: number) => Number(spawnSync("ps", ["-o", "pgid=", "-p", `${pid}`]).stdout.toString());
	const group = groupOf(scriptPid);
	assert.ok(group > 1 && group !== groupOf(process.pid), `the terminal's group is ${group}`); // never our own
	return () => process.kill(-group, "SIGINT");
}

test("Ctrl-C ends the launch file, and the script clears and exits with 130", { skip }, async (t) => {
	const { ended, scriptPid } = await looping(t);
	ctrlC(scriptPid)();
	const { code, reports } = await ended;
	assert.deepEqual([code, reports.length], [130, 2]);
	assert.equal(fieldsOf(reports[1]).clear, "1");
});

test("more Ctrl-C while the script clears leave the clear=1 whole", { skip }, async (t) => {
	const { ended, scriptPid } = await looping(t);
	const press = ctrlC(scriptPid);
	press();
	// One every millisecond while the script lives: some arrive while date and shasum run.
	while (runs(scriptPid)) {
		try {
			press();
		} catch {
			break; // the group has ended
		}
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	const { code, reports } = await ended;
	assert.deepEqual([code, reports.length], [130, 2]);
	assert.equal(fieldsOf(reports[1]).clear, "1"); // with its mac
});

const USAGE = "usage: rex-tab.sh <launch file of an orchestrator>";
const noLaunch = (file: string) => `rex-tab.sh: ${file} is not the launch file of an orchestrator`;
type Refused = { argv: string[]; cwd?: string; said: string };
for (const [what, code, given] of [
	["no argument", 2, () => ({ argv: [], said: USAGE })],
	["two arguments", 2, ({ launch }) => ({ argv: [launch, launch], said: USAGE })],
	["a step's launch file", 1, ({ tmp, launch }) => {
		const step = path.join(tmp, "run/steps/p1-plan/launch.sh");
		fs.mkdirSync(path.dirname(step), { recursive: true });
		fs.copyFileSync(launch, step); // it would note its start
		fs.chmodSync(step, 0o755);
		return { argv: [step], said: noLaunch(step) };
	}],
	["a path that does not begin at the root", 1, ({ tmp }) => ({ argv: ["orchestrator/launch.sh"], cwd: path.join(tmp, "run"), said: noLaunch("orchestrator/launch.sh") })],
	["a launch file whose folder is gone", 1, ({ tmp }) => {
		const gone = path.join(tmp, "gone/orchestrator/launch.sh");
		return { argv: [gone], said: `rex-tab.sh: there is no ${gone}: the run's folder was removed` };
	}],
] as [string, number, (made: { tmp: string; launch: string }) => Refused][])
	test(`nothing is sent, and nothing runs, for ${what}`, { skip }, async (t) => {
		const made = aLaunch(t, "exit 0");
		const { argv, cwd = made.tmp, said } = given(made);
		const ran = await inTerminal([SCRIPT, ...argv], { env: WITH, cwd });
		assert.deepEqual([ran.code, ran.reports, ran.text, made.noted()], [code, [], `${said}\n`, []]);
	});

test("a path longer than a line of base64 stays one word", { skip }, async (t) => {
	const { tmp, launch } = aLaunch(t, "exit 0", "x".repeat(120)); // GNU base64 breaks a line after 57 bytes
	const { reports } = await inTerminal([SCRIPT, launch], { env: WITH, cwd: tmp });
	const { argv } = fieldsOf(reports[0]);
	assert.doesNotMatch(argv, /\n/);
	assert.equal(`${Buffer.from(argv.split(",")[1], "base64")}`, launch);
});

test("the script is executable in git", () => {
	const listed = execFileSync("git", ["ls-files", "-s", "--", "extensions/run/bin/rex-tab.sh"], { cwd: ROOT }).toString();
	assert.ok(listed.startsWith("100755 "), `git has: ${listed}`);
});
