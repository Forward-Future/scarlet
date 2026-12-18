// Apple Silicon, after building @scarlet/render and the Mac frame helper:
// SCARLET_NATIVE_FRAMES="$PWD/packages/render/native/mac/dist/scarlet-frames" node packages/render/bench/native-joins.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { LOCAL_MEDIA_INPUT, resolveFfmpeg, resolveFfprobe, runCapture } from "../dist/exec.js";
import { closeNativeFrames } from "../dist/nativeFrames.js";
import { probeMedia, probeToAssetFields } from "../dist/probe.js";
import { renderFullCached, renderPlaybackSegment } from "../dist/segments.js";

const helper = process.env.SCARLET_NATIVE_FRAMES;
assert(process.platform === "darwin" && process.arch === "arm64", "Run on Apple Silicon");
assert(helper && isAbsolute(helper), "Set SCARLET_NATIVE_FRAMES to the absolute Mac helper path");
await access(helper);
const fps = 30000 / 1001, width = 512, height = 288;
const signal = AbortSignal.timeout(120_000);
const ff = async (...args) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", "-xerror", ...args], { signal })).stdout;
const root = await mkdtemp(join(tmpdir(), "scarlet-native-joins-"));
const project = createProject("Synthetic joins", { fps, width, height });
const timeline = emptyTimeline(project.id);
const expected = [];
const joins = [];
// Different section lengths identify each native completion. Both cuts jump to a new
// source position, once forwards and once backwards, between source keyframes.
for (const [first, length, flip] of [[7, 23, false], [64, 27, true], [31, 29, false]]) {
  if (expected.length) joins.push(expected.length);
  timeline.tracks[0].clips.push(makeMediaClip("source", first / fps, (first + length) / fps, expected.length / fps,
    { effects: flip ? [{ type: "flip", params: { horizontal: true }, enabled: true }] : [] }));
  for (let i = 0; i < length; i++) expected.push({ id: first + i, flip });
}

async function source() {
  const file = join(root, "source.mp4");
  // Eight high-contrast bars encode the frame number. The lower half independently
  // marks left and right, so we can check the middle section's actual mirror effect.
  const luma = "if(lt(Y,H/2),40+170*mod(floor(N/pow(2,floor(8*X/W))),2),if(lt(X,W/2),40,210))";
  await ff("-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=30000/1001:d=4.004,geq=lum='${luma}':cb=128:cr=128`,
    "-f", "lavfi", "-i", "sine=frequency=523:sample_rate=48000:duration=4.004",
    "-c:v", "libx264", "-threads", "2", "-crf", "12", "-g", "60", "-bf", "0", "-sc_threshold", "0",
    "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_range", "tv", "-color_trc", "bt709",
    "-color_primaries", "bt709", "-c:a", "aac", file);
  const probe = await probeMedia(file, { signal });
  project.media.push({ id: "source", name: "Source", kind: "video", path: "source.mp4",
    ...probeToAssetFields(probe), previewClock: probe.previewClock });
}

async function readPictures(file, index, length = expected.length) {
  // Seek independently through the finished MP4's sync sample table. A point a
  // quarter tick early avoids rounding the requested frame up to its successor.
  const seek = index === undefined ? [] : ["-ss", String((index - .25) / fps)];
  const raw = await ff(...seek, ...LOCAL_MEDIA_INPUT, "-i", file, "-map", "0:v:0", "-fps_mode", "passthrough",
    ...(seek.length ? ["-frames:v", "1"] : []), "-vf", "scale=8:2:flags=area,format=gray", "-f", "rawvideo", "-");
  assert.equal(raw.length, 16 * (seek.length ? 1 : length), "Wrong decoded frame count");
  return Array.from({ length: raw.length / 16 }, (_, i) => {
    const bars = raw.subarray(i * 16, i * 16 + 16);
    assert(bars.every(v => v < 64 || v > 190), "Unreadable frame code");
    const flip = bars[8] > 128;
    assert.notEqual(flip, bars[15] > 128, "Missing left/right marker");
    let id = 0;
    for (let b = 0; b < 8; b++) if (bars[flip ? 7 - b : b] > 128) id |= 1 << b;
    return { id, flip };
  });
}

