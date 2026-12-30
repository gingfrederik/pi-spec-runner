/** The orchestrator's tools and events in Pi, and `start_run`. What they do is in the files next to this one. */
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Order } from "../core/after.ts";
import type { Answer } from "../core/protocol.ts";
import type { Choice } from "../core/state.ts";
import { loadState, readIntact, type RunDir, runDir, writeAtomic } from "../io/dir.ts";
import { carriedEnv } from "../io/launch.ts";
import { holds, type Owner, takeLease } from "../io/lease.ts";
import { currentMux, type Multiplexer, multiplexer } from "../io/mux.ts";
import { ROLE_ENTRY } from "../role.ts";
import { textResult } from "../step/tools.ts";
import { notedText, orchestratorText, orderedText, statusText } from "./ask.ts";
import { RunHost } from "./host.ts";
import { startRun } from "./start.ts";
import { holdStatus, type StatusTerminal } from "./status.ts";

/** For the files of runs, and the flags of every pi that a run starts. Tests and dry runs set the variables. */
const places = () => ({
	agent_dir: process.env.SPEC_RUNNER_HOME || getAgentDir(),
	flags: JSON.parse(process.env.SPEC_RUNNER_FLAGS || "[]") as string[],
	env: carriedEnv(),
});

/** The run that this process drove last. Pi can load this file again for the next session, so it is not a variable of it. */
const LAST = Symbol.for("pi-spec-runner.last-run");
const driven = globalThis as { [LAST]?: string };

/** For a session without a role: the owner may have left the orchestrator's with /new or /fork, and pi goes on, so nothing drives the run. */
export function tellLeft(ctx: ExtensionContext): void {
	const dir = driven[LAST] ? runDir(driven[LAST]) : null;
	const run = dir && loadState(dir);
	if (!run || run.ended) return;
	const driver = readIntact<Owner>(dir.owner);
	if (driver && holds(driver)) return;
	const back = `Go back to its session with /resume, or run \`/skill:spec-runner ${run.spec}\` to re-attach.`;
	ctx.ui.notify(`Nobody drives the run ${run.slug} now. ${back}`, "warning");
}

export type AttachedRun = { dir: RunDir; host: RunHost; release: () => void; lost: boolean };

export type OrchestratorSlot = {
	readonly current: AttachedRun | null;
	attach(
		role: { run: string },
		ctx: ExtensionContext,
		options?: { record?: { role: "orchestrator"; run: string; session_id: string }; throwOnHeld?: boolean },
	): Promise<boolean>;
	detach(): Promise<string | null>;
};

