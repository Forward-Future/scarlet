import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { applyOps, createProject, makeMediaClip, planPlaybackSegments, timelineFromKeepRanges } from "@scarlet/timeline";
import type { Timeline } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture, sampleCount, spawnStats } from "./exec.js";
import * as ffmpeg from "./exec.js";
import { playbackRemuxFile, renderFullCached, renderPlaybackSegment, segmentKey } from "./segments.js";

let dir: string;
const project = createProject("Playback copies", { width: 160, height: 90, fps: 30 });
project.media.push({ id: "camera", kind: "video", name: "Camera", path: "source.mp4", hash: "test-fingerprint", hasAudio: true, hasAlpha: false, duration: 8, fps: 30, width: 160, height: 90 });
const opts = () => ({ mediaRoot: dir, height: 90, hwaccel: "none" as const });

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-playback-copy-"));
  await runCapture(resolveFfmpeg(), ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=8",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=8", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
    path.join(dir, "source.mp4")]);
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const sections = async (cache: string) => (await fs.readdir(cache)).filter(name => /^[a-f0-9]{64}\.mp4$/.test(name));

const sectionSound = async (cache: string) => {
  const mixes = (await fs.readdir(cache)).filter(name => /^section-[a-f0-9]{64}\.m4a$/.test(name));
  expect(mixes).toHaveLength(1);
  return path.join(cache, mixes[0]!);
};

it("makes a section's playback copy once and hands the same bytes to every later render of it", async () => {
  const cache = path.join(dir, "segments");
  const renders = path.join(dir, "renders");
  await fs.mkdir(renders, { recursive: true });
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]);
  const range = planPlaybackSegments(project, timeline).at(-1)!;
  await renderPlaybackSegment(project, timeline, range, cache, path.join(renders, "first.mp4"), opts());
  const [section] = await sections(cache);
  const samples = sampleCount(range.start, range.end, project.settings.sampleRate);
  const sound = await sectionSound(cache);
  const kept = playbackRemuxFile(path.join(cache, section!), samples, sound);
  expect(path.basename(kept)).toBe(`${section}.flac-${samples}.${path.basename(sound, ".m4a")}.mp4`);

  // Compare with a fresh remux of the same picture and sound.
  const fresh = path.join(dir, "fresh.mp4");
  await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", path.join(cache, section!),
    "-i", sound, "-map", "0:v:0", "-map", "1:a:0", "-map_chapters", "-1",
    "-c:v", "copy", "-c:a", "flac", "-sample_fmt", "s16", "-compression_level", "0", "-af", `apad,atrim=end_sample=${samples}`, "-strict", "experimental",
    "-movflags", "+frag_keyframe+default_base_moof+delay_moov", "-avoid_negative_ts", "disabled", fresh]);
  const bytes = await fs.readFile(fresh);
  expect((await fs.readFile(kept)).equals(bytes)).toBe(true);
  expect((await fs.readFile(path.join(renders, "first.mp4"))).equals(bytes)).toBe(true);

  // The next render of that section, here the same footage after a cut moved it earlier, starts no FFmpeg at all.
  const cut = applyOps(timeline, [{ op: "rippleDelete", start: 1, end: 2 }]);
  const key = segmentKey(project, timeline, range, "preview");
  const moved = planPlaybackSegments(project, cut).find(r => segmentKey(project, cut, r, "preview") === key)!;
  expect(moved.start).toBeCloseTo(range.start - 1, 6);
  const before = spawnStats.ffmpeg;
  await renderPlaybackSegment(project, cut, moved, cache, path.join(renders, "second.mp4"), opts());
  expect(spawnStats.ffmpeg).toBe(before);
  expect(await sections(cache)).toEqual([section]);
  expect((await fs.readFile(path.join(renders, "second.mp4"))).equals(bytes)).toBe(true);
  // Nothing half-written is left beside the section.
  expect((await fs.readdir(cache)).filter(name => name.includes(".part."))).toEqual([]);

  // A render's file is replaced, never written through: rendering over a file that shares the kept copy's bytes, or
  // over an old file, leaves the kept copy as it was.
  await renderPlaybackSegment(project, cut, moved, cache, path.join(renders, "second.mp4"), opts());
  await fs.writeFile(path.join(renders, "third.mp4"), "stale");
  await renderPlaybackSegment(project, cut, moved, cache, path.join(renders, "third.mp4"), opts());
  expect((await fs.readFile(kept)).equals(bytes)).toBe(true);
  for (const name of ["first.mp4", "second.mp4", "third.mp4"]) expect((await fs.readFile(path.join(renders, name))).equals(bytes)).toBe(true);
});

