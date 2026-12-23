/** Runs one of the repo's commands to its end, with a time limit and its output in a log. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { endGroup, type JobResult, JobTable } from "../../jobs/jobs.ts";
import type { Time } from "../core/state.ts";
import { readJson, writeJson } from "./dir.ts";
import { bootId, isAlive, isThisBoot, type Proc } from "./lease.ts";
import { type PutBack, putBack } from "./tree.ts";

export type Jobs = Pick<JobTable, "start" | "wait" | "stop">;
export type CommandRun = {
	ok: boolean;
	timed_out: boolean;
	cannot_run: boolean; // it did not start, or exit 126 or 127
	ending: string; // "exit 1", "stopped after 60 minutes", "killed by SIGKILL", "did not start: …"
	tail: string; // its last 20 lines
};

/**
 * `running-…/running.json`, there from before a command starts until what it changed is put back. Its
 * process is the host that runs the command. Next to it, `group` holds the command's process group.
 */
export type Running = Proc & { started: Time; worktree: string; put_back: PutBack };

const [RUNNING, GROUP] = ["running.json", "group"];
const PIECE_MS = 30_000;

/**
 * Rejects only when `signal` was aborted: the command is ended then, and there is no log. Ends what
 * the command started and left running, too: a forgotten server would keep its port.
 */
export async function runCommand(
	command: string,
	{ cwd, env, log, limit_min, put_back = false, signal, jobs: given }: {
		cwd: string;
		env: Record<string, string>; // over this process's own
		log: string;
		limit_min: number;
		put_back?: PutBack; // in the worktree `cwd`
		signal?: AbortSignal;
		jobs?: Jobs; // for tests
	},
): Promise<CommandRun> {
	fs.mkdirSync(path.dirname(log), { recursive: true });
	// A folder of its own: job ids start at 1 in every table, and other processes run commands with logs next to this one.
	const folder = fs.mkdtempSync(path.join(path.dirname(log), "running-"));
	try {
		const running: Running = { pid: process.pid, boot_id: bootId(), started: new Date().toISOString(), worktree: realPath(cwd), put_back };
		writeJson(path.join(folder, RUNNING), running);
		const jobs = given ?? new JobTable({ logDir: folder });
		const job = jobs.start(command, cwd, { ...process.env, ...env });
		if (job.pid) fs.writeFileSync(path.join(folder, GROUP), `${job.pid}`);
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
		try {
			if (put_back) putBack(cwd, put_back); // before the folder goes: after a crash it is what tells `endLeftovers`
		} finally {
			fs.rmSync(folder, { recursive: true, force: true }); // also when that failed: from now on someone may be editing
		}
	}
}

/**
 * Cleans up after hosts that died while a command ran in this worktree: ends the command, and puts
 * back what its record says. Other changes stay, because they are someone's work.
 * `folder`: where the logs go. `put_back`: false where someone may be editing. Then the command only
 * ends, and nobody puts it back later. To be called before a worktree is used again.
 */
export async function endLeftovers(folder: string, worktree: string, put_back: boolean): Promise<void> {
	if (!fs.existsSync(folder)) return;
	const names = fs.readdirSync(folder).filter((name) => name.startsWith("running-"));
	const leftovers = names.flatMap((name) => {
		const own = path.join(folder, name);
		const left = readJson<Running>(path.join(own, RUNNING));
		return left && left.worktree === realPath(worktree) && !hostLives(left) ? [{ own, left }] : [];
	});
	for (const { own, left } of leftovers) {
		const group = fs.existsSync(path.join(own, GROUP)) ? Number(fs.readFileSync(path.join(own, GROUP), "utf8")) : 0;
		if (group > 1 && isStillOurs(group, left)) await endGroup(group); // 0 and 1 are not a group but many processes
	}
	const recorded = leftovers.map(({ left }) => left.put_back);
	const what = recorded.includes(true) || (recorded.includes("staged") && "staged");
	try {
		if (put_back && what) putBack(worktree, what);
	} finally {
		for (const { own } of leftovers) fs.rmSync(own, { recursive: true, force: true });
	}
}

const SAME_TIME_MS = 5000; // `ps` gives whole seconds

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

/** When a process started. NaN when that is unknown, and then no comparison holds: a host counts as alive, a command as another's. */
function startOf(pid: number): number {
	const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
	try {
		return Date.parse(`${execFileSync("ps", ["-o", "lstart=", "-p", `${pid}`], { env, stdio: "pipe" }).toString().trim()} UTC`);
	} catch {
		return Number.NaN;
	}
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
