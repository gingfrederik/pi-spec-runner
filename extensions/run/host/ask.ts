/** What the orchestrator's model is told: its instructions, the message of each decision, and the text of `run_status`. */
import fs from "node:fs";
import { tailOf } from "../../jobs/jobs.ts";
import { lastSyncDelivery, type Order } from "../core/after.ts";
import { failingThen, lastRun } from "../core/checks.ts";
import { MAX_REMINDERS } from "../core/decisions.ts";
import { fenced, oneLine } from "../core/markdown.ts";
import { type ChoiceItem, choiceItems, type LastResult, type OpenItem, outcome, ownerItems, ownResults } from "../core/outcome.ts";
import { changedBy, didNotOpen, isFinishedReview, openAuditStop, openStop, planOf, stepOf } from "../core/plans.ts";
import { allowed, MAX_TRIES, openProblems, problemOf, toReopen, triedFor, tries, whereOf } from "../core/problems.ts";
import type { Decision, SetupPatch } from "../core/protocol.ts";
import { cut, endPlace, isEnglish, LABELS, whyOpen } from "../core/report.ts";
import { doneAgain, endsProblem, isEmptyPatch, whatChanges } from "../core/setup.ts";
import { allowsParallel, deliveryTarget, type Check, type CommandCheck, type Delivery, type Plan, type Problem, type Resolve, type RunInfo, type RunState, type Step, type Time } from "../core/state.ts";
import type { RunDir } from "../io/dir.ts";
import { contractText } from "../io/launch.ts";
import { bullets, findingLine, laterPlans, planName } from "./prompts.ts";

type DecisionOf<K extends Decision["kind"]> = Extract<Decision, { kind: K }>;

const ORCHESTRATOR = new URL("../text/orchestrator.md", import.meta.url);
/** Of a red check's log, in the message of a problem. */
const LOG_LINES = 40;

const TOOLS: Record<Decision["kind"], string> = {
	setup: "run_setup",
	split: "run_plans",
	answer: "run_answer",
	stop_check: "run_stop_check",
	compare: "run_compare",
	problem: "run_resolve",
	revise: "run_plans",
	finish: "run_finish",
};

/** The filled orchestrator.md. */
export function orchestratorText(run: RunInfo, dir: RunDir): string {
	const files = run.references.map(({ path, about }) => `\`${path}\`: ${about}`);
	const references = files.length
		? `The owner approved these files for this run. Read the ones that a decision touches.\n\n${bullets(files)}`
		: "None.";
	const notes = run.notes.length ? `\n\n${bullets(run.notes)}` : "None.";
	const conversation = run.owner_session
		? `\n\nThe conversation this run came from is in \`${run.owner_session}\`. Search it for one specific point when the spec and ` +
			"the notes leave a question open. Never read it whole: such files can be huge."
		: "";
	const values = {
		SLUG: run.slug, SPEC: dir.spec, LANGUAGE: run.language, REFERENCES: references, NOTES: notes, CONVERSATION: conversation,
	};
	return contractText(fs.readFileSync(ORCHESTRATOR, "utf8"), values, []);
}

export function askText(run: RunState, dir: RunDir, decision: Decision, reminder: number): string {
	const reminded = reminder ? `Reminder ${reminder} of ${MAX_REMINDERS}: your last turn ended without this answer.\n` : "";
	return `${reminded}Decision: ${decision.kind}. Answer with \`${TOOLS[decision.kind]}\`.\n\n${factsOf(run, dir, decision)}`;
}

function factsOf(run: RunState, dir: RunDir, decision: Decision): string {
	switch (decision.kind) {
		case "setup": return setupFacts(run);
		case "split": return splitFacts(run, dir);
		case "answer": return answerFacts(run, dir, decision);
		case "stop_check": return stopFacts(run, decision);
		case "compare": return compareFacts(run, decision);
		case "problem": return problemFacts(run, dir, decision);
		case "revise": return reviseFacts(run, dir, decision);
		case "finish": return finishFacts(run);
	}
}

