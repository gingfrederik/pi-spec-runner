/** The text of report.md, from the state of the run. Code writes all of it but the opening lines. */
import { badSync, lastSyncDelivery } from "./after.ts";
import { isPrompt, newCheck } from "./checks.ts";
import { bold, fenced, inlineCode, oneLine, utc } from "./markdown.ts";
import { allSteps, choiceItems, lastResults, type LastResult, type OpenItem, outcome, ownerItems, ownResults } from "./outcome.ts";
import { changedBy, didNotOpen, isFinishedReview, lastEndStep, planOf } from "./plans.ts";
import { deliveryTarget, type Check, type CheckResult, type Choice, type Delivery, type Filed, type Finding, type Plan, type Problem, type RunState, type SetupChange, type Step, type Time } from "./state.ts";

/** Every heading and fixed word of the report, in English. The model translates them for another language. */
export const LABELS = [
	// The result, and the line below it
	"complete", "halted", "complete with open items", "The run stopped", "Stop point met at", "the audit", "the end check",
	"Nothing is open.", "Red in the baseline",
	// Headings
	"Open items", "Why the run halted", "Problems", "Setup changes", "Checks", "Result", "Plans", "Audit", "Choices made for you", "Only you can do",
	"Findings not fixed", "After the report", "Also",
	// Plans and open items
	"Plan", "pending", "running", "merged", "blocked", "skipped", "not finished", "Gap", "the audit did not finish",
	"no audit of the final commit", "Unresolved blocking finding", "Status", "Summary", "Findings per round", "blocking",
	"Unresolved", "Time", "Not in the audit, except what a later plan took over", "Branch", "Worktree",
	// Problems
	"open", "before the first plan",
	// Checks
	"Check", "Asked by", "Command", "Baseline", "Last result", "Log", "green", "red", "timed out", "never ran", "did not run",
	"did not run before the merge of", "did not finish", "not needed", "ran only for a plan that did not merge", "could not check",
	"at the end", "at the merge into", "at an earlier, refused merge into", "Nothing else was checked.",
	"No file of this repo asks for a check: nobody checked this work.",
	"It is not known what this repo checks: nobody checked this work.",
	// Result, audit, choices, findings and the rest
	"Integration branch", "Head", "Changes", "none", "git could not tell", "Not merged into", "Gaps", "Gaps left", "Reason",
	"Alternatives", "No key choices.", "All choices", "not blocking", "filed by", "rejected", "deferred", "not answered", "opened again", "other steps",
	"Plan files merged with", "Total time", "Run files",
	// What the owner ordered after the report
	"Ruling", "Feedback", "Merge into", "refused", "Merged into", "as", "Still there",
] as const;

export function isEnglish(language: string): boolean {
	return /^(en|english)($|[^a-z])/i.test(language.trim());
}

/** A halt's evidence and a plan's reason are cut here at the top; the report gives them in full further down. */
const MAX_AT_TOP = 300;

type Say = (label: (typeof LABELS)[number]) => string;
/** head: of the integration branch. diff_stat: what the run changed, null when git could not say it. report_of: the file of a step's report. */
type Facts = { head: string; diff_stat: string | null; report_dir: string; report_of: (step: string) => string; choices_file?: string };

export function reportText(run: RunState, facts: Facts): string {
	const say: Say = (label) => run.opening?.labels?.[label] || label;
	const { result, items } = outcome(run);
	const blocks = [
		`# ${run.slug}: ${say(result)}`,
		headline(run, items.length, say),
		run.opening?.text?.trim() ?? "",
		section(say("Open items"), items.map((item) => `- ${openItem(run, item, facts, say)}`)),
		section(say("Why the run halted"), run.halt ? [fenced(run.halt.evidence)] : []),
		section(say("Problems"), run.problems.map((problem) => problemLine(run, problem, say))),
		section(say("Setup changes"), run.setup_changes.map((change) => setupLine(change, say))),
		section(say("Checks"), checkLines(run, facts, say)),
		section(say("Result"), resultLines(run, facts, say)),
		section(say("After the report"), orderLines(run, say)),
		section(say("Plans"), planLines(run, say)),
		section(say("Audit"), auditLines(run, say)),
		section(say("Choices made for you"), choiceLines(run, facts, say)),
		section(say("Only you can do"), ownerLines(run)),
		section(say("Findings not fixed"), findingLines(run, say)),
		section(say("Also"), alsoLines(run, facts, say)),
	];
	return `${blocks.filter(Boolean).join("\n\n")}\n`;
}

