/** A step's tools and events in Pi. What they decide is in the files next to this one. */
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, type TProperties, Type } from "typebox";
import type { StepKind } from "../core/state.ts";
import { liveSubagents } from "../io/subagents.ts";
import type { Draft } from "./report.ts";
import { StepSession } from "./session.ts";
import { withSwallowed } from "./swallowed.ts";
import { ask, Checks, checksText, waitLimit } from "./wait.ts";

export const textResult = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

/** Throws when the run or the step is not there. */
export function startStep(pi: ExtensionAPI, role: { run: string; step: string }, ctx: ExtensionContext): void {
	const session_id = ctx.sessionManager.getSessionId();
	const step = new StepSession(role.run, role.step, { session_id, session_file: ctx.sessionManager.getSessionFile() ?? null });
	if (step.reported || step.givenUp) return; // the owner has opened it, to see what happened: nobody waits for its report
	const checks = new Checks(step);
	let judged = false; // the running report_step call was looked at, and counted when it was refused
	let unread = new Map<string, string>(); // by call: what the model wrote, when that was no JSON and Pi made {} of it
	let sent: unknown; // the arguments of the running report_step call, as the model meant them
	const parameters = reportSchema(step.place().step.kind);
	const asMeant = (args: unknown) => withSwallowed(args, Object.keys(parameters.properties));

	// "model-only": `terminate` has no effect in a codemode script.
	pi.registerTool({
		name: "report_step",
		label: "Report step",
		description:
			"Report how this step ended. Call it alone and last: a good report closes the session. A report that does not hold comes back with what to change.",
		parameters,
		prepareArguments: (args) => asMeant(args) as Static<typeof parameters>,
		exposure: "model-only",
		executionMode: "sequential", // so that a call after it in the same message finds the step over
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const refused = step.report(params as Draft);
			judged = true;
			if (refused !== null) throw new Error(refused);
			ctx.shutdown();
			return { ...textResult("Reported. The step is over."), terminate: true };
		},
	});
	pi.registerTool({
		name: "ask_run",
		label: "Ask the run",
		description: "Ask the run's orchestrator one question and wait for its answer. Your contract says when to ask. Say what you would do without an answer.",
		parameters: Type.Object({ question: Type.String({ description: "With everything needed to answer it: the orchestrator does not see your session." }) }),
		exposure: "model-only",
		async execute(_id, { question }, signal, _onUpdate, ctx) {
			if (!question.trim()) throw new Error("The question is empty.");
			const answer = await ask(step, question, waitLimit(ctx.model?.provider), signal);
			return textResult(answer ?? "Still waiting. Call ask_run again with the same question.");
		},
	});
	pi.registerTool({
		name: "run_checks",
		label: "Run checks",
		description:
			"Run the check commands that the repo asks for before a merge, and wait for their results. Commit first: only results of a clean worktree are kept and not run again.",
		parameters: Type.Object({ names: Type.Optional(Type.Array(Type.String(), { description: "Only these checks. Default: all." })) }),
		exposure: "model-only",
		async execute(_id, { names }, signal, _onUpdate, ctx) {
			return textResult(checksText(await checks.run(names, waitLimit(ctx.model?.provider), signal)));
		},
	});

	pi.on("tool_call", () => {
		// `terminate` of the report alone does not end a turn in which the model called another tool.
		if (step.reported) return { block: true, terminate: true, reason: "This step has reported and is over. Do nothing more." };
	});
	pi.on("tool_execution_start", ({ toolCallId: id, toolName: name, args }) => {
		if (name === "report_step") sent = unread.get(id) ?? asMeant(args);
		step.seen({ tools: [...step.state.tools, { id, name, since: new Date().toISOString() }] });
	});
	pi.on("tool_execution_update", () => step.seen({}, true));
	pi.on("tool_execution_end", ({ toolCallId, toolName, isError, result }, ctx) => {
		step.seen({ tools: step.state.tools.filter((tool) => tool.id !== toolCallId) });
		if (toolName !== "report_step") return;
		const counted = judged;
		judged = false;
		if (counted || !isError || step.reported || ctx.signal?.aborted) return;
		// Pi refused the call, because it breaks the schema, or it could not be looked at.
		const why = result.content.map((part: { text?: string }) => part.text ?? "").join("\n");
		if (step.refuse(why, sent) !== null) return;
		ctx.shutdown();
		ctx.abort(); // calls that break the schema do not reach `tool_call` and cannot be blocked
	});

	pi.on("message_update", () => step.seen({}, true));
	pi.on("message_end", ({ message }) => {
		if (message.role !== "assistant") return;
		unread = new Map(message.content.flatMap((part) => (part.type === "toolCall" && part.argumentsError ? [[part.id, part.argumentsError]] : [])));
		step.seen({ error: message.errorMessage ?? null, ...(!message.errorMessage && { answered: new Date().toISOString() }) });
	});
	pi.on("agent_start", () => step.seen({ busy: true }));
	pi.on("agent_before_settle", (event, ctx) => {
		step.seen({ ending: event.outcome });
		// After an error others continue the session, and a live subagent wakes it when it is done.
		if (step.reported || event.continue || event.outcome !== "completed" || liveSubagents(session_id).length) return;
		const content = step.remind();
		if (content === null) return ctx.shutdown();
		return { entries: [...event.entries, { type: "custom_message", customType: "spec-runner", content, display: true }], continue: true };
	});
	pi.on("agent_settled", ({ aborted }) => {
		step.seen({ busy: false, tools: [], ...(aborted && { ending: "aborted" }) }); // an aborted run has no agent_before_settle
	});
	pi.on("session_shutdown", () => checks.stop());
}

