import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawnStats } from "@scarlet/render";
import { createProject, emptyTimeline, planPlaybackSegments, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import type { Render, RenderFileInfo } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { frameKey } from "./renders.js";
import { accessToken } from "../auth.js";
import { FFMPEG } from "../render/ffmpeg.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { storeVersion } from "../services/timeline.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;
let version: string;
let fails = false;
// The loudness measurement fails when a test says so, as an ffmpeg that can't read the sound would.
const loudness = vi.hoisted(() => ({ fails: false }));
vi.mock("../render/loudness.js", async real => {
  const actual = await real<typeof import("../render/loudness.js")>();
  return { ...actual, measuredLoudness: (...args: Parameters<typeof actual.measuredLoudness>) =>
    loudness.fails ? Promise.reject(new Error("ffmpeg ebur128 exited with 1")) : actual.measuredLoudness(...args) };
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-render-routes-test-"));
  fails = false;
  loudness.fails = false;
  workspace = createApp({
    dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {},
    render: {
      ...scarletRenderAdapter,
      // A real file, so there is something to measure: two seconds of 160x90 picture at 25 fps with mono sound.
      async renderRange(_project, _timeline, _range, file) {
        if (fails) throw new Error("ffmpeg exited with code 1");
        execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25:duration=2",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "1", "-y", file]);
      },
    },
  });
  const { ctx } = workspace;
  project = ctx.repos.projects.insert(createProject("Renders"));
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 30, hasAudio: true }, "ready");
  version = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), { parent: null }).version;
});
afterEach(async () => {
  await workspace.ctx.close();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const settle = async () => { while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]); };