it("makes the copy again when the kept one is gone, and keeps one per section", async () => {
  const cache = path.join(dir, "segments-length");
  const timeline: Timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]);
  await renderPlaybackSegment(project, timeline, { start: 0, end: 4 }, cache, path.join(dir, "a.mp4"), opts());
  const [section] = await sections(cache);
  const kept = playbackRemuxFile(path.join(cache, section!), sampleCount(0, 4, project.settings.sampleRate), await sectionSound(cache));
  const bytes = await fs.readFile(kept);
  // Cleared storage takes the copy with it. The next render makes it again, the same.
  await fs.rm(kept);
  const before = spawnStats.ffmpeg;
  await renderPlaybackSegment(project, timeline, { start: 0, end: 4 }, cache, path.join(dir, "b.mp4"), opts());
  expect(spawnStats.ffmpeg).toBe(before + 1);
  expect((await fs.readFile(kept)).equals(bytes)).toBe(true);
  expect((await fs.readFile(path.join(dir, "b.mp4"))).equals(bytes)).toBe(true);

  // Another section, of other footage, gets a copy of its own.
  const two: Timeline = { ...timeline, tracks: timeline.tracks.map((track, i) => i === 0 ? { ...track, clips: [...track.clips, makeMediaClip("camera", 0, 2, 8)] } : track) };
  await renderPlaybackSegment(project, two, { start: 8, end: 10 }, cache, path.join(dir, "c.mp4"), opts());
  expect((await fs.readdir(cache)).filter(name => name.includes(".flac-")).length).toBe(2);
});

it("keeps a section's copy with the whole mix's sound apart from the one made before an edit elsewhere changed it", async () => {
  const cache = path.join(dir, "segments-loudness");
  const two = (volume: number): Timeline => {
    const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 4 }, { start: 4, end: 8 }]);
    const later = timeline.tracks[0]!.clips[1]!;
    if (later.kind === "media") later.volume = volume;
    return { ...timeline, audioEffects: [{ type: "loudnorm", params: { i: -16 }, enabled: true }] };
  };
  await renderPlaybackSegment(project, two(1), { start: 0, end: 4 }, cache, path.join(dir, "loud-a.mp4"), opts());
  const [section] = await sections(cache);
  const copies = async () => (await fs.readdir(cache)).filter(name => name.startsWith(`${section}.flac-`) && !name.includes(".part."));
  // Named by the section and by the section's sound, which the loudness of the whole video is in.
  expect(await copies()).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.mp4\.flac-[0-9]+\.section-[a-f0-9]{64}\.mp4$/)]);
  // Changing later footage changes the loudness gain but leaves this section's picture alone.
  await renderPlaybackSegment(project, two(0.25), { start: 0, end: 4 }, cache, path.join(dir, "loud-b.mp4"), opts());
  expect(await sections(cache)).toEqual([section]);
  expect(await copies()).toHaveLength(2);
  expect((await fs.readFile(path.join(dir, "loud-a.mp4"))).equals(await fs.readFile(path.join(dir, "loud-b.mp4")))).toBe(false);
}, 60_000);

