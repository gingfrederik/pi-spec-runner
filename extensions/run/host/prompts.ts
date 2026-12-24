/** A step's contract, prompt and launch, filled from the run's state. */
import fs from "node:fs";
import path from "node:path";
import { tailOf } from "../../jobs/jobs.ts";
import { isPrompt, lastRun, verdict } from "../core/checks.ts";
import { fenced, oneLine } from "../core/markdown.ts";
import { lastReview, openFindings, planOf, stepOf, toRecheck } from "../core/plans.ts";
import type { Launch } from "../core/protocol.ts";
import type { Finding, Plan, RunState } from "../core/state.ts";
import type { RunDir } from "../io/dir.ts";
import { contractText, type StepLaunch } from "../io/launch.ts";
import { roleEnv } from "../role.ts";

type StepText = { role: string; prompt: string };

const CONTRACT = new URL("../text/contract.md", import.meta.url);
const LOG_LINES = 80;
/** For a fix and a redfix. */
const ANSWER_FINDINGS =
	"Fix every finding that holds, blocking or not, test first where a test can show the bug. Answer every finding under `answers` by its " +
	"`id`: `result` is `fixed` with the commit as `detail`, `rejected` with the reason, or `deferred` for one that is not blocking. " +
	"These are on file: do not report one again under `findings`, also not one that you reject or defer.";

/** The prompt that starts the step, and its line in the contract. */
export function stepText(run: RunState, dir: RunDir, work: Launch, lacks: Plan[] = []): StepText {
	if (work.kind === "audit") return auditText(run, dir, work);
	const plan = planOf(run, work.plan!);
	switch (work.kind) {
		case "plan": return planText(run, dir, plan);
		case "execute": return executeText(plan);
		case "sync": return syncText(run, plan, lacks);
		case "review": return reviewText(dir, plan, work.round!);
		case "fix": return fixText(dir, plan, work);
		case "redfix": return redfixText(run, dir, plan, work.step);
	}
}

/** The open findings, for a fix or a redfix. */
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
	{ first, why, lacks }: { first: boolean; why: string; lacks?: Plan[] },
): StepLaunch {
	const plan = work.plan === null ? null : planOf(run, work.plan);
	const { role, prompt } = stepText(run, dir, work, lacks);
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
	const values = { STEP: step, ROLE: role, LANGUAGE: run.language, SPEC: dir.spec, NOTES: notes };
	return contractText(fs.readFileSync(CONTRACT, "utf8"), values, run.references);
}

export const bullets = (items: string[]) => items.map((item) => `- ${oneLine(item)}`).join("\n");
export const planName = (plan: Plan) => `plan ${plan.n} \`${plan.slug}\``;

