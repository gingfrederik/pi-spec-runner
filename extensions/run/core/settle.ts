/** What the model's answer to a decision means. */
import { newCheck, problemWhenRed, runAt } from "./checks.ts";
import { oneLine, utc } from "./markdown.ts";
import { ownerItems } from "./outcome.ts";
import { changePlans, haltAt, newPlan, openAuditStop, openStop, planOf, stopRun } from "./plans.ts";
import { addProblem, resolve } from "./problems.ts";
import type { Answer, Decision } from "./protocol.ts";
import { leaveUnfinished } from "./reports.ts";
import { changeSetup } from "./setup.ts";
import type { RunState, Time } from "./state.ts";

type AnswerTo<K extends Decision["kind"]> = Extract<Answer, { kind: K }>;

const NO_ANSWER = "The orchestrator's model gave no answer that could be applied.";
export const FALLBACK_ANSWER = "No answer came to your question. Report `blocked`, with the question in your summary.";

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
		case "setup": {
			const { max_lanes, ...rest } = (answer as AnswerTo<"setup">).setup;
			s.setup = { ...rest, ...(max_lanes !== undefined && { max_lanes }), checks: rest.checks.map(newCheck) };
			return;
		}
		case "split":
			s.plans = (answer as AnswerTo<"split">).plans.map((draft, i) => newPlan(i + 1, "split", draft));
			return;
		case "stop_check": {
			const { met, evidence } = answer as AnswerTo<"stop_check">;
			if (decision.plan === null) return settleAuditStop(s, met, evidence, at);
			recordStopCheck(s, `plan ${decision.plan}`, met, evidence);
			const plan = planOf(s, decision.plan);
			const stop = openStop(s, plan);
			if (stop) {
				if (met) return stopRun(s, plan, stop, at);
				const what = `${stop.step} stopped: ${stop.evidence}. No stop point of the spec: ${evidence}`;
				return void addProblem(s, { plan: plan.n, kind: "step", step: stop.step, what }, at);
			}
			plan.stop_met = met;
			if (met) haltAt(s, { why: "stop_point", plan: plan.n, words: plan.stop_point, evidence, at });
			return;
		}
		case "compare": {
			const { new_reason, why } = answer as AnswerTo<"compare">;
			runAt(s, decision.plan)?.compared.push({ check: decision.check, new_reason, why });
			if (typeof decision.plan === "number") problemWhenRed(s, planOf(s, decision.plan), at);
			return;
		}
		case "problem": {
			const { setup, ...resolution } = answer as AnswerTo<"problem">;
			if (setup) changeSetup(s, setup, { problem: decision.id, why: resolution.why }, at); // first: the failed work is done again with it
			return resolve(s, decision.id, resolution, at);
		}
		case "revise":
			changePlans(s, (answer as AnswerTo<"revise">).changes);
			planOf(s, decision.plan).revision = "done";
			return;
		case "finish": {
			const { opening, labels, owner_tasks, no_tasks, key_choices } = answer as AnswerTo<"finish">;
			const tasks = (owner_tasks ?? []).map(({ text }) => oneLine(text));
			const curated = key_choices?.map(({ choice, reason, alternatives = [] }) => ({
				choice: oneLine(choice),
				reason: oneLine(reason),
				alternatives: alternatives.map(oneLine).filter(Boolean),
			}));
			s.opening = {
				text: opening,
				...(labels && { labels }),
				...((owner_tasks || no_tasks) && { owner_tasks: tasks }),
				...(curated && { key_choices: curated }),
			};
			return;
		}
	}
}

function recordStopCheck(s: RunState, where: string, met: boolean, evidence: string): void {
	s.choices.push({ choice: `The stop point at ${where} counts as ${met ? "met" : "not met"}.`, reason: evidence, alternatives: [] });
}

/** Not met, the audit or the session of the end check counts as unfinished. */
function settleAuditStop(s: RunState, met: boolean, evidence: string, at: Time): void {
	const audit = s.audits.at(-1);
	const stop = openAuditStop(s);
	if (!audit || !stop) return;
	recordStopCheck(s, stop.step, met, evidence);
	if (met) return stopRun(s, null, stop, at);
	audit.checked_stops.push(stop.step);
	leaveUnfinished(audit);
}

/** The careful answer where one exists: a wrong guess must not let work merge or a stop point pass. */
function fallBack(s: RunState, decision: Decision, at: Time): void {
	const record = (choice: string) =>
		s.choices.push({ choice, reason: NO_ANSWER, alternatives: [] });
	const settled = (choice: string, answer: Answer) => {
		record(choice);
		settle(s, decision, answer, at);
	};
	const haltBeforePlans = (why: "setup" | "split", evidence: string) => {
		// With its time: it can go on after a ruling.
		record(`At ${utc(at)} the run ended before its first plan.`);
		haltAt(s, { why, plan: null, words: null, evidence, at });
	};
	switch (decision.kind) {
		case "answer":
			return settled(`Question ${decision.question} got no answer: its step was told to report \`blocked\`.`, {
				kind: "answer", text: FALLBACK_ANSWER, choices: [],
			});
		case "setup":
			return haltBeforePlans("setup", "it is not known what the repo checks, so nothing can be verified");
		case "split":
			return haltBeforePlans("split", "the spec was not split into plans, so no plan can start");
		case "stop_check": // settling it records the choice
			return settle(s, decision, { kind: "stop_check", met: true, evidence: "nobody could say whether it is met" }, at);
		case "compare": {
			const { plan } = decision;
			const target = plan === "main" ? s.deliveries.find((d) => d.d === decision.run)?.target : undefined;
			const where =
				plan === "end"
					? "at the end of the run"
					: plan === "main"
						? target ? `at the merge into \`${target}\`` : "at the merge into the main branch"
						: `of plan ${plan}`;
			return settled(`The red check ${decision.check} ${where} counts as a new failure.`, {
				kind: "compare", new_reason: true, why: "nobody compared it",
			});
		}
		case "problem": // resolving it records the choice
			return resolve(s, decision.id, { do: "halt", why: NO_ANSWER }, at);
		case "revise":
			return settled(`The later plans stayed as they were after plan ${decision.plan}.`, {
				kind: "revise", changes: [], choices: [],
			});
		case "finish":
			// With its time: a later report can have some.
			record(`The report of ${utc(at)} has no opening lines${ownerItems(s).length ? ", and lists what only you can do as the steps wrote it" : ""}.`);
			s.opening = { text: null };
	}
}
