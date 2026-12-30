/** What the run's activity log and widget say. Texts only. */
import { oneLine } from "./markdown.ts";
import { workKey } from "./plans.ts";
import type { RunEvent, Work } from "./protocol.ts";
import type { CheckResult, RunState } from "./state.ts";

/** A command of the run that runs now. at: where, as `placeName` says it. name: the check's name, "install", "merge" or "sync". since: ms.
 *  From `Activity`, the name and the command are on one line and without control characters, as its log has them. */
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

/** A work's name in its own lines. A plan's merge and a sync have their command's label: its lines and theirs read as one. */
export function workName(work: Work): string {
	switch (work.do) {
		case "start_plan": return `${placeName(work)} start`;
		case "verify": return `${placeName(work)} checks`;
		case "merge":
		case "merge_main": return `${placeName(work)} merge`;
		case "sync_main": return "main sync";
		default: return placeName(work);
	}
}

/** A reason in a line: its first line that is not empty, and at most 200 characters of it. */
const brief = (text: string) => (text.split("\n").find((line) => line.trim()) ?? "").trim().match(/^.{0,200}/su)![0];

function found(results: CheckResult[], prompts: string[] = []): string {
	const red = results.filter((r) => !r.ok).map((r) => `${r.check} (${r.ending || "not done"})`);
	if (red.length) return `red: ${red.join(", ")}`;
	return prompts.length ? `green; a session each for ${prompts.join(", ")}` : "green";
}

/** The key of the work that an event is about, and what it says of it. Null: it starts and ends none. */
function told(event: RunEvent, doing: RunState["doing"]): [key: string, text: string] | null {
	switch (event.type) {
		case "intended": return event.work.do === "launch" ? null : [workKey(event.work), "started"];
		case "launched": return [event.step, `opened in ${event.handle}`];
		case "reopening": return [event.step, `opened again: ${brief(event.why)}`];
		case "launch_failed": return [event.step, `not opened: ${brief(event.reason)}`];
		case "reported": return [event.step, `reported ${event.report.status}`];
		case "baseline_done": return ["baseline", found(event.results)];
		case "checked": return [`verify ${event.plan}`, event.not_done !== undefined ? `not done: ${brief(event.not_done)}` : found(event.results, event.prompts)];
		case "baseline_failed": return ["baseline", `failed: ${brief(event.reason)}`];
		case "start_failed": return [`start_plan ${event.plan}`, `failed: ${brief(event.reason)}`];
		case "merge_failed": return [`merge ${event.plan}`, `failed: ${brief(event.reason)}`];
		case "plan_started": return [`start_plan ${event.plan}`, `done: ${event.worktree}`];
		case "merged": return [`merge ${event.plan}`, `merged as ${event.commit}`];
		case "delivered": return ["merge_main", `merged as ${event.commit}`];
		case "synced": return ["sync_main", "done"];
		case "sync_conflict": return ["sync_main", `conflict: ${brief(event.reason)}`];
		case "refused": {
			const key = ["sync_main", "verify main", "merge_main"].find((key) => doing.some(({ work }) => workKey(work) === key));
			return key ? [key, `refused: ${brief(event.reason)}`] : null;
		}
		case "report_written": return ["write_report", "written"];
		default: return null;
	}
}

/**
 * The line of an event that starts or ends a work. Null for any other event, and for one that `apply` did not take
 * (`after === before`). before: the state it was applied to. after: the state it led to.
 */
export function workLine(before: RunState, event: RunEvent, after: RunState): { label: string; text: string } | null {
	const said = after === before ? null : told(event, before.doing);
	if (!said) return null;
	let [key, text] = said;
	if (event.type === "intended") return { label: workName(event.work), text };
	const entry = before.doing.find(({ work }) => workKey(work) === key);
	if (!entry) return null;
	const { work, since } = entry;
	if (event.type === "launched") {
		if (work.do === "launch" && work.problem) text += ` for problem ${work.problem}`;
	} else if (event.type !== "reopening" && event.type !== "launch_failed") {
		text += `, ${lasted(Date.parse(event.at) - Date.parse(since))}`;
	}
	for (const { id } of after.problems) if (!before.problems.some((p) => p.id === id)) text += ` — problem ${id}`;
	return { label: workName(work), text };
}

/** One line for each work that is under way, in the order of `run.doing`. None when the run has ended. now: ms. */
export function widgetLines(run: RunState, running: LiveCommand[], now: number): string[] {
	if (run.ended) return [];
	return run.doing.map(({ work, since }) => {
		const live = running.find(({ at }) => at === placeName(work));
		// At most 60 characters of the command. `u`: no character is cut in half.
		const command = live ? ` · ${live.name}: \`${oneLine(live.command).replace(/^(.{59}).{2,}$/su, "$1…")}\`` : "";
		return `${workName(work)}${command} · ${Math.floor((now - Date.parse(since)) / 60_000)} min`;
	});
}
