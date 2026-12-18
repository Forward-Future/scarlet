/**
 * Which picture of a recording FFmpeg puts on each frame of a section, and how much of it the clip's fades let through.
 * The engine asks for its pictures before anything is decoded, so its plan has to know. The steps come from the graph
 * itself (`videoForMedia` in graph.ts), with all it does for a recording that starts late, stands still or changes its
 * speed, and are followed here the way FFmpeg's filters take them: in whole ticks, rounded at every step.
 */
import { fnum } from "./exec.js";
import type { PictureTimes } from "./pictureTimes.js";

/** The length of a clock's tick in seconds, or a rate. */
type Fraction = readonly [number: bigint, of: bigint];

/** A picture on its way through the steps. */
interface Picture {
  /** When it shows, in ticks. */
  at: number;
  /** Which one of the recording it is. */
  picture: number;
  /** Its number at the last filter that drew on it. A clip that moves takes its pose from that. */
  n: number;
  /** What its fades have left of it. */
  left: number;
}

/** Gives one picture after another, then when they end. */
type Pictures = Generator<Picture, number, void>;

const MICROSECOND: Fraction = [1n, 1_000_000n];
const inverse = ([number, of]: Fraction): Fraction => [of, number];
const divisor = (a: bigint, b: bigint): bigint => b ? divisor(b, a % b) : a;

/** Ticks of one clock in those of another (`av_rescale_q_rnd`): the nearest, and from half way the one farther from zero. */
function moved(ticks: number, from: Fraction, to: Fraction, way: "near" | "down" | "up" = "near"): number {
  const value = BigInt(ticks) * from[0] * to[1], per = from[1] * to[0], rest = (value % per + per) % per, before = (value - rest) / per;
  const next = way === "near" ? rest * 2n > per || (rest * 2n === per && value > 0n) : way === "up" && rest > 0n;
  return Number(next ? before + 1n : before);
}

/** A time in an argument, which FFmpeg reads in whole microseconds. */
const ticksOf = (seconds: string, clock: Fraction) => moved(Math.round(Number(seconds) * 1e6), MICROSECOND, clock);

/** The fraction that FFmpeg takes a number for (`av_d2q`): the nearest one without larger parts. */
function fraction(value: number, most = 2147483647n): Fraction {
  const bits = 61 - Math.max(0, 31 - Math.clz32(value));
  let number = BigInt(Math.floor(value * 2 ** bits + 0.5)), of = 2n ** BigInt(bits);
  const shared = divisor(number, of);
  number /= shared;
  of /= shared;
  if (number <= most && of <= most) return [number, of];
  let last: Fraction = [0n, 1n], best: Fraction = [1n, 0n];
  while (of) {
    let times = number / of;
    const rest = number % of, next: Fraction = [times * best[0] + last[0], times * best[1] + last[1]];
    if (next[0] > most || next[1] > most) {
      if (best[0]) times = (most - last[0]) / best[0];
      if (best[1] && (most - last[1]) / best[1] < times) times = (most - last[1]) / best[1];
      if (of * (2n * times * best[1] + last[1]) > number * best[1]) best = [times * best[0] + last[0], times * best[1] + last[1]];
      break;
    }
    [last, best, number, of] = [best, next, of, rest];
  }
  return best;
}

type Names = Record<string, number>;
type Value = (names: Names) => number;

const FUNCTIONS: Record<string, (a: number, b: number) => number> = {
  floor: Math.floor, trunc: Math.trunc, not: a => Number(a === 0),
  // Math.round takes a half up, also below zero.
  round: a => Math.abs(a - Math.trunc(a)) >= 0.5 ? Math.trunc(a) + Math.sign(a) : Math.trunc(a),
  max: (a, b) => a > b ? a : b, min: (a, b) => a < b ? a : b,
  lt: (a, b) => Number(a < b), lte: (a, b) => Number(a <= b), gt: (a, b) => Number(a > b), gte: (a, b) => Number(a >= b),
};

