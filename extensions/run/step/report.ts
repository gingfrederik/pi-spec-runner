/** What is wrong with a step's report: its facts, not its shape, which the tool's schema checks. */
import fs from "node:fs";
import path from "node:path";
import { runGit } from "../../worktree/git.ts";
import { isRepair } from "../core/plans.ts";
import type { Finding, StepKind, StepReport } from "../core/state.ts";
import { inSpec } from "../core/stop.ts";
import { isIn, named } from "../io/git.ts";

/** What the model sends: code adds the step's name and a review's `head`, and looks the stop's words up. */
export type Draft = Omit<StepReport, "step" | "stop" | "head"> & { stop?: { words: string; evidence: string } };
/** dirty: git status, "" when clean. */
export type Snapshot = { head: string; dirty: string };
/**
 * branch: the one the engine goes on with. start: as the step found it. told: the changes since then that the last
 * refused report was told about. open: the findings without an answer. recheck: the answered ones that a review has
 * to confirm. subagents: the folders of the step's live ones.
 */
export type StepPlace = {
	kind: StepKind;
	worktree: string;
	branch: string;
	start: Snapshot;
	told: string[];
	open: Finding[];
	recheck: Finding[];
	subagents: string[];
	spec: string;
};

const NOT_IN_SPEC =
	"stop.words: they are not in the spec. Copy the sentence from the spec: at least 10 letters or digits (a Chinese, Japanese or Korean character " +
	"counts as three), with the same numbers and comparison signs. A condition that only the plan or the orchestrator made up is not a stop " +
	"point: decide yourself, ask with `ask_run`, or report `blocked`.";
const MAX_LINES = 20;
/** What models write into a field that they have nothing for. */
export const SAYS_NOTHING = /^[^\p{L}\p{N}]*(none|nothing|null|n\/a)?[^\p{L}\p{N}]*$/iu;
/** What they also write into a list of what they found. As a stop's evidence, "none found" can be what was seen. */
const FOUND_NOTHING = /^[^\p{L}\p{N}]*(there (are|were) )?(none|nothing|no (gaps?|findings?|issues?|problems?))( (were )?found)?[^\p{L}\p{N}]*$/iu;
const namesNothing = (text: string) => SAYS_NOTHING.test(text) || FOUND_NOTHING.test(text);
/** The files with which git remembers what it has begun. A rebase can have the one of a cherry-pick too, so it is first. */
const UNFINISHED = [
	["rebase-merge", "rebase"],
	["rebase-apply", "rebase"],
	["MERGE_HEAD", "merge"],
	["CHERRY_PICK_HEAD", "cherry-pick"],
	["REVERT_HEAD", "revert"],
	["sequencer", "cherry-pick or revert"], // of several commits, when the step committed the conflict itself
];

export function snapshot(worktree: string): Snapshot {
	return { head: runGit(["-C", worktree, "rev-parse", "HEAD"]).trim(), dirty: statusOf(worktree) };
}

/**
 * `report`: the draft with absolute real paths, because the engine works in another folder, and without
 * list entries that say nothing: Pi makes ["[]"] of "[]". One problem per string, each says what to change.
 * `told`: the changes since the start that a step which may change nothing knows of when it has read the problems. Git
 * cannot tell who did them, so they are a problem only until then: it takes back its own, and the rest is somebody else's.
 */
