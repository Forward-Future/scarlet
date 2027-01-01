// A long recording has hundreds of thousands of offsets to try a passage at, and only those that score near a match
// decide the answer. A Fourier transform estimates every score at once, so the exact sum is needed at a few of them.

const SIZE = 4096;
const COS = Float64Array.from({ length: SIZE / 2 }, (_, k) => Math.cos(-2 * Math.PI * k / SIZE));
const SIN = Float64Array.from({ length: SIZE / 2 }, (_, k) => Math.sin(-2 * Math.PI * k / SIZE));
const REVERSED = (() => {
  const table = new Uint16Array(SIZE);
  for (let i = 1; i < SIZE; i++) table[i] = (table[i >> 1]! >> 1) | ((i & 1) * (SIZE >> 1));
  return table;
})();

/** In-place radix-2 transform. Swapping `re` and `im` runs it backwards, unscaled. */
function transform(re: Float64Array, im: Float64Array) {
  for (let i = 1; i < SIZE; i++) {
    const j = REVERSED[i]!;
    if (i < j) {
      const r = re[i]!, m = im[i]!;
      re[i] = re[j]!; im[i] = im[j]!;
      re[j] = r; im[j] = m;
    }
  }
  for (let a = 0; a < SIZE; a += 2) {
    const r = re[a + 1]!, m = im[a + 1]!;
    re[a + 1] = re[a]! - r; im[a + 1] = im[a]! - m;
    re[a] = re[a]! + r; im[a] = im[a]! + m;
  }
  for (let size = 4; size <= SIZE; size <<= 1) {
    const half = size >> 1, stride = SIZE / size;
    for (let k = 0; k < half; k++) {
      const wr = COS[k * stride]!, wi = SIN[k * stride]!;
      for (let a = k; a < SIZE; a += size) {
        const b = a + half;
        const tr = wr * re[b]! - wi * im[b]!, ti = wr * im[b]! + wi * re[b]!;
        re[b] = re[a]! - tr; im[b] = im[a]! - ti;
        re[a] = re[a]! + tr; im[a] = im[a]! + ti;
      }
    }
  }
}

/** Far above what rounding in the transform and in a direct sum of `width` products can add up to. */
const SLACK = 1e-8;

export type SyncScreen = (centered: Float64Array, energy: number, floor: number, visit: (offset: number) => void) => void;

/**
 * Find every offset whose correlation with a passage may reach `floor`, and some that don't. Undefined when the levels
 * aren't ordinary finite numbers, where an estimate can't be bounded.
 */
export function syncScreen(peaks: Float64Array, variance: Float64Array, width: number): SyncScreen | undefined {
  let largest = 0;
  for (const peak of peaks) {
    const level = Math.abs(peak);
    if (!(level <= 1e6)) return;
    if (level > largest) largest = level;
  }
  for (const v of variance) if (!Number.isFinite(v)) return;
  const count = variance.length, step = SIZE - width + 1;
  // Two stretches go through each transform, one in its real part and one in its imaginary part.
  const pairs: Array<{ re: Float64Array; im: Float64Array }> = [];
  for (let from = 0; from < count; from += 2 * step) {
    const re = new Float64Array(SIZE), im = new Float64Array(SIZE);
    re.set(peaks.subarray(from, from + SIZE));
    im.set(peaks.subarray(Math.min(peaks.length, from + step), from + step + SIZE));
    transform(re, im);
    pairs.push({ re, im });
  }
  const wr = new Float64Array(SIZE), wi = new Float64Array(SIZE), re = new Float64Array(SIZE), im = new Float64Array(SIZE);
  return (centered, energy, floor, visit) => {
    wr.fill(0); wi.fill(0);
    let reach = 0;
    for (let j = 0; j < width; j++) { wr[j] = centered[j]!; reach += Math.abs(centered[j]!); }
    transform(wr, wi);
    for (let k = 0; k < SIZE; k++) { wr[k] = wr[k]! / SIZE; wi[k] = wi[k]! / SIZE; }
    const slack = SLACK * largest * reach + 1e-300;
    const scale = floor * floor * energy;
    const check = (sums: Float64Array, from: number) => {
      const end = Math.min(step, count - from);
      for (let k = 0; k < end; k++) {
        const sum = sums[k]! + slack;
        if (sum < 0) continue;
        const v = variance[from + k]!;
        if (v > 1e-8 && sum * sum >= scale * v) visit(from + k);
      }
    };
    for (let n = 0; n < pairs.length; n++) {
      const pair = pairs[n]!;
      // Correlation is the product with the passage's conjugate spectrum.
      for (let k = 0; k < SIZE; k++) {
        const ar = pair.re[k]!, ai = pair.im[k]!, br = wr[k]!, bi = wi[k]!;
        re[k] = ar * br + ai * bi;
        im[k] = ai * br - ar * bi;
      }
      transform(im, re);
      check(re, 2 * n * step);
      check(im, (2 * n + 1) * step);
    }
  };
}
