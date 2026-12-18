// Time a native picture engine through its own protocol: one JSON request a line in, pictures or packets out.
// Needs only Node, FFmpeg and the engine, so one file measures the Mac, Windows and Linux engines alike.
// It makes its own footage and never reads a library.
//
// node packages/render/bench/native-worker.mjs --worker <engine> [--baseline <other engine>] [--ffmpeg <file>]
//   [--media <folder to keep the footage in>] [--output mac|nvidia|nv12] [--only cuts,seeks] [--pairs 3] [--out <JSON>]
// --compare draws every sequence once with both engines and compares the pictures instead of the time.
// --list names the cases.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, loadavg, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const string = { type: "string" }, flag = { type: "boolean" };
const { values: args } = parseArgs({ options: {
  worker: string, baseline: string, ffmpeg: string, media: string, output: string, only: string, pairs: string,
  out: string, compare: flag, list: flag, verbose: flag,
} });
const ffmpeg = args.ffmpeg ?? process.env.SCARLET_FFMPEG ??
  (process.env.SCARLET_BIN_DIR ? join(process.env.SCARLET_BIN_DIR, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg") : "ffmpeg");
const media = resolve(args.media ?? join(tmpdir(), "scarlet-native-footage"));
const output = args.output ?? (process.platform === "darwin" ? "mac" : "nvidia");
assert(["mac", "nvidia", "nv12"].includes(output), "Choose --output mac, nvidia or nv12");
const pairs = Number(args.pairs ?? 3);
assert(Number.isInteger(pairs) && pairs > 0 && pairs <= 50);
const fps = 30, UHD = { width: 3840, height: 2160 }, preview = { width: 960, height: 540 };

// ---- Footage -----------------------------------------------------------------------------------

const file = name => join(media, name);
const wide = file("camera-a-v1.mp4"), other = file("camera-b-v1.mp4"), hevc = file("camera-hevc-v1.mp4"), small = file("clip-1080-v1.mp4");
const card = file("card-v1.png"), full = file("canvas-v1.png"), graphic = file("graphic-v1.mov");
const warm = file("warm-v1.look");
const captions = Array.from({ length: 24 }, (_, i) => file(`caption-${i}-v1.png`));
const seconds = { [wide]: 40, [other]: 20, [hevc]: 20, [small]: 20 };

function make(target, input, encode) {
  if (existsSync(target)) return;
  console.error("Making", target);
  const draft = target.replace(/(\.\w+)$/, ".partial$1");
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...input, ...encode, draft], { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
  renameSync(draft, target);
}

function footage() {
  mkdirSync(media, { recursive: true });
  const tags = ["-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709", "-color_range", "tv", "-pix_fmt", "yuv420p", "-an"];
  // A moving pattern with fresh grain in every picture, so a repeated or skipped picture can't pass for the right one.
  const source = (size, length, look) => ["-f", "lavfi", "-i", `testsrc2=s=${size}:r=${fps}:d=${length},${look}noise=c0s=7:c0f=t`];
  // Two seconds between independent pictures and three B pictures: what cameras and screen recorders write.
  const avc = bits => ["-c:v", "libx264", "-preset", "veryfast", "-b:v", bits, "-maxrate", bits, "-bufsize", bits, "-g", String(2 * fps),
    "-keyint_min", String(2 * fps), "-sc_threshold", "0", "-bf", "3", ...tags, "-movflags", "+faststart"];
  make(wide, source("3840x2160", seconds[wide], ""), avc("60M"));
  make(other, source("3840x2160", seconds[other], "hflip,hue=h=90,"), avc("60M"));
  make(small, source("1920x1080", seconds[small], "vflip,"), avc("16M"));
  make(hevc, source("3840x2160", seconds[hevc], "hue=h=200,"), ["-c:v", "libx265", "-preset", "ultrafast", "-b:v", "50M",
    "-x265-params", `log-level=error:keyint=${2 * fps}:min-keyint=${2 * fps}:scenecut=0:bframes=3`, "-tag:v", "hvc1", ...tags, "-movflags", "+faststart"]);
  const image = (target, size, boxes) => make(target, ["-f", "lavfi", "-i", `color=c=black@0:s=${size},format=rgba,` +
    boxes.map(([x, y, w, h, color]) => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}:t=fill:replace=1`).join(",")], ["-frames:v", "1"]);
  // A title with soft edges that slides in for a second and then stands still, encoded like Scarlet's own graphics.
  make(graphic, ["-f", "lavfi", "-i", `color=c=black@0:s=3840x2160:r=${fps}:d=6,format=rgba`, "-f", "lavfi", "-i", `color=c=0x2060f0:s=1500x420:r=${fps}:d=6,format=rgba,` +
    "drawbox=x=60:y=60:w=800:h=70:color=white:t=fill:replace=1,drawbox=x=60:y=190:w=1300:h=40:color=0xffb020@0.6:t=fill:replace=1," +
    "geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip(min(min(X,W-1-X),min(Y,H-1-Y))/40,0,1)'"],
    ["-filter_complex", "[0][1]overlay=x='200+if(lt(t,1),(1-t)*900,0)':y=1500:format=auto,format=gbrap,scale=out_color_matrix=bt709:out_range=tv,format=yuva444p12le," +
    "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "prores_ks", "-profile:v", "4444", "-alpha_bits", "16", "-vendor", "apl0", "-frames:v", String(6 * fps)]);
  if (!existsSync(warm)) writeFileSync(warm, look());
  image(card, "1400x420", [[20, 20, 1360, 380, "0x202428@0.85"], [60, 70, 700, 60, "white"], [60, 180, 1100, 40, "0xff7a1a"], [60, 260, 900, 40, "white@0.7"]]);
  image(full, "3840x2160", [[200, 1500, 1800, 360, "0x101010@0.6"], [2600, 160, 900, 500, "0x3060ff@0.9"]]);
  for (const [i, target] of captions.entries())
    image(target, "1600x180", [[10 + i * 8, 20, 1300, 140, "black@0.55"], [50 + i * 20, 60, 500 + i * 25, 60, "white"], [700 + i * 9, 60, 300, 60, i % 2 ? "0xffd040" : "0x40c0ff"]]);
}

/** A color table as Scarlet writes them (src/look.ts): warmer, with more contrast. */
function look() {
  const size = 77, from = -6 / 64, table = new Uint16Array(4 * size ** 3), unit = x => Math.min(1, Math.max(0, x));
  for (let b = 0, i = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++, i += 4) {
    const [red, green, blue] = [[r, 1.08], [g, 1], [b, .9]].map(([x, gain]) => unit((unit(from + x / 64) * gain - .5) * 1.15 + .5));
    const y = .2126 * red + .7152 * green + .0722 * blue;
    table.set([(16 + 219 * y) / 255, (128 + 224 * (blue - y) / 1.8556) / 255, (128 + 224 * (red - y) / 1.5748) / 255, 1].map(x => Math.round(65535 * x)), i);
  }
  const header = Buffer.alloc(64);
  header.writeUInt32LE(0x6b6f6f6c, 0);
  header.writeUInt32LE(size, 4);
  [from, 1 - from, 16 / 255, 255 / 219, 255 / 224, 1.5748, 1.8556 * .0722 / .7152, 1.5748 * .2126 / .7152, 1.8556].forEach((n, i) => header.writeFloatLE(n, 8 + 4 * i));
  return Buffer.concat([header, Buffer.from(table.buffer)]);
}

// ---- Edits -------------------------------------------------------------------------------------

const cover = size => ({ x: 0, y: 0, w: size.width, h: size.height });
const layer = (path, place, more) => ({ path, time: 0, ...place, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false, ...more });
/** The two ways a plan names a picture: by its time, or counted from the start of a clip. */
const at = (picture, length) => ({ time: picture / fps, sourceIn: 0, sourceOut: length });
const from = (start, step, length) => ({ time: start / fps, seek: true, step, sourceIn: 0, sourceOut: length });
const sequence = (count, draw) => Array.from({ length: count }, (_, i) => draw(i));

/** Starts of shots taken from all over one recording, two to four seconds each. Always the same ones. */
function jumps(length, count) {
  let seed = 20261217;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const shots = [];
  for (let total = 0; total < count;) {
    const pictures = Math.min(count - total, Math.round((2 + 2 * random()) * fps));
    shots.push({ start: Math.floor(random() * (length * fps - pictures - 1)), pictures });
    total += pictures;
  }
  return shots;
}
const shots = (size, path, count, place = cover(size), counted = false) => jumps(seconds[path], count).flatMap(({ start, pictures }) =>
  sequence(pictures, i => [layer(path, place, counted ? from(start, i, seconds[path]) : at(start + i, seconds[path]))]));

const punched = size => ({ x: -.1 * size.width, y: -.1 * size.height, w: 1.2 * size.width, h: 1.2 * size.height });
const inset = size => layer(other, { x: .62 * size.width, y: .08 * size.height, w: .32 * size.width, h: .32 * size.height },
  { radius: .03 * size.height, shadow: true });
const caption = (size, i, y = .82) => layer(captions[i], { x: .29 * size.width, y: y * size.height, w: 1600 / 3840 * size.width, h: 180 / 2160 * size.height });
const main = (size, i, start = 90) => layer(wide, cover(size), at(start + i, seconds[wide]));
/** A phone held upright records on its side, and the plan has its pictures turned. */
const upright = ({ width, height }) => ({ width: height, height: width });
const phone = ({ width: w, height: h }, i) => layer(wide, { x: (w - h) / 2, y: (h - w) / 2, w: h, h: w }, { ...at(90 + i, seconds[wide]), rotation: 90 });

/** A blur is done in the recording's own size, however small it is shown. */
const everywhere = [[0, 0, UHD.width, UHD.height, 40, 40, 2, 2, 1, 0, 0]];

const cases = {
  untouched: [UHD, size => sequence(300, i => [main(size, i)])],
  look: [UHD, size => sequence(300, i => [{ ...main(size, i), look: warm }])],
  hevc: [UHD, size => sequence(300, i => [layer(hevc, cover(size), at(30 + i, seconds[hevc]))])],
  punched: [UHD, size => sequence(300, i => [layer(wide, punched(size), at(90 + i, seconds[wide]))])],
  layers2: [UHD, size => sequence(240, i => [main(size, i), { ...inset(size), ...at(60 + i, seconds[other]) }])],
  layers3: [UHD, size => sequence(240, i => [main(size, i), { ...inset(size), ...at(60 + i, seconds[other]) },
    layer(card, { x: .05 * size.width, y: .7 * size.height, w: 1400 / 3840 * size.width, h: 420 / 2160 * size.height })])],
  cuts: [UHD, size => shots(size, wide, 900)],
  cutsCounted: [UHD, size => shots(size, wide, 900, punched(size), true)],
  cutsHevc: [UHD, size => shots(size, hevc, 600)],
  twoCameras: [UHD, size => sequence(600, i => [layer(Math.floor(i / 75) % 2 ? other : wide, cover(size), at(i, 20))])],
  images: [UHD, size => sequence(180, i => [main(size, i), ...captions.slice(0, 12).map((_, n) => caption(size, n, .02 + n * .08))])],
  captions: [UHD, size => sequence(300, i => [main(size, i), caption(size, Math.floor(i / 12) % captions.length)])],
  canvas: [UHD, size => sequence(240, i => [main(size, i), layer(full, cover(size))])],
  graphic: [UHD, size => sequence(180, i => [main(size, i), layer(graphic, cover(size), at(i, 6))])],
  fast: [UHD, size => sequence(240, i => [layer(wide, cover(size), at(4 * i, seconds[wide]))])],
  slow: [UHD, size => sequence(240, i => [main(size, Math.floor(i / 2))])],
  phone: [upright(UHD), size => sequence(300, i => [phone(size, i)])],
  blur: [UHD, size => sequence(240, i => [{ ...main(size, i), blur: everywhere }])],
  face: [UHD, size => sequence(240, i => [{ ...main(size, i), blur: [[1600 + 2 * (i % 40), 600, 480, 640, 24, 24, 2, 2, 1, 200, 0]] }])],
  preview: [preview, size => sequence(300, i => [main(size, i)])],
  previewLook: [preview, size => sequence(300, i => [{ ...main(size, i), look: warm }])],
  previewGraphic: [preview, size => sequence(180, i => [main(size, i), layer(graphic, cover(size), at(i, 6))])],
  previewCuts: [preview, size => shots(size, wide, 900)],
  previewCutsTwo: [preview, size => {
    const front = jumps(seconds[other], 640).flatMap(({ start, pictures }) => sequence(pictures, i => start + i)).slice(40);
    return shots(size, wide, 600).map((back, i) => [...back, { ...inset(size), ...at(front[i], seconds[other]) }]);
  }],
  previewCaptions: [preview, size => sequence(300, i => [main(size, i), caption(size, Math.floor(i / 12) % captions.length)])],
  previewPhone: [upright(preview), size => sequence(300, i => [phone(size, i)])],
  previewBlur: [preview, size => sequence(300, i => [{ ...main(size, i), blur: everywhere }])],
  // A wipe over half a second, an inset that turns, and a soft circle.
  previewShapes: [preview, size => sequence(300, i => [main(size, i),
    { ...inset(size), ...at(60 + i, seconds[other]), rotation: 12 * Math.sin(i / 20), border: .006 * size.height, borderRGBA: [1, 1, 1, 1] },
    { ...layer(other, cover(size), at(200 + i, seconds[other])), mask: [.3 * size.width, .6 * size.height, .2 * size.height, .2 * size.height, .2 * size.height, 0, .02 * size.height, 0] }])],
};
const special = ["start", "seeks", "seeksTwo", "sections", "sectionsTwo"];

function encoder(size) {
  const uhd = Math.max(size.width, size.height) === UHD.width;
  // The clock of a 30 fps movie, a new independent picture every half second in a preview, 250 pictures in an export.
  const clock = { scale: 15360, ticks: 512, interval: uhd ? 250 : fps / 2 };
  return output === "mac" ? { ...clock, quality: uhd ? .76 : .55, ...(uhd && { planar: true }) }
    : { ...clock, encoder: "nvidia", preset: uhd ? 6 : 2, quality: uhd ? 19 : 28, lowLatency: !uhd, reorder: uhd };
}
const movie = (size, frames, raw = output === "nv12") => ({ ...size, fps, format: "bgra", packing: "nv12", frames, ...(!raw && { avc: encoder(size) }) });
const still = (size, frame) => ({ ...size, fps, format: "jpeg", frames: [frame] });

// ---- The engine --------------------------------------------------------------------------------

class Engine {
  constructor(binary) {
    this.child = spawn(binary, [], { windowsHide: true, stdio: "pipe" });
    this.chunks = this.child.stdout[Symbol.asyncIterator]();
    this.rest = Buffer.alloc(0);
    this.said = "";
    this.child.stderr.on("data", text => { this.said = (this.said + text).slice(-2000); });
    this.child.stdin.on("error", () => {});
    this.closed = new Promise(done => this.child.once("close", done));
  }
  async more() {
    const next = await this.chunks.next();
    if (next.done) throw new Error("The engine stopped: " + this.said.trim());
    return next.value;
  }
  async number() {
    while (this.rest.length < 4) this.rest = Buffer.concat([this.rest, await this.more()]);
    const value = this.rest.readUInt32LE();
    this.rest = this.rest.subarray(4);
    return value;
  }
  /** Pass a record's bytes on as they arrive. Copying them would be measured as the engine's time. */
  async record(length, use) {
    while (length) {
      if (!this.rest.length) this.rest = await this.more();
      const part = this.rest.subarray(0, length);
      this.rest = this.rest.subarray(part.length);
      length -= part.length;
      use?.(part);
    }
  }
  /** One request: when its first and last picture arrived, in milliseconds, and how many came. */
  async run(request, use) {
    const line = JSON.stringify(request) + "\n", start = performance.now();
    this.child.stdin.write(line);
    const result = { first: 0, ms: 0, pictures: 0, bytes: 0, copied: 0 };
    for (;;) {
      if (!request.avc && result.pictures === request.frames.length) break;
      const length = await this.number();
      if (request.avc && length === 0xffffffff) break;
      if (request.avc && length === 0xfffffffe) { result.copied = await this.number(); break; }
      if (!length) throw new Error("The engine refused a request: " + this.said.trim());
      const numbered = request.avc?.reorder ? await this.number() : undefined;
      const size = length - (numbered === undefined ? 0 : 4);
      const each = use?.(result.pictures, numbered, size);
      await this.record(size, each);
      result.first ||= performance.now() - start;
      result.pictures++;
      result.bytes += size;
    }
    result.ms = performance.now() - start;
    assert.equal(result.pictures, request.frames.length, "Wrong number of pictures");
    return result;
  }
  /** Processor seconds so far and the most memory held, as this system counts them. */
  usage() {
    const { pid } = this.child, run = (tool, options) => execFileSync(tool, options, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    try {
      if (process.platform === "linux") {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "").split(" ");
        return { cpu: (Number(stat[11]) + Number(stat[12])) / 100, mb: Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024 };
      }
      if (process.platform === "win32") {
        const [cpu, peak] = run("powershell.exe", ["-NoProfile", "-Command", `$p = Get-Process -Id ${pid}; "$($p.TotalProcessorTime.TotalSeconds)|$($p.PeakWorkingSet64)"`])
          .trim().replaceAll(",", ".").split("|").map(Number);
        return { cpu, mb: peak / 1048576 };
      }
      const parts = run("ps", ["-o", "cputime=", "-p", String(pid)]).trim().split(":").map(Number);
      return { cpu: parts.reduce((sum, n) => sum * 60 + n, 0) };
    } catch { return {}; }
  }
  /** The Mac counts pictures shared with the graphics chip only in a process's footprint. Slow to read, so once at the end. */
  peak() {
    if (process.platform !== "darwin") return this.usage().mb;
    try {
      const text = execFileSync("footprint", ["-p", String(this.child.pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const [, size, unit] = /phys_footprint_peak:\s+([\d.]+)\s*(KB|MB|GB)/.exec(text);
      return Number(size) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit];
    } catch { return undefined; }
  }
  async close() {
    this.child.stdin.end();
    const late = setTimeout(() => this.child.kill("SIGKILL"), 10_000);
    await this.closed;
    clearTimeout(late);
  }
}

async function withEngine(binary, use) {
  const engine = new Engine(binary);
  try { return await use(engine); } finally { await engine.close(); }
}

// ---- Measuring ---------------------------------------------------------------------------------

const round = (n, places = 1) => n === undefined || !Number.isFinite(n) ? undefined : Number(n.toFixed(places));
const quantile = (values, q) => { const sorted = values.filter(Number.isFinite).sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]; };
const median = values => quantile(values, .5);

/** A sequence in an engine that has already drawn something, as every section but the first is. */
const timeSequence = (binary, name) => withEngine(binary, async engine => {
  const [size, draw] = cases[name];
  await engine.run(movie(size, sequence(2, i => [layer(small, cover(size), at(i, seconds[small]))])));
  const before = engine.usage().cpu;
  const run = await engine.run(movie(size, draw(size)));
  const after = engine.usage().cpu;
  return { fps: 1000 * run.pictures / run.ms, first: run.first, cpuMs: (after - before) * 1000 / run.pictures, mb: engine.peak(), bytes: run.bytes };
});

/** What a viewer waits for: a new engine's first picture, then the same and another place once it is running. */
async function timeStart(binary) {
  const section = start => movie(preview, sequence(fps, i => [main(preview, i, start)]));
  const cold = performance.now();
  return withEngine(binary, async engine => {
    const first = await engine.run(section(300));
    const start = performance.now() - cold - (first.ms - first.first);
    const again = await engine.run(section(300)), elsewhere = await engine.run(section(777));
    return { start, again: again.first, elsewhere: elsewhere.first, wholeSecond: elsewhere.ms };
  });
}

/** A paused player that jumps around one recording, or two of them. The first two only open them. */
const timeSeeks = (binary, two) => withEngine(binary, async engine => {
  const waits = [];
  for (const [i, { start }] of jumps(seconds[two ? other : wide], 42 * 3 * fps).slice(0, 42).entries()) {
    const run = await engine.run(still(preview, [main(preview, 0, start),
      two ? { ...inset(preview), ...at(start, seconds[other]) } : caption(preview, i % captions.length)]));
    if (i >= 2) waits.push(run.ms);
  }
  return { median: median(waits), p95: quantile(waits, .95), worst: Math.max(...waits) };
});

/** Playback asks for one section after another. Each goes on where the last one ended. */
const timeSections = binary => withEngine(binary, async engine => {
  const waits = [], frames = shots(preview, wide, 900);
  let total = 0;
  for (let i = 0; i < frames.length; i += 60) {
    const run = await engine.run(movie(preview, frames.slice(i, i + 60)));
    if (i) waits.push(run.first);
    total += run.ms;
  }
  return { fps: 1000 * frames.length / total, first: median(waits), p95: quantile(waits, .95) };
});

/** Several engines share a preview drawn in the background. Each skips the sections of the others, in two recordings. */
const timeShared = binary => withEngine(binary, async engine => {
  const waits = [];
  let total = 0;
  for (let i = 0; i < 9; i++) {
    const start = i % 2 * 240 + i * 15;
    const run = await engine.run(movie(preview, sequence(120, n => [main(preview, n, start), { ...inset(preview), ...at(start + n, seconds[other]) }])));
    if (!i) continue;
    waits.push(run.first);
    total += run.ms;
  }
  return { fps: 1000 * 120 * waits.length / total, first: median(waits), p95: quantile(waits, .95) };
});

const measure = (binary, name) => name === "start" ? timeStart(binary) : name === "seeks" ? timeSeeks(binary) : name === "seeksTwo" ? timeSeeks(binary, true)
  : name === "sections" ? timeSections(binary) : name === "sectionsTwo" ? timeShared(binary) : timeSequence(binary, name);

// ---- Comparing pictures ------------------------------------------------------------------------

/** Every picture's checksum: the raw planes, or what FFmpeg decodes from the packets. */
async function pictures(binary, request, folder) {
  return withEngine(binary, async engine => {
    const sums = [];
    if (!request.avc) {
      await engine.run(request, () => {
        const sum = createHash("md5");
        sums.push(sum);
        return part => sum.update(part);
      });
      return sums.map(sum => sum.digest("hex"));
    }
    const packets = [];
    await engine.run(request, () => part => packets.push(Buffer.from(part)));
    const stream = join(folder, "stream.h264");
    writeFileSync(stream, Buffer.concat(packets));
    const text = execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "h264", "-i", stream, "-f", "framemd5", "-"], { encoding: "utf8", maxBuffer: 1 << 26, windowsHide: true });
    return text.split("\n").filter(line => line && !line.startsWith("#")).map(line => line.split(",").at(-1).trim());
  });
}

async function compare(names) {
  const folder = mkdtempSync(join(tmpdir(), "scarlet-native-compare-"));
  let different = 0;
  try {
    for (const name of names.filter(n => cases[n])) {
      const [size, draw] = cases[name], results = [];
      for (const raw of output === "nv12" ? [true] : [true, false]) {
        const [a, b] = [await pictures(args.baseline, movie(size, draw(size), raw), folder), await pictures(args.worker, movie(size, draw(size), raw), folder)];
        assert.equal(a.length, b.length, "Different numbers of pictures");
        const wrong = a.flatMap((sum, i) => sum === b[i] ? [] : [i]);
        different += wrong.length;
        results.push(`${raw ? "raw" : "encoded"} ${a.length - wrong.length} of ${a.length} the same${wrong.length ? `, first difference at ${wrong[0]}` : ""}`);
      }
      console.log(name.padEnd(16), results.join(" | "));
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
  if (different) process.exitCode = 1;
}

// ---- Run ---------------------------------------------------------------------------------------

const names = args.only?.split(",") ?? [...special, ...Object.keys(cases)];
if (args.list) {
  console.log(names.join("\n"));
  process.exit(0);
}
assert(names.every(name => cases[name] || special.includes(name)), "Unknown case. See --list");
assert(args.worker, "Name an engine with --worker");
assert(!args.compare || args.baseline, "--compare needs --baseline");
footage();
if (args.compare) await compare(names);
else {
  const engines = { ...(args.baseline && { baseline: resolve(args.baseline) }), worker: resolve(args.worker) };
  const rows = [];
  console.error(`${process.platform} ${process.arch}, ${cpus()[0]?.model}, ${availableParallelism()} cores, load ${loadavg()[0].toFixed(1)}, output ${output}`);
  for (const name of names) {
    const runs = Object.fromEntries(Object.keys(engines).map(which => [which, []]));
    for (let pair = 0; pair < pairs; pair++) {
      const order = Object.keys(engines);
      if (pair % 2) order.reverse(); // So neither always runs on files and a chip the other warmed up.
      for (const which of order) {
        try { runs[which].push(await measure(engines[which], name)); }
        catch (error) {
          console.error(name, which, error.message);
          process.exitCode = 1;
        }
      }
    }
    const row = { name };
    for (const [which, results] of Object.entries(runs)) {
      if (!results.length) continue;
      row[which] = Object.fromEntries(Object.keys(results[0]).map(key => [key, round(median(results.map(r => r[key])), key === "cpuMs" ? 2 : 1)]));
      row[which].all = results.map(r => round(r.fps ?? r.start ?? r.median));
    }
    const key = row.worker && ["fps", "start", "median"].find(k => row.worker[k] !== undefined);
    if (row.baseline && row.worker) row.gain = round(key === "fps" ? row.worker.fps / row.baseline.fps : row.baseline[key] / row.worker[key], 2);
    rows.push(row);
    const text = which => row[which] ? Object.entries(row[which]).filter(([k, v]) => k !== "all" && k !== "bytes" && v !== undefined).map(([k, v]) => `${k} ${v}`).join(", ") : "failed";
    console.log(name.padEnd(16), ...(args.baseline ? ["before:", text("baseline"), "| after:", text("worker"), "| gain", row.gain] : [text("worker")]));
  }
  if (args.out) {
    writeFileSync(args.out, JSON.stringify({ platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, cores: availableParallelism(),
      memoryGB: Math.round(totalmem() / 2 ** 30), load: loadavg()[0], output, pairs, rows }, null, 2) + "\n");
  }
}