function setupFacts(run: RunState): string {
	return [
		"Settle what the sessions and checks of this repo need. Read the `AGENTS.md` / `CLAUDE.md` in the main checkout " +
			`\`${run.main_checkout}\`, and \`package.json\` or its equivalent where they say nothing. Settle:`,
		"- `install_command`, for example `npm ci`;",
		"- `checks`: every check the repo requires before a merge, none of your own. A check is a `command`, or a `prompt` where the " +
			"repo's instructions name a skill or describe something that no command does. Take the repo's own words, and never make up a " +
			"check. A command that these instructions name as the repo's verification or its tests, without saying when, is asked for before " +
			"every merge. A check asked for at the end or before a release belongs here too, with `at: [\"end\"]`. `source` is the file that " +
			"asks for it. A condition that paths can express becomes `paths`; any other is dropped and the check always runs. `fresh` " +
			"when the repo says a result must not be reused. `timeout_min` 60 unless the repo says more;",
		"- `env`: environment variables a rule in the repo's instructions needs in every session and check, usually `{}`;",
		"- `pi_flags`: extra `pi` flags the repo requires for every step session, usually `[]`;",
		"- `max_lanes` and `lane_env`, as follows.",
		"",
		"**Lanes.** Independent plans with non-overlapping `paths` run in parallel by default, with no lane limit (`lane_env: [{}]`, `max_lanes` omitted). Only set `max_lanes: 1` when the repo's instructions forbid parallel runs due to a shared resource (single simulator/device, fixed port, shared database, etc.). When the repo defines per-lane resource slots (such as devices or ports), pass one object per slot in `lane_env` (lane 0 may have variables too) and optionally cap with `max_lanes`.",
	].join("\n");
}

/** The rules of a split, in the old skill's words. */
const SPLIT_RULES = [
	"1. **Backbone.** Follow the spec's order of work; without one, group by area, foundation first.",
	"2. **Mergeable.** Every plan ends with verification green and nothing half-wired. A stub is allowed where the spec allows it, or " +
		"to keep code compiling when a later plan in this run replaces it; name that stub in both plans' scopes.",
	"3. **Size.** About 8–15 TDD tasks, one executor session. Split only an area larger than that, by screen or module.",
	"4. **Stop points.** A spec stop point ends a plan. A check that needs code changes goes into the next plan's scope instead. Quote " +
		"the stop point's words from the spec in `stop_point`; you are asked about it right after the merge.",
	"5. **Dependencies.** Give every plan a `depends_on`, so a blocked plan skips exactly its dependents.",
	"6. **Owner-only work.** Work that the spec or the repo's instructions reserve for the owner never becomes a plan. The part of it a " +
		"step can do stays in the plan; the rest goes to its `manual_checks`.",
	"7. **Spec-wide chores.** Tests, cleanup, comments and docs go into the plans they touch.",
];

const SCOPE_RULE =
	"A `scope` names the spec sections or requirement ids the plan covers, then only what the spec cannot say: each stub it leaves or " +
	"replaces, its boundary with neighbouring plans, and its stop point. Never restate the spec; the planner reads the spec itself.";

function splitFacts(run: RunState, dir: RunDir): string {
	const lanes =
		"This run allows parallel lanes. Give every plan `paths`: the directories or files it will write, repo-relative, including generated " +
		"files it regenerates; when unsure, the wider directory (`.` for the whole repo).";
	const red = run.baseline!.results.filter((r) => !r.ok).map((r) => `\`${r.check}\``);
	return [
		`Split the spec \`${dir.spec}\` into the fewest plans these rules allow; every plan costs a full plan, execute and review ` +
			"cycle. If the spec gives an example split, start from it; record any deviation and why.",
		...SPLIT_RULES,
		"",
		SCOPE_RULE,
		"",
		"Give `plans` in their order: they are numbered from 1, and `depends_on` names those numbers.",
		...(allowsParallel(run) ? ["", lanes] : []),
		...(red.length ? ["", `Red before the run, in the baseline: ${red.join(", ")}.`] : []),
	].join("\n");
}

const statusLine = (plan: Plan) => `- ${planName(plan)}: ${plan.status}`;

/** The report files of the plan's ended steps. */
const reportFiles = (plan: Plan, dir: RunDir) => plan.steps.filter((s) => s.report).map((s) => `- \`${dir.step(s.name).report}\``);

