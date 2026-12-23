/** Whether words are a stop point of the spec, or something a step or the orchestrator made up. */

/** Fewer letters and digits are in nearly every spec, so they show nothing. */
const MIN_LETTERS = 10;

/**
 * Letters, digits and comparison signs count. Line breaks, list and quote marks, emphasis and
 * punctuation do not, but between two digits they stay visible as a dot: 5.0 is not 50.
 */
const plain = (text: string) =>
	text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/^(?:\s*>(?!=))+/gm, "") // quote marks, not "greater than"
		.replace(/(\p{N})[^\p{L}\p{N}<>=≤≥≦≧≠]+(?=\p{N})|[^\p{L}\p{N}<>=≤≥≦≧≠]+/gu, (_, digit) => (digit ? `${digit}.` : ""));

/** A Chinese, Japanese or Korean character says about as much as three letters. */
const letters = (text: string) =>
	(text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) + 2 * (text.match(/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/gu)?.length ?? 0);

export function inSpec(words: string, spec: string): boolean {
	const wanted = plain(words);
	return letters(wanted) >= MIN_LETTERS && plain(spec).includes(wanted);
}
