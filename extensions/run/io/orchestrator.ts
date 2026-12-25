/** The orchestrator's tab: its launch file, which opens its session again after a crash, and the window that runs that file. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shellQuote } from "../../worktree/rewrite.ts";
import type { RunInfo } from "../core/state.ts";
import { readIntact, type RunDir, writeAtomic, writeJson } from "./dir.ts";
import { closeRunning, exportLines, launchHeader, type StepProcess } from "./launch.ts";
import { holds, type Owner } from "./lease.ts";
import type { Multiplexer } from "./mux.ts";

export type OrchestratorLaunch = { session_id: string; contract: string; env: Record<string, string>; flags: string[] };

/**
 * The command of the orchestrator's tab in Rex, before its launch file: it has Rex run the tab again after a restart.
 * The rule in the owner's Rex configuration names this file, so it stays where it is.
 */
export const REX_TAB = fileURLToPath(new URL("../bin/rex-tab.sh", import.meta.url));

/** Marker written when the owner intentionally leaves the orchestrator session (e.g. /new, /fork) so the watchdog does not kill it. */
export const leftFile = (dir: RunDir): string => path.join(dir.orchestrator.root, "left");

export function orchestratorFile(
	run: RunInfo,
	dir: RunDir,
	launch: OrchestratorLaunch,
	// hold_s, stale_s: whole seconds, which is what bash counts.
	{ PATH = process.env.PATH ?? "", first_pause_s = 5, check_s = 300, hold_s = 30, stale_s = 600 }: { PATH?: string; first_pause_s?: number; check_s?: number; hold_s?: number; stale_s?: number } = {},
): string {
	const q = shellQuote;
	const files = dir.orchestrator;
	const [record, state, owner] = [files.process, dir.state, dir.owner].map(q);
	const [pid, stuck, left] = ["pi.pid", "stuck", "left"].map((name) => q(path.join(files.root, name)));
	const pi = [
		"--session-id", launch.session_id, "--model", run.model, "--thinking", run.thinking,
		run.trust ? "--approve" : "--no-approve", // so no tab waits at pi's trust prompt
		...launch.flags,
		"--append-system-prompt", files.contract, "-n", `${run.slug}-orchestrator`,
	];
	// The pid file names a stuck pi, which may never have written the lease.
	return `#!/bin/bash
# Runs the orchestrator's pi, and opens its session again after a crash, until the run has ended or the owner quits pi.
${launchHeader(run.mux, launch.session_id, files, PATH)}
unset PI_HIDE_STATUS PI_PROGRAM_STATUS
${exportLines(launch.env)}
# The pid that a record of this boot names. "pid" has to stand directly before "boot_id", as \`record\` above writes
# them and \`beat\` in io/lease.ts, in one line or in several.
pid_in() { cat "$1" 2> /dev/null | tr -d ' \\n' | sed -n 's/.*"pid":\\([0-9]*\\),"boot_id":"'"$boot"'".*/\\1/p'; }
handle_in() { cat "$1" 2> /dev/null | tr -d ' \\n' | sed -n 's/.*"handle":"\\([^"]*\\)".*/\\1/p'; }
etime_s() {
  local t d=0 h=0 m=0 s=0
  t=$(ps -o etime= -p "$1" 2> /dev/null | tr -d ' \\t\\r\\n') || return 1
  case $t in ""|*[!:0-9-]*) return 1 ;; esac
  case $t in *-*) d=\${t%%-*}; t=\${t#*-} ;; esac
  case $t in *:*:*) h=\${t%%:*}; t=\${t#*:} ;; esac
  case $t in [0-9]*:[0-9]*) ;; *) return 1 ;; esac
  m=\${t%%:*}; s=\${t#*:}
  echo $((10#$d * 86400 + 10#$h * 3600 + 10#$m * 60 + 10#$s))
}
mtime_s() {
  local m
  m=$(stat -c %Y "$1" 2> /dev/null || stat -f %m "$1" 2> /dev/null) || return 1
  case $m in ""|*[!0-9]*) return 1 ;; esac
  echo "$m"
}
same_shell() {
  kill -0 "$1" 2> /dev/null || return 1
  local e m now
  e=$(etime_s "$1") && m=$(mtime_s "$2") && now=$(date +%s) || { kill -0 "$1" 2> /dev/null; return; }
  [ $((now - e - m)) -le 5 ]
}
is_ancestor() {
  local p=$$ pp
  while [ -n "$p" ] && [ "$p" -gt 1 ]; do
    [ "$p" = "$1" ] && return 0
    pp=$(ps -o ppid= -p "$p" 2> /dev/null | tr -d ' \\t\\r\\n') || return 1
    [ -n "$pp" ] && [ "$pp" != "$p" ] || return 1
    p=$pp
  done
  return 1
}
old=$(pid_in ${record})
if [ -n "$old" ] && same_shell "$old" ${record}; then
  case $handle in
    block:*)
      if [ "$(handle_in ${record})" = "$handle" ] && ! is_ancestor "$old"; then
        SECONDS=0
        while same_shell "$old" ${record} && [ "$SECONDS" -lt ${hold_s} ]; do sleep 0.2; done
      fi
      ;;
  esac
  same_shell "$old" ${record} && { echo 'Another tab drives this run.'; exit 0; }
fi
record null
cd ${q(run.main_checkout)} || exit 1
rm -f ${stuck}
over() { grep -q '^  "ended": "' ${state}; } # the top level of writeJson
stale() {
  if [ -e ${owner} ]; then
    [ -n "$(find ${owner} -mmin +10 2> /dev/null)" ] # every beat writes the file
  else
    [ -e ${state} ] && [ ! -e ${left} ] && [ $(($(date +%s) - begun)) -ge ${stale_s} ]
  fi
}
watch() {
  while sleep ${check_s}; do
    stale && sleep ${check_s} && stale || continue
    p=$(cat ${pid}); touch ${stuck}; kill "$p"
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$p" 2> /dev/null || return; sleep 1; done
    kill -9 "$p"; return
  done
}
# After a restart of Rex the pi that drove this run can still be ending. It gives the lease back last, and a pi
# that starts before that never drives the run. Whether the process with that pid is that pi is not asked.
held=$(pid_in ${owner})
if [ -n "$held" ] && kill -0 "$held" 2> /dev/null; then
  echo "Process $held is named as the one that drives this run. Waiting for it to end, ${hold_s} s at most."
  SECONDS=0
  while [ "$(pid_in ${owner})" = "$held" ] && kill -0 "$held" 2> /dev/null && [ "$SECONDS" -lt ${hold_s} ]; do sleep 0.2; done
fi
pause=${first_pause_s}
while :; do
  rm -f ${left}
  begun=$(date +%s)
  watch & watcher=$!
  /bin/sh -c 'echo $$ > "$0"; exec "$@"' ${pid} pi ${pi.map(q).join(" ")}
  code=$?
  kill "$watcher" 2> /dev/null; wait "$watcher" 2> /dev/null
  stty sane 2> /dev/null # a killed pi leaves the terminal raw
  [ -e ${stuck} ] && { rm -f ${stuck}; code=1; } # it can hang before our extension is there to mark the signal
  [ "$code" -eq 0 ] && break # the owner quit pi
  over && break
  [ $(($(date +%s) - begun)) -ge 600 ] && pause=${first_pause_s}
  echo "[pi ended with $code and starts again in $pause s]"
  sleep "$pause"
  pause=$((pause * 3 > 1800 ? 1800 : pause * 3))
done
exit "$code"
`;
}

