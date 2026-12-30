/** What the package's skill, documents, manifest and text templates say, checked against its files. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { orchestratorText } from "../host/ask.ts";
import { stepLaunch } from "../host/prompts.ts";
import { runDir } from "../io/dir.ts";
import { draft, Host } from "./host.ts";
import { aRun, git, makeTmp, type T } from "./repo.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const SKILL = "skills/spec-runner/SKILL.md";
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
/** The files that match, as paths from the package's root. */
const filesOf = (...patterns: string[]) =>
	fs.globSync(patterns, { cwd: ROOT }).filter((file) => fs.statSync(path.join(ROOT, file)).isFile());
/** The toy repo of the dry run. */
function makeToy(t: T, variant = ""): string {
	const repo = path.join(makeTmp(t), "repo");
	execFileSync("bash", [path.join(import.meta.dirname, "dry-run/make-toy-repo.sh"), repo, variant], { stdio: "pipe" });
	return repo;
}

test("the skill has its name and a description that Pi takes", () => {
	const front = /^---\n([\s\S]*?)\n---\n/.exec(read(SKILL))![1];
	assert.match(front, /^name: spec-runner$/m);
	const description = /^description: "(.*)"$/m.exec(front)![1];
	assert.ok(description.length <= 1024, `${description.length} characters`);
});

test("the skill names start_run and what to hand over", () => {
	const skill = read(SKILL);
	for (const name of ["start_run", "spec", "references", "notes", "language"]) assert.ok(skill.includes(`\`${name}\``), name);
});

