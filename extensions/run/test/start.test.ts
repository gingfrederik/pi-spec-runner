/** `startRun` on a real repo: only the multiplexer is a fake. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { newRun } from "../core/state.ts";
import { orchestratorText } from "../host/ask.ts";
import { type Caller, type HandOver, startRun } from "../host/start.ts";
import { loadState, readJson, runDir, runRoot, writeJson } from "../io/dir.ts";
import { openIntegration } from "../io/git.ts";
import { bootId } from "../io/lease.ts";
import type { Multiplexer } from "../io/mux.ts";
import { commit, git, makeRepo, makeTmp, SPEC, type T, write } from "./repo.ts";

const NAME = "docs/2026-01-01-my-feature-design.md";

/** A repo with a committed spec, and a session of its owner whose multiplexer only records. */
function setUp(t: T) {
	const main = makeRepo(t);
	commit(main, { [NAME]: SPEC }, "spec");
	const agent_dir = makeTmp(t);
	const calls: string[][] = [];
	const mux = {
		open: async (...args: string[]) => {
			calls.push(["open", ...args]);
			return "@7";
		},
		focus: async (handle: string) => void calls.push(["focus", handle]),
		close: async (handle: string) => void calls.push(["close", handle]),
		alive: async () => true,
	} as unknown as Multiplexer;
	const caller: Caller = {
		cwd: main, agent_dir, mux, kind: "tmux", model: "a/b", thinking: "high", trust: false, session_file: "/s/owner.jsonl",
		env: { PI_CODING_AGENT_DIR: "/x y" }, flags: ["-e", "/some/extension.ts"],
	};
	const hand: HandOver = { spec: NAME, references: [], notes: [], language: "de" };
	const dir = runDir(runRoot(agent_dir, main, "my-feature"));
	return { main, agent_dir, calls, mux, caller, hand, dir, spec: path.join(main, NAME) };
}

type Given = ReturnType<typeof setUp>;

const opened = ({ main, dir }: Given) => ["open", "tmux", "my-feature", "orchestrator", main, dir.orchestrator.launch];
const sessionIn = (file: string) => /'--session-id' '([^']*)'/.exec(fs.readFileSync(file, "utf8"))![1];
const branches = (main: string) => git(main, "branch", "--format=%(refname:short)").split("\n");
const excluded = (main: string) => fs.readFileSync(path.join(main, ".git/info/exclude"), "utf8");

/** Fails with `message`, and neither the repo nor the agent folder has got anything. */
async function assertRefused(s: Given, message: RegExp, hand: HandOver = s.hand): Promise<void> {
	const before = [branches(s.main), excluded(s.main), git(s.main, "status", "--porcelain")];
	await assert.rejects(startRun(hand, s.caller), message);
	assert.deepEqual([branches(s.main), excluded(s.main), git(s.main, "status", "--porcelain")], before);
	assert.deepEqual(fs.readdirSync(s.agent_dir), []);
	assert.deepEqual(s.calls, []);
}

/** The record of the tab that opened, as its shell would write it, and no driver unless `driver` is given. */
function tabLeft({ dir }: Given, shell: number, driver?: number): void {
	if (driver) writeJson(dir.owner, { pid: driver, boot_id: bootId(), session_id: "s", beat: new Date().toISOString() });
	else fs.rmSync(dir.owner, { force: true });
	const session_id = sessionIn(dir.orchestrator.launch);
	writeJson(dir.orchestrator.process, { pid: shell, boot_id: bootId(), session_id, handle: "@3", exit_code: null });
}

test("a run is prepared and its tab opened", async (t) => {
	const s = setUp(t);
	write(s.main, { "one/shot.png": "one", "two/shot.png": "two", "api/schema/a.json": "{}" });
	s.hand.references = [
		{ path: "one/shot.png", about: "the old look" },
		{ path: path.join(s.main, "two/shot.png"), about: "the new look" },
		{ path: "api", about: "the schema" },
	];
	s.hand.notes = ["use SQLite"];
	const [head, status] = [git(s.main, "rev-parse", "main"), git(s.main, "status", "--porcelain")];
	const before = Date.now();

	await startRun(s.hand, s.caller);

	const run = loadState(s.dir)!;
	const copy = (name: string) => path.join(s.dir.references, name);
	const worktree = path.join(s.main, ".worktrees/my-feature");
	assert.ok(Date.parse(run.started) >= before);
	assert.deepEqual(run, newRun({
		slug: "my-feature", spec: s.spec, notes: ["use SQLite"], language: "de", owner_session: "/s/owner.jsonl", trust: false,
		references: [
			{ path: copy("1-shot.png"), about: "the old look" },
			{ path: copy("2-shot.png"), about: "the new look" },
			{ path: copy("3-api"), about: "the schema" },
		],
		main_checkout: s.main, main_branch: "main", integration_worktree: worktree, base_commit: head,
		mux: "tmux", model: "a/b", thinking: "high", started: run.started,
	}));
	assert.equal(fs.readFileSync(s.dir.spec, "utf8"), SPEC);
	assert.deepEqual(["1-shot.png", "2-shot.png", "3-api/schema/a.json"].map((name) => fs.readFileSync(copy(name), "utf8")), [
		"one", "two", "{}",
	]);

	assert.equal(git(worktree, "branch", "--show-current"), "my-feature");
	assert.match(excluded(s.main), /^\.worktrees\/$/m);
	assert.deepEqual([git(s.main, "rev-parse", "main"), git(s.main, "status", "--porcelain")], [head, status]);

	assert.deepEqual(s.calls, [opened(s)]);
	assert.equal(fs.readFileSync(s.dir.orchestrator.contract, "utf8"), orchestratorText(run, s.dir));
	const launch = fs.readFileSync(s.dir.orchestrator.launch, "utf8");
	assert.match(launch, /^export PI_CODING_AGENT_DIR='\/x y'$/m);
	assert.ok(launch.includes(`export SPEC_RUNNER_ROLE='{"role":"orchestrator","run":"${s.dir.root}"}'`), launch);
	assert.match(launch, /'--no-approve' '-e' '\/some\/extension\.ts'/);
});

