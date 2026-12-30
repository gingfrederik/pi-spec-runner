/** The checks of a run, and whether they let a plan go on. A command that was red before the run does not count against it. */
import { openDelivery } from "./after.ts";
import { planOf } from "./plans.ts";
import { addProblem, isHeld } from "./problems.ts";
import type { At, CheckDraft } from "./protocol.ts";
import type { Check, CheckResult, CheckRun, CommandCheck, Plan, PromptCheck, RunState, Setup, Step, Time } from "./state.ts";

export const isPrompt = (check: Check): check is PromptCheck => "prompt" in check;

type Checks = Pick<Setup, "checks">;

export const allCommands = ({ checks }: Checks) => checks.filter((c): c is CommandCheck => !isPrompt(c));

/** every: also those that are only for the other place. */
export function commandsAt(setup: Checks, at: "plan" | "end", every = false): CommandCheck[] {
	return allCommands(setup).filter((c) => every || c.at.includes(at));
}

export function promptsAt({ checks }: Checks, at: "plan" | "end", every = false): PromptCheck[] {
	return checks.filter(isPrompt).filter((c) => every || c.at.includes(at));
}

/**
 * The checks that a run of this stage is for, before their paths are looked at. At the start of a plan no prompt check: it has
 * no step yet that a session could follow. Before the merge into the target branch every command. every: of the end, see `Audit`.
 */
export function askedAt(setup: Checks, stage: CheckRun["stage"], every = false): { commands: CommandCheck[]; prompts: PromptCheck[] } {
	if (stage === "main") return { commands: allCommands(setup), prompts: promptsAt(setup, "plan") };
	if (stage === "end") return { commands: commandsAt(setup, "end", every), prompts: promptsAt(setup, "end", every) };
	return { commands: commandsAt(setup, "plan"), prompts: stage === "start" ? [] : promptsAt(setup, "plan") };
}

export function newCheck({ name, source, command, prompt, at = ["plan"], paths = [], fresh = false, timeout_min = 60 }: CheckDraft): Check {
	const asked = { name, source, at, paths };
	// Pi and the baseline look for a skill at the very start of a prompt.
	return prompt?.trim() ? { ...asked, prompt: prompt.trimStart() } : { ...asked, command: command ?? "", fresh, timeout_min };
}

export function lastRun(plan: Plan): CheckRun | null {
	return plan.check_runs.at(-1) ?? null;
}

/** Of the checks of a plan after one and the same step. */
const MAX_RUNS = 3;

/**
 * Whether the checks run again for a commit that came since. A command that commits brings one each time: then the merge is
 * refused. Runs up to the last red one that was done `again` are no tries, nor is a run of checks that the setup has got or
 * changed since.
 */
export function mayCheckAgain(state: RunState, plan: Plan): boolean {
	const last = lastRun(plan)!;
	const same = plan.check_runs.filter((run) => run.stage === last.stage && run.after === last.after);
	// The last one is left out: nobody answered it with `again` yet. A prompt check that is red in it would bring new tries each
	// time, and with a command that commits each time the plan's other prompt checks would never get their turn.
	const red = same.slice(0, -1).findLastIndex((run) => verdict(state, run).failing.length > 0);
	return same.slice(red + 1).filter((run) => !outdatedIn(state, run).length).length < MAX_RUNS;
}

/** The last one. */
export function runAt(s: RunState, at: At): CheckRun | null {
	if (typeof at === "number") return lastRun(planOf(s, at));
	return (at === "end" ? s.audits.at(-1) : openDelivery(s))?.checks ?? null;
}

/**
 * The checks, by name, that this run says nothing about, or no longer, as if they had not run. While there is one, the checks
 * run again before anything follows from the run.
 * - A command that the setup has replaced by another one or by a prompt, and a prompt that is a command now. A result without
 *   a command counts.
 * - A check that the setup got after the checks were begun, or whose command, prompt or paths it changed since, or that `at`
 *   brought to this stage since, unless the run has what the check asks for now: a result of its command, or, while its prompt
 *   is the same, its session among those that are due. Nor is it one when the host left it out for the paths that it still
 *   has: what was checked is what counts, so it would be left out again. With other paths only the host can tell, when the
 *   checks run.
 * - Every check that ran, when the variables (`env`) changed after the checks were begun: they ran with the ones before.
 * A check that only got another limit, `fresh` or source is none: what ran is what the setup has.
 */
