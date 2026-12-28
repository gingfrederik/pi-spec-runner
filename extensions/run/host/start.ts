/** What `start_run` does: prepares a run's directory and opens its orchestrator's tab, or shows the run that exists. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { branchExists, listWorktrees, mainRootOf, managedDir, WORKTREES_DIR } from "../../worktree/git.ts";
import { newRun, type RunState } from "../core/state.ts";
import { loadState, readIntact, type RunDir, runDir, runRoot, runsRoot, saveState, slugOf, writeAtomic } from "../io/dir.ts";
import { branchRef, currentBranch, git, mainBranch, openIntegration } from "../io/git.ts";
import { shellOf } from "../io/launch.ts";
import { holds, type Owner } from "../io/lease.ts";
import { type Multiplexer, type Mux, tmuxTarget } from "../io/mux.ts";
import { openOrchestrator, REX_TAB } from "../io/orchestrator.ts";
import { roleEnv } from "../role.ts";
import { orchestratorText } from "./ask.ts";
import { bullets } from "./prompts.ts";

/** What the owner's session gathered from its conversation. */
export type HandOver = {
	spec: string; references: { path: string; about: string }[]; notes: string[]; language: string; base_branch?: string;
};
/** The session that calls `start_run`. */
export type Caller = {
	cwd: string; agent_dir: string; mux: Multiplexer; kind: Mux;
	model: string; thinking: string; trust: boolean; session_file: string | null;
	env: Record<string, string>; flags: string[];
};

/** Returns the text for the owner. Throws, with what to do, when no run can start. */
export async function startRun(hand: HandOver, caller: Caller): Promise<string> {
	const cwd = fs.realpathSync.native(caller.cwd);
	const main = mainCheckout(cwd);
	const slug = slugOf(hand.spec);
	const find = (what: string, given: string, is: (place: string) => boolean) =>
		findNamed(what, given, placesOf(given, cwd, main, slug), is);
	const found = find("spec", hand.spec, (place) => fs.statSync(place, { throwIfNoEntry: false })?.isFile() ?? false);
	const spec = inMain(found, main);

	const dir = runDir(runRoot(caller.agent_dir, main, slug));
	refuseOwnTab(dir, slug);
	const existing = loadState(dir);
	if (existing) return showRun(existing, spec, hand, dir, caller);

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
	await openTab(run, dir, caller).catch((e: Error) => {
		const failed = `The run ${slug} is prepared, but its tab did not open: ${e.message}\nCall start_run again to open it.`;
		throw new Error([failed, ...taken].join("\n"));
	});
	return [
		`Run \`${slug}\` has started.`,
		...whereIs(run, dir, caller.agent_dir),
		...taken,
		"",
		"Handed over:",
		...handedOver(run, references),
	].join("\n");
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

/** Opening the tab closes the old one of a run that nobody drives, and with it a caller that runs in there. */
function refuseOwnTab(dir: RunDir, slug: string): void {
	const driver = readIntact<Owner>(dir.owner);
	const tab = shellOf(dir.orchestrator);
	if ((driver && holds(driver)) || !tab || !runsUnder(tab.pid)) return;
	throw new Error(
		`This session runs in the orchestrator's tab of run ${slug}, which nobody drives now: opening it again would close ` +
			"this tab. Quit Pi here, or call start_run from a session in another tab.",
	);
}

/** This process is a child, or a later descendant, of `ancestor`. */
function runsUnder(ancestor: number): boolean {
	for (let pid = process.pid; pid > 1; pid = parentOf(pid)) if (pid === ancestor) return true;
	return false;
}

/** 0 when it cannot be found out. */
function parentOf(pid: number): number {
	try {
		return Number(execFileSync("ps", ["-o", "ppid=", "-p", `${pid}`], { stdio: "pipe" }).toString());
	} catch {
		return 0;
	}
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

async function openTab(run: RunState, dir: RunDir, caller: Caller) {
	const env = { ...caller.env, ...roleEnv({ role: "orchestrator", run: dir.root }) };
	return openOrchestrator(run, dir, { contract: orchestratorText(run, dir), env, flags: caller.flags }, caller.mux);
}

/** A run that exists keeps what it started with: nothing of this call's hand-over is taken. */
async function showRun(run: RunState, spec: string, hand: HandOver, dir: RunDir, caller: Caller): Promise<string> {
	if (run.spec !== spec) {
		throw new Error(`The run ${run.slug} is of another spec, ${run.spec}. Rename this one, so that the two have different names.`);
	}
	const { how } = await openTab(run, dir, caller);
	const requested = hand.base_branch?.trim() || "";
	return [
		`The run \`${run.slug}\` exists; its tab was ${how === "shown" ? "shown" : "reopened"}.`,
		...whereIs(run, dir, caller.agent_dir),
		...(run.ended ? [`It has ended. Its report: ${dir.report}`] : []),
		...(hand.notes.length || hand.references.length ? ["The notes and references of this call were not taken."] : []),
		...(requested && requested !== run.main_branch
			? [`The base branch \`${requested}\` of this call was not taken; this run keeps \`${run.main_branch}\`.`]
			: []),
	].join("\n");
}

function whereIs({ mux, slug }: RunState, dir: RunDir, agent_dir: string): string[] {
	const tab = mux === "tmux" ? `\`tmux attach -t '${tmuxTarget(slug)}'\`` : `Rex session \`${slug}\`, tab \`orchestrator\``;
	const where = [`Watch it: ${tab}`, `Run directory: ${dir.root}`];
	if (mux === "tmux") return where;
	// The rule is the owner's to write, and its two paths differ from computer to computer. Nobody checks that it is there.
	const rule = `your Rex configuration trusts \`${REX_TAB}\` for paths under \`${runsRoot(agent_dir)}\``;
	return [...where, `Rex restarts: the run goes on by itself when ${rule}. The rule is in the README, under "Rex restarts".`];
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
