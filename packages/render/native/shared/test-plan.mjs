// Plans small edits as Scarlet does, draws them with a worker, and compares every picture with the one FFmpeg makes of the
// same edit: each transition from before its first picture to after its last, the blur effects, plain colors and backgrounds.
// Needs a build of the package: tsc -p packages/render && node packages/render/native/shared/test-plan.mjs <worker> [ffmpeg]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, Transform, TransformKeyframe } from "@scarlet/timeline";
import { buildFilterGraph } from "../../dist/graph.js";
import { nativePlan } from "../../dist/nativePlan.js";

const worker = resolve(process.argv[2] ?? ""), ffmpeg = process.argv[3] ?? process.env.SCARLET_FFMPEG ?? "ffmpeg";
const mediaRoot = mkdtempSync(join(tmpdir(), "scarlet-plan-test-"));
process.once("exit", () => rmSync(mediaRoot, { recursive: true, force: true }));

// ---- Two recordings, one of them on its side as well, and a photo.
const width = 640, height = 360, pixels = width * height, size = pixels * 1.5, fps = 30;
const ff = (...args) => execFileSync(ffmpeg, ["-v", "error", "-y", ...args], { maxBuffer: 1 << 30 });
const tags = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
const recorded = (name, pattern) => ff("-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=${fps}:d=4,format=yuv420p,geq=${pattern}`, "-c:v", "libx264", "-qp", "6", "-g", "30", ...tags, join(mediaRoot, name));
recorded("shapes.mp4", "lum='120+60*sin(X/37)*cos(Y/29)+25*gt(mod(X+Y,90),45)':cb='128+50*sin(X/23+Y/40)':cr='128+50*cos(Y/19)'");
recorded("weave.mp4", "lum='126+32*sin(X/5.3+Y/23)+30*sin(Y/6.1-X/31)':cb='128+14*sin(X/11)':cr='128+14*sin(Y/9)'");
ff("-display_rotation", "-90", "-i", join(mediaRoot, "weave.mp4"), "-c", "copy", join(mediaRoot, "aside.mp4"));
ff("-i", join(mediaRoot, "weave.mp4"), "-frames:v", "1", join(mediaRoot, "photo.png"));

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
async function draw(request) {
  child.stdin.write(JSON.stringify({ ...request, packing: "nv12" }) + "\n");
  const pictures = [];
  for (const _ of request.frames) {
    const length = (await read(4)).readUInt32LE();
    assert(length, errors);
    pictures.push(Buffer.from(await read(length)));
  }
  return pictures;
}

/** An edit with one video track of these clips, and tracks above it. */
function edit(clips, { background, above = [] } = {}) {
  const project = createProject("Plan", { width: 1920, height: 1080, fps }), timeline = emptyTimeline(project.id);
  const recording = (id, w, h) => ({ id, kind: "video", name: id, path: id + ".mp4", width: w, height: h, hasAudio: false, hasAlpha: false, duration: 4, fps, previewClock: { frameRate: fps + "/1", startPts: 0, videoStart: 0 } });
  project.media.push(recording("shapes", width, height), recording("weave", width, height), recording("aside", height, width),
    { id: "photo", kind: "image", name: "photo", path: "photo.png", width, height, hasAudio: false, hasAlpha: false });
  timeline.tracks[0].clips = clips;
  if (background) timeline.background = background;
  for (const clips of above) timeline.tracks.push(Object.assign(makeTrack("video", "Above"), { clips }));
  return [project, timeline];
}

let drawn = 0;
async function compare(name, [project, timeline], start, count, mostFar = .004) {
  let why;
  const options = { mediaRoot, width, height }, plan = await nativePlan(project, timeline, { ...options, start, count, singleFrame: false, format: "bgra", onFallback: reason => { why = reason; } });
  if (!plan) return console.log(`${name}: left to FFmpeg here (${why})`);
  const graph = await buildFilterGraph(project, timeline, { start, end: start + count / fps }, { ...options, pictureOnly: true });
  const wanted = ff(...graph.args, "-frames:v", String(count), "-pix_fmt", "nv12", "-f", "rawvideo", "-");
  await graph.cleanup();
  assert.equal(wanted.length, size * count);
  let luma = 0, color = 0, far = 0;
  for (const [i, picture] of (await draw(plan)).entries()) {
    let l = 0, c = 0, f = 0;
    for (let at = 0; at < size; at++) {
      const off = Math.abs(picture[at] - wanted[i * size + at]);
      if (at < pixels) { l += off; f += off > 24; } else c += off;
    }
    [luma, color, far] = [Math.max(luma, l / pixels), Math.max(color, c / pixels * 2), Math.max(far, f / pixels)];
  }
  drawn += count;
  console.log(`${name}: brightness within ${luma.toFixed(2)} on average, color within ${color.toFixed(2)}, ${(far * 100).toFixed(2)}% far off`);
  // FFmpeg rounds down at each step, about one level of 255 for a turn and two for a dip to a color other than black.
  assert(luma < 2.2 && color < 1.5 && far < mostFar, name + " differs from FFmpeg");
}

// ---- Every transition, half a second around a cut, from the picture before it to the one after.
for (const [type, directions] of Object.entries({ dissolve: ["left"], push: ["left", "down"], slide: ["left", "up"], dip: ["left"], whip: ["right", "up"], blur: ["left"], zoom: ["in", "out"],
  spin: ["left", "right"], wipe: ["left", "right", "up", "down"], light: ["left"], burn: ["left"] })) {
  for (const direction of directions) for (const color of type === "dip" ? ["#000000", "#ffffff", "#cc3366"] : [undefined]) {
    const clips = [makeMediaClip("shapes", .5, 1.5, 0), makeMediaClip("weave", 1, 3, 1, { transitionIn: { type, duration: .5, direction, ...(color && { color }) } })];
    await compare([type, directions.length > 1 && direction, color].filter(Boolean).join(" "), edit(clips), 22 / fps, 17);
  }
}

// ---- Transitions of clips that are small, turned, bordered or on the move.
const pose = values => Transform.parse(values), zoom = scale => [{ time: 0, transform: { scale } }, { time: 1.5, transform: { scale: scale * 1.3, x: .05 } }].map(key => TransformKeyframe.parse(key));
const across = (transition, first, second, extra) => edit([makeMediaClip("shapes", .5, 1.5, 0, first), makeMediaClip("aside", 1, 3, 1, { ...second, transitionIn: { duration: .4, direction: "left", ...transition } })], extra);
await compare("a dip of a card with a shadow", across({ type: "dip" }, { transform: pose({ scale: .6, cornerRadius: .1, borderWidth: 12, shadow: true }) }, { transform: pose({ scale: .8, shadow: true }) }, { background: "#334455" }), 24 / fps, 13);
await compare("a dissolve of a card with a shadow", across({ type: "dissolve" }, {}, { transform: pose({ scale: .8, x: .1, cornerRadius: .1, borderWidth: 12, shadow: true }) }), 24 / fps, 13);
await compare("a whip between shots that zoom", across({ type: "whip", direction: "right" }, { keyframes: zoom(1.1) }, { keyframes: zoom(2), transform: pose({ rotation: 90 }) }), 24 / fps, 13);
await compare("a zoom of a small picture", across({ type: "zoom", direction: "out" }, { transform: pose({ scale: .5, x: -.2 }) }, { transform: pose({ scale: .7, x: .1 }) }, { background: "white" }), 24 / fps, 13);
// FFmpeg also blurs the edges of these corners.
await compare("a spin that uncovers its corners", across({ type: "spin" }, {}, { transform: pose({ scale: .4 }) }, { background: "#8899aa" }), 24 / fps, 13, .01);

// ---- Blur effects.
const effects = (...list) => ({ effects: list.map(([type, params]) => ({ type, params, enabled: true })) });
const alone = (id, changes) => edit([makeMediaClip(id, 0, 2, 0, changes)], { background: "#203040" });
await compare("a blurred recording", alone("shapes", effects(["blur", { sigma: 6 }])), .5, 3);
await compare("a blurred face, and blocks", alone("weave", effects(["spotBlur", { left: .1, top: .2, right: .55, bottom: .7, sigma: 14, cornerRadius: .4 }],
  ["pixelate", { left: .6, top: .5, right: 1, bottom: .9, blockSize: 18 }])), .5, 3);
await compare("blocks on a recording that lies on its side", alone("aside", effects(["pixelate", { left: .1, top: .1, right: .6, bottom: .4, blockSize: 12 }])), .5, 3);
// FFmpeg turns a picture with rougher edges.
await compare("a blurred photo that is turned", alone("photo", { ...effects(["blur", { sigma: 9 }]), transform: pose({ rotation: 25, scale: .8 }) }), .5, 3, .01);

// ---- Clips an effect mirrors, before they are cropped.
await compare("a mirrored shot, cropped", alone("weave", { ...effects(["flip", {}]), transform: pose({ scale: .7, cropLeft: .3, cropTop: .1, cropRight: .05, cropBottom: .2 }) }), .5, 3);
await compare("a shot on its side, mirrored both ways while it zooms", alone("aside", { ...effects(["flip", { horizontal: true, vertical: true }], ["blur", { sigma: 3 }]), keyframes: zoom(.8) }), .5, 3);

// ---- Plain colors.
const color = (values, from = 0, to = 2) => ({ id: "color", kind: "color", color: "#cc4411", opacity: 1, timelineIn: from, timelineOut: to, ...values });
await compare("a background around a small shot", edit([makeMediaClip("shapes", 0, 2, 0, { transform: pose({ scale: .5, x: .13, y: -.1 }) })], { background: "#4477cc" }), .5, 2);
await compare("a color clip that comes and goes", edit([makeMediaClip("shapes", 0, 2, 0)], { above: [[color({ opacity: .6 }, .5, .7)]] }), .4, 12);
await compare("a color clip as a card", edit([makeMediaClip("shapes", 0, 2, 0)], { above: [[color({ transform: pose({ scale: .4, x: .2, rotation: 15, cornerRadius: .2, shadow: true }) })]] }), .5, 2);
await compare("a color clip behind a soft circle", edit([makeMediaClip("shapes", 0, 2, 0)], { above: [[color({ mask: { shape: "circle", radius: .5, feather: .2, invert: false } })]] }), .5, 2);

child.stdin.end();
assert(drawn, "nothing was drawn");
console.log("Plans passed");
