import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { applyOps, createProject, makeMediaClip, planPlaybackSegments, timelineFromKeepRanges } from "@scarlet/timeline";
import type { Timeline } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture, sampleCount, spawnStats } from "./exec.js";
import { playbackRemuxFile, renderPlaybackSegment, segmentKey } from "./segments.js";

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

it("makes a section's playback copy once and hands the same bytes to every later render of it", async () => {
  const cache = path.join(dir, "segments");
  const renders = path.join(dir, "renders");
  await fs.mkdir(renders, { recursive: true });
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]);
  const range = planPlaybackSegments(project, timeline).at(-1)!;
  await renderPlaybackSegment(project, timeline, range, cache, path.join(renders, "first.mp4"), opts());
  const [section] = await sections(cache);
  const samples = sampleCount(range.start, range.end, project.settings.sampleRate);
  const kept = playbackRemuxFile(path.join(cache, section!), samples);
  expect(path.basename(kept)).toBe(`${section}.flac-${samples}.mp4`);

  // What the render made before the copy was kept: the same remux written straight to the render's file.
  const fresh = path.join(dir, "fresh.mp4");
  await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", path.join(cache, section!), "-map_chapters", "-1",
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
  const kept = playbackRemuxFile(path.join(cache, section!), sampleCount(0, 4, project.settings.sampleRate));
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
  // Quieter footage after the section: the section's own picture and sound are the same, its loudness gain isn't.
  await renderPlaybackSegment(project, two(0.25), { start: 0, end: 4 }, cache, path.join(dir, "loud-b.mp4"), opts());
  expect(await sections(cache)).toEqual([section]);
  expect(await copies()).toHaveLength(2);
  expect((await fs.readFile(path.join(dir, "loud-a.mp4"))).equals(await fs.readFile(path.join(dir, "loud-b.mp4")))).toBe(false);
}, 60_000);
