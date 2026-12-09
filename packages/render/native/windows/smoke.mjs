// node packages/render/native/windows/smoke.mjs [--worker <exe>] [--ffmpeg <file>] [--h264-only | --hevc-only]
// No window, project library, network, audio, or user files. A missing HEVC decoder
// fails the default run so unsupported PCs cannot be mistaken for passing hardware.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  worker: { type: "string" }, ffmpeg: { type: "string" }, "h264-only": { type: "boolean" },
  "hevc-only": { type: "boolean" }, status: { type: "boolean" },
} });
assert(!(values["h264-only"] && values["hevc-only"]), "Choose one codec or check both");
const log = values.status ? console.error : console.log;
const worker = resolve(values.worker ?? join(import.meta.dirname, "dist", "scarlet-frames.exe"));
const ffmpeg = values.ffmpeg ?? process.env.SCARLET_FFMPEG ?? "ffmpeg";
const root = mkdtempSync(join(tmpdir(), "scarlet-frame-smoke-"));
const width = 320, height = 180, bytes = width * height * 4, fps = 30;
const output = (args, input) => execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", ...args],
  { input, windowsHide: true, maxBuffer: 40 * 1024 * 1024, timeout: 30_000 });
const layer = (path, time = 0, changes = {}) => ({ path, time, x: 0, y: 0, w: width, h: height,
  sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false, ...changes });
const request = (frames, extra = {}) => ({ width, height, fps, format: "bgra", frames, ...extra });
function run(requests) {
  const result = spawnSync(worker, [], { input: requests.map(r => JSON.stringify(r) + "\n").join(""),
    windowsHide: true, maxBuffer: 40 * 1024 * 1024, timeout: 60_000 });
  if (result.error) throw result.error;
  const diagnostics = result.stderr.toString().trim();
  assert.equal(result.status, 0, diagnostics);
  const frames = [];
  for (let i = 0; i < result.stdout.length;) {
    const length = result.stdout.readUInt32LE(i);
    i += 4;
    assert(i + length <= result.stdout.length, "truncated output");
    frames.push(result.stdout.subarray(i, i + length));
    i += length;
  }
  return { frames, diagnostics };
}
function pixel(buf, x, y, expected, tolerance = 3) {
  const i = (y * width + x) * 4;
  const actual = [...buf.subarray(i, i + 4)];
  assert.equal(actual.length, 4);
  assert(actual.every((v, c) => Math.abs(v - expected[c]) <= tolerance),
    `pixel (${x}, ${y}) expected ${expected}, got ${actual}`);
}
function graphics() {
  const png = join(root, "overlay – α.png");
  const pixels = Buffer.alloc(8 * 8 * 4);
  for (let i = 0; i < 64; ++i) pixels.writeUInt32BE(i % 8 < 4 ? 0xff0000ff : 0xffffff80, i * 4);
  output(["-f", "rawvideo", "-pix_fmt", "rgba", "-s", "8x8", "-i", "pipe:0", "-frames:v", "1", png], pixels);
  const card = layer(png, 0, { x: 20, y: 20, w: 120, h: 80, sx: .5, sw: .5, opacity: .5,
    radius: 12, border: 4, borderRGBA: [1, 0, 0, 1], shadow: true, shadowStyle: [20, 0, .5, 1, 0, 1, 0] });
  const { frames, diagnostics } = run([
    request([[card]]),
    request([[]], { width: 318, packing: "nv12" }),
    request([[layer(png)]], { format: "jpeg" }),
    request([[], [layer(join(root, "absent.mp4"))], []]),
    request([[]]),
  ]);
  assert.deepEqual(frames.map(x => x.length), [bytes, 318 * height * 3 / 2, frames[2]?.length, bytes, 0, bytes], diagnostics);
  pixel(frames[0], 30, 60, [64, 64, 64, 255]); // Magnified crop must not pick up red from the hidden half.
  pixel(frames[0], 37, 60, [64, 64, 64, 255]);
  pixel(frames[0], 18, 60, [0, 0, 128, 255]);
  pixel(frames[0], 150, 60, [0, 128, 0, 255]);
  pixel(frames[0], 17, 17, [0, 0, 0, 255]);
  const y = 318 * height;
  assert(frames[1].subarray(0, y).every(value => value === 16));
  assert(frames[1].subarray(y).every(value => value === 128));
  assert.equal(frames[2].readUInt16BE(), 0xffd8);
  const decoded = output(["-i", "pipe:0", "-pix_fmt", "bgra", "-f", "rawvideo", "pipe:1"], frames[2]);
  assert.equal(decoded.length, bytes);
  pixel(decoded, 65, 60, [0, 0, 255, 255], 12);
  pixel(frames[3], 5, 10, [0, 0, 0, 255]);
  pixel(frames[5], 5, 10, [0, 0, 0, 255]);
  log("Passed image composition, cropped alpha, rounded border, shadow, JPEG, NV12 row padding and error recovery");
}

