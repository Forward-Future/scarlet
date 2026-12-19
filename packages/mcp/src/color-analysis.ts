/**
 * Measurements of display-referred RGB, after the same camera conversion as the preview.
 * A rectangle describes which pixels were sampled. It never becomes an edit or a mask.
 */
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { imageDimensions } from "./image-dimensions.js";
import { gradePixel, type Grade } from "@scarlet/timeline";
import { round2, round4 } from "./analysis.js";

export interface ColorFrame { width: number; height: number; rgb: Uint8Array }
export interface ColorSample extends ColorFrame {
  area?: readonly number[]; // left, top, right, bottom in percent, like timeline_frame
  time?: number;
}
export function decodeColorFrame(bytes: Buffer): ColorFrame {
  const size = imageDimensions(bytes);
  if (!size || !size.width || !size.height || size.width * size.height > 16_777_216) throw new Error("Use a JPEG or PNG up to 16 megapixels.");
  const png = bytes[0] === 0x89;
  const decoded = png ? PNG.sync.read(bytes, { checkCRC: true }) :
    jpeg.decode(bytes, { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 17, maxMemoryUsageInMB: 384 });
  const stride = png ? 4 : 3;
  const scale = Math.max(1, Math.max(decoded.width, decoded.height) / 768);
  const width = Math.max(1, Math.round(decoded.width / scale)), height = Math.max(1, Math.round(decoded.height / scale));
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const row = Math.floor((y + .5) * decoded.height / height) * decoded.width;
    for (let x = 0; x < width; x++) {
      const i = (row + Math.floor((x + .5) * decoded.width / width)) * stride;
      const out = (y * width + x) * 3;
      if (png && decoded.data[i + 3] !== 255) throw new Error("Choose an opaque reference. Transparent pixels have no fixed appearance.");
      for (let c = 0; c < 3; c++) rgb[out + c] = decoded.data[i + c]!;
    }
  }
  return { width, height, rgb };
}

/** Encode the small visual copy only after measuring the decoded, lossless picture. */
export function colorFrameJpeg({ width, height, rgb }: ColorFrame): string {
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
    data[i] = rgb[j]!; data[i + 1] = rgb[j + 1]!; data[i + 2] = rgb[j + 2]!; data[i + 3] = 255;
  }
  return jpeg.encode({ width, height, data }, 88).data.toString("base64");
}

type RGB = [number, number, number];
const luma = (r: number, g: number, b: number) => g + .2126 * (r - g) + .0722 * (b - g);
const pct = (n: number, total: number) => round4(100 * n / total);
const zeros = (count: number): number[] => Array(count).fill(0);
function bounds({ width, height, rgb, area = [0, 0, 100, 100] }: ColorSample) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width * height * 3 !== rgb.length)
    throw new Error("Expected one packed RGB frame. Check the decoded dimensions and channel count.");
  if (area.length !== 4 || !area.every(n => Number.isFinite(n) && n >= 0 && n <= 100)
    || area[0]! >= area[2]! || area[1]! >= area[3]!)
    throw new Error("Sample a nonempty area as [left, top, right, bottom] in percent from 0 to 100.");
  const x = Math.floor(width * area[0]! / 100), y = Math.floor(height * area[1]! / 100);
  const w = Math.ceil(width * area[2]! / 100) - x, h = Math.ceil(height * area[3]! / 100) - y;
  return { x, y, w, h, area };
}