/** A section without content is left out. */
const section = (heading: string, lines: string[]) => (lines.length ? `## ${heading}\n\n${lines.join("\n")}` : "");

const planName = (plan: Plan, say: Say) => `${say("Plan")} ${plan.n} \`${plan.slug}\``;

/** Which merge into the target branch it was. What an earlier one found can be repaired since: nobody knows. */
function mergeOf(run: RunState, delivery: Delivery, say: Say): string {
	const last = run.resumed.at(-1)!.by === "merge" && delivery === run.deliveries.at(-1);
	return `${say(last ? "at the merge into" : "at an earlier, refused merge into")} \`${deliveryTarget(run, delivery)}\``;
}

/** The same for a check whose last time was at such a merge. A later one can have left it out. */
function lastMergeOf(run: RunState, check: string, say: Say): string {
	const asked = ({ checks }: Delivery) => checks?.prompts.includes(check) || checks?.results.some((r) => r.check === check);
	return mergeOf(run, run.deliveries.findLast(asked)!, say);
}

export function cut(text: string): string {
	const whole = oneLine(text);
	if (whole.length <= MAX_AT_TOP) return whole;
	const top = whole.slice(0, MAX_AT_TOP);
	// With an odd number of backticks the cut is inside a code span, which would break what follows on the line.
	const inSpan = top.split("`").length % 2 === 0;
	return `${inSpan ? top.slice(0, top.lastIndexOf("`")) : top}…`;
}

/** The last merge delivery, unless the owner ordered something else since. */
const lastDelivery = (run: RunState) => (run.resumed.at(-1)?.by === "merge" ? run.deliveries.at(-1)! : null);
/** What came of the merge into the target branch, unless the owner ordered something else since. */
const lastMerge = (run: RunState) => lastDelivery(run)?.result ?? null;

/** The commit that brought the run into the main branch, or null. */
export function mergedAs(run: RunState): string | null {
	const result = lastMerge(run);
	return result && "commit" in result ? result.commit : null;
}

/** What stopped the run, or how much is open, and whether it is merged when the owner has ordered that. */
function headline(run: RunState, open: number, say: Say): string {
	const red = run.baseline?.results.filter((r) => !r.ok).map((r) => `\`${r.check}\``) ?? [];
	const first = run.halt ? haltLine(run, say) : open ? `${say("Open items")}: ${open}` : say("Nothing is open.");
	const delivery = lastDelivery(run);
	const merge = delivery?.result ?? null;
	const target = deliveryTarget(run, delivery);
	return [
		first,
		...(merge ? ["commit" in merge ? `${say("Merged into")} \`${target}\`` : `${say("Not merged into")} \`${target}\`: ${cut(merge.refused)}`] : []),
		...(red.length ? [`${say("Red in the baseline")}: ${red.join(", ")}`] : []),
	].join(" · ");
}

/** Where a stop point was met that no plan met. */
export function endPlace(run: RunState, say: Say = (label) => label): string {
	const { check } = lastEndStep(run);
	return check === null ? say("the audit") : `${say("the end check")} \`${check}\``;
}

function haltLine(run: RunState, say: Say): string {
	const { why, plan, words, evidence } = run.halt!;
	if (why !== "stop_point") return `${say("The run stopped")}: ${cut(evidence)}`;
	const where = plan === null ? endPlace(run, say) : `${say("Plan")} ${plan}`;
	const which = words ? `: “${oneLine(words)}”` : "";
	return `${say("Stop point met at")} ${where}${which} — ${cut(evidence)}`;
}

function openItem(run: RunState, { kind, plan: n, text, check }: OpenItem, facts: Facts, say: Say): string {
	switch (kind) {
		case "plan": {
			const plan = planOf(run, n!);
			return `${planName(plan, say)}: ${say(plan.status)} — ${cut(plan.why?.reason ?? say("not finished"))}`;
		}
		case "audit": return say(text as "the audit did not finish" | "no audit of the final commit");
		case "gap": return `${say("Gap")}: ${oneLine(text)}`;
		case "finding": return `${say("Unresolved blocking finding")}, ${planName(planOf(run, n!), say)}: ${oneLine(text)}`;
		case "sync": return `${say("Merge into")} \`${deliveryTarget(run, lastSyncDelivery(run))}\`: ${cut(text)}`;
		case "check": return `${say("Check")} \`${text}\`: ${openCheck(run, text, facts, say)}`;
		case "unchecked": return couldNotCheck(check!, text, n === null ? say("at the end") : planName(planOf(run, n), say), say);
	}
}

