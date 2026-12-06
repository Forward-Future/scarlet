import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import * as ffmpeg from "./exec.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { renderSectionSound } from "./programAudio.js";

it("mixes camera PCM directly from the movie index with identical samples and a scan fallback, leaving AAC priming alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-pcm-"));
  const run = ffmpeg.runFfmpeg, spy = vi.spyOn(ffmpeg, "runFfmpeg");
  try {
    for (const codec of ["pcm_s16be", "aac"]) {
      const file = join(dir, codec + ".mov");
      await ffmpeg.runCapture(ffmpeg.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=3",
        "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=3", "-c:v", "libx264", "-c:a", codec, file]);
      const probe = await probeMedia(file);
      const project = createProject("Camera", { width: 160, height: 90, fps: 24 });
      project.media.push({ id: "cam", path: file, name: "Camera", kind: "video", ...probeToAssetFields(probe),
        originalPlaybackType: 'video/quicktime; codecs="avc1,pcm_s16be"', previewClock: probe.previewClock });
      const cut = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 0.49 }, { start: 1.12345, end: 2.2 }]);
      const mix = async (name: string, indexedInputs?: boolean) => {
        await mkdir(join(dir, codec + name));
        const audio = await renderSectionSound(project, cut, { start: 0.123, end: 1.4 }, join(dir, codec + name),
          { mediaRoot: dir, indexedInputs });
        return (await ffmpeg.runCapture(ffmpeg.resolveFfmpeg(), ["-v", "error", "-i", audio, "-f", "s32le", "-"])).stdout;
      };
      const expected = await mix("scan", false);
      expect(spy.mock.calls.at(-1)![0]).not.toContain("-nofind_stream_info");
      expect(await mix("normal")).toEqual(expected);
      expect(spy.mock.calls.at(-1)![0].includes("-nofind_stream_info")).toBe(codec !== "aac");
      if (codec === "aac") continue;
      spy.mockImplementationOnce(async () => { throw new Error("Index unavailable"); });
      expect(await mix("retry")).toEqual(expected);
      expect(spy.mock.calls.at(-1)![0]).not.toContain("-nofind_stream_info");
      spy.mockImplementation(run);
    }
  } finally {
    spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("does not discard the opening samples again when seeking inside a previously trimmed camera movie", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-pcm-trim-"));
  try {
    const camera = join(dir, "camera.mov"), file = join(dir, "trimmed.mov");
    const run = async (...args: string[]) => (await ffmpeg.runCapture(ffmpeg.resolveFfmpeg(), ["-v", "error", ...args])).stdout;
    await run("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=6", "-f", "lavfi", "-i", "anoisesrc=seed=42:r=48000:d=6",
      "-c:v", "libx264", "-g", "24", "-sc_threshold", "0", "-ac", "2", "-c:a", "pcm_s16be", camera);
    await run("-ss", "0.75", "-i", camera, "-t", "4", "-c", "copy", file);
    const probe = await probeMedia(file);
    const project = createProject("Trimmed camera", { width: 160, height: 90, fps: 24, sampleRate: 48000, audioChannels: 2 });
    project.media.push({ id: "cam", path: file, name: "Camera", kind: "video", ...probeToAssetFields(probe),
      originalPlaybackType: 'video/quicktime; codecs="avc1,pcm_s16be"', previewClock: probe.previewClock });
    const cut = timelineFromKeepRanges(project.id, "cam", [{ start: 1.5, end: 2 }, { start: 2.5, end: 3 }]);
    const decode = (path: string) => run("-i", path, "-map", "0:a:0", "-f", "s16le", "-");
    const source = await decode(file), bytes = 48000 * 4;
    const expected = Buffer.concat([source.subarray(1.5 * bytes, 2 * bytes), source.subarray(2.5 * bytes, 3 * bytes)]);
    for (const indexedInputs of [true, false]) {
      const cache = join(dir, String(indexedInputs));
      await mkdir(cache);
      const sound = await renderSectionSound(project, cut, { start: 0, end: 1 }, cache, { mediaRoot: dir, indexedInputs });
      expect((await decode(sound)).equals(expected)).toBe(true);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
