import { mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LOCAL_MEDIA_INPUT, probeMedia, resolveFfmpeg, runCapture } from "@scarlet/render";
import type { HandoffResponse } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip, makeTrack } from "@scarlet/timeline";
import { expect, it, vi } from "vitest";
import * as mediaTools from "../render/ffmpeg.js";
import type { Ctx } from "../context.js";
import { buildHandoff } from "./handoff.js";

function premiereXml({ files }: HandoffResponse) {
  const xml = files.find(f => f.path === "Transfer Premiere.xml");
  if (!xml || !("text" in xml)) throw new Error("Missing Premiere timeline");
  expect(files.find(f => f.path === "Read me.txt")).toMatchObject({ text: expect.stringContaining(xml.path) });
  return xml.text;
}

function premiereItems(xml: string) {
  return [...xml.matchAll(/<clipitem\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/clipitem>/g)].map(([, id, body]) => ({
    id: id!, body: body!, links: [...body!.matchAll(/<linkclipref>([^<]+)<\/linkclipref>/g)].map(m => m[1]!),
  }));
}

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
    const result = await buildHandoff(ctx, project, timeline, folder);
    const { files } = result;
    const stills = premiereItems(premiereXml(result));
    expect(stills).toHaveLength(2);
    const paths = files.map(file => file.path.toLowerCase());
    expect(new Set(paths).size).toBe(paths.length);
    const xml = files.find(file => file.path === "Transfer.fcpxml");
    for (const [i, name] of ["Solid ff0000.png", "Solid ff0000 2.png"].entries()) {
      expect(paths).toContain(`media/${name.toLowerCase()}`);
      expect(xml).toMatchObject({ text: expect.stringContaining(pathToFileURL(join(folder, "Media", name)).href) });
      const still = stills[i]!;
      expect(still.body).toContain(`<pathurl>${pathToFileURL(join(folder, "Media", name)).href}</pathurl>`);
      expect(still.body).toContain("<stillframe>TRUE</stillframe>");
      expect(still.body).toContain(`<start>${i * 60}</start><end>${(i + 1) * 60}</end>`);
      expect(still.links).toEqual([]);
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

it("preserves a solid's transparency in the actual PNG copied to other editors", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-handoff-alpha-"));
  try {
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64 });
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [
      { id: "solid", kind: "color", color: "#ff000080", timelineIn: 0, timelineOut: 1, enabled: true, opacity: 1 },
    ];
    const { files } = await buildHandoff(ctx, project, timeline, join(root, "Transfer"));
    const still = files.find(file => file.path.endsWith(".png"));
    if (!still || !("source" in still)) throw new Error("Expected a generated colour still");
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", still.source, "-vf", "crop=1:1", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1",
    ]);
    expect([...stdout]).toEqual([255, 0, 0, 128]);
  } finally { await rm(root, { recursive: true, force: true }); }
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
    // Two shots from the same five-frame recording, leaving its middle frame out.
    timeline.tracks[0]!.clips = [makeMediaClip("cam", 0, 0.08, 0), makeMediaClip("cam", 0.12, 0.2, 0.08)];
    const folder = join(root, "Transfer");
    const handoff = () => buildHandoff(ctx, project, timeline, folder);
    const checkPremiere = (result: HandoffResponse, tc: number, channels: number) => {
      const xml = premiereXml(result);
      const items = premiereItems(xml);
      expect(items).toHaveLength((channels + 1) * 2);
      expect(xml.match(/<pathurl>/g)).toHaveLength(1);
      expect(xml).toContain(`<pathurl>${pathToFileURL(join(folder, "Media", "Camera.mov")).href}</pathurl>`);
      expect(xml).toContain(`<frame>${tc}</frame>`);
      expect(xml).toContain(`<channelcount>${channels}</channelcount>`);
      const fileId = /<file id="([^"]+)">/.exec(xml)?.[1];
      expect(fileId).toBeTruthy();
      for (const [start, from] of [[0, 0], [2, 3]] as const) {
        const group = items.filter(item => item.body.includes(`<start>${start}</start>`));
        expect(group).toHaveLength(channels + 1);
        expect(group.filter(item => item.body.includes("<sourcetrack>"))).toHaveLength(channels);
        for (const item of group) {
          expect(item.body).toContain(`<file id="${fileId}"`);
          expect(item.body).toContain(`<end>${start + 2}</end>`);
          expect(item.body).toContain(`<in>${from}</in><out>${from + 2}</out>`);
          expect(item.links.toSorted()).toEqual(group.map(other => other.id).sort());
        }
      }
    };
    const cold = await handoff();
    expect(read).toHaveBeenCalledTimes(1);
    // Read as every other read of the editor's media is: local files of the media formats only.
    expect(read.mock.calls[0]![0]).toEqual(["-print_format", "json", "-show_format", "-show_streams", ...LOCAL_MEDIA_INPUT, file]);
    await probeMedia(file);
    expect(await handoff()).toEqual(cold);
    expect(read).toHaveBeenCalledTimes(1);
    expect(cold.files.find(f => f.path.endsWith(".fcpxml"))).toMatchObject({ text: expect.stringMatching(/start="3600s"[^>]*audioChannels="1"/) });
    checkPremiere(cold, 3600 * 25, 1);
    await encode(join(root, "other.mov"), "02:00:00:00", "2");
    await rename(join(root, "other.mov"), file);
    const replaced = await handoff();
    expect(read).toHaveBeenCalledTimes(2);
    checkPremiere(replaced, 7200 * 25, 2);
    expect(replaced.files.find(f => f.path.endsWith(".fcpxml"))).toMatchObject({ text: expect.stringMatching(/start="7200s"[^>]*audioChannels="2"/) });
  } finally { read.mockRestore(); await rm(root, { recursive: true, force: true }); }
});

