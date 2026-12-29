/** A step's contract, prompt and launch, filled from the run's state. */
import fs from "node:fs";
import path from "node:path";
import { tailOf } from "../../jobs/jobs.ts";
import { lastSyncDelivery, openSync } from "../core/after.ts";
import { failingThen, isPrompt, lastRun, verdict } from "../core/checks.ts";
import { fenced, oneLine } from "../core/markdown.ts";
import { lastReview, openFindings, planOf, stepOf, toRecheck } from "../core/plans.ts";
import { aboutStep, problemOf } from "../core/problems.ts";
import type { Launch } from "../core/protocol.ts";
import { deliveryTarget, type CheckRun, type Delivery, type Finding, type Plan, type PromptCheck, type RunState, type Step } from "../core/state.ts";
import type { RunDir } from "../io/dir.ts";
import { contractText, type StepLaunch } from "../io/launch.ts";
import { roleEnv } from "../role.ts";

type StepText = { role: string; prompt: string };

const CONTRACT = new URL("../text/contract.md", import.meta.url);
const LOG_LINES = 80;
/** For a fix and a repair. */
const ANSWER_FINDINGS =
	"Fix every finding that holds, blocking or not, test first where a test can show the bug. Answer every finding under `answers` by its " +
	"`id`: `result` is `fixed` with the commit as `detail`, `rejected` with the reason, or `deferred` for one that is not blocking. " +
	"These are on file: do not report one again under `findings`, also not one that you reject or defer.";

/** What git says of the plan's branch when a step begins. lacks: the merged plans that a sync brings. head: what a review looks at. */
export type FromGit = { lacks?: Plan[]; head?: string };

/** The prompt that starts the step, and its line in the contract. */
export function stepText(run: RunState, dir: RunDir, work: Launch, from_git: FromGit = {}): StepText {
	const { role, prompt } = usualText(run, dir, work, from_git);
	const { plan, audit, delivery } = stepOf(run, work.step)!;
	const { steps } = (plan ?? audit ?? delivery)!;
	return { role, prompt: asMessage(`${prompt}${ruledText(steps, work.step)}${redoneText(run, steps, work.step)}`) };
}

/** For the step right after the one that the owner ruled on: most often the same one again. The later ones have it in their notes. */
function ruledText(steps: Step[], name: string): string {
	const before = steps[steps.findIndex((s) => s.name === name) - 1];
	if (!before?.ruling) return "";
	const { stop, summary } = before.report!;
	const saw = stop ? `${stop.words ? `“${oneLine(stop.words)}”. ` : ""}${oneLine(stop.evidence)}` : oneLine(summary);
	return `\n\nThe step before you, \`${before.name}\`, stopped: ${saw}\nThe owner ruled on that: ${before.ruling}\nGo on from what is already done.`;
}

/** For a step that does again what did not finish, right after that one or after its repair. */
function redoneText(run: RunState, steps: Step[], name: string): string {
	const at = steps.findIndex((s) => s.name === name);
	const [before, step] = [steps[at - 1], steps[at]];
	if (!before) return "";
	const own = aboutStep(run, before.name);
	const repaired = before.problem === undefined ? undefined : problemOf(run, before.problem);
	const problem = own?.resolution?.do === "again" ? own : repaired;
	if (problem?.kind !== "step") return "";
	const failed = stepOf(run, problem.step!)!.step;
	const same = failed.kind === step.kind && failed.check === step.check && failed.problem === step.problem;
	if (!same || (step.kind !== "check" && failed.round !== step.round)) return "";
	const { note, instructions } = problem.resolution!;
	return [
		`\n\nThe step \`${failed.name}\` did not finish: ${oneLine(problem.what)}`,
		...(problem === own ? [] : [`\`${before.name}\` then did this: ${instructions}`]),
		...(note ? [`The orchestrator says: ${note}`] : []),
		"Go on from what is already done.",
	].join("\n");
}

