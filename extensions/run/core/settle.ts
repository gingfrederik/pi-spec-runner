/** What the model's answer to a decision means. */
import { blockWhenRed } from "./checks.ts";
import { block, haltAt, newPlan, planOf, stopRun } from "./plans.ts";
import type { Answer, Decision } from "./protocol.ts";
import type { RunState, Time } from "./state.ts";

type AnswerTo<K extends Decision["kind"]> = Extract<Answer, { kind: K }>;

/** Changes `s`. The answer was checked before (`answerProblems`). */
export function settle(s: RunState, decision: Decision, answer: Answer | null, at: Time): void {
	if (answer && "choices" in answer) s.choices.push(...answer.choices);
	switch (decision.kind) {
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
