import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import type { RenderAdapter } from "../render/adapter.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { expandMediaPaths } from "./folderMedia.js";

// macOS lists the names on an exFAT or FAT drive, such as a camera card, with their accents apart. The real path has them joined.
const card = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return { ...fs, async readdir(...args: Parameters<typeof fs.readdir>) {
    const entries = await fs.readdir(...args);
    if (card.path && String(args[0]).startsWith(card.path)) {
      for (const entry of entries as unknown as { name: string }[]) entry.name = entry.name.normalize("NFD");
    }
    return entries;
  } };
});

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-folder-media-test-"));
});

afterEach(() => {
  card.path = "";
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("recursively detects media and references in natural order while skipping hidden files, OS junk, sidecars, and TypeScript .ts files", async () => {
  const raw = join(directory, "raw");
  mkdirSync(join(raw, "cam-2"), { recursive: true });
  mkdirSync(join(raw, "cam-10"), { recursive: true });
  mkdirSync(join(raw, ".hidden"), { recursive: true });
  mkdirSync(join(raw, "__MACOSX"), { recursive: true });

  // Top-level videos + non-videos + hidden/AppleDouble junk
  writeFileSync(join(raw, "clip-10.MP4"), "v");
  writeFileSync(join(raw, "clip-2.mov"), "v");
  writeFileSync(join(raw, "notes.txt"), "not a video");
  writeFileSync(join(raw, "thumb.jpg"), "not a video");
  writeFileSync(join(raw, "C0001M01.XML"), "<xml/>");
  writeFileSync(join(raw, "GX010001.LRV"), "gopro proxy");
  writeFileSync(join(raw, "voice.wav"), "audio only");
  writeFileSync(join(raw, ".DS_Store"), "finder");
  writeFileSync(join(raw, "._clip-2.mov"), "appledouble");
  writeFileSync(join(raw, "script.ts"), "export const answer: number = 42;\n");

  // Real MPEG-TS video stream (188-byte packets starting with 0x47 sync byte)
  const tsBytes = Buffer.alloc(188 * 4, 0);
  tsBytes[0] = 0x47;
  tsBytes[188] = 0x47;
  tsBytes[376] = 0x47;
  tsBytes[564] = 0x47;
  writeFileSync(join(raw, "broadcast.ts"), tsBytes);

  // Nested videos + hidden/junk dirs
  writeFileSync(join(raw, "cam-2", "take.mkv"), "v");
  writeFileSync(join(raw, "cam-10", "take.webm"), "v");
  writeFileSync(join(raw, ".hidden", "secret.mp4"), "v");
  writeFileSync(join(raw, "__MACOSX", "._clip-10.MP4"), "v");

  const result = await expandMediaPaths([raw]);
  expect(result.folders).toBe(1);
  expect(result.emptyFolders).toEqual([]);
  expect(result.files).toEqual([
    join(raw, "broadcast.ts"),
    join(raw, "clip-2.mov"),
    join(raw, "clip-10.MP4"),
    join(raw, "notes.txt"),
    join(raw, "thumb.jpg"),
    join(raw, "voice.wav"),
    join(raw, "cam-2", "take.mkv"),
    join(raw, "cam-10", "take.webm"),
  ]);
  expect(result.fileFolders).toMatchObject({
    [join(raw, "notes.txt")]: "raw",
    [join(raw, "voice.wav")]: "raw",
    [join(raw, "cam-10", "take.webm")]: "raw/cam-10",
  });
});

it("passes directly dropped non-video files and URLs through unchanged, deduplicates overlaps, and reports empty folders", async () => {
  const raw = join(directory, "raw");
  const docs = join(directory, "docs");
  mkdirSync(raw);
  mkdirSync(docs);
  const clip = join(raw, "clip.mp4");
  const audio = join(directory, "voice.wav");
  const link = "https://example.com/interview.mp4";
  writeFileSync(clip, "v");
  writeFileSync(audio, "a");
  writeFileSync(join(docs, "script.xml"), "<xml/>");

  const result = await expandMediaPaths([audio, clip, raw, docs, link]);
  expect(result).toEqual({
    files: [audio, clip, link],
    folders: 2,
    emptyFolders: [{ path: docs, name: "docs" }],
  });
});

it("follows valid symlinks without duplicating targets or looping on symlink cycles", async () => {
  const raw = join(directory, "raw");
  const external = join(directory, "external");
  mkdirSync(raw);
  mkdirSync(external);
  const clipA = join(raw, "a.mp4");
  const clipB = join(external, "b.mov");
  writeFileSync(clipA, "a");
  writeFileSync(clipB, "b");
  symlinkSync(raw, join(raw, "loop"));
  symlinkSync(clipA, join(raw, "dup-a.mp4"));
  symlinkSync(clipB, join(raw, "linked-b.mov"));
  writeFileSync(join(external, "private.txt"), "private");
  symlinkSync(join(external, "private.txt"), join(raw, "private.txt"));
  symlinkSync(join(directory, "missing.mp4"), join(raw, "broken.mp4"));

  const result = await expandMediaPaths([raw]);
  expect(result.emptyFolders).toEqual([]);
  expect(result.files).toEqual([clipA, join(raw, "linked-b.mov")]);
});

it.skipIf(process.platform !== "darwin")("adds sounds, pictures and notes whose accents the drive lists its own way, but not through a link", async () => {
  card.path = join(directory, "Carte");
  const summer = join(card.path, "Été"), listed = (...path: string[]) => join(card.path, ...path.map(name => name.normalize("NFD")));
  mkdirSync(summer, { recursive: true });
  for (const file of [join(card.path, "Voix André.wav"), join(summer, "Idées.txt"), join(summer, "Plage.jpg"), join(directory, "Privé.wav")]) writeFileSync(file, "m");
  symlinkSync(join(directory, "Privé.wav"), join(card.path, "Privé.wav"));
  expect((await expandMediaPaths([card.path])).files)
    .toEqual([listed("Voix André.wav"), listed("Été", "Idées.txt"), listed("Été", "Plage.jpg")]);
});

it("does not report folders after the video cap as empty", async () => {
  const first = join(directory, "first");
  const second = join(directory, "second");
  mkdirSync(first);
  mkdirSync(second);
  writeFileSync(join(first, "a.mp4"), "a");
  writeFileSync(join(first, "b.mp4"), "b");
  writeFileSync(join(second, "c.mp4"), "c");

  const result = await expandMediaPaths([first, second], { maxVideos: 2 });
  expect(result.files).toEqual([join(first, "a.mp4"), join(first, "b.mp4")]);
  expect(result.emptyFolders).toEqual([]);
});

it("finds the videos after more pictures than one drop adds, and names the folder it left some out of", async () => {
  const shoot = join(directory, "Shoot");
  const audio = join(directory, "Audio");
  mkdirSync(join(shoot, "A timelapse"), { recursive: true });
  mkdirSync(join(shoot, "B interview"));
  mkdirSync(audio);
  for (const name of ["1.jpg", "2.jpg", "3.jpg"]) writeFileSync(join(shoot, "A timelapse", name), "p");
  writeFileSync(join(shoot, "B interview", "interview.mp4"), "v");
  writeFileSync(join(audio, "notes.xyz"), "nothing to add");

  const result = await expandMediaPaths([audio, shoot], { maxVideos: 2 });
  expect(result.files).toEqual([
    join(shoot, "A timelapse", "1.jpg"),
    join(shoot, "A timelapse", "2.jpg"),
    join(shoot, "B interview", "interview.mp4"),
  ]);
  expect(result.limitedFolders).toEqual([{ path: shoot, name: "Shoot" }]);
  expect(result.emptyFolders).toEqual([{ path: audio, name: "Audio" }]);
});

it("names a folder with more in it, or folders deeper in it, than a search goes through", async () => {
  const crowded = join(directory, "Crowded");
  const deep = join(directory, "Deep");
  const small = join(directory, "Small");
  mkdirSync(crowded);
  mkdirSync(join(deep, "one", "two"), { recursive: true });
  mkdirSync(small);
  for (const name of ["a.txt~", "b.txt~", "c.mp4"]) writeFileSync(join(crowded, name), "v");
  writeFileSync(join(deep, "one", "two", "take.mp4"), "v");
  writeFileSync(join(small, "take.mp4"), "v");

  expect(await expandMediaPaths([crowded], { maxEntries: 2 })).toEqual({
    files: [], folders: 1, emptyFolders: [], limitedFolders: [{ path: crowded, name: "Crowded" }],
  });
  expect(await expandMediaPaths([deep, small], { maxDepth: 1 })).toMatchObject({
    files: [join(small, "take.mp4")], emptyFolders: [], limitedFolders: [{ path: deep, name: "Deep" }],
  });
  expect(await expandMediaPaths([crowded, deep, small])).not.toHaveProperty("limitedFolders");
});

it("leaves a dropped folder its full room beside files dropped with it", async () => {
  const raw = join(directory, "raw");
  mkdirSync(raw);
  writeFileSync(join(raw, "a.mp4"), "a");
  writeFileSync(join(raw, "b.mp4"), "b");
  const loose = ["1.mp4", "2.mp4"].map(name => join(directory, name));
  for (const file of loose) writeFileSync(file, "v");

  const result = await expandMediaPaths([...loose, raw], { maxVideos: 2 });
  expect(result.files).toEqual([...loose, join(raw, "a.mp4"), join(raw, "b.mp4")]);
  expect(result).not.toHaveProperty("limitedFolders");
});

it("logs what a search of dropped folders found by counts alone, never the folders' names", async () => {
  const raw = join(directory, "Client footage");
  mkdirSync(raw);
  writeFileSync(join(raw, "a.mp4"), "a");
  const lines: string[] = [];
  await expandMediaPaths([raw, join(directory, "notes.txt")], { log: line => lines.push(line) });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^\[media\] dropped folders searched in \d+ms: 1 folders, 1 entries, 2 files, 0 without supported files$/);
});

it("expands a dropped folder over HTTP, imports every video inside, starts caching automatically, and rejects a raw directory on /media/import with path_is_directory", async () => {
  const dataDir = join(directory, "data");
  const raw = join(directory, "raw");
  mkdirSync(join(raw, "nested"), { recursive: true });
  const clip1 = join(raw, "take1.mp4");
  const clip2 = join(raw, "nested", "take2.mov");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=160x90:rate=25:duration=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", clip1]);
  await ffmpeg(["-f", "lavfi", "-i", "color=green:size=160x90:rate=25:duration=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", clip2]);
  writeFileSync(join(raw, "sidecar.xml"), "skip me");

  const makeProxy = vi.fn<RenderAdapter["makeProxy"]>(async (_input, out) => { writeFileSync(out, "cached-proxy"); });
  const workspace: ScarletApp = createApp({
    dataDir,
    skillsSeedDir: join(directory, "empty-seed"),
    env: {},
    log: () => {},
    prepareSourceProxies: true,
    render: { ...scarletRenderAdapter, makeProxy, hardwareProxies: async () => true },
  });
  const api = (method: string, path: string, body?: unknown) => workspace.app.request("/api" + path, {
    method,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
  });
  try {
    const project = workspace.ctx.repos.projects.insert(createProject("Tier list"));

    // Direct folder import reports path_is_directory instead of "no file at ..."
    const direct = await api("POST", `/projects/${project.id}/media/import`, { path: raw });
    expect(direct.status).toBe(400);
    expect((await direct.json()).error).toEqual({ code: "path_is_directory", message: "raw is a folder" });

    // Expanding the dropped folder preserves the relative folder but skips sidecar metadata.
    const expandedRes = await api("POST", "/media/expand-paths", { paths: [raw] });
    expect(expandedRes.status).toBe(200);
    const expanded = await expandedRes.json() as { files: string[]; folders: number; emptyFolders: unknown[] };
    expect(expanded).toEqual({ files: [clip1, clip2], folders: 1, emptyFolders: [], fileFolders: { [clip1]: "raw", [clip2]: "raw/nested" } });

    // Importing each detected video brings it in as ready and automatically starts caching both
    const importedIds: string[] = [];
    for (const file of expanded.files) {
      const res = await api("POST", `/projects/${project.id}/media/import`, { path: file, folder: file === clip1 ? "raw" : "raw/nested" });
      expect(res.status).toBe(201);
      importedIds.push((await res.json()).media.id);
    }
    while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]);

    const media = workspace.ctx.repos.projects.listMedia(project.id);
    expect(media.map(m => m.folder)).toEqual(["raw", "raw/nested"]);
    expect(media.map(m => [m.name, m.kind, m.status])).toEqual([
      ["take1.mp4", "video", "ready"],
      ["take2.mov", "video", "ready"],
    ]);
    // Both imported videos automatically ran full source proxy caching
    const fullProxies = makeProxy.mock.calls.filter(([, , opts]) => !opts.range);
    expect(fullProxies).toHaveLength(2);
    const caches = await (await api("GET", `/projects/${project.id}/playback-caches`)).json() as { caches: Array<{ mediaId: string; state: string }> };
    expect(caches.caches.map(c => [c.mediaId, c.state])).toEqual(importedIds.map(id => [id, "ready"]));
  } finally {
    await workspace.ctx.close();
  }
});
