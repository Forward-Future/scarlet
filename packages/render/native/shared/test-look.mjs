// Draws colors through a table with a worker, and checks them against the same lookup done here.
// node packages/render/native/shared/test-look.mjs <worker> [ffmpeg]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const worker = resolve(process.argv[2] ?? ""), ffmpeg = process.argv[3] ?? process.env.SCARLET_FFMPEG ?? "ffmpeg";
const folder = mkdtempSync(join(tmpdir(), "scarlet-look-test-"));
process.once("exit", () => rmSync(folder, { recursive: true, force: true }));

// ---- A table, and what it makes of a color. The numbers are those of LookFile in look.hpp.
const size = 17, from = -0.125, to = 1.125;
const luminance = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const codes = rgb => { const y = luminance(rgb); return [(16 + 219 * y) / 255, (128 + 224 * (rgb[2] - y) / 1.8556) / 255, (128 + 224 * (rgb[0] - y) / 1.5748) / 255]; };
const unit = x => Math.min(1, Math.max(0, x));
// Bends every shade and trades red for blue, so a mixed-up axis or a missed step shows.
const change = ([r, g, b]) => [unit(b) ** 0.7, unit(g) ** 1.3 * 0.9, unit(0.1 + 0.8 * r)];
const table = new Uint16Array(4 * size ** 3);
for (let b = 0, i = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++, i += 4)
  table.set([...codes(change([r, g, b].map(x => from + x / (size - 1) * (to - from)))).map(x => Math.round(unit(x) * 65535)), 65535], i);
const numbers = [from, to, 16 / 255, 255 / 219, 255 / 224, 1.5748, 1.8556 * 0.0722 / 0.7152, 1.5748 * 0.2126 / 0.7152, 1.8556];
const header = Buffer.alloc(64);
header.writeUInt32LE(0x6b6f6f6c, 0);
header.writeUInt32LE(size, 4);
numbers.forEach((n, i) => header.writeFloatLE(n, 8 + 4 * i));
const look = join(folder, "test.look");
writeFileSync(look, Buffer.concat([header, Buffer.from(table.buffer)]));

/** The four entries around a color, mixed. Gives codes from 0 to 1. */
function lookup(rgb) {
  const place = rgb.map(x => Math.min(size - 1, Math.max(0, (x - from) / (to - from) * (size - 1))));
  const base = place.map(x => Math.min(size - 2, Math.floor(x))), part = place.map((x, i) => x - base[i]);
  const order = [0, 1, 2].sort((a, b) => part[b] - part[a]);
  const at = [...base], out = [0, 0, 0];
  const add = share => { for (let k = 0; k < 3; k++) out[k] += share * table[4 * (at[0] + size * (at[1] + size * at[2])) + k] / 65535; };
  add(1 - part[order[0]]);
  order.forEach((axis, i) => { at[axis]++; add(part[axis] - (i < 2 ? part[order[i + 1]] : 0)); });
  return out;
}
const straight = ([y, u, v]) => {
  const light = (y - numbers[2]) * numbers[3], cb = (u - 128 / 255) * numbers[4], cr = (v - 128 / 255) * numbers[4];
  return [light + numbers[5] * cr, light - numbers[6] * cb - numbers[7] * cr, light + numbers[8] * cb];
};
const decoded = c => straight(c).map(unit);

