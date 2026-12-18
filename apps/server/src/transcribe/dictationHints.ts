/**
 * Helping Whisper with the times an editor says to Scarlet. A dictation is mostly "at five twelve, cut the pause", and
 * on its own Whisper writes such a time as "512", "5.12", "five twelve" or not at all (2026-12-08: an editor reported
 * Scarlet "very rarely" got the first number of his timestamps). Two things help: a short example of how times are
 * written, given to Whisper as its prompt, and a tidy-up afterwards that turns a spoken time into a clock (5:12) the
 * message box and Scarlet read as a time.
 */

/**
 * The prompt a dictation is read with: an editor's request with times written as clocks. Whisper continues the style
 * of its prompt, so times come back as digits with a colon. Said in English where the language is English or left to
 * Whisper; elsewhere only the clocks, so another language isn't steered toward English.
 */
export function dictationPrompt(language?: string): string {
  const lang = language?.trim().toLowerCase();
  if (lang && lang !== "auto" && lang !== "en" && !lang.startsWith("en-") && lang !== "english") return CLOCKS_ONLY_PROMPT;
  return ENGLISH_PROMPT;
}

// Read against spoken requests on 2026-12-08, this wording brought back "9.42", "203" and "11.02" as 9:42, 2:03 and
// 11:02 and changed nothing said right; leaving out "At" and "From" turned "five twelve" into 12:00.
const ENGLISH_PROMPT = "At 1:05, cut the pause. From 12:30 to 12:45, tighten it up.";
const CLOCKS_ONLY_PROMPT = "1:05, 12:30 – 12:45.";

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const PROMPT_WORDS = new Set(normalize(ENGLISH_PROMPT).split(" ").filter(word => /\p{L}/u.test(word)));

/**
 * Whether Whisper wrote back its prompt, or pieces of it, as it does over a recording with nobody speaking: on steady
 * noise it wrote "2:30, tighten it up." and "2:50,0:00:00:00." (2026-12-08). That is words all taken from the prompt,
 * or times alone. Treated as a silence hallucination: the recording's voice activity decides whether it was said.
 */
export function isPromptEcho(text: string): boolean {
  const said = normalize(text);
  if (!said) return false;
  const words = said.split(" ").filter(word => /\p{L}/u.test(word));
  return words.every(word => PROMPT_WORDS.has(word));
}

const UNITS: Record<string, number> = {
  zero: 0, oh: 0, o: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
};
const TEENS: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50 };

/** Words after which a number is a time in the video: "at 5:12", "from 2:30 to 2:45". */
const POINTERS = new Set(["at", "from", "until", "till", "til", "through", "thru", "around", "about", "before", "after", "between", "@", "near", "past"]);
/** Words that join a second time to a first ("2:30 to 2:45", "between 2:30 and 2:45"). */
const JOINERS = new Set(["to", "and"]);
/** A number followed by one of these is a count, a measure or a price, never a time. "At 512 point to the logo" is one, so only "points". */
const MEASURES = /^(?:fps|frames?|percent|%|px|pixels?|points|pt|degrees?|db|decibels?|[kmg]?hz|hertz|k|p|bpm|times|x|ms|milliseconds?|words?|clips?|s|seconds?|secs?|minutes?|mins?|hours?|hrs?|thousand|(?:m|b|tr)illion|[kmgt]b|(?:kilo|mega|giga|tera)bytes?|[km]bps|\p{Sc}|dollars?|euros?|pounds|cents?|bucks)$/iu;
/** The ones that come whole: nobody counts 5.12 words, so "at 5.12 words come up" is a time. */
const WHOLE = /^(?:frames?|words?|clips?)$/;

