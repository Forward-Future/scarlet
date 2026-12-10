/** A view of the camera embedded in a screen capture can be a shared clock, even with silent audio.
 * Locate the picture by appearance, then compare its *changes* over time. A still or a repeated
 * motion cannot establish a unique offset. A preview can itself be delayed by the capture software.
 */
export interface PreviewWindow {
  /** Source seconds of the first sample, then one grayscale image every 1 / fps seconds. */
  start: number;
  fps: number;
  width: number;
  height: number;
  frames: readonly Uint8Array[];
}

export interface PreviewMatch {
  /** Camera source time minus screen source time, in seconds. */
  offset: number;
  /** Center of the supporting motion in screen source seconds. */
  screenAt: number;
  /** Count of correlated motion comparisons. Their intervals can overlap. */
  support: number;
  /** Mean signed motion correlation across the overlap, including poor matches. */
  score: number;
  /** Sampling and peak-width uncertainty in seconds. Excludes capture software latency. */
  uncertainty: number;
}

export interface PreviewSync {
  offset: number;
  matchedWindows: number;
  support: number;
  uncertainty: number;
}

export function previewGray(rgb: Uint8Array): Uint8Array {
  if (rgb.length % 3) return new Uint8Array();
  const gray = new Uint8Array(rgb.length / 3);
  for (let i = 0, p = 0; i < gray.length; i++, p += 3) {
    gray[i] = (3 * rgb[p]! + 6 * rgb[p + 1]! + rgb[p + 2]! + 5) / 10;
  }
  return gray;
}

interface Box { x: number; y: number; w: number; h: number }
const full = (a: PreviewWindow): Box => ({ x: 0, y: 0, w: a.width, h: a.height });
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Sample the same positions in pictures of different sizes. */
function grid(stride: number, box: Box, cols: number, rows: number) {
  const indices = new Int32Array(cols * rows);
  for (let y = 0, i = 0; y < rows; y++) {
    const base = (box.y + Math.floor((y + .5) * box.h / rows)) * stride + box.x;
    for (let x = 0; x < cols; x++) indices[i++] = base + Math.floor((x + .5) * box.w / cols);
  }
  return indices;
}

/** Unit length, with overall level removed. Flat pictures and negligible motion have no direction. */
function unit(a: Float32Array, minRms: number): Float32Array | null {
  let sum = 0, squares = 0;
  for (const v of a) { sum += v; squares += v * v; }
  const mean = sum / a.length, energy = squares - sum * mean;
  if (energy < a.length * minRms * minRms) return null;
  const scale = 1 / Math.sqrt(energy);
  for (let i = 0; i < a.length; i++) a[i] = (a[i]! - mean) * scale;
  return a;
}

/** Normalized cross-correlation with a zero-mean unit template. */
function similarity(image: Uint8Array, at: number, points: Int32Array, template: Float32Array) {
  let sum = 0, squares = 0, dot = 0;
  for (let i = 0; i < points.length; i++) {
    const v = image[at + points[i]!]!;
    sum += v;
    squares += v * v;
    dot += v * template[i]!;
  }
  const energy = squares - sum * sum / points.length;
  return energy < points.length * 8 * 8 ? 0 : dot / Math.sqrt(energy);
}

/** Search the entire screen, preserving the camera's aspect ratio. A sparse search finds the
 * neighborhood, then a denser grid fixes the crop to the nearest pixel on the thumbnail. */