async function read(path: string) {
  const res = await workspace.app.request("/api" + path, { headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}` } });
  return { status: res.status, body: await res.json() as { render: Render; fileInfo?: RenderFileInfo; error?: { code: string; message: string } } };
}
const section = () => workspace.ctx.renders.request({ projectId: project.id, version, kind: "segment", quality: "delivery", range: { start: 1, end: 3 } });

function prepare(times: unknown, signal?: AbortSignal, savedVersion = version) {
  return workspace.app.request(`/api/projects/${project.id}/versions/${savedVersion}/prepare-playback`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ times }), signal,
  });
}

it("prepares only the requested canonical fragments of the saved cut and reuses them on Play", async () => {
  const { ctx } = workspace;
  const timeline = ctx.repos.versions.get(project.id, version)!.timeline;
  const ranges = planPlaybackSegments(project, timeline);
  const [first, next] = ranges;
  const newHead = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 2, end: 12 }]), { parent: version });
  ctx.repos.projects.update(project.id, { head: newHead.version });
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, file) => { writeFileSync(file, "fragment"); });
  const response = await prepare([next!.start, 0, first!.end / 2]);
  expect(response.status).toBe(204);
  expect(await response.text()).toBe("");
  expect(encode.mock.calls.map(([, t, range]) => [t.version, range])).toEqual([[version, next], [version, first]]);
  const playback = await workspace.app.request(`/api/projects/${project.id}/renders?wait=1`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "playback", quality: "preview", version, range: first }),
  });
  expect(await playback.text()).toBe("fragment");
  expect(encode).toHaveBeenCalledTimes(2);
});

it("checks prepare positions before warming and skips paused projects and complete previews", async () => {
  const { ctx } = workspace;
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment");
  for (const times of [[], [-1], [0, 1, 2, 3], ["2"], [0, 30]]) expect((await prepare(times)).status).toBe(400);
  expect((await prepare([0], undefined, "head")).status).toBe(404);
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  expect((await prepare([0])).status).toBe(204);
  ctx.repos.projects.update(project.id, { mediaPaused: false });
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file) => { writeFileSync(file, "full"); });
  ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
  await settle();
  expect((await prepare([0])).status).toBe(204);
  expect(encode).not.toHaveBeenCalled();
});

function cutPlayback(start: number, end: number) {
  return workspace.app.request(`/api/projects/${project.id}/versions/${version}/cut-playback-file`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ start, end }),
  });
}

it("opens a standalone review file on whole playback sections, reuses it on replay, and bounds background work", async () => {
  const { ctx } = workspace;
  const encode = vi.spyOn(ctx.render, "renderRange");
  const assemble = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _c, file, opts) => {
    writeFileSync(file, opts.exportRange ? "window" : "full");
  });
  const request = cutPlayback;
  expect((await request(0, 20)).status).toBe(400);
  expect((await request(30, 31)).status).toBe(400);
  expect((await request(2, 2)).status).toBe(400);
  const first = await request(6.001, 7.999);
  expect(first.status).toBe(200);
  const preview = await first.json();
  // Versions saved before duration metadata was introduced can open the same prepared clip.
  ctx.db.prepare("UPDATE timeline_versions SET duration = NULL WHERE project_id = ? AND version = ?").run(project.id, version);
  // The window takes the whole 4 s section it lies in, and is assembled from the section cache.
  expect(preview).toMatchObject({ start: 4, end: 8 });
  expect(ctx.repos.renders.get(preview.renderId)).toMatchObject({ version, kind: "segment", range: { start: 4, end: 8 }, state: "done" });
  expect(assemble.mock.calls.map(([, , , , opts]) => opts.exportRange)).toEqual([{ start: 4, end: 8 }]);
  expect(await (await request(6, 8)).json()).toEqual(preview);
  expect(await (await request(4.5, 7)).json()).toEqual(preview);
  const full = ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
  await settle();
  expect(await (await request(9, 10)).json()).toEqual({ renderId: full.id, start: 0, end: 30, full: true });
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  expect((await request(9, 10)).status).toBe(409);
  expect(assemble).toHaveBeenCalledTimes(2);
  expect(encode).not.toHaveBeenCalled();
});

it("renders a review window whole when its sections can't be assembled", async () => {
  const { ctx } = workspace;
  const assemble = vi.spyOn(ctx.render, "renderFullCached").mockRejectedValue(new Error("ffmpeg exited with code 1"));
  const encode = vi.spyOn(ctx.render, "renderRange");
  const response = await cutPlayback(5, 9);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ start: 4, end: 12 });
  expect(assemble).toHaveBeenCalledTimes(1);
  expect(encode.mock.calls.map(([, , range]) => range)).toEqual([{ start: 4, end: 12 }]);
});

it("queues every fragment of a preparation at once, and stops them all when its caller disconnects", async () => {
  const { ctx } = workspace;
  const encode = vi.spyOn(ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _r, _c, _file, opts) => {
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
  });
  const controller = new AbortController();
  const request = prepare([0, 15], controller.signal);
  await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(2));
  expect(ctx.repos.renders.select()).toHaveLength(2);
  controller.abort();
  expect((await request).status).toBe(499);
  await settle();
  expect(ctx.repos.renders.select().map(r => r.state)).toEqual(["cancelled", "cancelled"]);
});

it("returns a playback limit for an oversized historical version before requesting an encode", async () => {
  const { ctx } = workspace;
  const timeline = ctx.repos.versions.get(project.id, version)!.timeline;
  timeline.tracks[0]!.clips[0]!.timelineIn = 86400;
  // Saved before the limit, as its own version: a saved version never changes.
  version = timeline.version = "ver_oversized";
  ctx.db.prepare("INSERT INTO timeline_versions (version, project_id, parent, json, created_at) VALUES (?, ?, NULL, ?, ?)")
    .run(version, project.id, JSON.stringify(timeline), new Date().toISOString());
  const render = vi.spyOn(ctx.renders, "request");
  const result = await workspace.app.request(`/api/projects/${project.id}/renders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ version, kind: "playback", range: { start: 0, end: 3 }, quality: "preview" }),
  });
  for (const denied of [result, await prepare([0])]) {
    expect(denied.status).toBe(422);
    expect(await denied.json()).toMatchObject({ error: { code: "timeline_limit" } });
  }
  expect(render).not.toHaveBeenCalled();
});

