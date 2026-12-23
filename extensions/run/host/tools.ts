/** The orchestrator's tools and events in Pi, and `start_run`. What they do is in the files next to this one. */
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Answer } from "../core/protocol.ts";
import { loadState, runDir } from "../io/dir.ts";
import { carriedEnv } from "../io/launch.ts";
import { type Owner, takeLease } from "../io/lease.ts";
import { currentMux, multiplexer } from "../io/mux.ts";
import { textResult } from "../step/tools.ts";
import { statusText } from "./ask.ts";
import { RunHost } from "./host.ts";
import { isOutage } from "./outage.ts";
import { startRun } from "./start.ts";

const STOPS_MS = 10_000; // how long the host may take to stop in a pi that hangs

/** For the files of runs, and the flags of every pi that a run starts. Tests and dry runs set the variables. */
const places = () => ({
	agent_dir: process.env.SPEC_RUNNER_HOME ?? getAgentDir(),
	flags: JSON.parse(process.env.SPEC_RUNNER_FLAGS ?? "[]") as string[],
	env: carriedEnv(),
});

/** Drives the run from this session, unless another process does. Throws when there is no run. */
export async function startOrchestrator(pi: ExtensionAPI, role: { run: string }, ctx: ExtensionContext): Promise<void> {
	const dir = runDir(role.run);
	if (!loadState(dir)) throw new Error(`There is no run in ${dir.root}.`); // before the lease, which would make that folder
	const at = places();

	const lost = (by: Owner) => {
		void host.stop();
		ctx.ui.notify(`Process ${by.pid} drives this run now. Use its tab.`, "warning");
	};
	// Also for a run that has ended: the launch file takes a pi without a fresh lease for one that hangs.
	const taken = await takeLease(dir.owner, ctx.sessionManager.getSessionId(), lost);
	if ("held_by" in taken) return ctx.ui.notify(`Process ${taken.held_by.pid} drives this run. Use its tab.`, "warning");

	const letGo = async () => {
		await host.stop();
		taken.lease.release();
	};
	let closed = false;
	pi.on("session_shutdown", () => {
		closed = true;
		return letGo();
	});
	/** The launch file opens the session again after an error. Nothing that hangs here may keep this pi from its end. */
	const endPi = () => {
		// Pi closes a session only after its turn has ended. Then nothing hangs any more, and the owner wants to leave this one.
		const end = () => void (closed || process.exit(1));
		setTimeout(end, STOPS_MS);
		letGo().then(end, end);
	};

	const say = (content: string, triggerTurn: boolean) =>
		pi.sendMessage({ customType: "spec-runner", content, display: true }, { triggerTurn });
	const host = new RunHost({
		root: dir.root,
		...at,
		mux: multiplexer(),
		model: { ask: (text) => say(text, true), abort: () => ctx.abort(), busy: () => !ctx.isIdle() },
		show: (text) => say(text, false),
		draft: () => ctx.ui.getEditorText(),
		stuck: endPi,
	});
	addTools(pi, host);
	follow(pi, host);
	host.start();
}

/** Tells the host how the model's turns go. */
function follow(pi: ExtensionAPI, host: RunHost): void {
	let error: string | null = null; // of the last response
	let typed = false; // the owner has sent something that is to start a turn

	pi.on("agent_start", () => {
		error = null;
		host.turnStarted();
	});
	pi.on("message_update", () => host.turnEvent());
	pi.on("message_end", ({ message }) => {
		host.turnEvent();
		if (message.role === "assistant") error = message.errorMessage ?? null;
	});
	pi.on("tool_execution_start", () => host.turnEvent());
	pi.on("tool_execution_update", () => host.turnEvent());
	pi.on("tool_execution_end", ({ toolName, isError, durationMs }, ctx) => {
		host.turnEvent();
		// Without a duration the tool did not run: Pi refused the call, because it breaks the schema.
		if (DECIDING.has(toolName) && isError && durationMs === undefined && !ctx.signal?.aborted) host.refused();
	});
	pi.on("agent_settled", ({ aborted }) => {
		if (aborted) return host.turnEnded("other");
		host.turnEnded(error === null ? "completed" : isOutage(error) ? "outage" : "other");
	});

	// Another extension can still take what the owner sent while Pi was idle. Then no turn starts, and no message of his comes.
	pi.on("input", ({ source, streamingBehavior }) => {
		if (source !== "interactive") return;
		if (streamingBehavior) host.ownerSpoke();
		else typed = true;
	});
	pi.on("message_start", ({ message }) => {
		if (message.role !== "user" || !typed) return;
		typed = false;
		host.ownerSpoke();
	});
}