function usualText(run: RunState, dir: RunDir, work: Launch, { lacks = [], head }: FromGit): StepText {
	if (work.kind === "audit") return auditText(run, dir, work);
	if (work.kind === "check") return checkText(run, dir, work);
	const { delivery } = stepOf(run, work.step)!;
	if (delivery) return mainSyncText(run, delivery, openSync(run)); // its only other kind of step
	const plan = planOf(run, work.plan!);
	switch (work.kind) {
		case "plan": return planText(run, dir, plan);
		case "execute": return executeText(plan);
		case "sync": return syncText(run, plan, lacks);
		case "review": return reviewText(dir, plan, work.round!, head);
		case "fix": return fixText(dir, plan, work);
		case "repair": return repairText(run, dir, plan, work);
	}
}

/** The open findings, for a fix or a repair. */
export function findingsText(plan: Plan): string {
	const blocks = openFindings(plan).map((f) => {
		// An open finding that was rechecked is one whose answer the recheck did not accept.
		const refused = f.rechecked ? `not accepted by ${f.rechecked.by}: ${oneLine(f.rechecked.why)}\n` : "";
		return `## ${f.id}\ncategory: ${f.category}\nblocking: ${f.blocking}\nfiled by: ${f.by}\n${refused}\n${f.text}\n`;
	});
	return `# Open findings of plan ${plan.n}\n\n${blocks.join("\n")}`;
}

/** `findings.md` in the folder of the step that reads it. */
export function findingsFile(dir: RunDir, step: string): string {
	return path.join(dir.step(step).root, "findings.md");
}

/** first: the session has no conversation yet. Otherwise `why` it was closed goes into the message to go on. */
export function stepLaunch(
	run: RunState,
	dir: RunDir,
	work: Launch,
	{ first, why, ...from_git }: { first: boolean; why: string } & FromGit,
): StepLaunch {
	const plan = work.plan === null ? null : planOf(run, work.plan);
	const { role, prompt } = stepText(run, dir, work, from_git);
	const go_on =
		`Your session was closed (${why}) and is open again. Look at what is already done, go on from there, ` +
		"and end the step with `report_step`.";
	return {
		step: work.step,
		session_id: stepOf(run, work.step)!.step.session_id,
		cwd: plan ? plan.worktree! : run.integration_worktree,
		lane: plan?.lane ?? 0,
		contract: stepContract(run, dir, work.step, role),
		prompt: first ? prompt : go_on,
		env: roleEnv({ role: "step", run: dir.root, step: work.step }),
	};
}

function stepContract(run: RunState, dir: RunDir, step: string, role: string): string {
	const notes = run.notes.length ? ` The owner also decided, in a conversation the spec does not contain:\n\n${bullets(run.notes)}` : "";
	const values = { STEP: step, ROLE: role, LANGUAGE: run.language, SPEC: dir.spec, NOTES: notes, PROMPT_CHECKS: promptChecksText(run, step) };
	return contractText(fs.readFileSync(CONTRACT, "utf8"), values, run.references);
}

/** A step reads in the repo's files that a check needs a session of its own. Unless it knows better, it leaves that to the owner. */
function promptChecksText(run: RunState, step: string): string {
	const own = stepOf(run, step)!.step.check;
	const checks = run.setup!.checks.filter((c) => isPrompt(c) && c.name !== own).map(({ name, source }) => `${name} (${source})`);
	if (!checks.length) return "";
	return ` The run itself does these other checks, each in a session of its own, so they are nobody else's work: ${checks.join(", ")}.`;
}

export const bullets = (items: string[]) => items.map((item) => `- ${oneLine(item)}`).join("\n");
export const planName = (plan: Plan) => `plan ${plan.n} \`${plan.slug}\``;

const leftOut = ({ plans }: RunState) => plans.filter((p) => p.status === "blocked" || p.status === "skipped");

/**
 * The plans that can have done the work of a blocked or skipped one: the owner asks for it by feedback, or it moves into a plan that
 * has not started. By number: with two lanes, work that moves to a plan before the blocked one is not seen here.
 */
export function laterPlans(run: RunState): Plan[] {
	const left = leftOut(run);
	return left.length ? run.plans.filter((p) => p.n > left[0].n && !left.includes(p)) : [];
}

