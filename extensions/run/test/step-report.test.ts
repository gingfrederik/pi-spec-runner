import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Finding, FindingAnswer, StepKind } from "../core/state.ts";
import { checkReport, type Draft, snapshot, type StepPlace } from "../step/report.ts";
import { aDraft, commit, git, makeRepo, makeTmp, SPEC, write } from "./repo.ts";

const at = (worktree: string, kind: StepKind = "execute", x: Partial<StepPlace> = {}): StepPlace => ({
	kind, worktree, branch: "main", start: snapshot(worktree), told: [], open: [], recheck: [], subagents: [], spec: SPEC, ...x,
});
/** Each pattern matches one problem, in this order, and there are no others. */
function refuses(draft: Draft, place: StepPlace, ...patterns: RegExp[]) {
	const { problems } = checkReport(draft, place);
	assert.equal(problems.length, patterns.length, problems.join("\n"));
	patterns.forEach((p, i) => assert.match(problems[i], p));
}
const finding = (id: string, blocking = false): Finding => ({ id, by: "p1-review1", text: "x", category: "correctness", blocking, answer: null, rechecked: null });

test("a done report holds what the engine takes from its kind", (t) => {
	const repo = makeRepo(t);
	const file = path.join(makeTmp(t), "audit.md");
	fs.writeFileSync(file, "x");
	refuses(aDraft(), at(repo, "plan"), /plan_path/, /recommended_executor/);
	refuses(aDraft(), at(repo, "review"), /findings.*\[\]/);
	refuses(aDraft({ findings: [{ text: " ", category: "c", blocking: true }] }), at(repo, "review"), /text/);
	refuses(aDraft(), at(repo, "audit"), /audit_file/, /gaps/);
	refuses(aDraft({ findings: [] }), at(repo, "review"));
	refuses(aDraft({ audit_file: file, gaps: [] }), at(repo, "audit"));
	for (const kind of ["execute", "sync", "repair", "fix"] as const) refuses(aDraft(), at(repo, kind));
	refuses(aDraft({ status: "blocked", summary: " " }), at(repo, "review"), /summary/);
});
test("an audit that found nothing sends no gap", (t) => {
	const repo = makeRepo(t);
	write(repo, { "audit.md": "x" });
	const place = at(repo, "audit");
	const audit = (...gaps: string[]) => aDraft({ audit_file: "audit.md", gaps });
	// Pi makes a list of a single value: "[]" arrives as ["[]"].
	for (const none of ["[]", "", " - ", "none", "None.", "N/A", "null", "No gaps found.", "no gaps", "None found", "There are no gaps.", "No issues were found"])
		refuses(audit("no undo", none), place, /gaps.*\[\]/);
	for (const gap of ["no undo", "none of the errors is shown", "g", "函式應回傳 null", "缺", "No gaps found by the search are shown", "no problem report"]) refuses(audit(gap), place);
});
test("a review that found nothing sends no finding", (t) => {
	const place = at(makeRepo(t), "review");
	const review = (text: string) => aDraft({ findings: [{ text, category: "correctness", blocking: false }] });
	for (const none of ["", "none", "No findings.", "No issues found", "Nothing found."]) refuses(review(none), place, /findings.*\[\]/);
	for (const text of ["no undo", "Nothing is saved"]) refuses(review(text), place);
});
test("commits are on this branch, whatever the status", (t) => {
	const repo = makeRepo(t);
	git(repo, "switch", "-q", "-c", "other");
	const elsewhere = commit(repo, { "o.txt": "o" });
	git(repo, "switch", "-q", "main");
	const own = commit(repo, { "b.txt": "b" });
	refuses(aDraft({ commits: [own, own.slice(0, 7)] }), at(repo));
	refuses(aDraft({ status: "failed", commits: [elsewhere, "1234567", `${own} b`, "HEAD"] }), at(repo),
		new RegExp(elsewhere), /1234567/, / b /, /HEAD/);
});
test("work on another branch than the plan's does not count", (t) => {
	const repo = makeRepo(t);
	const place = at(repo);
	git(repo, "switch", "-q", "-c", "feature/x");
	const own = commit(repo, { "b.txt": "b" });
	refuses(aDraft({ commits: [own] }), place, /on feature\/x, not on main/);
	refuses(aDraft({ status: "blocked" }), place, /on feature\/x, not on main/);
	refuses(aDraft({ status: "stop", stop: { words: "when the price is over 200 dollars", evidence: "250" } }), place);
	git(repo, "switch", "-q", "--detach");
	refuses(aDraft({ commits: [own] }), place, /on no branch, not on main/);
	git(repo, "switch", "-q", "main");
	refuses(aDraft({ commits: [own] }), place, new RegExp(own));
	git(repo, "merge", "-q", "--ff-only", "feature/x");
	refuses(aDraft({ commits: [own] }), place);
});
test("only a done report needs a clean worktree", (t) => {
	const repo = makeRepo(t);
	write(repo, { "a.txt": "changed", "new/b.txt": "b" });
	refuses(aDraft(), at(repo), /not clean.* remove what else you made\. What is not yours stays: commit it by itself, and say so under `decisions`[\s\S]* M a\.txt[\s\S]*new\/b\.txt/);
	refuses(aDraft({ status: "blocked" }), at(repo));
	write(repo, Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`many/${i}`, "x"])));
	refuses(aDraft(), at(repo), /… and 12 more$/);
});
test("a done report leaves nothing half done in git, also when the status is clean", (t) => {
	const repo = makeRepo(t);
	const place = at(repo);
	git(repo, "switch", "-q", "-c", "other");
	commit(repo, { "a.txt": "theirs\n" });
	git(repo, "switch", "-q", "main");
	commit(repo, { "a.txt": "ours\n" });
	/** Runs into a conflict and takes the side of HEAD. */
	const begin = (...args: string[]) => {
		assert.throws(() => git(repo, ...args));
		git(repo, "checkout", "-q", "HEAD", "--", "a.txt");
		assert.equal(git(repo, "status", "--porcelain"), "");
	};
	begin("merge", "other");
	refuses(aDraft(), place, /merge is not finished\. Finish it\. Abort it only when you began it\.$/); // the owner can have begun it
	refuses(aDraft({ status: "blocked" }), place);
	git(repo, "commit", "-q", "--no-edit");
	refuses(aDraft(), place);

	git(repo, "reset", "-q", "--hard", "HEAD^1");
	begin("cherry-pick", "other");
	refuses(aDraft(), place, /cherry-pick is not finished/);
	git(repo, "cherry-pick", "--abort");
	begin("revert", "HEAD~1");
	refuses(aDraft(), place, /revert is not finished/);
	git(repo, "revert", "--abort");

	// After a commit of one's own, git remembers the rest of several only in its folder `sequencer`.
	const goOn = (...args: string[]) => {
		assert.throws(() => git(repo, ...args));
		commit(repo, { "a.txt": `settled ${args[0]}\n` });
	};
	git(repo, "switch", "-q", "other");
	commit(repo, { "second.txt": "x" });
	git(repo, "switch", "-q", "main");
	goOn("cherry-pick", "main..other");
	refuses(aDraft(), place, /cherry-pick or revert is not finished/);
	git(repo, "cherry-pick", "--continue");
	refuses(aDraft(), place);
	goOn("revert", "--no-edit", "HEAD~2", "HEAD");
	refuses(aDraft(), place, /cherry-pick or revert is not finished/);
	git(repo, "revert", "--abort");
	refuses(aDraft(), place);
	begin("rebase", "other");
	refuses(aDraft(), place, /on no branch/, /rebase is not finished/);
	git(repo, "rebase", "--abort");
	refuses(aDraft(), place);
});
test("a done report leaves no subagent at work", (t) => {
	const repo = makeRepo(t);
	for (const kind of ["execute", "review"] as const) {
		const place = at(repo, kind, { subagents: ["/x/async-subagent-runs/r1", "/x/async-subagent-runs/r2"] });
		refuses(aDraft({ findings: [] }), place, /subagents.* r1, r2\b.*Wait.*stop/);
		refuses(aDraft({ status: "blocked" }), place);
	}
});
test("a planner's plan may stay uncommitted, and nothing else", (t) => {
	const repo = makeRepo(t);
	const name = "docs/superpowers/plans/a [1] b.md";
	write(repo, { [name]: "x" });
	const plan = aDraft({ plan_path: name, recommended_executor: "executing-plans" });
	refuses(plan, at(repo, "plan"));
	assert.equal(checkReport(plan, at(repo, "plan")).report.plan_path, path.join(repo, name));
	const link = path.join(makeTmp(t), "link");
	fs.symlinkSync(repo, link);
	assert.equal(checkReport({ ...plan, plan_path: path.join(link, name) }, at(repo, "plan")).report.plan_path, path.join(repo, name));
	write(repo, { "left.txt": "x" });
	refuses(plan, at(repo, "plan"), /not clean[\s\S]*left\.txt$/);
});
test("a planner that does not name its plan is asked for it, and not to commit or remove it", (t) => {
	const repo = makeRepo(t);
	write(repo, { "docs/superpowers/plans/a.md": "x" });
	const { problems } = checkReport(aDraft({ recommended_executor: "executing-plans" }), at(repo, "plan"));
	assert.deepEqual(problems, ["plan_path: name the plan file you wrote."]);
	const outside = path.join(makeTmp(t), "a.md");
	fs.writeFileSync(outside, "x");
	for (const plan_path of ["", "none"]) {
		assert.deepEqual(
			checkReport(aDraft({ plan_path, recommended_executor: "executing-plans" }), at(repo, "plan")).problems,
			["plan_path: name the plan file you wrote."],
			plan_path,
		);
	}
	for (const plan_path of ["docs", "no.md", outside]) {
		const wrong = checkReport(aDraft({ plan_path, recommended_executor: "executing-plans" }), at(repo, "plan")).problems;
		assert.equal(wrong.length, 1, plan_path);
		assert.match(wrong[0], /^plan_path: (there is no file|.* is not in this worktree)/);
	}
});
test("blank or placeholder plan_path and audit_file are ignored when not done, and asked for when done", (t) => {
	const repo = makeRepo(t);
	for (const blank of ["", " ", "none", "N/A", "null"]) {
		for (const status of ["blocked", "failed"] as const) {
			const plan = checkReport(aDraft({ status, plan_path: blank }), at(repo, "plan"));
			assert.deepEqual([plan.problems, plan.report.plan_path], [[], undefined], `plan ${status} ${JSON.stringify(blank)}`);
			const audit = checkReport(aDraft({ status, audit_file: blank }), at(repo, "audit"));
			assert.deepEqual([audit.problems, audit.report.audit_file], [[], undefined], `audit ${status} ${JSON.stringify(blank)}`);
		}
		refuses(aDraft({ plan_path: blank, recommended_executor: "executing-plans" }), at(repo, "plan"), /^plan_path: name the plan file you wrote\.$/);
		refuses(aDraft({ audit_file: blank, gaps: [] }), at(repo, "audit"), /^audit_file: name the file you wrote the audit to\.$/);
	}
	const stop = { words: "the price is over 200 dollars", evidence: "250" };
	const stopped = checkReport(aDraft({ status: "stop", stop, plan_path: "" }), at(repo, "plan"));
	assert.deepEqual([stopped.problems, stopped.report.plan_path], [[], undefined]);
});
test("named files exist, and a plan is in the worktree", (t) => {
	const repo = makeRepo(t);
	const outside = path.join(makeTmp(t), "p.md");
	fs.writeFileSync(outside, "x");
	refuses(aDraft({ status: "blocked", plan_path: "no.md" }), at(repo, "plan"), /no\.md/);
	refuses(aDraft({ status: "failed", audit_file: repo }), at(repo, "audit"), /no file/);
	refuses(aDraft({ status: "failed", audit_file: "not a path ".repeat(200) }), at(repo, "audit"), /no file/);
	refuses(aDraft({ plan_path: outside, recommended_executor: "executing-plans" }), at(repo, "plan"), /in this worktree/);
});
for (const kind of ["review", "audit", "check"] as const)
	test(`${kind}: what changed meanwhile holds the report until the step was told`, (t) => {
		const repo = makeRepo(t);
		commit(repo, { "b.txt": "b" });
		write(repo, { "before.txt": "left by the install" });
		const place = at(repo, kind);
		const sent = aDraft({ status: "blocked", decisions: ["d"] });
		refuses(sent, place);

		write(repo, { "a.txt": "edited", "note.txt": "x" });
		const { problems, told: changes } = checkReport(sent, place);
		assert.deepEqual(changes, [" M a.txt", "?? note.txt"]);
		assert.equal(problems.length, 1);
		assert.match(problems[0], new RegExp(`^${kind}: it must change nothing[^]*\n M a\\.txt\n\\?\\? note\\.txt\n`));
		assert.match(problems[0], /Take back only what you did yourself[^]*send the report again/);
		assert.doesNotMatch(problems[0], /go back|undo what/i);
		const told = { ...place, told: changes };
		const taken = checkReport(sent, told);
		// The owner's report lists the decisions of the steps, and not their notes.
		assert.deepEqual([taken.problems, taken.report], [
			[], { ...sent, decisions: ["d", "Changed in the worktree meanwhile, by the step's word not by it: M a.txt, ?? note.txt"] },
		]);

		const theirs = commit(repo, {}, "the owner's");
		assert.deepEqual(checkReport(sent, told).told, [`commit ${theirs} the owner's`, "no longer: ?? before.txt"]);
		refuses(sent, told, new RegExp(theirs)); // it was not told about this one
		git(repo, "reset", "-q", "--hard", "HEAD~2");
		refuses(sent, place, new RegExp(`${place.start.head}, where you started, is not in this branch any more`));
	});