/** Owns the single active inline orchestrator attached to this Pi extension instance. mux: a test gives one that opens nothing in the owner's tmux or Rex. */
export function createOrchestratorSlot(pi: ExtensionAPI, mux: Multiplexer = multiplexer()): OrchestratorSlot {
	let active: AttachedRun | null = null;
	let pending: { dir: RunDir; cancel: () => void; done: Promise<string | null> } | null = null;
	let detaching: Promise<string | null> | null = null;
	let wired = false;
	let closed = false;

	const ensureWired = () => {
		if (wired) return;
		wired = true;
		addTools(pi, () => active);
		follow(pi, () => active);
	};

	const detachActive = async (): Promise<string | null> => {
		let last: string | null = null;
		while (detaching || active) {
			if (detaching) {
				last = await detaching;
				continue;
			}
			const entry = active!;
			active = null;
			const work = (async () => {
				try {
					await entry.host.stop();
				} finally {
					entry.release();
				}
				return entry.lost ? null : entry.dir.root;
			})();
			detaching = work;
			try {
				last = await work;
			} finally {
				if (detaching === work) detaching = null;
			}
		}
		return last;
	};

	const detach = async (): Promise<string | null> => {
		let pendingLast: string | null = null;
		let activeLast: string | null = null;
		while (pending || detaching || active) {
			if (pending) {
				const p = pending;
				p.cancel();
				const last = await p.done;
				if (last) pendingLast = last;
			} else {
				activeLast = await detachActive();
			}
		}
		return pendingLast ?? activeLast;
	};

	// The owner can reload or leave the session while the lease is still being taken. Pi waits for this handler,
	// so the next session finds the lease free.
	pi.on("session_shutdown", async () => {
		closed = true;
		const last = await detach();
		if (last) driven[LAST] = last;
		else delete driven[LAST];
	});

	const attach: OrchestratorSlot["attach"] = async (role, ctx, { record, throwOnHeld = false } = {}) => {
		if (closed) return false;
		const dir = runDir(role.run);
		// Before the lease, which would make that folder.
		if (!loadState(dir)) {
			const msg = `There is no run in ${dir.root}.`;
			if (throwOnHeld) throw new Error(msg);
			ctx.ui.notify(msg, "warning");
			return false;
		}
		// Drain any in-flight pending attach or detach, and detach upfront when re-attaching the same run so prev.release() cannot delete the new lease.
		while (pending || detaching || (active && active.dir.root === dir.root)) {
			if (pending) {
				const p = pending;
				p.cancel();
				await p.done;
			} else {
				await detachActive();
			}
			if (closed) return false;
		}

		let cancelled = false;
		const lost: { by: Owner | null } = { by: null };
		let host: RunHost | null = null;
		const onLost = (by: Owner) => {
			lost.by = by;
			if (active?.host === host) active.lost = true;
			void host?.stop();
			ctx.ui.notify(`Process ${by.pid} drives this run now. Use its tab.`, "warning");
		};
		let resolveDone!: (last: string | null) => void;
		const done = new Promise<string | null>((resolve) => {
			resolveDone = resolve;
		});
		const token = {
			dir,
			cancel: () => {
				cancelled = true;
			},
			done,
		};
		pending = token;

		let lastIfCancelled: string | null = null;
		let release = () => {};
		try {
			const taken = await takeLease(dir.owner, ctx.sessionManager.getSessionId(), onLost);
			if ("lease" in taken) {
				let released = false;
				release = () => {
					if (released) return;
					released = true;
					taken.lease.release();
				};
			}
			if (cancelled || closed) {
				if ("lease" in taken) {
					if (!lost.by) {
						if (closed && record) pi.appendEntry(ROLE_ENTRY, record);
						lastIfCancelled = dir.root;
					}
					release();
				}
				return false;
			}
			if ("held_by" in taken) {
				if (throwOnHeld) throw new Error(`Process ${taken.held_by.pid} drives this run. Use its tab.`);
				ctx.ui.notify(`Process ${taken.held_by.pid} drives this run. Use its tab.`, "warning");
				return false;
			}
			if (lost.by) {
				release();
				if (throwOnHeld) throw new Error(`Process ${lost.by.pid} drives this run. Use its tab.`);
				return false;
			}

			try {
				const created = createHost(pi, ctx, dir, mux, () =>
					ctx.ui.notify(`Run \`${created.state.slug}\`: an aborted turn is stuck. Press Escape if Pi stays unresponsive.`, "warning"),
				);
				host = created;
				writeAtomic(dir.orchestrator.contract, orchestratorText(created.state, dir));
				if (active || detaching) await detachActive();
				if (cancelled || closed) {
					await created.stop();
					if (!lost.by) {
						if (closed && record) pi.appendEntry(ROLE_ENTRY, record);
						lastIfCancelled = dir.root;
					}
					release();
					return false;
				}
				if (lost.by) {
					await created.stop();
					release();
					if (throwOnHeld) throw new Error(`Process ${lost.by.pid} drives this run. Use its tab.`);
					return false;
				}
				created.start();
				if (record) pi.appendEntry(ROLE_ENTRY, record);
				ensureWired();
				active = { dir, host: created, release, lost: false };
				return true;
			} catch (e) {
				if (active?.host === host) active = null;
				await host?.stop();
				release();
				throw e;
			}
		} catch (e) {
			if (cancelled || closed) return false;
			throw e;
		} finally {
			if (pending === token) pending = null;
			resolveDone(lastIfCancelled);
		}
	};

	return {
		get current() {
			return active;
		},
		attach,
		detach,
	};
}

export function modelConfigOf(
	pi: Pick<ExtensionAPI, "getThinkingLevel">,
	ctx: Pick<ExtensionContext, "model">,
	fallbackModel: () => string,
): () => { model: string; thinking: string } {
	return () => ({
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : fallbackModel(),
		thinking: pi.getThinkingLevel(),
	});
}

