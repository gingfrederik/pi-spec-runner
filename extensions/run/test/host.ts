/** A host without I/O: it drives `decide` and `apply` as the real one does, and invents every result. */
import assert from "node:assert/strict";
import { apply } from "../core/apply.ts";
import { decide } from "../core/decide.ts";
import { choiceItems, ownerItems, tipCounts } from "../core/outcome.ts";
import { finalCommit, openFindings, stepOf, toRecheck } from "../core/plans.ts";
import { problemOf } from "../core/problems.ts";
import type { Action, Answer, Decision, Facts, PlanDraft, RunEvent, Work } from "../core/protocol.ts";
import { type CheckResult, newRun, type Plan, type Resolve, type RunState, type StepReport } from "../core/state.ts";

type Without<T, K extends string> = T extends unknown ? Omit<T, K> : never;
/** A check that is named for the plans and for the end is one check. */
type Options = {
	plans: PlanDraft[];
	lanes?: number | null;
	checks?: string[];
	prompts?: string[];
	endChecks?: string[];
	endPrompts?: string[];
	baselineRed?: string[];
};

export const draft = (slug: string, x: Partial<PlanDraft> = {}): PlanDraft => ({
	slug, scope: slug, depends_on: [], paths: [], stop_point: null, ...x,
});

/** A review's findings: f0, f1, ..., the blocking ones first. */
export const blockers = (blocking: number, minor = 0) => ({
	findings: Array.from({ length: blocking + minor }, (_, i) => ({ text: `f${i}`, category: "correctness", blocking: i < blocking })),
});

export const stopAt = (words: string, in_spec = true): Partial<StepReport> => ({
	status: "stop", summary: "stopped", stop: { words, evidence: `${words}: seen`, in_spec },
});

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		Object.values(value).forEach(deepFreeze);
	}
	return value;
}

/** An answer to `finish` that leaves every item to the owner and keeps every choice, as recorded. */
export function finishAll(state: RunState): Answer {
	const items = ownerItems(state);
	const choices = choiceItems(state);
	return {
		kind: "finish",
		opening: "Done.",
		...(items.length && { owner_tasks: items.map(({ text }, i) => ({ text, from: [i + 1] })) }),
		...(choices.length && {
			key_choices: choices.map((c, i) => ({
				choice: c.source ? `${c.choice} (${c.source})` : c.choice,
				reason: c.reason || c.source!,
				alternatives: c.alternatives,
				from: [i + 1],
			})),
		}),
	};
}

/** What the run did about a problem before the orchestrator was asked: most outcomes stay as they were. */
export function asBefore(state: RunState, id: string): Answer {
	const { kind, plan, what } = problemOf(state, id)!;
	const answer = (what: Resolve, instructions?: string): Answer => ({ kind: "problem", do: what, why: "the usual answer", ...(instructions && { instructions }) });
	if (kind === "baseline") return answer(state.baseline ? "accept" : "halt");
	const repaired = state.plans.some((p) => p.n === plan && p.steps.some((s) => s.kind === "repair"));
	if (kind === "checks" && what.startsWith("red before its merge") && !repaired) return answer("repair", "Make every listed check pass.");
	return answer("drop");
}

const decisionName = (d: Decision) => ("plan" in d && d.plan !== null ? `${d.kind} p${d.plan}` : d.kind);

function nameOf(action: Action): string {
	switch (action.do) {
		case "launch": return action.step;
		case "start_plan": return `start p${action.plan} lane ${action.lane}`;
		case "verify": return "stage" in action ? `verify p${action.plan} ${action.stage}` : `verify ${action.plan}`;
		case "merge": return `merge p${action.plan}`;
		case "ask_model": return `ask ${decisionName(action.decision)}${action.reminder ? ` reminder ${action.reminder}` : ""}`;
		case "fall_back":
		case "abort_turn": return `${action.do} ${action.decision.kind}`;
		case "write_answer": return `write_answer ${action.question}`;
		default: return action.do;
	}
}

/** The checks before the merge of plan 1 are red, in a run from before: it has no list of problems. The finding F2 is open. */
export function redFromBefore(h: Host): void {
	h.holdProblems();
	h.report("p1-plan");
	h.report("p1-execute");
	h.report("p1-review1", blockers(0, 1));
	h.red["p1 merge"] = ["test"];
	h.report("p1-fix1", blockers(0, 1));
	const { problems: _, ...before } = h.state;
	h.state = { ...before, decision: null };
}