/** Accumulate counts before encoding. Each frame spans the full horizontal range of its selected area. */
export function colorScopes(bins: 8 | 16 = 16) {
  const bin = (value: number) => Math.max(0, Math.min(bins - 1, Math.floor(value * bins)));
  const row = (value: number) => (bins - 1 - bin(value)) * bins;
  const size = bins * bins;
  const waveform = zeros(size), vectorscope = zeros(size), parade = [zeros(size), zeros(size), zeros(size)];
  const histogram = [zeros(bins), zeros(bins), zeros(bins), zeros(bins)];
  // One character per cell. Log density keeps sparse traces visible beside a large flat background.
  const grid = (counts: number[]) => {
    const peak = Math.max(...counts);
    const codes = counts.map(count => count ? Math.ceil(15 * (Math.log1p(count) / Math.log1p(peak))).toString(16) : "0");
    return Array.from({ length: bins }, (_, i) => codes.slice(i * bins, (i + 1) * bins).join(""));
  };
  return {
    add(x: number, y: number, r: number, g: number, b: number) {
      const col = bin(x);
      waveform[row(y) + col]!++;
      vectorscope[row(.5 + (r - y) / 1.5748) + bin(.5 + (b - y) / 1.8556)]!++;
      parade[0]![row(r) + col]!++; parade[1]![row(g) + col]!++; parade[2]![row(b) + col]!++;
      histogram[0]![bin(y)]!++; histogram[1]![bin(r)]!++; histogram[2]![bin(g)]!++; histogram[3]![bin(b)]!++;
    },
    read: () => ({
      key: "Histogram counts low to high. Grids top down, 0 empty to f peak log density per grid. Waveform/parade: x across area, high signal at top. Vector: Cb right, Cr up, neutral center.",
      histogram: { luma: histogram[0], red: histogram[1], green: histogram[2], blue: histogram[3] },
      waveform: grid(waveform), paradeRGB: parade.map(grid), vectorscope: grid(vectorscope),
    }),
  };
}

function channelMean(totals: number[], n: number): RGB {
  return [round4(totals[0]! / n), round4(totals[1]! / n), round4(totals[2]! / n)];
}

/** A channel at full comes back at 252 to 255 from the limited-range video a picture of the edit is drawn as. */
const FULL = 252;

/** "skin" names a region the caller identified. No pixel is selected or rejected on the basis of its complexion. */
export function analyzeColor(sample: ColorSample, options: {
  scopes?: boolean; skin?: boolean; totals?: ReturnType<typeof colorScopes>;
} = {}) {
  const { x, y, w, h, area } = bounds(sample);
  const plots = options.scopes ? colorScopes() : undefined;
  const n = w * h, hist = zeros(256), all = zeros(3), low = zeros(3), high = zeros(3);
  const bands = [zeros(3), zeros(3), zeros(3)], counts = zeros(3);
  let black = 0, white = 0, sum = 0, sat = 0, vx = 0, vy = 0, chroma = 0;
  const data = sample.rgb;
  for (let j = y; j < y + h; j++) {
    let k = (j * sample.width + x) * 3;
    for (let i = 0; i < w; i++, k += 3) {
      const r = data[k]! / 255, g = data[k + 1]! / 255, b = data[k + 2]! / 255;
      const v = luma(r, g, b), hi = Math.max(r, g, b), lo = Math.min(r, g, b);
      sum += v;
      sat += hi ? (hi - lo) / hi : 0;
      hist[Math.round(v * 255)]!++;
      if (hi === 0) black++;
      if (lo >= FULL / 255) white++;
      const band = v < 1 / 3 ? 0 : v < 2 / 3 ? 1 : 2;
      counts[band]!++;
      for (let c = 0; c < 3; c++) {
        const code = data[k + c]!;
        if (code === 0) low[c]!++;
        if (code >= FULL) high[c]!++;
        all[c]! += code / 255;
        bands[band]![c]! += code / 255;
      }
      if (options.skin) {
        // Angle of the mean Cb/Cr vector. Coherence is zero for opposing vectors and one for aligned ones.
        const cb = (b - v) / 1.8556, cr = (r - v) / 1.5748;
        vx += cb; vy += cr; chroma += Math.hypot(cb, cr);
      }
      plots?.add((i + .5) / w, v, r, g, b);
      options.totals?.add((i + .5) / w, v, r, g, b);
    }
  }
  const quantile = (p: number) => {
    let rank = Math.ceil(n * p);
    for (let i = 0; i < 256; i++) if ((rank -= hist[i]!) <= 0) return round4(i / 255);
    return 1;
  };
  const tone = (i: number) => {
    const count = counts[i]!;
    if (!count) return null;
    const [r, g, b] = channelMean(bands[i]!, count);
    return { pct: pct(count, n), meanRGB: [r, g, b], redMinusBlue: round4(r - b), greenMinusRB: round4(g - (r + b) / 2) };
  };
  const length = Math.hypot(vx, vy);
  return {
    ...(sample.time !== undefined && { time: sample.time }), area, pixels: n,
    luma: { p01: quantile(.01), p10: quantile(.1), p50: quantile(.5), p90: quantile(.9), p99: quantile(.99), mean: round4(sum / n) },
    meanRGB: channelMean(all, n), saturation: round4(sat / n),
    clipPct: { black: pct(black, n), white: pct(white, n), lowRGB: low.map(v => pct(v, n)), highRGB: high.map(v => pct(v, n)) },
    tones: { shadows: tone(0), midtones: tone(1), highlights: tone(2) },
    ...(options.skin && { skin: {
      sample: "Whole supplied region, including any non-skin pixels. Cb to Cr angle in degrees. Coherence 0..1 measures agreement of hues.",
      angle: length > n * 1e-10 ? round2((Math.atan2(vy, vx) * 180 / Math.PI + 360) % 360) : null,
      chroma: round4(chroma / n), coherence: chroma > n * 1e-10 ? round4(length / chroma) : null,
    } }),
    ...(plots && { scopes: plots.read() }),
  };
}