function planText(run: RunState, dir: RunDir, plan: Plan): StepText {
	const asked = plan.kind === "feedback" ? "\nThe owner asked for this after the report. Where the spec says otherwise, this wins." : "";
	const carried = plan.carried_over.length ? `\nCarried over from earlier plans:\n${bullets(plan.carried_over)}` : "";
	const checked = lastRun(plan)!; // before its first step
	const failing = verdict(run, checked).failing.map((name) => failure(run, checked, name));
	const red = failing.length
		? `\nRed already, before this plan begins, and it cannot merge like that. So plan their repair too, without weakening tests:\n${failing.join("\n")}`
		: "";
	return {
		role:
			`Planner for plan \`${plan.n}\` on branch \`${plan.branch}\` (base \`${run.slug}\`). Save the plan under ` +
			"`docs/superpowers/plans/` in this worktree. Do not wait for plan approval. Do not commit the plan file. Give every task " +
			"a focused test command, one that runs only the tests that task adds or changes, and run each form once on an existing test " +
			"to see that it runs fewer tests than the full check: a script that ignores its filter argument runs them all. List a check " +
			"that cannot be narrowed under `decisions`, with the script that would have to change. Report `recommended_executor` " +
			"(`subagent-driven-development` or `executing-plans`), your one-sentence reason as `recommended_executor_reason`, and the " +
			"plan's path as `plan_path`.",
		prompt: `/skill:writing-plans ${dir.spec}\nScope of this plan: ${plan.scope}${asked}${carried}${red}`,
	};
}

function executeText(plan: Plan): StepText {
	return {
		role:
			`Executor for plan \`${plan.n}\`. Skip the skill's final whole-branch review and its fix pass; the run's review loop ` +
			"replaces them. Commit every task. The plan file lies outside the worktree: do not copy it in.",
		prompt: `/skill:${plan.executor} ${plan.plan_path}`,
	};
}

const MERGER = "Never weaken or delete a test to make verification pass. Commit the merge.";
const LIST_FILES = "List the conflicted files under `notes`.";
const mergeOrder = (branch: string) => `Merge \`${branch}\` into this branch with \`git merge ${branch}\`; never rebase.`;
const RESOLVE =
	"Resolve each conflict so that both sides' behaviour is kept. Regenerate a generated file with its generator instead of " +
	"merging it by hand. Then make `run_checks` green.";

function syncText(run: RunState, plan: Plan, lacks: Plan[]): StepText {
	const added = (p: Plan) => `${planName(p)}: ${p.steps.findLast((s) => s.kind === "execute")?.report?.summary ?? ""}`;
	// A commit that is no plan's can move the integration branch too.
	const since = lacks.length ? ` Since this branch was cut, these plans merged:\n${bullets(lacks.map(added))}` : "";
	return {
		role: `Merger for plan \`${plan.n}\`. ${MERGER} The plan file lies outside the worktree: do not copy it in. ${LIST_FILES}`,
		prompt: `${mergeOrder(run.slug)}${since}\n${RESOLVE}`,
	};
}

/** Git could not merge the target branch into the integration branch by itself, or a session that did it before did not end well: `before`. */
function mainSyncText(run: RunState, delivery: Delivery, before: string | null): StepText {
	const target = deliveryTarget(run, delivery);
	const prev_target = before === null ? null : deliveryTarget(run, lastSyncDelivery(run));
	const by_git = delivery.conflict === null ? "" : ` Git could not do it by itself: ${oneLine(delivery.conflict)}`;
	const did = prev_target && prev_target !== target ? `merged \`${prev_target}\` into this branch` : "did this merge";
	const again = before === null
		? ""
		: `\nAn earlier session ${did}, and it did not end well: ${oneLine(before)}\nWhat it did can be in this branch already, ` +
			"committed or not, and something can have repaired it since. So look at both sides and at the merge as it is now, and set right " +
			"what is still wrong. Report it as a blocking finding only when you cannot.";
	return {
		role: `Merger for the merge into \`${target}\`. ${MERGER} ${LIST_FILES}`,
		prompt: `${mergeOrder(target)}${by_git}${again}\nNothing that \`${target}\` has may be lost. ${RESOLVE}`,
	};
}

export function findingLine({ id, blocking, text, answer }: Finding): string {
	const answered = answer ? `${answer.result}: ${oneLine(answer.detail)}` : "not answered";
	return `- ${id} (${blocking ? "blocking" : "not blocking"}) — ${oneLine(text)} — ${answered}`;
}