/** The same, with its `redfix` under way. */
export function atRedfix(h: Host): void {
	redFromBefore(h);
	const work = { do: "launch", step: "p1-redfix", kind: "redfix", plan: 1, round: null } as const;
	h.send({ type: "intended", work, session_id: "s-p1-redfix" });
	h.send({ type: "launched", step: "p1-redfix", handle: "@p1-redfix" });
}

export class Host {
	state: RunState;
	/** `now` is always taken from the clock. */
	facts: Facts = { now: "", behind: [], stale: [], turn_quiet_min: null, owner_present: false };
	/** Where git has the integration branch. A test that sets it is someone who commits there. */
	tip = "c0";
	t = Date.parse("2026-01-01T00:00:00Z");
	log: string[] = [];
	/** "wait": the model works on it, and its turn stays open. */
	answer: (d: Decision) => Answer | "none" | "wait" = (d) => this.answerDefault(d);
	red: Record<string, string[]> = {};
	alwaysRed: Record<string, string[]> = {};
	/** The reasons of the next baselines in turn. None left: it is done. */
	baselineFails: string[] = [];
	startFails: Record<number, { reason: string; leftover: boolean }> = {};
	mergeFails: Record<number, string> = {};
	/** What git says to each sync with the main branch in turn. None left: the main branch did not move. */
	syncs: ({ moved: boolean } | { conflict: string } | { reason: string })[] = [];
	mainFails: string | null = null;
	/** Why the checks at the end cannot be done. */
	endNotDone: string | null = null;
	opts: Required<Options>;

	constructor(opts: Options) {
		this.opts = { lanes: 1, checks: ["test"], prompts: [], endChecks: [], endPrompts: [], baselineRed: [], ...opts };
		this.state = deepFreeze(newRun({
			slug: "demo", spec: "/r/spec.md", references: [], notes: [], language: "en", owner_session: null, trust: true,
			main_checkout: "/r", main_branch: "main", integration_worktree: "/r/.worktrees/demo", base_commit: "c0",
			mux: "tmux", model: "a/b", thinking: "high", started: this.now(),
		}));
	}

	now(): string {
		return new Date(this.t).toISOString();
	}

	answerDefault(d: Decision): Answer {
		switch (d.kind) {
			case "setup": {
				const { checks: forPlan, prompts, endChecks, endPrompts } = this.opts;
				const asked = (plan: string[], end: string[]) => [...new Set([...plan, ...end])].map((name) => ({
					name, source: "AGENTS.md", at: (["plan", "end"] as const).filter((at) => (at === "plan" ? plan : end).includes(name)),
				}));
				const commands = asked(forPlan, endChecks).map((c) => ({ ...c, command: c.name, paths: [], fresh: false, timeout_min: 60 }));
				const checks = [...commands, ...asked(prompts, endPrompts).map((c) => ({ ...c, prompt: `/skill:${c.name}` }))];
				const { lanes } = this.opts;
				const lane_env = typeof lanes === "number" && lanes > 1 ? Array.from({ length: lanes }, () => ({})) : [{}];
				return {
					kind: "setup",
					setup: { install_command: "npm ci", checks, env: {}, lane_env, ...(lanes === 1 && { max_lanes: 1 }), pi_flags: [] },
					choices: [],
				};
			}
			case "split": return { kind: "split", plans: this.opts.plans, choices: [] };
			case "revise": return { kind: "revise", changes: [], choices: [] };
			case "answer": return { kind: "answer", text: "yes", choices: [] };
			case "compare": return { kind: "compare", new_reason: false, why: "same" };
			case "stop_check": return { kind: "stop_check", met: false, evidence: "fine" };
			case "problem": return asBefore(this.state, d.id);
			case "finish": return finishAll(this.state);
		}
	}