function answerFacts(run: RunState, dir: RunDir, { question }: DecisionOf<"answer">): string {
	const { step, text } = run.questions.find((q) => q.id === question)!;
	const { plan, delivery } = stepOf(run, step)!;
	const about = plan ? `, of ${planName(plan)}` : "";
	const scope = plan ? [`Scope of that plan: ${oneLine(plan.scope)}`] : [];
	const file = plan?.plan_path ? [`Its plan file: \`${plan.plan_path}\``] : [];
	const reports = plan ? reportFiles(plan, dir) : [];
	return [
		`Step \`${step}\`${about}, asks (question \`${question}\`):`,
		fenced(text),
		...scope,
		...file,
		...(reports.length ? ["The reports of its earlier steps:", ...reports] : []),
		"",
		"The plans of the run:",
		...run.plans.map(statusLine),
		"",
		`Say in \`text\` what the step should do. Never grant a merge, a push, or a change to \`${deliveryTarget(run, delivery)}\`.`,
	].join("\n");
}

function stopFacts(run: RunState, { plan: n }: DecisionOf<"stop_check">): string {
	const plan = n === null ? null : planOf(run, n);
	const stop = plan ? openStop(run, plan) : openAuditStop(run);
	if (!stop) return mergedStopFacts(run, plan!);
	const { step, words, evidence } = stop;
	const about = plan ? `, of ${planName(plan)},` : "";
	return [
		`Step \`${step}\`${about} stopped. Is a stop point of the spec met?`,
		words ? `The words it gave: “${oneLine(words)}”` : "It gave no words of a stop point.",
		"Its evidence:",
		fenced(evidence),
		words
			? "Its words are not in the spec. `met: true` when the spec has this stop point in other words and the evidence meets it."
			: "`met: true` when the spec has a stop point that this evidence meets.",
		...ruledOn(run),
	].join("\n");
}

/** A ruling can be on this very stop point, in other words. */
function ruledOn({ notes }: RunState): string[] {
	if (!notes.length) return [];
	return ["The owner's notes:", bullets(notes), "What the owner has ruled on in them does not stop the run again: then it is `met: false`."];
}

/** The stop point that ends a plan, after its merge. */
function mergedStopFacts(run: RunState, plan: Plan): string {
	return [
		`The merged ${planName(plan)} ends at a stop point. Is it met?`,
		`Its words: “${oneLine(plan.stop_point!)}”`,
		`Merge commit: \`${plan.merged!.commit}\`.`,
		`Check it read-only in \`${run.integration_worktree}\`.`,
		...ruledOn(run),
	].join("\n");
}

/** Where a check ran that belongs to no plan. */
const placeName = (run: RunState, at: "end" | "main", delivery?: Delivery | null) =>
	at === "end" ? "at the end of the run" : `at the merge into \`${deliveryTarget(run, delivery)}\``;

/** The decision names the checks as `run`: of a plan their place in its list, at the end the round's `g`, of a merge its `d`. */
function compareFacts(run: RunState, { plan: at, run: index, check }: DecisionOf<"compare">): string {
	const plan = typeof at === "number" ? planOf(run, at) : null;
	const delivery = at === "main" ? run.deliveries.find((x) => x.d === index) : null;
	const round = delivery ?? run.audits.find((a) => a.g === index);
	const now = plan ? plan.check_runs[index - 1] : round!.checks!;
	// Only a command has a result in the baseline.
	const { command } = run.setup!.checks.find((c) => c.name === check) as CommandCheck;
	const where = typeof at === "number" ? `for ${planName(planOf(run, at))}` : placeName(run, at, delivery);
	const logOf = (results: { check: string; log: string }[]) => results.find((r) => r.check === check)!.log;
	return [
		`The check \`${check}\` (\`${command}\`) is red ${where}, and it was red in the baseline before the run.`,
		`- Log in the baseline: \`${logOf(run.baseline!.results)}\``,
		`- Log now: \`${logOf(now.results)}\``,
		"Does it fail now for a reason it did not have in the baseline?",
	].join("\n");
}

