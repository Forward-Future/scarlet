/**
 * What sherpa-onnx does between its two models when it works out who is speaking, so the models' runs can be shared
 * among sessions (speakerCrew.ts): which stretches each voice of a window has to itself, which voices are the same
 * person, and the turns that makes. The library offers no way in there, so this repeats its arithmetic, rounding and
 * ties included. speakerCrew.test.ts holds it against the installed library.
 *
 * The first model reads windows of 10 s, one every 2.5 s, and says for each of a window's frames which of up to three
 * voices speak. Those are the window's own voices: the second model prints each of them, and like prints are one person.
 */
export const WINDOW = 160_000;
export const SHIFT = 40_000;
export const VOICES = 3;
/** The samples between a window's frames, and the samples one frame hears. */
const FRAME_SHIFT = 270, FRAME_SIZE = 991;
/** The frames that fit in a window. */
const FRAMES = Math.floor((WINDOW - FRAME_SIZE) / FRAME_SHIFT) + 1;
/** A voice with fewer frames to itself than this in a window isn't printed. */
const FEWEST_FRAMES = 10;

const f32 = Math.fround;

/** A window's frames, one row a frame and one column a voice: 1 where that voice speaks. */
export type Activity = Uint8Array;
/** A stretch of samples, its end not included. */
export type Range = [from: number, to: number];
export interface GroupedTurn { start: number; end: number; speaker: number }

/** How many windows cover a recording longer than one. The last is filled up with silence. */
export function windowCount(samples: number) {
  return Math.floor((samples - WINDOW) / SHIFT) + 1 + Number((samples - WINDOW) % SHIFT > 0);
}

const frameTime = (() => {
  // One rounding for both steps: the library is built with fused multiply-add.
  const scale = f32(FRAME_SHIFT / 16000), offset = f32(.5 * FRAME_SIZE / 16000);
  return (frame: number) => f32(frame * scale + offset);
})();

/** The frames behind the turns the library gives for one window, where nothing is joined or left out. */
export function activityOf(turns: GroupedTurn[]): Activity {
  const activity = new Uint8Array(FRAMES * VOICES);
  const frameAt = (time: number) => {
    const frame = Math.round((time - .5 * FRAME_SIZE / 16000) / (FRAME_SHIFT / 16000));
    if (frame < 0 || frame > FRAMES || f32(time) !== frameTime(frame)) throw new Error("A window's turn doesn't fall on its frames.");
    return frame;
  };
  for (const { start, end, speaker } of turns) {
    if (!(speaker >= 0 && speaker < VOICES)) throw new Error("A window has a voice too many.");
    for (let frame = frameAt(start), last = frameAt(end); frame < last; frame++) activity[frame * VOICES + speaker] = 1;
  }
  return activity;
}

/** The voices of a window to print, each with the samples of the recording it has to itself. */
export function aloneRanges(activity: Activity, window: number): Array<{ voice: number; ranges: Range[] }> {
  const frames = activity.length / VOICES, offset = window * SHIFT;
  const sampleAt = (frame: number) => Math.trunc(f32(f32(frame / frames) * WINDOW + offset));
  const voices = [];
  for (let voice = 0; voice < VOICES; voice++) {
    const alone = (frame: number) => {
      const row = frame * VOICES;
      return activity[row + voice]! > 0 && activity[row]! + activity[row + 1]! + activity[row + 2]! === 1;
    };
    const ranges: Range[] = [];
    let count = 0, from = -1;
    for (let frame = 0; frame < frames; frame++) {
      if (alone(frame)) {
        count++;
        if (from < 0) from = frame;
      } else if (from >= 0) {
        ranges.push([sampleAt(from), sampleAt(frame)]);
        from = -1;
      }
    }
    if (from >= 0) ranges.push([sampleAt(from), sampleAt(frames - 1)]);
    if (count >= FEWEST_FRAMES) voices.push({ voice, ranges });
  }
  return voices;
}

/**
 * How alike two prints are, in the order the installed library adds single-precision numbers up: read from its compiled
 * code, for prints of a multiple of 16 numbers (its print model gives 512). Added up another way, the last digit differs,
 * and prints about equally far apart can then join in another order and end in other groups. `unit` makes a print one long, and `cosine` compares two such.
 */
