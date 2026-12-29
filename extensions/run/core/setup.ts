/** The setup changes during a run: with the answer to a problem, a note or a ruling. */
import { newCheck } from "./checks.ts";
import type { SetupPatch } from "./protocol.ts";
import type { Check, RunState, Time } from "./state.ts";

/** It has nothing to apply: no field is given, and an `env` or `checks` with nothing in it counts as left out. Empty `pi_flags` are a change: they clear the flags. */
export function isEmptyPatch({ env = {}, checks = [], ...rest }: SetupPatch = {}): boolean {
	return !Object.keys(env).length && !checks.length && Object.values(rest).every((field) => field === undefined);
}

/** Changes `s`: applies the patch, records it, and takes away the baseline results that no longer hold. The patch was checked before. */
export function changeSetup(s: RunState, patch: SetupPatch, by: { problem: string | null; why: string }, at: Time): void {
	if (isEmptyPatch(patch)) return;
	const setup = s.setup!;
	const { install_command, env = {}, checks = [], max_lanes, pi_flags } = patch;
	if (install_command !== undefined) setup.install_command = install_command;
	if (max_lanes !== undefined) setup.max_lanes = max_lanes;
	if (pi_flags) setup.pi_flags = pi_flags;
	for (const [name, value] of Object.entries(env)) {
		if (value === null) delete setup.env[name];
		else setup.env[name] = value;
	}
	const changed = checks.map(newCheck).filter((check) => replace(setup.checks, check)).map((check) => check.name);
	s.setup_changes.push({ at, ...by, patch });

	if (!s.plans.length) s.baseline = null;
	else if (s.baseline) s.baseline.results = s.baseline.results.filter((r) => !changed.includes(r.check));
}

/** Changes `checks`: the new one takes the place of the one with its name, or comes last. Says whether it differs from that one. */
function replace(checks: Check[], check: Check): boolean {
	const i = checks.findIndex((c) => c.name === check.name);
	const before = checks[i];
	checks[i < 0 ? checks.length : i] = check;
	// Both as `newCheck` makes them: their fields are in the same order.
	return !before || JSON.stringify(newCheck(before)) !== JSON.stringify(check);
}