/** What happened, and how it ended. A halt in another lane can leave one open. */
function problemLine(run: RunState, { id, plan, kind, what, reopens, resolution }: Problem, say: Say): string {
	const again = reopens ? ` (${say("opened again")}: ${reopens})` : "";
	const where = plan === null ? say("before the first plan") : planName(planOf(run, plan), say);
	const ended = resolution ? `\`${resolution.do}\`: ${oneLine(resolution.why)}` : say("open");
	return `- ${id}${again}, ${where}, \`${kind}\`: ${cut(what)} — ${ended}`;
}

/** What one change of the setup changed, and why. Of the variables only the names: a value can be a secret. */
function setupLine({ at, problem, why, patch, was }: SetupChange, say: Say): string {
	const { install_command, checks = [], env = {}, max_lanes, pi_flags } = patch;
	const names = Object.keys(env).map((name) => `\`${name}\``);
	const parts = [
		...(install_command === undefined ? [] : [`\`install_command\`: ${install_command === null ? say("none") : inlineCode(install_command)}`]),
		...checks.map(newCheck).map((check) => checkPart(check, was.find((c) => c.name === check.name), say)),
		...(names.length ? [`\`env\`: ${names.join(", ")}`] : []),
		...(max_lanes === undefined ? [] : [`\`max_lanes\`: ${max_lanes ?? say("none")}`]),
		...(pi_flags === undefined ? [] : [`\`pi_flags\`: ${pi_flags.length ? inlineCode(pi_flags.join(" ")) : say("none")}`]),
	];
	return `- ${utc(at)}${problem === null ? "" : `, ${problem}`}: ${parts.join("; ")} — ${say("Reason")}: ${oneLine(why)}`;
}

/**
 * What a change of the setup gave a check. Its command or prompt when that is new; of the rest what differs from the check
 * before, as `timeout_min` 60 → 240, and of a check that the change added what is not the default.
 */
function checkPart(check: Check, before: Check | undefined, say: Say): string {
	const textOf = (c: Check) => (isPrompt(c) ? c.prompt : c.command);
	const old: Record<string, unknown> = { ...newCheck({ name: check.name, source: check.source, command: "" }), ...before };
	const now: Record<string, unknown> = check;
	const shown = (value: unknown) =>
		Array.isArray(value) ? (value.length ? inlineCode(value.join(" ")) : say("none")) : typeof value === "string" ? inlineCode(value) : String(value);
	const fields = ["source", "at", "paths", "fresh", "timeout_min"].filter((f) => f in now && JSON.stringify(now[f]) !== JSON.stringify(old[f]));
	const parts = [
		...(before && isPrompt(before) === isPrompt(check) && textOf(before) === textOf(check) ? [] : [inlineCode(textOf(check))]),
		...fields.map((f) => `\`${f}\` ${before && f in before ? `${shown(old[f])} → ` : ""}${shown(now[f])}`),
	];
	return `${say("Check")} \`${check.name}\`: ${parts.join(", ")}`;
}

const resultWord = ({ ok, timed_out }: CheckResult) => (timed_out ? "timed out" : ok ? "green" : "red");

const couldNotCheck = (check: string, what: string, where: string, say: Say) =>
	`${say("Check")} \`${check}\`: ${say("could not check")}: ${oneLine(what)} — ${where}`;

/** Why a check without a result has none. Of a plan it is a command: no plan merges without its prompt checks. */
function noResult(run: RunState, name: string, { at, needed, sessions }: LastResult): (typeof LABELS)[number] {
	if (at !== null) return sessions.length ? "did not finish" : "did not run";
	if (!needed) return "not needed";
	const plans = run.plans.filter((p) => p.steps.some((s) => s.check === name && s.report));
	return plans.length && !plans.some((p) => p.merged) ? "ran only for a plan that did not merge" : "never ran";
}

