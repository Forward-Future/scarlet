// Draws turned, mirrored and masked layers with a worker, and checks every pixel against the same
// geometry worked out here. node packages/render/native/shared/test-shapes.mjs <worker> [ffmpeg]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const worker = resolve(process.argv[2] ?? ""), ffmpeg = process.argv[3] ?? process.env.SCARLET_FFMPEG ?? "ffmpeg";
const folder = mkdtempSync(join(tmpdir(), "scarlet-shape-test-"));
process.once("exit", () => rmSync(folder, { recursive: true, force: true }));

const width = 320, height = 180, unit = x => Math.min(1, Math.max(0, x));
// A picture whose colors change evenly, so every filter gives the same color at a place.
const picture = { width: 160, height: 120, color: (x, y) => [.2 + .6 * x / 160, .9 - .7 * y / 120, .1 + .4 * x / 160 + .4 * y / 120] };
const pixels = Buffer.alloc(picture.width * picture.height * 3);
for (let y = 0, i = 0; y < picture.height; y++) for (let x = 0; x < picture.width; x++)
  for (const c of picture.color(x + .5, y + .5)) pixels[i++] = Math.round(c * 255);
const image = join(folder, "even.png");
execFileSync(ffmpeg, ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${picture.width}x${picture.height}`, "-i", "pipe:0", "-frames:v", "1", image], { input: pixels });

// ---- What a layer has to look like.
const turned = (degrees, x, y) => { const a = degrees * Math.PI / 180; return [x * Math.cos(a) + y * Math.sin(a), y * Math.cos(a) - x * Math.sin(a)]; };
/** How far a point is from the edge of a rounded rectangle around zero. Negative inside. */
function rounded(x, y, w, h, radius) {
  const dx = Math.abs(x) - w + radius, dy = Math.abs(y) - h + radius;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
}
/** Premultiplied color and opacity of a layer at a point of the canvas. */
function shown(l, x, y) {
  const w = l.w / 2, h = l.h / 2, [qx, qy] = turned(l.rotation ?? 0, x - l.x - w, y - l.y - h);
  const edge = rounded(qx, qy, w, h, l.radius);
  const inside = l.radius || l.rotation ? unit(.5 - edge) : +(edge <= 0);
  const u = unit((l.flipX ? -qx : qx) / l.w + .5), v = unit((l.flipY ? -qy : qy) / l.h + .5);
  let color = picture.color((l.sx + l.sw * u) * picture.width, (l.sy + l.sh * v) * picture.height), a = inside;
  // Around a picture with square corners the border has square corners too.
  const b = l.border ?? 0, outer = (px, py) => rounded(px, py, w + b, h + b, l.radius && l.radius + b);
  const ring = b ? unit(.5 - outer(qx, qy)) * (1 - inside) * l.borderRGBA[3] : 0;
  color = color.map((c, i) => (c * inside + (l.borderRGBA?.[i] ?? 0) * ring) * l.opacity);
  a = (a + ring) * l.opacity;
  if (l.shadow) {
    const [ox, oy, sigma, strength, ...tint] = l.shadowStyle, [fx, fy] = turned(l.rotation ?? 0, ox, oy);
    // The picture casts it, and its border as far as that can't be seen through.
    const fallen = edge => 1 / (1 + Math.exp(Math.min(20, Math.max(-20, 1.702 * edge / sigma)))), solid = b && l.borderRGBA[3];
    const below = (l.opacity - a) * strength *
      (fallen(rounded(qx - fx, qy - fy, w, h, l.radius)) * (1 - solid) + fallen(outer(qx - fx, qy - fy)) * solid);
    color = color.map((c, i) => c + tint[i] * below);
    a += below;
  }
  if (l.mask) {
    const [mx, my, mw, mh, corner, angle, feather, outside] = l.mask, [px, py] = turned(angle, x - mx, y - my);
    const seen = unit(.5 - rounded(px, py, mw, mh, corner) / feather), part = outside ? 1 - seen : seen;
    color = color.map(c => c * part);
    a *= part;
  }
  return [...color, a];
}
const modes = { screen: (b, c) => b + c - b * c, multiply: (b, c) => b * c };
/** Every pixel of the finished canvas, in RGB from 0 to 1. */
const drawing = layers => Array.from({ length: width * height }, (_, i) => {
  let below = [0, 0, 0];
  for (const l of layers) {
    const [r, g, b, a] = shown(l, i % width + .5, Math.floor(i / width) + .5);
    const top = l.blend && a > 0 ? [r, g, b].map((c, k) => unit(modes[l.blend](below[k], unit(c / a))) * a) : [r, g, b];
    below = below.map((c, k) => top[k] + c * (1 - a));
  }
  return below;
});

// ---- The worker.
const child = spawn(worker, [], { stdio: ["pipe", "pipe", "inherit"] });
let waiting = Buffer.alloc(0);
const stream = child.stdout[Symbol.asyncIterator]();
async function read(length) {
  while (waiting.length < length) {
    const { done, value } = await stream.next();
    assert(!done, "the worker stopped");
    waiting = Buffer.concat([waiting, value]);
  }
  const part = waiting.subarray(0, length);
  waiting = waiting.subarray(length);
  return part;
}
async function draw(frame, extra = {}) {
  child.stdin.write(JSON.stringify({ width, height, fps: 30, format: "bgra", frames: [frame], ...extra }) + "\n");
  const length = (await read(4)).readUInt32LE();
  assert(length, "the worker refused a layer");
  return read(length);
}

const whole = { path: image, time: 0, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false };
const card = { ...whole, x: 90, y: 50, w: 140, h: 80 };
const dressed = { ...card, radius: 14, border: 5, borderRGBA: [1, .5, 0, .75], shadow: true, shadowStyle: [12, 7, 4, .8, .2, .4, 1], opacity: .8 };
const line = (degrees, edge, feather, outside = 0) => { // Everything on one side of a line through the middle.
  const reach = 2000, a = degrees * Math.PI / 180, off = edge - reach;
  return [width / 2 + off * Math.cos(a), height / 2 + off * Math.sin(a), reach, reach, 0, degrees, feather, outside];
};
const cases = {
  "turned a little": [{ ...card, rotation: 30 }],
  "turned a quarter": [{ ...card, rotation: 90 }],
  "turned half and mirrored": [{ ...card, rotation: 180, flipX: true }],
  "mirrored, cropped and turned back": [{ ...card, rotation: -72.5, flipY: true, sx: .25, sw: .5, sy: .1, sh: .6 }],
  "turned with corners, border and shadow": [{ ...dressed, rotation: -20 }],
  "turned a quarter with its shadow": [{ ...dressed, rotation: 270 }],
  "a square border and its shadow": [{ ...dressed, radius: 0, border: 9, opacity: 1 }],
  "seen through a window": [{ ...whole, x: 0, y: 0, w: width, h: height, mask: [150, 80, 90, 50, 20, 0, 1, 0] }],
  "seen outside a soft circle": [{ ...whole, x: 0, y: 0, w: width, h: height, mask: [170.5, 90.25, 60, 60, 60, 0, 24, 1] }],
  "wiped along a slope": [{ ...whole, x: 0, y: 0, w: width, h: height, mask: line(35, 20, 40) }],
  "wiped the other way": [{ ...dressed, rotation: 15, mask: line(120, -10, 1, 1) }],
  "turned and masked over another": [{ ...whole, x: 0, y: 0, w: width, h: height, opacity: .5 }, { ...dressed, rotation: 40, mask: [160, 90, 70, 30, 8, -25, 6, 0] }],
  "blended, turned and masked": [{ ...whole, x: 0, y: 0, w: width, h: height, flipX: true },
    { ...card, rotation: 12, blend: "screen", mask: [160, 90, 60, 60, 60, 0, 10, 0] }, { ...card, x: 20, rotation: -33, blend: "multiply" }],
};
for (const [name, layers] of Object.entries(cases)) {
  const expected = drawing(layers);
  const check = (kind, most, drawn, want) => {
    let worst = 0, where = 0, sum = 0;
    drawn.forEach((v, i) => {
      const off = Math.abs(v - want[i]);
      sum += off;
      if (off > worst) { worst = off; where = i; }
    });
    assert(worst <= most, `${name}, ${kind} ${where}: ${drawn[where]}, not ${want[where].toFixed(1)}`);
    return `${kind} within ${worst.toFixed(1)}, usually ${(sum / drawn.length).toFixed(2)}`;
  };
  const color = await draw(layers), rgb = [];
  for (let i = 0; i < width * height; i++) rgb.push(color[i * 4 + 2], color[i * 4 + 1], color[i * 4]);
  const still = check("color", 2.5, rgb, expected.flat().map(c => c * 255));
  const movie = await draw(layers, { packing: "nv12" }), luma = expected.map(([r, g, b]) => .2126 * r + .7152 * g + .0722 * b);
  const y = check("luma", 2.5, [...movie.subarray(0, width * height)], luma.map(v => 16 + 219 * v));
  const uv = [];
  for (let row = 0; row < height; row += 2) for (let x = 0; x < width; x += 2) {
    const four = [row * width + x, row * width + x + 1, (row + 1) * width + x, (row + 1) * width + x + 1];
    for (const [c, scale] of [[2, 1.8556], [0, 1.5748]]) uv.push(128 + 224 * four.reduce((n, i) => n + expected[i][c] - luma[i], 0) / 4 / scale);
  }
  // A blend mode reads the color under a pixel from the canvas, where four pixels share it.
  const chroma = check("chroma", layers.some(l => l.blend) ? 4 : 2.5, [...movie.subarray(width * height)], uv);
  console.log(`${name}: ${still}; ${y}; ${chroma}`);
}

// A phone held upright: a recording on its side, turned, has to keep every sample.
const recording = join(folder, "phone.mp4"), tags = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=30:d=0.2`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-qp", "12", ...tags, recording]);
for (const [rotation, filter] of [[90, "transpose=clock"], [180, "hflip,vflip"], [270, "transpose=cclock"]]) {
  const upright = rotation !== 180, w = upright ? height : width, h = upright ? width : height;
  const expected = execFileSync(ffmpeg, ["-v", "error", "-i", recording, "-vf", filter, "-frames:v", "1", "-pix_fmt", "nv12", "-f", "rawvideo", "pipe:1"], { maxBuffer: 1 << 24 });
  const drawn = await draw([{ ...whole, path: recording, x: (w - width) / 2, y: (h - height) / 2, w: width, h: height, rotation }], { packing: "nv12", width: w, height: h });
  assert(drawn.equals(expected), `a recording turned by ${rotation} degrees must keep every sample`);
}
console.log("Recordings turned by 90, 180 and 270 degrees keep every sample");
child.stdin.end();
console.log("Shapes passed");
