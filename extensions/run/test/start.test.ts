/** `startRun` on a real repo: only the multiplexer is a fake. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { newRun } from "../core/state.ts";
import { orchestratorText } from "../host/ask.ts";
import { type Caller, type HandOver, startRun } from "../host/start.ts";
import { loadState, readJson, runDir, runRoot, runsRoot, writeJson } from "../io/dir.ts";
import { openIntegration } from "../io/git.ts";
import { bootId } from "../io/lease.ts";
import type { Multiplexer } from "../io/mux.ts";
import { REX_TAB } from "../io/orchestrator.ts";
import { commit, git, makeRepo, makeTmp, ownTmux, SPEC, type T, write } from "./repo.ts";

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

test("the command to watch a run reaches a session with a dot in its name", { skip: spawnSync("tmux", ["-V"]).status !== 0 && "no tmux" }, async (t) => {
	const s = setUp(t);
	write(s.main, { "docs/v1.2-port.md": SPEC });
	const text = await startRun({ ...s.hand, spec: "docs/v1.2-port.md" }, s.caller);
	const target = /`tmux attach -t '?([^'`]*)'?`/.exec(text)![1];
	const own = ownTmux(t);
	const tmux = (...args: string[]) => spawnSync("tmux", [...own, ...args]).stdout.toString().trim();
	tmux("new-session", "-d", "-s", "v1_2-port", "sleep 60");
	// Without a terminal nothing can attach; this command reads its target in the same way.
	assert.equal(tmux("list-panes", "-t", target, "-F", "#{session_name}"), "v1_2-port");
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

	const written = new Date(Date.now() - 3 * 86_400_000);
	fs.utimesSync(s.dir.orchestrator.process, written, written); // our parent only has the id that the tab's shell had then
	await startRun(s.hand, s.caller);
	assert.deepEqual(s.calls, [opened(s)]);

	s.calls.length = 0;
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

const TAKEN = "Branch `my-feature` was there already and is used as it is. Commits in it that `main` does not have: 2. A merge of the run brings them into `main`.";

test("a branch of the run's name with commits of its own is used, and the answer counts them", async (t) => {
	const s = setUp(t);
	git(s.main, "switch", "-q", "-c", "my-feature");
	commit(s.main, { "wip.txt": "x" }, "wip");
	const tip = commit(s.main, { "wip.txt": "y" }, "more wip");
	git(s.main, "switch", "-q", "main");
	commit(s.main, { "c.txt": "c" }, "main goes on");
	const lines = (await startRun(s.hand, s.caller)).split("\n");
	assert.equal(loadState(s.dir)!.base_commit, tip);
	assert.deepEqual(lines.slice(3, 5), [TAKEN, ""]); // after "Watch it" and "Run directory", before "Handed over:"
});

test("the commits of a branch that was there are named also when the tab does not open", async (t) => {
	const s = setUp(t);
	git(s.main, "switch", "-q", "-c", "my-feature");
	commit(s.main, { "wip.txt": "x" }, "wip");
	commit(s.main, { "wip.txt": "y" }, "more wip");
	git(s.main, "switch", "-q", "main");
	s.mux.open = () => Promise.reject(new Error("no server"));
	await assert.rejects(startRun(s.hand, s.caller), (e: Error) => {
		assert.match(e.message, /its tab did not open: no server\nCall start_run again to open it\./);
		assert.ok(e.message.endsWith(`\n${TAKEN}`), e.message);
		return true;
	});
});

test("a branch of the run's name without a main branch starts the run, and nothing is counted", async (t) => {
	const s = setUp(t);
	git(s.main, "branch", "my-feature");
	git(s.main, "branch", "-m", "trunk");
	git(s.main, "checkout", "-q", "--detach");
	const text = await startRun(s.hand, s.caller);
	assert.match(text, /has started/);
	assert.doesNotMatch(text, /was there already/);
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
	await assertRefused(s, /called main.*base branch main.*Rename the spec or switch branches/, { ...s.hand, spec: "main.md" });
	git(s.main, "branch", "-m", "trunk");
	git(s.main, "checkout", "-q", "--detach");
	await assertRefused(s, /no branch master/);
});

test("a main checkout on the run's branch is refused before anything is written", async (t) => {
	const s = setUp(t);
	git(s.main, "switch", "-q", "-c", "my-feature");
	await assertRefused(s, /called my-feature.*base branch my-feature.*Rename the spec or switch branches/);
	const told = /main checkout is on branch `my-feature`, which the run needs\. Switch to `main` there, then call start_run again\./;
	await assertRefused(s, told, { ...s.hand, base_branch: "main" });

	const featWt = path.join(s.main, ".worktrees/feat-x");
	git(s.main, "worktree", "add", "-q", "-b", "feat-x", featWt);
	const toldOther = /main checkout is on branch `my-feature`, which the run needs\. Switch to another branch there, then call start_run again\./;
	await assert.rejects(startRun(s.hand, { ...s.caller, cwd: featWt }), toldOther);
});

for (const branch of ["without", "with"])
	test(`a folder in the way of the run's worktree is refused, ${branch} the branch`, async (t) => {
		const s = setUp(t);
		if (branch === "with") git(s.main, "branch", "my-feature");
		const folder = path.join(s.main, ".worktrees/my-feature");
		fs.mkdirSync(folder, { recursive: true });
		await assertRefused(s, new RegExp(`Move or remove \`${folder}\`, then call start_run again\\.`));
	});

test("the run's branch in another worktree is refused, also when that folder is gone", async (t) => {
	const s = setUp(t);
	const other = path.join(s.main, ".worktrees/elsewhere");
	git(s.main, "worktree", "add", "-q", "-b", "my-feature", other);
	await assertRefused(s, new RegExp(`checked out in \`${other}\`\\. Switch to another branch there, then call start_run again\\.`));
	fs.rmSync(other, { recursive: true });
	await assertRefused(s, /which is gone\. Run `git worktree prune` in .*, then call start_run again\./);
});

const refusedReference = (s: Given, given: string) =>
	assertRefused(s, /takes in all of .*Name the files or folders/, { ...s.hand, references: [{ path: given, about: "all" }] });

test("a reference that takes in the checkout or the run's folder is refused before anything is written", async (t) => {
	const s = setUp(t);
	fs.symlinkSync(s.main, path.join(s.main, "docs/up"));
	for (const given of ["", ".", "docs/..", "docs/up", s.agent_dir]) await refusedReference(s, given);
});

test("a reference that holds the main checkout is refused", async (t) => {
	const s = setUp(t);
	const outer = makeTmp(t);
	s.main = s.caller.cwd = path.join(outer, "repo");
	fs.renameSync(path.dirname(path.dirname(s.spec)), s.main);
	await refusedReference(s, outer);
});

test("a reference that names the whole of a linked worktree is refused", async (t) => {
	const s = setUp(t);
	const linked = path.join(s.main, ".worktrees/other");
	git(s.main, "worktree", "add", "-q", "-b", "other", linked);
	s.caller.cwd = linked;
	await refusedReference(s, ".");
});

const asRoot = process.getuid?.() === 0 && "root reads all";

/** The error names the reference, and a start without it goes through. */
async function assertNotCopied(s: Given, given: string): Promise<void> {
	s.hand.references = [{ path: given, about: "x" }];
	await assert.rejects(startRun(s.hand, s.caller), (e: Error) =>
		e.message.startsWith(`The reference ${path.join(s.main, given)} cannot be copied: `) && /call start_run again/.test(e.message));
	assert.equal(loadState(s.dir), null);
	assert.match(await startRun({ ...s.hand, references: [] }, s.caller), /has started/);
}