export function outdatedIn(state: RunState, run: CheckRun): string[] {
	const { setup, audits, setup_changes } = state;
	if (!setup) return [];
	const commandOf = (name: string) => allCommands(setup).find((c) => c.name === name)?.command;
	const every = audits.find((a) => a.checks === run)?.every_check;
	const since = changedSince(state, run, every);
	const { commands, prompts } = askedAt(setup, run.stage, every);
	const ran = ({ name, command }: CommandCheck) => run.results.some((r) => r.check === name && r.command === command);
	const leftOut = ({ name, paths }: Check) => (run.left_out ?? []).some((out) => out.check === name && equal(out.paths, paths));
	const variables = setup_changes.slice(run.changes).some(({ patch }) => Object.keys(patch.env ?? {}).length > 0);
	return [...new Set([
		...run.results.filter((r) => r.command !== undefined && r.command !== commandOf(r.check)).map((r) => r.check),
		...run.prompts.filter((name) => commandOf(name) !== undefined), // it was a prompt then
		...commands.filter((c) => since.has(c.name) && !ran(c) && !leftOut(c)).map((c) => c.name),
		...prompts.filter((p) => since.has(p.name) && !leftOut(p) && (since.get(p.name) === "text" || !run.prompts.includes(p.name))).map((p) => p.name),
		...(variables ? [...run.results.filter((r) => r.command !== undefined).map((r) => r.check), ...run.prompts] : []),
	])];
}

/** What a check is: its command or its prompt. */
const textOf = (check: Check) => (isPrompt(check) ? { prompt: check.prompt } : { command: check.command });
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The checks that the setup got or changed after the checks of this run were begun, by name. "text": it is new, or has another
 * command or prompt. "place": only its paths changed, or its `at`, so that a run of this stage is for it now and was not before.
 * One whose limit, `fresh` or source changed is not among them, nor one whose `at` changed for another stage only.
 */
function changedSince({ setup_changes }: RunState, run: CheckRun, every?: boolean): Map<string, "text" | "place"> {
	const changed = new Map<string, "text" | "place">();
	const asked = (check: Check) => Object.values(askedAt({ checks: [check] }, run.stage, every)).some((checks) => checks.length > 0);
	for (const { patch, was } of setup_changes.slice(run.changes)) {
		for (const check of (patch.checks ?? []).map(newCheck)) {
			const before = was.find((c) => c.name === check.name);
			if (!before || !equal(textOf(before), textOf(check))) changed.set(check.name, "text");
			else if (((asked(check) && !asked(before)) || !equal(before.paths, check.paths)) && !changed.has(check.name)) changed.set(check.name, "place");
		}
	}
	return changed;
}

const hasResult = (run: CheckRun, name: string) => run.results.some((r) => r.check === name);

/**
 * The next prompt check of this run without a result. One that two sessions did not finish is left out; one that got a ruling
 * is no try. Not so before the merge of a plan: each such session is a problem there, and the orchestrator says how often.
 */
export function promptDue(run: CheckRun, steps: Step[]): string | null {
	const own = steps.slice(steps.findIndex((s) => s.name === run.after) + 1); // -1: all of them
	const unfinished = (name: string) => own.filter((s) => s.check === name && s.report && s.ruling === null).length;
	return run.prompts.find((name) => !hasResult(run, name) && (run.stage === "merge" || unfinished(name) < 2)) ?? null;
}

/**
 * `failing`: red, and green or unknown in the baseline, or red there for another reason. All that is red when the
 * checks could not be done: nothing is known then, and no log of a check is there to compare.
 * `undecided`: red here and in the baseline, and nobody compared the two yet. A comparison that was made stands for its run,
 * also when the check was changed since and has no result in the baseline any more. None while a check is outdated: it is
 * compared when the checks have run again.
 * `missing`: a prompt check without a result, and a check that is outdated (`outdatedIn`).
 */