/**
 * Compare horizontal and vertical neighbors on the same rendered pixels. Use the baseline to choose
 * both ends of every pair so moving a tone across a band boundary cannot masquerade as lost detail.
 * This measures local contrast, including noise. A flat or tiny selection may have no pairs at all.
 */
export function shadowDetail(source: ColorSample, output: ColorSample = source) {
  const { x, y, w, h } = bounds(source);
  const other = output === source ? undefined : bounds(output);
  if (other && (source.width !== output.width || source.height !== output.height || source.time !== output.time ||
    x !== other.x || y !== other.y || w !== other.w || h !== other.h)) {
    throw new Error("Compare shadow detail at the same time and area of the same render size.");
  }
  const shadowEnd = 255 / 3; // The same signal band as tones.shadows, here measured before normalization.
  const row = new Float64Array(w), base = new Float64Array(w);
  let pairs = 0, before = 0, after = 0, pixels = 0, toBlack = 0, nearBlack = 0, nearWhite = 0;
  for (let j = 0; j < h; j++) {
    let k = ((y + j) * source.width + x) * 3;
    for (let i = 0; i < w; i++, k += 3) {
      const a = luma(source.rgb[k]!, source.rgb[k + 1]!, source.rgb[k + 2]!);
      const b = other ? luma(output.rgb[k]!, output.rgb[k + 1]!, output.rgb[k + 2]!) : a;
      // A trace of chroma can keep an effectively black pixel above RGB zero after conversion.
      if (b <= 2) nearBlack++;
      if (b >= 253) nearWhite++;
      if (a < shadowEnd) {
        pixels++;
        if (a > 0 && b === 0) toBlack++;
        if (i && base[i - 1]! < shadowEnd) {
          before += Math.abs(a - base[i - 1]!); after += Math.abs(b - row[i - 1]!); pairs++;
        }
        if (j && base[i]! < shadowEnd) {
          before += Math.abs(a - base[i]!); after += Math.abs(b - row[i]!); pairs++;
        }
      }
      base[i] = a; row[i] = b;
    }
  }
  return {
    pixels, pairs, contrast: pairs ? round4(after / (255 * pairs)) : null,
    nearBlackPct: pct(nearBlack, w * h), nearWhitePct: pct(nearWhite, w * h),
    ...(other && { before: pairs ? round4(before / (255 * pairs)) : null, newBlackPct: pixels ? pct(toBlack, pixels) : null }),
  };
}

function requireSamples(samples: readonly ColorSample[]) {
  if (!samples.length) throw new Error("Choose at least one frame to measure.");
}
const mean = (values: number[]) => values.reduce((s, v) => s + v, 0) / values.length;

/** Signed changes between consecutive supplied frames. Nothing labels a cut or assumes lighting should be constant. */
export function summarizeColor(samples: readonly ColorSample[], readings?: readonly ReturnType<typeof analyzeColor>[]) {
  requireSamples(samples);
  const frames = readings ?? samples.map(s => analyzeColor(s));
  if (frames.length !== samples.length) throw new Error("Provide one reading per frame.");
  const levels = frames.map(f => f.luma.mean);
  return {
    frames: frames.length,
    meanLuma: round4(mean(levels)), lumaRange: [Math.min(...levels), Math.max(...levels)],
    meanRGB: [0, 1, 2].map(c => round4(mean(frames.map(f => f.meanRGB[c]!)))),
    saturation: round4(mean(frames.map(f => f.saturation))),
    changes: frames.slice(1).map((frame, i) => {
      const prev = frames[i]!;
      return {
        from: prev.time ?? i, to: frame.time ?? i + 1,
        luma: round4(frame.luma.mean - prev.luma.mean),
        rgb: frame.meanRGB.map((v, c) => round4(v - prev.meanRGB[c]!)),
        saturation: round4(frame.saturation - prev.saturation),
      };
    }),
  };
}

