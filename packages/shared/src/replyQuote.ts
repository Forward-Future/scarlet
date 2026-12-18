/** The line a message puts over the words its editor quoted from Scarlet’s reply. Messages already saved have it as it is here. */
const HEADING = "From Scarlet’s reply";
const QUOTED = new RegExp(`^${HEADING}(?:\\r?\\n>[^\\n]*)+`, "gm");

/** Keep the editor's own request first in the conversation and queue. Quote every line, including commands. */
export function withReplyQuote(text: string, quote?: string) {
  return quote ? `${text}\n\n${HEADING}\n> ${quote.replace(/\r\n?|\n/g, "\n> ")}` : text;
}

/** The words the editor typed, each in its place, with any quote blanked out. What a message asks for is read from these: a quote is only context. */
export function ownWords(message: string) {
  return message.replace(QUOTED, quote => " ".repeat(quote.length));
}

/** Where the editor's words end, before any quote under them. What they write or say next goes there: in the quote it would count as Scarlet's. */
export function ownWordsEnd(message: string) {
  const end = ownWords(message).trimEnd().length;
  return message.slice(end).trim() ? end : message.length;
}