it("reuses a picture made by playback while a full preview waits to start its next batch", async () => {
  const cache = path.join(dir, "yielding-preview");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]);
  const range = planPlaybackSegments(project, timeline)[1]!;
  const order: string[] = [];
  const full = await renderFullCached(project, timeline, cache, path.join(dir, "resumed.mp4"), {
    ...opts(),
    beforePictureBatch: async signal => {
      if (order.length) return;
      await renderPlaybackSegment(project, timeline, range, cache, path.join(dir, "watched.mp4"), { ...opts(), signal });
      order.push("playback");
    },
    onAssembling: () => { order.push("assembly"); },
  });
  expect(order).toEqual(["playback", "assembly"]);
  expect([full.rendered, full.reused]).toEqual([1, 1]);
  expect(full.segments.map(s => s.cached)).toEqual([false, true]);
  const frames = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", full.output, "-map", "0:v", "-f", "framemd5", "-"]);
  expect(frames.stdout.toString().split("\n").filter(line => line.startsWith("0,"))).toHaveLength(240);
}, 60_000);

it("shares the picture between a full preview and playback, even after a level change", async () => {
  const cache = path.join(dir, "picture-only");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]);
  const range = planPlaybackSegments(project, timeline)[0]!;
  const full = await renderFullCached(project, timeline, cache, path.join(dir, "preview.mp4"), opts());
  const pictures = await sections(cache);
  expect(pictures).toHaveLength(2);
  const level = async (file: string, exactSamples?: number) => {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-map", "0:a:0", "-f", "f32le", "-"]);
    const samples = new Float32Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 4);
    if (exactSamples !== undefined) expect(samples.length).toBe(exactSamples);
    return Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
  };
  const play = async (name: string) => {
    const file = path.join(dir, name);
    const before = spawnStats.ffmpeg;
    await renderPlaybackSegment(project, timeline, range, cache, file, opts());
    expect(spawnStats.ffmpeg - before).toBe(2); // Mix and remux only.
    expect(await sections(cache)).toEqual(pictures);
    return level(file, (range.end - range.start) * project.settings.sampleRate * project.settings.audioChannels);
  };
  const original = await play("normal.mp4");
  const clip = timeline.tracks[0]!.clips[0]!;
  if (clip.kind !== "media") throw new Error("expected footage");
  clip.volume = 0.25;
  expect((await play("quieter.mp4")) / original).toBeCloseTo(0.25, 3);
  const quieter = await renderFullCached(project, timeline, cache, path.join(dir, "quieter-preview.mp4"), opts());
  expect(quieter.reused).toBe(full.segments.length);
  expect(quieter.rendered).toBe(0);
  expect((await level(quieter.output)) / (await level(full.output))).toBeCloseTo(0.25, 2);
}, 60_000);

it("assembles a cached preview in one pass without encoding the picture or sound again", async () => {
  const cache = path.join(dir, "cached-preview");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]);
  const first = await renderFullCached(project, timeline, cache, path.join(dir, "initial.mp4"), opts());
  const spy = vi.spyOn(ffmpeg, "runFfmpeg");
  try {
    const next = await renderFullCached(project, timeline, cache, path.join(dir, "repeat.mp4"), opts());
    expect(next.reused).toBe(first.segments.length);
    expect(spy).toHaveBeenCalledOnce();
    const args = spy.mock.calls[0]![0];
    expect(args).toContain("-moov_size");
    expect(args).not.toContain("+faststart");
    const bytes = await fs.readFile(next.output);
    expect(bytes.indexOf("moov")).toBeGreaterThan(0);
    expect(bytes.indexOf("moov")).toBeLessThan(bytes.indexOf("mdat"));
    const decoded = async (file: string) => (await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", file, "-map", "0:v", "-map", "0:a", "-f", "streamhash", "-hash", "sha256", "-",
    ])).stdout.toString();
    expect(await decoded(next.output)).toBe(await decoded(first.output));
  } finally {
    spy.mockRestore();
  }
});