it("measures a finished render's file when asked to, and only then", async () => {
  const { id } = section();
  await settle();
  const plain = await read(`/renders/${id}`);
  expect(plain.body.render).toMatchObject({ id, state: "done", durationSeconds: 2 });
  expect(plain.body).not.toHaveProperty("fileInfo");
  const { body: { render, fileInfo } } = await read(`/projects/${project.id}/renders/${id}?inspectFile=true`);
  expect(render.id).toBe(id);
  // What is in the file, not what was asked for.
  expect(fileInfo).toMatchObject({ width: 160, height: 90, fps: 25, videoCodec: "h264", audioCodec: "aac", hasAudio: true, sampleRate: 48000, channels: 1 });
  expect(fileInfo!.duration).toBeCloseTo(2, 1);
  expect(fileInfo!.bitrate).toBeGreaterThan(0);
  expect(Object.keys(fileInfo!).sort()).toEqual(["audioCodec", "bitrate", "channels", "duration", "fps", "hasAudio", "height", "loudness", "sampleRate", "videoCodec", "width"]);
  // The sound as rendered, with its gain and effects, measured the way media_profile measures a source.
  expect(Object.keys(fileInfo!.loudness!).sort()).toEqual(["integratedLufs", "loudnessRangeLu", "truePeakDbtp"]);
});

it("keeps a finished render's figures when its loudness can't be measured, and says why it's missing", async () => {
  const { id } = section();
  await settle();
  loudness.fails = true;
  const { status, body: { fileInfo } } = await read(`/renders/${id}?inspectFile=true`);
  expect(status).toBe(200);
  expect(fileInfo).toMatchObject({ width: 160, height: 90, fps: 25, hasAudio: true, loudnessUnavailable: "ffmpeg ebur128 exited with 1" });
  expect(fileInfo).not.toHaveProperty("loudness");
});

it("has no file to measure for a render that failed, and says so when a finished one's file is gone", async () => {
  fails = true;
  const failed = section();
  await settle();
  const unfinished = await read(`/renders/${failed.id}?inspectFile=true`);
  expect(unfinished.body.render).toMatchObject({ state: "failed",
    error: "Scarlet couldn’t render this part of the video: try once more, or export the logs from Settings → Advanced to report it.", errorDetail: "ffmpeg exited with code 1" });
  expect(unfinished.body).not.toHaveProperty("fileInfo");

  fails = false;
  const done = workspace.ctx.renders.request({ projectId: project.id, version, kind: "segment", quality: "delivery", range: { start: 4, end: 6 } });
  await settle();
  const saved = workspace.ctx.repos.renders.get(done.id)!;
  rmSync(join(workspace.ctx.paths.renders(project.id), saved.path!));
  const gone = await read(`/renders/${done.id}?inspectFile=true`);
  expect([gone.status, gone.body.error]).toEqual([404, { code: "not_found", message: "render file not found" }]);
});

it("answers 404 for a render that isn't there, or isn't in the project named", async () => {
  const { id } = section();
  await settle();
  expect((await read("/renders/rnd_missing")).status).toBe(404);
  const other = workspace.ctx.repos.projects.insert(createProject("Other"));
  const elsewhere = await read(`/projects/${other.id}/renders/${id}`);
  expect([elsewhere.status, elsewhere.body.error?.message]).toEqual([404, `render ${id} not found`]);
});

it("keeps a cut's cached stills across the transition renderer's revision unless the cut has transitions", () => {
  const parts = ["prj_1", "v1", 12, 160, "inputs", [["/media/cam.mov", 1, 2, 3, 4, 5]]];
  // The key a still had before transitions were drawn.
  expect(frameKey(parts, false)).toBe(createHash("sha256").update(JSON.stringify(parts)).digest("hex"));
  expect(frameKey(parts, true)).not.toBe(frameKey(parts, false));
});