	/** What a verify reports. key: `p1 merge`, `p1 start`, `end` or `main`. */
	results(key: string): CheckResult[] {
		const red = [...(this.red[key] ?? []), ...(this.alwaysRed[key] ?? [])];
		delete this.red[key];
		const { checks: forPlan, endChecks } = this.opts;
		const every = key === "main" || (key === "end" && this.state.audits.at(-1)!.every_check);
		const checks = every ? [...new Set([...forPlan, ...endChecks])] : key === "end" ? endChecks : forPlan;
		return checks.map((check) => ({ check, ok: !red.includes(check), timed_out: false, log: `${key}.log`, limit_min: null }));
	}

	send(event: Without<RunEvent, "at">): void {
		this.t += 1000;
		const next = apply(this.state, { at: this.now(), ...event } as RunEvent);
		assert.deepEqual(JSON.parse(JSON.stringify(next)), next, `${event.type} leaves something in the state that is not JSON`);
		this.state = deepFreeze(next);
		if (event.type === "merged") this.tip = event.commit;
		if (event.type === "synced" && event.moved) this.tip = `s${this.state.deliveries.length}`;
	}

	private lookAtTip(): void {
		if (tipCounts(this.state) && this.tip !== finalCommit(this.state)) this.send({ type: "tip_moved", commit: this.tip });
	}

	decide(facts: Partial<Facts> = {}): Action[] {
		return decide(this.state, { ...this.facts, now: this.now(), ...facts });
	}

	next(facts: Partial<Facts> = {}): string[] {
		return this.decide(facts).map(nameOf);
	}

	go(): string[] {
		const did: string[] = [];
		for (;;) {
			this.lookAtTip();
			const [action] = this.decide();
			if (!action) return did;
			did.push(nameOf(action));
			this.log.push(nameOf(action));
			if (did.length > 1000) throw new Error(`no end: ${did.slice(-10).join(", ")}`);
			this.perform(action);
		}
	}

	perform(action: Action): void {
		switch (action.do) {
			case "ask_model": {
				const { decision } = action;
				this.send({ type: "asked_model", decision });
				const answer = this.answer(decision);
				if (answer === "wait") return;
				if (answer === "none") this.send({ type: "turn_ended", decision, ending: "no_call" });
				else this.send({ type: "decided", decision, answer });
				return;
			}
			case "abort_turn": return this.send({ type: "turn_ended", decision: action.decision, ending: "other" });
			case "fall_back": return this.send({ type: "fell_back", decision: action.decision });
			case "write_answer": return this.send({ type: "answer_written", question: action.question });
			default:
				this.send({ type: "intended", work: action, session_id: action.do === "launch" ? `s-${action.step}` : null });
				this.work(action);
		}
	}

	work(work: Work): void {
		switch (work.do) {
			case "baseline": {
				const reason = this.baselineFails.shift();
				if (reason !== undefined) return this.send({ type: "baseline_failed", reason });
				const { checks, endChecks, baselineRed } = this.opts;
				const results = [...new Set([...checks, ...endChecks])].map((check) => ({ check, ok: !baselineRed.includes(check), timed_out: false, log: "baseline.log", limit_min: null }));
				return this.send({ type: "baseline_done", results });
			}
			case "start_plan": {
				const { plan } = work;
				if (this.startFails[plan]) return this.send({ type: "start_failed", plan, ...this.startFails[plan] });
				return this.send({ type: "plan_started", plan, branch: `demo-${plan}`, worktree: `/r/.worktrees/demo-${plan}` });
			}
			case "verify": {
				if (work.plan === "end" && this.endNotDone) return this.send({ type: "checked", plan: "end", results: [], prompts: [], not_done: this.endNotDone });
				if (work.plan === "end") {
					const { prompts: forPlan, endPrompts } = this.opts;
					const prompts = this.state.audits.at(-1)!.every_check ? [...new Set([...forPlan, ...endPrompts])] : endPrompts;
					return this.send({ type: "checked", plan: "end", results: this.results("end"), prompts });
				}
				if (!("stage" in work)) {
					const prompts = this.state.deliveries.at(-1)!.moved ? this.opts.prompts : [];
					return this.send({ type: "checked", plan: "main", results: this.results("main"), prompts });
				}
				const { plan, stage } = work;
				const prompts = stage === "merge" ? this.opts.prompts : [];
				return this.send({ type: "checked", plan, results: this.results(`p${plan} ${stage}`), prompts });
			}
			case "launch": return this.send({ type: "launched", step: work.step, handle: `@${work.step}` });
			case "merge": {
				const { plan } = work;
				if (this.mergeFails[plan]) return this.send({ type: "merge_failed", plan, reason: this.mergeFails[plan] });
				return this.send({ type: "merged", plan, commit: `m${plan}`, leaked_plan_files: [], stayed: null });
			}
			case "sync_main": {
				const did = this.syncs.shift() ?? { moved: false };
				if ("conflict" in did) return this.send({ type: "sync_conflict", reason: did.conflict });
				return this.send("reason" in did ? { type: "refused", ...did } : { type: "synced", ...did });
			}
			case "merge_main":
				if (this.mainFails) return this.send({ type: "refused", reason: this.mainFails });
				return this.send({ type: "delivered", commit: `main${this.state.deliveries.length}`, stayed: [] });
			case "write_report": return this.send({ type: "report_written" });
		}
	}

