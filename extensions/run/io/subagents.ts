/** The background runs of pi-subagents: while one is alive, its session has ended its turn on purpose. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAlive } from "./lease.ts";

/** What pi-subagents writes. Everything may be missing or wrong. */
type Status = { state?: unknown; pid?: unknown; bootId?: unknown; sessionId?: unknown };

/** The folders of the live runs that this session started. `env`: the session's own, which can move them. */
export function liveSubagents(session_id: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const own = ({ sessionId }: Status) => typeof sessionId === "string" && (sessionId === session_id || sessionId.endsWith(`_${session_id}.jsonl`));
	return runFolders(env).filter((folder) => {
		const status = statusOf(folder);
		return status !== null && own(status) && isLive(status);
	});
}

function runFolders(env: NodeJS.ProcessEnv): string[] {
	const given = env.PI_SUBAGENTS_TEMP_ROOT;
	const tmp = env.TMPDIR || env.TMP || env.TEMP || os.tmpdir(); // in the order of os.tmpdir(), which reads only our own variables
	const roots = given ? [given] : namesIn(tmp).filter((name) => name.startsWith("pi-subagents-")).map((name) => path.join(tmp, name));
	return roots.map((root) => path.join(root, "async-subagent-runs")).flatMap((runs) => namesIn(runs).map((name) => path.join(runs, name)));
}

function isLive({ state, pid, bootId }: Status): boolean {
	if (state !== "queued" && state !== "running") return false;
	// 0 and less are process groups for `kill`, and always there.
	return typeof pid === "number" && pid > 0 && isAlive({ pid, boot_id: typeof bootId === "string" ? bootId : "" });
}

/** Null for a file that is not there or half written. */
function statusOf(folder: string): Status | null {
	try {
		return JSON.parse(fs.readFileSync(path.join(folder, "status.json"), "utf8"));
	} catch {
		return null;
	}
}

function namesIn(folder: string): string[] {
	try {
		return fs.readdirSync(folder);
	} catch {
		return []; // not there
	}
}
