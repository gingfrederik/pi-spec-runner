/** What the run's activity log and widget say. Texts only. */

/** A command of the run that runs now. at: where, as `placeName` says it. name: the check's name, "install", "merge" or "sync". since: ms. */
export type LiveCommand = { at: string; name: string; command: string; since: number };

/** "0 s" … "59 s", then "1 min 0 s", "62 min 5 s". Whole seconds, rounded down. */
export function lasted(ms: number): string {
	const s = Math.floor(ms / 1000);
	return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}
