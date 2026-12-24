/** The text of report.md, from the state of the run. Code writes all of it but the opening lines. */
import { fenced, oneLine } from "./markdown.ts";
import { lastResults, type LastResult, type OpenItem, outcome } from "./outcome.ts";
import { changedBy, foundBy, planOf } from "./plans.ts";
import type { Check, CheckResult, Choice, Finding, Halt, Plan, RunState, Step, Time } from "./state.ts";

/** Every heading and fixed word of the report, in English. The model translates them for another language. */
export const LABELS = [
	// The result, and the line below it
	"complete", "halted", "complete with open items", "The run stopped", "Stop point met at", "the audit", "Nothing is open.",
	"Red in the baseline",
	// Headings
	"Open items", "Why the run halted", "Checks", "Result", "Plans", "Audit", "Choices made for you", "Only you can do",
	"Findings not fixed", "Also",
	// Plans and open items
	"Plan", "pending", "running", "merged", "blocked", "skipped", "not finished", "Gap", "the audit did not finish",
	"no audit of the final commit", "Unresolved blocking finding", "Status", "Summary", "Findings per round", "blocking",
	"Unresolved", "Time", "Not in the audit", "Branch", "Worktree",
	// Checks
	"Check", "Asked by", "Command", "Baseline", "Last result", "Log", "green", "red", "timed out", "never ran", "did not run",
	"did not run before the merge of", "Nothing else was checked.", "No file of this repo asks for a check: nobody checked this work.",
	"It is not known what this repo checks: nobody checked this work.",
	// Result, audit, choices, findings and the rest
	"Integration branch", "Head", "Changes", "none", "git could not tell", "Not merged into", "Gaps", "Gaps left", "Reason",
	"Alternatives", "not blocking", "rejected", "deferred", "not answered", "Plan files merged with", "Total time", "Run files",
] as const;

export function isEnglish(language: string): boolean {
	return /^(en|english)($|[^a-z])/i.test(language.trim());
}

/** A halt's evidence and a plan's reason are cut here at the top; the report gives them in full further down. */
const MAX_AT_TOP = 300;

type Say = (label: (typeof LABELS)[number]) => string;
type Facts = { head: string | null; diff_stat: string | null; report_dir: string };

/** facts: null for what git could not say. */
export function reportText(run: RunState, facts: Facts): string {
	const say: Say = (label) => run.opening?.labels?.[label] || label;
	const { result, items } = outcome(run);
	const blocks = [
		`# ${run.slug}: ${say(result)}`,
		headline(run, items.length, say),
		run.opening?.text?.trim() ?? "",
		section(say("Open items"), items.map((item) => `- ${openItem(run, item, say)}`)),
		section(say("Why the run halted"), run.halt ? [fenced(run.halt.evidence)] : []),
		section(say("Checks"), checkLines(run, say)),
		section(say("Result"), resultLines(run, facts, say)),
		section(say("Plans"), planLines(run, say)),
		section(say("Audit"), auditLines(run, say)),
		section(say("Choices made for you"), choiceLines(run, say)),
		section(say("Only you can do"), manualCheckLines(run)),
		section(say("Findings not fixed"), findingLines(run, say)),
		section(say("Also"), alsoLines(run, facts, say)),
	];
	return `${blocks.filter(Boolean).join("\n\n")}\n`;
}

/** A section without content is left out. */
const section = (heading: string, lines: string[]) => (lines.length ? `## ${heading}\n\n${lines.join("\n")}` : "");

const planName = (plan: Plan, say: Say) => `${say("Plan")} ${plan.n} \`${plan.slug}\``;
const allSteps = (run: RunState): Step[] => [...run.plans, ...run.audits].flatMap((x) => x.steps);

export function cut(text: string): string {
	const whole = oneLine(text);
	return whole.length > MAX_AT_TOP ? `${whole.slice(0, MAX_AT_TOP)}…` : whole;
}