test("a second call shows the run or opens it again", async (t) => {
	const s = setUp(t);
	await startRun(s.hand, s.caller);
	const [session, state] = [sessionIn(s.dir.orchestrator.launch), fs.readFileSync(s.dir.state, "utf8")];
	const shell = spawn("sleep", ["60"]);
	t.after(() => void shell.kill());

	tabLeft(s, shell.pid!, process.pid);
	s.calls.length = 0;
	const shown = await startRun(s.hand, s.caller);
	assert.deepEqual(s.calls, [["focus", "@3"]]);
	assert.match(shown, /its tab was shown/);
	assert.doesNotMatch(shown, /not taken|report/);

	tabLeft(s, spawnSync("true").pid);
	s.calls.length = 0;
	const reopened = await startRun({ ...s.hand, notes: ["and another thing"] }, s.caller);
	assert.deepEqual(s.calls, [opened(s)]);
	assert.equal(sessionIn(s.dir.orchestrator.launch), session);
	assert.match(reopened, /its tab was reopened/);
	assert.match(reopened, /notes and references of this call were not taken/);
	assert.equal(fs.readFileSync(s.dir.state, "utf8"), state);

	writeJson(s.dir.state, { ...JSON.parse(state), ended: "2026-01-02T00:00:00Z" });
	assert.ok((await startRun(s.hand, s.caller)).includes(`has ended. Its report: ${s.dir.report}`));
});