	report(step: string, x: Partial<StepReport> = {}): string[] {
		const report = {
			step, status: "done", summary: "ok", commits: [], decisions: [], manual_checks: [], notes: "",
			...(/-plan(-\d+)?$/.test(step) ? { plan_path: `/plans/${step}.md`, recommended_executor: "executing-plans" } : {}),
			...(/-(review|check)/.test(step) ? { findings: [] } : {}),
			...(step.startsWith("audit") ? { audit_file: `/a/${step}.md`, gaps: [] } : {}),
			...this.aboutLedger(step),
			...x,
		};
		this.send({ type: "reported", step, report: JSON.parse(JSON.stringify(report)) });
		return this.go();
	}

	/** A fix or a repair fixes what is open, and a review accepts what was answered. */
	private aboutLedger(step: string): Partial<StepReport> {
		const found = stepOf(this.state, step);
		if (!found?.plan) return {};
		const { kind } = found.step;
		if (kind === "fix" || kind === "repair")
			return { answers: openFindings(found.plan).map(({ id }) => ({ id, result: "fixed", detail: "abc" })) };
		return kind === "review" ? { rechecked: toRecheck(found.plan).map(({ id }) => ({ id, holds: true, why: "" })) } : {};
	}

	/** Every problem waits from now on, until `resolve` answers it. */
	holdProblems(): void {
		const { answer } = this;
		this.answer = (d) => (d.kind === "problem" ? "wait" : answer(d));
	}

	/** Answers the problem that waits. */
	resolve(answer: Resolve, x: { why?: string; note?: string; instructions?: string } = {}): string[] {
		const decision = this.state.decision?.decision;
		assert.ok(decision?.kind === "problem", `no problem waits: ${JSON.stringify(decision)}`);
		const usual = { why: "w", ...(answer === "repair" && { instructions: "Mend it." }) };
		this.send({ type: "decided", decision, answer: { kind: "problem", do: answer, ...usual, ...x } });
		return this.go();
	}

	/** Someone commits to the integration branch. */
	moveTip(commit: string): string[] {
		this.tip = commit;
		return this.go();
	}

	/** The owner's ruling, after the end. */
	rule(ruling = "go on"): string[] {
		this.send({ type: "ruled", ruling, choices: [] });
		return this.go();
	}

	/** The owner's feedback, after the end. */
	feedBack(scope = "make it blue", paths: string[] = []): string[] {
		this.send({ type: "fed_back", scope, paths, choices: [] });
		return this.go();
	}

	/** The owner's "merge it", after the end. */
	integrate(target?: string): string[] {
		this.send({ type: "ordered", ...(target !== undefined && { target }) });
		return this.go();
	}

	running(): string[] {
		return this.state.doing.flatMap(({ work }) => (work.do === "launch" ? [work.step] : []));
	}

	plan(n: number): Plan {
		const plan = this.state.plans.find((p) => p.n === n);
		assert.ok(plan, `no plan ${n}`);
		return plan;
	}

	finish(script: Record<string, Partial<StepReport>> = {}): string[] {
		this.go();
		while (!this.state.ended) {
			const [step] = this.running();
			assert.ok(step, `nothing runs after ${this.log.slice(-5).join(", ")}`);
			this.report(step, script[step]);
		}
		return this.log;
	}
}
