/** Whether words are a stop point of the spec, or something a step or the orchestrator made up. */

/** Fewer letters and digits are in nearly every spec, so they show nothing. */
const MIN_LETTERS = 10;

/**
 * Letters, digits, comparison signs and a number's minus sign count. Line breaks, list and quote
 * marks, emphasis and punctuation do not, but between two digits they stay visible: as a dot inside
 * a number (5.0 is not 50), as a space between two numbers.
 */
const plain = (text: string) =>
	text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/^(?:\s*>(?!=))+/gm, "") // quote marks, not "greater than"
		.replace(/[−–]/g, "-")
		.replace(/(?<![\p{sc=Latin}\p{N}])-(?=\p{N})/gu, "−") // the minus of -5, not the hyphen of 5-10 or phase-2
		.replace(/[^\p{L}\p{N}<>=≤≥≦≧≠−]+/gu, (marks, at, all) => {
			if (!/\p{N}/u.test(all[at - 1] ?? "") || !/\p{N}/u.test(all[at + marks.length] ?? "")) return "";
			return /\s/.test(marks) ? " " : ".";
		});

/** A Chinese, Japanese or Korean character says about as much as three letters. */
const letters = (text: string) =>
	(text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) + 2 * (text.match(/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/gu)?.length ?? 0);

export function inSpec(words: string, spec: string): boolean {
	const wanted = plain(words);
	if (letters(wanted) < MIN_LETTERS) return false;
	// A number at either end must be the whole number: "over 20" is not in "over 200" or "over 20.5".
	const start = /^\p{N}/u.test(wanted) ? "(?<!\\p{N}\\.?|−)" : "";
	const end = /\p{N}$/u.test(wanted) ? "(?!\\.?\\p{N})" : "";
	return new RegExp(start + wanted.replaceAll(".", "\\.") + end, "u").test(plain(spec));
}
