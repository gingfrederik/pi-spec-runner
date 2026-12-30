/** What `start_run` does: prepares a run's directory for inline attachment, or validates an existing run to attach. */
import fs from "node:fs";
import path from "node:path";
import { branchExists, listWorktrees, mainRootOf, managedDir, WORKTREES_DIR } from "../../worktree/git.ts";
import { newRun, type RunInfo, type RunState } from "../core/state.ts";
import { loadState, readIntact, type RunDir, runDir, runRoot, saveState, slugOf, writeAtomic } from "../io/dir.ts";
import { branchRef, currentBranch, git, mainBranch, openIntegration } from "../io/git.ts";
import { holds, type Owner } from "../io/lease.ts";
import { type Mux, tmuxTarget } from "../io/mux.ts";
import { statusText } from "./ask.ts";
import { bullets } from "./prompts.ts";

/** What the owner's session gathered from its conversation. */
export type HandOver = {
	spec: string; references: { path: string; about: string }[]; notes: string[]; language: string; base_branch?: string;
};
/** The session that calls `start_run`. */
export type Caller = {
	cwd: string; agent_dir: string; kind: Mux;
	model: string; thinking: string; trust: boolean; session_file: string | null;
	attached?: { root: string; run: RunState } | null;
};
/** Prepared run and operator summary returned by `startRun`. */
export type StartResult = {
	dir: RunDir;
	run: RunState;
	text: string;
	action: "attach" | "already_attached";
};

/** Prepares or validates a run for inline attachment. Throws, with what to do, when no run can start. */
export async function startRun(hand: HandOver, caller: Caller): Promise<StartResult> {
	const cwd = fs.realpathSync.native(caller.cwd);
	const main = mainCheckout(cwd);
	const slug = slugOf(hand.spec);
	const find = (what: string, given: string, is: (place: string) => boolean) =>
		findNamed(what, given, placesOf(given, cwd, main, slug), is);
	const found = find("spec", hand.spec, (place) => fs.statSync(place, { throwIfNoEntry: false })?.isFile() ?? false);
	const spec = inMain(found, main);

	const dir = runDir(runRoot(caller.agent_dir, main, slug));
	const existing = loadState(dir);
	const known = existing ?? (caller.attached?.root === dir.root ? caller.attached.run : null);
	if (known && known.spec !== spec) {
		throw new Error(`The run ${known.slug} is of another spec, ${known.spec}. Rename this one, so that the two have different names.`);
	}

	if (caller.attached && caller.attached.root === dir.root) {
		if (!caller.attached.run.ended) {
			return {
				dir,
				run: caller.attached.run,
				text: statusText(caller.attached.run, new Date().toISOString(), dir),
				action: "already_attached",
			};
		}
		return {
			dir,
			run: caller.attached.run,
			text: showRunText(caller.attached.run, hand, dir, true),
			action: "already_attached",
		};
	}
	if (caller.attached && !caller.attached.run.ended) {
		throw new Error(
			`This session is already driving active run \`${caller.attached.run.slug}\`. Wait for it to end, or start \`${slug}\` in another tab.`,
		);
	}

	if (existing) {
		const driver = readIntact<Owner>(dir.owner);
		if (driver && holds(driver)) {
			throw new Error(`Process ${driver.pid} drives run \`${existing.slug}\` now. Use its tab.`);
		}
		return { dir, run: existing, text: showRunText(existing, hand, dir, false), action: "attach" };
	}

	refuseOldRun(main, slug, spec);
	const references = hand.references.map(({ path: given, about }) => {
		const source = find("reference", given, fs.existsSync);
		refuseWholeFolder(given, source, [...listWorktrees(main).map((wt) => wt.path), dir.root]);
		return { path: source, about };
	});
	const requested = hand.base_branch?.trim() || "";
	if (requested && !branchExists(main, requested)) {
		throw new Error(`There is no base branch "${requested}" in ${main}.`);
	}
	const main_branch = requested || (currentBranch(cwd) ?? mainBranch(main));
	refuseBranches(main, slug, main_branch);

	// The first write. run.json comes last, so a start that breaks off is simply repeated.
	const integration = openIntegration(main, slug, main_branch);
	writeAtomic(dir.spec, fs.readFileSync(found, "utf8"));
	const run = newRun({
		slug, spec, references: copyReferences(dir, references), notes: hand.notes, language: hand.language,
		owner_session: caller.session_file, trust: caller.trust, main_checkout: main, main_branch, ...integration,
		mux: caller.kind, model: caller.model, thinking: caller.thinking, started: new Date().toISOString(),
	});
	const taken = takenOver(run); // before run.json: with it, a second call only shows the run
	saveState(dir, run);
	const text = [
		`Run \`${slug}\` has started in this session.`,
		...whereIs(run, dir),
		...taken,
		"",
		"Handed over:",
		...handedOver(run, references),
	].join("\n");
	return { dir, run, text, action: "attach" };
}

