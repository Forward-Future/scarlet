import type { KeyEventLike } from "../stores/shortcuts";

/** The keys beside the letters that shortcuts use. Some alphabets have a letter there. */
const SYMBOL_KEYS: Record<string, string> = { BracketLeft: "[", BracketRight: "]", Backslash: "\\" };

/**
 * What a US keyboard has on a key that types another alphabet: К is on the R key in Russian, and ρ in Greek. Windows and
 * Linux report that letter with Ctrl held too, where a Mac gives the Latin one with ⌘. None where the keyboard types
 * Latin, so French, German and Dvorak go by what they type.
 */
export function latinKey({ key, code = "", altKey }: Pick<KeyEventLike, "key" | "code" | "altKey">): string | undefined {
  // A US Mac types Ω and π with Option. A vowel sign counts as a letter: Hindi and Thai have a key for each.
  if (altKey || !/^[\p{L}\p{M}]+$/u.test(key) || /[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(key)) return undefined;
  return /^Key([A-Z])$/.exec(code)?.[1] ?? SYMBOL_KEYS[code];
}

let recordedAsTyped = (_press: KeyEventLike) => false;

/** The shortcuts load after the first screen. From then on, a press that one was recorded with as typed ("К") is that one's alone. */
export function keepRecordedKeys(recorded: typeof recordedAsTyped) {
  recordedAsTyped = recorded;
}

/** Whether a press is `letter`, for the shortcuts that stay fixed: undo, find, select all and reporting a problem. */
export function pressesLetter(press: KeyEventLike, letter: string): boolean {
  return press.key.toUpperCase() === letter || (latinKey(press) === letter && !recordedAsTyped(press));
}