export function checkReport(sent: Draft, at: StepPlace): { report: Draft; problems: string[]; told: string[] } {
	const draft = ofKind(sent, at.kind);
	const said = (list: string[]) => list.filter((entry) => !SAYS_NOTHING.test(entry));
	const report = { ...draft, commits: said(draft.commits), decisions: said(draft.decisions), manual_checks: said(draft.manual_checks) };
	if (draft.not_checked) report.not_checked = said(draft.not_checked);
	if (draft.evidence) report.evidence = said(draft.evidence).map((file) => realPath(at.worktree, file));
	for (const name of ["plan_path", "audit_file"] as const) {
		const value = draft[name];
		if (value === undefined) continue;
		if (SAYS_NOTHING.test(value)) delete report[name];
		else report[name] = realPath(at.worktree, value);
	}
	if (draft.status === "stop") {
		if (report.evidence) report.evidence = report.evidence.filter((file) => isFile(file) && isReadable(file)); // a stop is not held back over a file
		return { report, problems: [...aboutStop(draft.stop, at.spec), ...aboutFindings(report)], told: at.told };
	}

	const problems = aboutFindings(report);
	if (!draft.summary.trim()) problems.push("summary: say what the step did and how it ended.");
	if (draft.stop && !SAYS_NOTHING.test(draft.stop.evidence))
		problems.push(`stop: it has evidence, but the status is ${draft.status}. If the stop point is met, report with status \`stop\`. If it is not, leave \`stop\` out.`);
	const on = runGit(["-C", at.worktree, "branch", "--show-current"]).trim();
	if (on !== at.branch) problems.push(`The worktree is on ${on || "no branch"}, not on ${at.branch}. Switch back to ${at.branch}: only commits that are on it count.`);
	for (const hash of report.commits) {
		if (!onBranch(at.worktree, hash)) problems.push(`commits: ${hash} is not the hash of a commit on this branch. Give hashes of 7 to 40 digits, or [].`);
	}
	for (const name of ["plan_path", "audit_file"] as const) {
		const file = report[name];
		if (file !== undefined && !isFile(file)) problems.push(`${name}: there is no file ${file}.`);
	}
	for (const file of report.evidence ?? []) {
		if (!isFile(file)) problems.push(`evidence: there is no file ${file}. Name files that you saved, not a folder and not a description.`);
		else if (!isReadable(file)) problems.push(`evidence: the file ${file} cannot be read. Make it readable, or leave it out.`);
	}
	const reads = at.kind === "review" || at.kind === "audit" || at.kind === "check";
	const commits = reads ? commitsSince(at.worktree, at.start.head) : [];
	const changes = reads ? [...commits.map(({ line }) => line), ...otherChanges(at.worktree, at.start)] : [];
	const told = new Set(at.told);
	const back = takenBack(commits, told);
	const left = changes.filter((change) => !back.has(change));
	if (left.some((change) => !told.has(change))) problems.push(aboutChanges(at.kind, left));
	else if (left.length) {
		const them = named(byFolder(left).map((change) => change.trim()));
		report.decisions.push(`Changed in the worktree meanwhile, by the step's word not by it: ${them}`); // the owner's report has no notes
	}
	if (back.size) report.decisions.push(`Committed in the worktree meanwhile and taken back: ${named(changes.filter((change) => back.has(change)))}`);
	if (draft.status === "done") {
		if (at.subagents.length) {
			const names = at.subagents.map((folder) => path.basename(folder)).join(", ");
			problems.push(`Background subagents of yours are still at work: ${names}. Wait for them, or stop them: nobody looks at what they do after your report.`);
		}
		if (!reads) problems.push(...aboutLeftovers(at, report.plan_path));
		problems.push(...aboutKind(report, at));
	}
	return { report, problems, told: changes };
}

/** Without the fields of another kind's schema. Pi lets them through, in any shape. */
function ofKind(draft: Draft, kind: StepKind): Draft {
	const own = { ...draft };
	if (kind === "audit") delete own.findings;
	if (kind !== "audit") delete own.audit_file;
	if (kind !== "plan") delete own.plan_path;
	if (kind !== "fix" && !isRepair({ kind })) delete own.answers;
	if (kind !== "check") {
		delete own.evidence;
		delete own.not_checked;
	}
	return own;
}

function aboutStop(stop: Draft["stop"], spec: string): string[] {
	if (!stop) return ["stop: give the stop point's `words` from the spec and the `evidence` that it is met."];
	const problems: string[] = [];
	if (SAYS_NOTHING.test(stop.evidence)) problems.push("stop.evidence: say what you saw that meets the stop point.");
	if (!inSpec(stop.words, spec)) problems.push(NOT_IN_SPEC);
	return problems;
}

/** Of any step, also of one that did not finish: the engine keeps them all. */
function aboutFindings({ findings }: Draft): string[] {
	if (!findings?.some((f) => namesNothing(f.text))) return [];
	return ["findings: the text of one names nothing. Say what is wrong and where, or send an empty list, [], when you found nothing."];
}

/** line: how the step is told about it. reverts: the hashes that `git revert` wrote into its message. */
type Commit = { hash: string; line: string; reverts: string[] };

/** The newest first. */
function commitsSince(worktree: string, head: string): Commit[] {
	const log = runGit(["-C", worktree, "log", "-z", "--first-parent", "--no-show-signature", "--format=%H%n%s%n%b", `${head}..HEAD`]);
	return log.split("\0").filter(Boolean).map((text) => {
		const [hash, subject] = text.split("\n", 2);
		const reverts = [...text.matchAll(/^This reverts commit ([0-9a-f]{7,})/gm)].map(([, reverted]) => reverted);
		return { hash, line: `commit ${hash} ${subject}`, reverts };
	});
}