const list = (description: string) => Type.Array(Type.String(), { description });
const env = (description: string) => Type.Record(Type.String(), Type.String(), { description });
const choices = Type.Array(
	Type.Object({
		choice: Type.String({ description: "What you decided." }),
		reason: Type.String(),
		alternatives: list("What else was possible. [] for nothing."),
	}),
	{ description: "What you decided here for the owner. [] for nothing." },
);
const stopPoint = Type.Union([Type.String(), Type.Null()], {
	description: "The stop point of the spec that ends this plan, in the spec's own words. null when it has none.",
});
const checks = Type.Array(
	Type.Object({
		name: Type.String(),
		source: Type.String({ description: "The file that asks for this check." }),
		command: Type.String({ description: "Runs in the root of a worktree. Exit code 0 is green." }),
		paths: Type.Optional(list("Run it only when the diff touches one of these. Leave it out when it always runs.")),
		fresh: Type.Optional(Type.Boolean({ description: "true when the repo says that a result must not be reused. Default: false." })),
		timeout_min: Type.Optional(Type.Number({ description: "Minutes. Default: 60." })),
	}),
	{ description: "Every check that the repo asks for before a merge. [] when it asks for none." },
);
const plans = Type.Array(
	Type.Object({
		slug: Type.String({ description: "Lowercase words joined by dashes. It becomes part of a branch name." }),
		scope: Type.String({ description: "What the plan covers of the spec, and what the spec cannot say." }),
		depends_on: Type.Array(Type.Number(), { description: "The numbers of the plans that must merge before this one starts. [] for none." }),
		paths: list("The files and directories it will write, relative to the repo's root. [] when the run has one lane."),
		stop_point: stopPoint,
	}),
	{ description: "All plans of the run, in their order: the answer to a `split`. Leave it out otherwise." },
);
const changesOf = (description: string) =>
	Type.Array(
		Type.Object({
			n: Type.Number({ description: "The number of a pending plan." }),
			carry: list("What this plan has to know or do besides its scope. [] for nothing."),
			scope: Type.Optional(Type.String({ description: "Replaces the scope." })),
			depends_on: Type.Optional(Type.Array(Type.Number(), { description: "Replaces the dependencies." })),
			paths: Type.Optional(list("Replaces the paths.")),
			stop_point: Type.Optional(stopPoint),
		}),
		{ description },
	);

/** The tools that answer a decision. */
const DECIDING = new Set(["run_setup", "run_plans", "run_answer", "run_compare", "run_stop_check", "run_finish"]);
// "model-only": `terminate` has no effect in a codemode script. One after the other: a second answer has to find the first one applied.
const ALL = { exposure: "model-only", executionMode: "sequential" } as const;