test("an unreadable reference is named", { skip: asRoot }, async (t) => {
	const s = setUp(t);
	write(s.main, { "secret.txt": "x" });
	fs.chmodSync(path.join(s.main, "secret.txt"), 0);
	await assertNotCopied(s, "secret.txt");
});

test("a reference folder with a folder that cannot be read is named", { skip: asRoot }, async (t) => {
	const s = setUp(t);
	write(s.main, { "api/in/a.json": "{}" });
	const locked = path.join(s.main, "api/in");
	fs.chmodSync(locked, 0);
	// Not in t.after: the hook that removes the repo comes first, and it could not.
	try {
		await assertNotCopied(s, "api");
	} finally {
		fs.chmodSync(locked, 0o700);
	}
});

test("a reference folder with a socket in it is named", async (t) => {
	const s = setUp(t);
	write(s.main, { "api/a.json": "{}" });
	const server = net.createServer();
	t.after(() => void server.close());
	await new Promise<void>((resolve) => server.listen(path.join(s.main, "api/s"), resolve));
	await assertNotCopied(s, "api");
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
	const linkedHead = commit(linked, { [NAME]: "# Changed here\n" });
	await startRun(s.hand, { ...s.caller, cwd: linked });
	const run = loadState(s.dir)!;
	assert.deepEqual([run.main_checkout, run.spec], [s.main, s.spec]);
	assert.equal(run.main_branch, "other");
	assert.equal(run.base_commit, linkedHead);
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
		"Watch it: `tmux attach -t '=my-feature:'`",
		`Run directory: ${s.dir.root}`,
		"",
		"Handed over:",
		`- spec: ${s.spec}`,
		"- base branch: main",
		`- integration branch: my-feature (${path.join(s.main, ".worktrees/my-feature")})`,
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
	const line = `Rex restarts: the run goes on by itself when your Rex configuration trusts \`${REX_TAB}\` for paths under \`${runsRoot(rex.agent_dir)}\`. The rule is in the README, under "Rex restarts".`;
	assert.equal(text.split("\n")[3], line);
	assert.deepEqual(rex.calls, [["open", "rex", "my-feature", "orchestrator", rex.main, REX_TAB, rex.dir.orchestrator.launch]]);
	assert.equal((await startRun(rex.hand, rex.caller)).split("\n")[3], line); // the run exists now
});

