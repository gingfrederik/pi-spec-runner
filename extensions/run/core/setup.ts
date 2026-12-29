/** The setup changes during a run: with the answer to a problem. */
import { lastRun, newCheck, problemWhenRed, verdict } from "./checks.ts";
import type { SetupPatch } from "./protocol.ts";
import type { Check, RunState, Time } from "./state.ts";

/** No field is given. */
export function isEmptyPatch(patch: SetupPatch | undefined): boolean {
	return Object.values(patch ?? {}).every((field) => field === undefined);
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
	if (!s.baseline) return;
	// These wait for a comparison with a result that goes. Nobody is asked for it any more, and without a problem they would wait for ever.
	const waiting = s.plans.filter((plan) => {
		const run = plan.status === "running" && lastRun(plan);
		return run && verdict(s, run).undecided.some((name) => changed.includes(name));
	});
	s.baseline.results = s.baseline.results.filter((r) => !changed.includes(r.check));
	for (const plan of waiting) problemWhenRed(s, plan, at);
}

/** Changes `checks`: the new one takes the place of the one with its name, or comes last. Says whether it differs from that one. */
function replace(checks: Check[], check: Check): boolean {
	const i = checks.findIndex((c) => c.name === check.name);
	const before = checks[i];
	checks[i < 0 ? checks.length : i] = check;
	// Both as `newCheck` makes them: their fields are in the same order.
	return !before || JSON.stringify(newCheck(before)) !== JSON.stringify(check);
}
