import { mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LOCAL_MEDIA_INPUT, probeMedia, resolveFfmpeg, runCapture } from "@scarlet/render";
import { createProject, emptyTimeline, makeMediaClip, makeTrack } from "@scarlet/timeline";
import { expect, it, vi } from "vitest";
import * as mediaTools from "../render/ffmpeg.js";
import type { Ctx } from "../context.js";
import { buildHandoff } from "./handoff.js";

it("gives each source, generated solid and subtitle file a distinct name in the handoff", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-handoff-"));
  try {
    await runCapture("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=64x64", "-frames:v", "1", join(root, "upload.png")]);
    const ctx = { paths: { media: () => root, tmp: root }, log: () => {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64 });
    project.media = [{ id: "upload", kind: "image", name: "Solid ff0000.png", path: "upload.png", width: 64, height: 64 }];
    const timeline = emptyTimeline(project.id);
    const captions = (id: string, text: string) => ({ ...makeTrack("caption", "English", `${id}-track`), clips: [
      { id, kind: "caption" as const, enabled: true, timelineIn: 0, timelineOut: 1, text },
    ] });
    timeline.tracks = [
      { ...makeTrack("video", "Video", "video"), clips: [makeMediaClip("upload", 0, 2, 0),
        { id: "solid", kind: "color", color: "#ff0000", timelineIn: 2, timelineOut: 4, enabled: true, opacity: 1 }] },
      captions("first", "First caption"), captions("second", "Second\n  \ncaption"),
    ];

    timeline.tracks[1]!.captionStyle = { color: "#ff000080", fontFamily: "Inter", y: 0.5, uppercase: true };
    const folder = join(root, "Transfer");
    const { files } = await buildHandoff(ctx, project, timeline, folder);
    const paths = files.map(file => file.path.toLowerCase());
    expect(new Set(paths).size).toBe(paths.length);
    const xml = files.find(file => file.path === "Transfer.fcpxml");
    for (const name of ["Solid ff0000.png", "Solid ff0000 2.png"]) {
      expect(paths).toContain(`media/${name.toLowerCase()}`);
      expect(xml).toMatchObject({ text: expect.stringContaining(pathToFileURL(join(folder, "Media", name)).href) });
    }
    const subtitleFiles = files.filter(file => file.path.endsWith(".srt"));
    expect(subtitleFiles).toMatchObject([{ text: expect.stringContaining("First caption") }, { text: expect.stringContaining("Second\ncaption") }]);
    const styled = files.filter(file => file.path.endsWith(".ass"));
    expect(styled).toHaveLength(1);
    expect(styled[0]).toMatchObject({ text: expect.stringContaining("&H7F0000FF") });
    expect(styled[0]).toMatchObject({ text: expect.stringContaining("{\\pos(32,32)}FIRST CAPTION") });
    const readme = files.find(file => file.path === "Read me.txt");
    for (const file of [...subtitleFiles, ...styled]) expect(readme).toMatchObject({ text: expect.stringContaining(file.path) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reuses imported timecode and audio headers until a linked recording is replaced", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-handoff-headers-")));
  const file = join(root, "camera.mov");
  const encode = (path: string, timecode: string, channels: string) => runCapture(resolveFfmpeg(), [
    "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=25:d=0.2", "-f", "lavfi", "-i", "sine=duration=0.2",
    "-c:v", "libx264", "-threads", "1", "-c:a", "pcm_s16le", "-ac", channels, "-timecode", timecode, path,
  ]);
  const read = vi.spyOn(mediaTools, "ffprobe");
  try {
    await encode(file, "01:00:00:00", "1");
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64, fps: 25 });
    project.media = [{ id: "cam", kind: "video", name: "Camera.mov", path: file, storage: "linked", fps: 25, duration: 0.2 }];
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("cam", 0, 0.2, 0)];
    const handoff = () => buildHandoff(ctx, project, timeline, join(root, "Transfer"));
    const cold = await handoff();
    expect(read).toHaveBeenCalledTimes(1);
    // Read as every other read of the editor's media is: local files of the media formats only.
    expect(read.mock.calls[0]![0]).toEqual(["-print_format", "json", "-show_format", "-show_streams", ...LOCAL_MEDIA_INPUT, file]);
    await probeMedia(file);
    expect(await handoff()).toEqual(cold);
    expect(read).toHaveBeenCalledTimes(1);
    expect(cold.files.find(f => f.path.endsWith(".fcpxml"))).toMatchObject({ text: expect.stringMatching(/start="3600s"[^>]*audioChannels="1"/) });
    await encode(join(root, "other.mov"), "02:00:00:00", "2");
    await rename(join(root, "other.mov"), file);
    const replaced = await handoff();
    expect(read).toHaveBeenCalledTimes(2);
    expect(replaced.files.find(f => f.path.endsWith(".fcpxml"))).toMatchObject({ text: expect.stringMatching(/start="7200s"[^>]*audioChannels="2"/) });
  } finally { read.mockRestore(); await rm(root, { recursive: true, force: true }); }
});

it("aborts handoff probing instead of logging the file as unreadable", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-handoff-abort-")));
  const file = join(root, "camera.mov");
  const log = vi.fn();
  const read = vi.spyOn(mediaTools, "ffprobe");
  try {
    await runCapture(resolveFfmpeg(), [
      "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=25:d=0.2",
      "-c:v", "libx264", "-threads", "1", file,
    ]);
    await probeMedia(file);
    const ctx = { paths: { media: () => root, tmp: root }, log } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64, fps: 25 });
    project.media = [{ id: "cam", kind: "video", name: "Camera.mov", path: file, storage: "linked", fps: 25, duration: 0.2 }];
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("cam", 0, 0.2, 0)];
    await expect(buildHandoff(ctx, project, timeline, join(root, "Transfer"), AbortSignal.abort(new Error("cancelled"))))
      .rejects.toThrow("cancelled");
    expect(read).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    const controller = new AbortController();
    read.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled mid-probe"));
      throw new Error("ffprobe cancelled");
    });
    const coldFile = join(root, "cold.mov");
    await rename(file, coldFile);
    project.media = [{ id: "cam", kind: "video", name: "Camera.mov", path: coldFile, storage: "linked", fps: 25, duration: 0.2 }];
    await expect(buildHandoff(ctx, project, timeline, join(root, "Transfer"), controller.signal))
      .rejects.toThrow("cancelled mid-probe");
    expect(read).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  } finally { read.mockRestore(); await rm(root, { recursive: true, force: true }); }
});
