/** The setup changes during a run: with the answer to a problem, a note or a ruling. */
import { newCheck } from "./checks.ts";
import { openProblems } from "./problems.ts";
import type { EnvPatch, SetupPatch } from "./protocol.ts";
import type { Check, Problem, RunState, Setup, Time } from "./state.ts";

/** It has nothing to apply: no field is given, and an `env` or `checks` with nothing in it counts as left out. Empty `pi_flags` are a change: they clear the flags. */
export function isEmptyPatch({ env = {}, checks = [], ...rest }: SetupPatch = {}): boolean {
	return !Object.keys(env).length && !checks.length && Object.values(rest).every((field) => field === undefined);
}

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether a change of the setup by the owner's word ends this open problem: the work that it is about is done again with the
 * setup as it is then, and that is no try. patch: what differs from the setup (`whatChanges`).
 * - The problem of the baseline, while the run has no plan: any change discards the baseline.
 * - The problem of a plan's checks, when a check or a variable changes: nothing else reaches a check.
 * Not so the orchestrator's own answer with a `setup`: it says itself what happens to its problem.
 */
export function endsProblem(s: RunState, patch: SetupPatch, { kind }: Problem): boolean {
	if (isEmptyPatch(patch)) return false;
	if (kind === "baseline") return !s.plans.length;
	return kind === "checks" && !isEmptyPatch({ env: patch.env, checks: patch.checks });
}

/** What is done again for a problem that such a change ended. */
export const doneAgain = ({ kind, plan }: Problem) => (kind === "baseline" ? "the baseline runs" : `the checks of plan ${plan} run`);

/** What of the patch differs from the setup: a model also sends what it does not want to change. Empty when nothing does. */
export function whatChanges(setup: Setup, { install_command, env = {}, checks = [], max_lanes, pi_flags }: SetupPatch = {}): SetupPatch {
	const variables: EnvPatch = Object.fromEntries(
		Object.entries(env).filter(([name, value]) => (value === null ? name in setup.env : setup.env[name] !== value)),
	);
	const others = checks.filter((draft) => {
		const before = setup.checks.find((c) => c.name === draft.name);
		return !before || !equal(newCheck(before), newCheck(draft)); // both as `newCheck` makes them: their fields are in the same order
	});
	return {
		...(install_command !== undefined && install_command !== setup.install_command && { install_command }),
		...(Object.keys(variables).length > 0 && { env: variables }),
		...(others.length > 0 && { checks: others }),
		...(max_lanes !== undefined && max_lanes !== (setup.max_lanes ?? null) && { max_lanes }), // without a cap it is null, or left out
		...(pi_flags && !equal(pi_flags, setup.pi_flags) && { pi_flags }),
	};
}

/**
 * Changes `s`: applies what of the patch differs from the setup, records that, and takes away the baseline results that no
 * longer hold. A patch that changes nothing leaves all as it is. The patch was checked before.
 */
export function changeSetup(s: RunState, given: SetupPatch, by: { problem: string | null; why: string }, at: Time): void {
	const setup = s.setup!;
	const patch = whatChanges(setup, given);
	if (isEmptyPatch(patch)) return;
	const { install_command, env = {}, checks = [], max_lanes, pi_flags } = patch;
	if (install_command !== undefined) setup.install_command = install_command;
	if (max_lanes !== undefined) setup.max_lanes = max_lanes;
	if (pi_flags) setup.pi_flags = pi_flags;
	for (const [name, value] of Object.entries(env)) {
		if (value === null) delete setup.env[name];
		else setup.env[name] = value;
	}
	const was = checks.map(newCheck).flatMap((check) => replace(setup.checks, check));
	// An answer to one of them would be about results that no longer count. Not so the orchestrator's own answer, which brought this change.
	const ended = by.problem === null ? openProblems(s).filter((p) => endsProblem(s, patch, p)) : [];
	s.setup_changes.push({ at, ...by, patch, was, ...(ended.length > 0 && { ended: ended.map((p) => p.id) }) });

	for (const p of ended) p.resolution = { do: "again", why: `The setup changed, and ${doneAgain(p)} again with it: ${by.why}`, at };
	if (!s.plans.length) s.baseline = null;
	else if (s.baseline) s.baseline.results = s.baseline.results.filter((r) => !checks.some((c) => c.name === r.check));
}

/** Changes `checks`: the new one takes the place of the one with its name, or comes last. Returns the one that it replaced. */
function replace(checks: Check[], check: Check): Check[] {
	const i = checks.findIndex((c) => c.name === check.name);
	return i < 0 ? (checks.push(check), []) : checks.splice(i, 1, check);
}