/**
 * The session's terminal, when it takes a program status. Null without a TUI. Never throws.
 * Pi gives an extension its TUI only where it makes a component, so a widget without a line is set and removed at once.
 */
export function terminalOf(ctx: ExtensionContext): StatusTerminal | null {
	if (ctx.mode !== "tui") return null;
	try {
		let terminal: Partial<StatusTerminal> | null | undefined;
		ctx.ui.setWidget("spec-runner-status", (tui) => {
			terminal = (tui as { terminal?: Partial<StatusTerminal> | null }).terminal;
			return { render: () => [], invalidate() {} };
		});
		ctx.ui.setWidget("spec-runner-status", undefined);
		return typeof terminal?.setProgramStatus === "function" ? (terminal as StatusTerminal) : null;
	} catch {
		return null;
	}
}

function createHost(pi: ExtensionAPI, ctx: ExtensionContext, dir: RunDir, mux: Multiplexer, stuck: () => void): RunHost {
	const terminal = terminalOf(ctx);
	const say = (content: string, triggerTurn: boolean) =>
		pi.sendMessage({ customType: "spec-runner", content, display: true }, { triggerTurn });
	const host: RunHost = new RunHost({
		root: dir.root,
		...places(),
		mux,
		model: { ask: (text) => say(text, true), abort: () => ctx.abort(), busy: () => !ctx.isIdle() },
		model_config: modelConfigOf(pi, ctx, () => host.state.model),
		show: (text) => say(text, false),
		widget: (lines) => ctx.ui.setWidget("spec-runner", lines.length ? lines : undefined),
		// Pi reports `done` after each of the model's turns: the tab says `working` until the run has ended.
		phase: terminal ? holdStatus(terminal, () => ctx.sessionManager.getSessionName()) : undefined,
		draft: () => ctx.ui.getEditorText(),
		stuck,
		// A skill's command is named `skill:<name>`.
		skills: () => pi.getCommands().filter((c) => c.source === "skill").map((c) => c.name.slice("skill:".length)),
	});
	return host;
}