test("a call from the orchestrator's own tab, which opening would close, is refused", async (t) => {
	const s = setUp(t);
	await startRun(s.hand, s.caller);
	s.calls.length = 0;
	tabLeft(s, process.ppid); // our parent stands for the tab's shell
	await assert.rejects(startRun(s.hand, s.caller), /orchestrator's tab of run my-feature.*call start_run from/s);
	assert.deepEqual(s.calls, []);
	assert.equal(readJson<{ handle: string }>(s.dir.orchestrator.process)!.handle, "@3");

	tabLeft(s, process.ppid, process.pid); // the run is driven: nothing is closed
	await startRun(s.hand, s.caller);
	assert.deepEqual(s.calls, [["focus", "@3"]]);
});

test("a tab that does not open is opened by the next call", async (t) => {
	const s = setUp(t);
	const open = s.mux.open;
	s.mux.open = async () => {
		throw new Error("no server");
	};
	await assert.rejects(startRun(s.hand, s.caller), /is prepared, but its tab did not open: no server.*start_run again/s);
	s.mux.open = open;
	assert.match(await startRun(s.hand, s.caller), /its tab was reopened/);
	assert.deepEqual(s.calls, [opened(s)]);
});

test("a start that broke off is repeated", async (t) => {
	const s = setUp(t);
	write(s.main, { "a.png": "a", "b.png": "b" });
	s.hand.references = [{ path: "a.png", about: "a" }];
	await startRun(s.hand, s.caller);
	const first = loadState(s.dir)!;
	fs.rmSync(s.dir.state);

	s.hand.references = [{ path: "b.png", about: "b" }];
	assert.match(await startRun(s.hand, s.caller), /has started/);
	const again = loadState(s.dir)!;
	assert.deepEqual([again.integration_worktree, again.base_commit], [first.integration_worktree, first.base_commit]);
	assert.deepEqual(branches(s.main), ["main", "my-feature"]);
	assert.deepEqual(fs.readdirSync(s.dir.references), ["1-b.png"]);
});

for (const [where, names] of [["x", true], ["my-feature", false]] as const)
	test(`a run of the old version in .worktrees/${where} is refused`, async (t) => {
		const s = setUp(t);
		const worktree = path.join(s.main, ".worktrees", where);
		git(s.main, "worktree", "add", "-q", "-b", "old", worktree);
		// Under another name the file has to name the spec; in the run's own worktree it is enough that it is there.
		write(worktree, { ".spec-runner/run.json": JSON.stringify({ spec: names ? s.spec : "/elsewhere.md" }) });
		await assertRefused(s, new RegExp(`run of the old version in \`${worktree}\`\\. Finish it with that version`));
	});

test("an old run of another spec does not stand in the way", async (t) => {
	const s = setUp(t);
	const worktree = path.join(s.main, ".worktrees/x");
	git(s.main, "worktree", "add", "-q", "-b", "old", worktree);
	write(worktree, { ".spec-runner/run.json": JSON.stringify({ spec: "/elsewhere.md" }) });
	assert.match(await startRun(s.hand, s.caller), /has started/);
});

test("another spec with the same name is refused", async (t) => {
	const s = setUp(t);
	await startRun(s.hand, s.caller);
	write(s.main, { "other/my-feature.md": SPEC });
	s.calls.length = 0;
	await assert.rejects(startRun({ ...s.hand, spec: "other/my-feature.md" }, s.caller), (e: Error) =>
		e.message.includes(s.spec) && /Rename/.test(e.message));
	assert.deepEqual(s.calls, []);
});

test("a gitignored spec is read from the integration worktree", async (t) => {
	const s = setUp(t);
	commit(s.main, { ".gitignore": "specs/\n" }, "ignore");
	const { integration_worktree } = openIntegration(s.main, "my-feature", "main");
	write(integration_worktree, { "specs/my-feature.md": "# Only here\n" });
	s.hand.spec = "specs/my-feature.md";
	await startRun(s.hand, s.caller);
	assert.equal(loadState(s.dir)!.spec, path.join(s.main, "specs/my-feature.md"));
	assert.equal(fs.readFileSync(s.dir.spec, "utf8"), "# Only here\n");
	assert.match(await startRun(s.hand, s.caller), /exists/);
});

test("a spec that is nowhere is an error that names the places", async (t) => {
	const s = setUp(t);
	const places = ["docs/no.md", ".worktrees/no/docs/no.md"].map((name) => path.join(s.main, name));
	const named = new RegExp(`no spec "docs/no\\.md"[\\s\\S]*${places[0]}[\\s\\S]*${places[1]}`);
	await assertRefused(s, named, { ...s.hand, spec: "docs/no.md" });
	await assertRefused(s, /no spec "docs"/, { ...s.hand, spec: "docs" }); // a folder is no spec
});

test("a reference that is missing is an error before anything is created", async (t) => {
	const s = setUp(t);
	s.hand.references = [{ path: NAME, about: "there" }, { path: "no.png", about: "not there" }];
	await assertRefused(s, /no reference "no\.png"/);
});

test("a repo without the main branch, or a spec named after it, is refused before anything is created", async (t) => {
	const s = setUp(t);
	write(s.main, { "main.md": SPEC });
	await assertRefused(s, /called main, as the main branch is\. Rename the spec/, { ...s.hand, spec: "main.md" });
	git(s.main, "branch", "-m", "trunk");
	await assertRefused(s, /no branch master/);
});

test("a folder outside of git is an error that says where to call from", async (t) => {
	const s = setUp(t);
	s.caller.cwd = makeTmp(t);
	await assertRefused(s, /Not a git repository.*Call start_run from/s);
});

test("from inside a linked worktree the run belongs to the main checkout", async (t) => {
	const s = setUp(t);
	const linked = path.join(s.main, ".worktrees/other");
	git(s.main, "worktree", "add", "-q", "-b", "other", linked);
	commit(linked, { [NAME]: "# Changed here\n" });
	await startRun(s.hand, { ...s.caller, cwd: linked });
	const run = loadState(s.dir)!;
	assert.deepEqual([run.main_checkout, run.spec], [s.main, s.spec]);
	assert.equal(run.integration_worktree, path.join(s.main, ".worktrees/my-feature"));
	assert.equal(fs.readFileSync(s.dir.spec, "utf8"), "# Changed here\n"); // the file of the caller's folder
	assert.match(await startRun(s.hand, s.caller), /exists/);
});

test("what was handed over is in the text", async (t) => {
	const s = setUp(t);
	write(s.main, { "shot.png": "x" });
	s.hand.references = [{ path: "shot.png", about: "the look" }];
	s.hand.notes = ["use SQLite", "no new\ndependency"];
	assert.equal(await startRun(s.hand, s.caller), [
		"Run `my-feature` has started.",
		"Watch it: `tmux attach -t my-feature`",
		`Run directory: ${s.dir.root}`,
		"",
		"Handed over:",
		`- spec: ${s.spec}`,
		"- language: de",
		"- model: a/b, thinking high",
		"- references:",
		`  - ${path.join(s.main, "shot.png")}: the look`,
		"- notes:",
		"  - use SQLite",
		"  - no new dependency",
	].join("\n"));

	const rex = setUp(t);
	rex.caller.kind = "rex";
	const text = await startRun(rex.hand, rex.caller);
	assert.match(text, /^Watch it: Rex session `my-feature`, tab `orchestrator`$/m);
	assert.match(text, /^- references: none\n- notes: none$/m);
});
