/** Temporary folders and git repositories for the tests of `io/`. */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newRun, type RunState } from "../core/state.ts";
import type { Draft } from "../step/report.ts";

// The user's hooks and signing do not matter here.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";

export type T = { after(fn: () => void): void };

/** Its real path, because git prints real paths. */
export function makeTmp(t: T): string {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "run-io-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** The arguments for a tmux server of its own, which ends with the test. */
export function ownTmux(t: T): string[] {
	const args = ["-f", "/dev/null", "-S"];
	// Hooks run in this order: without its socket's folder the server could not be reached any more.
	t.after(() => void spawnSync("tmux", [...args, "kill-server"]));
	args.push(path.join(makeTmp(t), "s"));
	return args;
}

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString().trim();
}

export function write(root: string, files: Record<string, string>): void {
	for (const [name, text] of Object.entries(files)) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
}

/** Commits everything that is in the worktree, `files` included. */
export function commit(root: string, files: Record<string, string>, message = "change"): string {
	write(root, files);
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", message);
	return git(root, "rev-parse", "HEAD");
}

export function makeRepo(t: T): string {
	const repo = makeTmp(t);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.name", "t");
	git(repo, "config", "user.email", "t@t");
	commit(repo, { "a.txt": "a\n" }, "init");
	return repo;
}

export function aRun(main_checkout: string, x: Partial<RunState> = {}): RunState {
	return {
		...newRun({
			slug: "demo", spec: "/r/spec.md", references: [], notes: [], language: "en", owner_session: null, trust: true,
			main_checkout, main_branch: "main", integration_worktree: path.join(main_checkout, ".worktrees/demo"), base_commit: "c0",
			mux: "tmux", model: "a/b", thinking: "high", started: "2026-01-01T00:00:00Z",
		}),
		setup: { install_command: null, checks: [], env: {}, lane_env: [{}], pi_flags: [] },
		...x,
	};
}

/** What a step sends when all went well. */
export const aDraft = (x: Partial<Draft> = {}): Draft => ({
	status: "done", summary: "did it", commits: [], decisions: [], manual_checks: [], notes: "", ...x,
});