export function verdict(state: RunState, run: CheckRun): { green: boolean; failing: string[]; undecided: string[]; missing: string[] } {
	const outdated = outdatedIn(state, run);
	const red = run.results.filter((r) => !r.ok && !outdated.includes(r.check));
	const named = (as: "failing" | "undecided") => red.filter((r) => judged(state, run, r) === as).map((r) => r.check);
	const failing = named("failing");
	const undecided = outdated.length ? [] : named("undecided");
	const missing = [...outdated, ...run.prompts.filter((name) => !hasResult(run, name) && !outdated.includes(name))];
	return { green: !failing.length && !undecided.length && !missing.length, failing, undecided, missing };
}

/** What a red result means, by the baseline, the comparison with it, and whether the checks could be done. */
function judged({ baseline }: RunState, run: CheckRun, { check, step }: CheckResult): "failing" | "undecided" | "as before" {
	if (run.not_done !== undefined) return "failing";
	const compared = run.compared.find((c) => c.check === check);
	if (compared) return compared.new_reason ? "failing" : "as before";
	return !step && baseline?.results.some((r) => r.check === check && !r.ok) ? "undecided" : "failing";
}

/** The failing results of this run, also of a check that is outdated by now: for a text about what went wrong then. */
export function failingThen(state: RunState, run: CheckRun): CheckResult[] {
	return run.results.filter((r) => !r.ok && judged(state, run, r) === "failing");
}

/** One line for each red result: what ran, and where its output is. */
export function redLines(setup: Setup, results: CheckResult[]): string[] {
	return results.filter((r) => !r.ok).map(({ check: name, step, ending, log, command = allCommands(setup).find((c) => c.name === name)?.command }) => {
		if (step) return `- \`${name}\`: its session \`${step}\` found what must not merge`;
		// A prompt check has no session when the checks could not be done. The log says why.
		return `- \`${name}\`${command === undefined ? "" : `: \`${command}\``}${ending && `, ${ending}`}, log \`${log}\``;
	});
}

/**
 * What is red. [] too while it is too early to say: the checks run again because one is outdated, something is left to
 * compare, or only prompt checks are red and others are left. Those run first, so that the reason names all that is red.
 */
export function redNow(state: RunState, run: CheckRun, steps: Step[]): string[] {
	if (outdatedIn(state, run).length) return [];
	const { failing, undecided } = verdict(state, run);
	const command = run.results.some((r) => !r.step && failing.includes(r.check));
	return !undecided.length && (command || promptDue(run, steps) === null) ? failing : [];
}

/**
 * Whether a plan begins although a check is red before its first step. A gap plan and feedback can be there to repair
 * just that. So can any plan after a refused merge into the main branch: that branch's commits stay in the integration
 * branch, and one of them can be what is red. The checks before its own merge hold it all the same.
 */
export function beginsRed({ deliveries }: RunState, { kind }: Plan): boolean {
	return kind !== "split" || deliveries.length > 0;
}

/** Changes `s`: red checks of a plan are a problem, and the orchestrator says what happens. */
export function problemWhenRed(s: RunState, plan: Plan, at: Time): void {
	const run = lastRun(plan);
	if (!run || isHeld(s, plan.n) || (run.stage === "start" && beginsRed(s, plan))) return;
	const red = redNow(s, run, plan.steps);
	if (!red.length) return;
	const not_done = run.not_done === undefined ? "" : `; the checks could not be done: ${run.not_done}`;
	const first = `red before its ${run.stage === "start" ? "first step" : "merge"}: ${red.join(", ")}${not_done}`;
	const lines = redLines(s.setup!, run.results.filter((r) => red.includes(r.check)));
	addProblem(s, { plan: plan.n, kind: "checks", step: null, what: [first, ...lines].join("\n") }, at);
}