it("links a zoomed camera shot to the chosen stereo stream after a mono stream in Premiere", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-handoff-streams-")));
  try {
    const camera = join(root, "camera.mov");
    await runCapture(resolveFfmpeg(), [
      "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=25:d=1", "-f", "lavfi", "-i", "sine=duration=1",
      "-map", "0:v", "-map", "1:a", "-map", "1:a", "-c:v", "libx264", "-threads", "1",
      "-c:a", "pcm_s16le", "-ac:a:0", "1", "-ac:a:1", "2", camera,
    ]);
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64, fps: 25 });
    project.media = [{ id: "cam", kind: "video", name: "Camera.mov", path: camera, storage: "linked", fps: 25, duration: 1, audioTrack: 1 }];
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("cam", 0.2, 0.8, 0, { keyframes: [
      { time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 0.4, transform: { scale: 1.2 }, ease: "linear" },
    ] })];
    const xml = premiereXml(await buildHandoff(ctx, project, timeline, join(root, "Transfer")));
    expect([...xml.matchAll(/<sourcetrack>.*?<trackindex>(\d+)<\/trackindex>/g)].map(m => Number(m[1]))).toEqual([2, 3]);
    const items = premiereItems(xml);
    expect(items).toHaveLength(3);
    for (const item of items) expect(item.links.toSorted()).toEqual(items.map(other => other.id).sort());
    expect(items[0]!.body).toContain("<when>15</when><value>120</value>");
    timeline.tracks[0]!.clips.push(makeMediaClip("cam", 0.5, 2.5, 0.6, { freezeFrame: true }));
    const held = await buildHandoff(ctx, project, timeline, join(root, "Transfer"));
    expect(held.files).toContainEqual(expect.objectContaining({ path: "Media/Freeze 1.png", size: expect.any(Number) }));
    expect(premiereItems(premiereXml(held))[1]!.body).toContain("<start>15</start><end>65</end><in>0</in><out>50</out>");
    expect(premiereXml(held)).toContain("Freeze%201.png");
  } finally { await rm(root, { recursive: true, force: true }); }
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