/** Shows the tab when its process drives the run, and opens it otherwise, with the same session. */
export async function openOrchestrator(
	run: RunInfo,
	dir: RunDir,
	launch: Omit<OrchestratorLaunch, "session_id">,
	mux: Multiplexer,
	at?: Parameters<typeof orchestratorFile>[3],
): Promise<{ handle: string; how: "opened" | "shown" }> {
	const files = dir.orchestrator;
	const driver = readIntact<Owner>(dir.owner);
	const old = readIntact<StepProcess>(files.process);
	if (driver && holds(driver)) {
		if (!old) throw new Error(`process ${driver.pid} drives the run, and its window is not known`);
		await mux.focus(old.handle);
		return { handle: old.handle, how: "shown" };
	}
	// A tab that waits to start its pi again, or one whose pi hangs. Not one whose shell has ended: the owner may work in it.
	await closeRunning(files, mux);
	writeAtomic(files.contract, launch.contract);
	writeAtomic(files.launch, orchestratorFile(run, dir, { ...launch, session_id: old?.session_id ?? randomUUID() }, at));
	fs.chmodSync(files.launch, 0o755);
	// Removed last: it holds the session's id, and a write above can fail. The new tab must not find it:
	// by then a dead shell's pid can belong to another program.
	const written = fs.statSync(files.process, { throwIfNoEntry: false })?.mtime;
	fs.rmSync(files.process, { force: true });
	// Only this tab, and only in Rex: tmux has nothing like it, and a step is reopened by the run alone.
	const command: [string, ...string[]] = run.mux === "rex" ? [REX_TAB, files.launch] : [files.launch];
	try {
		return { handle: await mux.open(run.mux, run.slug, "orchestrator", run.main_checkout, ...command), how: "opened" };
	} catch (e) {
		if (old && written && !fs.existsSync(files.process)) {
			writeJson(files.process, old); // the next try opens the same session
			fs.utimesSync(files.process, written, written); // `shellOf` asks for its age
		}
		throw e;
	}
}
