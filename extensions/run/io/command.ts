/** Runs one of the repo's commands to its end, with a time limit and its output in a log. */
import fs from "node:fs";
import path from "node:path";
import { endGroup, type JobResult, JobTable } from "../../jobs/jobs.ts";
import { shellQuote } from "../../worktree/rewrite.ts";
import type { Time } from "../core/state.ts";
import type { Shown } from "./activity.ts";
import { readIntact, writeJson } from "./dir.ts";
import { bootId, isAlive, isThisBoot, type Proc, SAME_TIME_MS, startOf } from "./lease.ts";
import { type PutBack, putBack } from "./tree.ts";

export type Jobs = Pick<JobTable, "start" | "wait" | "stop">;
export type CommandRun = {
	ok: boolean;
	timed_out: boolean;
	ending: string; // "exit 1", "stopped after 60 minutes", "killed by SIGKILL", "did not start: …"
	tail: string; // its last 20 lines
};

/**
 * `running-…/running.json`, there from before a command starts until what it changed is put back. Its
 * process is the host that runs the command. Next to it, `group` holds the command's process group.
 * brings: the commit that it merges.
 */
export type Running = Proc & { started: Time; worktree: string; put_back: PutBack; brings?: string };

const [RUNNING, GROUP] = ["running.json", "group"];
const PIECE_MS = 30_000;

/**
 * Rejects when `signal` was aborted: the command is ended then, and there is no log. Also when what it changed
 * cannot be put back. Ends what the command started and left running, too: a forgotten server would keep its port.
 */
export async function runCommand(
	command: string,
	{ cwd, env, log, limit_min, put_back = false, brings, signal, shown, jobs: given }: {
		cwd: string;
		env: Record<string, string>; // over this process's own
		log: string;
		limit_min: number;
		put_back?: PutBack; // in the worktree `cwd`
		brings?: string; // the hash of the commit that the command merges
		signal?: AbortSignal;
		shown?: Shown & { name: string }; // tells the activity log about the command
		jobs?: Jobs; // for tests
	},
): Promise<CommandRun> {
	fs.mkdirSync(path.dirname(log), { recursive: true });
	// A folder of its own: job ids start at 1 in every table, and other processes run commands with logs next to this one.
	const folder = fs.mkdtempSync(path.join(path.dirname(log), "running-"));
	let ended: ((ending: string, ok: boolean) => void) | undefined;
	try {
		const running: Running = { pid: process.pid, boot_id: bootId(), started: new Date().toISOString(), worktree: realPath(cwd), put_back, brings };
		writeJson(path.join(folder, RUNNING), running);
		const jobs = given ?? new JobTable({ logDir: folder });
		// Its own shell records the group, and only then becomes the command: this host can die right after the start.
		const recorded = `echo $$ > ${shellQuote(path.join(folder, GROUP))} && exec /bin/bash -c ${shellQuote(command)}`;
		const job = jobs.start(recorded, cwd, { ...process.env, ...env });
		ended = shown?.activity.begin({ at: shown.at, name: shown.name, command, worktree: cwd, log }, job.log);
		// Counts pieces and reads no clock: a piece in which the computer slept all night is one piece.
		let result: JobResult = { state: "running", tail: "" };
		for (let left = limit_min * 60_000; left > 0 && result.state === "running" && !signal?.aborted; left -= PIECE_MS) {
			result = await jobs.wait(job.id, Math.min(left, PIECE_MS), signal);
		}
		const timed_out = result.state === "running";
		if (timed_out) result = await jobs.stop(job.id);
		else await jobs.stop(job.id);
		signal?.throwIfAborted();

		const ending = timed_out ? `stopped after ${limit_min} minutes` : endingOf(result);
		const code = result.state === "exited" && !timed_out ? result.code : null;
		ended?.(ending, code === 0); // reads the output where it still is
		if (fs.existsSync(job.log)) fs.renameSync(job.log, log);
		fs.appendFileSync(log, `\n[${ending}]\n`);
		return {
			ok: code === 0,
			timed_out,
			ending,
			tail: result.state === "failed" ? "" : result.tail,
		};
	} finally {
		// Does nothing when the command's end is told. Else there is no log: its output goes with the folder, below.
		ended?.("stopped with its host, without a log of its own", false);
		try {
			// Before the folder goes: after a crash it is what tells `endLeftovers`.
			if (put_back) putBack(cwd, put_back, { logs: path.dirname(log), brings: brings ? [brings] : [] });
		} finally {
			fs.rmSync(folder, { recursive: true, force: true }); // also when that failed: from now on someone may be editing
		}
	}
}

/**
 * Cleans up after hosts that died while a command ran in this worktree: ends the command, and puts
 * back what its record says. Other changes stay, because they are someone's work. What somebody changed
 * after the crash goes too, with a copy: git cannot tell it from what the command did.
 * `folder`: where the logs go. `put_back`: false where someone may be editing. Then the command only
 * ends, and nobody puts it back later. To be called before a worktree is used again.
 */
export async function endLeftovers(folder: string, worktree: string, put_back: boolean): Promise<void> {
	if (!fs.existsSync(folder)) return;
	const names = fs.readdirSync(folder).filter((name) => name.startsWith("running-"));
	const leftovers = names.flatMap((name) => {
		const own = path.join(folder, name);
		const left = readIntact<Running>(path.join(own, RUNNING));
		return left && left.worktree === realPath(worktree) && !hostLives(left) ? [{ own, left }] : [];
	});
	for (const { own, left } of leftovers) {
		const group = fs.existsSync(path.join(own, GROUP)) ? Number(fs.readFileSync(path.join(own, GROUP), "utf8")) : 0;
		if (group > 1 && isStillOurs(group, left)) await endGroup(group); // 0 and 1 are not a group but many processes
	}
	const recorded = leftovers.map(({ left }) => left.put_back);
	const what = recorded.includes(true) || (recorded.includes("staged") && "staged");
	const brings = leftovers.flatMap(({ left }) => left.brings ?? []);
	try {
		if (put_back && what) putBack(worktree, what, { logs: folder, brings });
	} finally {
		for (const { own } of leftovers) fs.rmSync(own, { recursive: true, force: true });
	}
}

/** Another program can have the host's id by now: one that started after the host's command. */
function hostLives(left: Running): boolean {
	return isAlive(left) && !(startOf(left.pid) - Date.parse(left.started) > SAME_TIME_MS);
}

/** Another program can have the id by now: after a reboot, or as a process that started at another time. */
function isStillOurs(group: number, { boot_id, started }: Running): boolean {
	if (!isThisBoot(boot_id)) return false;
	if (!isAlive({ pid: group, boot_id })) return true; // only members are left, and no process gets the id while they live
	return Math.abs(startOf(group) - Date.parse(started)) < SAME_TIME_MS;
}

const realPath = (file: string) => (fs.existsSync(file) ? fs.realpathSync.native(file) : file);

function endingOf(result: JobResult): string {
	switch (result.state) {
		case "exited": return `exit ${result.code}`;
		case "signaled": return `killed by ${result.signal}`;
		case "failed": return `did not start: ${result.message}`;
		case "running": return "still running";
	}
}