/** What a check did the last time, and where. "": nothing since the baseline. */
function lastTime(run: RunState, name: string, last: LastResult, say: Say): string {
	const { at, result } = last;
	if (at === "baseline") return "";
	const word = say(result ? resultWord(result) : noResult(run, name, last));
	if (at === null) return word;
	return `${word}, ${at === "end" ? say("at the end") : at === "main" ? lastMergeOf(run, name, say) : `${say("Plan")} ${at}`}`;
}

/** A session has no log: its report says what it saw. One that did not open wrote none. */
function logOf({ result, sessions }: LastResult, { report_of }: Facts): string {
	const session = sessions.at(-1);
	if (!session) return result?.log ?? "";
	return didNotOpen(session) ? "" : report_of(session.name);
}

/** Why a check is open: it was red the last time, it never ran or did not finish, or it did not run before the last merge. */
function openCheck(run: RunState, name: string, facts: Facts, say: Say): string {
	const last = ownResults(run).get(name)!;
	const newest = lastResults(run).get(name)!;
	const log = logOf(last, facts);
	const since = newest.at === "main" ? ` — ${lastTime(run, name, newest, say)}` : "";
	return `${whyOpen(run, name, last, say)}${log && `, ${say("Log")}: \`${log}\``}${last.result ? "" : lastWords(last.sessions, say)}${since}`;
}

/** The orchestrator hears it in these words too, so that its opening says the same as the report. */
export function whyOpen(run: RunState, name: string, last: LastResult, say: Say = (label) => label): string {
	const { at, result, not_done } = last;
	if (result) return say(resultWord(result));
	if (typeof at !== "number") return `${say(noResult(run, name, last))}${not_done === undefined ? "" : `: ${oneLine(not_done)}`}`;
	const merged = run.plans.filter((p) => p.merged).flatMap((p) => p.check_runs.flatMap((r) => r.results));
	const ran = [...(run.baseline?.results ?? []), ...merged].some((r) => r.check === name);
	return ran ? `${say("did not run before the merge of")} ${say("Plan")} ${at}` : say("never ran");
}

/** Of the last session that did not finish a check. */
function lastWords(sessions: Step[], say: Say): string {
	const report = sessions.at(-1)?.report;
	if (!report) return "";
	const left = report.not_checked?.length ? `; ${say("could not check")}: ${report.not_checked.map(oneLine).join("; ")}` : "";
	return ` — ${cut(report.summary)}${left}`;
}

/** A table cell is one line, and a `|` in it must not end it. */
const cell = (text: string) => oneLine(text).replaceAll("|", "\\|") || "—";

function table(head: string[], rows: string[][]): string[] {
	const line = (cells: string[]) => `| ${cells.map(cell).join(" | ")} |`;
	return [line(head), line(head.map(() => "---")), ...rows.map(line)];
}

function checkLines(run: RunState, facts: Facts, say: Say): string[] {
	if (!run.setup) return [say("It is not known what this repo checks: nobody checked this work.")];
	if (!run.setup.checks.length) return [say("No file of this repo asks for a check: nobody checked this work.")];
	const last = lastResults(run);
	const head = [say("Check"), say("Asked by"), say("Command"), say("Baseline"), say("Last result"), say("Log")];
	const rows = run.setup.checks.map((check) => checkRow(run, check, last.get(check.name)!, facts, say));
	// What the run itself could not check is among the open items.
	const left = [...last].filter(([, { at }]) => at === "main").flatMap(([name, { sessions }]) =>
		sessions.flatMap((s) => (s.report!.not_checked ?? []).map((what) => `- ${couldNotCheck(name, what, lastMergeOf(run, name, say), say)}`)),
	);
	return [...table(head, rows), "", ...(left.length ? [...new Set(left), ""] : []), say("Nothing else was checked.")];
}

/**
 * What gave the last result: the setup can have something else for the check since. Empty for a session of a check that is a
 * command now: its prompt is not kept.
 */
function whatRan(check: Check, { result }: LastResult): string {
	if (result?.command !== undefined) return result.command;
	if (isPrompt(check)) return check.prompt;
	return result?.step ? "" : check.command;
}

/** The last result can be the one of the merge into the main branch, which is no part of the outcome. */
function checkRow(run: RunState, check: Check, last: LastResult, facts: Facts, say: Say): string[] {
	const { name, source } = check;
	const before = run.baseline?.results.find((r) => r.check === name);
	const log = logOf(last, facts);
	const ran = whatRan(check, last);
	return [
		name,
		source,
		ran && inlineCode(ran),
		before ? say(resultWord(before)) : "",
		lastTime(run, name, last, say),
		log && `\`${log}\``,
	];
}