// ---- Footage: blocks of color wide enough that the middle of each is flat.
const width = 640, height = 384, block = 32, columns = width / block, rows = height / block;
let seed = 5;
const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
const colors = Array.from({ length: columns * rows }, (_, i) => i < 9 ? [i & 1, i >> 1 & 1, i >> 2 & 1] : i < 25 ? Array(3).fill((i - 9) / 15) : [random(), random(), random()]);
const alphas = colors.map(() => 0.2 + 0.8 * random());
const rgba = Buffer.alloc(width * height * 4);
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
  const i = Math.floor(y / block) * columns + Math.floor(x / block);
  rgba.set([...colors[i], alphas[i]].map(c => Math.round(c * 255)), 4 * (y * width + x));
}
const make = (name, args) => {
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${width}x${height}`, "-r", "30", "-i", "pipe:0", ...args, join(folder, name)], { input: rgba });
  return join(folder, name);
};
const yuv = "scale=out_color_matrix=bt709:out_range=tv", tags = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
const recording = make("camera.mp4", ["-vf", `${yuv},format=yuv420p`, "-c:v", "libx264", "-qp", "4", ...tags]);
const image = make("image.png", ["-frames:v", "1"]);
const graphic = make("graphic.mov", ["-vf", `${yuv},format=yuva444p10le,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`, "-c:v", "prores_ks", "-profile:v", "4444", "-qscale:v", "1", ...tags]);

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
/** The middle of every block as codes from 0 to 1: Y, U, V of a movie's picture, or R, G, B of a still. */
async function draw(layers, movie, scale = 1) {
  const w = width * scale, h = height * scale, layer = { time: 0, x: 0, y: 0, w, h, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false };
  child.stdin.write(JSON.stringify({ width: w, height: h, fps: 30, format: "bgra", ...(movie ? { packing: "nv12" } : {}), frames: [layers.map(l => ({ ...layer, ...l }))] }) + "\n");
  const length = (await read(4)).readUInt32LE();
  if (!length) return undefined;
  const picture = await read(length);
  assert.equal(length, w * h * (movie ? 1.5 : 4));
  return colors.map((_, i) => {
    const x = Math.floor((i % columns + 0.5) * block * scale), y = Math.floor((Math.floor(i / columns) + 0.5) * block * scale);
    if (!movie) return [2, 1, 0].map(c => picture[4 * (y * w + x) + c] / 255);
    const color = w * h + (y >> 1) * w + (x >> 1) * 2;
    return [picture[y * w + x], picture[color], picture[color + 1]].map(v => v / 255);
  });
}
function same(name, drawn, expected, most) {
  let worst = 0;
  drawn.forEach((color, i) => color.forEach((x, c) => {
    const off = Math.abs(x - expected[i][c]) * 255;
    assert(off <= most, `${name}, color ${i} (${colors[i].map(v => v.toFixed(2))}): ${color.map(v => Math.round(v * 255))}, not ${expected[i].map(v => (v * 255).toFixed(1))}`);
    worst = Math.max(worst, off);
  }));
  console.log(`${name}: within ${worst.toFixed(2)} of 255`);
}

const black = [16 / 255, 128 / 255, 128 / 255], mix = (top, below, a) => top.map((x, i) => x * a + below[i] * (1 - a));
const camera = await draw([{ path: recording }], true);
assert(camera, "the worker could not draw a recording");
for (const [name, layer, scale] of [["recording", {}, 1], ["recording at half the size", {}, 0.5], ["recording at one and a half times the size", {}, 1.5], ["half clear recording", { opacity: 0.5 }, 1]])
  same(name, await draw([{ path: recording, look, ...layer }], true, scale), camera.map(c => mix(lookup(straight(c)), black, layer.opacity ?? 1)), 1.1);
same("still of a recording", await draw([{ path: recording, look }], false), camera.map(c => decoded(lookup(straight(c)))), 1.6);
same("recording that is added", await draw([{ path: recording, look, blend: "add" }], true), camera.map(c => codes(decoded(lookup(straight(c))))), 1.6);
// Eight bits of color times its opacity: the clearest blocks keep the fewest shades.
same("image", await draw([{ path: image, look }], true), colors.map((c, i) => mix(lookup(c), black, alphas[i])), 4);
same("still of an image", await draw([{ path: image, look }], false), colors.map((c, i) => decoded(lookup(c)).map(x => x * alphas[i])), 4);
if (await draw([{ path: graphic }], true))
  same("graphic", await draw([{ path: graphic, look }], true), colors.map((c, i) => mix(lookup(c), black, alphas[i])), 5);
const again = await draw([{ path: recording }], true);
same("recording without a table, afterwards", again, camera, 0);
assert.equal(await draw([{ path: recording, look: join(folder, "missing.look") }], true), undefined, "a missing table must stop the request");
writeFileSync(join(folder, "short.look"), header);
assert.equal(await draw([{ path: recording, look: join(folder, "short.look") }], true), undefined, "a short table must stop the request");
same("recording after a failed request", await draw([{ path: recording }], true), camera, 0);
child.stdin.end();
console.log("Color tables passed");
