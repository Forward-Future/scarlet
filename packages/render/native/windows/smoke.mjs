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
    request([[layer(png, 0, { x: 40, w: 160, sw: .75, flipX: true })]]),
  ]);
  // A missing recording is found before the first picture of its request.
  assert.deepEqual(frames.map(x => x.length), [bytes, 318 * height * 3 / 2, frames[2]?.length, 0, bytes, bytes], diagnostics);
  pixel(frames[0], 30, 60, [64, 64, 64, 255]); // Magnified crop must not pick up red from the hidden half.
  pixel(frames[0], 34, 60, [64, 64, 64, 255]);
  pixel(frames[0], 37, 60, [64, 127, 64, 255]); // The shadow, which the border casts too, starts here. It shows as much as the picture leaves of the layer's opacity.
  pixel(frames[0], 18, 60, [0, 0, 128, 255]);
  pixel(frames[0], 150, 60, [0, 128, 0, 255]);
  pixel(frames[0], 162, 60, [0, 128, 0, 255]);
  pixel(frames[0], 166, 60, [0, 0, 0, 255]);
  pixel(frames[0], 17, 17, [0, 0, 0, 255]);
  const y = 318 * height;
  assert(frames[1].subarray(0, y).every(value => value === 16));
  assert(frames[1].subarray(y).every(value => value === 128));
  assert.equal(frames[2].readUInt16BE(), 0xffd8);
  const decoded = output(["-i", "pipe:0", "-pix_fmt", "bgra", "-f", "rawvideo", "pipe:1"], frames[2]);
  assert.equal(decoded.length, bytes);
  pixel(decoded, 65, 60, [0, 0, 255, 255], 12);
  pixel(frames[4], 5, 10, [0, 0, 0, 255]);
  // Mirrored, the visible third of the pale half comes first.
  pixel(frames[5], 45, 90, [128, 128, 128, 255]);
  pixel(frames[5], 150, 90, [0, 0, 255, 255]);
  pixel(frames[5], 205, 90, [0, 0, 0, 255]);
  log("Passed image composition, cropped alpha, mirroring, rounded border, shadow, JPEG, NV12 row padding and error recovery");
}

// Asked for nothing, a worker closes all it has open but the GPU. Nobody may notice in the next picture.
function resting(path) {
  const pictures = request([[layer(path, 5 / fps)], [layer(path, 40 / fps), layer(path, 6 / fps, { w: 80, h: 45 })]]);
  const { frames, diagnostics } = run([{}, pictures, {}, {}, pictures]);
  assert.deepEqual(frames.map(frame => frame.length), [0, bytes, bytes, 0, 0, bytes, bytes], diagnostics);
  assert(frames[1].equals(frames[5]) && frames[2].equals(frames[6]), "A picture changed after a rest");
  log("Passed the same pictures again after a rest");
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
  // planes from a trip through 8-bit RGB and back to NV12.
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
      [at(12), { ...at(12), opacity: 0 }], [{ ...at(12), flipX: true, flipY: true }]], { packing: "nv12" }),
  ]);
  assert.equal(frames.length, 15, diagnostics || "missing " + codec + " frames");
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
  // A movie is drawn in the recording's own color codes, so not a single sample may change,
  // whether the picture is copied or drawn under another layer.
  for (const i of [9, 12, 13]) assert(frames[i].equals(nv12), "An untouched picture changed on its way to NV12");
  const mirrored = Buffer.concat([Buffer.from(nv12.subarray(0, area)).reverse(), Buffer.from(nv12.subarray(area)).reverse().swap16()]);
  assert(frames[14].equals(mirrored), "A mirrored picture must keep every sample");
  assert.equal(frames[10][luma], 16, "Translated source should leave a black margin");
  assert.equal(frames[10][chroma], 128);
  const middle = 90 * width + 160;
  assert(Math.abs(frames[11][middle] - (16 + nv12[middle]) / 2) <= 3, "Opacity must still composite over black");
  log("Passed " + codec + " seeks, B-frame ordering, reverse jumps, same-source inset and compositing");
  resting(path);
}

// A window that is resized while it is recorded changes the pictures' size on the way, and the file's header knows only the first.
// Drawn by the header, the later pictures would be cut off or run over their edge.
// Tagged hev1, because from some version on FFmpeg leaves the later sizes out of an hvc1 file, and then nothing can tell.
function resized(codec) {
  const raw = codec === "libx265" ? "hevc" : "h264";
  const part = size => output(["-f", "lavfi", "-i", `testsrc2=s=${size}:r=${fps}:d=1`, "-pix_fmt", "yuv420p", "-c:v", codec, "-bf", "0", "-threads", "2",
    ...(codec === "libx265" ? ["-x265-params", "log-level=error:pools=2"] : []), "-f", raw, "pipe:1"]);
  for (const size of ["160x90", "640x360"]) {
    const path = join(root, `resized-${codec}-${size}.mp4`);
    output(["-r", String(fps), "-f", raw, "-i", "pipe:0", "-c", "copy", ...(codec === "libx265" ? ["-tag:v", "hev1"] : []), path], Buffer.concat([part(width + "x" + height), part(size)]));
    const before = request([[layer(path, 5 / fps)]]), after = request([[layer(path, 45 / fps)]]);
    // Also when the first picture a worker ever reads comes after the change.
    for (const [requests, expected] of [[[before, after, before], [bytes, 0, bytes]], [[after, before], [0, bytes]]]) {
      const { frames, diagnostics } = run(requests);
      assert.deepEqual(frames.map(frame => frame.length), expected, `A picture of ${size} was drawn as one of ${width}x${height}. ${diagnostics}`);
    }
  }
  log("Passed " + codec + " recordings that change their size, which are left to FFmpeg");
}

try {
  const passed = {};
  if (!values["hevc-only"]) {
    graphics();
    video("libx264");
    resized("libx264");
    passed.H264 = true;
  }
  if (!values["h264-only"]) {
    video("libx265");
    resized("libx265");
    passed.HEVC = true;
  }
  if (values.status) console.log(JSON.stringify(passed));
} finally {
  rmSync(root, { recursive: true, force: true });
}