function resultLines(run: RunState, { head, diff_stat }: Facts, say: Say): string[] {
	const changes = diff_stat === null ? ` ${say("git could not tell")}` : diff_stat ? `\n\n${fenced(diff_stat.trimEnd())}` : ` ${say("none")}`;
	const delivery = lastDelivery(run);
	const merge = delivery?.result ?? null;
	const main = `\`${deliveryTarget(run, delivery)}\``;
	const unmerged = (reason: string) => [
		`- ${say("Integration branch")}: \`${run.slug}\``,
		`- ${say("Head")}: \`${head}\``,
		`- ${say("Not merged into")} ${main}${reason}`,
	];
	const where = !merge
		? unmerged(".")
		: "commit" in merge
			? [`- ${say("Merged into")} ${main} ${say("as")} \`${merge.commit}\`.`, ...merge.stayed.map((what) => `- ${say("Still there")}: ${oneLine(what)}`)]
			: unmerged(`:${merge.refused.includes("\n") ? `\n\n${fenced(merge.refused)}` : ` ${merge.refused}`}`);
	return [...where, "", `${say("Changes")}:${changes}`];
}

/** One line for each order. What came of the last merge is said above. */
function orderLines(run: RunState, say: Say): string[] {
	const deliveries = [...run.deliveries];
	return run.resumed.map(({ at, by, text }, i) => {
		const what = by === "merge" ? mergeOrder(run, deliveries.shift()!, i === run.resumed.length - 1, say) : `${say(by === "ruling" ? "Ruling" : "Feedback")}: ${oneLine(text)}`;
		return `- ${utc(at)} — ${what}`;
	});
}

function mergeOrder(run: RunState, delivery: Delivery, last: boolean, say: Say): string {
	const { result } = delivery;
	const order = `${say("Merge into")} \`${deliveryTarget(run, delivery)}\``;
	if (!result) return order;
	if ("commit" in result) return `${order}: ${say("merged")}`;
	return `${order}: ${say("refused")}${last ? "" : `: ${oneLine(result.refused)}`}`;
}

function planLines(run: RunState, say: Say): string[] {
	if (!run.plans.length) return [];
	const head = ["#", say("Plan"), say("Status"), say("Summary"), say("Findings per round"), say("Unresolved"), say("Time")];
	const left = run.plans.filter((p) => p.status === "blocked" || p.status === "skipped");
	const rows = run.plans.map((plan) => planRow(run, plan, say));
	return [...table(head, rows), ...(left.length ? ["", ...left.flatMap((plan) => leftOut(plan, say))] : [])];
}

/** What each review round found, a repeated review as the same round, and what the other steps filed. */
function foundPerRound(plan: Plan, say: Say): string[] {
	const count = (found: Finding[], again = 0) =>
		`${found.length} (${found.filter((f) => f.blocking).length} ${say("blocking")}${again ? `, ${again} ${say("opened again")}` : ""})`;
	const reviews = plan.steps.filter((s) => s.kind === "review" && s.report);
	const byReview = (f: Finding) => reviews.some((s) => s.name === f.by);
	const rounds = [...new Set(reviews.map((s) => s.round))].flatMap((round) => {
		const steps = reviews.filter((s) => s.round === round);
		const done = steps.find(isFinishedReview); // only its rechecks count
		const refused = (done?.report!.rechecked ?? []).filter((r) => !r.holds).map((r) => r.id);
		const again = plan.findings.filter((f) => refused.includes(f.id));
		const found = plan.findings.filter((f) => steps.some((s) => s.name === f.by));
		return done || found.length ? [count([...found, ...again], again.length)] : [];
	});
	const others = plan.findings.filter((f) => !byReview(f));
	return [...rounds, ...(others.length ? [`${say("other steps")}: ${count(others)}`] : [])];
}

