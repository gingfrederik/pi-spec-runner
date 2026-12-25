/** Which process drives a run. Exactly one may. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { defaultRun, type Runner } from "../../worktree/fill.ts";
import type { RunState, Time } from "../core/state.ts";
import { readIntact, readJson, runDir, runsRoot, writeJson } from "./dir.ts";

export type Proc = { pid: number; boot_id: string };
export type Owner = Proc & { session_id: string; beat: Time };
export type Lease = { release(): void };

let boot: string | null = null;

/** Tells one start of the machine from the next: a pid means nothing after a reboot. "" when unknown. */
export function bootId(): string {
	boot ||= readBootId(); // asked again after a failure
	return boot;
}

function readBootId(): string {
	try {
		if (process.platform !== "darwin") return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		return execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { stdio: "pipe" }).toString().trim();
	} catch {
		return "";
	}
}

/** Unknown on either side counts as the same boot: a live process must never be taken for a dead one. */
export function isThisBoot(boot_id: string): boolean {
	return !boot_id || !bootId() || boot_id === bootId();
}

export function isAlive({ pid, boot_id }: Proc): boolean {
	if (!isThisBoot(boot_id)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM"; // another user's process
	}
}

export const SAME_TIME_MS = 5000; // `ps` gives whole seconds

/** When a process started. NaN when that is unknown, and then no comparison holds: a holder counts as alive, a command as another's. */
export function startOf(pid: number): number {
	const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
	try {
		return Date.parse(`${execFileSync("ps", ["-o", "lstart=", "-p", `${pid}`], { env, stdio: "pipe" }).toString().trim()} UTC`);
	} catch {
		return Number.NaN;
	}
}

/** The owner's process still runs. Another program can have its id by now: one that started after its last beat. */
export function holds(owner: Owner): boolean {
	return isAlive(owner) && !(startOf(owner.pid) - Date.parse(owner.beat) > SAME_TIME_MS);
}

const isMine = (owner: Owner) => owner.pid === process.pid && isThisBoot(owner.boot_id);

/**
 * Only a dead holder loses its lease, never one with an old beat: the computer may have slept.
 * `onLost` is called once when another process has taken it all the same.
 */
export async function takeLease(
	file: string,
	session_id: string,
	onLost: (by: Owner) => void,
	{ beat_ms = 30_000, settle_ms = 200 }: { beat_ms?: number; settle_ms?: number } = {},
): Promise<{ lease: Lease } | { held_by: Owner }> {
	// pid directly before boot_id: the orchestrator's launch file reads the two with sed (`pid_in` in orchestrator.ts).
	const beat = () => writeJson(file, { pid: process.pid, boot_id: bootId(), session_id, beat: new Date().toISOString() });

	const holder = readIntact<Owner>(file);
	if (holder && !isMine(holder) && holds(holder)) return { held_by: holder };
	beat();
	// Two processes can both have found it free. The one that wrote last is in the file.
	await new Promise((resolve) => setTimeout(resolve, settle_ms));
	const winner = readIntact<Owner>(file);
	if (winner && !isMine(winner)) return { held_by: winner };

	const timer = setInterval(() => {
		let taker: Owner | null = null;
		try {
			const owner = readIntact<Owner>(file);
			if (!owner || isMine(owner)) return beat();
			taker = owner;
		} catch {
			return; // a full disk, for example: the next beat tries again
		}
		clearInterval(timer);
		onLost(taker);
	}, beat_ms);
	timer.unref();
	return {
		lease: {
			release() {
				clearInterval(timer);
				const owner = readIntact<Owner>(file);
				if (owner && isMine(owner)) fs.rmSync(file, { force: true });
			},
		},
	};
}

/** Another run on this computer, also one of the old version, whose steps have a `watchdog.sh` each. */
export async function otherRunActive(agent_dir: string, own_root: string, run: Runner = defaultRun): Promise<boolean> {
	const roots = foldersIn(runsRoot(agent_dir)).flatMap(foldersIn);
	const isActive = (root: string) => {
		const owner = readIntact<Owner>(runDir(root).owner);
		return owner !== null && holds(owner) && !hasEnded(root);
	};
	if (roots.some((root) => root !== own_root && isActive(root))) return true;
	return (await run("pgrep", ["-f", "scripts/watchdog\\.sh"], {})).code === 0;
}

/** The tab of an ended run stays open and keeps the lease. A run whose state cannot be read counts as one that goes on. */
function hasEnded(root: string): boolean {
	try {
		return Boolean(readJson<RunState>(runDir(root).state)?.ended);
	} catch {
		return false;
	}
}

function foldersIn(folder: string): string[] {
	if (!fs.existsSync(folder)) return [];
	return fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(folder, e.name));
}