/** Keep the fit cost bounded regardless of resolution. Equal weight per frame and a regular grid over each crop. */
function grid(samples: readonly ColorSample[]) {
  requireSamples(samples);
  const points: { rgb: RGB; y: number; weight: number }[] = [];
  for (const sample of samples) {
    const { x, y, w, h } = bounds(sample);
    const budget = Math.ceil(1536 / samples.length);
    const nx = Math.min(w, budget, Math.ceil(Math.sqrt(budget * w / h)));
    const ny = Math.min(h, Math.ceil(budget / nx));
    const weight = 1 / (nx * ny * samples.length);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const pos = ((y + Math.floor((j + .5) * h / ny)) * sample.width + x + Math.floor((i + .5) * w / nx)) * 3;
      const rgb: RGB = [sample.rgb[pos]! / 255, sample.rgb[pos + 1]! / 255, sample.rgb[pos + 2]! / 255];
      points.push({ rgb, y: luma(...rgb), weight });
    }
  }
  return points.sort((a, b) => a.y - b.y);
}

type Grid = ReturnType<typeof grid>;
/**
 * In each third by brightness rank, compare light level and two independent color differences.
 * Equal-luma pixels share a rank, so a reordering of flat colors cannot change the fit.
 * Keep the source ranks fixed during the search. Re-measure the rendered order for the estimate.
 */
function features(points: Grid, grade?: Grade) {
  const result = zeros(10);
  let rank = 0;
  for (let i = 0; i < points.length;) {
    let j = i, mass = 0, y = 0, red = 0, blue = 0;
    do {
      const p = points[j++]!;
      const [r, g, b] = grade ? gradePixel(grade, p.rgb) : p.rgb;
      const v = luma(r, g, b), max = Math.max(r, g, b);
      y += v * p.weight;
      red += (r - v) * p.weight;
      blue += (b - v) * p.weight;
      result[9]! += (max === 0 ? 0 : (max - Math.min(r, g, b)) / max) * p.weight;
      mass += p.weight;
    } while (j < points.length && points[j]!.y === points[i]!.y);
    for (let band = 0; band < 3; band++) {
      const overlap = Math.min(rank + mass, (band + 1) / 3) - Math.max(rank, band / 3);
      if (overlap <= 0) continue;
      const w = 3 * overlap / mass;
      result[band]! += w * y;
      result[band + 3]! += w * red;
      result[band + 6]! += w * blue;
    }
    rank += mass;
    i = j;
  }
  return result;
}

function difference(from: number[], to: number[]) {
  const d = to.map((v, i) => v - from[i]!);
  return {
    luma: d.slice(0, 3).map(round4), redMinusLuma: d.slice(3, 6).map(round4), blueMinusLuma: d.slice(6, 9).map(round4),
    saturation: round4(d[9]!), rms: round4(Math.sqrt(mean(d.map(x => x * x)))),
  };
}

export function compareColor(source: readonly ColorSample[], target: readonly ColorSample[]) {
  return difference(features(grid(source)), features(grid(target)));
}

export interface MatchStrengths { brightness?: number; color?: number; saturation?: number }

/** Fit only the requested axes. Reconstruct green so the red/blue offsets do not move Rec.709 luma. */
function correction(values: number[]): Grade {
  const [exposure, contrast, sat] = values.map(round4);
  const grade: Grade = {};
  if (exposure) grade.exposure = exposure;
  if (contrast) grade.contrast = round4(1 + contrast);
  if (sat) grade.saturation = round4(1 + sat);
  const bands = ["shadows", "midtones", "highlights"] as const;
  for (const [i, band] of bands.entries()) {
    const r = values[3 + i]!, b = values[6 + i]!;
    const offset = [round4(r), round4(-(.2126 * r + .0722 * b) / .7152), round4(b)];
    if (offset.some(Boolean)) grade[band] = offset;
  }
  return grade;
}