test("a truncated owner.json does not block opening an existing run", async (t) => {
	const s = setUp(t);
	await startRun(s.hand, s.caller);
	write(s.dir.root, { "owner.json": "" });
	s.calls.length = 0;
	await startRun(s.hand, s.caller);
	assert.deepEqual(s.calls, [opened(s)]);
});

test("base branch defaults to current branch, falls back on detached HEAD, and honors base_branch override", async (t) => {
	// Current feature branch in main checkout
	const s1 = setUp(t);
	git(s1.main, "switch", "-q", "-c", "feat/x");
	const featHead = commit(s1.main, { "feat.txt": "x" }, "feat");
	const text1 = await startRun(s1.hand, s1.caller);
	const run1 = loadState(s1.dir)!;
	assert.deepEqual([run1.main_branch, run1.base_commit], ["feat/x", featHead]);
	assert.match(text1, /^- base branch: feat\/x$/m);
	assert.ok(text1.split("\n").includes(`- integration branch: my-feature (${path.join(s1.main, ".worktrees/my-feature")})`), text1);

	// Detached HEAD falls back to mainBranch (main / master)
	const s2 = setUp(t);
	const mainHead = git(s2.main, "rev-parse", "main");
	git(s2.main, "checkout", "-q", "--detach");
	await startRun(s2.hand, s2.caller);
	assert.deepEqual([loadState(s2.dir)!.main_branch, loadState(s2.dir)!.base_commit], ["main", mainHead]);

	// Explicit base_branch overrides current branch (and trims whitespace); whitespace-only falls back
	const s3 = setUp(t);
	git(s3.main, "branch", "release");
	git(s3.main, "switch", "-q", "-c", "other");
	commit(s3.main, { "other.txt": "y" }, "other");
	const relHead = git(s3.main, "rev-parse", "release");
	await startRun({ ...s3.hand, base_branch: "  release  " }, s3.caller);
	assert.deepEqual([loadState(s3.dir)!.main_branch, loadState(s3.dir)!.base_commit], ["release", relHead]);

	const s4 = setUp(t);
	git(s4.main, "switch", "-q", "-c", "other");
	const s4Head = commit(s4.main, { "other.txt": "z" }, "other");
	await startRun({ ...s4.hand, base_branch: "   " }, s4.caller);
	assert.deepEqual([loadState(s4.dir)!.main_branch, loadState(s4.dir)!.base_commit], ["other", s4Head]);
});

test("missing explicit base_branch is refused even if integration branch exists, and empty repo is refused", async (t) => {
	const s = setUp(t);
	git(s.main, "branch", "my-feature");
	await assertRefused(s, /base branch.*does-not-exist/i, { ...s.hand, base_branch: "does-not-exist" });

	const empty = makeTmp(t);
	git(empty, "init", "-q", "-b", "main");
	write(empty, { [NAME]: SPEC });
	await assert.rejects(startRun(s.hand, { ...s.caller, cwd: empty }), /no branch main/i);
});

test("re-calling start_run on an existing run with a different base_branch notes that the run keeps its base branch", async (t) => {
	const s = setUp(t);
	await startRun(s.hand, s.caller);
	const same = await startRun({ ...s.hand, base_branch: "  main  " }, s.caller);
	assert.doesNotMatch(same, /base branch/i);
	const blank = await startRun({ ...s.hand, base_branch: "   " }, s.caller);
	assert.doesNotMatch(blank, /base branch/i);
	const diff = await startRun({ ...s.hand, base_branch: "release" }, s.caller);
	assert.match(diff, /base branch `release` of this call was not taken; this run keeps `main`/);
});