function planRow(run: RunState, plan: Plan, say: Say): string[] {
	const built = plan.steps.findLast((s) => s.kind === "execute")?.report?.summary ?? "";
	return [
		String(plan.n),
		plan.slug,
		say(plan.status),
		[built, ...changedBy(plan).map((s) => `${s.name}: ${s.report!.summary}`)].join(" — "),
		foundPerRound(plan, say).join(", "),
		plan.unresolved_blocking.join(", "),
		plan.merged ? duration(run, plan.steps[0].started, plan.merged.at) : "",
	];
}

/** A blocked or skipped plan: why, and what is left of it. */
function leftOut(plan: Plan, say: Say): string[] {
	const { why, scope, branch, worktree } = plan;
	return [
		`- ${planName(plan, say)}: ${oneLine(why?.reason ?? say("not finished"))}`,
		`  - ${say("Not in the audit, except what a later plan took over")}: ${oneLine(scope)}`,
		...(branch ? [`  - ${say("Branch")}: \`${branch}\``] : []),
		...(worktree ? [`  - ${say("Worktree")}: \`${worktree}\``] : []),
	];
}

function auditLines({ audits }: RunState, say: Say): string[] {
	const rounds = audits.map(({ g, gaps, file }) => {
		const found = gaps ? `${say("Gaps")}: ${gaps.length} — \`${file}\`` : say("not finished");
		return `- ${say("Audit")} ${g} — ${found}`;
	});
	const left = audits.at(-1)?.gaps ?? [];
	return [...rounds, ...(left.length ? [`- ${say("Gaps left")}`, ...left.map((gap) => `  - ${oneLine(gap)}`)] : [])];
}

/** Deliveries from merge orders that came after the last `finish` decision. */
function laterMerges(run: RunState): RunState {
	const merges = run.resumed.length - 1 - run.resumed.findLastIndex((r) => r.by !== "merge");
	return { ...run, choices: [], plans: [], audits: [], deliveries: run.deliveries.slice(run.deliveries.length - merges) };
}

function formatChoice({ choice, reason, alternatives }: Choice, say: Say): string {
	const lines = [`- ${bold(choice)}`];
	const why = oneLine(reason);
	if (why) lines.push(`  - ${say("Reason")}: ${why}`);
	const alts = alternatives.map(oneLine).filter(Boolean);
	if (alts.length) lines.push(`  - ${say("Alternatives")}: ${alts.join("; ")}`);
	return lines.join("\n");
}

const formatStepDecision = (text: string, step: string) => `- ${bold(text)} (\`${step}\`)`;

function choiceLines(run: RunState, { choices_file }: Facts, say: Say): string[] {
	const all = choiceItems(run);
	const curated = run.opening?.key_choices;
	if (!all.length && !curated?.length) return [];
	const entries = curated !== undefined
		? [
				...curated.map((c) => formatChoice(c, say)),
				...choiceItems(laterMerges(run)).map((item) => formatStepDecision(item.choice, item.source!)),
			]
		: all.map((item) => (item.source ? formatStepDecision(item.choice, item.source) : formatChoice(item, say)));
	const body = entries.length ? entries.flatMap((entry, i) => (i ? ["", entry] : [entry])) : [say("No key choices.")];
	const link = choices_file && all.length ? ["", `${say("All choices")} (${all.length}): \`${choices_file}\``] : [];
	return [...body, ...link];
}

/** Every choice of the orchestrator and every decision of the steps, for `choices.md`. "" when there are none. */
export function choicesText(run: RunState): string {
	const say: Say = (label) => run.opening?.labels?.[label] || label;
	const orchestrator = run.choices.filter(({ choice }) => oneLine(choice)).map((c) => formatChoice(c, say));
	const byStep = allSteps(run).flatMap(({ name, report }) => {
		const items = (report?.decisions ?? []).map(oneLine).filter(Boolean);
		if (!items.length) return [];
		return [`### \`${name}\`\n\n${items.map((d) => `- ${d}`).join("\n")}`];
	});
	if (!orchestrator.length && !byStep.length) return "";
	const blocks = [
		`# ${run.slug}: ${say("All choices")}`,
		...(orchestrator.length ? [`## Orchestrator\n\n${orchestrator.join("\n\n")}`] : []),
		...(byStep.length ? [`## Step decisions\n\n${byStep.join("\n\n")}`] : []),
	];
	return `${blocks.join("\n\n")}\n`;
}

