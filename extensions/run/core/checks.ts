/** The checks of a run, and whether they let a plan go on. A command that was red before the run does not count against it. */
import { openDelivery } from "./after.ts";
import { planOf } from "./plans.ts";
import { addProblem, isHeld } from "./problems.ts";
import type { At, CheckDraft } from "./protocol.ts";
import type { Check, CheckResult, CheckRun, CommandCheck, Plan, PromptCheck, RunState, Setup, Step, Time } from "./state.ts";

export const isPrompt = (check: Check): check is PromptCheck => "prompt" in check;

export const allCommands = ({ checks }: Setup) => checks.filter((c): c is CommandCheck => !isPrompt(c));

/** every: also those that are only for the other place. */
export function commandsAt(setup: Setup, at: "plan" | "end", every = false): CommandCheck[] {
	return allCommands(setup).filter((c) => every || c.at.includes(at));
}

export function promptsAt({ checks }: Setup, at: "plan" | "end", every = false): PromptCheck[] {
	return checks.filter(isPrompt).filter((c) => every || c.at.includes(at));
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
 * refused. Runs up to the last red one that was done `again` are no tries, nor is a run of checks that the setup has replaced
 * since.
 */
export function mayCheckAgain(state: RunState, plan: Plan): boolean {
	const last = lastRun(plan)!;
	const same = plan.check_runs.filter((run) => run.stage === last.stage && run.after === last.after);
	// The last one is left out: nobody answered it with `again` yet. A prompt check that is red in it would bring new tries each
	// time, and with a command that commits each time the plan's other prompt checks would never get their turn.
	const red = same.slice(0, -1).findLastIndex((run) => verdict(state, run).failing.length > 0);
	return same.slice(red + 1).filter((run) => !replacedIn(state, run).length).length < MAX_RUNS;
}

/** The last one. */
export function runAt(s: RunState, at: At): CheckRun | null {
	if (typeof at === "number") return lastRun(planOf(s, at));
	return (at === "end" ? s.audits.at(-1) : openDelivery(s))?.checks ?? null;
}

/**
 * The checks of this run, by name, that the setup has as another command now: this run says nothing about these, as if they had
 * not run. While there is one, the checks run again before anything follows from the run. A result without a command counts.
 */
export function replacedIn({ setup }: RunState, run: CheckRun): string[] {
	const commandOf = (name: string) => setup && allCommands(setup).find((c) => c.name === name)?.command;
	return [
		...run.results.filter((r) => r.command !== undefined && r.command !== commandOf(r.check)).map((r) => r.check),
		...run.prompts.filter((name) => commandOf(name) !== undefined), // it was a prompt then
	];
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
 * also when the check was changed since and has no result in the baseline any more. None while a check was replaced: it is
 * compared when the checks have run again.
 * `missing`: a prompt check without a result, and a check that was replaced since.
 */
export function verdict(state: RunState, run: CheckRun): { green: boolean; failing: string[]; undecided: string[]; missing: string[] } {
	const replaced = replacedIn(state, run);
	const red = run.results.filter((r) => !r.ok && !replaced.includes(r.check));
	const named = (as: "failing" | "undecided") => red.filter((r) => judged(state, run, r) === as).map((r) => r.check);
	const failing = named("failing");
	const undecided = replaced.length ? [] : named("undecided");
	const missing = [...replaced, ...run.prompts.filter((name) => !hasResult(run, name) && !replaced.includes(name))];
	return { green: !failing.length && !undecided.length && !missing.length, failing, undecided, missing };
}

/** What a red result means, by the baseline, the comparison with it, and whether the checks could be done. */
function judged({ baseline }: RunState, run: CheckRun, { check, step }: CheckResult): "failing" | "undecided" | "as before" {
	if (run.not_done !== undefined) return "failing";
	const compared = run.compared.find((c) => c.check === check);
	if (compared) return compared.new_reason ? "failing" : "as before";
	return !step && baseline?.results.some((r) => r.check === check && !r.ok) ? "undecided" : "failing";
}

/** The failing results of this run, also of a check that was replaced since: for a text about what went wrong then. */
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
 * What is red. [] too while it is too early to say: the checks run again because one was replaced, something is left to
 * compare, or only prompt checks are red and others are left. Those run first, so that the reason names all that is red.
 */
export function redNow(state: RunState, run: CheckRun, steps: Step[]): string[] {
	if (replacedIn(state, run).length) return [];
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
