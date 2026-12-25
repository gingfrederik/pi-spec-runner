/** Temporary folders and git repositories for the tests of `io/`. */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newPlan } from "../core/plans.ts";
import { type Audit, type Finding, newRun, type Plan, type RunState, type Setup, type Step, type StepKind } from "../core/state.ts";
import { type RunDir, runDir, saveState } from "../io/dir.ts";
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

/** Closes a test's own Rex session when it has no tab left. tmux does that by itself. */
export function endRex(label: string): void {
	const rex = (...args: string[]) => execFileSync("rex", args, { stdio: "pipe" }).toString();
	const own = JSON.parse(rex("ls", "--json")).sessions.find((s: { label: string }) => s.label === label);
	if (!own) return;
	const { windows } = JSON.parse(rex("window", "ls", "-s", own.session_id, "--json"));
	// Only a list that is there and empty: any other answer is not "no tab left".
	if (Array.isArray(windows) && !windows.length) rex("kill", own.session_id);
}

/** Waits until `ok` holds, and looks every 10 ms. Throws after `limit_ms`. */
export async function until(ok: () => boolean | Promise<boolean>, what: string, limit_ms = 20_000): Promise<void> {
	for (const end = Date.now() + limit_ms; !(await ok()); ) {
		if (Date.now() > end) throw new Error(`never happened: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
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

/** The copies of what the run undid in this worktree: each path with its text, or where the link leads. */
export function undone({ verify }: RunDir, worktree: string): Record<string, string> {
	const root = path.join(verify, "undone", path.basename(worktree));
	const found = fs.existsSync(root) ? fs.readdirSync(root, { recursive: true, withFileTypes: true }) : [];
	const files = found.filter((f) => !f.isDirectory() && fs.realpathSync(f.parentPath) === f.parentPath); // node lists what is behind a link, too
	return Object.fromEntries(files.map((f) => {
		const file = path.join(f.parentPath, f.name);
		const [, ...own] = path.relative(root, file).split(path.sep); // without the folder for the time
		return [own.join("/"), f.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file, "utf8")];
	}));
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
			main_checkout, main_branch: "main", integration_worktree: path.join(main_checkout, ".worktrees/demo"), base_commit: x.base_commit ?? "c0",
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

export const SPEC = "# Spec\n\nStop and report when the price is over 200 dollars.\n";

/**
 * A run with one step under way: a step of plan 1 on its branch demo-1-a, or an audit on the
 * integration branch demo. Either works in `repo` itself, and its branch has one commit since the start.
 */
export function makeStep(
	t: T,
	kind: StepKind,
	{ findings = [], setup, lane = 0 }: { findings?: Finding[]; setup?: Partial<Setup>; lane?: number } = {},
): { repo: string; dir: RunDir; name: string; commit: string; run: RunState } {
	const repo = makeRepo(t);
	const base_commit = git(repo, "rev-parse", "HEAD");
	git(repo, "switch", "-q", "-c", "demo");
	if (kind !== "audit") git(repo, "switch", "-q", "-c", "demo-1-a");
	const own = commit(repo, { "own.txt": "x" });

	const name = kind === "audit" ? "audit1" : `p1-${kind}`;
	const round = ["review", "fix", "check", "audit"].includes(kind) ? 1 : null;
	const step: Step = {
		name, kind, round, check: kind === "check" ? "look" : null, session_id: "s1", handle: null, started: "2026-01-01T00:00:00Z", opened: "2026-01-01T00:00:00Z",
		ended: null, launch_failures: 0, reopened: 0, report: null, ruling: null,
	};
	const plan: Plan = {
		...newPlan(1, "split", { slug: "a", scope: "a", depends_on: [], paths: [], stop_point: null }),
		status: "running", lane, branch: "demo-1-a", worktree: repo, findings, steps: [step],
	};
	const audit: Audit = {
		g: 1, commit: own, steps: [step], file: null, gaps: null, checks: null, closed: false, gap_plan: null, incomplete: false, checked_stops: [],
	};
	const plain = aRun(repo, { integration_worktree: repo, base_commit, head: base_commit });
	const run: RunState = { ...plain, setup: { ...plain.setup!, ...setup }, ...(kind === "audit" ? { audits: [audit] } : { plans: [plan] }) };

	const dir = runDir(path.join(makeTmp(t), "run"));
	saveState(dir, run);
	write(dir.root, { "spec.md": SPEC });
	return { repo, dir, name, commit: own, run };
}