function reviewText(dir: RunDir, plan: Plan, round: number, head: string | undefined): StepText {
	const confirm = toRecheck(plan);
	// What is confirmed as fixed is gone. Everything else is on file already.
	const known = plan.findings.filter((f) => !confirm.includes(f) && f.answer?.result !== "fixed");
	const listed = (title: string, findings: Finding[]) => (findings.length ? [title, ...findings.map(findingLine)] : []);
	const { scope, start } = reviewScope(plan, confirm.length > 0, head);
	const recheck = confirm.length
		? "Confirm each finding listed under To confirm in the code as it is now, and report it under `rechecked` with its `id`, `holds` " +
			"and `why`: `holds` is true when it is fixed, or when the reason of its rejection is right. "
		: "";
	const on_file = confirm.length || known.length
		? "The findings listed in the prompt are on file: do not report one again under `findings`, also not one that does not hold. "
		: "";
	return {
		role:
			`Reviewer, round \`${round}\`, for plan \`${plan.n}\`. ${scope} Edit nothing. ${recheck}${on_file}` +
			"After the review, tag each finding with `category` (`correctness`, `simplification`, `efficiency`, `reuse`, `altitude`, " +
			"`conventions`, or a narrower slug) and `blocking` (true for `correctness`, or when the code fails a requirement or a " +
			`Done-when item of the spec at \`${dir.spec}\` or of the plan \`${plan.plan_path}\`; false otherwise). Report every new finding ` +
			"with `report_step`.",
		prompt: [start, ...listed("To confirm:", confirm), ...listed("Known, not to be reported again:", known)].join("\n"),
	};
}

/** What a round looks at: the role's sentence about it, and the prompt's first line. */
function reviewScope(plan: Plan, to_confirm: boolean, head: string | undefined): { scope: string; start: string } {
	const review = lastReview(plan);
	const since = review?.report?.head;
	const newer = plan.steps.slice(plan.steps.indexOf(review!) + 1);
	// A sync also brought what is not this plan's, so a diff since the last round would show too much.
	if (!since || newer.some((s) => s.kind === "sync")) return { scope: "The review scope is `git diff @{upstream}...HEAD`.", start: "/skill:code-review high" };
	// Git says it, not the reports: models often leave `commits` empty, and the owner can commit before a ruling.
	if (head !== since)
		return { scope: `Look for new problems only in \`git diff ${since}..HEAD\`.`, start: `/skill:code-review high ${since}..HEAD` };
	const nothing = "Nothing has changed since the last round";
	return {
		scope: `${nothing}: do not look for new problems.`,
		start: to_confirm
			? `${nothing}. Only confirm these findings.`
			: `${nothing}, and there is nothing to confirm: report \`findings: []\`.`,
	};
}

function fixText(dir: RunDir, plan: Plan, { step, round }: Launch): StepText {
	return {
		role: `Fixer, round \`${round}\`, for plan \`${plan.n}\`. ${ANSWER_FINDINGS}`,
		prompt: `/skill:receiving-code-review ${findingsFile(dir, step)}`,
	};
}

/** Whose checker a check's session is, and the diff that it judges. */
function checkedPlace(run: RunState, step: string): { of: string; diff: string } {
	const { plan, delivery } = stepOf(run, step)!;
	if (delivery) {
		const target = deliveryTarget(run, delivery);
		return { of: `the merge into \`${target}\``, diff: `${target}...HEAD` };
	}
	if (plan) return { of: `plan \`${plan.n}\``, diff: "@{upstream}...HEAD" };
	return { of: "the finished run", diff: `${run.main_branch}...HEAD` }; // as the audit: the integration branch has no upstream
}

/** The whole prompt as pi's argument. Pi takes a skill's name only up to a space, and reads a leading - or @ as no message. */
function asMessage(prompt: string): string {
	const text = prompt.replace(/^(\/skill:\S+)\s+/, "$1 ");
	return /^[-@]/.test(text) ? ` ${text}` : text;
}