/** `gap`: what stands between it and the token before. */
interface Token { text: string; lower: string; start: number; end: number; gap: string }

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  // A currency sign stays with its number, so "$120" is never read as a bare 120.
  for (const m of text.matchAll(/[\p{L}\p{N}\p{Sc}@%][\p{L}\p{N}\p{Sc}.:'%]*/gu)) {
    // A sentence's full stop is not part of its last word ("at 5.12." keeps "5.12").
    let word = m[0];
    while (/[.:']$/.test(word)) word = word.slice(0, -1);
    if (!word) continue;
    tokens.push({ text: word, lower: word.toLowerCase(), start: m.index!, end: m.index! + word.length, gap: text.slice(tokens.at(-1)?.end ?? 0, m.index!) });
  }
  return tokens;
}

/** A number said in words from `i`, 0 to 59: "seven", "fifteen", "twenty", "twenty-three", "twenty three". */
function wordNumber(tokens: Token[], i: number, allowUnit: boolean): { value: number; next: number } | undefined {
  const t = tokens[i];
  if (!t) return undefined;
  const hyphen = t.lower.match(/^(twenty|thirty|forty|fifty)-(one|two|three|four|five|six|seven|eight|nine)$/);
  if (hyphen) return { value: TENS[hyphen[1]!]! + UNITS[hyphen[2]!]!, next: i + 1 };
  if (t.lower in TENS) {
    const unit = tokens[i + 1]?.lower;
    if (unit && unit in UNITS && UNITS[unit]! > 0 && tokens[i + 1]!.start - t.end <= 1) return { value: TENS[t.lower]! + UNITS[unit]!, next: i + 2 };
    return { value: TENS[t.lower]!, next: i + 1 };
  }
  if (t.lower in TEENS) return { value: TEENS[t.lower]!, next: i + 1 };
  if (allowUnit && t.lower in UNITS && t.lower !== "o" && t.lower !== "oh") return { value: UNITS[t.lower]!, next: i + 1 };
  return undefined;
}

/** The seconds of a spoken clock after its minutes: "oh five", "thirty", "twenty-three", "fifteen", or digits "05". */
function secondsAfter(tokens: Token[], i: number): { value: number; next: number } | undefined {
  const t = tokens[i];
  if (!t) return undefined;
  if (/^\d{2}$/.test(t.lower)) {
    const value = Number(t.lower);
    return value < 60 ? { value, next: i + 1 } : undefined;
  }
  if (t.lower === "oh" || t.lower === "o" || t.lower === "zero") {
    const unit = tokens[i + 1]?.lower;
    if (unit && unit in UNITS && unit !== "oh" && unit !== "o") return { value: UNITS[unit]!, next: i + 2 };
    return undefined;
  }
  return wordNumber(tokens, i, false);
}

const pad = (seconds: number) => String(seconds).padStart(2, "0");
const clockOf = (minutes: number, seconds: number) => `${minutes}:${pad(seconds)}`;
const MINUTES = /^(?:minutes?|mins?)$/;
const SECONDS = /^(?:seconds?|secs?)$/;

/**
 * How a number came to be read as a time: it opens the message (only a two-part spoken clock counts there), it follows
 * "to" (a clock of either kind, never "two minutes", which is as often a length), or a word that only points at a time.
 */
type Pointed = "start" | "to" | "at" | "then";
/** Words after which "two minutes" names a moment and not a length ("keep it about two minutes" stays as said). */
const MOMENT_POINTERS = new Set(["at", "@", "from", "between", "until", "till", "til", "through", "thru"]);

const minuteForms = (how: Pointed, pointer?: string) => how === "then" || (how === "at" && MOMENT_POINTERS.has(pointer ?? ""));

/** Words after which "100 to 120 percent" is a range. After "at", the first is a time: "zoom in at 512 to 120 percent". */
const RANGES = new Set(["from", "between", "about", "around", "to"]);
/** Words that make a length a moment: "10 frames before the end", "3 seconds later". */
const OFFSETS = new Set(["before", "after", "later", "earlier", "prior", "from", "into", "past"]);
/** The lengths such a moment is counted in. */
const LENGTHS = /^(?:frames?|words?|clips?|ms|milliseconds?|s|seconds?|secs?)$/;
/** Speeds and levels, which nobody gives in hundreds: "from 512 to 2x" starts at a time. */
const FACTORS = /^(?:x|times|db|decibels?)$/;

/** The unit token `i` gives the number right before it. In "at 512, words come up" there is none. */
function unitOf(tokens: Token[], i: number): string | undefined {
  const unit = tokens[i];
  if (!unit || !/^(?:\s*|-)$/.test(unit.gap)) return undefined;
  // "120 per cent", in two words.
  const name = unit.lower === "per" && tokens[i + 1]?.lower === "cent" ? "percent" : unit.lower;
  return !MEASURES.test(name) || (WHOLE.test(name) && tokens[i - 1]?.lower.includes(".")) ? undefined : name;
}

/**
 * Whether the number before token `next` is an amount: its unit follows it ("0.25 seconds"), or comes once, after the
 * second number of a range ("100 to 120 percent", "between 0.25 and 0.40 seconds"), or the two are a size ("640 by 360").
 */
function isAmount(tokens: Token[], next: number, how: Pointed, pointer?: string): boolean {
  const after = tokens[next];
  if (unitOf(tokens, next)) return true;
  if (!after || how === "then") return false;
  // "100-120%" is a range; a longer dash, or one with space round it, is a pause in the sentence.
  const dashed = /^[-–]$/.test(after.gap), size = after.lower === "by";
  const range = (how === "start" || RANGES.has(pointer ?? "")) && (after.lower === "to" || after.lower === "or" || (after.lower === "and" && pointer === "between"));
  if (!dashed && !size && !range) return false;
  const at = dashed ? next : next + 1;
  const second = tokens[at]?.lower.match(/^(\p{Sc}?)(\d+(?:\.\d+)?)(\D*)$/u);
  if (!second) return false;
  const [, sign, number = "", suffix] = second;
  const unit = sign || suffix || unitOf(tokens, at + 1) || "";
  // "Zoom in at 512 by 1.5" and "the cut at 512 by 10 frames" say how much or how far, not how large.
  if (size) return (!unit || /^p(?:x|ixels?)?$/.test(unit)) && (pointer === "to" || /^\d{3,}$/.test(number));
  // The second may be a time itself: "from 512 to 6 minutes".
  if (timeAt(tokens, at, "then")) return false;
  const first = tokens[next - 1]!.lower, end = at + (suffix ? 1 : 2);
  // Nobody counts 5.12 frames, so "from 5.12 to 10 frames" starts at a time.
  if (WHOLE.test(unit) && first.includes(".")) return false;
  // Where the first is as likely a time, only two numbers written alike and going up are a range: "around 0.25 to 0.40
  // seconds", not "around 512 to 20 percent" or "from 512 to 10 frames before the end". Nobody says a time as 100, and
  // "after each line" is no moment.
  const around = (pointer === "around" || pointer === "about") && !/^\d+00$/.test(first);
  const moment = LENGTHS.test(unit) && OFFSETS.has(tokens[end]?.lower ?? "") && !/^(?:each|every)$/.test(tokens[end + 1]?.lower ?? "");
  const unsure = around || moment || (FACTORS.test(unit) && /^\d{3,}$/.test(first));
  const rising = first.includes(".") === number.includes(".") && Number(first) < Number(number);
  return (!unsure || rising) && MEASURES.test(unit);
}

/** A time starting at token `i`, as a clock, and the token after it. */
function timeAt(tokens: Token[], i: number, how: Pointed, pointer?: string): { clock: string; next: number } | undefined {
  const t = tokens[i]!;
  // Digits Whisper wrote for a spoken time: "5.12", "512", "1205", "5 12".
  const dotted = t.lower.match(/^(\d{1,2})[.](\d{2})$/);
  if (dotted) {
    // "at 2.30 minutes" is 2:30, as "at 2 minutes" is 2:00.
    const minutes = minuteForms(how, pointer) && MINUTES.test(tokens[i + 1]?.lower ?? "");
    if (Number(dotted[2]) >= 60 || (!minutes && isAmount(tokens, i + 1, how, pointer))) return undefined;
    return { clock: clockOf(Number(dotted[1]), Number(dotted[2])), next: i + 1 };
  }
  if (/^\d{3,4}$/.test(t.lower)) {
    if (isAmount(tokens, i + 1, how, pointer)) return undefined;
    const value = Number(t.lower);
    // "footage from 2019" is a year; "at 2015" is still a time.
    if (value >= 1900 && value < 2100 && pointer !== "at" && pointer !== "@") return undefined;
    const minutes = Math.floor(value / 100), seconds = value % 100;
    return seconds < 60 ? { clock: clockOf(minutes, seconds), next: i + 1 } : undefined;
  }
  if (/^\d{1,2}$/.test(t.lower)) {
    if (how === "start") return undefined;
    const number = Number(t.lower);
    // "2 minutes 30 seconds", "2 minutes and 30 seconds", "2 minutes".
    if (minuteForms(how, pointer) && MINUTES.test(tokens[i + 1]?.lower ?? "")) {
      let j = i + 2;
      if (tokens[j]?.lower === "and") j++;
      const secs = tokens[j]?.lower;
      if (secs && /^\d{1,2}$/.test(secs) && Number(secs) < 60 && SECONDS.test(tokens[j + 1]?.lower ?? "")) {
        return { clock: clockOf(number, Number(secs)), next: j + 2 };
      }
      return { clock: clockOf(number, 0), next: i + 2 };
    }
    // "5 12": minutes and seconds written apart.
    const second = tokens[i + 1];
    if (second && /^\d{2}$/.test(second.lower) && Number(second.lower) < 60 && second.start - t.end === 1
      && !unitOf(tokens, i + 2)) {
      return { clock: clockOf(number, Number(second.lower)), next: i + 2 };
    }
    return undefined;
  }
  // Words: "five twelve", "one oh five", "two thirty", "twelve fifteen", "two minutes thirty seconds".
  const minutes = wordNumber(tokens, i, true);
  if (!minutes) return undefined;
  if (minuteForms(how, pointer) && MINUTES.test(tokens[minutes.next]?.lower ?? "")) {
    let j = minutes.next + 1;
    if (tokens[j]?.lower === "and") j++;
    const secs = wordNumber(tokens, j, true);
    if (secs && SECONDS.test(tokens[secs.next]?.lower ?? "")) return { clock: clockOf(minutes.value, secs.value), next: secs.next + 1 };
    return { clock: clockOf(minutes.value, 0), next: minutes.next + 1 };
  }
  const seconds = secondsAfter(tokens, minutes.next);
  if (!seconds || unitOf(tokens, seconds.next)) return undefined;
  return { clock: clockOf(minutes.value, seconds.value), next: seconds.next };
}

/**
 * The times in a dictation written as clocks: "at five twelve cut it" → "at 5:12 cut it", "from 2.30 to 245" →
 * "from 2:30 to 2:45", "at two minutes and thirty seconds" → "at 2:30". Only a number that a word points at as a time
 * ("at", "from", "until"…), or a spoken clock that opens the message, changes: "five twenty people" or "a 1080 export"
 * stay as said. A time already written as a clock stays as it is.
 */
export function spokenTimesToClocks(text: string): string {
  const tokens = tokenize(text);
  if (!tokens.length) return text;
  const edits: { start: number; end: number; clock: string }[] = [];
  // The index of the token right after the last time found, so "to" or "and" after it points at the next.
  let afterTime = -1;
  for (let i = 0; i < tokens.length;) {
    const before = tokens[i - 1]?.lower;
    // "4:10–4:50", "410-450": a dash right after a time joins the next to it.
    const dashed = afterTime === i && i > 0 && /^\s*[-–—]\s*$/.test(text.slice(tokens[i - 1]!.end, tokens[i]!.start));
    const how: Pointed | undefined = dashed ? "then" : before === undefined ? "start"
      : JOINERS.has(before) && afterTime === i - 1 ? "then"
      : before === "to" ? "to"
      : POINTERS.has(before) ? "at" : undefined;
    let time = how ? timeAt(tokens, i, how, before) : undefined;
    // An opening time stands apart from what follows ("Five twelve, cut it", "105, zoom in", "1215 to 1240, tighten
    // it"); "Five twenty people" is a count and "2019 was" a year. Whisper's own "5.12" needs nothing more.
    if (time && how === "start" && !/^\d{1,2}\.\d{2}$/.test(tokens[i]!.lower)) {
      const rest = text.slice(tokens[time.next - 1]!.end);
      const apart = /^\s*(?:[,.:;!?–—-]|$)/.test(rest) || /^\s+(?:to|and)\s+\d/i.test(rest);
      const year = /^(?:19|20)\d{2}$/.test(tokens[i]!.lower);
      if (!apart || year) time = undefined;
    }
    if (time) {
      edits.push({ start: tokens[i]!.start, end: tokens[time.next - 1]!.end, clock: time.clock });
      afterTime = time.next;
      i = time.next;
    } else i++;
  }
  if (!edits.length) return text;
  let out = "", at = 0;
  for (const edit of edits) {
    out += text.slice(at, edit.start) + edit.clock;
    at = edit.end;
  }
  return out + text.slice(at);
}