/**
 * The lines of the commits that the step was told about and that are reverted, and of their reverts. By git's message
 * together they change nothing, but the revert can have more in it, or take back somebody else's commit.
 */
function takenBack(commits: Commit[], told: Set<string>): Set<string> {
	const back = new Set<string>();
	// The newest first: a revert that is itself reverted takes nothing back.
	for (const { line, reverts } of commits) {
		const reverted = reverts.map((hash) => commits.find((commit) => commit.hash.startsWith(hash))?.line ?? "");
		if (back.has(line) || !reverted.length || !reverted.every((own) => told.has(own))) continue;
		for (const own of [line, ...reverted]) back.add(own);
	}
	return back;
}

/** One line for each difference from the start that is no new commit: mostly files that are not committed. */
function otherChanges(worktree: string, { head, dirty }: Snapshot): string[] {
	const [before, now] = [dirty, statusOf(worktree)].map((status) => status.split("\n").filter(Boolean));
	return [
		...(isIn(worktree, head, "HEAD") ? [] : [`${head}, where you started, is not in this branch any more`]),
		...now.filter((line) => !before.includes(line)),
		...before.filter((line) => !now.includes(line)).map((line) => `no longer: ${line}`),
	];
}

/** For a step that may change nothing. It must not throw away somebody else's work, so it is never asked to go back to its start. */
function aboutChanges(kind: StepKind, changes: string[]): string {
	return (
		`${kind}: it must change nothing, and the worktree is not as you found it:\n${byFolder(changes).join("\n")}\n` +
		"Somebody else can have done this, and their work must stay. Take back only what you did yourself: `git restore <file>` for your edit, " +
		"delete a file that you made, `git revert` for your commit. Never use `git reset`, `git clean` or `git stash` here. When nothing is " +
		"left to take back, send the report again: what is still different then counts as not yours."
	);
}

function aboutLeftovers({ kind, worktree }: StepPlace, plan_path: string | undefined): string[] {
	const own = kind === "plan" && plan_path && isFile(plan_path) ? pathIn(worktree, plan_path) : null;
	// Until the planner names its plan, that file would count as left over, and it would commit or move it. `done` is refused then
	// all the same: the loop over the named files and `aboutKind` ask for a file in the worktree.
	const left = kind === "plan" && own === null ? "" : statusOf(worktree, own);
	const ask =
		"The worktree is not clean. Commit what belongs to the step, and remove what else you made. What is not yours stays: commit it by itself, " +
		"and say so under `decisions`.";
	const problems = left ? [`${ask}\n${shown(left)}`] : [];
	// The status is clean when everything was settled the way HEAD has it.
	const git_dir = runGit(["-C", worktree, "rev-parse", "--absolute-git-dir"]).trim();
	const open = UNFINISHED.find(([file]) => fs.existsSync(path.join(git_dir, file)));
	if (open) problems.push(`A ${open[1]} is not finished. Finish it. Abort it only when you began it.`);
	return problems;
}

/** What the engine takes from a finished step of this kind. */
function aboutKind(report: Draft, at: StepPlace): string[] {
	const problems: string[] = [];
	const need = (ok: boolean, problem: string) => void (ok || problems.push(problem));
	if (at.kind === "fix" || isRepair(at)) return aboutAnswers(report.answers ?? [], at);
	switch (at.kind) {
		case "plan": {
			const file = report.plan_path;
			need(file !== undefined, "plan_path: name the plan file you wrote.");
			if (file !== undefined && isFile(file)) need(pathIn(at.worktree, file) !== null, `plan_path: ${file} is not in this worktree. Write the plan in this worktree.`);
			need(report.recommended_executor !== undefined, "recommended_executor: say which skill should execute the plan.");
			return problems;
		}
		case "review":
			need(report.findings !== undefined, "findings: list what you found, [] for nothing.");
			return [...problems, ...aboutRechecks(report.rechecked ?? [], at)];
		case "check":
			need(report.findings !== undefined, "findings: list what you found, [] for nothing.");
			return problems;
		case "audit":
			need(report.audit_file !== undefined, "audit_file: name the file you wrote the audit to.");
			need(report.gaps !== undefined, "gaps: list the gaps you found, [] for none.");
			// Each gap starts work, so one that is not clear is asked for again.
			need(!report.gaps?.some(namesNothing), "gaps: one names no gap. Say what is missing, or send an empty list, [], when you found none.");
			return problems;
		default:
			return problems;
	}
}