function checkText(run: RunState, dir: RunDir, { step, check }: Launch): StepText {
	const { prompt } = run.setup!.checks.find((c) => c.name === check) as PromptCheck;
	const { of, diff } = checkedPlace(run, step);
	return {
		role:
			`Checker for ${of}. You wrote none of this code: edit nothing. The change is \`git diff ${diff}\`. The prompt is a check ` +
			"that the repo asks for: do what it says and nothing more. Report what you found under `findings`, [] for nothing. " +
			"`blocking` is true when by the check's own words the work must not merge like this, or for a correctness problem or a " +
			"failed requirement. What the prompt asks for and you cannot check goes into `not_checked`, and nothing else " +
			"does. It is no reason to report `failed`. Save files that " +
			`show what you saw in \`${dir.step(step).evidence}\` and name them under \`evidence\`. That folder lies outside the worktree.`,
		prompt,
	};
}

/** What a red check is, and what it says: its log, or for a session that did it `found`, the file with what that filed. */
function failure(run: RunState, { results }: CheckRun, name: string, found = ""): string {
	const check = run.setup!.checks.find((c) => c.name === name)!;
	const { log, step, command = isPrompt(check) ? name : check.command } = results.find((r) => r.check === name)!;
	const what = `Verification fails: ${step ? name : command}`; // the check of a session can be a command by now
	return step ? `${what}\nWhat it found: ${found}` : `${what}\nLog: ${log}\n${fenced(tailOf(log, LOG_LINES))}`;
}

/** What the orchestrator asks for, and what it was asked about. The session of a repair sees nothing else of that. */
function repairText(run: RunState, dir: RunDir, plan: Plan, { step, problem: id }: Launch): StepText {
	const { kind, what, resolution } = problemOf(run, id!)!;
	const checked = lastRun(plan)!;
	const red = kind === "checks" ? failingThen(run, checked).map((r) => r.check) : [];
	const blocks = red.map((name) => failure(run, checked, name, findingsFile(dir, step)));
	const repeated = run.setup!.checks.some((c) => isPrompt(c) && red.includes(c.name)) ? " `run_checks` cannot run a check that is a prompt: the run does it again after you." : "";
	const findings = openFindings(plan).length ? ` \`${findingsFile(dir, step)}\` lists the open findings. ${ANSWER_FINDINGS}` : "";
	return {
		role: `Repairer for plan \`${plan.n}\`. Do what the prompt asks for, without weakening tests.${repeated}${findings}`,
		prompt: [`/skill:systematic-debugging ${resolution!.instructions}\n\nWhat happened (problem \`${id}\`):`, what, ...blocks].join("\n"),
	};
}

const toDo = (plan: Plan) =>
	`${planName(plan)}: ${plan.scope}${plan.carried_over.length ? `; carried over from earlier plans: ${plan.carried_over.join("; ")}` : ""}`;

function auditText(run: RunState, dir: RunDir, { step, round }: Launch): StepText {
	const left = leftOut(run);
	const later = laterPlans(run);
	const notes = run.notes.length ? " The owner's notes in your contract win over the spec. Audit them too." : "";
	const leave_out = left.length
		? ` Leave out what belongs to these blocked or skipped plans, in the spec and in the notes: ${left.map(planName).join(", ")}. None of it is a ` +
			"gap: do not list it under `gaps`, not even as out of scope."
		: "";
	const taken = later.length
		? ` Do audit what these later plans had to do, also where it is work of a plan that you leave out. What is missing of it is a gap. Where ` +
			`two of them differ, the later one counts:\n${bullets(later.map(toDo))}\n`
		: " ";
	return {
		role:
			`Auditor, round \`${round}\`. Read only. Report each gap in one line under \`gaps\`, and the file as \`audit_file\`. Its ` +
			"file lies outside the worktree: write it there, and nothing in the worktree.",
		prompt:
			`Audit the spec \`${dir.spec}\` against \`git diff ${run.main_branch}...HEAD\` on this branch, section by section. Mark ` +
			"every requirement and Done-when line built, accepted deviation, missing or wrong, citing file:line. Owner-only items (real " +
			"devices, steps the spec reserves for the owner, features the product lacks) are listed apart and are not gaps: put them " +
			`under \`manual_checks\`.${notes}${leave_out}${taken}Write \`${path.join(dir.step(step).root, "audit.md")}\`.`,
	};
}
