/** Text from a session or the repo, made safe to put into Markdown. */

/** A text of several lines must not break up the list or the table it is in. */
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** In a fence that no run of backticks in the text can close. */
export function fenced(text: string): string {
	const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
	const fence = "`".repeat(longest + 1);
	return `${fence}\n${text}\n${fence}`;
}
