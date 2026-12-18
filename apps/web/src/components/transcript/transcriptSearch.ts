/** A word as search compares it: lower case, without punctuation, an apostrophe inside it (between cased letters, as in "don’t") read the same curly or straight. */
const bare = (text: string) => text.normalize("NFC").toLowerCase().replace(/([\p{LC}\p{N}])’(?=\p{LC})/gu, "$1'").replace(/[^\p{L}\p{M}\p{N}']+/gu, "").replace(/^'+$/, "");
/** Ignore terms made entirely of punctuation. */
export const searchTerms = (query: string) => query.split(/\s+/).map(bare).filter(Boolean);
/**
 * Normalize the transcript once, on its first search. A match runs from its first word to the one before `end`, by the
 * original word positions. A dash can stand between two of them as a word of its own: a phrase is said across it.
 */
export function indexSearchWords(words: { word: { text: string } }[]) {
  let said: { at: number; text: string }[] | undefined;
  return (query: string | string[]) => {
    const terms = typeof query === "string" ? searchTerms(query) : query;
    if (!terms.length) return [];
    return matches(said ??= words.map((w, at) => ({ at, text: bare(w.word.text) })).filter(w => w.text), terms);
  };
}

/** The final term matches a prefix. A single term may also occur inside a word. */
function matches(said: { at: number; text: string }[], terms: string[]) {
  const found: { start: number; end: number }[] = [];
  for (let i = 0; i + terms.length <= said.length; i++) {
    if (terms.every((term, j) => j === terms.length - 1 ? said[i + j]!.text.startsWith(term) : said[i + j]!.text === term)
      || (terms.length === 1 && said[i]!.text.includes(terms[0]!))) found.push({ start: said[i]!.at, end: said[i + terms.length - 1]!.at + 1 });
  }
  return found;
}