/** The fields of the step's kind are optional here, because only a finished step needs them: `checkReport` asks for them. */
function reportSchema(kind: StepKind) {
	const list = (description: string) => Type.Array(Type.String(), { description });
	return Type.Object({
		status: StringEnum(["done", "blocked", "failed", "stop"], {
			description:
				"done: finished. blocked: you cannot go on, for a reason outside your step. failed: you tried and it does not work. stop: a stop point of the spec is met.",
		}),
		summary: Type.String({ description: "What you did and how it ended. When it is not done: why." }),
		commits: list("Hashes only, [] for none."),
		decisions: list("What you decided yourself, each with its reason. [] for nothing."),
		manual_checks: list("What only the owner can check or do, after the whole run. [] for nothing."),
		notes: Type.String({ description: "What the next steps should know. Can be empty." }),
		stop: Type.Optional(
			Type.Object(
				{
					words: Type.String({ description: "The stop point, copied from the spec." }),
					evidence: Type.String({ description: "What you saw that meets it." }),
				},
				{ description: "Required when status is stop. Leave it out otherwise." },
			),
		),
		...(kind !== "audit" && { findings: findingsSchema(kind) }),
		...OF_KIND[kind],
	});
}

const whenDone = (about: string) => ({ description: `${about} Required when status is done.` });

function findingsSchema(kind: StepKind) {
	const by_check = kind === "check" ? "by the check's own words the work must not merge like this, or " : "";
	const finding = Type.Object({
		text: Type.String({ description: "What is wrong, and where." }),
		category: Type.String({ description: "For example correctness, requirement, tests, style." }),
		blocking: Type.Boolean({ description: `true when ${by_check}for a correctness problem or a failed requirement of the spec or the plan.` }),
	});
	const about =
		kind === "review" || kind === "check"
			? whenDone("What you found, [] for nothing.")
			: { description: "Something broken, or much worse than before, that you saw and did not fix. Leave it out for nothing." };
	return Type.Optional(Type.Array(finding, about));
}

const ANSWERS = Type.Optional(
	Type.Array(
		Type.Object({
			id: Type.String({ description: "The finding's id, such as F1." }),
			result: StringEnum(["fixed", "rejected", "deferred"], { description: "deferred: only for one that is not blocking." }),
			detail: Type.String({ description: "The commit that fixes it, or the reason." }),
		}),
		whenDone("One answer for each open finding."),
	),
);
const OF_KIND: Partial<Record<StepKind, TProperties>> = {
	plan: {
		plan_path: Type.Optional(Type.String(whenDone("The plan file you wrote."))),
		recommended_executor: Type.Optional(StringEnum(["subagent-driven-development", "executing-plans"], whenDone("The skill that should execute the plan."))),
		recommended_executor_reason: Type.Optional(Type.String(whenDone("Why that one."))),
	},
	review: {
		rechecked: Type.Optional(
			Type.Array(
				Type.Object({
					id: Type.String({ description: "The finding's id, such as F1." }),
					holds: Type.Boolean({ description: "true: the fix, or the reason to reject the finding, is right." }),
					why: Type.String({ description: "Why it does not hold. Can be empty when it holds." }),
				}),
				{ description: "One entry for each earlier finding that was fixed or rejected and that no review has confirmed. Leave it out when there is none." },
			),
		),
	},
	fix: { answers: ANSWERS },
	repair: { answers: ANSWERS },
	redfix: { answers: ANSWERS },
	check: {
		not_checked: Type.Optional(Type.Array(Type.String(), { description: "What the check asks for and you could not check, each with the reason." })),
		evidence: Type.Optional(Type.Array(Type.String(), { description: "Files that show what you saw." })),
	},
	audit: {
		audit_file: Type.Optional(Type.String(whenDone("The file you wrote the audit to."))),
		gaps: Type.Optional(Type.Array(Type.String(), whenDone("What the spec asks for and is not there, [] for nothing."))),
	},
};