/** What stopped the run, or how much is open. */
function headline(run: RunState, open: number, say: Say): string {
	const red = run.baseline?.results.filter((r) => !r.ok).map((r) => `\`${r.check}\``) ?? [];
	const first = run.halt ? haltLine(run.halt, say) : open ? `${say("Open items")}: ${open}` : say("Nothing is open.");
	return [first, ...(red.length ? [`${say("Red in the baseline")}: ${red.join(", ")}`] : [])].join(" · ");
}

function haltLine({ why, plan, words, evidence }: Halt, say: Say): string {
	if (why !== "stop_point") return `${say("The run stopped")}: ${cut(evidence)}`;
	const where = plan === null ? say("the audit") : `${say("Plan")} ${plan}`;
	const which = words ? `: “${oneLine(words)}”` : "";
	return `${say("Stop point met at")} ${where}${which} — ${cut(evidence)}`;
}

function openItem(run: RunState, { kind, plan: n, text }: OpenItem, say: Say): string {
	switch (kind) {
		case "plan": {
			const plan = planOf(run, n!);
			return `${planName(plan, say)}: ${say(plan.status)} — ${cut(plan.why?.reason ?? say("not finished"))}`;
		}
		case "audit": return say(text as "the audit did not finish" | "no audit of the final commit");
		case "gap": return `${say("Gap")}: ${oneLine(text)}`;
		case "finding": return `${say("Unresolved blocking finding")}, ${planName(planOf(run, n!), say)}: ${oneLine(text)}`;
		case "check": return `${say("Check")} \`${text}\`: ${openCheck(run, text, say)}`;
		case "unchecked": return `${say("Check")} ${oneLine(text)} — ${say("not finished")}`;
	}
}

const resultWord = ({ ok, timed_out }: CheckResult) => (timed_out ? "timed out" : ok ? "green" : "red");

/** Why a check is open: it was red the last time, it never ran or did not finish, or it did not run before the last merge. */
function openCheck(run: RunState, name: string, say: Say): string {
	const { at, result } = lastResults(run).get(name)!;
	if (result) return `${say(resultWord(result))}${result.log && `, ${say("Log")}: \`${result.log}\``}`;
	if (at === "end") return say("not finished");
	const merged = run.plans.filter((p) => p.merged).flatMap((p) => p.check_runs.flatMap((r) => r.results));
	const ran = [...(run.baseline?.results ?? []), ...merged].some((r) => r.check === name);
	return ran && at !== null ? `${say("did not run before the merge of")} ${say("Plan")} ${at}` : say("never ran");
}

/** A table cell is one line, and a `|` in it must not end it. */
const cell = (text: string) => oneLine(text).replaceAll("|", "\\|") || "—";

function table(head: string[], rows: string[][]): string[] {
	const line = (cells: string[]) => `| ${cells.map(cell).join(" | ")} |`;
	return [line(head), line(head.map(() => "---")), ...rows.map(line)];
}

function checkLines(run: RunState, say: Say): string[] {
	if (!run.setup) return [say("It is not known what this repo checks: nobody checked this work.")];
	if (!run.setup.checks.length) return [say("No file of this repo asks for a check: nobody checked this work.")];
	const last = lastResults(run);
	const head = [say("Check"), say("Asked by"), say("Command"), say("Baseline"), say("Last result"), say("Log")];
	const rows = run.setup.checks.map((check) => checkRow(run, check, last.get(check.name)!, say));
	return [...table(head, rows), "", say("Nothing else was checked.")];
}

function checkRow(run: RunState, { name, source, command }: Check, { at, result }: LastResult, say: Say): string[] {
	const before = run.baseline?.results.find((r) => r.check === name);
	const word = result ? resultWord(result) : at === "end" ? "not finished" : "did not run";
	const after = at === null || at === "baseline" ? "" : `${say(word)}${at === "end" ? "" : `, ${say("Plan")} ${at}`}`;
	const log = result?.log ?? before?.log;
	return [
		name,
		source,
		`\`${command}\``,
		before ? say(resultWord(before)) : "",
		after || (result ? "" : say("never ran")),
		log ? `\`${log}\`` : "",
	];
}