function makeSolidClip(file: string, color: string, duration = 2) {
  execFileSync(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${color}:size=160x90:rate=25:duration=${duration}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", file,
  ]);
}

it("keeps cached timeline stills across preparation progress ticks while still invalidating on any other media, setting, or file change", async () => {
  const { ctx } = workspace;
  const mediaDir = ctx.paths.media(project.id);
  mkdirSync(mediaDir, { recursive: true });
  makeSolidClip(join(mediaDir, "camera.mp4"), "red");
  makeSolidClip(join(mediaDir, "alt.mp4"), "blue");
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  const camera = {
    id: "camera", kind: "video" as const, name: "Camera", path: "camera.mp4",
    duration: 2, fps: 25, width: 160, height: 90, hasAudio: false, hasAlpha: false,
    preparation: { stage: "fingerprint" as const, fraction: 0 },
  };
  const second = {
    id: "second", kind: "video" as const, name: "Second", path: "alt.mp4",
    duration: 2, fps: 25, width: 160, height: 90, hasAudio: false, hasAlpha: false,
    preparation: { stage: "fingerprint" as const, fraction: 0 },
  };
  ctx.repos.projects.putMedia(project.id, camera, "ingesting");
  ctx.repos.projects.putMedia(project.id, second, "ingesting");
  const shortVersion = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]), { parent: null }).version;
  const auth = { Authorization: `Bearer ${accessToken(ctx)}` };
  const fetchStill = (format: string, ifNoneMatch?: string) =>
    workspace.app.request(`/api/projects/${project.id}/versions/${shortVersion}/frame?frame=10&format=${format}`, {
      headers: { ...auth, ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}) },
    });

  const warm = await fetchStill("160x90@25");
  expect(warm.status).toBe(200);
  let etag = warm.headers.get("ETag")!;
  expect(etag).toBeTruthy();
  const spawnsAfterWarm = spawnStats.ffmpeg;

  // Preparation progress ticks on either recording must keep the same key and ETag with zero decodes.
  const progressTicks: Array<() => void> = [
    () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: { stage: "fingerprint", fraction: 0.5, remainingSeconds: 3 } }, "ingesting"),
    () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: { stage: "preview", fraction: 0.8, remainingSeconds: 1 } }, "ingesting"),
    () => ctx.repos.projects.putMedia(project.id, { ...second, preparation: { stage: "fingerprint", fraction: 0.4, remainingSeconds: 4 } }, "ingesting"),
    () => ctx.repos.projects.putMedia(project.id, { ...second, preparation: { stage: "waveform", fraction: 1 } }, "ingesting"),
    () => ctx.repos.projects.putMedia(project.id, { ...second, preparation: undefined }, "ingesting"),
  ];
  for (const tick of progressTicks) {
    tick();
    const conditional = await fetchStill("160x90@25", etag);
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("ETag")).toBe(etag);
    const unconditional = await fetchStill("160x90@25");
    expect(unconditional.status).toBe(200);
    expect(unconditional.headers.get("ETag")).toBe(etag);
  }
  expect(spawnStats.ffmpeg).toBe(spawnsAfterWarm);

  // Any non-preparation media change, project setting change, or source file edit must still invalidate the key.
  const invalidatingChanges: Array<{ format: string; apply: () => void }> = [
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...second, preparation: undefined, hash: "b".repeat(64), fingerprintStamp: { size: 123, mtimeMs: 456, ctimeMs: 789 } }, "ready") },
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: undefined, hash: "a".repeat(64) }, "ready") },
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: undefined, hash: "a".repeat(64), transcriptId: "trs_1" }, "ready") },
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: undefined, hash: "a".repeat(64), transcriptId: "trs_1", voiceRoles: { me: 1, other: 2 } }, "ready") },
    { format: "160x90@25", apply: () => ctx.repos.projects.putMedia(project.id, { ...camera, preparation: undefined, hash: "a".repeat(64), transcriptId: "trs_1", voiceRoles: { me: 1, other: 2 }, path: "alt.mp4" }, "ready") },
    { format: "320x180@25", apply: () => ctx.repos.projects.update(project.id, { settings: { width: 320, height: 180, fps: 25 } }) },
    { format: "320x180@25", apply: () => makeSolidClip(join(mediaDir, "alt.mp4"), "green", 3) },
  ];
  for (const { format, apply } of invalidatingChanges) {
    apply();
    const res = await fetchStill(format, etag);
    expect(res.status).toBe(200);
    const nextEtag = res.headers.get("ETag")!;
    expect(nextEtag).toBeTruthy();
    expect(nextEtag).not.toBe(etag);
    etag = nextEtag;
  }
});

