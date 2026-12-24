/** What is in a worktree. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "../../worktree/git.ts";

const git = (cwd: string, ...args: string[]) => runGit(["-C", cwd, ...args]).trim();

/** The tree hash of HEAD: the same content has the same one. Null when the worktree is not clean or not there. */
export function treeOf(worktree: string): string | null {
	try {
		if (git(worktree, "status", "--porcelain", "--untracked-files=normal")) return null;
		return git(worktree, "rev-parse", "HEAD^{tree}");
	} catch {
		return null;
	}
}

/**
 * The changes since the branch left `base` touch one of the paths, not committed ones included. A
 * path is a file, a folder or a pattern for either. One that git cannot read counts as touched, so
 * that its check runs and never stays out unnoticed.
 */
export function touches(worktree: string, base: string, paths: string[]): boolean {
	// git has no "!", no braces and no "@(a|b)": it would look for a file with that name. A path that starts
	// with ":" can leave files out, and says nothing about the others. Brackets alone are part of a name, but
	// next to a wildcard git reads the folder "[id]" as "i or d".
	if (paths.some((p) => /^[!:]|[{}|]|[?*+@!]\(|\[.*[?*]|[?*].*\[/.test(p))) return true;
	// Without `:(glob)` only `*.sql` matches files at the top, with it only `**/*.sql` does. A pattern has to
	// match a file's whole path: one for a folder misses what is in it, and with a final "/" everything.
	const names = paths.map((p) => p.replace(/\/+$/, ""));
	const specs = ["--", ...names.flatMap((p) => [p, `:(glob)${p}`, `${p}/*`, `:(glob)${p}/**`])];
	try {
		const from = git(worktree, "merge-base", base, "HEAD");
		if (git(worktree, "diff", "--name-only", from, ...specs)) return true;
		return git(worktree, "ls-files", "--others", "--exclude-standard", ...specs) !== "";
	} catch {
		return true;
	}
}

/**
 * What git makes of a merge of `commit` into HEAD: the tree, and the files in which the two conflict. Changes nothing.
 * Throws when git does not merge them at all.
 */
export function triedMerge(cwd: string, commit: string): { tree: string; conflicts: string[] } {
	const args = ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", "HEAD", commit];
	const { status, stdout, stderr, error } = spawnSync("git", ["-C", cwd, ...args], { maxBuffer: 64 << 20 });
	const [tree, ...conflicts] = status === 0 || status === 1 ? stdout.toString().split("\0").filter(Boolean) : [];
	if (!tree || (status === 1 && !conflicts.length)) throw new Error(stderr?.toString().trim() || error?.message || "git merge-tree failed");
	return { tree, conflicts };
}

/**
 * What is undone of a command's changes. true: all of them, in a clean worktree. "staged": what it
 * staged, in a worktree with someone's changes, but none of them staged. false: nothing.
 */
export type PutBack = boolean | "staged";

/** logs: the folder of the logs, which gets the copies. brings: the commits that the command merges. */
type Undoing = { logs: string; brings: string[] };

const UNDONE = "undone";
/** `<logs>/undone/<name of the worktree>`: the folders with copies, one for each worktree in which something was undone. */
export function undoneIn(logs: string): string[] {
	const root = path.join(logs, UNDONE);
	if (!fs.existsSync(root)) return [];
	return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => path.join(root, name));
}

/**
 * Undoes changes that are not committed. Ignored files stay. To be called when the command that made them has ended.
 * Somebody else can have made some of them meanwhile, and git cannot tell whose they are: so it copies every file
 * first, to `<logs>/undone/<name of the worktree>/<time>/<path in the worktree>`, and stops when it cannot.
 */
export function putBack(worktree: string, what: true | "staged", { logs, brings }: Undoing): void {
	// A git that was killed leaves its lock, and every later one would refuse to work.
	fs.rmSync(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index.lock"), { force: true });
	const folder = path.join(logs, UNDONE, path.basename(worktree), new Date().toISOString().replaceAll(":", "-"));
	// git has what a merge brought. Accepted: an edit of such a file, saved during a merge that then fails, has no copy.
	const brought = new Set(brings.flatMap((commit) => broughtBy(worktree, commit)));
	const untracked = copyChanges(worktree, what, brought, folder);
	const undo = (...args: string[]) => git(worktree, "-c", "submodule.recurse=false", ...args); // else git resets what is in submodules, too
	if (what === "staged") {
		// Both end a merge. Only `--abort` brings back what git had put aside for one, and it knows of none while a hook runs before the commit.
		return void (hasMerge(worktree) ? undo("merge", "--abort") : undo("reset", "-q", "--merge"));
	}
	undo("reset", "-q", "--hard");
	copyChanges(worktree, what, brought, folder); // the old .gitignore is back: what only the changed one ignored goes now, too
	git(worktree, "clean", "-ffdq"); // twice "f": also a git repository that a command made
	dropCopies(worktree, untracked, folder);
}

/** A merge is not finished there. */
export function hasMerge(worktree: string): boolean {
	return fs.existsSync(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"));
}

/**
 * The files that a merge of the commit changes, by the names that they get in the worktree. None after the merge.
 * With the conflicts: where git keeps our version of a file, it does not differ from HEAD.
 */
function broughtBy(worktree: string, commit: string): string[] {
	try {
		const { tree, conflicts } = triedMerge(worktree, commit);
		return [...conflicts, ...entries(worktree, "diff", "--name-only", "--no-renames", "-z", "HEAD", tree)];
	} catch {
		return []; // git does not merge the two, so nothing came from there
	}
}

/** git's list with `-z`. Not by `git`, which trims: an entry can start with a blank. */
const entries = (cwd: string, ...args: string[]) => runGit(["-C", cwd, ...args]).split("\0").filter(Boolean);

/** Copies the files that `putBack` is about to undo, but those which have a copy in the folder already. Returns the untracked ones that it copied. */
function copyChanges(worktree: string, what: true | "staged", brought: Set<string>, folder: string): string[] {
	const untracked: string[] = [];
	for (const entry of entries(worktree, "--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all")) {
		const state = entry.slice(0, 2);
		if (what === "staged" && /^[ ?]/.test(state)) continue; // only what is staged is undone then
		const name = inPlaceOf(worktree, entry.slice(3));
		if (name === null || brought.has(name)) continue; // git has a file that is gone
		const [from, to] = [path.join(worktree, name), path.join(folder, name)];
		const stats = fs.lstatSync(from);
		if (!canCopy(stats)) continue;
		// `putBack` leaves a submodule's content alone. But a folder in the place of a file (T, D) goes with everything in it, and
		// `clean` removes a repository that HEAD does not have, also when it is staged.
		if (stats.isDirectory() && !(what === true ? /[?ATD]/ : /[TD]/).test(state)) continue;
		if (fs.lstatSync(to, { throwIfNoEntry: false })) continue;
		fs.mkdirSync(path.dirname(to), { recursive: true });
		if (stats.isSymbolicLink()) {
			fs.symlinkSync(fs.readlinkSync(from), to); // `cpSync` throws when it leads nowhere
		} else {
			const filter = (file: string) => canCopy(fs.lstatSync(file));
			fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE, filter });
		}
		if (state === "??") untracked.push(name);
	}
	return untracked;
}

/**
 * Removes the copies of files that nothing has undone: only a changed .gitignore did not ignore them, and with the old one
 * back `clean` left them. Not where HEAD has something at that path: this took the file's place.
 */
function dropCopies(worktree: string, untracked: string[], folder: string): void {
	const there = untracked.filter((name) => fs.lstatSync(path.join(worktree, name), { throwIfNoEntry: false }));
	if (!there.length) return; // git's list can be long
	const ignored = new Set(entries(worktree, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"));
	const own = path.dirname(folder); // the worktree's: `undoneIn` takes it for a sign that something was undone
	for (const name of there.filter((name) => ignored.has(name))) {
		const copy = path.join(folder, name);
		fs.rmSync(copy, { recursive: true });
		for (let up = path.dirname(copy); up.startsWith(own) && !fs.readdirSync(up).length; up = path.dirname(up)) fs.rmdirSync(up);
	}
}

/** `cpSync` throws for a socket or a pipe, and a repository that a command made can have one. */
const canCopy = (stats: fs.Stats) => stats.isFile() || stats.isDirectory() || stats.isSymbolicLink();

/**
 * The path at which something is now, in the place of this one from git's list: the same, or that of a file or a link which
 * took the place of a folder on the way. git does not name that one when it is ignored. Null when there is nothing.
 */
function inPlaceOf(worktree: string, name: string): string | null {
	const parts = name.split("/");
	for (let n = 1; n <= parts.length; n++) {
		const at = parts.slice(0, n).join("/");
		const stats = fs.lstatSync(path.join(worktree, at), { throwIfNoEntry: false });
		if (!stats) return null;
		if (!stats.isDirectory()) return at;
	}
	return name;
}