/** Tells the host how the model's turns go, and injects the run's instructions into the structured system prompt. */
function follow(pi: ExtensionAPI, getActive: () => AttachedRun | null): void {
	let error: string | null = null; // of the last response
	let typed = false; // the owner has sent something that is to start a turn
	let opening = false; // a turn has begun, and the message that began it has not come yet

	const activeHost = () => {
		const current = getActive();
		return current && !current.lost ? current.host : null;
	};
	pi.on("before_agent_start", (event) => {
		const current = getActive();
		if (!current || current.lost) {
			delete event.systemPromptOptions.sections["spec-runner"];
			return;
		}
		event.systemPromptOptions.sections["spec-runner"] = orchestratorText(current.host.state, current.dir);
	});
	pi.on("agent_start", () => {
		error = null;
		opening = true;
		activeHost()?.turnStarted();
	});
	pi.on("message_update", () => activeHost()?.turnEvent());
	pi.on("message_end", ({ message }) => {
		activeHost()?.turnEvent();
		if (message.role === "assistant") error = message.errorMessage ?? null;
	});
	pi.on("tool_execution_start", () => activeHost()?.turnEvent());
	pi.on("tool_execution_update", () => activeHost()?.turnEvent());
	pi.on("tool_execution_end", ({ toolName, isError, durationMs }, ctx) => {
		const host = activeHost();
		if (!host) return;
		host.turnEvent();
		// Without a duration the tool did not run: Pi refused the call, because it breaks the schema.
		if (DECIDING.has(toolName) && isError && durationMs === undefined && !ctx.signal?.aborted) host.refused();
	});
	pi.on("agent_settled", ({ aborted }) => {
		typed = false;
		activeHost()?.turnEnded(aborted ? "other" : error === null ? "completed" : "error");
	});

	// What the owner sends while Pi is idle counts only when its message comes: another extension can take it, or it fails.
	pi.on("input", ({ source, streamingBehavior }) => {
		if (!streamingBehavior) typed = source === "interactive";
		else if (source === "interactive") activeHost()?.ownerSpoke();
	});
	// The first one of a turn began it; the later ones were queued. Pi can put an update of its system prompt before it.
	pi.on("message_start", ({ message }) => {
		if (!opening || (message.role !== "user" && message.role !== "custom")) return;
		opening = false;
		if (typed && message.role === "user") activeHost()?.ownerSpoke();
		typed = false;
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
const check = Type.Object({
	name: Type.String(),
	source: Type.String({ description: "The file that asks for this check." }),
	command: Type.Optional(Type.String({ description: "Runs in the root of a worktree. Exit code 0 is green." })),
	prompt: Type.Optional(
		Type.String({ description: "What a session of its own is told, for example `/skill:<name>`. Give this or `command`." }),
	),
	at: Type.Optional(
		Type.Array(StringEnum(["plan", "end"]), {
			description: "`plan`: before every merge, the default. `end`: once on the finished integration branch.",
		}),
	),
	paths: Type.Optional(list("Run it only when the diff touches one of these. Leave it out when it always runs.")),
	fresh: Type.Optional(Type.Boolean({ description: "true when the repo says that a result must not be reused. Default: false." })),
	timeout_min: Type.Optional(Type.Number({ description: "Minutes. Default: 60." })),
});
const checks = Type.Array(check, { description: "Every check that the repo asks for, before a merge or at the end. [] when it asks for none." });
/** The parameter `setup` of each tool that can change the setup during the run. */
const setupPatch = Type.Optional(
	Type.Object(
		{
			install_command: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "For example `npm ci`. null for none." })),
			env: Type.Optional(
				Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]), {
					description: "Variables for every session and check: a string sets one, null removes it. The others stay. Checks that ran before run again.",
				}),
			),
			checks: Type.Optional(
				Type.Array(check, {
					description:
						"Only the checks that change, each with all its fields: one that is named replaces the check of its name, or is added, and a " +
						"field that is left out gets its default, not what the check has. `run_status` shows the checks as they are. None is removed.",
				}),
			),
			max_lanes: Type.Optional(
				Type.Union([Type.Number(), Type.Null()], { description: "The cap on concurrent plans (positive integer), null for none. Plans that run keep their lanes." }),
			),
			pi_flags: Type.Optional(list("Replaces the flags for the `pi` of every step. [] for none; leave it out when they stay.")),
		},
		{
			description:
				"Changes the setup from now on. A field that is left out stays as it is. In `run_resolve` only with `again` or `repair`: " +
				"the failed work is done again with it. A step that runs already does not see it.",
		},
	),
);
const plans = Type.Array(
	Type.Object({
		slug: Type.String({ description: "Lowercase words joined by dashes. It becomes part of a branch name." }),
		scope: Type.String({ description: "What the plan covers of the spec, and what the spec cannot say." }),
		depends_on: Type.Array(Type.Number(), { description: "The numbers of the plans that must merge before this one starts. [] for none." }),
		paths: list('The files and directories it will write, relative to the repo\'s root ("." when unsure). [] only when the run is limited to 1 lane.'),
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
const DECIDING = new Set(["run_setup", "run_plans", "run_answer", "run_compare", "run_stop_check", "run_resolve", "run_finish"]);
// "model-only": `terminate` has no effect in a codemode script. One after the other: a second answer has to find the first one applied.
const ALL = { exposure: "model-only", executionMode: "sequential" } as const;

function addTools(pi: ExtensionAPI, getActive: () => AttachedRun | null): void {
	const currentHost = (): RunHost => {
		const current = getActive();
		if (!current) throw new Error("No spec-runner run is attached to this session.");
		if (current.lost) throw new Error("This is not recorded: this session lost its lease and no longer drives this run.");
		return current.host;
	};
	const failOn = (problems: string[]) => {
		if (problems.length) throw new Error(problems.join("\n"));
	};
	const decide = (answer: Answer) => {
		failOn(currentHost().answer(answer));
		return { ...textResult("Applied. End your turn."), terminate: true };
	};

	const take = (order: Order, choices?: Choice[]) => {
		const host = currentHost();
		const before = host.state;
		failOn(host.order(order, choices));
		return textResult(orderedText(before, order));
	};

	pi.registerTool({
		name: "run_setup",
		label: "Settle the setup",
		description: "Answer the decision `setup`: what the sessions and checks of this repo need.",
		parameters: Type.Object({
			install_command: Type.Union([Type.String(), Type.Null()], { description: "For example `npm ci`. null when the repo needs none." }),
			checks,
			env: env("For every session and check. Usually {}."),
			lane_env: Type.Array(env("The variables of one lane."), { description: "One object per lane, at least one (use [{}] when lanes need no extra variables)." }),
			max_lanes: Type.Optional(
				Type.Union([Type.Number(), Type.Null()], {
					description: "Optional cap on concurrent plans (positive integer), or null/omitted for unlimited (or lane_env.length when lane_env defines resource slots).",
				}),
			),
			pi_flags: list("More flags for the `pi` of every step. Usually []."),
			choices,
		}),
		...ALL,
		async execute(_id, { choices, checks, ...rest }) {
			return decide({ kind: "setup", setup: { ...rest, checks }, choices });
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
			// Models also give the one that they should leave out, as an empty list.
			if (plans && changes && !plans.length) plans = undefined;
			else if (plans && changes && !changes.length) changes = undefined;
			if (plans && !changes) return decide({ kind: "split", plans, choices });
			if (changes && !plans) return decide({ kind: "revise", changes, choices });
			const why = "Give either `plans` for a split or `changes` for a revision, and leave out the other one.";
			throw new Error([why, ...currentHost().refused()].join("\n"));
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
		name: "run_resolve",
		label: "Resolve a problem",
		description: "Answer the decision `problem`: what happens after something failed. The decision's message says which answers this problem takes.",
		parameters: Type.Object({
			do: StringEnum(["again", "repair", "accept", "drop", "halt"]),
			why: Type.String({ description: "What your answer rests on. The owner reads it in the report." }),
			note: Type.Optional(Type.String({ description: "Only with `again` or `repair` for a step: what the step that is done again has to know this time. It goes into its prompt." })),
			instructions: Type.Optional(
				Type.String({ description: "Required with `repair`, and only with it: what the repair step has to do. It does not see your session." }),
			),
			setup: setupPatch,
		}),
		...ALL,
		async execute(_id, params) {
			return decide({ kind: "problem", ...params });
		},
	});
	pi.registerTool({
		name: "run_finish",
		label: "Finish the run",
		description: "Answer the decision `finish`: the first lines of the report, what is left to the owner, and key choices.",
		parameters: Type.Object({
			opening: Type.String({ description: "At most 5 lines: what was built, and what to look at first." }),
			labels: Type.Optional(env("From each English word of the report to its translation. Required unless the report is in English.")),
			owner_tasks: Type.Optional(
				Type.Array(
					Type.Object({
						text: Type.String({ description: "What the owner has to do, in one short line." }),
						from: Type.Array(Type.Number(), { description: "The numbers of the items that it stands for." }),
					}),
					{ description: "What only the owner can do, each thing once. Required when the message numbers items." },
				),
			),
			no_tasks: Type.Optional(
				Type.Array(
					Type.Object({
						item: Type.Number({ description: "The item's number." }),
						why: Type.String({ description: "Why the owner has nothing to do." }),
					}),
					{ description: "The items that are no work for the owner. Every number is in one of the two lists, once." },
				),
			),
			key_choices: Type.Optional(
				Type.Array(
					Type.Object({
						choice: Type.String({ description: "Short title of what was decided, in the report's language." }),
						reason: Type.String({ description: "Concise one-line reason." }),
						alternatives: Type.Optional(list("Notable alternatives considered, if any. Leave out or [] when none.")),
						from: Type.Array(Type.Number(), { description: "The numbers of the recorded choice items this covers." }),
					}),
					{
						description:
							"Key choices that matter to the owner (leave out routine setup, lint/test tweaks, and implementation details). " +
							"Required when the message numbers choices; [] when none are notable.",
					},
				),
			),
		}),
		...ALL,
		async execute(_id, answer) {
			return decide({ kind: "finish", ...answer });
		},
	});
	pi.registerTool({
		name: "run_note",
		label: "Note what the owner said",
		description: "Record what the owner decided about this run in a message to you. It can also change pending plans and the setup. It answers no decision.",
		parameters: Type.Object({
			notes: list("One decision each, so that someone who did not read the message understands it. [] when it only changes plans. A change of the setup needs one that says why."),
			changes: changesOf("What it changes in the pending plans. [] for nothing."),
			setup: setupPatch,
			choices,
		}),
		...ALL,
		async execute(_id, note) {
			const host = currentHost();
			const before = host.state;
			failOn(host.note(note));
			return textResult(notedText(before, note.setup));
		},
	});
	pi.registerTool({
		name: "run_rule",
		label: "Go on after a ruling",
		description: "After the report: pass on what the owner decided about what halted the run, or about a plan that was dropped. It can also change the setup. The run goes on.",
		parameters: Type.Object({
			ruling: Type.String({ description: "The owner's decision, so that someone who did not read the message understands it." }),
			setup: setupPatch,
			choices,
		}),
		...ALL,
		async execute(_id, { ruling, setup, choices }) {
			return take({ do: "rule", ruling, ...(setup && { setup }) }, choices);
		},
	});
	pi.registerTool({
		name: "run_feedback",
		label: "Take the owner's feedback",
		description: "After the report: make a plan of what the owner wants to be different. The run goes on with it.",
		parameters: Type.Object({
			scope: Type.String({ description: "What the plan has to change, with everything its planner has to know." }),
			paths: list('The files and directories it will write, relative to the repo\'s root ("." when unsure). [] only when the run is limited to 1 lane.'),
			choices,
		}),
		...ALL,
		async execute(_id, { scope, paths, choices }) {
			return take({ do: "feedback", scope, paths }, choices);
		},
	});
	pi.registerTool({
		name: "run_integrate",
		label: "Merge the run",
		description: "After the report: merge the run into a local branch (defaults to the run's base branch), because the owner ordered it.",
		parameters: Type.Object({
			target_branch: Type.Optional(Type.String({ description: "Local branch to merge into. Defaults to the run's base branch." })),
		}),
		...ALL,
		async execute(_id, { target_branch }) {
			return take({ do: "integrate", ...(target_branch !== undefined && { target_branch }) });
		},
	});
	pi.registerTool({
		name: "run_status",
		label: "Show the run's status",
		description: "Show the plans, the running steps, the open problems and the open decision of this run.",
		parameters: Type.Object({}),
		...ALL,
		async execute() {
			const current = getActive();
			if (!current) throw new Error("No spec-runner run is attached to this session.");
			if (current.lost) {
				const fresh = loadState(current.dir);
				if (!fresh) throw new Error(`This session lost its lease for this run, and there is no run in ${current.dir.root}.`);
				const driver = readIntact<Owner>(current.dir.owner);
				const notice =
					driver && holds(driver)
						? `This session lost its lease; process ${driver.pid} drives this run now.`
						: "This session lost its lease and no longer drives this run.";
				return textResult(`${notice}\n\n${statusText(fresh, new Date().toISOString(), current.dir)}`);
			}
			return textResult(statusText(current.host.state, new Date().toISOString(), current.dir));
		},
	});
}

/** Registers `start_run`. */
export function offerStart(pi: ExtensionAPI, slot: OrchestratorSlot): void {
	pi.registerTool({
		name: "start_run",
		label: "Start a run",
		description:
			"Start an unattended spec-runner run inline in this session for an approved spec, or attach/show an existing run. Use it only as the spec-runner skill says.",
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
			base_branch: Type.Optional(
				Type.String({
					description: "Local branch to branch from and default merge target. Defaults to the current branch (or main/master on detached HEAD).",
				}),
			),
		}),
		...ALL,
		async execute(_id, hand, _signal, _onUpdate, ctx) {
			if (!ctx.model) throw new Error("This session has no model, and the run would use the same one. Choose one with /model first.");
			const attached = slot.current && !slot.current.lost ? { root: slot.current.dir.root, run: slot.current.host.state } : null;
			const result = await startRun(hand, {
				cwd: ctx.cwd,
				agent_dir: places().agent_dir,
				kind: currentMux(),
				model: `${ctx.model.provider}/${ctx.model.id}`,
				thinking: pi.getThinkingLevel(),
				trust: ctx.isProjectTrusted(),
				session_file: ctx.sessionManager.getSessionFile() ?? null,
				attached,
			});
			if (result.action === "attach") {
				const didAttach = await slot.attach({ run: result.dir.root }, ctx, {
					record: { role: "orchestrator", run: result.dir.root, session_id: ctx.sessionManager.getSessionId() },
					throwOnHeld: true,
				});
				if (!didAttach) throw new Error(`Could not attach run in ${result.dir.root} to this session.`);
			}
			return textResult(result.text);
		},
	});
}
