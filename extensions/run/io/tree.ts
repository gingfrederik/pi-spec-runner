/** What is in a worktree. */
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
 * first, and undoes nothing when it cannot.
 */
export function putBack(worktree: string, what: true | "staged", undoing: Undoing): void {
	// A git that was killed leaves its lock, and every later one would refuse to work.
	fs.rmSync(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index.lock"), { force: true });
	copyChanges(worktree, what, undoing);
	if (what === "staged") return void git(worktree, "reset", "-q", "--merge"); // also ends a merge
	git(worktree, "reset", "-q", "--hard");
	git(worktree, "clean", "-ffdq"); // twice "f": also a git repository that a command made
}

/** Copies the files that `putBack` undoes to `<logs>/undone/<name of the worktree>/<time>/<path in the worktree>`. */
function copyChanges(worktree: string, what: true | "staged", { logs, brings }: Undoing): void {
	const list = (...args: string[]) => runGit(["-C", worktree, ...args]).split("\0").filter(Boolean); // not `git`: the first entry can start with a blank
	// git has what a merge brought. Accepted: an edit of such a file, saved during a merge that then fails, has no copy.
	const brought = new Set(brings.flatMap((commit) => list("diff", "--name-only", "--no-renames", "-z", `HEAD...${commit}`)));
	const root = fs.realpathSync(worktree);
	const folder = path.join(logs, UNDONE, path.basename(worktree), new Date().toISOString().replaceAll(":", "-"));
	for (const entry of list("--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all")) {
		const [state, name] = [entry.slice(0, 2), entry.slice(3)];
		if ((what === "staged" && /^[ ?]/.test(state)) || brought.has(name)) continue; // only what is staged is undone then
		const [from, to] = [path.join(root, name), path.join(folder, name)];
		const stats = statsOf(from);
		if (!stats || !canCopy(stats)) continue; // git has a file that is gone
		// git leaves a submodule's content alone. But a repository that HEAD does not have goes, also when it is staged.
		if (stats.isDirectory() && !(what === true && /[?A]/.test(state))) continue;
		fs.mkdirSync(path.dirname(to), { recursive: true });
		if (stats.isSymbolicLink()) {
			fs.rmSync(to, { force: true }); // one that is out of the index and still there has two entries
			fs.symlinkSync(fs.readlinkSync(from), to); // `cpSync` throws when it leads nowhere
		} else {
			const filter = (file: string) => canCopy(fs.lstatSync(file));
			fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE, filter });
		}
	}
}

/** `cpSync` throws for a socket or a pipe, and a repository that a command made can have one. */
const canCopy = (stats: fs.Stats) => stats.isFile() || stats.isDirectory() || stats.isSymbolicLink();

/** What is at this path itself, not where a link leads that took the place of a folder on the way. Null when it is gone. */
function statsOf(file: string): fs.Stats | null {
	try {
		const parent = path.dirname(file);
		return fs.realpathSync(parent) === parent ? fs.lstatSync(file) : null;
	} catch (e) {
		if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code!)) return null; // ENOTDIR: a file took a folder's place
		throw e;
	}
}