const IDENTITY_CUBE = "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n";
const MODIFIED_CUBE = `TITLE "Warm"\n${IDENTITY_CUBE}`;
const REPLACED_CUBE = `TITLE "Cooler Grade"\n${IDENTITY_CUBE}`;

it.each(["clip", "track"] as const)("invalidates cached timeline stills when a %s style-guide LUT file is modified, replaced, or deleted", async placement => {
  const { ctx } = workspace;
  const mediaDir = ctx.paths.media(project.id);
  mkdirSync(mediaDir, { recursive: true });
  makeSolidClip(join(mediaDir, "camera.mp4"), "red");
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });
  ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4",
    duration: 2, fps: 25, width: 160, height: 90, hasAudio: false, hasAlpha: false,
  }, "ready");

  const rel = "sg_brand/assets/sga_lut/warm.cube";
  const lutDir = join(ctx.paths.styleGuidesLibrary, "sg_brand", "assets", "sga_lut");
  mkdirSync(lutDir, { recursive: true });
  const lutFile = join(lutDir, "warm.cube");
  writeFileSync(lutFile, IDENTITY_CUBE);

  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]);
  const lutEffect = { type: "lut", enabled: true, params: { file: rel } };
  if (placement === "clip") {
    const clip = timeline.tracks[0]!.clips[0]!;
    if (clip.kind !== "media") throw new Error("Expected media clip");
    clip.effects.push(lutEffect);
  } else {
    timeline.tracks[0]!.effects = [lutEffect];
  }
  const lutVersion = storeVersion(ctx, project.id, timeline, { parent: null }).version;
  const auth = { Authorization: `Bearer ${accessToken(ctx)}` };
  const fetchStill = (ifNoneMatch?: string) =>
    workspace.app.request(`/api/projects/${project.id}/versions/${lutVersion}/frame?frame=10&format=160x90@25`, {
      headers: { ...auth, ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}) },
    });

  const warm = await fetchStill();
  expect(warm.status).toBe(200);
  const etag1 = warm.headers.get("ETag")!;
  expect(etag1).toBeTruthy();
  const spawnsAfterWarm = spawnStats.ffmpeg;

  // Unchanged style-guide LUT hits 304 and keeps the same ETag without re-decoding.
  const unchanged = await fetchStill(etag1);
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("ETag")).toBe(etag1);
  expect(spawnStats.ffmpeg).toBe(spawnsAfterWarm);

  // Modifying the style-guide LUT file invalidates the ETag and returns a fresh 200.
  writeFileSync(lutFile, MODIFIED_CUBE);
  const modified = await fetchStill(etag1);
  expect(modified.status).toBe(200);
  const etag2 = modified.headers.get("ETag")!;
  expect(etag2).toBeTruthy();
  expect(etag2).not.toBe(etag1);

  // Replacing the style-guide LUT file invalidates the ETag again and returns 200.
  rmSync(lutFile);
  writeFileSync(lutFile, REPLACED_CUBE);
  const replaced = await fetchStill(etag2);
  expect(replaced.status).toBe(200);
  const etag3 = replaced.headers.get("ETag")!;
  expect(etag3).toBeTruthy();
  expect(etag3).not.toBe(etag2);

  // Deleting the style-guide LUT file must invalidate the cached ETag rather than returning 304.
  rmSync(lutFile);
  const deleted = await fetchStill(etag3);
  expect(deleted.status).not.toBe(304);
  expect(deleted.headers.get("ETag")).not.toBe(etag3);
});