function problemFacts(run: RunState, dir: RunDir, { id }: DecisionOf<"problem">): string {
	const problem = problemOf(run, id)!;
	const { kind, plan, step, what } = problem;
	const earlier = run.problems.filter((p) => p.plan === plan && p.id !== id && p.resolution);
	const where = plan === null ? "before the first plan" : `of plan ${plan}`;
	const taken = tries(run, problem);
	const left = taken < MAX_TRIES ? "" : " So only the other answers are left.";
	const takes = allowed(run, problem);
	return [
		`Problem \`${id}\`: ${whereOf(problem)}.`,
		fenced(what),
		...redLogs(run, problem),
		...redFindings(run, dir, problem),
		...(kind === "step" && !didNotOpen(stepOf(run, step!)!.step) ? [`The step's report: \`${dir.step(step!).report}\``] : []),
		...(earlier.length ? ["", `Earlier problems ${where}, and what was done:`, ...earlier.map(earlierProblem)] : []),
		...(run.notes.length ? ["", "The owner's notes:", bullets(run.notes)] : []),
		"",
		"Say what happens now. This problem takes as `do`:",
		...takes.map((answer) => `- \`${answer}\`: ${meaning(answer, problem)}`),
		...(takes.includes("again") ? ["", setupText(takes), ...redChecks(run, problem)] : []),
		"",
		`\`again\` and \`repair\` were taken ${taken} of ${MAX_TRIES} times for ${triedFor(problem)}.${left}`,
	].join("\n");
}

/** Only work that is done again sees such a change, so there is none with the other answers. */
function setupText(takes: Resolve[]): string {
	const answers = takes.includes("repair") ? "`again` or `repair`" : "`again`";
	return (
		`With ${answers}, \`setup\` changes the setup first, and the failed work is done again with it. Give only what changes: ` +
		"`install_command`, `env`, `checks`, `max_lanes` or `pi_flags`. A check that you name replaces the one of its name or is added, so " +
		"give all its fields: one that you leave out gets its default, not what the check has now. `run_status` shows every check as " +
		"the setup has it. None is removed. The variables that `env` does not name stay. A check that was stopped at its limit gets a " +
		"longer `timeout_min` this way."
	);
}

/** The checks that are red in this problem, as the setup has them now. Every check when the baseline brought no result at all. */
function redChecks(run: RunState, { kind, plan }: Problem): string[] {
	const { checks } = run.setup!;
	if (kind === "baseline" && !run.baseline) return checksNow(checks, "The");
	const checked = kind === "checks" ? lastRun(planOf(run, plan!)) : null;
	const red = checked ? failingThen(run, checked) : kind === "baseline" ? run.baseline!.results.filter((r) => !r.ok) : [];
	return checksNow(checks.filter(({ name }) => red.some((r) => r.check === name)), "The red");
}

/** Each check in the shape that `setup` takes, so that one field can change and the others stay. which: "The", or "The red". */
function checksNow(checks: Check[], which: string): string[] {
	if (!checks.length) return [];
	const named = checks.length > 1 ? `${which} checks as the setup has them now` : `${which} check as the setup has it now`;
	return [`${named}. To change one with \`setup\`, give it like this, with what you change:`, fenced(checks.map((c) => JSON.stringify(c)).join("\n"))];
}

/** The end of the log of each red command. The other kinds have what their command said in `what` already. */
function redLogs(run: RunState, { kind, plan }: Problem): string[] {
	const checked = kind === "checks" ? lastRun(planOf(run, plan!)) : null;
	const inBaseline = kind === "baseline" ? (run.baseline?.results ?? []).filter((r) => !r.ok) : [];
	const red = checked ? failingThen(run, checked) : inBaseline;
	// By the result, not by the setup of now: that can have another check of this name.
	const logged = red.filter((r) => !r.step && r.log);
	// When the checks could not be done, all of them have one log.
	return [...new Set(logged.map((r) => r.log))].flatMap((log) => {
		const checks = logged.filter((r) => r.log === log).map((r) => `\`${r.check}\``).join(" and ");
		const tail = tailOf(log, LOG_LINES);
		if (!tail) return [`The log of ${checks}, \`${log}\`, is empty or could not be read.`];
		return [`The end of the log of ${checks}, \`${log}\`:`, fenced(tail)];
	});
}

/** What the session of each red prompt check filed against the plan, and its report. `what` has only its name. */
function redFindings(run: RunState, dir: RunDir, { kind, plan: n }: Problem): string[] {
	if (kind !== "checks") return [];
	const plan = planOf(run, n!);
	const checked = lastRun(plan);
	return (checked ? failingThen(run, checked) : []).filter((r) => r.step).flatMap(({ check, step }) => [
		`What \`${step}\` found for \`${check}\`, with its report in \`${dir.step(step!).report}\`:`,
		...plan.findings.filter((f) => f.by === step && f.blocking).map(findingLine),
	]);
}

