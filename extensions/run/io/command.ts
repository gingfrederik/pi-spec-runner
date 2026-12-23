/** Runs one of the repo's commands to its end, with a time limit and its output in a log. */
import fs from "node:fs";
import path from "node:path";
import { endGroup, type JobResult, JobTable } from "../../jobs/jobs.ts";

export type Jobs = Pick<JobTable, "start" | "wait" | "stop">;
export type CommandRun = {
	ok: boolean;
	timed_out: boolean;
	cannot_run: boolean; // it did not start, or exit 126 or 127
	ending: string; // "exit 1", "stopped after 60 minutes", "killed by SIGKILL", "did not start: …"
	tail: string; // its last 20 lines
};

const PIECE_MS = 30_000;

/**
 * Rejects only when `signal` was aborted: the command is ended then, and there is no log. Ends what
 * the command started and left running, too: a forgotten server would keep its port.
 */
export async function runCommand(
	command: string,
	{ cwd, env, log, limit_min, signal, jobs: given }: {
		cwd: string;
		env: Record<string, string>; // over this process's own
		log: string;
		limit_min: number;
		signal?: AbortSignal;
		jobs?: Jobs; // for tests
	},
): Promise<CommandRun> {
	fs.mkdirSync(path.dirname(log), { recursive: true });
	// A folder of its own: job ids start at 1 in every table, and other processes run commands with logs next to this one.
	const folder = fs.mkdtempSync(path.join(path.dirname(log), "running-"));
	try {
		const jobs = given ?? new JobTable({ logDir: folder });
		const job = jobs.start(command, cwd, { ...process.env, ...env });
		// Counts pieces and reads no clock: a piece in which the computer slept all night is one piece.
		let result: JobResult = { state: "running", tail: "" };
		for (let left = limit_min * 60_000; left > 0 && result.state === "running" && !signal?.aborted; left -= PIECE_MS) {
			result = await jobs.wait(job.id, Math.min(left, PIECE_MS), signal);
		}
		const timed_out = result.state === "running";
		if (timed_out) result = await jobs.stop(job.id);
		else if (job.pid) await endGroup(job.pid);
		signal?.throwIfAborted();

		const ending = timed_out ? `stopped after ${limit_min} minutes` : endingOf(result);
		const code = result.state === "exited" && !timed_out ? result.code : null;
		if (fs.existsSync(job.log)) fs.renameSync(job.log, log);
		fs.appendFileSync(log, `\n[${ending}]\n`);
		return {
			ok: code === 0,
			timed_out,
			cannot_run: result.state === "failed" || code === 126 || code === 127,
			ending,
			tail: result.state === "failed" ? "" : result.tail,
		};
	} finally {
		fs.rmSync(folder, { recursive: true, force: true });
	}
}

function endingOf(result: JobResult): string {
	switch (result.state) {
		case "exited": return `exit ${result.code}`;
		case "signaled": return `killed by ${result.signal}`;
		case "failed": return `did not start: ${result.message}`;
		case "running": return "still running";
	}
}