/** The model's list, and as they are the items of the merges that came after it. Without a list: what the steps wrote. */
function ownerLines(run: RunState): string[] {
	const tasks = run.opening?.owner_tasks;
	const items = ownerItems(tasks ? laterMerges(run) : run).map(({ text }) => text);
	return [...new Set([...(tasks ?? []), ...items])].map((task) => `- ${task}`);
}

function findingLines(run: RunState, say: Say): string[] {
	const line = (where: string, { text, blocking }: Pick<Finding, "text" | "blocking">, by: string, why = "") =>
		`- ${where} (${say(blocking ? "blocking" : "not blocking")}, ${say("filed by")} ${by}): ${oneLine(text)}${why}`;
	// A check that passes now has settled what it had found, also without an answer.
	const open = ({ answer, rechecked }: Finding) => (answer ? answer.result !== "fixed" : !rechecked?.holds);
	const filed = run.plans.flatMap((plan) =>
		plan.findings.filter(open).map((f) => line(`${planName(plan, say)}, ${f.id}`, f, f.by, ` — ${answerOf(f, say)}`)),
	);
	// Two sessions of a check that did not finish can have found the same.
	const found = (where: string, steps: Step[], open: (f: Filed) => boolean = () => true) => {
		const all = steps.flatMap(({ name, report }) => (report?.findings ?? []).filter(open).map((f) => ({ ...f, by: name })));
		const same = (f: (typeof all)[number]) => all.filter((x) => x.blocking === f.blocking && oneLine(x.text) === oneLine(f.text));
		return all.filter((f) => same(f)[0] === f).map((f) => line(where, f, [...new Set(same(f).map(({ by }) => by))].join(", ")));
	};
	// Outside the plans nobody answers a finding. A later session of the same check looks at everything again.
	const checked = [...lastResults(run)].flatMap(([name, { at, sessions }]) => {
		if ((at !== "end" && at !== "main") || !sessions.length) return [];
		return found(`${say("Check")} \`${name}\`, ${at === "end" ? say("at the end") : lastMergeOf(run, name, say)}`, sessions);
	});
	// What must not merge refused that merge, and the next session that ended well has settled it.
	const syncs = run.deliveries.flatMap((d) => d.steps.filter((s) => s.kind === "sync" && s.report).map((step) => ({ d, step })));
	const settled = syncs.findLastIndex(({ step }) => badSync(step) === null);
	const synced = syncs.flatMap(({ d, step }, i) => found(mergeOf(run, d, say), [step], (f) => i > settled || !f.blocking));
	return [...filed, ...checked, ...synced];
}

function answerOf({ answer, rechecked }: Finding, say: Say): string {
	if (answer) return `${say(answer.result as "rejected" | "deferred")}: ${oneLine(answer.detail)}`;
	return rechecked ? `${say("opened again")} (${rechecked.by}): ${oneLine(rechecked.why)}` : say("not answered");
}

function alsoLines(run: RunState, { report_dir }: Facts, say: Say): string[] {
	const leaked = run.plans
		.filter((p) => p.merged?.leaked_plan_files.length)
		.map((p) => {
			const files = p.merged!.leaked_plan_files.map((file) => `\`${file}\``).join(", ");
			return `- ${say("Plan files merged with")} ${planName(p, say)}: ${files}`;
		});
	// The report is written before the run has ended.
	const end = run.ended ?? run.doing.find((d) => d.work.do === "write_report")?.since;
	return [
		...run.warnings.map((warning) => `- ${oneLine(warning)}`),
		// That merge says itself what still stayed after it.
		...(mergedAs(run) === null ? run.plans.flatMap((p) => (p.merged?.stayed ? [`- ${oneLine(p.merged.stayed)}`] : [])) : []),
		...leaked,
		...(end ? [`- ${say("Total time")}: ${duration(run, run.started, end)}`] : []),
		`- ${say("Run files")}: \`${report_dir}\``,
	];
}

/** By the clock, without the time in which the run had ended and nothing was ordered yet. */
function duration({ resumed }: RunState, from: Time, to: Time): string {
	const ms = (start: Time, end: Time) => Date.parse(end) - Date.parse(start);
	const waits = resumed.filter((r) => ms(from, r.ended) >= 0 && ms(r.at, to) >= 0);
	const minutes = Math.round(waits.reduce((left, { ended, at }) => left - ms(ended, at), ms(from, to)) / 60_000);
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