export function unit(print: Float32Array): Float32Array {
  const sums = new Float32Array(8);
  for (let i = 0; i < print.length; i += 8) for (let k = 0; k < 8; k++) sums[k] = sums[k]! + f32(print[i + k]! * print[i + k]!);
  const of = (k: number) => f32(sums[k + 4]! + sums[k]!);
  const length = f32(Math.sqrt(f32(f32(of(0) + of(1)) + f32(of(2) + of(3))))) || 1;
  return print.map(x => x / length);
}

/** `sums`: room for the 16 sums it keeps side by side. */
export function cosine(a: Float32Array, b: Float32Array, sums: Float32Array): number {
  for (let k = 0; k < 16; k++) sums[k] = a[k]! * b[k]!;
  // The library's fused steps round once. Exact products added in double precision differ from that in one step of 500 million.
  for (let i = 16; i < a.length; i += 16) for (let k = 0; k < 16; k++) sums[k] = sums[k]! + a[i + k]! * b[i + k]!;
  const of = (k: number) => f32(f32(f32(sums[k + 12]! + sums[k + 8]!) + sums[k + 4]!) + sums[k]!);
  return f32(f32(of(0) + of(1)) + f32(of(2) + of(3)));
}

/**
 * Which prints are one person's: complete linkage over cosine distance, cut at `threshold`, and the groups numbered as
 * they first appear. The steps are those of the library's fastcluster (a nearest-neighbour chain), so that prints
 * equally far apart join in the same order.
 */
export function groupPrints(prints: Float32Array[], threshold: number): number[] {
  const n = prints.length;
  if (n < 2) return prints.map(() => 0);
  if (prints[0]!.length % 16) throw new Error("Prints of this size weren't compared with the library's.");
  const units = prints.map(unit), dot = new Float32Array(16);
  const distance = new Float64Array(n * (n - 1) / 2);
  const at = (i: number, j: number) => i < j ? (2 * n - 3 - i) * i / 2 + j - 1 : (2 * n - 3 - j) * j / 2 + i - 1;
  for (let i = 0, k = 0; i < n; i++) for (let j = i + 1; j < n; j++) distance[k++] = Math.max(0, 1 - cosine(units[i]!, units[j]!, dot));

  // The groups still to join, as a linked list. A joined pair lives on under the later of its two numbers.
  const next = Int32Array.from({ length: n + 1 }, (_, i) => i + 1), previous = Int32Array.from({ length: n + 1 }, (_, i) => i - 1);
  let first = 0;
  const remove = (i: number) => {
    if (i === first) first = next[i]!;
    else {
      next[previous[i]!] = next[i]!;
      previous[next[i]!] = previous[i]!;
    }
  };
  const root = Int32Array.from({ length: n }, (_, i) => i);
  const find = (i: number) => {
    while (root[i] !== i) i = root[i] = root[root[i]!]!;
    return i;
  };
  const chain = new Int32Array(n);
  let tip = 0;
  for (let joined = 0; joined < n - 1; joined++) {
    let a: number, b: number, nearest: number;
    if (tip <= 3) {
      chain[0] = a = first;
      tip = 1;
      b = next[a]!;
      nearest = distance[at(a, b)]!;
      for (let i = next[b]!; i < n; i = next[i]!) {
        const d = distance[at(a, i)]!;
        if (d < nearest) { nearest = d; b = i; }
      }
    } else {
      tip -= 3;
      a = chain[tip - 1]!;
      b = chain[tip]!;
      nearest = distance[at(a, b)]!;
    }
    do {
      chain[tip] = b;
      for (let i = first; i < n; i = next[i]!) {
        if (i === b) continue;
        const d = distance[at(i, b)]!;
        if (d < nearest) { nearest = d; a = i; }
      }
      b = a;
      a = chain[tip++]!;
    } while (b !== chain[tip - 2]);
    if (nearest < threshold) root[find(a)] = find(b);
    const gone = Math.min(a, b), kept = Math.max(a, b);
    remove(gone);
    for (let i = first; i < n; i = next[i]!) {
      if (i !== kept) distance[at(i, kept)] = Math.max(distance[at(i, kept)]!, distance[at(i, gone)]!);
    }
  }
  const names = new Map<number, number>();
  return prints.map((_, i) => {
    const group = find(i);
    if (!names.has(group)) names.set(group, names.size);
    return names.get(group)!;
  });
}

/**
 * The places of the `k` largest values. Which of equal values is taken is up to the C++ library sherpa-onnx is built
 * with: this is libc++'s `partial_sort`, so it holds on a Mac only. Two people heard in as many windows are common.
 */
