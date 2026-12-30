/** Runs the repo's checks and keeps their green results: the same content is not checked twice. */
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { Check, CheckResult, CommandCheck, Time } from "../core/state.ts";
import type { Shown } from "./activity.ts";
import { endLeftovers, runCommand } from "./command.ts";
import { readIntact, type RunDir, writeJson } from "./dir.ts";
import { touches, treeOf } from "./tree.ts";

export type Place = {
	dir: RunDir;
	worktree: string;
	env: Record<string, string>; // from laneEnv
	put_back: boolean; // undo what a command changes in a clean worktree; false where someone may be editing
	signal?: AbortSignal;
	shown?: Shown; // where the activity log hears of the commands
};
/** `verify/<key>.json`: a green result. */
type Stored = { check: string; command: string; tree: string; log: string; at: Time };

/** The checks without paths, and those whose paths the changes since `base` touch. */
export function touched<C extends Check>(checks: C[], worktree: string, base: string): C[] {
	return checks.filter(({ paths }) => !paths.length || touches(worktree, base, paths));
}

/** The touched checks, one after the other. Rejects when `signal` was aborted. */
export async function runChecks(checks: CommandCheck[], base: string, place: Place): Promise<CheckResult[]> {
	await endLeftovers(place.dir.verify, place.worktree, place.put_back);
	const results: CheckResult[] = [];
	for (const check of touched(checks, place.worktree, base)) {
		results.push(await runCheck(check, place));
	}
	return results;
}

/** Every check, each once, whatever its paths. */
export async function runBaseline(checks: CommandCheck[], place: Place): Promise<CheckResult[]> {
	const results: CheckResult[] = [];
	for (const check of checks) results.push(await runCheck(check, place));
	return results;
}

async function runCheck(check: CommandCheck, place: Place): Promise<CheckResult> {
	const { dir, worktree, env, put_back, signal, shown } = place;
	const tree = treeOf(worktree);
	const key = createHash("sha256").update(JSON.stringify([tree, check.command, Object.entries(env).sort()])).digest("hex").slice(0, 32);
	const file = path.join(dir.verify, `${key}.json`);
	const stored = tree && !check.fresh ? readIntact<Stored>(file) : null;
	if (stored) {
		shown?.activity.say(`${shown.at} ${check.name}`, `green before for the same content, not run again: log ${stored.log}`);
		return { check: check.name, command: check.command, ok: true, timed_out: false, ending: "exit 0", log: stored.log };
	}

	const log = path.join(dir.verify, `${key}-${randomUUID().slice(0, 8)}.log`); // a new one each time: two red logs get compared
	const run = await runCommand(check.command, {
		cwd: worktree, env, log, limit_min: check.timeout_min, put_back: put_back && tree !== null, signal,
		shown: shown && { ...shown, name: check.name },
	});
	// The content can have changed while the command ran, by a commit or where nothing is put back. An edit that was put back
	// goes unnoticed, also when it made the check green: git cannot tell it from what the command wrote.
	if (run.ok && tree && !check.fresh && treeOf(worktree) === tree) {
		writeJson(file, { check: check.name, command: check.command, tree, log, at: new Date().toISOString() } satisfies Stored);
	}
	return { check: check.name, command: check.command, ok: run.ok, timed_out: run.timed_out, ending: run.ending, log };
}
