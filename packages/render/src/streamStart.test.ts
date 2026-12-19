import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { FFMPEG_BASE_ARGS, resolveFfmpeg, runCapture, runFfmpeg } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { probeMedia, probeToAssetFields } from "./probe.js";

const width = 64, height = 36, rate = 48000;
let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "scarlet-stream-start-")); });
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

// Each picture carries its number, and the pitch of the sound says when it is. One of the two begins a moment after the other.
it.each([["camera.ts", 0, 0.2], ["camera.mts", 0.1, 0], ["camera.mpg", 0, 0.2], ["camera.mp4", 0.1, 0]])("plays the picture and the sound of the moment that a clip of %s was cut at", async (name, soundLate, pictureLate) => {
  const file = join(dir, name), old = name.endsWith("mpg");
  await runFfmpeg(["-itsoffset", String(pictureLate), "-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=30:d=6`,
    "-itsoffset", String(soundLate), "-f", "lavfi", "-i", `aevalsrc='0.6*sin(2*PI*(400*t+200*t*t))':s=${rate}:d=6`, "-map", "0:v", "-map", "1:a",
    "-vf", "geq=lum='40+12*if(lt(X,W/2),floor(mod(N,240)/16),mod(N,16))':cb=128:cr=128", "-pix_fmt", "yuv420p", "-g", "30", "-fps_mode", "vfr",
    ...(old ? ["-c:v", "mpeg2video", "-q:v", "1", "-c:a", "mp2"] : ["-c:v", "libx264", "-qp", "1", "-c:a", "aac"]), file]);
  const probe = await probeMedia(file), project = createProject("Stream", { width, height, fps: 30, aspect: "custom" }), timeline = emptyTimeline(project.id);
  project.media.push({ id: "camera", kind: "video", name, path: name, ...probeToAssetFields(probe) });
  const drawn = async (opts: { pictureOnly?: boolean; audioOnly?: boolean }, ...output: string[]) => {
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, ...opts });
    try { return (await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...graph.args, ...output, "-"])).stdout; } finally { await graph.cleanup(); }
  };
  const off: string[] = [];
  for (const from of [0, 0.7, 2.5, 4.2]) {
    timeline.tracks[0]!.clips = [makeMediaClip("camera", from, from + 1, 0)];
    const pixels = await drawn({ pictureOnly: true }, "-r", "30", "-pix_fmt", "yuv420p", "-f", "rawvideo");
    const at = (x: number) => Math.round((pixels[(15 * height * 1.5 + 18) * width + x]! - 40) / 12), seen = (16 * at(8) + at(56)) / 30 + (probe.videoStart ?? 0);
    const pcm = await drawn({ audioOnly: true }, "-ac", "1", "-f", "f32le"), crossings: number[] = [];
    for (let i = rate * 0.475; i < rate * 0.525; i++) {
      const a = pcm.readFloatLE(i * 4), b = pcm.readFloatLE(i * 4 + 4);
      if (a <= 0 && b > 0) crossings.push(i - a / (b - a));
    }
    const pitch = (crossings.length - 1) / (crossings.at(-1)! - crossings[0]!) * rate, heard = (pitch - 400) / 400 + (probe.audioStart ?? 0);
    if (!(Math.abs(seen - from - 0.5) < 0.05)) off.push(`picture from ${from} s: ${(seen - from - 0.5).toFixed(2)} s off`);
    // A stream doesn't say that its first packet of AAC is a lead-in, 0.02 s long.
    if (!(Math.abs(heard - from - 0.5) < 0.03)) off.push(`sound from ${from} s: ${(heard - from - 0.5).toFixed(2)} s off`);
  }
  expect(off).toEqual([]);
}, 60_000);