it("invalidates cached timeline stills when a track-level LUT file on a color clip is modified, replaced, or deleted", async () => {
  const { ctx } = workspace;
  const mediaDir = ctx.paths.media(project.id);
  mkdirSync(mediaDir, { recursive: true });
  ctx.repos.projects.update(project.id, { settings: { width: 160, height: 90, fps: 25 } });

  const lutFile = join(mediaDir, "grade.cube");
  writeFileSync(lutFile, IDENTITY_CUBE);

  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.effects = [{ type: "lut", enabled: true, params: { file: "grade.cube" } }];
  timeline.tracks[0]!.clips = [{ id: "card", kind: "color", color: "#cc3322", opacity: 1, timelineIn: 0, timelineOut: 2, enabled: true }];
  const lutVersion = storeVersion(ctx, project.id, timeline, { parent: null }).version;
  const auth = { Authorization: `Bearer ${accessToken(ctx)}` };
  const fetchStill = (ifNoneMatch?: string) =>
    workspace.app.request(`/api/projects/${project.id}/versions/${lutVersion}/frame?frame=10&format=160x90@25`, {
      headers: { ...auth, ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}) },
    });

  const warm = await fetchStill();
  expect(warm.status).toBe(200);
  const etag1 = warm.headers.get("ETag")!;
  expect(etag1).toBeTruthy();
  const spawnsAfterWarm = spawnStats.ffmpeg;

  // Unchanged track-level LUT on a color clip hits 304 without re-decoding.
  const unchanged = await fetchStill(etag1);
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("ETag")).toBe(etag1);
  expect(spawnStats.ffmpeg).toBe(spawnsAfterWarm);

  // Modifying the LUT file invalidates the ETag and returns 200.
  writeFileSync(lutFile, MODIFIED_CUBE);
  const modified = await fetchStill(etag1);
  expect(modified.status).toBe(200);
  const etag2 = modified.headers.get("ETag")!;
  expect(etag2).toBeTruthy();
  expect(etag2).not.toBe(etag1);

  // Replacing the LUT file atomically invalidates the ETag again and returns 200.
  const replacedTmp = join(mediaDir, "grade.cube.tmp");
  writeFileSync(replacedTmp, REPLACED_CUBE);
  renameSync(replacedTmp, lutFile);
  const replaced = await fetchStill(etag2);
  expect(replaced.status).toBe(200);
  const etag3 = replaced.headers.get("ETag")!;
  expect(etag3).toBeTruthy();
  expect(etag3).not.toBe(etag2);

  // Deleting the LUT file invalidates the cached ETag rather than returning 304,
  // and must not collide with an empty-sources (no-LUT / pre-upgrade) ETag.
  rmSync(lutFile);
  const deleted = await fetchStill(etag3);
  expect(deleted.status).not.toBe(304);
  expect(deleted.headers.get("ETag")).not.toBe(etag3);

  const stored = ctx.repos.projects.get(project.id)!;
  const inputs = createHash("sha256")
    .update(JSON.stringify([stored.settings, stored.media.map(({ preparation: _p, ...asset }) => asset)]))
    .digest("hex");
  const noLutEtag = `"${frameKey([project.id, lutVersion, 10, 160, inputs, []], false)}"`;
  const againstNoLut = await fetchStill(noLutEtag);
  expect(againstNoLut.status).not.toBe(304);
  expect(againstNoLut.headers.get("ETag")).not.toBe(noLutEtag);
});
