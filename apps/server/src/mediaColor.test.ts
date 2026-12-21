import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { scarletRenderAdapter } from "./render/scarletRender.js";
import { readColorsOf, readMissingColors } from "./services/mediaColor.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;
const probed: string[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-media-color-"));
  probed.length = 0;
  workspace = createApp({
    dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {},
    render: {
      ...scarletRenderAdapter,
      async probeMedia(path) {
        probed.push(path);
        const samsung = path.endsWith("samsung.mov");
        const iphone = path.endsWith("phone.mov");
        const hdr = path.endsWith("hlg.mov") || samsung || iphone;
        // The Sony clips' curve is in their own metadata, which an earlier read didn't look at.
        const sony = /(older|slog)\.mp4$/.test(path);
        return { duration: 1, hasAudio: false, kind: "video",
          color: hdr ? { hdr: "hlg", ...(iphone && { sdrLook: "iphone" as const }), ...(samsung && { sdrLook: "samsung" as const }), primaries: "bt2020", transfer: "arib-std-b67" } : sony ? { log: "S-Log3", gamut: "S-Gamut3.Cine" }
            : path.endsWith("webcam.mp4") ? { range: "full" as const, matrix: "smpte170m" } : {} };
      },
    },
  });
  project = workspace.ctx.repos.projects.insert(createProject("Colour"));
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

it("reads the colour of videos imported before Scarlet read it, once each, and tells the open project", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  for (const name of ["hlg.mov", "sdr.mp4", "known.mov", "webcam.mp4", "older.mp4", "slog.mp4", "titled.mp4", "samsung.mov", "phone.mov", "hdr10.mov"]) writeFileSync(join(ctx.paths.media(project.id), name), "video");
  ctx.repos.projects.putMedia(project.id, { id: "hlg", kind: "video", name: "Phone", path: "hlg.mov", duration: 1 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "sdr", kind: "video", name: "Camera", path: "sdr.mp4", duration: 1 }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "known", kind: "video", name: "Read", path: "known.mov", duration: 1, color: { read: 4 } }, "ready");
  // Read before Scarlet recorded a full range and the matrix.
  ctx.repos.projects.putMedia(project.id, { id: "webcam", kind: "video", name: "Webcam", path: "webcam.mp4", duration: 1, color: { read: 3 } }, "ready");
  // Read before Scarlet read a camera's own metadata: read again once, unless it was found HDR then.
  ctx.repos.projects.putMedia(project.id, { id: "older", kind: "video", name: "Sony", path: "older.mp4", duration: 1, color: {} }, "ready");
  // Found Log when a title could name the curve: read again once, whether a camera or a title did.
  ctx.repos.projects.putMedia(project.id, { id: "slog", kind: "video", name: "Log", path: "slog.mp4", duration: 1, color: { log: "S-Log3", read: 3 } }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "titled", kind: "video", name: "S-Log3 explained", path: "titled.mp4", duration: 1, color: { log: "S-Log3", read: 3 } }, "ready");
  // HLG read before Scarlet read the phone that recorded it: read again once. Other HDR isn't.
  ctx.repos.projects.putMedia(project.id, { id: "samsung", kind: "video", name: "Samsung", path: "samsung.mov", duration: 1, color: { hdr: "hlg", read: 2 } }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "phone", kind: "video", name: "Phone", path: "phone.mov", duration: 1, color: { hdr: "hlg", read: 5 } }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "hdr10", kind: "video", name: "HDR10", path: "hdr10.mov", duration: 1, color: { hdr: "pq", read: 2 } }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "voice", kind: "audio", name: "Voice", path: "voice.wav", duration: 1 }, "ready");
  const updated: string[] = [];
  const listen = (event: Parameters<typeof ctx.bus.publish>[0]) => { if (event.type === "media.updated") updated.push(event.media.id); };
  ctx.bus.on("ws", listen);

  await readMissingColors(ctx);
  ctx.bus.off("ws", listen);
  expect(probed.map(path => path.split(/[\\/]/).pop())).toEqual(["hlg.mov", "sdr.mp4", "webcam.mp4", "older.mp4", "slog.mp4", "titled.mp4", "samsung.mov", "phone.mov"]);
  expect(ctx.repos.projects.getMedia("hlg")?.color).toEqual({ hdr: "hlg", primaries: "bt2020", transfer: "arib-std-b67", read: 6 });
  expect(ctx.repos.projects.getMedia("samsung")?.color).toEqual({ hdr: "hlg", sdrLook: "samsung", primaries: "bt2020", transfer: "arib-std-b67", read: 6 });
  expect(ctx.repos.projects.getMedia("phone")?.color).toMatchObject({ hdr: "hlg", sdrLook: "iphone", read: 6 });
  expect(ctx.repos.projects.getMedia("hdr10")?.color).toEqual({ hdr: "pq", read: 2 });
  expect(ctx.repos.projects.getMedia("sdr")?.color).toEqual({ read: 6 });
  expect(ctx.repos.projects.getMedia("webcam")?.color).toEqual({ range: "full", matrix: "smpte170m", read: 6 });
  for (const id of ["older", "slog"]) expect(ctx.repos.projects.getMedia(id)?.color).toEqual({ log: "S-Log3", gamut: "S-Gamut3.Cine", read: 6 });
  expect(ctx.repos.projects.getMedia("titled")?.color).toEqual({ read: 6 });
  expect(ctx.repos.projects.getMedia("voice")?.color).toBeUndefined();
  expect(updated.sort()).toEqual(["hlg", "older", "phone", "samsung", "sdr", "slog", "titled", "webcam"]);

  await readMissingColors(ctx);
  expect(probed).toHaveLength(8);
});

it("reads for a render only what it draws from, and tries a recording it couldn't read once", async () => {
  const { ctx } = workspace;
  const add = (id: string, color?: object) => ctx.repos.projects.putMedia(project.id, { id, kind: "video", name: id, path: `${id}.mp4`, duration: 1, ...(color && { color }) }, "ready");
  const media = [add("webcam", { read: 3 }), add("known", { read: 4 }), add("titled", { log: "S-Log3", read: 3 }), add("gone"), add("hdr10", { hdr: "pq", read: 2 })];
  add("elsewhere");
  const { probeMedia } = ctx.render;
  ctx.render.probeMedia = async (path, signal) => {
    const probe = await probeMedia(path, signal);
    if (path.endsWith("gone.mp4")) throw new Error("no such file");
    return probe;
  };
  // Two sections start together, and a later one after them.
  await Promise.all([readColorsOf(ctx, media), readColorsOf(ctx, media)]);
  await readColorsOf(ctx, media.map(({ id }) => ctx.repos.projects.getMedia(id)!));
  expect(probed.map(path => path.split(/[\\/]/).pop())).toEqual(["webcam.mp4", "titled.mp4", "gone.mp4"]);
  expect(ctx.repos.projects.getMedia("webcam")?.color).toEqual({ range: "full", matrix: "smpte170m", read: 6 });
  expect(ctx.repos.projects.getMedia("titled")?.color).toEqual({ read: 6 });
  expect(ctx.repos.projects.getMedia("elsewhere")?.color).toBeUndefined();
});