function video(codec) {
  const path = join(root, codec + ".mp4");
  const count = 72, area = width * height, frame = area * 3 / 2;
  const yuv = Buffer.alloc(frame * count);
  for (let i = 0; i < count; ++i) {
    // Each timestamp has a distinct solid color, kept away from clipping on conversion.
    const start = i * frame;
    yuv.fill(70 + (i * 37) % 105, start, start + area);
    yuv.fill(108 + (i * 17) % 40, start + area, start + area * 5 / 4);
    yuv.fill(108 + (i * 13) % 40, start + area * 5 / 4, start + frame);
  }
  // A saturated patch outside the RGB gamut distinguishes intact source
  // planes from a decode to 8-bit RGB followed by a conversion back to NV12.
  const base = 12 * frame;
  for (let row = 0; row < 32; ++row) {
    const y = base + row * width;
    yuv.fill(24, y, y + 32);
    if (row < 16) {
      const u = base + area + row * width / 2, v = u + area / 4;
      yuv.fill(208, u, u + 16);
      yuv.fill(48, v, v + 16);
    }
  }
  // Set the input tags too, so FFmpeg never converts the test patch through RGB.
  const tags = ["-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709", "-color_range", "tv"];
  output(["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", width + "x" + height, "-r", String(fps), ...tags, "-i", "pipe:0",
    "-c:v", codec, "-preset", "fast", "-crf", "12", "-g", "24", "-bf", "3", "-threads", "2",
    ...tags,
    ...(codec === "libx265" ? ["-x265-params", "log-level=error:pools=2", "-tag:v", "hvc1"] : []), path], yuv);
  const reference = output(["-i", path, "-pix_fmt", "bgra", "-f", "rawvideo", "pipe:1"]);
  assert.equal(reference.length, bytes * count);
  const at = index => layer(path, index / fps);
  const anchored = step => layer(path, 9.25 / fps, { seek: true, step });
  const { frames, diagnostics } = run([
    request([[at(0)], [at(57)], [at(3.4)], [anchored(0)], [anchored(2)]]),
    request([[anchored(3)], [anchored(1)], [at(71)]]),
    request([[at(55), { ...at(4), x: 160, w: 160 }]]),
    // A transparent second layer forces the compositor with identical visible content.
    request([[at(12)], [{ ...at(12), x: 80 }], [{ ...at(12), opacity: .5 }], [at(12)],
      [at(12), { ...at(12), opacity: 0 }]], { packing: "nv12" }),
  ]);
  assert.equal(frames.length, 14, diagnostics || "missing " + codec + " frames");
  const sample = (52 * width + 74) * 4;
  const color = i => [...reference.subarray(i * bytes + sample, i * bytes + sample + 4)];
  [0, 57, 3, 10, 12, 13, 11, 71, 55].forEach((index, i) => {
    assert.equal(frames[i].length, bytes, diagnostics);
    pixel(frames[i], 74, 52, color(index), 5);
  });
  pixel(frames[8], 207, 52, color(4), 5);
  const nv12 = output(["-i", path, "-vf", "select=eq(n\\,12)", "-frames:v", "1", "-pix_fmt", "nv12", "-f", "rawvideo", "pipe:1"]);
  for (const picture of frames.slice(9)) assert.equal(picture.length, frame);
  assert.equal(nv12.length, frame);
  const luma = 16 * width + 16, chroma = area + 8 * width + 16;
  assert(nv12[luma] < 40 && nv12[chroma] > 180 && nv12[chroma + 1] < 70, "Missing saturated source patch");
  // The planar copy is optional. If the driver lacks it, require the same
  // output as the forced shader path, including its expected gamut clipping.
  const direct = frames[9].equals(nv12);
  assert(frames[9].equals(frames[12]), "Repeated NV12 output changed");
  assert(direct || frames[9].equals(frames[13]), "Unexpected NV12 output");
  const converted = frames[13];
  // The patch is constant inside this 2x2 block. Compute its expected studio
  // values from the independently decoded BGRA reference.
  const source = bytes * 12 + luma * 4;
  const [b, g, r] = [...reference.subarray(source, source + 3)].map(c => c / 255);
  const y = r * .2126 + g * .7152 + b * .0722;
  const close = (a, v) => Math.abs(a - v) <= 3;
  assert(close(converted[luma], 16 + 219 * y) && close(converted[chroma], 128 + 224 * (b - y) / 1.8556) &&
    close(converted[chroma + 1], 128 + 224 * (r - y) / 1.5748), "Incorrect composited NV12 color");
  assert.equal(frames[10][luma], 16, "Translated source should leave a black margin");
  assert.equal(frames[10][chroma], 128);
  const middle = 90 * width + 160;
  const uv = area + 45 * width + 160;
  for (const i of [middle, uv, uv + 1]) assert(close(converted[i], nv12[i]), "Incorrect NV12 background color");
  assert(Math.abs(frames[11][middle] - (16 + nv12[middle]) / 2) <= 3, "Opacity must still composite over black");
  log("Passed " + codec + " seeks, B-frame ordering, reverse jumps, same-source inset and compositing");
  log(codec + (direct ? " preserved NV12 samples directly" : " used the verified compositing path for NV12"));
  return direct;
}

try {
  const direct = {};
  if (!values["hevc-only"]) {
    graphics();
    direct.H264 = video("libx264");
  }
  if (!values["h264-only"]) direct.HEVC = video("libx265");
  if (values.status) console.log(JSON.stringify(direct));
} finally {
  rmSync(root, { recursive: true, force: true });
}
