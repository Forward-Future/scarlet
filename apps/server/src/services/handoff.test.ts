import fs, { mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { detectMediaKind, LOCAL_MEDIA_INPUT, probeMedia, probeToAssetFields, resolveFfmpeg, runCapture } from "@scarlet/render";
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

it("keeps timeline names writable and distinct in a long handoff folder", async () => {
  const ctx = { paths: { media: () => "" }, log() {} } as unknown as Ctx;
  const project = createProject("Interview");
  const timeline = emptyTimeline(project.id);
  const { files } = await buildHandoff(ctx, project, timeline, "/" + "映".repeat(85));
  const names = files.map(file => file.path);
  expect(names.every(name => Buffer.byteLength(name) <= 255)).toBe(true);
  for (const ending of [".fcpxml", ".otio", " Premiere.xml"]) {
    const name = names.find(name => name.endsWith(ending));
    expect(name).toBeTruthy();
    expect(files.find(file => file.path === "Read me.txt")).toMatchObject({ text: expect.stringContaining(name!) });
  }
});

it("keeps drop-frame timecode even when the camera starts at zero", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-handoff-zero-"));
  try {
    await runCapture(resolveFfmpeg(), [
      "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=30000/1001:d=0.2",
      "-c:v", "libx264", "-threads", "1", "-timecode", "00:00:00;00", join(root, "camera.mov"),
    ]);
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64, fps: 29.97 });
    project.media = [{ id: "cam", kind: "video", name: "Camera.mov", path: "camera.mov", fps: 29.97, duration: 0.2 }];
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("cam", 0, 0.2, 0)];
    const xml = premiereXml(await buildHandoff(ctx, project, timeline, join(root, "Transfer")));
    expect(xml).toContain("<frame>0</frame><displayformat>DF</displayformat>");
  } finally { await rm(root, { recursive: true, force: true }); }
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
    const { files, mediaBytes } = await buildHandoff(ctx, project, timeline, join(root, "Transfer"));
    const still = files.find(file => file.path.endsWith(".png"));
    if (!still || !("source" in still)) throw new Error("Expected a generated colour still");
    expect(mediaBytes).toBe((await stat(still.source)).size);
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", still.source, "-vf", "crop=1:1", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1",
    ]);
    expect([...stdout]).toEqual([255, 0, 0, 128]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("hands off a solid whose picture a scanner on Windows holds for a moment", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-handoff-held-"));
  const publish = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
  syncBuiltinESMExports();
  try {
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64 });
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [{ id: "solid", kind: "color", color: "#ff0000", timelineIn: 0, timelineOut: 1, enabled: true, opacity: 1 }];
    const { files } = await buildHandoff(ctx, project, timeline, join(root, "Transfer"));
    const still = files.find(file => file.path.endsWith(".png"));
    if (!still || !("source" in still)) throw new Error("Expected a generated colour still");
    expect((await stat(still.source)).size).toBe(still.size);
  } finally {
    publish.mockRestore();
    syncBuiltinESMExports();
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

it("hands Premiere the picture a hold shows, also between two pictures and on the recording's last", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-handoff-hold-")));
  try {
    // Thirty pictures, each seven shades lighter than the one before.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=30:d=1,format=yuv420p,geq=lum='16+7*N':cb=128:cr=128",
      "-c:v", "libx264", "-qp", "0", "-threads", "1", join(root, "camera.mov")]);
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64, fps: 30 });
    project.media = [{ id: "cam", kind: "video", name: "Camera.mov", path: "camera.mov", fps: 30, duration: 1, width: 64, height: 64, hasAudio: false }];
    const timeline = emptyTimeline(project.id);
    const moments = [0, 0.5, 0.51, 0.99];
    timeline.tracks[0]!.clips = moments.map((at, i) => makeMediaClip("cam", at, at + 1, i, { freezeFrame: true }));
    const { files } = await buildHandoff(ctx, project, timeline, join(root, "Transfer"));
    const shown = await Promise.all(moments.map(async (_, i) => {
      const still = files.find(file => file.path === `Media/Freeze ${i + 1}.png`) as { source: string };
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", still.source, "-vf", "crop=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
      return Math.round(stdout[0]! * 219 / 255 / 7);
    }));
    expect(shown).toEqual([0, 15, 15, 29]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("keeps a transparent movie's own sound in every timeline file, and gives a silent one none", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-handoff-graphic-")));
  try {
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64, fps: 25 });
    for (const [id, sound] of [["whoosh", ["-f", "lavfi", "-i", "sine=duration=0.4"]], ["card", []]] as const) {
      const file = join(root, `${id}.mov`);
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red@0.5:s=64x64:r=25:d=0.4,format=rgba", ...sound,
        "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-threads:v", "1", "-c:a", "pcm_s16le", file]);
      const probe = await probeMedia(file);
      project.media.push({ id, name: `${id}.mov`, path: `${id}.mov`, kind: detectMediaKind(probe), ...probeToAssetFields(probe) });
    }
    expect(project.media).toMatchObject([{ kind: "graphic", hasAudio: true }, { kind: "graphic", hasAudio: false }]);
    // A graphic made before Scarlet noted sound says nothing about it, so the file itself is asked.
    delete project.media[0]!.hasAudio;
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("card", 0, 0.4, 0, { id: "card-clip" }), makeMediaClip("whoosh", 0, 0.4, 0.4, { id: "whoosh-clip" })];
    const result = await buildHandoff(ctx, project, timeline, join(root, "Transfer"));
    const text = (path: string) => (result.files.find(file => file.path === path) as { text: string }).text;
    const assets = [...text("Transfer.fcpxml").matchAll(/<asset [^>]*name="([^"]+)"[^>]*>/g)].map(([asset, name]) => [name, asset.includes('hasAudio="1"')]);
    expect(assets).toEqual([["card.mov", false], ["whoosh.mov", true]]);
    const otio = JSON.parse(text("Transfer.otio")) as { tracks: { children: Array<{ kind: string; children: Array<{ name: string }> }> } };
    expect(otio.tracks.children.filter(track => track.kind === "Audio").flatMap(track => track.children.map(item => item.name)).filter(Boolean)).toEqual(["whoosh-clip"]);
    expect(premiereItems(premiereXml(result)).filter(item => item.body.includes("<sourcetrack>")).map(item => /<name>([^<]+)/.exec(item.body)![1])).toEqual(["whoosh.mov"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("starts a recorder's sound when its WAV's header says, or at its timecode when it has one", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-handoff-recorder-")));
  try {
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64, fps: 25 });
    const timeline = emptyTimeline(project.id), sound = makeTrack("audio", "Recorder");
    timeline.tracks = [sound];
    // Samples since midnight: 10:00:00 and a quarter of a frame.
    for (const [id, tags] of [["recorder", []], ["both", ["-metadata", "timecode=02:00:00:00"]]] as const) {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "sine=duration=1:sample_rate=48000", "-c:a", "pcm_s16le",
        "-write_bext", "1", "-metadata", "time_reference=1728000500", ...tags, join(root, `${id}.wav`)]);
      project.media.push({ id, kind: "audio", name: `${id}.wav`, path: `${id}.wav`, duration: 1, hasAudio: true });
      sound.clips.push(makeMediaClip(id, 0.4, 0.8, sound.clips.length * 0.4));
    }
    const result = await buildHandoff(ctx, project, timeline, join(root, "Transfer"));
    const text = (path: string) => (result.files.find(file => file.path === path) as { text: string }).text;
    // Final Cut counts in fractions of a second, so there the clip starts ten frames in to the sample.
    const seconds = (time: string) => time.slice(0, -1).split("/").map(Number).reduce((n, d) => n / d);
    const starts = (tag: string) => [...text("Transfer.fcpxml").matchAll(new RegExp(`<${tag} [^>]*name="([^"]+)"(?: start="([^"]+)")?`, "g"))]
      .map(([, name, start]) => [name, seconds(start ?? "0s")]);
    expect(starts("asset")).toEqual([["recorder.wav", 1_728_000_500 / 48_000], ["both.wav", 7200]]);
    expect(starts("asset-clip")).toEqual([["recorder.wav", expect.closeTo(1_728_000_500 / 48_000 + 0.4, 9)], ["both.wav", expect.closeTo(7200.4, 9)]]);
    // The others count in whole frames.
    type Range = { start_time: { value: number } };
    const otio = JSON.parse(text("Transfer.otio")) as { tracks: { children: Array<{ children: Array<{ source_range: Range; media_references: { DEFAULT_MEDIA: { available_range: Range } } }> }> } };
    expect(otio.tracks.children[0]!.children.map(clip => [clip.media_references.DEFAULT_MEDIA.available_range.start_time.value, clip.source_range.start_time.value]))
      .toEqual([[900_000, 900_010], [180_000, 180_010]]);
    const premiere = premiereXml(result);
    expect([...premiere.matchAll(/<frame>(\d+)<\/frame>/g)].map(m => Number(m[1]))).toEqual([900_000, 180_000]);
    expect([...premiere.matchAll(/<in>(\d+)<\/in>/g)].map(m => Number(m[1]))).toEqual([10, 10]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("links the copies where the computer that asked keeps them, whichever system either one runs", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-handoff-folder-")));
  try {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=64x64", "-frames:v", "1", join(root, "upload.png")]);
    const ctx = { paths: { media: () => root, tmp: root }, log() {} } as unknown as Ctx;
    const project = createProject("Handoff", { width: 64, height: 64 });
    project.media = [{ id: "upload", kind: "image", name: "Café #1.png", path: "upload.png", width: 64, height: 64 }];
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("upload", 0, 2, 0)];
    for (const [folder, media] of [
      ["C:\\Users\\me\\Videos\\Part 1", "file:///C:/Users/me/Videos/Part%201/Media/"],
      ["\\\\studio\\Cuts\\Part 1", "file://studio/Cuts/Part%201/Media/"],
      ["/Users/me/Movies/Part 1", "file:///Users/me/Movies/Part%201/Media/"],
    ] as const) {
      const { files } = await buildHandoff(ctx, project, timeline, folder);
      for (const path of ["Part 1.fcpxml", "Part 1 Premiere.xml", "Part 1.otio"]) {
        expect(files.find(file => file.path === path), folder).toMatchObject({ text: expect.stringContaining(`${media}Caf%C3%A9%20%231.png`) });
      }
    }
    for (const folder of ["", "Part 1", "C:Part 1", "Videos\\Part 1"]) {
      await expect(buildHandoff(ctx, project, timeline, folder), folder).rejects.toMatchObject({ status: 400, code: "handoff_folder" });
    }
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
    const windows = await buildHandoff(ctx, project, timeline, "C:\\Cuts\\Part 1", undefined, true);
    expect(windows.files.find(file => file.path === "Part 1 Premiere processed.xml")).toMatchObject({
      text: expect.stringContaining("<pathurl>file:///C:/Cuts/Part%201/Processed%20audio/Final%20mix.wav</pathurl>") });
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
