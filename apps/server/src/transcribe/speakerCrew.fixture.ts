/**
 * Two tiny speaker models, and recordings for them, so sherpa-onnx itself can be run on any arrangement of voices in
 * milliseconds and with nothing downloaded. The windows model reads who speaks from numbers written into the sound; the
 * print model describes the sound's tone.
 */
import { constant, model, node } from "./onnxFile.js";
import { SHIFT, windowCount, WINDOW } from "./speakerGrouping.js";

const FRAMES = 589, FRAME = 270, MIDDLE = 495;
/** The classes the windows model answers in: nobody, one of three voices, or two of them. */
const CLASSES = [[], [0], [1], [2], [0, 1], [0, 2], [1, 2]];

export function random(seed: number) {
  return () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
  };
}

const whole = (name: string, ...values: number[]) => constant(name, [values.length], BigInt64Array.from(values, BigInt));

/**
 * The sample in the middle of each frame, times 1000, is the frame's class. `ringing`: with nobody and the first voice
 * changed round, so that voice speaks on in the silence after a recording's end, as real voices do for a moment.
 */
export const windowsModel = ({ ringing = false } = {}) => model(["x", "N", 1, "T"], ["y", "N", "F", 7], [
  whole("from", MIDDLE), whole("to", MIDDLE + (FRAMES - 1) * FRAME + 1), whole("axis", 2), whole("step", FRAME),
  constant("scale", [1], Float32Array.of(1000)), constant("classes", [1, 1, 7], Float32Array.from(ringing ? [1, 0, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 4, 5, 6])),
  node("Slice", ["x", "from", "to", "axis", "step"], "middles"), node("Transpose", ["middles"], "column", { perm: [0, 2, 1] }),
  node("Mul", ["column", "scale"], "class"), node("Sub", ["class", "classes"], "off"), node("Mul", ["off", "off"], "square"),
  node("Neg", ["square"], "score"), node("LogSoftmax", ["score"], "y", { axis: 2 }),
], { num_speakers: 3, powerset_max_classes: 2, num_classes: 7, sample_rate: 16000, window_size: WINDOW, receptive_field_size: 991, receptive_field_shift: FRAME, model_type: "pyannote-segmentation-3.0", version: 1 });

/**
 * `coarse` rounds prints, so many are equally far apart. `gaps` makes some of them no number at all, which the library
 * leaves out.
 */
export function printsModel({ coarse = false, gaps = false, seed = 1 } = {}) {
  const next = random(seed), size = 16;
  const mix = Float32Array.from({ length: 80 * size }, () => next() - .5);
  const steps: ReturnType<typeof node>[] = [];
  let last = "x";
  const then = (type: string, name: string, other?: string, attributes = {}) => { steps.push(node(type, other ? [last, other] : [last], name, attributes)); last = name; };
  // The loudest bands count for nearly everything, so people with tones of their own are far apart.
  then("ReduceMean", "mean", undefined, { axes: [1], keepdims: 0 });
  then("Softmax", "tone", undefined, { axis: 1 });
  then("MatMul", "mixed", "mix");
  if (gaps) { then("Add", "raised", "low"); then("Sqrt", "root"); then("Sub", "lowered", "high"); }
  if (coarse) { then("Mul", "louder", "four"); then("Round", "round"); }
  then("Add", "embedding", "middle");
  return model(["x", "N", "T", 80], ["embedding", "N", size], [constant("mix", [80, size], mix), constant("middle", [1], Float32Array.of(.01)), constant("low", [1], Float32Array.of(.49)), constant("high", [1], Float32Array.of(.7)), constant("four", [1], Float32Array.of(4)), ...steps],
    { framework: "3d-speaker", language: "none", url: "", comment: "", sample_rate: 16000, output_dim: size, normalize_samples: 1, feature_normalize_type: "" });
}

export interface Recording { samples: number; people: number; seed: number;
  /** How often a frame says something other than what is heard, 0 to 1. */
  flicker?: number;
  /** How often nobody speaks and how often two do. */
  silence?: number; overlap?: number;
  /** The longest turn in seconds. */
  longest?: number;
  /** For the windows model of the same name. */
  ringing?: boolean }

/** People taking turns, each with a tone of their own, and each window naming them in an order of its own. */
export function recording({ samples, people, seed, flicker = .02, silence = .2, overlap = .2, longest = 8, ringing = false }: Recording): Float32Array {
  const next = random(seed), pick = (n: number) => Math.floor(next() * n);
  const audio = new Float32Array(samples), step = 160, speaking: number[][] = [];
  while (speaking.length * step < samples) {
    const one = pick(people), other = pick(people);
    const now = people === 0 || next() < silence ? [] : next() < overlap && other !== one ? [one, other] : [one];
    for (let left = Math.ceil(next() ** 2 * longest * 100); left >= 0; left--) speaking.push(now);
  }
  const tones = Array.from({ length: people }, () => [100 + pick(3000), 200 + pick(7000), .02 + next() * .3] as const);
  for (let i = 0; i < samples; i++) {
    let value = (next() - .5) * .01;
    for (const person of speaking[Math.floor(i / step)]!) {
      const [low, high, level] = tones[person]!;
      value += level * (Math.sin(i * low * Math.PI / 8000) + Math.sin(i * high * Math.PI / 8000));
    }
    audio[i] = value;
  }
  // No two windows that overlap read the same samples, so each can be told something of its own.
  for (let window = 0; window < Math.max(1, windowCount(samples)); window++) {
    const order: number[] = [];
    for (let frame = 0; frame < FRAMES; frame++) {
      const at = window * SHIFT + frame * FRAME + MIDDLE;
      if (at >= samples) break;
      const voices = speaking[Math.floor(at / step)]!.map(person => {
        if (!order.includes(person)) order.splice(pick(order.length + 1), 0, person);
        return order.indexOf(person);
      }).filter(voice => voice < 3).sort();
      const said = CLASSES.findIndex(c => c.join() === voices.join());
      const told = next() < flicker ? pick(7) : Math.max(0, said);
      audio[at] = (ringing && told < 2 ? 1 - told : told) / 1000;
    }
  }
  return audio;
}