function locate(camera: PreviewWindow, screen: PreviewWindow, ci: number, si: number) {
  const image = screen.frames[si]!, reference = camera.frames[ci]!;
  const step = Math.max(2, Math.ceil(Math.max(screen.width, screen.height) / 80));
  const max = Math.min(screen.width, screen.height * camera.width / camera.height);
  // Keep just the strongest coarse crop per origin, even on a desktop full of repeating detail.
  const candidates = new Map<number, Box & { score: number }>();
  function scan(cols: number, rows: number, stride: number, near?: Box) {
    const template = unit(Float32Array.from(grid(camera.width, full(camera), cols, rows), i => reference[i]!), 8);
    if (!template) return null;
    let best: (Box & { score: number }) | undefined, high = 0;
    const radius = 2 * step;
    const from = near ? near.w - radius : Math.max(16, Math.floor(max / 8));
    const to = near ? near.w + radius : max * .8;
    for (let w = Math.max(cols, from); w <= Math.min(to, max); w += stride) {
      const h = Math.round(w * camera.height / camera.width);
      if (h < rows || h > screen.height) continue;
      const points = grid(screen.width, { x: 0, y: 0, w, h }, cols, rows);
      const x0 = near ? Math.max(0, near.x - radius) : 0, x1 = Math.min(screen.width - w, near ? near.x + radius : screen.width);
      const y0 = near ? Math.max(0, near.y - radius) : 0, y1 = Math.min(screen.height - h, near ? near.y + radius : screen.height);
      for (let y = y0; y <= y1; y += stride) for (let x = x0; x <= x1; x += stride) {
        const score = similarity(image, y * screen.width + x, points, template);
        if (!near && score >= .65) {
          const key = y * screen.width + x;
          if (score > (candidates.get(key)?.score ?? 0)) candidates.set(key, { x, y, w, h, score });
        }
        if (score > high) { high = score; best = { x, y, w, h, score }; }
      }
    }
    return best && high >= (near ? .82 : .65) ? best : null;
  }
  const coarse = scan(10, 6, step);
  const box = coarse && scan(24, 14, 1, coarse);
  if (!box) return null;
  // A peer monitor has its own picture. Ignore overlapping crops and smaller desktop recursion.
  const peer = (b: Box) => Math.min(b.w, box.w) >= .75 * Math.max(b.w, box.w) &&
    (b.x + b.w <= box.x || box.x + box.w <= b.x || b.y + b.h <= box.y || box.y + box.h <= b.y);
  let next: (Box & { score: number }) | undefined;
  for (const b of candidates.values()) if (peer(b) && (!next || b.score > next.score)) next = b;
  const second = next && scan(24, 14, 1, next);
  return { box, second: second && peer(second) ? second : null };
}

function dot(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

/** Average local pixels before differencing. A moving edge aliasing onto a single sample
 * would otherwise look quite different in the small preview and in the original camera. */
function small(frame: Uint8Array, stride: number, box: Box) {
  const a = new Float32Array(48 * 27);
  for (let y = 0, k = 0; y < 27; y++) {
    const y0 = box.y + Math.floor(y * box.h / 27), y1 = box.y + Math.ceil((y + 1) * box.h / 27);
    for (let x = 0; x < 48; x++) {
      const x0 = box.x + Math.floor(x * box.w / 48), x1 = box.x + Math.ceil((x + 1) * box.w / 48);
      let sum = 0;
      for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) sum += frame[j * stride + i]!;
      a[k++] = sum / ((y1 - y0) * (x1 - x0));
    }
  }
  return a;
}

/** Signed changes retain what moved and where. Limit the influence of a cursor or popup.
 * Discard pairs crossing a window change, and reject noise below half a gray level RMS. */
function motion(input: PreviewWindow, box: Box, gap: number, template?: Float32Array) {
  const frames = input.frames.map(frame => {
    const pixels = small(frame, input.width, box);
    if (template) {
      const appearance = unit(pixels.slice(), 8);
      if (!appearance || dot(appearance, template) < .78) return null;
    }
    return pixels;
  });
  return frames.map((b, i) => {
    const a = frames[i - gap];
    if (!a || !b) return null;
    const delta = new Float32Array(a.length);
    for (let j = 0; j < a.length; j++) delta[j] = Math.max(-24, Math.min(24, b[j]! - a[j]!));
    return unit(delta, .5);
  });
}

/** Limit work before allocating motion grids or searching shifts. Intended sampling is 15 fps,
 * a 3 s screen window (320 px long edge) and a 10 s camera window (160 px long edge). */
function valid(a: PreviewWindow, maxFrames: number, maxSeconds: number) {
  return Number.isFinite(a.start) && a.start >= 0 && Number.isFinite(a.fps) && a.fps >= 10 && a.fps <= 30 &&
    [a.width, a.height].every(n => Number.isInteger(n) && n >= 24 && n <= 384) &&
    a.frames.length >= Math.ceil(.6 * a.fps) && a.frames.length <= Math.min(maxFrames, Math.ceil(maxSeconds * a.fps)) &&
    a.frames.every(f => f.length === a.width * a.height);
}

/** Locate an inset near a recording edge. The caller decides which recording is the screen.
 * No folder names, metadata durations or assumptions about simultaneous starts enter the fit. */
