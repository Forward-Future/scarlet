/** A word as search compares it: lower case, without punctuation, an apostrophe inside it (between cased letters, as in "don’t") read the same curly or straight. */
const bare = (text: string) => text.normalize("NFC").toLowerCase().replace(/([\p{LC}\p{N}])’(?=\p{LC})/gu, "$1'").replace(/[^\p{L}\p{M}\p{N}']+/gu, "");
/** Ignore terms made entirely of punctuation. */
export const searchTerms = (query: string) => query.split(/\s+/).map(bare).filter(Boolean);
/** Normalize the transcript once, on its first search. Keep the original word positions, including punctuation. */
export function indexSearchWords(words: { word: { text: string } }[]) {
  let texts: string[] | undefined;
  return (query: string | string[]) => {
    const terms = typeof query === "string" ? searchTerms(query) : query;
    if (!terms.length) return [];
    return matches(texts ??= words.map(w => bare(w.word.text)), terms);
  };
}

/** The final term matches a prefix. A single term may also occur inside a word. */
function matches(texts: string[], terms: string[]) {
  const found: number[] = [];
  for (let i = 0; i + terms.length <= texts.length; i++) {
    if (terms.every((term, j) => j === terms.length - 1 ? texts[i + j]!.startsWith(term) : texts[i + j] === term)
      || (terms.length === 1 && texts[i]!.includes(terms[0]!))) found.push(i);
  }
  return found;
}
