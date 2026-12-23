/** Whether words are a stop point of the spec, or something a step or the orchestrator made up. */

/** Only letters and digits count: line breaks, list and quote marks, emphasis and punctuation do not. */
const plain = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export function inSpec(words: string, spec: string): boolean {
	const wanted = plain(words);
	return wanted !== "" && plain(spec).includes(wanted);
}
