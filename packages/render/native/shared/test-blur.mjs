// Blurs, pixelates and fades layers with a worker, and compares every sample with FFmpeg's own filters.
// Also checks images that come with the request instead of in a file.
// node packages/render/native/shared/test-blur.mjs <worker> [ffmpeg]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const worker = resolve(process.argv[2] ?? ""), ffmpeg = process.argv[3] ?? process.env.SCARLET_FFMPEG ?? "ffmpeg";
const folder = mkdtempSync(join(tmpdir(), "scarlet-blur-test-"));
process.once("exit", () => rmSync(folder, { recursive: true, force: true }));

// ---- Footage with fine detail, hard edges and strong colors.
const width = 640, height = 360, size = width * height * 1.5, count = 4;
const ff = (...args) => execFileSync(ffmpeg, ["-v", "error", "-y", ...args], { maxBuffer: 1 << 28 });
const tags = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
const recorded = (name, ...args) => { const file = join(folder, name); ff(...args, "-c:v", "libx264", "-qp", "2", "-pix_fmt", "yuv420p", ...tags, file); return file; };
const source = recorded("detail.mp4", "-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=30,noise=alls=40:all_seed=3`, "-frames:v", String(count));
/** What FFmpeg makes of the recording with these filters. */
const filtered = filters => ff("-i", source, "-filter_complex", filters + ",format=nv12", "-f", "rawvideo", "-");

// ---- The worker.
const child = spawn(worker, [], { stdio: ["pipe", "pipe", "pipe"] });
let waiting = Buffer.alloc(0), errors = "";
child.stderr.on("data", text => { errors += text; });
const stream = child.stdout[Symbol.asyncIterator]();
async function read(length) {
  while (waiting.length < length) {
    const { value, done } = await stream.next();
    if (done) throw new Error("the worker stopped: " + errors);
    waiting = Buffer.concat([waiting, value]);
  }
  const out = waiting.subarray(0, length);
  waiting = waiting.subarray(length);
  return out;
}
/** NV12 pictures, or nothing when the worker refuses. */
async function draw(frames) {
  child.stdin.write(JSON.stringify({ width, height, fps: 30, format: "bgra", packing: "nv12", frames }) + "\n");
  const pictures = [];
  for (const _ of frames) {
    const length = (await read(4)).readUInt32LE();
    if (!length) return;
    assert.equal(length, size);
    pictures.push(Buffer.from(await read(length)));
  }
  return Buffer.concat(pictures);
}
const layer = (i, extra) => ({ path: source, time: i / 30, x: 0, y: 0, w: width, h: height, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false, ...extra });
const every = extra => Array.from({ length: count }, (_, i) => [layer(i, extra)]);
// Asks only whether pictures are the same or missing. Given the pictures, a failed assert.equal lists every byte and can fill the memory.
const same = (a, b, what) => assert(a && b && a.equals(b), what), refused = async (frames, what) => assert(!await draw(frames), what + " was drawn");

function compare(name, got, wanted, most, mean) {
  assert(got, name + ": " + errors);
  assert.equal(got.length, wanted.length);
  let worst = 0, sum = 0, at = 0;
  for (let i = 0; i < got.length; i++) { const e = Math.abs(got[i] - wanted[i]); sum += e; if (e > worst) { worst = e; at = i % size; } }
  const plane = at < width * height ? `luma ${at % width}, ${Math.floor(at / width)}` : `color ${(at - width * height) % width >> 1}, ${Math.floor((at - width * height) / width)}`;
  console.log(`${name}: worst ${worst}, usually ${(sum / got.length).toFixed(3)}`);
  assert(worst <= most && sum / got.length <= mean, `${name} is off by ${worst} at ${plane}`);
}

// ---- Position and size, how far each way, color, passes, amount, corner, blocks.
const part = [160, 72, 288, 180], cut = `crop=${part[2]}:${part[3]}:${part[0]}:${part[1]}`, over = `overlay=${part[0]}:${part[1]}`;
const whole = [0, 0, width, height];
compare("all of it", await draw(every({ blur: [[...whole, 5, 5, 2, 1, 1, 0, 0]] })), filtered("gblur=sigma=5"), 1, .06);
compare("a part", await draw(every({ blur: [[...part, 20, 20, 2, 2, 1, 0, 0]] })),
  filtered(`split[a][b];[b]${cut},gblur=sigma=20:steps=2[c];[a][c]${over}`), 1, .06);
compare("a part of it twice", await draw(every({ blur: [[...part, 6, 6, 2, 2, 1, 0, 0], [...part.map(n => n / 2 - n / 2 % 2), 9, 9, 2, 2, 1, 0, 0]] })),
  filtered(`split[a][b];[b]${cut},gblur=sigma=6:steps=2[c];[a][c]${over},split[d][e];[e]crop=144:90:80:36,gblur=sigma=9:steps=2[f];[d][f]overlay=80:36`), 1, .05);
// FFmpeg blurs a transition in 4:4:4, where color reaches only as far as luma, and mixes it with the sharp picture.
compare("sideways, and half of it", await draw(every({ blur: [[...whole, 40, 6, 1, 2, .5, 0, 0]] })),
  filtered("split[a][b];[b]gblur=sigma=40:sigmaV=6:steps=2:planes=1,gblur=sigma=20:sigmaV=3:steps=2:planes=6[c];[a][c]blend=all_expr='A*0.5+B*0.5'"), 1, .6);
compare("in blocks", await draw(every({ blur: [[...part, 0, 0, 2, 0, 1, 0, 12]] })),
  filtered(`split[a][b];[b]${cut},scale=${part[2] / 12}:${part[3] / 12}:flags=area,scale=${part[2]}:${part[3]}:flags=neighbor[c];[a][c]${over}`), 3, .3);

// ---- A blurred recording is placed, turned and faded exactly like one that was blurred before.
const before = recorded("blurred.mp4", "-i", source, "-filter_complex", `split[a][b];[b]${cut},gblur=sigma=20:steps=2[c];[a][c]${over}`);
for (const [name, look] of [["small, mirrored and turned", { x: 90, y: 40, w: 400, h: 225, flipX: true, rotation: 21, radius: 30, opacity: .7 }],
  ["enlarged and cropped", { sx: .2, sy: .1, sw: .6, sh: .6 }]]) {
  compare(name, await draw(every({ ...look, blur: [[...part, 20, 20, 2, 2, 1, 0, 0]] })), await draw(every({ ...look, path: before })), 3, .4);
}
// The corners of a rounded part stay sharp.
const round = await draw(every({ blur: [[...part, 20, 20, 2, 2, 1, 60, 0]] })), sharp = await draw(every({})), at = (x, y) => y * width + x;
const [left, top] = part, changed = (x, y) => Array.from({ length: 36 }, (_, i) => at(x + i % 6, y + Math.floor(i / 6))).reduce((sum, i) => sum + Math.abs(round[i] - sharp[i]), 0) / 36;
assert.equal(changed(left, top), 0);
assert.equal(changed(left + part[2] - 6, top + part[3] - 6), 0);
assert(changed(left + 60, top) > 5 && changed(left, top + 60) > 5);
// Only a part of the recording's own picture can be blurred.
await refused(every({ blur: [[...part.with(2, width), 5, 5, 2, 1, 1, 0, 0]] }), "a blurred part that leaves the picture");
await refused(every({ blur: [[1, 0, 20, 20, 5, 5, 2, 1, 1, 0, 0]] }), "a blurred part that starts between two color samples");
same(await draw(every({})), ff("-i", source, "-pix_fmt", "nv12", "-f", "rawvideo", "-"), "an untouched recording changed");

// ---- An image in the request.
const file = join(folder, "color.png");
ff("-f", "lavfi", "-i", "color=c=0x3366FF@0.6:s=2x2,format=rgba", "-frames:v", "1", file);
const address = "data:image/png;base64," + readFileSync(file).toString("base64"), card = { x: 50, y: 60, w: 300, h: 200, radius: 40, opacity: .8 };
const frames = path => [[layer(0), layer(0, { ...card, path })], [layer(1, { ...card, path })]];
const inside = await draw(frames(address));
same(inside, await draw(frames(file)), "an image in the request looks different");
// Blue at 48 percent over black.
const wanted = [16 + 219 * (.2126 * .2 + .7152 * .4 + .0722) * .48, 128 + 224 * (1 - .40066) / 1.8556 * .48, 128 + 224 * (.2 - .40066) / 1.5748 * .48];
const second = size, colorAt = second + width * height + 80 * width + 200;
[inside[second + at(200, 160)], inside[colorAt], inside[colorAt + 1]].forEach((code, i) => assert(Math.abs(code - wanted[i]) < 1.5, `the color came out as ${code} instead of ${wanted[i]}`));
await refused(frames("data:image/png;base64,AAAA"), "a broken image");

// ---- An image and a graphic are blurred as they are, before anything is drawn.
const still = join(folder, "still.png"), graphic = join(folder, "graphic.mov");
ff("-i", source, "-frames:v", "1", "-pix_fmt", "rgb24", still);
const pictured = blur => [[{ ...layer(0), path: still, ...(blur && { blur }) }]], rgb = filters => ff("-i", still, "-filter_complex", filters + ",format=bgra", "-f", "rawvideo", "-");
const stills = async frames => {
  child.stdin.write(JSON.stringify({ width, height, fps: 30, format: "bgra", frames }) + "\n");
  const length = (await read(4)).readUInt32LE();
  assert.equal(length, width * height * 4);
  return Buffer.from(await read(length));
};
const near = (name, a, b, most, mean) => {
  let worst = 0, sum = 0;
  for (let i = 0; i < a.length; i++) { const e = Math.abs(a[i] - b[i]); worst = Math.max(worst, e); sum += e; }
  console.log(`${name}: worst ${worst}, usually ${(sum / a.length).toFixed(3)}`);
  assert(a.length === b.length && worst <= most && sum / a.length <= mean, name + " is off");
};
near("an image", await stills(pictured([[...whole, 14, 6, 1, 2, 1, 0, 0]])), rgb("format=gbrp,gblur=sigma=14:sigmaV=6:steps=2"), 1, .06);
near("a part of an image", await stills(pictured([[101, 51, 201, 151, 9, 9, 1, 2, 1, 0, 0]])), rgb("format=gbrp,split[a][b];[b]crop=201:151:101:51:exact=1,gblur=sigma=9:steps=2[c];[a][c]overlay=101:51:format=gbrp"), 1, .06);
near("an image in blocks", await stills(pictured([[...whole, 0, 0, 1, 0, 1, 0, 16]])), rgb("format=gbrp,scale=40:22:flags=area,scale=640:360:flags=neighbor"), 2, .6);
// Clear pixels have no color of their own, so nothing dark bleeds in around a clear shape.
ff("-f", "lavfi", "-i", `color=c=0x3366FF:s=${width}x${height}:r=30,format=yuva444p10le,geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='if(lt(hypot(X-300,Y-170),90),1023,0)'`,
  "-frames:v", "1", "-c:v", "prores_ks", "-profile:v", "4444", "-qscale:v", "1", ...tags, graphic);
const cloud = (extra = {}) => [[{ ...layer(0), path: graphic, ...extra }]], disc = await stills(cloud()), haze = await stills(cloud({ blur: [[...whole, 25, 25, 1, 2, 1, 0, 0]] }));
const share = (picture, x, y) => picture[4 * at(x, y) + 2] && [0, 1, 2].map(c => picture[4 * at(x, y) + c] / disc[4 * at(300, 170) + c]);
for (const x of [340, 370, 390, 410, 430]) {
  const [b, g, r] = share(haze, x, 170);
  assert(b > 0 && b < 1 && Math.abs(b - g) < .03 && Math.abs(b - r) < .04, `the color changes at the blurred edge: ${[b, g, r]}`);
}
assert(share(haze, 390, 170)[0] > .35 && share(haze, 390, 170)[0] < .55);

// ---- The same recording several times in one picture, blurred alike.
const quarters = [0, 1, 2, 3].map(i => ({ x: i % 2 * width / 2, y: (i >> 1) * height / 2, w: width / 2, h: height / 2 })), soft = [[...whole, 30, 30, 1, 2, 1, 0, 0]];
const four = await draw([0, 1].map(i => quarters.map((place, k) => layer(i, { ...place, blur: soft, ...(k % 2 && { flipX: true }) }))));
const halves = await draw([0, 1].map(i => [layer(i, { ...quarters[0], blur: soft })]));
for (const [x, y] of [[40, 30], [200, 100], [310, 170]]) for (const [atX, atY] of [[x, y], [width - 1 - x, y], [x, y + height / 2], [width - 1 - x, y + height / 2]])
  assert(Math.abs(four[size + at(atX, atY)] - halves[size + at(x, y)]) <= 1, "a mirrored copy differs");

// ---- On the way to a color, as FFmpeg's fade has it.
const plane = (picture, i, plain) => i % size < width * height ? 0 : 1 + (i % size) % 2, plainly = await draw(every({}));
const codes = ([r, g, b]) => { const y = .2126 * r + .7152 * g + .0722 * b; return [16 + 219 * y, 128 + 224 * (b - y) / 1.8556, 128 + 224 * (r - y) / 1.5748]; };
for (const [name, fade] of [["to a color", [.35, .35, 1, .4, .1]], ["to black in luma alone", [.82, 1, -16 / 219, -16 / 219, -16 / 219]]]) {
  const to = codes(fade.slice(2)), kept = [fade[0], fade[1], fade[1]];
  compare(name, await draw(every({ fade })), plainly.map((code, i) => { const k = plane(plainly, i); return Math.max(0, Math.min(255, Math.round(code * kept[k] + to[k] * (1 - kept[k])))); }), 1, .3);
}
// In front of something else the clear parts stay clear, and a still has the same colors.
const under = await draw([[layer(0, { opacity: 0 })]]), card2 = await draw([[layer(0, { ...card, fade: [0, 0, 0, 1, 0] })]]), green = codes([0, 1, 0]);
assert(Math.abs(card2[at(200, 160)] - (16 * .2 + green[0] * .8)) < 1.5 && card2[at(20, 20)] === under[at(20, 20)]);
const greenStill = await stills([[layer(0, { ...card, fade: [0, 0, 0, 1, 0] })]]);
assert.deepEqual([...greenStill.subarray(4 * at(200, 160), 4 * at(200, 160) + 3)], [0, 204, 0]);

// ---- Far smaller than it is, every pixel still counts, by its share.
for (const scale of [5, 6, 7.3, 10, 16]) {
  const w = Math.floor(width / scale), h = Math.floor(height / scale), all = plainly;
  const tiny = await draw([[layer(0, { w: w, h: h, sw: w * scale / width, sh: h * scale / height })]]);
  const shares = from => { const out = []; for (let i = Math.floor(from + 1e-9); i < from + scale - 1e-9; i++) out.push([i, Math.min(i + 1, from + scale) - Math.max(i, from)]); return out; };
  let worst = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let sum = 0;
    for (const [j, down] of shares(y * scale)) for (const [i, across] of shares(x * scale)) sum += all[at(i, j)] * down * across;
    worst = Math.max(worst, Math.abs(sum / scale / scale - tiny[at(x, y)]));
  }
  console.log(`${scale} times smaller: worst ${worst.toFixed(1)}`);
  assert(worst < 1.6, "a small picture doesn't count every pixel alike");
}

child.stdin.end();
console.log("Blurs and fades passed");
