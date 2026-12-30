/** What the run's activity log and widget say. Texts only. */
import type { Work } from "./protocol.ts";

/** A command of the run that runs now. at: where, as `placeName` says it. name: the check's name, "install", "merge" or "sync". since: ms. */
export type LiveCommand = { at: string; name: string; command: string; since: number };

/** "0 s" … "59 s", then "1 min 0 s", "62 min 5 s". Whole seconds, rounded down. */
export function lasted(ms: number): string {
	const s = Math.floor(ms / 1000);
	return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** Where a work's commands run, for their lines: "baseline"; "p2" for a plan's start, checks and merge; "end"; "main" for the
 *  sync, the checks and the merge of a delivery. A step's own name, and "report". */
export function placeName(work: Work): string {
	switch (work.do) {
		case "baseline": return "baseline";
		case "launch": return work.step;
		case "write_report": return "report";
		case "sync_main":
		case "merge_main": return "main";
		default: return typeof work.plan === "number" ? `p${work.plan}` : work.plan;
	}
}
