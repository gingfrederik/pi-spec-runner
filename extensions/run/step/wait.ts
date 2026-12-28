/** What a step waits for: the answer to a question, and the run's checks. */
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { tailOf } from "../../jobs/jobs.ts";
import { allCommands, commandsAt } from "../core/checks.ts";
import type { CheckResult, CommandCheck, Time } from "../core/state.ts";
import { runChecks } from "../io/checks.ts";
import { readIntact, writeJson } from "../io/dir.ts";
import type { StepSession } from "./session.ts";

/** `antigravity-acp` ends every tool call after 180 s. */
export function waitLimit(provider: string | undefined): number {
	return provider === "antigravity-acp" ? 150_000 : 45 * 60_000;
}

/** `questions/<id>.json`, id `<step>-q<n>`: written once by the step; the engine puts the answer in. */
export type QuestionFile = { id: string; step: string; text: string; asked: Time; answer: string | null };

/**
 * The answer; null when there is none within the limit. Rejects when `signal` was aborted. The same
 * text again is the same question, also after the session was reopened.
 */
export async function ask(step: StepSession, text: string, limit_ms: number, signal?: AbortSignal, poll_ms = 1000): Promise<string | null> {
	const file = step.dir.question(questionId(step, text.trim()));
	const end = Date.now() + limit_ms;
	for (;;) {
		signal?.throwIfAborted();
		try {
			step.seen?.({}, true);
		} catch {}
		const answer = readIntact<QuestionFile>(file)?.answer ?? null;
		const left = end - Date.now();
		if (answer !== null || left <= 0) return answer;
		await sleep(Math.min(poll_ms, left), undefined, { signal });
	}
}

/** Writes the question unless it is there. Without an `await`, so that two questions at once get two ids. */
function questionId({ dir, name }: StepSession, text: string): string {
	const prefix = `${name}-q`;
	const files = fs.existsSync(dir.questions) ? fs.readdirSync(dir.questions) : [];
	const numbers = files.filter((f) => f.startsWith(prefix) && f.endsWith(".json")).map((f) => Number(f.slice(prefix.length, -".json".length)));
	const asked = numbers.map((n) => `${prefix}${n}`).find((id) => readIntact<QuestionFile>(dir.question(id))?.text === text);
	if (asked) return asked;
	const id = `${prefix}${Math.max(0, ...numbers) + 1}`;
	writeJson(dir.question(id), { id, step: name, text, asked: new Date().toISOString(), answer: null } satisfies QuestionFile);
	return id;
}

export type ChecksSeen = {
	names: string[]; // the checks that run now, or ran
	results: CheckResult[] | null; // null: they still run
	started: Time;
	earlier: boolean; // an earlier call started them
	left_out: string[]; // asked for now, and not among the ones that call started
};
type Run = { names: string[]; started: Time; results: Promise<CheckResult[]>; end: AbortController };

export class Checks {
	private readonly step: StepSession;
	private readonly heartbeat_ms: number;
	private under_way: Run | null = null; // until a call has returned its results

	constructor(step: StepSession, heartbeat_ms = 30_000) {
		this.step = step;
		this.heartbeat_ms = heartbeat_ms;
	}

	/** One run at a time: a call while one is under way waits for that one. Without names: every check. */
	async run(names: string[] | undefined, limit_ms: number, signal?: AbortSignal): Promise<ChecksSeen> {
		const asked = this.named(names);
		const earlier = this.under_way !== null;
		const run = (this.under_way ??= this.start(asked));
		const left_out = asked.map((c) => c.name).filter((name) => !run.names.includes(name));
		const abort = () => run.end.abort();
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
		let timer: NodeJS.Timeout | undefined;
		const limit = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), limit_ms)));
		const heartbeat = setInterval(() => {
			try {
				this.step.seen({}, true);
			} catch {}
		}, this.heartbeat_ms);
		heartbeat.unref();
		try {
			const results = await Promise.race([run.results, limit]);
			if (results) this.clear(run);
			return { names: run.names, results, started: run.started, earlier, left_out };
		} catch (e) {
			this.clear(run);
			throw e;
		} finally {
			clearInterval(heartbeat);
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		}
	}

	/** Ends what runs, and returns when it has ended. */
	async stop(): Promise<void> {
		this.under_way?.end.abort();
		await this.under_way?.results.catch(() => {});
	}

	/** A plan's step runs only the commands that are due before its merge. In the merge into the main branch every one is due. */
	private named(names: string[] | undefined): CommandCheck[] {
		const { run: { setup }, delivery } = this.step.place();
		const own = !setup ? [] : delivery ? allCommands(setup) : commandsAt(setup, "plan");
		const known = own.map((c) => c.name);
		const others = names?.filter((name) => !known.includes(name)) ?? [];
		const unknown = others.filter((name) => !setup?.checks.some((c) => c.name === name));
		if (unknown.length) throw new Error(`There is no check ${unknown.join(", ")}. \`run_checks\` runs: ${known.join(", ") || "none"}.`);
		if (others.length) throw new Error(`\`run_checks\` does not run ${others.join(", ")}: the run does that itself.`);
		return names?.length ? own.filter((c) => names.includes(c.name)) : own;
	}

	private start(checks: CommandCheck[]): Run {
		const { worktree, env, base } = this.step.place();
		const end = new AbortController();
		const results = runChecks(checks, base, { dir: this.step.dir, worktree, env, put_back: false, signal: end.signal });
		results.catch(() => {}); // they can fail while no call waits; the next one hears of it
		return { names: checks.map((c) => c.name), started: new Date().toISOString(), results, end };
	}

	private clear(run: Run): void {
		if (this.under_way === run) this.under_way = null;
	}
}

const LOG_LINES = 30;

export function checksText({ names, results, started, earlier, left_out }: ChecksSeen): string {
	if (!names.length) return "This run has no command to run before a merge.";
	const others = left_out.length
		? [`not run: ${left_out.join(", ")}. The checks of an earlier call came first: call run_checks for the others when they have ended.`]
		: [];
	if (!results) return [`Still running: ${names.join(", ")}. Call run_checks again to go on waiting.`, ...others].join("\n");
	const blocks = names.map((name) => {
		const result = results.find((r) => r.check === name);
		if (!result) return `not needed: ${name} (the changes touch none of its paths)`;
		if (result.ok) return `green: ${name}`;
		return `red: ${name},${result.timed_out ? " timed out," : ""} log ${result.log}\n${tailOf(result.log, LOG_LINES)}`;
	});
	if (earlier) blocks.unshift(`Started ${started} by an earlier call: what you changed since then is not in these results.`);
	return [...blocks, ...others].join("\n");
}