it("hands off sample-aligned, processed tracks and a mastered mix only on request", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-handoff-wav-")));
  try {
    const rate = 48000;
    const camera = join(root, "camera.mov");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=48000", "-ac", "2", "-c:v", "libx264", "-c:a", "pcm_s16le", camera]);
    const ctx = { paths: { media: () => root, tmp: root, segments: () => join(root, "cache") }, options: {}, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64, fps: 25, sampleRate: rate, audioChannels: 2 });
    project.media = [{ id: "cam", kind: "video", name: "Camera.mov", path: camera, storage: "linked", hasAudio: true, duration: 1 }];
    const timeline = emptyTimeline(project.id);
    timeline.tracks = [
      { ...makeTrack("video", "...", "video"), clips: [{ ...makeMediaClip("cam", 0, 0.5, 0.5), audioFadeIn: 0.2 }],
        effects: [{ type: "pan", enabled: true, params: { value: -1 } }] },
      { ...makeTrack("audio", "/? ", "sound"), clips: [makeMediaClip("cam", 0.25, 0.75, 1.5)] },
      { ...makeTrack("audio", "Muted", "muted"), muted: true, clips: [makeMediaClip("cam", 0, 1, 2)] },
    ];
    timeline.audioEffects = [{ type: "pan", enabled: true, params: { value: 1 } }];
    const folder = join(root, "Transfer");
    const basic = await buildHandoff(ctx, project, timeline, folder);
    expect(basic.files.some(file => file.path.endsWith(".wav"))).toBe(false);
    expect(basic.staging).toBeUndefined();
    const result = await buildHandoff(ctx, project, timeline, folder, undefined, true);
    // Processed WAVs are alternatives to the editable camera cuts. Never play both mixes at once.
    const xml = premiereXml(result);
    const processed = result.files.find(f => f.path.endsWith("Premiere processed.xml"));
    if (!processed || !("text" in processed)) throw new Error("Missing processed sequence");
    expect(processed.text).toContain("Final%20mix.wav");
    expect(premiereItems(processed.text)[0]!.links).toHaveLength(3);
    expect(xml).toBe(premiereXml(basic));
    expect(xml).not.toContain(".wav");
    expect(premiereItems(xml)).toHaveLength(5); // one picture, two camera channels and two separate sound channels
    expect(xml).toContain("<effectid>audiolevels</effectid>");
    const wavs = result.files.filter(file => file.path.startsWith("Processed audio/") && "source" in file);
    expect(wavs.map(file => file.path)).toEqual(["Processed audio/Final mix.wav", "Processed audio/Track.wav", "Processed audio/Track 2.wav"]);
    expect(result.staging).toBeTruthy();
    let size = 0;
    const tracks = [];
    for (const file of wavs) {
      if (!("source" in file)) throw new Error("Expected a WAV file");
      size += file.size;
      expect(file.size).toBeGreaterThanOrEqual(rate * 3 * 2 * 3);
      expect(result.files.find(f => f.path === "Read me.txt")).toMatchObject({ text: expect.stringContaining(file.path) });
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file.source, "-f", "f32le", "-"]);
      const samples = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength));
      expect(samples.length).toBe(3 * 2 * rate);
      tracks.push((time: number, channel: number) => {
        const start = Math.round(time * rate) * 2 + channel;
        let peak = 0;
        for (let i = start; i < start + rate / 25; i += 2) peak = Math.max(peak, Math.abs(samples[i]!));
        return peak;
      });
    }
    expect(result.mediaBytes).toBe(basic.mediaBytes + size);
    const [mix, voice, sound] = tracks;
    expect(voice!(0.25, 0)).toBe(0);
    expect(voice!(0.51, 0)).toBeLessThan(voice!(0.8, 0) * 0.2);
    expect(voice!(0.8, 0)).toBeGreaterThan(0.05);
    expect(voice!(0.8, 1)).toBe(0);
    expect(voice!(1.6, 0)).toBe(0);
    expect(sound!(0.8, 0)).toBe(0);
    expect(sound!(1.6, 0)).toBeGreaterThan(0.05);
    expect(mix!(0.8, 0)).toBe(0);
    expect(mix!(1.3, 1)).toBe(0);
    expect(mix!(1.6, 1)).toBeGreaterThan(0.05);
    expect(mix!(2.5, 1)).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