function addTools(pi: ExtensionAPI, host: RunHost): void {
	const failOn = (problems: string[]) => {
		if (problems.length) throw new Error(problems.join("\n"));
	};
	const decide = (answer: Answer) => {
		failOn(host.answer(answer));
		return { ...textResult("Applied. End your turn."), terminate: true };
	};

	pi.registerTool({
		name: "run_setup",
		label: "Settle the setup",
		description: "Answer the decision `setup`: what the sessions and checks of this repo need.",
		parameters: Type.Object({
			install_command: Type.Union([Type.String(), Type.Null()], { description: "For example `npm ci`. null when the repo needs none." }),
			checks,
			env: env("For every session and check. Usually {}."),
			lane_env: Type.Array(env("The variables of one lane."), { description: "One object per lane, 1 or 2, and the first is {}." }),
			pi_flags: list("More flags for the `pi` of every step. Usually []."),
			choices,
		}),
		...ALL,
		async execute(_id, { choices, checks, ...rest }) {
			const filled = checks.map((check) => ({ paths: [], fresh: false, timeout_min: 60, ...check }));
			return decide({ kind: "setup", setup: { ...rest, checks: filled }, choices });
		},
	});
	pi.registerTool({
		name: "run_plans",
		label: "Settle the plans",
		description: "Answer the decision `split` with `plans`, or the decision `revise` with `changes`. Give one of the two.",
		parameters: Type.Object({
			plans: Type.Optional(plans),
			changes: Type.Optional(
				changesOf("What changes in the pending plans: the answer to a `revise`, [] when nothing does. Leave it out otherwise."),
			),
			choices,
		}),
		...ALL,
		async execute(_id, { plans, changes, choices }) {
			if (plans && !changes) return decide({ kind: "split", plans, choices });
			if (changes && !plans) return decide({ kind: "revise", changes, choices });
			host.refused();
			throw new Error("Give either `plans` for a split or `changes` for a revision, and leave out the other one.");
		},
	});
	pi.registerTool({
		name: "run_answer",
		label: "Answer a step",
		description: "Answer the decision `answer`: a step's question.",
		parameters: Type.Object({
			text: Type.String({ description: "What the step should do. It does not see your session." }),
			choices,
		}),
		...ALL,
		async execute(_id, answer) {
			return decide({ kind: "answer", ...answer });
		},
	});
	pi.registerTool({
		name: "run_compare",
		label: "Compare a red check",
		description: "Answer the decision `compare`: whether a check that was red before the run is red for a new reason.",
		parameters: Type.Object({
			new_reason: Type.Boolean({ description: "true when it fails now for a reason that it did not have in the baseline." }),
			why: Type.String({ description: "What the two logs show." }),
		}),
		...ALL,
		async execute(_id, answer) {
			return decide({ kind: "compare", ...answer });
		},
	});
	pi.registerTool({
		name: "run_stop_check",
		label: "Check a stop point",
		description: "Answer the decision `stop_check`: whether a stop point of the spec is met.",
		parameters: Type.Object({
			met: Type.Boolean({ description: "true ends the run here." }),
			evidence: Type.String({ description: "What shows whether it is met." }),
		}),
		...ALL,
		async execute(_id, answer) {
			return decide({ kind: "stop_check", ...answer });
		},
	});
	pi.registerTool({
		name: "run_finish",
		label: "Finish the run",
		description: "Answer the decision `finish`: the first lines of the report.",
		parameters: Type.Object({
			opening: Type.String({ description: "At most 5 lines: what was built, and what to look at first." }),
			labels: Type.Optional(env("From each English word of the report to its translation. Required unless the report is in English.")),
		}),
		...ALL,
		async execute(_id, answer) {
			return decide({ kind: "finish", ...answer });
		},
	});
	pi.registerTool({
		name: "run_note",
		label: "Note what the owner said",
		description: "Record what the owner decided about this run in a message to you. It answers no decision.",
		parameters: Type.Object({
			notes: list("One decision each, so that someone who did not read the message understands it. [] when it only changes plans."),
			changes: changesOf("What it changes in the pending plans. [] for nothing."),
			choices,
		}),
		...ALL,
		async execute(_id, note) {
			failOn(host.note(note));
			return textResult("Recorded.");
		},
	});
	pi.registerTool({
		name: "run_status",
		label: "Show the run's status",
		description: "Show the plans, the running steps and the open decision of this run.",
		parameters: Type.Object({}),
		...ALL,
		async execute() {
			return textResult(statusText(host.state, new Date().toISOString(), host.dir));
		},
	});
}

/** Registers `start_run`. */
export function offerStart(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "start_run",
		label: "Start a run",
		description:
			"Start an unattended spec-runner run for an approved spec, or show the one that exists. Use it only as the spec-runner skill says.",
		parameters: Type.Object({
			spec: Type.String({ description: "The path of the spec." }),
			references: Type.Array(
				Type.Object({
					path: Type.String({ description: "A file or a folder." }),
					about: Type.String({ description: "One line on what it is." }),
				}),
				{ description: "What the owner approved besides the spec, or what the spec points at. [] for nothing." },
			),
			notes: list("What was decided in this conversation and is not in the spec, one decision each. [] for nothing."),
			language: Type.String({ description: "The language that the owner writes in, for example English." }),
		}),
		...ALL,
		async execute(_id, hand, _signal, _onUpdate, ctx) {
			if (!ctx.model) throw new Error("This session has no model, and the run would use the same one. Choose one with /model first.");
			const text = await startRun(hand, {
				...places(),
				cwd: ctx.cwd,
				mux: multiplexer(),
				kind: currentMux(),
				model: `${ctx.model.provider}/${ctx.model.id}`,
				thinking: pi.getThinkingLevel(),
				trust: ctx.isProjectTrusted(),
				session_file: ctx.sessionManager.getSessionFile() ?? null,
			});
			return textResult(text);
		},
	});
}