function mainCheckout(cwd: string): string {
	try {
		return mainRootOf(cwd);
	} catch (e) {
		throw new Error(`No run can start in ${cwd}: ${(e as Error).message}. Call start_run from a checkout of the spec's repository.`);
	}
}

/** Where a file that was named can be: seen from the caller, in the main checkout, and in the run's integration worktree. */
function placesOf(given: string, cwd: string, main: string, slug: string): string[] {
	const in_main = path.resolve(main, given);
	const inside = path.relative(main, in_main);
	const in_run = inside.startsWith("..") ? [] : [path.join(main, WORKTREES_DIR, slug, inside)];
	return [...new Set([path.resolve(cwd, given), in_main, ...in_run])];
}

function findNamed(what: string, given: string, places: string[], is: (place: string) => boolean): string {
	const found = places.find(is);
	if (found) return found;
	throw new Error(`There is no ${what} "${given}" at any of these places:\n${bullets(places)}`);
}

/** The file's path in the main checkout, which is the same from whichever worktree it was named. */
function inMain(file: string, main: string): string {
	const named = path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
	const linked = listWorktrees(main).find((wt) => wt.path !== main && named.startsWith(wt.path + path.sep));
	return linked ? path.join(main, path.relative(linked.path, named)) : named;
}

/** A run of the old version keeps its run.json in its integration worktree. */
function refuseOldRun(main: string, slug: string, spec: string): void {
	const file = (worktree: string) => path.join(worktree, ".spec-runner", "run.json");
	const own = path.join(main, WORKTREES_DIR, slug);
	const names = (worktree: string) => readIntact<{ spec?: string }>(file(worktree))?.spec === spec;
	const at = fs.existsSync(file(own)) ? own : listWorktrees(main).map((wt) => wt.path).find(names);
	if (!at) return;
	throw new Error(
		`This spec has a run of the old version in \`${at}\`. Finish it with that version, or, when it has ended, ` +
			"remove its worktree and branch.",
	);
}

function refuseBranches(main: string, slug: string, base_branch: string): void {
	if (slug === base_branch) {
		throw new Error(`The run would be called ${slug}, which matches the base branch ${base_branch}. Rename the spec or switch branches.`);
	}
	if (!branchExists(main, slug) && !branchExists(main, base_branch)) {
		throw new Error(`There is no branch ${base_branch} in ${main} to start from. Make it, with a commit, and start again.`);
	}
	refuseTakenPlace(main, slug, base_branch);
}

/** The run's branch gets its worktree at `.worktrees/<slug>`, or has it there already. */
function refuseTakenPlace(main: string, slug: string, main_branch: string): void {
	const own = path.join(managedDir(main), slug);
	const worktrees = listWorktrees(main);
	const at = worktrees.find((wt) => wt.branch === slug)?.path;
	const refuse = (why: string) => {
		throw new Error(`${why}, then call start_run again.`);
	};
	if (at && !fs.existsSync(at)) {
		refuse(`git has a worktree of branch \`${slug}\` at \`${at}\`, which is gone. Run \`git worktree prune\` in ${main}`);
	}
	if (at === main) {
		const target = worktrees.some((wt) => wt.branch === main_branch) ? "another branch" : `\`${main_branch}\``;
		refuse(`The main checkout is on branch \`${slug}\`, which the run needs. Switch to ${target} there`);
	}
	if (at && realPath(at) !== realPath(own)) {
		refuse(`Branch \`${slug}\`, which the run needs, is checked out in \`${at}\`. Switch to another branch there`);
	}
	if (!at && fs.existsSync(own)) refuse(`\`${own}\` is in the way of the run's worktree. Move or remove \`${own}\``);
}

