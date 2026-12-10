import { describe, expect, it } from "vitest";
import { agreePreviews, matchPreview, previewGray, type PreviewWindow } from "./previewSync.js";

const fps = 15;
const width = 96, height = 54;
function cameraImage(t: number) {
  const a = new Uint8Array(width * height);
  // A fixed, textured room with two independently moving details.
  const cx = 45 + 14 * Math.sin(t * .44 + .005 * t * t) + 4 * Math.sin(t * .17);
  const cy = 24 + 8 * Math.cos(t * .29 - .002 * t * t);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const background = 90 + 35 * Math.sin(.17 * x + .08 * y) + 30 * Math.cos(.22 * y) + (x > 70 ? 40 : 0);
    a[y * width + x] = (x - cx) ** 2 + (y - cy) ** 2 < 18 ? 205 :
      Math.abs(x - 24 - 7 * Math.sin(t * .73 + .003 * t * t)) < 1.5 && y > 31 && y < 45 ? 30 : background;
  }
  return a;
}

function pair(shift: number, options: { atEnd?: boolean; period?: number; still?: boolean; unrelated?: boolean; hidden?: boolean; second?: { delay: number; small?: boolean } } = {}) {
  const camera: PreviewWindow = {
    start: options.atEnd ? 90 : 0, fps, width, height,
    frames: Array.from({ length: 120 }, (_, t) => cameraImage(options.period ? t % options.period : t)),
  };
  const w = 192, h = 108;
  const screen: PreviewWindow = {
    start: options.atEnd ? 93 : 0, fps, width: w, height: h,
    frames: Array.from({ length: 45 }, (_, i) => {
      const out = new Uint8Array(w * h).fill(24);
      // Change both scale and position between the two ends of a recording.
      const size = options.atEnd ? 80 : 64, left = options.atEnd ? 16 : 101, top = options.atEnd ? 48 : 13;
      if (options.hidden && (options.atEnd ? i < 27 : i >= 18)) return out;
      const t = options.still ? 0 : options.unrelated ? 4 * i + 200 : i + shift;
      function draw(image: Uint8Array, x0: number, widthOnScreen: number) {
        for (let y = 0; y < Math.floor(widthOnScreen * height / width); y++) for (let x = 0; x < widthOnScreen; x++) {
          const sx = Math.floor((x + .5) * width / widthOnScreen), sy = Math.floor((y + .5) * width / widthOnScreen);
          out[(top + y) * w + x0 + x] = image[sy * width + sx]! + 3;
        }
      }
      draw(cameraImage(options.period ? t % options.period : t), left, size);
      if (options.second) draw(cameraImage(t + options.second.delay), options.atEnd ? 106 : 11, options.second.small ? size / 2 : size);
      return out;
    }),
  };
  return { camera, screen };
}

describe("preview sync", () => {
  it("keeps source clocks, uses moving details and tolerates a preview hidden for much of each window", () => {
    const a = pair(9, { hidden: true }), b = pair(54, { atEnd: true, hidden: true });
    const first = matchPreview(a.camera, a.screen), last = matchPreview(b.camera, b.screen);
    expect(first?.offset).toBeCloseTo(.6, 2);
    expect(last?.offset).toBeCloseTo(.6, 2);
    expect(first!.support).toBeGreaterThanOrEqual(6);
    expect(last!.screenAt).toBeGreaterThan(93);
    const combined = agreePreviews(first, last);
    expect(combined).toMatchObject({ offset: .6, matchedWindows: 2, support: first!.support + last!.support });
    expect(combined!.uncertainty).toBeGreaterThanOrEqual(1 / fps);
  });

  it("declines two competing camera clocks but accepts duplicates and a smaller recursive preview", () => {
    function both(delay: number, small = false) {
      const a = pair(9, { second: { delay, small } });
      const b = pair(54, { atEnd: true, second: { delay, small } });
      return agreePreviews(matchPreview(a.camera, a.screen), matchPreview(b.camera, b.screen));
    }
    expect(both(fps)).toBeNull();
    // Both clocks have full temporal support, even though one has a lower correlation.
    expect(both(20)).toBeNull();
    expect(both(20, true)?.offset).toBeCloseTo(.6, 2);
    expect(both(0)?.offset).toBeCloseTo(.6, 2);
    expect(both(fps, true)?.offset).toBeCloseTo(.6, 2);
  });

  it("finds the preview after a brief obstruction at each edge", () => {
    const a = pair(9), b = pair(54, { atEnd: true });
    for (const frame of [...a.screen.frames.slice(0, 8), ...b.screen.frames.slice(-8)]) frame.fill(24);
    const match = agreePreviews(matchPreview(a.camera, a.screen), matchPreview(b.camera, b.screen));
    expect(match?.offset).toBeCloseTo(.6, 2);
  });

  it("still probes the opening edge after an inward seek by one frame", () => {
    const { camera, screen } = pair(9, { hidden: true });
    const start = 1 / fps;
    const match = matchPreview({ ...camera, start }, { ...screen, start });
    expect(match?.offset).toBeCloseTo(.6, 2);
  });

  it("rejects a moving cursor and progress bar over a frozen preview", () => {
    const { camera, screen } = pair(6, { still: true });
    const frames = screen.frames.map((frame, i) => {
      const image = frame.slice();
      const x = 104 + i, y = 27 + Math.round(6 * Math.sin(i * .7));
      for (let j = 0; j < 5; j++) image.fill(255, (y + j) * screen.width + x, (y + j) * screen.width + x + 3);
      image.fill(200, 44 * screen.width + 101, 44 * screen.width + 101 + i);
      return image;
    });
    expect(matchPreview(camera, { ...screen, frames })).toBeNull();
  });

  it("can place the screen before the camera", () => {
    const { camera, screen } = pair(-6);
    expect(matchPreview(camera, screen)?.offset).toBeCloseTo(-.4, 2);
  });

  it("declines a still, a loop and unrelated movement against the same background", () => {
    for (const options of [{ still: true }, { period: 11 }, { unrelated: true }]) {
      const { camera, screen } = pair(14, options);
      expect(matchPreview(camera, screen)).toBeNull();
    }
  });

  it("does not treat one window twice, a lone match or a disagreement as a constant offset", () => {
    const { camera, screen } = pair(6);
    const first = matchPreview(camera, screen);
    expect(first).not.toBeNull();
    expect(agreePreviews(first, first)).toBeNull();
    expect(agreePreviews(first, null)).toBeNull();
    expect(agreePreviews(first, { ...first!, offset: first!.offset + 1, screenAt: 90 })).toBeNull();
  });

  it("declines incomplete data and oversized searches", () => {
    const { camera, screen } = pair(4);
    expect(matchPreview(camera, { ...screen, fps: 10 })).toBeNull();
    expect(matchPreview(camera, { ...screen, frames: [new Uint8Array(5), ...screen.frames] })).toBeNull();
    expect(matchPreview(camera, { ...screen, frames: [...screen.frames, ...screen.frames] })).toBeNull();
    expect(matchPreview(camera, { ...screen, start: NaN })).toBeNull();
  });

  it("copies packed RGB to grayscale", () => {
    const rgb = Uint8Array.of(255, 255, 255, 0, 0, 0, 20, 40, 60);
    const copy = previewGray(rgb);
    rgb.fill(0);
    expect([...copy]).toEqual([255, 0, 36]);
  });
});