const earlierProblem = ({ id, kind, what, resolution }: Problem) =>
	`- \`${id}\` (${kind}): ${cut(what)} — \`${resolution!.do}\`: ${oneLine(resolution!.why)}`;

const FAILED_WORK = { baseline: "the install and the checks of the baseline", start: "the start", checks: "the checks", merge: "the merge" };

/** What an answer to this problem brings about. */
function meaning(answer: Resolve, { kind }: Problem): string {
	switch (answer) {
		case "again":
			return kind === "step"
				? "The step is done again under its next name, with `note` in its prompt."
				: `The failed work is done again: ${FAILED_WORK[kind]}.`;
		case "repair":
			return "A step of its own works in the plan's worktree on `instructions`, and then the failed work is done again. That step does " +
				"not see this session, so `instructions` must say all that it needs. It answers open findings as a fix does.";
		case "accept": return "The repo is red before the run for reasons of its own. These results are the baseline.";
		case "drop": return "The plan ends as `blocked`, and what depends on it is `skipped`.";
		case "halt": return "The run halts. `why` tells the owner what is wrong and what to do.";
	}
}

function reviseFacts(run: RunState, dir: RunDir, { plan: n }: DecisionOf<"revise">): string {
	const merged = planOf(run, n);
	const open = merged.findings.filter((f) => f.answer?.result !== "fixed").map(findingLine);
	return [
		`The merged ${planName(merged)}, as \`${merged.merged!.commit}\`. Its scope: ${oneLine(merged.scope)}`,
		"Read the reports of its steps for deferred items and deviations:",
		...reportFiles(merged, dir),
		...(open.length ? ["", "Findings of it that were not fixed:", ...open] : []),
		"",
		"Pending plans:",
		...run.plans.filter((p) => p.status === "pending").map(pendingPlan),
		"",
		"Give a later plan what it needs to know as `carry`, and change its scope, dependencies or paths when this merge changed them. " +
			"`changes: []` when nothing changes.",
	].join("\n");
}

function pendingPlan(plan: Plan): string {
	const { scope, depends_on, paths, stop_point, carried_over } = plan;
	return [
		`- ${planName(plan)}: ${oneLine(scope)}`,
		...(depends_on.length ? [`  depends on: ${depends_on.join(", ")}`] : []),
		...(paths.length ? [`  paths: ${paths.join(", ")}`] : []),
		...(stop_point ? [`  stop point: “${oneLine(stop_point)}”`] : []),
		...(carried_over.length ? ["  carried over:", ...carried_over.map((item) => `  - ${oneLine(item)}`)] : []),
	].join("\n");
}

function finishFacts(run: RunState): string {
	const { result, items } = outcome(run);
	const passed = passedChecks(run);
	return [
		`The run is over. Its result, computed by code: ${result}.`,
		...(run.plans.length ? ["", "How the plans ended:", ...run.plans.map(endedPlan)] : []),
		...(items.length ? ["", "Open items:", bullets(items.map((item) => openItem(run, item)))] : []),
		...(run.halt ? ["", haltText(run)] : []),
		...ownerTasksAsked(run),
		...choicesAsked(run),
		// The steps' texts above tell of a check that was red, or that has to run yet. Before them this did not help: the opening said so too.
		...(passed.length ? ["", `The run does these checks by itself, so never write that someone has to run them. They passed: ${passed.join(", ")}.`] : []),
		"",
		"Write `opening`, at most 5 lines: what was built and what to look at first. Do not repeat the result or call the run complete " +
			`when it is not. Write it in ${run.language}.`,
		...laterWork(run),
		"The report's first line says what the run left undone. Work that only the owner can do is not open: the report lists it under " +
			"“Only you can do”, so never call it open.",
		...(isEnglish(run.language) ? [] : ["", labelsAsked(run.language)]),
	].join("\n");
}

