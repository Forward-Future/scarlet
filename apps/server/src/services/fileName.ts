/** What a file name can't hold on some system: path separators, control characters and the ones Windows reserves. */
const UNSAFE = /[\u0000-\u001f\\/:*?"<>|]+/g;

/** A name with each run of characters a file name can't hold put as `replacement`. */
export function safeFileName(name: string, replacement = " "): string {
  return name.replace(UNSAFE, replacement);
}

/** The longest name Linux takes, in bytes: a Japanese letter takes three of them and an emoji four. */
const NAME_BYTES = 255;

/** What a name ends in that says what the file is, such as ".pdf", or nothing. */
export const nameEnding = (name: string) => /\.[^.\s]{1,16}$/.exec(name)?.[0] ?? "";

/**
 * A name every system can hold: at most `letters` letters before its ending, and short enough for Linux with a number
 * such as " (10000)" added to it. It is cut between characters, never inside one.
 */
export function shortFileName(name: string, letters = 160): string {
  const ending = nameEnding(name);
  const room = NAME_BYTES - Buffer.byteLength(` (10000)${ending}`);
  let stem = "";
  for (const char of name.slice(0, name.length - ending.length)) {
    if (stem.length + char.length > letters || Buffer.byteLength(stem + char) > room) break;
    stem += char;
  }
  return stem + ending;
}