test("every relative link of the documents leads to a file", () => {
	for (const file of filesOf("README.md", "extensions/*/README.md", "skills/**/*.md")) {
		for (const [, target] of read(file).matchAll(/\]\(([^)]+)\)/g)) {
			if (/^([a-z]+:|#)/.test(target)) continue;
			const to = path.join(ROOT, path.dirname(file), target.replace(/#.*/, ""));
			assert.ok(fs.existsSync(to), `${file} links ${target}`);
		}
	}
});

test("no file of the package names a script or a document of the old version", () => {
	// lease.ts looks for the watchdog of an old run that is still active on the computer.
	const may = ["extensions/run/test/docs.test.ts", "extensions/run/io/lease.ts", "extensions/run/test/io-lease.test.ts"];
	const old = /(watchdog|mux|next-plan|worker-state)\.sh|scripts\/launch\.sh|\b(lanes|resume|run-schema)\.md/;
	for (const file of filesOf("*", "extensions/**", "skills/**")) if (!may.includes(file)) assert.doesNotMatch(read(file), old, file);
});

test("neither the README nor the skill asks for jq", () => {
	for (const file of ["README.md", SKILL]) assert.doesNotMatch(read(file), /\bjq\b/, file);
});

test("the manifest lists every extension, and a Pi that the run engine works with", () => {
	const manifest = JSON.parse(read("package.json"));
	const built = filesOf("extensions/*/index.ts").map((file) => `./${file}`);
	assert.deepEqual(manifest.pi.extensions.toSorted(), built.toSorted());
	for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"]) {
		const [, major, minor] = /^>=(\d+)\.(\d+)\.\d+$/.exec(manifest.peerDependencies[name]) ?? [];
		assert.ok(Number(major) > 1 || (Number(major) === 1 && Number(minor) >= 11), `${name}: ${manifest.peerDependencies[name]}`);
	}
});

test("every placeholder of the text templates is filled", () => {
	const dir = runDir("/runs/demo");
	const h = new Host({ plans: [draft("a")] });
	h.go();
	const [{ work }] = h.state.doing;
	assert.ok(work.do === "launch");
	// Filling throws for a placeholder without a value.
	const filled: Record<string, () => string> = {
		"contract.md": () => stepLaunch(h.state, dir, work, { first: true, why: "" }).contract,
		"orchestrator.md": () => orchestratorText(aRun("/r"), dir),
	};
	assert.deepEqual(fs.readdirSync(path.join(ROOT, "extensions/run/text")).toSorted(), Object.keys(filled).toSorted());
	for (const [name, fill] of Object.entries(filled)) assert.doesNotMatch(fill(), /\{\{/, name);
});

test("the README names every tool that the owner's word can start, and both kinds of checks", () => {
	const readme = read("README.md");
	// The tools of the decisions are not in there: their messages name them.
	const tools = new Set(read("extensions/run/text/orchestrator.md").match(/\brun_\w+/g));
	assert.ok(tools.has("run_integrate"));
	for (const tool of tools) assert.ok(readme.includes(`\`${tool}\``), tool);
	const example = /```markdown\n([\s\S]*?)```/.exec(readme)?.[1] ?? "";
	assert.match(example, /`npm test`/);
	assert.match(example, /`\/skill:[a-z-]+`/);
});

test("the README says how the setup changes during a run, and nothing of an outage that is waited out", () => {
	const readme = read("README.md").replace(/\s+/g, " ");
	const gone = ["only a new run helps", "waited out", "for up to 8 days", "(`env`)", "because a ruling on that does not change the command"];
	for (const words of gone) assert.ok(!readme.includes(words), words);
	for (const words of ["`setup`", "ends with an error", "`timeout_min`", "`auto-resume` has paused"]) assert.ok(readme.includes(words), words);
	// What a change of a check means for the checks that ran before it, and for an open question about the baseline.
	const said = [
		"when a change adds a check, replaces a check's command or prompt, or brings a check to a place where it did not run",
		"run again before it merges, the sessions of its prompt checks too",
		"also when the orchestrator was asked about a red baseline and had not answered yet",
		"So they do when a change sets or removes a variable",
		"stays out while it is for the same files",
		"a plan whose red checks the orchestrator was asked about: they run again with it, and that is none of the 3 tries",
	];
	for (const words of said) assert.ok(readme.includes(words), words);
});

test("the README and the skill say where the run's commands can be watched", () => {
	const readme = read("README.md").replace(/\s+/g, " ");
	const said = [
		"a tab `log`",
		"`activity.log` in the run directory",
		"each line with the plan and the check in front (`[p2 unit]`)",
		"colours and other control sequences of the output are left out, and a progress bar that draws itself again is a line each time",
		"Output that comes faster than the log can follow is left out of it, with a line that says how many bytes",
		"the command's own log, which the command's first line names, has all of it once the command has ended",
		"at 32 MiB it becomes `activity.log.1`, in place of an earlier one, and a new `activity.log` begins with a line that says so; the tab reads on in the new one",
		"A command that was stopped because this session stopped driving the run has no log of its own, and its last line says so",
		"The tab stays after the run",
		"the run closes it when you have had it merged",
		"it comes back only when an order of yours makes the run go on",
		"says so in a warning and goes on",
		"a widget shows one line for each work that is under way",
		"What a step runs itself shows in the step's own tab",
	];
	for (const words of said) assert.ok(readme.includes(words), words);
	assert.ok(read(SKILL).replace(/\s+/g, " ").includes("a tab `log`"));
});

test("the toy's check fails once, then passes when the word is in `docs/usage.md`", async (t) => {
	const repo = makeToy(t);
	const lanes = ["one", "two"].map((name) => path.join(path.dirname(repo), name));
	for (const lane of lanes) git(repo, "worktree", "add", "-q", "-b", path.basename(lane), lane);
	const check = async (cwd: string) => {
		const child = spawn("bash", [".pi/skills/check-usage/check.sh"], { cwd, stdio: ["ignore", "pipe", "inherit"] });
		const [said, [code]] = await Promise.all([child.stdout.toArray(), once(child, "close")]);
		return { code, said: Buffer.concat(said).toString().trim() };
	};

	const first = await Promise.all([...lanes, ...lanes, ...lanes].map(check));
	const word = /^`docs\/usage\.md` does not name the release word `(\S+)`: add a line with it$/.exec(first[0].said)?.[1];
	assert.ok(word, first[0].said);
	for (const ran of first) assert.deepEqual(ran, { code: 1, said: first[0].said }); // all of one word
	for (const at of [repo, ...lanes]) assert.equal(git(at, "status", "--porcelain"), "");

	fs.appendFileSync(path.join(lanes[0], "docs/usage.md"), `The release word is ${word}.\n`);
	assert.equal((await check(lanes[0])).code, 0);
	assert.deepEqual(await check(lanes[1]), first[0]);
});

test("every variant of the toy asks for that check, and only --stop has a stop point that its repo meets", (t) => {
	for (const variant of ["", "--blocked", "--parallel", "--stop"]) {
		const repo = makeToy(t, variant);
		const text = (file: string) => fs.readFileSync(path.join(repo, file), "utf8").replace(/\s+/g, " ");
		assert.match(text("AGENTS.md"), /Before a merge, `\/skill:check-usage` has to pass, in a session of its own\./, variant);
		assert.match(text(".pi/skills/check-usage/SKILL.md"), /^--- name: check-usage /, variant);
		assert.match(text("src/index.js"), /^export \{ trim \}/, variant);
		const stops = /if `src\/index\.js` already exports a function `trim`, stop and report/.test(text("docs/specs/toy-design.md"));
		assert.equal(stops, variant === "--stop", variant);
	}
});
