/** What the model's answer to a decision means. */
import { blockWhenRed } from "./checks.ts";
import { block, haltAt, newPlan, planOf, stopRun } from "./plans.ts";
import type { Answer, Decision } from "./protocol.ts";
import type { RunState, Time } from "./state.ts";

type AnswerTo<K extends Decision["kind"]> = Extract<Answer, { kind: K }>;

export const FALLBACK_ANSWER = "Decide yourself and list it under decisions.";

/**
 * Changes `s`. The answer was checked before (`answerProblems`); `null` means the model gave none,
 * and the fallback applies.
 */
export function settle(s: RunState, decision: Decision, answer: Answer | null, at: Time): void {
	if (!answer) return fallBack(s, decision, at);
	if ("choices" in answer) s.choices.push(...answer.choices);
	switch (decision.kind) {
		case "answer": {
			const question = s.questions.find((q) => q.id === decision.question);
			if (question) question.answer = (answer as AnswerTo<"answer">).text;
			return;
		}
		case "setup":
			s.setup = (answer as AnswerTo<"setup">).setup;
			return;
		case "split":
			s.plans = (answer as AnswerTo<"split">).plans.map((draft, i) => newPlan(i + 1, "split", draft));
			return;
		case "stop_check": {
			const { met, evidence } = answer as AnswerTo<"stop_check">;
			const plan = planOf(s, decision.plan);
			const step = plan.steps.at(-1);
			if (plan.status === "running" && step?.report?.stop) {
				const { stop } = step.report;
				if (met) return stopRun(s, plan, stop, at);
				return block(s, plan, "step", `${step.name} stopped: ${stop.evidence}. No stop point of the spec: ${evidence}`);
			}
			plan.stop_met = met;
			if (met) haltAt(s, { why: "stop_point", plan: plan.n, words: plan.stop_point, evidence, at });
			return;
		}
		case "compare": {
			const { new_reason, why } = answer as AnswerTo<"compare">;
			const plan = planOf(s, decision.plan);
			plan.check_runs[decision.run - 1].compared.push({ check: decision.check, new_reason, why });
			return blockWhenRed(s, plan);
		}
		case "revise":
			for (const { n, carry, scope, depends_on, paths, stop_point } of (answer as AnswerTo<"revise">).changes) {
				const plan = planOf(s, n);
				plan.scope = scope ?? plan.scope;
				plan.depends_on = depends_on ?? plan.depends_on;
				plan.paths = paths ?? plan.paths;
				if (stop_point !== undefined) plan.stop_point = stop_point;
				plan.carried_over.push(...carry);
			}
			planOf(s, decision.plan).revision = "done";
			return;
		case "finish":
			s.opening = { text: (answer as AnswerTo<"finish">).opening };
			return;
	}
}

/** The careful answer where one exists: a wrong guess must not let work merge or a stop point pass. */
function fallBack(s: RunState, decision: Decision, at: Time): void {
	const record = (choice: string) =>
		s.choices.push({ choice, reason: "The orchestrator's model gave no answer that could be applied.", alternatives: [] });
	const settled = (choice: string, answer: Answer) => {
		record(choice);
		settle(s, decision, answer, at);
	};
	switch (decision.kind) {
		case "answer":
			return settled(`Question ${decision.question} was left to the step that asked it.`, {
				kind: "answer", text: FALLBACK_ANSWER, choices: [],
			});
		case "setup":
			record("The run ended before its first plan.");
			return haltAt(s, {
				why: "setup", plan: null, words: null, evidence: "it is not known what the repo checks, so nothing can be verified", at,
			});
		case "split": {
			const plan = { slug: "whole-spec", scope: "The whole spec.", depends_on: [], paths: ["."], stop_point: null };
			return settled("One plan covers the whole spec.", { kind: "split", plans: [plan], choices: [] });
		}
		case "stop_check":
			return settled(`The stop point at plan ${decision.plan} counts as met.`, {
				kind: "stop_check", met: true, evidence: "nobody could say whether it is met",
			});
		case "compare":
			return settled(`The red check ${decision.check} of plan ${decision.plan} counts as a new failure.`, {
				kind: "compare", new_reason: true, why: "nobody compared it",
			});
		case "revise":
			return settled(`The later plans stayed as they were after plan ${decision.plan}.`, {
				kind: "revise", changes: [], choices: [],
			});
		case "finish":
			record("The report has no opening lines.");
			s.opening = { text: null };
	}
}