/** A blocked or skipped plan stays so in the list. Without this the opening says that its work is not built, also when a later plan did it. */
function laterWork(run: RunState): string[] {
	const later = laterPlans(run).filter((p) => p.merged);
	if (!later.length) return [];
	const built = (p: Plan) =>
		`${planName(p)}: ${executed(p)?.report!.summary ?? ""}${changedBy(p).map((s) => ` — then ${s.name}: ${s.report!.summary}`).join("")}`;
	return [
		"That a plan is blocked or skipped does not say that its work is not built: a later plan can have done it. Before you write that " +
			"something is not built, look for it in what these later plans built and merged:",
		bullets(later.map(built)),
	];
}

/** With the place: a check that passed there can be red since, for a plan that did not merge. The baseline says nothing about the work. */
function passedChecks(run: RunState): string[] {
	const round = ({ result }: LastResult) => run.audits.find((a) => a.checks?.results.includes(result!))!.g;
	return [...ownResults(run)]
		.filter(([, { at, result }]) => at !== "baseline" && result?.ok)
		.map(([name, last]) => `\`${name}\` ${last.at === "end" ? `at the end, in round ${round(last)}` : `at the merge of plan ${last.at}`}`);
}

const executed = (plan: Plan) => plan.steps.find((s) => s.kind === "execute" && s.report?.status === "done");

/** The model hears of no plan's end, unless it had something to decide about it. */
function endedPlan(plan: Plan): string {
	const reviews = plan.steps.filter(isFinishedReview);
	const summary = (step?: Step) => cut(step?.report?.summary ?? "");
	// The executor says that it left out the review: the run does it.
	const built = plan.merged ? `, reviews: ${reviews.length} — ${summary(executed(plan))}` : "";
	return [`${statusLine(plan)}${built}`, ...changedBy(plan).map((step) => `  - then ${step.name}: ${summary(step)}`)].join("\n");
}

function ownerTasksAsked(run: RunState): string[] {
	const items = ownerItems(run);
	if (!items.length) return [];
	return [
		"",
		"What the steps left to the owner:",
		...items.map(({ step, text }, i) => `${i + 1}. ${step}: ${text}`),
		`Put what is still left for the owner into \`owner_tasks\`: each thing once, in one short line in ${run.language}, with the numbers that ` +
			"it stands for as `from`. What is no work for the owner goes into `no_tasks`, each number with the reason as `why`: what the run " +
			"did itself, what belongs to another plan of the run, and what a later step took back. Every number has to be in one of the two, once.",
	];
}

function choicesAsked(run: RunState): string[] {
	const items = choiceItems(run);
	if (!items.length) return [];
	const line = (item: ChoiceItem, i: number) => {
		if (item.source) return `${i + 1}. [${item.source}] ${item.choice}`;
		const reason = item.reason ? ` — Reason: ${item.reason}` : "";
		const alts = item.alternatives.length ? ` — Alternatives: ${item.alternatives.join("; ")}` : "";
		return `${i + 1}. [orchestrator] ${item.choice}${reason}${alts}`;
	};
	return [
		"",
		"Choices and step decisions recorded during the run (all of them are kept in a separate log file):",
		...items.map(line),
		`Put only the key choices that matter to the owner into \`key_choices\` (in ${run.language}, concise and scannable): ` +
			"spec interpretations, scope or behavior deviations, architectural tradeoffs, excluded checks, or fallbacks/rulings the owner should review. " +
			"Leave out routine setup (like single lane or omitted install command), internal refactors, lint/formatting/test tweaks, review recipes, and implementation details. " +
			"Each entry has a short `choice`, a one-line `reason`, optional short `alternatives`, and `from` with the item numbers it covers (merge related items). " +
			"Give `key_choices: []` when none are notable.",
	];
}

function labelsAsked(language: string): string {
	return `Give \`labels\`: each of these words in ${language}:\n${bullets([...LABELS])}\nThe key is the English word as written here.`;
}

function openItem(run: RunState, { kind, plan, text, check }: OpenItem): string {
	switch (kind) {
		case "plan": return `plan ${plan} is ${text}`;
		case "audit": return text;
		case "gap": return `gap: ${text}`;
		case "finding": return `blocking finding of plan ${plan}, not fixed: ${text}`;
		case "sync": return `merge of \`${deliveryTarget(run, lastSyncDelivery(run))}\` into the run's branch: ${text}`;
		case "check": return `check \`${text}\`: ${whyOpen(run, text, ownResults(run).get(text)!)}`;
		case "unchecked": return `not checked by ${check}: ${text}`;
	}
}