export function matchPreview(camera: PreviewWindow, screen: PreviewWindow): PreviewMatch | null {
  if (camera.fps !== screen.fps || !valid(camera, 200, 12) || !valid(screen, 72, 4)) return null;
  const fps = screen.fps, gap = Math.round(.2 * fps), probe = Math.round(.25 * fps);
  // An opening sample can begin past zero (a first presentation timestamp or an inward seek).
  // Use the closing edge only if a full opening window could have preceded this one.
  const atEnd = screen.start >= screen.frames.length / fps;
  function find(distance: number) {
    const ci = atEnd ? camera.frames.length - distance - 1 : distance;
    const si = atEnd ? screen.frames.length - distance - 1 : distance;
    const located = locate(camera, screen, ci, si);
    return located && { ...located, ci };
  }
  // A start or stop control can briefly hide the preview. Only retry a missing picture,
  // never a failed motion check or conflicting offsets.
  const inward = Math.min(Math.round(fps), camera.frames.length - 1, screen.frames.length - 1);
  const located = find(probe) ?? (inward > probe ? find(inward) : null);
  if (!located) return null;
  const { ci } = located;
  const template = unit(small(camera.frames[ci]!, camera.width, full(camera)), 8);
  if (!template) return null;
  const video = motion(camera, full(camera), gap);
  const compare = (box: Box) => align(camera.start, screen.start, fps, gap, video, motion(screen, box, gap, template));
  const best = compare(located.box);
  if (!best || !located.second) return best;
  const other = compare(located.second);
  // Each peer already passed the appearance and motion checks. A clearer picture cannot settle conflicting clocks.
  if (other && Math.abs(other.offset - best.offset) >= .25) return null;
  return best;
}

function align(cameraStart: number, screenStart: number, fps: number, gap: number,
  video: ReturnType<typeof motion>, inset: ReturnType<typeof motion>): PreviewMatch | null {
  const min = Math.ceil(.4 * fps);
  const peaks = [];
  for (let shift = gap - inset.length + 1; shift < video.length - gap; shift++) {
    let n = 0, sum = 0, support = 0, first = Infinity, last = -Infinity;
    for (let i = Math.max(gap, gap - shift); i < Math.min(inset.length, video.length - shift); i++) {
      const a = inset[i], b = video[i + shift];
      if (!a || !b) continue;
      const score = dot(a, b);
      n++;
      sum += score;
      if (score >= .35) { support++; first = Math.min(first, i); last = i; }
    }
    // Weight the mean by sqrt(n) so an accidental short overlap doesn't beat a longer match.
    if (n >= min) peaks.push({ shift, support, first, last, score: sum / n, strength: sum / Math.sqrt(n), n });
  }
  peaks.sort((a, b) => b.strength - a.strength);
  const best = peaks[0];
  if (!best || best.score < .5 || best.support < Math.max(min, .6 * best.n) || best.last - best.first < min - 1) return null;
  let width = 1;
  for (const p of peaks.slice(1)) {
    const distance = Math.abs(p.shift - best.shift);
    // Nearby samples form one peak. Another strong peak, even over a shorter overlap, is ambiguous.
    if (distance >= .25 * fps && (p.strength >= .8 * best.strength || p.score >= best.score - .06)) return null;
    if (p.strength >= .9 * best.strength) width = Math.max(width, distance);
  }
  return {
    offset: round(cameraStart - screenStart + best.shift / fps),
    screenAt: round(screenStart + (best.first + best.last - gap) / (2 * fps)),
    support: best.support, score: round(best.score), uncertainty: round(width / fps),
  };
}

/** Require separate windows on both source clocks. Keep any lone or conflicting measurement
 * available to the caller for inspection, without turning it into a combined placement. */
export function agreePreviews(first: PreviewMatch | null, last: PreviewMatch | null): PreviewSync | null {
  if (!first || !last || last.screenAt - first.screenAt < 4 ||
    last.screenAt + last.offset - first.screenAt - first.offset < 4) return null;
  const spread = Math.abs(first.offset - last.offset);
  if (spread > Math.min(.25, first.uncertainty + last.uncertainty)) return null;
  return { offset: round((first.offset + last.offset) / 2), matchedWindows: 2, support: first.support + last.support,
    uncertainty: round(spread / 2 + Math.max(first.uncertainty, last.uncertainty)) };
}
