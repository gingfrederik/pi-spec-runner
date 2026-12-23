/** What is in a worktree. */
import fs from "node:fs";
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

/** Undoes changes that are not committed. Ignored files stay. To be called when the command that made them has ended. */
export function putBack(worktree: string, what: true | "staged"): void {
	// A git that was killed leaves its lock, and every later one would refuse to work.
	fs.rmSync(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index.lock"), { force: true });
	if (what === "staged") return void git(worktree, "reset", "-q", "--merge"); // also ends a merge
	git(worktree, "reset", "-q", "--hard");
	git(worktree, "clean", "-ffdq"); // twice "f": also a git repository that a command made
}
