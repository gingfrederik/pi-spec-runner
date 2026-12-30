import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Check } from "../core/state.ts";
import { Activity } from "../io/activity.ts";
import { type Place, runBaseline, runChecks } from "../io/checks.ts";
import type { Running } from "../io/command.ts";
import { runDir, writeJson } from "../io/dir.ts";
import { bootId } from "../io/lease.ts";
import { putBack, touches, treeOf } from "../io/tree.ts";
import { commit, git, makeRepo, makeTmp, type T, undone, write } from "./repo.ts";

const check = (name: string, command: string, x: Partial<Check> = {}): Check => ({
	name, source: "AGENTS.md", at: ["plan"], command, paths: [], fresh: false, timeout_min: 1, ...x,
});

function setUp(t: T, x: Partial<Place> = {}) {
	const worktree = makeRepo(t);
	git(worktree, "switch", "-q", "-c", "plan");
	const tmp = makeTmp(t);
	const counter = path.join(tmp, "count");
	const place: Place = { dir: runDir(path.join(tmp, "run")), worktree, env: {}, put_back: true, ...x };
	return {
		worktree, place,
		ran: `printf x >> ${counter}`, // counts its runs outside the repo
		count: () => (fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").length : 0),
		run: (...checks: Check[]) => runChecks(checks, "main", place),
	};
}

test("a tree has a hash only while the worktree is clean, and the same content has the same one", (t) => {
	const { worktree } = setUp(t);
	const tree = treeOf(worktree);
	assert.match(tree!, /^[0-9a-f]{40}$/);
	write(worktree, { "new.txt": "n" });
	assert.equal(treeOf(worktree), null);
	commit(worktree, {});
	assert.notEqual(treeOf(worktree), tree);
	git(worktree, "rm", "-q", "new.txt");
	git(worktree, "commit", "-q", "-m", "back");
	assert.equal(treeOf(worktree), tree);
	assert.equal(treeOf("/no/such"), null);
});

test("paths: a file, a folder or a pattern, in commits and in files not committed yet", (t) => {
	const { worktree } = setUp(t);
	const hit = (...paths: string[]) => paths.filter((p) => touches(worktree, "main", [p]));
	assert.deepEqual(hit("."), []);
	commit(worktree, { "db/x/1.sql": "s", "top.sql": "s" });
	commit(worktree, { "docs/a.md": "d" });
	write(worktree, { "src/new.ts": "n" });
	write(worktree, { "app/(auth)/page.ts": "p", "app/[id]/page.ts": "p" }); // brackets in a name are no pattern
	const yes = ["db", "db/", "./db/x", "db/**", "*.sql", "**/*.sql", "docs/a.md", "src", ".", "app/(auth)", "app/(auth)/*.ts", "app/[id]/", "app/[id]/page.ts"];
	assert.deepEqual(hit(...yes, "d", "sql", "ios/**", "a.txt", "app/(shop)", "app/[slug]"), yes);
	git(worktree, "branch", "-f", "main", "plan"); // main moved on: only the plan's own diff counts
	git(worktree, "reset", "-q", "--hard", "HEAD~1");
	assert.deepEqual(hit("docs"), []);
});

test("a pattern can name a folder: what is in it counts, with a final slash and without", (t) => {
	const { worktree } = setUp(t);
	const hit = (...paths: string[]) => paths.filter((p) => touches(worktree, "main", [p]));
	const yes = ["packages/*/", "packages/**/", "packages/*/src", "packages/*/src/", "packages/?1/", "**/src", "**/packages/", "*/p1/", "packages/p[12]/"];
	const no = ["packages/*/test/", "packages/?/", "**/p/", "packages/p[23]/"];
	write(worktree, { "packages/p1/src/deep/i.ts": "i" });
	assert.deepEqual(hit(...yes, ...no), yes);
	commit(worktree, {});
	assert.deepEqual(hit(...yes, ...no), yes);
});

test("paths that git cannot read run the check", (t) => {
	const { worktree } = setUp(t);
	const unreadable = [
		"/etc", ":(bad)x", "src/*.{ts,sql}", "!docs", ":!docs", ":^docs", ":(exclude)docs", "src/*.@(ts|sql)", "src/!(x).ts", "src/*.ts|db",
		"app/[id]/**", "app/[id]/*.tsx", "*/[id]/page.tsx", // git takes "[id]" for "i or d" next to a wildcard
	];
	for (const p of unreadable) assert.equal(touches(worktree, "main", [p]), true, p);
	assert.equal(touches(worktree, "no-such-branch", ["db"]), true);
});

test("every check that applies has a result, a red one and a reused one too", async (t) => {
	const { worktree, run, ran, count } = setUp(t);
	commit(worktree, { "db/1.sql": "s" });
	const checks = [check("test", ran), check("lint", "exit 1"), check("db", ran, { paths: ["db"] }), check("ios", ran, { paths: ["ios"] })];
	const first = await run(...checks);
	assert.deepEqual(first.map((r) => [r.check, r.ok, r.timed_out, r.ending]),
		[["test", true, false, "exit 0"], ["lint", false, false, "exit 1"], ["db", true, false, "exit 0"]]); // db's result is test's, used again
	assert.equal(count(), 1); // db has the same command as test
	const again = await run(...checks);
	assert.deepEqual([again.map((r) => r.ok), count()], [[true, false, true], 1]);
	for (const results of [first, again]) assert.deepEqual(results.map((r) => r.command), [ran, "exit 1", ran]);
	assert.equal(again[0].log, first[0].log);
	assert.notEqual(again[1].log, first[1].log); // the two red logs can be compared
	assert.ok([...first, ...again].every((r) => fs.existsSync(r.log)));
});

test("a green result is not used again for another command of the same check", async (t) => {
	const { run, ran, count } = setUp(t);
	await run(check("test", ran));
	const [red] = await run(check("test", `${ran}; exit 1`));
	assert.deepEqual([red.ok, red.command, count()], [false, `${ran}; exit 1`, 2]);
});

type SetUp = ReturnType<typeof setUp>;
for (const [name, between, count, fresh] of [
	["the same content, command and environment", () => {}, 1, false],
	["other content", (s: SetUp) => commit(s.worktree, { "b.txt": "b" }), 2, false],
	["another lane's environment", (s: SetUp) => (s.place.env = { DEVICE: "2" }), 2, false],
	["a fresh check", () => {}, 2, true],
	["a worktree that is not clean", (s: SetUp) => write(s.worktree, { "b.txt": "b" }), 2, false],
] as [string, (s: SetUp) => unknown, number, boolean][])
	test(`a green result, then ${name}: the command runs ${count === 1 ? "once" : "twice"}`, async (t) => {
		const s = setUp(t);
		await s.run(check("test", s.ran, { fresh }));
		between(s);
		assert.equal((await s.run(check("test", s.ran, { fresh })))[0].ok, true);
		assert.equal(s.count(), count);
	});

test("a worktree that is not clean stores nothing", async (t) => {
	const { worktree, run, ran, count } = setUp(t);
	write(worktree, { "b.txt": "b" });
	await run(check("test", ran));
	assert.ok(fs.existsSync(path.join(worktree, "b.txt")));
	commit(worktree, {});
	await run(check("test", ran));
	assert.equal(count(), 2);
});

test("what a command changes in a clean worktree is put back, and its result is kept", async (t) => {
	const { worktree, run, ran, count } = setUp(t);
	commit(worktree, { ".gitignore": "node_modules/\n" });
	const command = `${ran}; echo x > a.txt; git add a.txt; mkdir -p out node_modules; touch out/x node_modules/y; git clone -q . out/clone`;
	for (let i = 0; i < 2; i++) assert.equal((await run(check("test", command)))[0].ok, true);
	assert.deepEqual([count(), git(worktree, "status", "--porcelain")], [1, ""]);
	assert.ok(fs.existsSync(path.join(worktree, "node_modules/y")));
});

test("what someone saves while a check runs is copied before it goes", async (t) => {
	const { worktree, place, run } = setUp(t);
	const tmp = makeTmp(t);
	const [runs, saved] = [path.join(tmp, "runs"), path.join(tmp, "saved")];
	const running = run(check("test", `touch ${runs}; until [ -e ${saved} ]; do sleep 0.05; done`));
	while (!fs.existsSync(runs)) await new Promise((resolve) => setTimeout(resolve, 10));
	write(worktree, { "a.txt": "edited", "new/b.txt": "b", "staged.txt": "s" });
	git(worktree, "add", "staged.txt");
	fs.writeFileSync(saved, "");
	assert.equal((await running)[0].ok, true);
	assert.equal(git(worktree, "status", "--porcelain"), "");
	assert.deepEqual(undone(place.dir, worktree), { "a.txt": "edited", "new/b.txt": "b", "staged.txt": "s" });
});

test("each time has copies of its own, and a command that writes nothing leaves none", async (t) => {
	const { worktree, place, run } = setUp(t);
	const root = path.join(place.dir.verify, "undone");
	await run(check("test", "true"), check("lint", "rm a.txt; exit 1")); // git has a file that is only gone
	assert.deepEqual([fs.existsSync(root), git(worktree, "status", "--porcelain")], [false, ""]);
	await run(check("one", "echo 1 > a.txt"), check("two", "echo 2 > a.txt"));
	const own = path.join(root, path.basename(worktree));
	assert.deepEqual(fs.readdirSync(own).sort().map((time) => fs.readFileSync(path.join(own, time, "a.txt"), "utf8")), ["1\n", "2\n"]);
});

test("whatever git undoes has a copy: odd names, links and repositories, but no pipe", (t) => {
	const { worktree, place } = setUp(t);
	commit(worktree, { ".gitignore": "ignored\n", "模 ä.txt": "n" });
	write(worktree, { "模 ä.txt": "e", "two\nlines.txt": "l", "new/ignored": "i", "new/c.txt": "c" });
	fs.symlinkSync("/no/such", path.join(worktree, "link"));
	execFileSync("git", ["init", "-q", path.join(worktree, "own")]);
	write(worktree, { "own/d.txt": "d" });
	fs.symlinkSync("/no/such", path.join(worktree, "own/link"));
	execFileSync("mkfifo", [path.join(worktree, "own/pipe")]);
	putBack(worktree, true, { logs: place.dir.verify, brings: [] });
	const copies = Object.entries(undone(place.dir, worktree)).filter(([name]) => !name.startsWith("own/.git/"));
	assert.deepEqual(Object.fromEntries(copies), {
		"模 ä.txt": "e", "two\nlines.txt": "l", "new/c.txt": "c", link: "/no/such", "own/d.txt": "d", "own/link": "/no/such",
	});
	assert.equal(git(worktree, "status", "--porcelain"), "");
});

test("what took the place of a tracked file or folder has a copy, and so has a repository that is staged", (t) => {
	const { worktree, place } = setUp(t);
	const elsewhere = makeTmp(t);
	write(elsewhere, { "f.txt": "not in the worktree" });
	fs.symlinkSync("/no/such", path.join(worktree, "link"));
	commit(worktree, { "linked/f.txt": "f", "file/f.txt": "f" });
	for (const folder of ["linked", "file"]) fs.rmSync(path.join(worktree, folder), { recursive: true });
	fs.symlinkSync(elsewhere, path.join(worktree, "linked"));
	write(worktree, { file: "a file now" });
	git(worktree, "rm", "-q", "--cached", "link"); // two entries of git status, one path
	const own = path.join(worktree, "own");
	execFileSync("git", ["clone", "-q", worktree, own], { stdio: "pipe" });
	write(own, { "d.txt": "d" });
	git(worktree, "add", "own"); // `reset` and `clean` delete it: HEAD does not have it
	putBack(worktree, true, { logs: place.dir.verify, brings: [] });
	const copies = Object.entries(undone(place.dir, worktree)).filter(([name]) => !name.startsWith("own/.git/"));
	assert.deepEqual(Object.fromEntries(copies), {
		linked: elsewhere, file: "a file now", link: "/no/such", "own/d.txt": "d",
		"own/a.txt": "a\n", "own/link": "/no/such", "own/linked/f.txt": "f", "own/file/f.txt": "f",
	});
	assert.deepEqual([git(worktree, "status", "--porcelain"), fs.existsSync(own), fs.readdirSync(elsewhere)], ["", false, ["f.txt"]]);
});

for (const what of [true, "staged"] as const)
	test(`an ignored file or link that took the place of a tracked folder has a copy, too (${what === true ? "all is undone" : "only what is staged"})`, (t) => {
		const { worktree, place } = setUp(t);
		const elsewhere = makeTmp(t);
		write(elsewhere, { "f.txt": "not in the worktree" });
		write(worktree, { ".gitignore": "data\nlinked\n", "data/.gitkeep": "", "linked/f.txt": "f", "p/data/x/.gitkeep": "", "p/data/x/y.txt": "y" });
		git(worktree, "add", "-f", ".");
		commit(worktree, {});
		if (what === "staged") git(worktree, "rm", "-rq", "data", "linked", "p/data");
		for (const folder of ["data", "linked", "p/data"]) fs.rmSync(path.join(worktree, folder), { recursive: true, force: true });
		write(worktree, { data: "a file now", "p/data": "deeper" });
		fs.symlinkSync(elsewhere, path.join(worktree, "linked"));
		assert.doesNotMatch(git(worktree, "status", "--porcelain", "--untracked-files=all"), /(data|linked)$/m); // git does not name them
		putBack(worktree, what, { logs: place.dir.verify, brings: [] });
		assert.deepEqual(undone(place.dir, worktree), { data: "a file now", linked: elsewhere, "p/data": "deeper" });
		assert.deepEqual([git(worktree, "status", "--porcelain"), fs.readdirSync(elsewhere)], ["", ["f.txt"]]);
		assert.equal(fs.readFileSync(path.join(worktree, "p/data/x/y.txt"), "utf8"), "y");
	});

test("what took the place of a folder that a merge removed has a copy, and what the merge put there has none", (t) => {
	const { worktree, place } = setUp(t);
	write(worktree, { ".gitignore": "data\n", "data/.gitkeep": "", "folder/f.txt": "f" });
	git(worktree, "add", "-f", ".");
	commit(worktree, {});
	git(worktree, "switch", "-q", "-c", "other");
	git(worktree, "rm", "-rq", "data", "folder");
	const brings = commit(worktree, { "a.txt": "theirs", folder: "a file now" });
	git(worktree, "switch", "-q", "plan");
	commit(worktree, { "a.txt": "ours" });
	assert.throws(() => git(worktree, "merge", "other"));
	write(worktree, { data: "mine" });
	putBack(worktree, true, { logs: place.dir.verify, brings: [brings] });
	assert.deepEqual([undone(place.dir, worktree), git(worktree, "status", "--porcelain")], [{ data: "mine" }, ""]);
});

for (const what of [true, "staged"] as const)
	test(`a folder that took the place of a tracked file has a copy, whatever is in it (${what === true ? "all is undone" : "only what is staged"})`, (t) => {
		const { worktree, place } = setUp(t);
		commit(worktree, { ".gitignore": "ignored\n", "repo.txt": "r", "empty-repo.txt": "e", "folder.txt": "f" });
		const inPlaceOf = (name: string, files: Record<string, string>, own: boolean) => {
			fs.rmSync(path.join(worktree, name));
			if (own) execFileSync("git", ["init", "-q", path.join(worktree, name)]);
			write(path.join(worktree, name), files);
		};
		inPlaceOf("repo.txt", {}, true);
		commit(path.join(worktree, "repo.txt"), { "c.txt": "c" });
		inPlaceOf("folder.txt", { ignored: "i" }, false);
		if (what === true) inPlaceOf("empty-repo.txt", { "d.txt": "d" }, true); // git says no more of it than that the file is gone
		else execFileSync("git", ["-C", worktree, "add", "-A"], { stdio: "pipe" });
		putBack(worktree, what, { logs: place.dir.verify, brings: [] });
		const copies = Object.entries(undone(place.dir, worktree)).filter(([name]) => !name.includes("/.git/"));
		assert.deepEqual(Object.fromEntries(copies), {
			"repo.txt/c.txt": "c", "folder.txt/ignored": "i", ...(what === true && { "empty-repo.txt/d.txt": "d" }),
		});
		assert.equal(git(worktree, "status", "--porcelain"), "");
		assert.equal(fs.readFileSync(path.join(worktree, "repo.txt"), "utf8"), "r");
	});

test("a file that only a changed .gitignore ignored has a copy, too", (t) => {
	const { worktree, place } = setUp(t);
	commit(worktree, { ".gitignore": "ignored\n" });
	write(worktree, { ".gitignore": "ignored\n.env.local\n", ".env.local": "a key", ignored: "i", "new.txt": "n" });
	putBack(worktree, true, { logs: place.dir.verify, brings: [] });
	assert.deepEqual(undone(place.dir, worktree), { ".gitignore": "ignored\n.env.local\n", ".env.local": "a key", "new.txt": "n" });
	assert.equal(fs.readdirSync(path.join(place.dir.verify, "undone", path.basename(worktree))).length, 1);
	assert.deepEqual(fs.readdirSync(worktree).sort(), [".git", ".gitignore", "a.txt", "ignored"]);
});

test("a file that only the changed .gitignore did not ignore stays without a copy, unless something else is there now", (t) => {
	const { worktree, place } = setUp(t);
	const elsewhere = makeTmp(t);
	write(elsewhere, { "x.js": "not in the worktree" });
	write(worktree, { ".gitignore": "build/\ndata\nkept.env\nown/\nlink\n", "data/.gitkeep": "", "kept.env": "tracked" });
	git(worktree, "add", "-f", ".");
	commit(worktree, {});
	write(worktree, { ".gitignore": "", "build/x.js": "x", "build/deep/y.js": "y" });
	execFileSync("git", ["init", "-q", path.join(worktree, "own")]);
	write(worktree, { "own/d.txt": "d" });
	fs.symlinkSync(elsewhere, path.join(worktree, "link"));
	// HEAD has these two paths, so both are undone, though its .gitignore names them.
	fs.rmSync(path.join(worktree, "data"), { recursive: true });
	git(worktree, "rm", "-q", "--cached", "kept.env");
	write(worktree, { data: "a file now", "kept.env": "edited" });
	putBack(worktree, true, { logs: place.dir.verify, brings: [] });
	assert.deepEqual(undone(place.dir, worktree), { ".gitignore": "", data: "a file now", "kept.env": "edited" });
	const [time] = fs.readdirSync(path.join(place.dir.verify, "undone", path.basename(worktree)), { withFileTypes: true });
	assert.deepEqual(fs.readdirSync(path.join(time.parentPath, time.name)).sort(), [".gitignore", "data", "kept.env"]); // no empty folder
	for (const file of ["build/x.js", "build/deep/y.js", "own/d.txt", "link/x.js"]) assert.ok(fs.existsSync(path.join(worktree, file)), file);
	assert.equal(git(worktree, "status", "--porcelain"), "");
});

for (const what of [true, "staged"] as const)
	test(`an edit in a submodule stays, also when git is set to go into submodules (${what === true ? "all is undone" : "only what is staged"})`, (t) => {
		const { worktree, place } = setUp(t);
		const other = makeRepo(t);
		git(worktree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", other, "sub");
		commit(worktree, {});
		git(worktree, "config", "submodule.recurse", "true");
		write(worktree, { "sub/a.txt": "mine", "a.txt": "edited" });
		git(worktree, "add", "a.txt");
		putBack(worktree, what, { logs: place.dir.verify, brings: [] });
		assert.deepEqual(undone(place.dir, worktree), { "a.txt": "edited" });
		assert.deepEqual([git(worktree, "status", "--porcelain"), fs.readFileSync(path.join(worktree, "sub/a.txt"), "utf8")], ["M sub", "mine"]);
	});

test("what cannot be copied is not undone", (t) => {
	const { worktree, place } = setUp(t);
	write(worktree, { "a.txt": "edited", "secret.txt": "s" });
	fs.chmodSync(path.join(worktree, "secret.txt"), 0);
	assert.throws(() => putBack(worktree, true, { logs: place.dir.verify, brings: [] }), /secret\.txt/);
	assert.equal(git(worktree, "status", "--porcelain"), "M a.txt\n?? secret.txt");
});

test("a check that is aborted puts back what it changed", async (t) => {
	const { worktree, place, run } = setUp(t);
	const stop = new AbortController();
	place.signal = stop.signal;
	const running = run(check("test", "echo x > a.txt; touch started; sleep 60"));
	while (!fs.existsSync(path.join(worktree, "started"))) await new Promise((resolve) => setTimeout(resolve, 10));
	stop.abort();
	await assert.rejects(running, { name: "AbortError" });
	assert.equal(git(worktree, "status", "--porcelain"), "");
});

test("in a step's own session nothing is put back, and content that changed meanwhile stores nothing", async (t) => {
	const { worktree, run, ran, count } = setUp(t, { put_back: false });
	const edits = check("test", `${ran}; printf edited > a.txt`);
	await run(edits);
	assert.equal(fs.readFileSync(path.join(worktree, "a.txt"), "utf8"), "edited");
	git(worktree, "checkout", "-q", "a.txt");
	await run(edits);
	assert.equal(count(), 2);
});

test("a step's own session keeps its edits, whatever a dead host left to put back", async (t) => {
	const { worktree, place, run, ran, count } = setUp(t, { put_back: false });
	const left: Running = { pid: spawnSync("true").pid, boot_id: bootId(), started: new Date().toISOString(), worktree, put_back: true };
	writeJson(path.join(place.dir.verify, "running-x/running.json"), left);
	write(worktree, { "a.txt": "edited", "fix.ts": "f" });
	await run(check("test", ran));
	assert.deepEqual([count(), git(worktree, "status", "--porcelain")], [1, "M a.txt\n?? fix.ts"]);
	assert.equal(fs.existsSync(path.join(place.dir.verify, "running-x")), false); // nor may the engine's next check undo them
});

test("a check that was killed while it used git does not keep the worktree locked", async (t) => {
	const { worktree, run } = setUp(t);
	const [{ ok }] = await run(check("test", "echo x > a.txt; touch .git/index.lock; kill -9 $$"));
	assert.deepEqual([ok, git(worktree, "status", "--porcelain")], [false, ""]);
	git(worktree, "add", "-A"); // needs the lock
});

test("what cannot be put back is not tried again later, when it can be someone's work", async (t) => {
	const { place, run } = setUp(t);
	await assert.rejects(run(check("test", "mv .git gone")), /not a git repository/);
	assert.deepEqual(fs.readdirSync(place.dir.verify).filter((name) => name.startsWith("running-")), []);
});

test("a check over its limit is red", async (t) => {
	const { run } = setUp(t);
	const [{ ok, timed_out, ending }] = await run(check("test", "sleep 60", { timeout_min: 0.005 }));
	assert.deepEqual([ok, timed_out, ending], [false, true, "stopped after 0.005 minutes"]);
});

test("the baseline runs every check, whatever its paths, and stores the green ones", async (t) => {
	const { place, run, ran, count } = setUp(t);
	const done = await runBaseline([check("ios", ran, { paths: ["ios"] }), check("lint", "exit 1")], place);
	assert.deepEqual(done.map((r) => [r.check, r.ok, r.ending]), [["ios", true, "exit 0"], ["lint", false, "exit 1"]]);
	await run(check("test", ran));
	assert.equal(count(), 1);
});

test("a baseline command that cannot run at all is a red result with its ending, and the checks after it run", async (t) => {
	const { place } = setUp(t);
	const done = await runBaseline([check("ios", "no-such-command-x"), check("lint", "exit 3")], place);
	assert.deepEqual(done.map((r) => [r.check, r.ok, r.ending]), [["ios", false, "exit 127"], ["lint", false, "exit 3"]]);
});

test("a check that runs out of time in the baseline is run once, and its ending says the limit", async (t) => {
	const { place, ran, count } = setUp(t);
	const done = await runBaseline([check("test", `${ran}; sleep 60`, { timeout_min: 0.03 })], place);
	assert.deepEqual(done.map((r) => [r.timed_out, r.ending]), [[true, "stopped after 0.03 minutes"]]);
	assert.equal(count(), 1);
});

test("the activity log names each check of a plan, and says when a green result is used again", async (t) => {
	const { place, run } = setUp(t);
	const activity = new Activity(place.dir.activity, { poll_ms: 10 });
	place.shown = { activity, at: "p2" };
	const lines = () => fs.readFileSync(place.dir.activity, "utf8").split("\n").slice(0, -1);
	const [first] = await run(check("unit", "echo checked"), check("docs", "echo never", { paths: ["docs"] }));
	assert.match(lines()[0], /^\[p2 unit\] === started \S+: `echo checked` in /);
	assert.deepEqual(lines().slice(1, -1), ["[p2 unit] checked"]);
	assert.match(lines().at(-1)!, /^\[p2 unit\] === green, \d+ s$/);
	assert.equal(lines().length, 3); // nothing of `docs`: the diff touches none of its paths

	await run(check("unit", "echo checked"));
	assert.equal(lines().at(-1), `[p2 unit] === green before for the same content, not run again: log ${first.log}`);
	assert.equal(lines().length, 4);
});

test("the activity log names the baseline's checks", async (t) => {
	const { place } = setUp(t);
	place.shown = { activity: new Activity(place.dir.activity, { poll_ms: 10 }), at: "baseline" };
	await runBaseline([check("lint", "echo linted; exit 1")], place);
	const lines = fs.readFileSync(place.dir.activity, "utf8").split("\n");
	assert.ok(lines.includes("[baseline lint] linted"), lines.join("\n"));
	assert.match(lines.at(-2)!, /^\[baseline lint\] === exit 1, \d+ s$/);
});

test("a corrupt check cache file counts as a miss and is rewritten", async (t) => {
	const { place, run, ran, count } = setUp(t);
	const unit = check("test", ran);
	await run(unit);
	assert.equal(count(), 1);
	const [cache] = fs.readdirSync(place.dir.verify).filter((name) => name.endsWith(".json"));
	fs.writeFileSync(path.join(place.dir.verify, cache), "{bad");
	const again = await run(unit);
	assert.deepEqual([again.map((r) => r.ok), count()], [[true], 2]);
	assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(place.dir.verify, cache), "utf8")));
});