function planText(run: RunState, dir: RunDir, plan: Plan): StepText {
	const carried = plan.carried_over.length ? `\nCarried over from earlier plans:\n${bullets(plan.carried_over)}` : "";
	return {
		role:
			`Planner for plan \`${plan.n}\` on branch \`${plan.branch}\` (base \`${run.slug}\`). Save the plan under ` +
			"`docs/superpowers/plans/` in this worktree. Do not wait for plan approval. Do not commit the plan file. Give every task " +
			"a focused test command, one that runs only the tests that task adds or changes, and run each form once on an existing test " +
			"to see that it runs fewer tests than the full check: a script that ignores its filter argument runs them all. List a check " +
			"that cannot be narrowed under `decisions`, with the script that would have to change. Report `recommended_executor` " +
			"(`subagent-driven-development` or `executing-plans`), your one-sentence reason as `recommended_executor_reason`, and the " +
			"plan's path as `plan_path`.",
		prompt: `/skill:writing-plans ${dir.spec}\nScope of this plan: ${plan.scope}${carried}`,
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

function syncText(run: RunState, plan: Plan, lacks: Plan[]): StepText {
	const added = (p: Plan) => `${planName(p)}: ${p.steps.find((s) => s.kind === "execute")?.report?.summary ?? ""}`;
	// A commit that is no plan's can move the integration branch too.
	const since = lacks.length ? ` Since this branch was cut, these plans merged:\n${bullets(lacks.map(added))}` : "";
	return {
		role:
			`Merger for plan \`${plan.n}\`. Never weaken or delete a test to make verification pass. Commit the merge. The plan file ` +
			"lies outside the worktree: do not copy it in. List the conflicted files under `notes`.",
		prompt:
			`Merge \`${run.slug}\` into this branch with \`git merge ${run.slug}\`; never rebase.${since}\n` +
			"Resolve each conflict so that both sides' behaviour is kept. Regenerate a generated file with its generator instead of " +
			"merging it by hand. Then make `run_checks` green.",
	};
}

export function findingLine({ id, blocking, text, answer }: Finding): string {
	const answered = answer ? `${answer.result}: ${oneLine(answer.detail)}` : "not answered";
	return `- ${id} (${blocking ? "blocking" : "not blocking"}) — ${oneLine(text)} — ${answered}`;
}

function reviewText(dir: RunDir, plan: Plan, round: number): StepText {
	const confirm = toRecheck(plan);
	// What is confirmed as fixed is gone. Everything else is on file already.
	const known = plan.findings.filter((f) => !confirm.includes(f) && f.answer?.result !== "fixed");
	const listed = (title: string, findings: Finding[]) => (findings.length ? [title, ...findings.map(findingLine)] : []);
	const { scope, start } = reviewScope(plan, confirm.length > 0);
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
function reviewScope(plan: Plan, to_confirm: boolean): { scope: string; start: string } {
	const review = lastReview(plan);
	const since = review?.report?.head;
	if (!since) return { scope: "The review scope is `git diff @{upstream}...HEAD`.", start: "/skill:code-review high" };
	// A fix names its commit in its answer, and models often leave `commits` empty.
	const newer = plan.steps.slice(plan.steps.indexOf(review!) + 1);
	if (newer.some(({ report }) => report?.commits.length || report?.answers?.some((a) => a.result === "fixed")))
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

function redfixText(run: RunState, dir: RunDir, plan: Plan, step: string): StepText {
	const checked = lastRun(plan)!;
	const blocks = verdict(run, checked).failing.map((name) => {
		const check = run.setup!.checks.find((c) => c.name === name)!;
		const { log } = checked.results.find((r) => r.check === name)!;
		return `Verification fails: ${isPrompt(check) ? name : check.command}\nLog: ${log}\n${fenced(tailOf(log, LOG_LINES))}`;
	});
	const findings = openFindings(plan).length ? ` \`${findingsFile(dir, step)}\` lists the open findings. ${ANSWER_FINDINGS}` : "";
	return {
		role: `Fixer for plan \`${plan.n}\` after a red verification. Make the listed command pass without weakening tests.${findings}`,
		prompt: `/skill:systematic-debugging ${blocks.join("\n")}`,
	};
}

function auditText(run: RunState, dir: RunDir, { step, round }: Launch): StepText {
	const left = run.plans.filter((p) => p.status === "blocked" || p.status === "skipped").map(planName);
	const leave_out = left.length ? ` Leave out requirements of these blocked or skipped plans: ${left.join(", ")}.` : "";
	return {
		role:
			`Auditor, round \`${round}\`. Read only. Report each gap in one line under \`gaps\`, and the file as \`audit_file\`. Its ` +
			"file lies outside the worktree: write it there, and nothing in the worktree.",
		prompt:
			`Audit the spec \`${dir.spec}\` against \`git diff ${run.main_branch}...HEAD\` on this branch, section by section. Mark ` +
			"every requirement and Done-when line built, accepted deviation, missing or wrong, citing file:line. Owner-only items (real " +
			"devices, steps the spec reserves for the owner, features the product lacks) are listed apart and are not gaps: put them " +
			`under \`manual_checks\`.${leave_out} Write \`${path.join(dir.step(step).root, "audit.md")}\`.`,
	};
}