it("reuses the remaining delivery pictures after trimming the beginning and matches a fresh export", async () => {
  const source = path.join(dir, "long.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=31",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=31", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", source]);
  const long = { ...project, media: [{ ...project.media[0]!, path: source, duration: 31, hash: "long-recording" }] };
  // Compare decoded frames exactly across independent encodes, even when the encoder thread count changes.
  const render = (start: number, cache: string, name: string) => renderFullCached(long,
    timelineFromKeepRanges(project.id, "camera", [{ start, end: 30 }]), path.join(dir, cache), path.join(dir, name),
    { ...opts(), quality: "delivery", extraArgs: ["-crf", "0"] });
  const before = await render(0, "export", "original.mp4");
  const after = await render(1, "export", "trimmed.mp4");
  expect(after.segments.map(s => s.range)).toEqual([{ start: 0, end: 9 }, { start: 9, end: 19 }, { start: 19, end: 29 }]);
  expect([after.rendered, after.reused]).toEqual([1, 2]);
  expect(after.segments.slice(1).map(s => s.file)).toEqual(before.segments.slice(1).map(s => s.file));
  const fresh = await render(1, "fresh-export", "fresh-trimmed.mp4");
  const decoded = async (file: string) => (await runCapture(resolveFfmpeg(), [
    "-v", "error", "-i", file, "-map", "0:v", "-map", "0:a", "-f", "streamhash", "-hash", "sha256", "-",
  ])).stdout.toString();
  expect(await decoded(after.output)).toBe(await decoded(fresh.output));
}, 60_000);

it("reports missing sound even when the picture and mix are rendered separately", async () => {
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }]);
  const clip = makeMediaClip("missing", 0, 1, 0);
  timeline.tracks[1]!.clips.push(clip);
  const cache = path.join(dir, "missing-sound");
  const result = await renderPlaybackSegment(project, timeline, { start: 0, end: 1 }, cache, path.join(dir, "missing.mp4"), opts());
  expect(result?.warnings).toContain(`clip ${clip.id}: media missing not in project; skipped`);
});

it("trims the complete section on software fallback and joins its exact audio samples", async () => {
  const cache = path.join(dir, "playback-windows");
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: .051, end: 7.94 }]);
  const section = { start: 0, end: 4 };
  const render = async (name: string, start: number, end: number, window: boolean) => {
    const file = path.join(dir, name + ".mp4");
    await renderPlaybackSegment(project, timeline, { start, end }, cache, file,
      { ...opts(), playbackSection: window ? section : undefined });
    const read = async (args: string[]) => (await runCapture(resolveFfmpeg(),
      ["-v", "error", "-xerror", "-i", file, ...args, "pipe:1"])).stdout;
    const sound = await read(["-vn", "-acodec", "pcm_s16le", "-f", "s16le"]);
    const frames = await read(["-an", "-vf", "scale=16:9", "-pix_fmt", "gray", "-f", "rawvideo"]);
    expect(frames.length).toBe(Math.round(30 * (end - start)) * 16 * 9);
    return { sound, frames };
  };
  const tail = await render("window-tail", 3, 4, true);
  const head = await render("window-head", 0, 3, true);
  const normal = await render("window-normal", 0, 4, false);
  expect(Buffer.concat([head.sound, tail.sound]).equals(normal.sound)).toBe(true);
  expect(await sections(cache)).toHaveLength(3);
  await sectionSound(cache);
  const combined = Buffer.concat([head.frames, tail.frames]);
  // Recompression at the new keyframe can change a pixel. Timecode and picture order must stay intact.
  const error = combined.reduce((sum, value, i) => sum + Math.abs(value - normal.frames[i]!), 0);
  expect(error / combined.length).toBeLessThan(2);
  await expect(render("invalid-window", 1, 3, true)).rejects.toThrow("Invalid playback window");
});
