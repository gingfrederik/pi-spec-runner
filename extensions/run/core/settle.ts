/** What the model's answer to a decision means. */
import { newPlan } from "./plans.ts";
import type { Answer, Decision } from "./protocol.ts";
import type { RunState, Time } from "./state.ts";

type AnswerTo<K extends Decision["kind"]> = Extract<Answer, { kind: K }>;

/** Changes `s`. The answer was checked before (`answerProblems`). */
export function settle(s: RunState, decision: Decision, answer: Answer | null, _at: Time): void {
	if (answer && "choices" in answer) s.choices.push(...answer.choices);
	switch (decision.kind) {
		case "setup":
			s.setup = (answer as AnswerTo<"setup">).setup;
			return;
		case "split":
			s.plans = (answer as AnswerTo<"split">).plans.map((draft, i) => newPlan(i + 1, "split", draft));
			return;
	}
}