/** What an expression comes to, as FFmpeg reads one (`av_expr_parse`). It keeps what it stored for the next picture. */
function expression(text: string): Value {
  const tokens = text.match(/\d+(?:\.\d+)?|\w+|\S/g) ?? [], kept = Array<number>(10).fill(0);
  let at = 0;
  const take = (token: string) => tokens[at] === token && !!++at;
  const need = (token: string) => { if (!take(token)) throw new SyntaxError(`Expected ${token} in ${text}`); };
  const all = (): Value => {
    let value = sum();
    while (take(";")) { const first = value, next = sum(); value = names => { first(names); return next(names); }; }
    return value;
  };
  const sum = (): Value => {
    let value = product();
    for (;;) {
      const a = value;
      if (take("+")) { const b = product(); value = names => a(names) + b(names); }
      else if (take("-")) { const b = product(); value = names => a(names) - b(names); }
      else return value;
    }
  };
  const product = (): Value => {
    let value = factor();
    for (;;) {
      const a = value;
      if (take("*")) { const b = factor(); value = names => a(names) * b(names); }
      else if (take("/")) { const b = factor(); value = names => a(names) / b(names); }
      else return value;
    }
  };
  const factor = (): Value => {
    if (take("-")) { const value = factor(); return names => -value(names); }
    if (take("(")) { const value = all(); need(")"); return value; }
    const token = tokens[at++] ?? "";
    if (/^\d/.test(token)) return () => Number(token);
    if (!take("(")) return names => { if (!(token in names)) throw new SyntaxError(`${token} in ${text}`); return names[token]!; };
    const args = [all()];
    while (take(",")) args.push(all());
    need(")");
    const [a, b = () => 0, c = () => 0] = args;
    if (token === "if") return names => a!(names) ? b(names) : c(names);
    if (token === "ld") return names => kept[a!(names)]!;
    if (token === "st") return names => { const slot = a!(names); return kept[slot] = b(names); };
    const run = FUNCTIONS[token];
    if (!run) throw new SyntaxError(`${token} in ${text}`);
    return names => run(a!(names), b(names));
  };
  const value = all();
  if (at < tokens.length) throw new SyntaxError(text);
  return value;
}

/** What FFmpeg reads of the file. Its own arguments drop what comes before the moment, unless the read keeps its key picture. */
function* read({ scale, ticks }: PictureTimes, args: readonly string[]): Pictures {
  const clock: Fraction = [1n, BigInt(scale)], pictures = ticks.length - 1;
  const option = (name: string) => { const at = args.indexOf(name); return at < 0 ? 0 : ticksOf(args[at + 1]!, clock); };
  const seek = option("-ss"), length = option("-t") || Infinity;
  // Which key picture that is makes no difference, only that one is there from before the moment.
  const from = args.includes("-noaccurate_seek") ? Math.max(0, ticks.findLastIndex((tick, i) => i < pictures && tick <= seek)) : ticks.findIndex(tick => tick >= seek);
  for (let i = from < 0 ? pictures : from; i < pictures; i++) {
    const at = ticks[i]! - seek;
    if (ticks[i]! - ticks[from]! >= length) return at;
    yield { at, picture: i, n: 0, left: 1 };
  }
  return ticks[pictures]! - seek;
}

/** The first picture that is left out ends the last one that isn't. */
function* trim(input: Pictures, clock: Fraction, limits: Record<string, string>): Pictures {
  const time = (name: string) => limits[name] !== undefined ? ticksOf(limits[name], clock) : limits[`${name}_pts`] !== undefined ? Number(limits[`${name}_pts`]) : undefined;
  const start = time("start") ?? -Infinity, end = time("end"), length = time("duration") || undefined, count = limits.end_frame;
  let first: number | undefined;
  for (let n = 0;; n++) {
    const next = input.next();
    if (next.done) return next.value;
    const { at } = next.value;
    if (at < start) continue;
    first ??= at;
    if ((end !== undefined && at >= end) || (length !== undefined && at - first >= length) || (count !== undefined && n >= Number(count))) return at;
    yield next.value;
  }
}

function* setpts(input: Pictures, [number, of]: Fraction, value: Value): Pictures {
  const TB = Number(number) / Number(of);
  let N = 0, STARTPTS: number | undefined;
  const put = (at: number) => Math.trunc(value({ PTS: at, STARTPTS: STARTPTS ??= at, T: at * TB, N, TB }));
  for (;; N++) {
    const next = input.next();
    if (next.done) return put(next.value);
    yield { ...next.value, at: put(next.value.at) };
  }
}

function* settb(input: Pictures, from: Fraction, to: Fraction): Pictures {
  for (;;) {
    const next = input.next();
    if (next.done) return moved(next.value, from, to);
    yield { ...next.value, at: moved(next.value.at, from, to) };
  }
}

/** One picture on every tick, each until the next has come. */
function* fps(input: Pictures, clock: Fraction, tick: Fraction, options: Record<string, string>): Pictures {
  const way = options.round === "down" ? "down" : "near";
  let held: Picture | undefined, at = options.start_time === undefined ? undefined : 0;
  for (;;) {
    const next = input.next();
    const until = next.done ? moved(next.value, clock, tick, options.eof_action === "pass" ? "up" : way) : moved(next.value.at, clock, tick, way);
    if (held) for (at ??= held.at; at < until; at++) yield { ...held, at };
    if (next.done) return at ?? until;
    held = { ...next.value, at: until };
  }
}

/** The first picture some more times before it, and the last one after it. */
function* tpad(input: Pictures, step: number, { start = "0", stop = "0" }: Record<string, string>): Pictures {
  const before = Number(start) * step;
  let last: Picture | undefined;
  for (;;) {
    const next = input.next();
    if (next.done) {
      let at = next.value + before;
      for (let i = 0; last && i < Number(stop); i++, at += step) yield { ...last, at };
      return at;
    }
    if (!last) for (let at = 0; at < before; at += step) yield { ...next.value, at };
    last = { ...next.value, at: next.value.at + before };
    yield last;
  }
}

