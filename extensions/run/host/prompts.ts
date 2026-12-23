/** A step's contract, prompt and launch, filled from the run's state. */
import fs from "node:fs";
import path from "node:path";
import { tailOf } from "../../jobs/jobs.ts";
import { lastRun, verdict } from "../core/checks.ts";
import { foundBy, planOf, stepOf } from "../core/plans.ts";
import type { Launch } from "../core/protocol.ts";
import type { Finding, Plan, RunState } from "../core/state.ts";
import type { RunDir } from "../io/dir.ts";
import { carriedEnv, contractText, type StepLaunch } from "../io/launch.ts";
import { roleEnv } from "../role.ts";

type StepText = { role: string; prompt: string };

const CONTRACT = new URL("../text/contract.md", import.meta.url);
const LOG_LINES = 80;

/** The prompt that starts the step, and its line in the contract. */
export function stepText(run: RunState, dir: RunDir, work: Launch, lacks: Plan[] = []): StepText {
	if (work.kind === "audit") return auditText(run, dir, work);
	const plan = planOf(run, work.plan!);
	switch (work.kind) {
		case "plan": return planText(run, dir, plan);
		case "execute": return executeText(plan);
		case "sync": return syncText(run, plan, lacks);
		case "review": return reviewText(dir, plan, work.round!);
		case "fix": return fixText(dir, plan, work.round!);
		case "redfix": return redfixText(run, plan);
	}
}

/** What the fixer reads: a review's findings, each with its id, category and whether it blocks. */
export function findingsText(plan: Plan, review: string): string {
	const blocks = foundBy(plan, review).map((f) => `## ${f.id}\ncategory: ${f.category}\nblocking: ${f.blocking}\n\n${f.text}\n`);
	return `# Findings of ${review}\n\n${blocks.join("\n")}`;
}

export function findingsFile(dir: RunDir, review: string): string {
	return path.join(dir.step(review).root, "findings.md");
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
		env: { ...carriedEnv(), ...roleEnv({ role: "step", run: dir.root, step: work.step }) },
	};
}

function stepContract(run: RunState, dir: RunDir, step: string, role: string): string {
	const notes = run.notes.length ? ` The owner also decided, in a conversation the spec does not contain:\n\n${bullets(run.notes)}` : "";
	const values = { STEP: step, ROLE: role, LANGUAGE: run.language, SPEC: dir.spec, NOTES: notes };
	return contractText(fs.readFileSync(CONTRACT, "utf8"), values, run.references);
}

/** A text of several lines must not break up the list it is in. */
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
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

export const disposition = ({ answer }: Finding) => (answer ? `${answer.result}: ${oneLine(answer.detail)}` : "not answered");

function reviewText(dir: RunDir, plan: Plan, round: number): StepText {
	const earlier = plan.findings.map((f) => `${f.id} — ${oneLine(f.text)} — ${disposition(f)}`);
	return {
		role:
			`Reviewer, round \`${round}\`, for plan \`${plan.n}\`. The review scope is \`git diff @{upstream}...HEAD\`. Edit nothing. ` +
			"After the review, tag each finding with `category` (`correctness`, `simplification`, `efficiency`, `reuse`, `altitude`, " +
			"`conventions`, or a narrower slug) and `blocking` (true for `correctness`, or when the code fails a requirement or a " +
			`Done-when item of the spec at \`${dir.spec}\` or of the plan \`${plan.plan_path}\`; false otherwise). Report every finding ` +
			"with `report_step`.",
		prompt: ["/skill:code-review high", ...(earlier.length ? ["Earlier rounds:", ...earlier] : [])].join("\n"),
	};
}

function fixText(dir: RunDir, plan: Plan, round: number): StepText {
	return {
		role:
			`Fixer, round \`${round}\`, for plan \`${plan.n}\`. Fix every finding that holds, blocking or not, test first where a test ` +
			"can show the bug. Answer every finding by its id: `fixed` with the commit, `rejected` with the reason, or `deferred` for " +
			"one that is not blocking.",
		prompt: `/skill:receiving-code-review ${findingsFile(dir, `p${plan.n}-review${round}`)}`,
	};
}

function redfixText(run: RunState, plan: Plan): StepText {
	const checked = lastRun(plan)!;
	const blocks = verdict(run, checked).failing.map((name) => {
		const { command } = run.setup!.checks.find((c) => c.name === name)!;
		const { log } = checked.results.find((r) => r.check === name)!;
		return `Verification fails: ${command}\nLog: ${log}\n${fenced(tailOf(log, LOG_LINES))}`;
	});
	return {
		role: `Fixer for plan \`${plan.n}\` after a red verification. Make the listed command pass without weakening tests.`,
		prompt: ["/skill:systematic-debugging", ...blocks].join("\n"),
	};
}

/** In a fence that no run of backticks in the text can close. */
export function fenced(text: string): string {
	const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
	const fence = "`".repeat(longest + 1);
	return `${fence}\n${text}\n${fence}`;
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