/** Solve the positive definite, 9-control normal equations. Regularization keeps even flat patches nonsingular. */
function solve(a: number[][]) {
  for (let i = 0; i < a.length; i++) {
    const row = a[i]!, pivot = row[i]!;
    for (let k = i; k < row.length; k++) row[k]! /= pivot;
    for (const other of a) {
      if (other === row) continue;
      const multiple = other[i]!;
      for (let k = i; k < row.length; k++) other[k]! -= multiple * row[k]!;
    }
  }
  return a.map(row => row[a.length]!);
}

/**
 * A bounded least-squares search over editable controls, never an aesthetic verdict.
 * The reported residual is against the supplied reference, even when only a partial match was requested.
 */
export function fitColor(source: readonly ColorSample[], reference: readonly ColorSample[], strengths: MatchStrengths = {}) {
  const { brightness = 1, color = 1, saturation = 1 } = strengths;
  if (![brightness, color, saturation].every(v => Number.isFinite(v) && v >= 0 && v <= 1))
    throw new Error("Choose brightness, color and saturation strengths between 0 and 1.");
  const a = grid(source), b = grid(reference);
  const from = features(a), to = features(b);
  const target = from.map((v, i) => v + (to[i]! - v) * (i < 3 ? brightness : i < 9 ? color : saturation));
  // Fit with damped Gauss-Newton. A crop can span almost no tonal range. A least-change penalty
  // in control units avoids huge opposing changes to unseen tones that fit the same few pixels.
  const penalty = [.004, .035, .025, .08, .08, .08, .08, .08, .08];
  const enabled = [brightness, brightness, saturation, color, color, color, color, color, color];
  const limits = [3, 2, 2, 1, 1, 1, 1, 1, 1];
  const dot = (x: number[], y: number[]) => x.reduce((sum, v, i) => sum + v * y[i]!, 0);
  const error = (actual: number[]) => target.map((v, i) => v - actual[i]!);
  const cost = (residual: number[], controls: number[]) =>
    dot(residual, residual) + controls.reduce((sum, v, i) => sum + penalty[i]! * v * v, 0);
  let values = zeros(9), current = from;
  for (let iteration = 0; iteration < 6; iteration++) {
    const residual = error(current), best = cost(residual, values);
    if (!best) break;
    const columns = values.map((value, i) => {
      if (!enabled[i]) return zeros(target.length);
      // For a uniform black or white swatch, the positive exposure/contrast derivative can be
      // completely clipped. Probe toward the interior at the starting point instead.
      const step = value > 0 || (!value && i <= 1 && (from[0] === 1 || from[2] === 0)) ? -.002 : .002;
      const next = [...values];
      next[i] = value + step;
      return features(a, correction(next)).map((v, j) => (v - current[j]!) / step);
    });
    const delta = solve(columns.map((column, i) => [
      ...columns.map((other, j) => dot(column, other) + (i === j ? penalty[i]! : 0)),
      dot(column, residual) - penalty[i]! * values[i]!,
    ]));
    let improved = false;
    for (const scale of [1, .5, .25, .125]) {
      const next = values.map((v, i) => Math.max(i ? -1 : -3, Math.min(limits[i]!, v + scale * delta[i]!)));
      const estimate = features(a, correction(next));
      if (cost(error(estimate), next) >= best) continue;
      values = next;
      current = estimate;
      improved = true;
      break;
    }
    if (!improved) break;
  }
  const params = correction(values);
  const graded = a.map(p => {
    const rgb = gradePixel(params, p.rgb);
    return { rgb, weight: p.weight, y: luma(...rgb) };
  }).sort((p, q) => p.y - q.y);
  const predicted = features(graded);
  const changed = cost(error(predicted), values) < cost(error(from), zeros(9));
  return {
    effect: changed ? { type: "grade" as const, enabled: true, params } : null,
    before: difference(from, to), predicted: difference(changed ? predicted : from, to),
    sampledPixels: { source: a.length, reference: b.length },
    sampledLumaRange: { source: [round4(a[0]!.y), round4(a.at(-1)!.y)], reference: [round4(b[0]!.y), round4(b.at(-1)!.y)] },
    key: "Reference minus sample, darkest to lightest thirds by brightness rank. RMS across the ten differences. Predictions use sampled RGB before compositing.",
  };
}
