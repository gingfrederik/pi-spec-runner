/** Text from a session or the repo, made safe to put into Markdown. */

/** A text of several lines must not break up the list or the table it is in. */
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Bold Markdown text; escapes `*` outside inline code so it cannot close the emphasis early. */
export const bold = (text: string) => `**${oneLine(text).replace(/`[^`]*`|\*/g, (m) => (m === "*" ? "\\*" : m))}**`;

/** An ISO time for the owner: `2026-01-02 10:00 UTC`. */
export const utc = (at: string) => `${at.slice(0, 16).replace("T", " ")} UTC`;

/** Backticks that no run of them in the text can close. */
const fenceFor = (text: string, min: number) => "`".repeat(Math.max(min, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length + 1)));

export function fenced(text: string): string {
	const fence = fenceFor(text, 3);
	return `${fence}\n${text}\n${fence}`;
}

/** The same within a line. A blank keeps the text's own backticks apart from the fence. */
export function inlineCode(text: string): string {
	const line = oneLine(text);
	const fence = fenceFor(line, 1);
	return fence.length > 1 ? `${fence} ${line} ${fence}` : `${fence}${line}${fence}`;
}