/** A copy of a whole checkout, or of the run's folder, would take in far more than was meant, and the copy itself. */
function refuseWholeFolder(given: string, source: string, folders: string[]): void {
	const from = realPath(source);
	const held = folders.map(realPath).find((folder) => !path.relative(from, folder).startsWith(".."));
	if (held) throw new Error(`The reference "${given}" takes in all of ${held}. Name the files or folders that are meant.`);
}

/** The real path, also of one whose end is not there yet. */
function realPath(file: string): string {
	return fs.existsSync(file) ? fs.realpathSync.native(file) : path.join(realPath(path.dirname(file)), path.basename(file));
}

/** Into the run's folder, numbered: two can have the same name. */
function copyReferences(dir: RunDir, references: HandOver["references"]): HandOver["references"] {
	fs.rmSync(dir.references, { recursive: true, force: true }); // of a start that broke off
	return references.map(({ path: source, about }, i) => {
		const copy = path.join(dir.references, `${i + 1}-${path.basename(source)}`);
		try {
			// With a filter Node copies in JavaScript and throws. Without one, Node 24 aborts the process at a folder it cannot read.
			fs.cpSync(fs.realpathSync.native(source), copy, { recursive: true, filter: () => true });
		} catch (e) {
			const why = `The reference ${source} cannot be copied: ${(e as Error).message}`;
			throw new Error(`${why}\nMake it readable or leave it out, then call start_run again.`);
		}
		return { path: copy, about };
	});
}

/** A run that exists keeps what it started with: nothing of this call's hand-over is taken. */
function showRunText(run: RunState, hand: HandOver, dir: RunDir, alreadyAttached: boolean): string {
	const requested = hand.base_branch?.trim() || "";
	const lead = alreadyAttached
		? `The run \`${run.slug}\` is already attached to this session.`
		: `The run \`${run.slug}\` exists and is now attached to this session.`;
	return [
		lead,
		...whereIs(run, dir),
		...(run.ended ? [`It has ended. Its report: ${dir.report}`] : []),
		...(hand.notes.length || hand.references.length ? ["The notes and references of this call were not taken."] : []),
		...(requested && requested !== run.main_branch
			? [`The base branch \`${requested}\` of this call was not taken; this run keeps \`${run.main_branch}\`.`]
			: []),
	].join("\n");
}

function whereIs(run: RunState, dir: RunDir): string[] {
	return [`Steps: ${sessionPlace(run)}`, `Run directory: ${dir.root}`];
}

/** How the owner gets to the run's session. */
function sessionPlace({ mux, slug }: RunInfo): string {
	return mux === "tmux" ? `\`tmux attach -t '${tmuxTarget(slug)}'\`` : `Rex session \`${slug}\``;
}

/** For the conversation, when the host has opened the run's session. */
export function sessionLine(run: RunInfo, dir: RunDir): string {
	return (
		`The run's session is open: ${sessionPlace(run)}. Its tab \`log\` follows what the run does, and every step gets a tab there. ` +
		`The tab stays after the run, until the run is merged. The log itself: \`${dir.activity}\``
	);
}

/** The run's branch was there before the run, with commits that the main branch does not have: a merge of the run brings them along. */
function takenOver({ main_checkout, slug, main_branch, base_commit }: RunState): string[] {
	if (!branchExists(main_checkout, main_branch)) return [];
	const count = git(main_checkout, "rev-list", "--count", `${branchRef(main_branch)}..${base_commit}`);
	if (count === "0") return [];
	return [
		`Branch \`${slug}\` was there already and is used as it is. Commits in it that \`${main_branch}\` does not have: ${count}. ` +
			`A merge of the run brings them into \`${main_branch}\`.`,
	];
}

/** `references`: the files themselves; the run names its copies of them. */
function handedOver(
	{ spec, main_branch, slug, integration_worktree, language, model, thinking, notes }: RunState,
	references: HandOver["references"],
): string[] {
	const list = (name: string, items: string[]) =>
		items.length ? [`- ${name}:`, bullets(items).replace(/^/gm, "  ")] : [`- ${name}: none`];
	return [
		`- spec: ${spec}`,
		`- base branch: ${main_branch}`,
		`- integration branch: ${slug} (${integration_worktree})`,
		`- language: ${language}`,
		`- model: ${model}, thinking ${thinking}`,
		...list("references", references.map((r) => `${r.path}: ${r.about}`)),
		...list("notes", notes),
	];
}
