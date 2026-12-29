/** What is wrong with the model's answer to a decision. `apply` relies on this and does not check again. */
import { changed, newPlan } from "./plans.ts";
import { choiceItems, ownerItems } from "./outcome.ts";
import { allowed, MAX_TRIES, problemOf, triedFor, tries } from "./problems.ts";
import type { Answer, CheckDraft, Decision, PlanChange, PlanDraft, SetupPatch } from "./protocol.ts";
import { isEnglish, LABELS } from "./report.ts";
import { isEmptyPatch } from "./setup.ts";
import { allowsParallel, hasLaneSlots, type Plan, type Problem, type Resolve, type RunState, type Setup } from "./state.ts";
import { inSpec } from "./stop.ts";

/** The report's first 10 lines say the outcome and what to look at first; these are the model's share. */
const MAX_OPENING_LINES = 5;

const blank = (text: string) => !text.trim();

/** Absolute, a pattern, or with an empty, `.` or `..` part: `nextPlan` compares plain paths, and this would overlap nothing. */
const notPlain = (path: string) => path !== path.trim() || /^\/|\/\/|[*?{]|(^|\/)\.\.(\/|$)|\/\.(\/|$)/.test(path);

/** One string per problem, each says what to change; [] when the answer can be applied. */
export function answerProblems(state: RunState, decision: Decision, answer: Answer, spec: string): string[] {
	if (answer.kind !== decision.kind) return [`The open decision is ${decision.kind}, not ${answer.kind}.`];
	switch (answer.kind) {
		case "setup":
			return setupProblems(answer.setup);
		case "split":
			return splitProblems(state, answer.plans, spec);
		case "revise":
			return reviseProblems(state, answer.changes, spec);
		case "answer":
			return blank(answer.text) ? ["The answer is empty: tell the step what to do."] : [];
		case "compare":
			return blank(answer.why) ? ["why is empty: say what the two logs show."] : [];
		case "stop_check":
			return blank(answer.evidence) ? ["evidence is empty: say what shows whether the stop point is met."] : [];
		case "problem":
			return resolveProblems(state, problemOf(state, (decision as Extract<Decision, { kind: "problem" }>).id)!, answer);
		case "finish":
			return [
				...openingProblems(answer.opening),
				...labelProblems(state.language, answer.labels),
				...taskProblems(state, answer),
				...choiceProblems(state, answer),
			];
	}
}

/** What is wrong with the answer to an open problem. */
function resolveProblems(state: RunState, problem: Problem, { do: what, why, note = "", instructions = "", setup }: Extract<Answer, { kind: "problem" }>): string[] {
	const takes = allowed(state, problem);
	const problems = blank(why) ? ["why is empty: say what the answer rests on. The owner reads it in the report."] : [];
	if (!takes.includes(what)) {
		const left = takes.map((answer) => `\`${answer}\``).join(", ");
		const spent = (what === "again" || what === "repair") && tries(state, problem) >= MAX_TRIES;
		const reason = spent
			? `\`again\` and \`repair\` were taken ${MAX_TRIES} times for ${triedFor(problem)}`
			: `\`${what}\` is not for this problem`;
		return [...problems, `${reason}: answer ${left}.`];
	}
	if (what === "repair" && blank(instructions))
		problems.push("instructions is empty: say what the repair step has to do. It does not see your session.");
	return [
		...problems,
		...unreadProblems(problem, what, takes.includes("repair"), { note, instructions }),
		...(setup && !isEmptyPatch(setup) ? patchProblems(state, what, takes.includes("again"), setup) : []),
	];
}

/** Only work that is done again sees the change. With another answer it would look applied, and nothing would run with it. */
function patchProblems(state: RunState, what: Resolve, mayAgain: boolean, setup: SetupPatch): string[] {
	if (what === "again" || what === "repair") return setupPatchProblems(state, setup);
	const instead = mayAgain ? ", or answer `again`" : "";
	return [`setup is not applied with \`${what}\`: it changes the setup before the failed work is done again. Leave it out${instead}.`];
}

/**
 * What the answer gives and nothing would read. Taken in silence, it looks applied: the same work fails again, and a try is spent.
 * Only the step that is done again reads `note`, and only the step of a repair reads `instructions`.
 */
function unreadProblems({ kind }: Problem, what: Resolve, mayRepair: boolean, { note, instructions }: { note: string; instructions: string }): string[] {
	const problems: string[] = [];
	const redone = what === "again" || what === "repair";
	if (!blank(note) && kind !== "step") {
		const instead = what === "repair" ? ", and say it in `instructions`" : mayRepair && redone ? ", or answer `repair` and say it in `instructions`" : "";
		const bySetup = redone ? " What a command or a check needs, change with `setup`." : "";
		problems.push(`note is not read for this problem: it goes into the prompt of a step that is done again, and no step failed here. Leave it out${instead}.${bySetup}`);
	} else if (!blank(note) && !redone)
		problems.push(`note is not read with \`${what}\`: it goes into the prompt of the step that is done again. Leave it out.`);
	if (!blank(instructions) && what !== "repair") {
		const instead = mayRepair && redone ? ", or answer `repair`" : "";
		problems.push(`instructions is not read with \`${what}\`: only the step of a \`repair\` gets it. Leave it out${instead}.`);
	}
	return problems;
}

/** What is wrong with what the owner said during the run, as `noted` would record it. */
export function noteProblems(
	state: RunState,
	{ notes, changes, setup }: { notes: string[]; changes: PlanChange[]; setup?: SetupPatch },
	spec: string,
): string[] {
	const unchanged = isEmptyPatch(setup);
	if (!notes.length && !changes.length && unchanged)
		return ["There is nothing to record: give a note, a change of a plan, or a change of the setup."];
	return [
		...(notes.some(blank) ? ["A note is empty: write what the owner said, or leave it out."] : []),
		...(!unchanged && notes.every(blank) ? ["A change of the setup needs its reason: say in a note what the owner decided."] : []),
		...setupPatchProblems(state, setup),
		...reviseProblems(state, changes, spec),
	];
}

function envNameProblems(names: string[]): string[] {
	return names
		.filter((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
		.map((name) => `The variable name "${name}" cannot be exported: use letters, digits and _, and no digit first.`);
}

function openingProblems(opening: string): string[] {
	if (blank(opening)) return ["opening is empty: write the first lines of the report."];
	return opening.trim().split("\n").length > MAX_OPENING_LINES
		? [`opening is too long: write at most ${MAX_OPENING_LINES} lines.`]
		: [];
}

/** The report's own words are in its language too, or half of it stays English. */
function labelProblems(language: string, labels: Record<string, string> = {}): string[] {
	const missing = isEnglish(language) ? [] : LABELS.filter((label) => !labels[label]?.trim());
	if (!missing.length) return [];
	const words = missing.map((label) => JSON.stringify(label)).join(", ");
	return [`labels lacks these words: give each of them in ${language}, with the English word as its key: ${words}.`];
}

/** Each of the owner's items has to be in one task, or among those that are none, with a reason. */
function taskProblems(state: RunState, { owner_tasks = [], no_tasks = [] }: Extract<Answer, { kind: "finish" }>): string[] {
	const items = ownerItems(state).map((_, i) => i + 1);
	const named = [...owner_tasks.flatMap(({ from }) => from), ...no_tasks.map(({ item }) => item)];
	const missing = items.filter((n) => !named.includes(n));
	const unknown = [...new Set(named.filter((n) => !items.includes(n)))];
	const twice = items.filter((n) => named.filter((m) => m === n).length > 1);
	const range = items.length ? `they go from 1 to ${items.length}.` : "the steps left nothing to the owner. Leave out `owner_tasks` and `no_tasks`.";
	return [
		...owner_tasks.filter(({ text, from }) => blank(text) && from.length).map(({ from }) => `The owner task for ${from.join(", ")} has no text: say what the owner has to do.`),
		...owner_tasks.filter(({ from }) => !from.length).map(({ text }) => `The owner task ${JSON.stringify(text)} names no item: give in \`from\` the numbers that it stands for, or leave it out.`),
		...no_tasks.filter(({ why }) => blank(why)).map(({ item }) => `Item ${item} in no_tasks has no reason: say in \`why\` why the owner has nothing to do.`),
		...(missing.length ? [`Not accounted for: ${missing.join(", ")}. Put each into the \`from\` of an owner task, or into \`no_tasks\` with the reason.`] : []),
		...(unknown.length ? [`There is no item ${unknown.join(", ")}: ${range}`] : []),
		...(twice.length ? [`Named more than once: ${twice.join(", ")}. Each number belongs in one place.`] : []),
	];
}

/** Curated key choices must reference recorded choice items, and be given when any were recorded. */
function choiceProblems(state: RunState, { key_choices }: Extract<Answer, { kind: "finish" }>): string[] {
	const count = choiceItems(state).length;
	if (!count) {
		return key_choices?.length ? ["There are no recorded choices: leave out `key_choices` or give `[]`."] : [];
	}
	if (key_choices === undefined) {
		return ["key_choices is missing: list the choices that matter to the owner, or give [] when none do."];
	}
	const unknown = [...new Set(key_choices.flatMap(({ from }) => from).filter((n) => !Number.isInteger(n) || n < 1 || n > count))];
	return [
		...key_choices.filter(({ choice }) => blank(choice)).map(() => "A key choice has no text: say what was decided."),
		...key_choices
			.filter(({ choice, reason }) => !blank(choice) && blank(reason))
			.map(({ choice }) => `The key choice ${JSON.stringify(choice)} has no reason: say why in one short line.`),
		...key_choices
			.filter(({ choice, from }) => !blank(choice) && !from.length)
			.map(({ choice }) => `The key choice ${JSON.stringify(choice)} names no item: give in \`from\` the numbers that it stands for.`),
		...(unknown.length ? [`There is no choice item ${unknown.join(", ")}: they go from 1 to ${count}.`] : []),
	];
}

/** What is wrong with a change of the setup; [] when it can be applied, or when it changes nothing. */
export function setupPatchProblems(state: RunState, patch: SetupPatch = {}): string[] {
	if (isEmptyPatch(patch)) return [];
	if (!state.setup) return ["There is no setup yet that could change. Leave `setup` out: the answer to the decision `setup` settles it."];
	const { env = {}, checks = [], max_lanes } = patch;
	// Its result would be of the setup before, and pass for one of the setup after.
	const running = state.doing.some(({ work }) => work.do === "baseline");
	return [
		...(running ? ["The baseline runs with the setup as it was. Send the change again when it has ended."] : []),
		...checkProblems(checks),
		...maxLanesProblems(max_lanes, state.setup.lane_env),
		...envNameProblems(Object.keys(env)),
	];
}

function setupProblems({ checks, env, lane_env, max_lanes }: Pick<Setup, "env" | "lane_env" | "max_lanes"> & { checks: CheckDraft[] }): string[] {
	const noLane = "lane_env needs one object per lane, at least one (use [{}] when lanes need no extra variables).";
	return [
		...checkProblems(checks),
		...(lane_env.length < 1 ? [noLane] : []),
		...maxLanesProblems(max_lanes, lane_env),
		...envNameProblems([env, ...lane_env].flatMap(Object.keys)),
	];
}

function checkProblems(checks: CheckDraft[]): string[] {
	const problems: string[] = [];
	if (new Set(checks.map((c) => c.name)).size < checks.length) problems.push("Check names must be unique.");
	for (const { name, source, command = "", prompt = "", at, timeout_min } of checks) {
		if (blank(name)) problems.push("A check has no name.");
		if (blank(command) && blank(prompt)) problems.push(`Check ${name} has no command and no prompt: give it one of them.`);
		if (!blank(command) && !blank(prompt)) problems.push(`Check ${name} has a command and a prompt: give it only one of them.`);
		if (at && !at.length) problems.push(`The at of check ${name} is empty: say plan, end or both, or leave it out.`);
		if (blank(source)) problems.push(`Check ${name} has no source: name the file that asks for it, and drop a check no file asks for.`);
		if (!blank(command) && timeout_min !== undefined && !(timeout_min > 0)) problems.push(`Check ${name} needs a timeout of more than 0 minutes.`);
	}
	return problems;
}

function maxLanesProblems(max_lanes: Setup["max_lanes"], lane_env: Setup["lane_env"]): string[] {
	if (max_lanes === undefined || max_lanes === null) return [];
	if (!Number.isInteger(max_lanes) || max_lanes < 1) return ["max_lanes must be a positive integer, or null for unlimited."];
	return hasLaneSlots(lane_env) && max_lanes > lane_env.length
		? [`max_lanes (${max_lanes}) cannot exceed the number of lane_env entries (${lane_env.length}).`]
		: [];
}

function splitProblems(state: RunState, drafts: PlanDraft[], spec: string): string[] {
	if (!drafts.length) return ["The split needs at least one plan."];
	const plans = drafts.map((draft, i) => newPlan(i + 1, "split", draft));
	const problems: string[] = [];
	for (const { n, slug } of plans) {
		if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug))
			problems.push(`The slug of plan ${n} becomes a branch name: use lowercase words joined by dashes.`);
		if (plans.some((p) => p.n < n && p.slug === slug)) problems.push(`Plan ${n} needs its own slug: ${slug} is taken.`);
	}
	return [...problems, ...planProblems(state, plans, plans, spec)];
}

function reviseProblems(state: RunState, changes: PlanChange[], spec: string): string[] {
	const problems: string[] = [];
	for (const { n } of changes) {
		const plan = state.plans.find((p) => p.n === n);
		if (!plan) problems.push(`plan ${n} is unknown.`);
		else if (plan.status !== "pending") problems.push(`plan ${n} is ${plan.status}: only a pending plan can change.`);
	}
	if (problems.length) return problems;
	const plans = state.plans.map((plan) => changes.filter((c) => c.n === plan.n).reduce(changed, plan));
	const isTouched = ({ n }: Plan) => changes.some((c) => c.n === n);
	const kept = (words: string) => plans.some((p) => p.status === "pending" && p.stop_point !== null && inSpec(words, p.stop_point));
	for (const { n, stop_point } of state.plans.filter(isTouched))
		if (stop_point !== null && !kept(stop_point))
			problems.push(`The stop point of plan ${n} would be lost: keep it, or give all of its words to another pending plan.`);
	return [...problems, ...planProblems(state, plans.filter(isTouched), plans, spec)];
}

/** The paths of a plan matter when another one can run beside it. */
export function pathProblems(state: RunState, paths: string[], of = ""): string[] {
	return (allowsParallel(state) ? paths.filter(notPlain) : []).map(
		(path) => `The path "${path}"${of} cannot be compared with other plans' paths: name a file or directory, relative to the repo's root.`,
	);
}

/** What is wrong with `plans`, some or all of the plans in `all`. */
function planProblems(state: RunState, plans: Plan[], all: Plan[], spec: string): string[] {
	const problems: string[] = [];
	const parallel = allowsParallel(state);
	for (const { n, scope, depends_on, paths, stop_point } of plans) {
		if (blank(scope)) problems.push(`Plan ${n} has no scope.`);
		if (parallel && !paths.length)
			problems.push(`Plan ${n} needs paths, because this run allows parallel lanes: name what it writes, "." when unsure.`);
		problems.push(...pathProblems(state, paths, ` of plan ${n}`));
		if (stop_point !== null && !inSpec(stop_point, spec))
			problems.push(`The stop point of plan ${n} is not in the spec, or too short to tell: quote the spec's whole sentence, and add the words next to it when it is short. Use null only for a plan without a stop point.`);
		for (const m of depends_on) {
			const other = all.find((p) => p.n === m);
			if (!other) problems.push(`Plan ${n} depends on plan ${m}, which does not exist.`);
			else if (other.status === "blocked" || other.status === "skipped")
				problems.push(`Plan ${n} depends on plan ${m}, which is ${other.status} and will never merge.`);
		}
	}
	const circle = all.filter((p) => waitsFor(p, all).has(p.n)).map((p) => p.n);
	if (circle.length) problems.push(`The plans ${circle.join(", ")} wait for each other: change their depends_on.`);
	return problems;
}

/** The numbers of every plan that has to merge before this one can start. */
function waitsFor(plan: Plan, all: Plan[]): Set<number> {
	const found = new Set(plan.depends_on);
	for (const n of found) for (const m of all.find((p) => p.n === n)?.depends_on ?? []) found.add(m);
	return found;
}