function largest(values: Int32Array, k: number): number[] {
  const order = Array.from(values, (_, i) => i);
  const before = (a: number, b: number) => values[a]! > values[b]!;
  const sift = (start: number) => {
    let child = 2 * start + 1;
    if (child >= k) return;
    if (child + 1 < k && before(order[child]!, order[child + 1]!)) child++;
    if (before(order[child]!, order[start]!)) return;
    const top = order[start]!;
    do {
      order[start] = order[child]!;
      start = child;
      child = 2 * start + 1;
      if (child >= k) break;
      if (child + 1 < k && before(order[child]!, order[child + 1]!)) child++;
    } while (!before(order[child]!, top));
    order[start] = top;
  };
  for (let start = (k - 2) >> 1; start >= 0; start--) sift(start);
  for (let i = k; i < order.length; i++) {
    if (!before(order[i]!, order[0]!)) continue;
    [order[0], order[i]] = [order[i]!, order[0]!];
    sift(0);
  }
  return order.slice(0, k);
}

/**
 * The turns of the whole recording. Windows overlap, so for each frame they say between them how many people speak, on
 * average, and that many of the groups heard there most are the ones that do. `groups` has the group of each printed voice.
 */
export function joinWindows(windows: Activity[], groups: Array<{ window: number; voice: number; group: number }>, samples: number, minDurationOn: number, minDurationOff: number): GroupedTurn[] {
  const frames = windows[0]!.length / VOICES, people = Math.max(...groups.map(g => g.group)) + 1;
  const total = Math.floor((WINDOW + (windows.length - 1) * SHIFT) / FRAME_SHIFT) + 1;
  const firstFrame = (window: number) => Math.trunc(f32(f32(f32(window * SHIFT) / FRAME_SHIFT) + .5));
  const speaking = new Float32Array(total), heardIn = new Float32Array(total);
  windows.forEach((activity, window) => {
    const first = firstFrame(window);
    for (let frame = 0; frame < frames; frame++) {
      const row = frame * VOICES;
      speaking[first + frame]! += activity[row]! + activity[row + 1]! + activity[row + 2]!;
      heardIn[first + frame]!++;
    }
  });

  const votes = new Int32Array(total * people), voicesOf: Array<Array<{ voice: number; group: number }>> = windows.map(() => []);
  for (const { window, ...voice } of groups) voicesOf[window]!.push(voice);
  for (const [window, voices] of voicesOf.entries()) {
    const first = firstFrame(window), activity = windows[window]!;
    for (let frame = 0; frame < frames; frame++) {
      // Two voices of a window in one group are one person, counted once.
      const heard = new Set<number>();
      for (const { voice, group } of voices) if (activity[frame * VOICES + voice]) heard.add(group);
      for (const group of heard) votes[(first + frame) * people + group]!++;
    }
  }

  // The last window runs on past the recording's end, in silence. What it hears there doesn't count.
  const end = Math.min(total, Math.floor(samples / FRAME_SHIFT) + 1);
  const speaks = Array.from({ length: people }, () => new Uint8Array(end));
  for (let frame = 0; frame < end; frame++) {
    const count = Math.min(people, Math.trunc(f32(f32(speaking[frame]! / f32(heardIn[frame]! + f32(1e-12))) + .5)));
    if (count) for (const group of largest(votes.subarray(frame * people, (frame + 1) * people), count)) speaks[group]![frame] = 1;
  }

  const turns: GroupedTurn[] = [];
  speaks.forEach((row, speaker) => {
    const joined: Array<{ start: number; end: number }> = [];
    const add = (from: number, to: number) => {
      const start = frameTime(from), end = frameTime(to), last = joined.at(-1);
      if (last && f32(start - last.end) < f32(minDurationOff)) last.end = end;
      else joined.push({ start, end });
    };
    let from = -1;
    for (let frame = 0; frame < end; frame++) {
      if (row[frame]) { if (from < 0) from = frame; }
      else if (from >= 0) { add(from, frame); from = -1; }
    }
    if (from >= 0) add(from, end - 1);
    for (const t of joined) if (f32(t.end - t.start) > f32(minDurationOn)) turns.push({ ...t, speaker });
  });
  return turns.sort((a, b) => a.start - b.start || a.speaker - b.speaker);
}
