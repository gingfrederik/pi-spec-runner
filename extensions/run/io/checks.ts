/** Runs the repo's checks and keeps their green results: the same content is not checked twice. */
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { Check, CheckResult, CommandCheck, Time } from "../core/state.ts";
import { type CommandRun, endLeftovers, runCommand } from "./command.ts";
import { readIntact, type RunDir, writeJson } from "./dir.ts";
import { touches, treeOf } from "./tree.ts";

export type Place = {
	dir: RunDir;
	worktree: string;
	env: Record<string, string>; // from laneEnv
	put_back: boolean; // undo what a command changes in a clean worktree; false where someone may be editing
	signal?: AbortSignal;
};
/** `verify/<key>.json`: a green result. limit_min: the limit it kept. */
type Stored = { check: string; command: string; tree: string; log: string; limit_min: number; at: Time };

/** The checks without paths, and those whose paths the changes since `base` touch. */
export function touched<C extends Check>(checks: C[], worktree: string, base: string): C[] {
	return checks.filter(({ paths }) => !paths.length || touches(worktree, base, paths));
}

/** The touched checks, one after the other. Rejects when `signal` was aborted. */
export async function runChecks(checks: CommandCheck[], base: string, place: Place): Promise<CheckResult[]> {
	await endLeftovers(place.dir.verify, place.worktree, place.put_back);
	const results: CheckResult[] = [];
	for (const check of touched(checks, place.worktree, base)) {
		results.push({ ...(await runCheck(check, check.timeout_min, place)).result, limit_min: null });
	}
	return results;
}

/** Every check, whatever its paths. `reason`: a command cannot run at all, so nothing can be verified. */
export async function runBaseline(checks: CommandCheck[], place: Place): Promise<{ results: CheckResult[] } | { reason: string }> {
	const results: CheckResult[] = [];
	for (const check of checks) {
		let { result, run } = await runCheck(check, check.timeout_min, place);
		if (result.timed_out) ({ result, run } = await runCheck(check, 4 * check.timeout_min, place));
		if (run?.cannot_run) {
			return { reason: `the check ${check.name} cannot run (${run.ending}): ${check.command}\n${run.tail}\nlog: ${result.log}` };
		}
		results.push(result);
	}
	return { results };
}

/** run: null when a stored result was used. The result's limit_min: the limit, when the check's own was too short. */
async function runCheck(check: CommandCheck, limit_min: number, place: Place): Promise<{ result: CheckResult; run: CommandRun | null }> {
	const { dir, worktree, env, put_back, signal } = place;
	const longer = (limit: number) => (limit > check.timeout_min ? limit : null);
	const tree = treeOf(worktree);
	const key = createHash("sha256").update(JSON.stringify([tree, check.command, Object.entries(env).sort()])).digest("hex").slice(0, 32);
	const file = path.join(dir.verify, `${key}.json`);
	const stored = tree && !check.fresh ? readIntact<Stored>(file) : null;
	if (stored) return { result: { check: check.name, ok: true, timed_out: false, log: stored.log, limit_min: longer(stored.limit_min) }, run: null };

	const log = path.join(dir.verify, `${key}-${randomUUID().slice(0, 8)}.log`); // a new one each time: two red logs get compared
	const run = await runCommand(check.command, { cwd: worktree, env, log, limit_min, put_back: put_back && tree !== null, signal });
	// The content can have changed while the command ran, by a commit or where nothing is put back. An edit that was put back
	// goes unnoticed, also when it made the check green: git cannot tell it from what the command wrote.
	if (run.ok && tree && !check.fresh && treeOf(worktree) === tree) {
		writeJson(file, { check: check.name, command: check.command, tree, log, limit_min, at: new Date().toISOString() } satisfies Stored);
	}
	return { result: { check: check.name, ok: run.ok, timed_out: run.timed_out, log, limit_min: longer(limit_min) }, run };
}