function haltText(run: RunState): string {
	const { why, plan, words, evidence } = run.halt!;
	if (why !== "stop_point") return `The run halted (\`${why}\`):\n${fenced(evidence)}`;
	const where = plan === null ? endPlace(run) : `plan ${plan}`;
	const which = words ? `: “${oneLine(words)}”` : "";
	return `The run halted at ${where}: a stop point of the spec is met${which}\n${fenced(evidence)}`;
}

/** The answer to an order that was taken. `run`: as it was before the order. */
export function orderedText(run: RunState, order: Order): string {
	const end = "Tell the owner so, and end your turn.";
	const only = (rest: string) => `One message is one order. If the owner asked for more, say that it ${rest}.`;
	switch (order.do) {
		case "rule": {
			const patch = changeOf(run, order.setup);
			// The ruling opens them again, and the change ends them at once: what they are about is done again, and nobody is asked.
			const ends = (p: Problem) => endsProblem(run, patch, p);
			const again = [...toReopen(run), ...openProblems(run)].filter((p) => p.kind === "checks" && ends(p));
			const other = again.length ? "other " : "";
			return [
				"Recorded: the run goes on with the ruling, and a new report comes into this tab.",
				...setupLine(run, order.setup),
				...baselineLines(run, patch, false),
				...again.map((p) => `${capital(doneAgain(p))} again with it: that is none of the tries, and you are not asked about their problem.`),
				...(toReopen(run).some((p) => !ends(p)) ? [`You are asked again about each ${other}problem that ended in \`halt\` or \`drop\`.`] : []),
				...(openProblems(run).some((p) => !ends(p)) ? [`You are asked now about each ${other}problem that is still open.`] : []),
				only("waits for the next report"),
				end,
			].join("\n");
		}
		case "feedback":
			return `Recorded: the feedback becomes a plan of this run, and a new report comes into this tab.\n${only("waits for the next report")}\n${end}`;
		case "integrate": {
			const left = run.plans.filter((p) => p.status !== "merged");
			const named = left.map((p) => `${statusLine(p)}, ${p.branch ? `branch \`${p.branch}\`` : "no branch"}`);
			const target = order.target_branch?.trim() || run.main_branch;
			return [
				`Ordered: the merge into \`${target}\` has begun, and what comes of it is shown in this tab.`,
				...(left.length ? ["Not in the merge:", ...named, "Name them to the owner."] : []),
				...(left.length || run.halt ? ["Say too that after the merge no ruling and no feedback is possible in this run."] : []),
				only("was not taken"),
				end,
			].join("\n");
		}
	}
}

const capital = (text: string) => text[0].toUpperCase() + text.slice(1);

/** What of the `setup` that came with the owner's word differs from the setup. `run`: as it was before. */
const changeOf = (run: RunState, setup?: SetupPatch): SetupPatch => (run.setup ? whatChanges(run.setup, setup) : {});

/** Whether that `setup` changed the setup. Nothing when none came. */
function setupLine(run: RunState, setup?: SetupPatch): string[] {
	if (isEmptyPatch(setup)) return [];
	return [isEmptyPatch(changeOf(run, setup)) ? "The setup stays as it is: what you gave is what it has." : "The setup is changed as you gave it."];
}

/** Before the first plan any change discards the baseline. halted: the run does nothing until the owner rules. */
function baselineLines(run: RunState, patch: SetupPatch, halted: boolean): string[] {
	if (isEmptyPatch(patch) || run.plans.length) return [];
	if (!halted) return ["The baseline runs again with it."];
	const now = "The run has halted, so the baseline does not run again with it now";
	// The ruling opens the problem that halted the run again, and the baseline it was about is gone.
	if (!toReopen(run).some((p) => p.kind === "baseline")) return [`${now}: it does after the owner's ruling.`];
	return [`${now}. After the owner's ruling you are asked about the problem of the baseline again: \`again\` runs it then, and there is nothing to \`accept\` before that.`];
}