/** One picture for ever. The step after this one gives each its time. */
function* loop(input: Pictures): Pictures {
  const next = input.next();
  if (next.done) return next.value;
  for (let at = 0;; at++) yield { ...next.value, at };
}

function* fade(input: Pictures, clock: Fraction, { t, st, d }: Record<string, string>): Pictures {
  const start = ticksOf(st!, clock), length = ticksOf(d!, clock);
  // FFmpeg takes one of no ticks for 25 pictures.
  if (!length) throw new RangeError("A fade shorter than half a tick.");
  for (;;) {
    const next = input.next();
    if (next.done) return next.value;
    const part = Math.max(0, Math.min(1, (next.value.at - start) / length));
    yield { ...next.value, left: next.value.left * (t === "out" ? 1 - part : part) };
  }
}

/** One picture for each. A filter that `forgets` when its last one ends takes the moment it came for its end. */
function* drawn(input: Pictures, forgets: boolean): Pictures {
  let last: number | undefined;
  for (let n = 0;; n++) {
    const next = input.next();
    if (next.done) return forgets ? last ?? next.value : next.value;
    last = next.value.at;
    yield { ...next.value, n };
  }
}

/** The picture on each of the canvas's frames (`framesync`): the last to have come. Of two for one moment it takes the
 * first, and the last of all is gone a tick after it came. */
function onCanvas(pictures: Pictures, clock: Fraction, tick: Fraction, count: number): (Picture | undefined)[] {
  const of = tick[1] / divisor(tick[1], clock[1]) * clock[1], shared: Fraction = of < 500_000n ? [divisor(tick[0], clock[0]), of] : MICROSECOND;
  const frames: (Picture | undefined)[] = [];
  let shown: Picture | undefined, ended = false, at = -Infinity, next: Picture | undefined;
  const wait = () => {
    const come = ended ? undefined : pictures.next();
    next = come && !come.done ? come.value : undefined;
    at = next ? moved(next.at, clock, shared) : ended || !shown ? Infinity : at + 1;
    ended ||= !next;
  };
  wait();
  for (let i = 0; i < count; i++) {
    const now = moved(i, tick, shared);
    while (at < now) { shown = next; wait(); }
    if (at === now) { shown = next; wait(); }
    frames.push(shown);
  }
  return frames;
}

const optionsOf = (text: string) => Object.fromEntries(text.split(":").map(option => option.split("=")));
/** Filters that drop, add or move pictures in ways not followed here. */
const OTHER_CLOCK = /\b(?:select|reverse|framestep|framerate|minterpolate|decimate|mpdecimate|shuffleframes|freezeframes|random|telecine|tinterlace)\b/;

export interface FramePicture {
  /** When the recording shows it, in seconds of the file. */
  time: number;
  /** How many pictures of the layer were drawn before it. */
  n: number;
  /** How much of it the clip's fades let through. */
  left: number;
}

/**
 * The picture on each of a section's frames, or nothing where the layer has none. `args` are a layer's input arguments,
 * `steps` its filters, and `rate` what its file declares. `forgets` is for an FFmpeg whose filters with more than one
 * input don't pass on when their last picture ends. Undefined when the steps hold one that this doesn't know.
 */
export function followSteps(times: PictureTimes, rate: string, { args, steps, forgets }: { args: readonly string[]; steps: readonly string[]; forgets: boolean }, frameRate: number, count: number): (FramePicture | undefined)[] | undefined {
  try {
    const [number, of] = rate.split("/");
    let clock: Fraction = [1n, BigInt(times.scale)], pace: Fraction = [BigInt(number!), BigInt(of ?? 1)], pictures = read(times, args);
    for (const step of steps) {
      const [, name, text = ""] = /^(\w+)=?([\s\S]*)$/.exec(step.replaceAll("'", "")) ?? [];
      if (name === "trim") pictures = trim(pictures, clock, optionsOf(text));
      else if (name === "setpts") pictures = setpts(pictures, clock, expression(text));
      else if (name === "settb") {
        const next = fraction(expression(text)({ AVTB: 1e-6 }));
        pictures = settb(pictures, clock, next);
        clock = next;
      } else if (name === "fps") {
        const [value, ...options] = text.split(":");
        pace = fraction(Number(value));
        pictures = fps(pictures, clock, inverse(pace), optionsOf(options.join(":")));
        clock = inverse(pace);
      } else if (name === "tpad") pictures = tpad(pictures, moved(1, inverse(pace), clock), optionsOf(text));
      else if (name === "loop") pictures = loop(pictures);
      else if (name === "fade") pictures = fade(pictures, clock, optionsOf(text));
      else if (!name || OTHER_CLOCK.test(step)) return;
      else pictures = drawn(pictures, forgets && step.includes(";"));
    }
    return onCanvas(pictures, clock, inverse(fraction(Number(fnum(frameRate)), 1_001_000n)), count)
      .map(shown => shown && { time: times.ticks[shown.picture]! / times.scale, n: shown.n, left: shown.left });
  } catch { return; }
}