function resultLines(run: RunState, { head, diff_stat }: Facts, say: Say): string[] {
	const unknown = say("git could not tell");
	const changes = diff_stat === null ? ` ${unknown}` : diff_stat ? `\n\n${fenced(diff_stat.trimEnd())}` : ` ${say("none")}`;
	return [
		`- ${say("Integration branch")}: \`${run.slug}\``,
		`- ${say("Head")}: ${head === null ? unknown : `\`${head}\``}`,
		`- ${say("Not merged into")} \`${run.main_branch}\`.`,
		"",
		`${say("Changes")}:${changes}`,
	];
}

function planLines(run: RunState, say: Say): string[] {
	if (!run.plans.length) return [];
	const head = ["#", say("Plan"), say("Status"), say("Summary"), say("Findings per round"), say("Unresolved"), say("Time")];
	const left = run.plans.filter((p) => p.status === "blocked" || p.status === "skipped");
	const rows = run.plans.map((plan) => planRow(plan, say));
	return [...table(head, rows), ...(left.length ? ["", ...left.flatMap((plan) => leftOut(plan, say))] : [])];
}

function planRow(plan: Plan, say: Say): string[] {
	const rounds = plan.steps
		.filter((s) => s.kind === "review" && s.report?.status === "done")
		.map((s) => foundBy(plan, s.name))
		.map((found) => `${found.length} (${found.filter((f) => f.blocking).length} ${say("blocking")})`);
	const built = plan.steps.findLast((s) => s.kind === "execute")?.report?.summary ?? "";
	return [
		String(plan.n),
		plan.slug,
		say(plan.status),
		[built, ...changedBy(plan).map((s) => `${s.name}: ${s.report!.summary}`)].join(" — "),
		rounds.join(", "),
		plan.unresolved_blocking.join(", "),
		plan.merged ? duration(plan.steps[0].started, plan.merged.at) : "",
	];
}

/** A blocked or skipped plan: why, and what is left of it. */
function leftOut(plan: Plan, say: Say): string[] {
	const { why, scope, branch, worktree } = plan;
	return [
		`- ${planName(plan, say)}: ${oneLine(why?.reason ?? say("not finished"))}`,
		`  - ${say("Not in the audit")}: ${oneLine(scope)}`,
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

function choiceLines(run: RunState, say: Say): string[] {
	const made = ({ choice, reason, alternatives }: Choice) => {
		const others = alternatives.length ? ` — ${say("Alternatives")}: ${alternatives.map(oneLine).join("; ")}` : "";
		return `- ${oneLine(choice)} — ${say("Reason")}: ${oneLine(reason)}${others}`;
	};
	const decided = allSteps(run).flatMap((s) => (s.report?.decisions ?? []).map((d) => `- ${oneLine(d)} (${s.name})`));
	return [...run.choices.map(made), ...decided];
}

function manualCheckLines(run: RunState): string[] {
	const checks = allSteps(run).flatMap((s) => s.report?.manual_checks ?? []);
	return [...new Set(checks.map(oneLine))].map((check) => `- ${check}`);
}

function findingLines({ plans }: RunState, say: Say): string[] {
	const line = (plan: Plan, { id, blocking, text, answer }: Finding) => {
		const why = answer ? `${say(answer.result as "rejected" | "deferred")}: ${oneLine(answer.detail)}` : say("not answered");
		return `- ${planName(plan, say)}, ${id} (${say(blocking ? "blocking" : "not blocking")}): ${oneLine(text)} — ${why}`;
	};
	return plans.flatMap((plan) => plan.findings.filter((f) => f.answer?.result !== "fixed").map((f) => line(plan, f)));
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
		...leaked,
		...(end ? [`- ${say("Total time")}: ${duration(run.started, end)}`] : []),
		`- ${say("Run files")}: \`${report_dir}\``,
	];
}

/** By the clock. */
function duration(from: Time, to: Time): string {
	const minutes = Math.round((Date.parse(to) - Date.parse(from)) / 60_000);
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