/** The answer to a note that was recorded. `run`: as it was before the note. */
export function notedText(run: RunState, setup?: SetupPatch): string {
	const patch = changeOf(run, setup);
	const halted = run.halt !== null;
	const open = isEmptyPatch(patch) ? [] : openProblems(run);
	const ended = open.filter((p) => endsProblem(run, patch, p));
	const gone = ended.map((p) => {
		const why = p.kind === "baseline" ? "it was about the baseline before" : `${doneAgain(p)} again with it${halted ? " after the owner's ruling" : ""}, and that is none of the tries`;
		return `Problem \`${p.id}\` has ended with that: ${why}. Do not answer it.`;
	});
	const left = open.filter((p) => !ended.includes(p)).map((p) => `\`${p.id}\` (${whereOf(p)})`);
	const waiting = left.length ? [`The change answers no other problem. Still open, and each waits for your answer with \`${TOOLS.problem}\`: ${left.join(", ")}.`] : [];
	return ["Recorded.", ...setupLine(run, setup), ...baselineLines(run, patch, halted), ...gone, ...waiting].join("\n");
}

/** What came of the last order to merge, in one line for the owner. */
export function mergeLine(run: RunState): string {
	const last = run.deliveries.at(-1)!;
	const result = last.result!;
	const target = deliveryTarget(run, last);
	if ("commit" in result) {
		const left = result.stayed.length ? ` Still there: ${oneLine(result.stayed.join("; "))}` : "";
		return `Merged into \`${target}\` as \`${result.commit}\`.${left}`;
	}
	const dropped = toReopen(run).length ? "rule on what was dropped, or " : "";
	const repair = run.halt ? "rule on what halted the run" : `${dropped}give feedback that repairs it`;
	return `Not merged into \`${target}\`: ${oneLine(result.refused)}. Set that right and order the merge again, or ${repair}.`;
}

function deliveryStatus(run: RunState): string[] {
	const last = run.deliveries.at(-1);
	if (!last) return [];
	const { result } = last;
	const target = deliveryTarget(run, last);
	if (!result) return [`The merge into \`${target}\` is under way.`];
	if ("refused" in result) return [`The last order to merge into \`${target}\` was refused:\n${fenced(result.refused)}`];
	return [`Merged into \`${target}\` as \`${result.commit}\`.`, ...(result.stayed.length ? ["Still there:", ...result.stayed] : [])];
}

export function statusText(run: RunState, now: Time, dir: RunDir): string {
	const plans = run.plans.map((p) => `${statusLine(p)}${p.lane === null ? "" : `, lane ${p.lane}`}`);
	const running = run.doing.flatMap(({ work, since }) =>
		work.do === "launch" ? [`- ${work.step}: ${Math.floor((Date.parse(now) - Date.parse(since)) / 60_000)} min`] : [],
	);
	const open = openProblems(run).map((problem) => `- ${problem.id}: ${whereOf(problem)}`);
	const { decision, halt, ended } = run;
	return [
		`Run \`${run.slug}\`.`,
		...(plans.length ? ["Plans:", ...plans] : ["No plans yet."]),
		...(running.length ? ["Running steps:", ...running] : []),
		...checksNow(run.setup?.checks ?? [], "The"),
		...(open.length ? ["Open problems:", ...open] : []),
		...(decision ? [`Open decision: ${decisionName(run, decision.decision)}, with \`${TOOLS[decision.decision.kind]}\`.`] : []),
		...(decision?.errored
			? ["Its last turn ended with an error. It is asked again after the next turn of this session that ends without one."]
			: []),
		...(halt ? [haltText(run)] : []),
		...deliveryStatus(run),
		...(ended ? [`The run ended at ${ended}. Its report: \`${dir.report}\``] : []),
	].join("\n");
}

function decisionName(run: RunState, decision: Decision): string {
	switch (decision.kind) {
		case "answer": return `answer (question \`${decision.question}\`)`;
		case "stop_check": return `stop_check (${decision.plan === null ? endPlace(run) : `plan ${decision.plan}`})`;
		case "compare": {
			const delivery = decision.plan === "main" ? run.deliveries.find((d) => d.d === decision.run) : null;
			const where = typeof decision.plan === "number" ? `of plan ${decision.plan}` : placeName(run, decision.plan, delivery);
			return `compare (check \`${decision.check}\` ${where})`;
		}
		case "problem": return `problem (\`${decision.id}\`, ${whereOf(problemOf(run, decision.id)!)})`;
		case "revise": return `revise (after plan ${decision.plan})`;
		default: return decision.kind;
	}
}