async function check(arm) {
  process.env.SCARLET_NATIVE_FRAMES = arm === "mixed" ? helper : "off";
  const file = join(root, arm + ".mp4"), native = [];
  const result = await renderFullCached(project, timeline, join(root, arm + "-cache"), file, {
    mediaRoot: root, tempDir: root, signal, quality: "delivery", engine: "scarlet", hwaccel: "videotoolbox", concurrency: 1,
    segmentSeconds: 30 / fps, onNativeFrames: n => native.push(n),
  });
  assert.equal(result.encoder, "h264_videotoolbox");
  assert.equal(result.rendered, 3);
  assert.equal(result.reused, 0);
  assert.deepEqual(native, arm === "mixed" ? [23, 29] : [], "Unexpected native sections");
  assert.deepEqual(await readPictures(file), expected, arm + " picture order or effect");
  for (const cut of joins) for (const i of [cut - 1, cut, cut + 1]) {
    assert.deepEqual(await readPictures(file, i), [expected[i]], arm + " random seek to frame " + i);
  }

  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-of", "json", "-select_streams", "v:0",
    "-show_packets", "-show_streams", "-show_entries", "stream=time_base,duration_ts,width,height:packet=pts,dts,duration,flags",
    ...LOCAL_MEDIA_INPUT, "-i", file], { signal });
  const { streams: [stream], packets } = JSON.parse(stdout);
  assert.equal(stream.width, width);
  assert.equal(stream.height, height);
  assert.equal(packets.length, expected.length);
  const dts = packets.map(p => p.dts), pts = packets.map(p => p.pts).sort((a, b) => a - b);
  for (const ticks of [dts, pts]) assert(ticks.every((t, i) => Number.isSafeInteger(t) && (!i || t > ticks[i - 1])),
    arm + " invalid video timestamps");
  const [num, den] = stream.time_base.split("/").map(Number);
  assert(pts.every((t, i) => Math.abs(t * num / den * fps - i) < .01), arm + " picture clock drift");
  for (const i of [0, ...joins]) assert(packets.some(p => p.pts === pts[i] && p.flags.includes("K")), "Missing sync sample");
  const pcm = await ff(...LOCAL_MEDIA_INPUT, "-i", file, "-map", "0:a:0", "-c:a", "pcm_f32le", "-f", "f32le", "-");
  assert(pcm.length > 0 && pcm.some(b => b !== 0), "Missing or silent program audio");
  return { timeBase: stream.time_base, duration: stream.duration_ts, pts, dts,
    durations: packets.map(p => p.duration), audio: createHash("sha256").update(pcm).digest("hex") };
}