test("in a repo with SHA-256 hashes a step that changed nothing is not asked about its start", (t) => {
	const repo = makeTmp(t);
	git(repo, "init", "-q", "-b", "main", "--object-format=sha256");
	git(repo, "config", "user.name", "t");
	git(repo, "config", "user.email", "t@t");
	assert.equal(commit(repo, { "a.txt": "a\n" }).length, 64);
	const sent = aDraft({ findings: [] });
	assert.deepEqual(checkReport(sent, at(repo, "review")), { report: sent, problems: [], told: [] });
});
test("a step that took back its own change is not asked again about the owner's", (t) => {
	const repo = makeRepo(t);
	const place = at(repo, "review", { told: [" M a.txt", "?? note.txt"] });
	const sent = aDraft({ findings: [] });
	assert.deepEqual(checkReport(sent, place), { report: sent, problems: [], told: [] });
	write(repo, { "a.txt": "edited by the owner" });
	const { problems, told } = checkReport(sent, place);
	assert.deepEqual([problems, told], [[], [" M a.txt"]]);
});
test("a commit that the step took back is asked about no more, but the report names it, until somebody brings it back", (t) => {
	const repo = makeRepo(t);
	const place = at(repo, "review");
	const sent = aDraft({ findings: [] });
	const revert = (...args: string[]) => (git(repo, "revert", "--no-edit", ...args), git(repo, "rev-parse", "HEAD"));
	const own = commit(repo, { "own.txt": "x" }, "own / mine");
	const back = revert("--reference", own);
	const first = checkReport(sent, place);
	assert.match(first.problems.join("\n"), new RegExp(`\ncommit ${back} .*\ncommit ${own} own / mine\n`)); // the owner's can have been taken back, too
	const only_own = [`commit ${own} own / mine`]; // told before it took the commit back
	const line = (hash: string) => git(repo, "log", "-1", "--format=commit %H %s", hash);
	const taken = (...lines: string[]) => `Committed in the worktree meanwhile and taken back: ${lines.join(", ")}`;
	for (const told of [first.told, only_own]) {
		const { report, problems } = checkReport(sent, { ...place, told });
		// It can have been the owner's, and the revert can have more in it.
		assert.deepEqual([problems, report], [[], { ...sent, decisions: [taken(line(back), line(own))] }]);
	}

	const again = revert(back);
	refuses(sent, { ...place, told: only_own }, new RegExp(`:\\ncommit ${again} .*\\nSomebody else`));
	const { problems, report } = checkReport(sent, { ...place, told: first.told });
	assert.deepEqual([problems, report.decisions], [
		[], [`Changed in the worktree meanwhile, by the step's word not by it: ${only_own}`, taken(line(again), line(back))],
	]);
});
test("of many changes the step is told the folders, and each file on its own that is in none", (t) => {
	const repo = makeRepo(t);
	const place = at(repo, "review");
	const sent = aDraft({ findings: [] });
	write(repo, Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`build/${i % 7}/${i}.js`, "x"])));
	write(repo, { "a.txt": "edited", "src/one.ts": "1", "zz-own.txt": "the step's" });
	write(repo, { "docs/x.md": "x" });
	const { problems, told } = checkReport(sent, place);
	assert.equal(problems.length, 1);
	assert.match(problems[0], /:\n M a\.txt\n\?\? build\/ \(300 files\)\n\?\? docs\/x\.md\n\?\? src\/one\.ts\n\?\? zz-own\.txt\nSomebody else/);
	const { report, problems: none } = checkReport(sent, { ...place, told });
	assert.deepEqual([none, report.decisions], [[], [
		"Changed in the worktree meanwhile, by the step's word not by it: M a.txt, ?? build/ (300 files), ?? docs/x.md, ?? src/one.ts, ?? zz-own.txt",
	]]);
	write(repo, { "build/more.js": "x" });
	refuses(sent, { ...place, told }, /build\/ \(301 files\)/); // it was not told about this one

	fs.rmSync(path.join(repo, "build"), { recursive: true });
	write(repo, Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${i}.js`, "x"])));
	const many = checkReport(sent, place);
	assert.doesNotMatch(many.problems[0], /more/);
	assert.match(checkReport(sent, { ...place, told: many.told }).report.decisions[0], /10\.js, .* and 24 more$/);
});
test("a check says what it found", (t) => {
	const repo = makeRepo(t);
	const place = at(repo, "check");
	refuses(aDraft(), place, /findings.*\[\]/);
	refuses(aDraft({ status: "blocked" }), place);
	refuses(aDraft({ findings: [{ text: "None found", category: "c", blocking: false }] }), place, /findings.*names nothing/);
	refuses(aDraft({ findings: [] }), place);
	// Entries that say nothing are dropped from the two lists, as Pi makes ["[]"] of "[]".
	const said = checkReport(aDraft({ findings: [], not_checked: ["[]", "None.", "the phone: there is none here"], evidence: ["", "[]", " "] }), place);
	assert.deepEqual([said.problems, said.report.not_checked, said.report.evidence], [[], ["the phone: there is none here"], []]);
	// A path is the session's: from its worktree.
	assert.deepEqual(checkReport(aDraft({ findings: [], evidence: ["a.txt"] }), place).report.evidence, [path.join(repo, "a.txt")]);
	const folder = makeTmp(t);
	for (const status of ["done", "blocked"] as const)
		refuses(aDraft({ status, findings: [], evidence: ["no.png", folder, "a.txt", "the page is blank ".repeat(100)] }), place,
			/no file .*no\.png.*folder/, new RegExp(`no file ${folder}\\.`), /no file .*the page is blank/);
	// A stop is not held back over a file.
	const stop = { words: "the price is over 200 dollars", evidence: "250" };
	const stopped = checkReport(aDraft({ status: "stop", stop, evidence: ["no.png", "a.txt"] }), place);
	assert.deepEqual([stopped.problems, stopped.report.evidence], [[], [path.join(repo, "a.txt")]]);
});
test("a field that this kind's schema lacks is not looked at", (t) => {
	const repo = makeRepo(t);
	const stop = { words: "the price is over 200 dollars", evidence: "250" };
	/** more: Pi lets it through, in any shape. */
	const takes = (kind: StepKind, more: object, x: Partial<Draft> = {}) => {
		const { report, problems } = checkReport({ ...aDraft(x), ...more } as Draft, at(repo, kind));
		assert.deepEqual([problems, report], [[], aDraft(x)], `${kind} ${JSON.stringify(more)}`);
	};
	// A stop has its `evidence` too, so a model puts it at the top.
	for (const x of [{}, { status: "stop", stop }] as const) takes("execute", { evidence: "250", not_checked: "all" }, x);
	takes("execute", { evidence: ["all tests pass"], not_checked: ["none"] });
	takes("execute", { plan_path: "no.md", audit_file: 7, answers: "F1 is fixed" });
	takes("sync", { plan_path: ["no.md"], answers: [{ id: "F1", result: "fixed", detail: "x" }] });
	const audit = { audit_file: path.join(repo, "a.txt"), gaps: [] };
	takes("audit", { findings: "none", plan_path: 7 }, audit);
	takes("audit", { findings: [{ text: "none", category: "c", blocking: false }] }, audit);
});
test("evidence that cannot be read is a problem, not a crash", (t) => {
	const repo = makeRepo(t);
	const shot = path.join(makeTmp(t), "shot.png");
	fs.writeFileSync(shot, "x");
	fs.chmodSync(shot, 0);
	refuses(aDraft({ findings: [], evidence: [shot] }), at(repo, "check"), /shot\.png cannot be read/);
	const stop = { words: "the price is over 200 dollars", evidence: "250" };
	const stopped = checkReport(aDraft({ status: "stop", stop, evidence: [shot] }), at(repo, "check"));
	assert.deepEqual([stopped.problems, stopped.report.evidence], [[], []]);
});
test("a fix answers every open finding", (t) => {
	const repo = makeRepo(t);
	const own = git(repo, "rev-parse", "--short", "HEAD");
	const place = at(repo, "fix", { open: [finding("F1", true), finding("F2")] });
	const fix = (...answers: [string, FindingAnswer["result"], string][]) => aDraft({ answers: answers.map(([id, result, detail]) => ({ id, result, detail })) });
	refuses(fix(["F1", "fixed", `commit ${own}`], ["F2", "deferred", "later"]), place);
	refuses(fix(["F1", "rejected", "holds not"], ["F2", "rejected", "nor this"]), place);
	refuses(aDraft(), place, /F1, F2/);
	refuses(fix(["F1", "deferred", "later"], ["F2", "fixed", "1234567"]), place, /F1.*deferred/, /F2.*commit/);
	refuses(fix(["F1", "rejected", " "], ["F2", "deferred", "x"], ["F9", "fixed", own]), place, /F1.*detail/, /F9.*F1, F2/);
	refuses(fix(["F1", "rejected", "holds not"], ["F1", "fixed", own], ["F2", "deferred", "x"]), place, /F1.*twice/);
	refuses(aDraft({ status: "blocked" }), place);
});
for (const kind of ["repair", "redfix"] as const) test(`a ${kind} answers the open findings, and needs no answers without them`, (t) => {
	const repo = makeRepo(t);
	const own = git(repo, "rev-parse", "--short", "HEAD");
	const place = at(repo, kind, { open: [finding("F1", true)] });
	refuses(aDraft(), place, /F1 without an answer/);
	refuses(aDraft({ answers: [{ id: "F1", result: "fixed", detail: own }] }), place);
	refuses(aDraft({ status: "blocked" }), place);
	refuses(aDraft(), at(repo, kind));
	refuses(aDraft({ answers: [{ id: "F1", result: "rejected", detail: "holds not" }] }), at(repo, kind), /F1 is not an open finding/);
});
test("a recheck answers every finding it was given", (t) => {
	const repo = makeRepo(t);
	const place = at(repo, "review", { recheck: [finding("F1"), finding("F2")] });
	const review = (...rechecked: [string, boolean, string?][]) =>
		aDraft({ findings: [], rechecked: rechecked.map(([id, holds, why = ""]) => ({ id, holds, why })) });
	refuses(review(["F1", true], ["F2", false, "still there"]), place);
	refuses(aDraft({ findings: [] }), place, /F1, F2/);
	refuses(review(["F1", true]), place, /F2 without/);
	refuses(review(["F1", true], ["F2", true], ["F9", true]), place, /F9.*F1, F2/);
	refuses(review(["F1", true], ["F1", false, "no"], ["F2", true]), place, /F1.*twice/);
	refuses(review(["F1", false, " "], ["F2", true]), place, /F1.*why/);
	refuses(aDraft({ status: "blocked" }), place);
	// With nothing to recheck the field can be left out, and no finding is taken, also an open or a deferred one.
	const deferred: Finding = { ...finding("F2"), answer: { result: "deferred", detail: "later", by: "p1-fix1" } };
	const none = at(repo, "review", { open: [finding("F1"), deferred] });
	refuses(aDraft({ findings: [] }), none);
	refuses(review(["F1", true], ["F2", true]), none, /F1 is not/, /F2 is not/);
});
test("a finding of an executor needs a text that says something", (t) => {
	const repo = makeRepo(t);
	const filed = (text: string) => [{ text, category: "correctness", blocking: true }];
	const stop = { words: "when the price is over 200 dollars", evidence: "it costs 250" };
	for (const status of ["done", "blocked", "failed", "stop"] as const) {
		for (const none of [" ", "None.", "No issues found"])
			refuses(aDraft({ status, ...(status === "stop" && { stop }), findings: filed(none) }), at(repo), /findings.*names nothing.*\[\]/);
		refuses(aDraft({ status, ...(status === "stop" && { stop }), findings: filed("the total is wrong in a.ts") }), at(repo));
	}
	refuses(aDraft({ findings: [] }), at(repo));
	refuses(aDraft(), at(repo));
});
test("a stop is asked for its evidence and the spec's words only", (t) => {
	const repo = makeRepo(t);
	write(repo, { "left.txt": "x" });
	const stop = (words: string, evidence = "it costs 250") => aDraft({ status: "stop", summary: "", commits: ["1234567"], stop: { words, evidence } });
	refuses(stop("when the price is over 200 dollars"), at(repo, "fix", { open: [finding("F1")] }));
	refuses(stop("when the price is over 20"), at(repo), /10 letters or digits.*counts as three.*numbers and comparison signs.*ask_run.*blocked/);
	// Pi makes the text "null" of null.
	for (const none of [" ", "null", "N/A", "None."]) refuses(stop("when the price is over 200 dollars", none), at(repo), /evidence/);
	for (const some of ["250", "none found", "超過"]) refuses(stop("when the price is over 200 dollars", some), at(repo));
	refuses(aDraft({ status: "stop" }), at(repo), /evidence/);
});
test("a stop point that is met is not told in passing", (t) => {
	const repo = makeRepo(t);
	const stop = { words: "when the price is over 200 dollars", evidence: "it costs 250" };
	for (const status of ["done", "blocked", "failed"] as const) {
		refuses(aDraft({ status, stop }), at(repo), new RegExp(`status is ${status}.*status .stop.*leave .stop. out`));
		for (const evidence of ["", " ", "n/a", "None"]) refuses(aDraft({ status, stop: { ...stop, evidence } }), at(repo));
	}
});