function aboutAnswers(answers: NonNullable<Draft["answers"]>, { open, worktree }: StepPlace): string[] {
	const ids = open.map((f) => f.id);
	const problems = answers.flatMap(({ id, result, detail }, i) => {
		const finding = open.find((f) => f.id === id);
		if (!finding) return [`answers: ${id} is not an open finding. Open: ${ids.join(", ") || "none"}.`];
		if (answers.findIndex((a) => a.id === id) < i) return [`answers: ${id} is there twice. Give it one answer.`];
		if (!detail.trim()) return [`answers: ${id} has no detail. Give the commit or the reason.`];
		if (result === "deferred" && finding.blocking) return [`answers: ${id} is blocking and cannot be deferred. Fix it, or reject it with a reason.`];
		const fixedBy = detail.match(/\b[0-9a-f]{7,40}\b/gi) ?? [];
		if (result === "fixed" && !fixedBy.some((hash) => onBranch(worktree, hash))) return [`answers: ${id} is fixed, but its detail names no commit on this branch.`];
		return [];
	});
	const missing = ids.filter((id) => !answers.some((a) => a.id === id));
	if (missing.length) problems.push(`answers: ${missing.join(", ")} without an answer. Say fixed, rejected or deferred for each open finding.`);
	return problems;
}

function aboutRechecks(rechecked: NonNullable<Draft["rechecked"]>, { recheck }: StepPlace): string[] {
	const ids = recheck.map((f) => f.id);
	const problems = rechecked.flatMap(({ id, holds, why }, i) => {
		if (!ids.includes(id)) return [`rechecked: ${id} is not a finding to recheck. To recheck: ${ids.join(", ") || "none"}.`];
		if (rechecked.findIndex((r) => r.id === id) < i) return [`rechecked: ${id} is there twice. Give it one entry.`];
		if (!holds && !why.trim()) return [`rechecked: ${id} does not hold, and its why is empty. Say what is still wrong.`];
		return [];
	});
	const missing = ids.filter((id) => !rechecked.some((r) => r.id === id));
	if (missing.length) problems.push(`rechecked: ${missing.join(", ")} without an entry. Say for each whether its answer holds.`);
	return problems;
}

/** A name that git would accept too, such as HEAD, tells the engine nothing later. */
function onBranch(worktree: string, hash: string): boolean {
	if (!/^[0-9a-f]{7,40}$/i.test(hash)) return false;
	try {
		runGit(["-C", worktree, "merge-base", "--is-ancestor", hash, "HEAD"]);
		return true;
	} catch {
		return false;
	}
}

/** Every file that is not committed, but `without`. The first line can start with a blank that means something. */
function statusOf(worktree: string, without: string | null = null): string {
	const only = without === null ? [] : ["--", `:(top,exclude,literal)${without}`];
	return runGit(["-C", worktree, "-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all", ...only]).trimEnd();
}

/** Names every change, because the step has to find its own among them: when they are many, by the folder at the top that the files are in. */
function byFolder(changes: string[]): string[] {
	if (changes.length <= MAX_LINES) return changes;
	const folderOf = (change: string) => /^(no longer: )?[^RC]{2} [^/]+\//.exec(change)?.[0]; // not of a file that moved: it has two
	const groups = [...Map.groupBy(changes, (change) => folderOf(change) ?? change)];
	return groups.map(([name, all]) => (all.length > 1 ? `${name} (${all.length} files)` : all[0]));
}

function shown(status: string): string {
	const lines = status.split("\n");
	return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `… and ${lines.length - MAX_LINES} more`].join("\n") : status;
}

function isFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false; // not there, or text that cannot be a path
	}
}

function isReadable(file: string): boolean {
	try {
		fs.accessSync(file, fs.constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

function realPath(worktree: string, file: string): string {
	const full = path.resolve(worktree, file);
	return fs.existsSync(full) ? fs.realpathSync.native(full) : full;
}

/** The path in the worktree, or null for one elsewhere. `file` is a real path. */
function pathIn(worktree: string, file: string): string | null {
	const inside = path.relative(fs.realpathSync.native(worktree), file);
	return inside === "" || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside) ? null : inside;
}