// Isolate packaging from hardware rate control. Reuse the very same cached
// pictures and sound for an ordinary remux, then compare every decoded byte.
async function checkLivePlayback() {
  const edit = structuredClone(timeline);
  edit.tracks[0].clips[1].effects = [];
  const range = { start: 0, end: expected.length / fps };
  const cache = join(root, "live-cache"), file = join(root, "streamed.mp4"), old = join(root, "regular.mp4");
  const chunks = [], native = [];
  const opts = { mediaRoot: root, tempDir: root, signal, quality: "preview", engine: "scarlet", hwaccel: "videotoolbox",
    height, onNativeFrames: n => native.push(n) };
  await renderPlaybackSegment(project, edit, range, cache, file, { ...opts, onPlaybackChunk: bytes => chunks.push(bytes) });
  assert.deepEqual(native, [expected.length]);
  assert(chunks.length > 1);
  const streamed = await readFile(file);
  assert.deepEqual(Buffer.concat(chunks), streamed);
  const remux = (await readdir(cache)).filter(name => name.includes(".flac-") && name.endsWith(".mp4"));
  assert.equal(remux.length, 1);
  await rm(join(cache, remux[0]));
  await renderPlaybackSegment(project, edit, range, cache, old, opts);
  assert.equal(native.length, 1, "Expected to reuse the original AVC frames");
  const packets = async path => JSON.parse((await runCapture(resolveFfprobe(), ["-v", "error", "-of", "json",
    "-show_packets", "-show_streams", "-show_entries", "stream=index,time_base,duration_ts:packet=stream_index,pts,dts,duration,flags",
    ...LOCAL_MEDIA_INPUT, "-i", path], { signal })).stdout);
  const before = await packets(old), after = await packets(file);
  assert.deepEqual(after.streams, before.streams);
  for (const [index, kind, format] of [[0, "v", "rawvideo"], [1, "a", "s16le"]]) {
    const track = info => info.packets.filter(p => p.stream_index === index);
    assert(track(before).length > 0);
    assert.deepEqual(track(after), track(before), "Playback packet clocks or sync flags changed");
    const decode = path => ff(...LOCAL_MEDIA_INPUT, "-i", path, "-map", "0:" + kind + ":0", "-f", format, "-");
    const a = await decode(old), b = await decode(file);
    assert(a.length > 0 && a.equals(b), "Progressive playback changed decoded " + kind);
  }
}

// One hardware session, three independently cached 4K parts. Change only
// the middle part, then verify that the two reused neighbors still seek.
async function checkCachedDelivery() {
  const uhd = { ...project, settings: { ...project.settings, width: 3840, height: 2160 } };
  const clean = structuredClone(timeline);
  clean.tracks[0].clips[1].effects = [];
  const cache = join(root, "delivery-cache");
  process.env.SCARLET_NATIVE_FRAMES = helper;
  for (const [name, edit, reused] of [["batched", clean, 0], ["revised", timeline, 2], ["restored", clean, 3]]) {
    const file = join(root, name + ".mp4"), native = [], progress = [];
    const result = await renderFullCached(uhd, edit, cache, file, {
      mediaRoot: root, tempDir: root, signal, quality: "delivery", engine: "scarlet", hwaccel: "videotoolbox", concurrency: 1,
      segmentSeconds: 30 / fps, onNativeFrames: n => native.push(n), onProgress: n => progress.push(n),
    });
    assert.equal(result.reused, reused, name + " unexpected cache reuse");
    assert.deepEqual(native, name === "batched" ? [expected.length] : [], name + " unexpected sessions");
    assert(progress.at(-1) === 1 && progress.every((n, i) => !i || n >= progress[i - 1]), "Invalid progress");
    const wanted = edit === clean ? expected.map(({ id }) => ({ id, flip: false })) : expected;
    assert.deepEqual(await readPictures(file), wanted, name + " picture order");
    for (const cut of joins) for (const i of [cut - 1, cut, cut + 1]) {
      assert.deepEqual(await readPictures(file, i), [wanted[i]], name + " seek to " + i);
    }
    for (const { file: part, range } of result.segments) {
      const start = Math.round(range.start * fps), end = Math.round(range.end * fps);
      assert.deepEqual(await readPictures(part, undefined, end - start), wanted.slice(start, end),
        "A cached part cannot decode independently");
    }
  }
}

try {
  await source();
  const reference = await check("reference");
  const mixed = await check("mixed");
  for (const key of Object.keys(reference)) assert.deepEqual(mixed[key], reference[key], key + " differs from FFmpeg");
  await checkLivePlayback();
  await checkCachedDelivery();
  console.log(JSON.stringify({ frames: expected.length, joins, seeksPerExport: joins.length * 3, nativeFrames: 52,
    progressiveTracksIdentical: true, uhdSessionParts: 3, reusedAfterRevision: 2, reusedAfterUndo: 3,
    fallbackFrames: 27, frameOrderAndEffect: true, timestampsMatch: true, audioHashMatches: true }));
} finally {
  process.env.SCARLET_NATIVE_FRAMES = helper;
  closeNativeFrames();
  await rm(root, { recursive: true, force: true });
}
