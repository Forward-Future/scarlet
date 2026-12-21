import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { parseEbur128 } from "../render/loudness.js";

// A reading of the picture does what the test says, or reads as usual when it says nothing.
const picture = vi.hoisted(() => ({ next: undefined as undefined | ((signal?: AbortSignal) => Promise<unknown>) }));
vi.mock("../services/screenText.js", async real => {
  const actual = await real<typeof import("../services/screenText.js")>();
  return { ...actual, screenText: (...args: Parameters<typeof actual.screenText>) => {
    const next = picture.next;
    picture.next = undefined;
    return next ? next(args[3]?.signal) : actual.screenText(...args);
  } };
});

const summary = (integrated: string, range: string, peak: string) => `[Parsed_ebur128_0 @ 0x600001] t: 2.9  TARGET:-23 LUFS    M: -18.1 S: -18.2     I: -99.0 LUFS       LRA:  88.0 LU
[Parsed_ebur128_0 @ 0x600001] Summary:

  Integrated loudness:
    I:         ${integrated} LUFS
    Threshold: -28.2 LUFS

  Loudness range:
    LRA:         ${range} LU
    Threshold: -38.2 LUFS
    LRA low:   -18.3 LUFS
    LRA high:  -18.1 LUFS

  True peak:
    Peak:       ${peak} dBFS
`;

it("reads loudness from ffmpeg's summary, not from the running figures before it", () => {
  expect(parseEbur128(summary("-18.2", "0.3", "-12.0"))).toEqual({ integratedLufs: -18.2, loudnessRangeLu: 0.3, truePeakDbtp: -12 });
  expect(parseEbur128(summary("-5.0", "12.5", "0.4"))).toEqual({ integratedLufs: -5, loudnessRangeLu: 12.5, truePeakDbtp: 0.4 });
});

it("reads silence, which ffmpeg writes as -inf, as no value", () => {
  expect(parseEbur128(summary("-inf", "0.0", "-inf"))).toEqual({ integratedLufs: null, loudnessRangeLu: 0, truePeakDbtp: null });
  // Whatever isn't a summary has no values to give.
  expect(parseEbur128("Output file is empty, nothing was encoded")).toEqual({ integratedLufs: null, loudnessRangeLu: null, truePeakDbtp: null });
  expect(parseEbur128("")).toEqual({ integratedLufs: null, loudnessRangeLu: null, truePeakDbtp: null });
});

let directory: string;
let workspace: ScarletApp;
let projectId: string;
beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-perception-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  const { ctx } = workspace;
  projectId = ctx.repos.projects.insert(createProject("Levels")).id;
  ctx.paths.ensureProject(projectId);
  // Four seconds: a tone at about a tenth of full scale, then silence from two seconds on.
  await ffmpeg(["-f", "lavfi", "-i", "aevalsrc=0.1*sin(2*PI*440*t)*lt(t\\,2):d=4:s=48000", "-c:a", "pcm_s16le", "-y", join(ctx.paths.media(projectId), "voice.wav")]);
  ctx.repos.projects.putMedia(projectId, { id: "voice", name: "Voice", path: "voice.wav", kind: "audio", duration: 4 }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "screen", name: "Screen", path: "screen.mov", kind: "video", duration: 4, hasAudio: false }, "ready");
});
afterAll(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});
async function loudness(query = "", media = "voice", project = projectId) {
  const res = await workspace.app.request(`/api/projects/${project}/media/${media}/loudness${query}`, { headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}` } });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

it("measures a recording's loudness, whole or over a range of it", async () => {
  const whole = await loudness();
  expect(whole.status).toBe(200);
  expect(Object.keys(whole.body).sort()).toEqual(["integratedLufs", "loudnessRangeLu", "mediaId", "truePeakDbtp"]);
  // A sine at 0.1 of full scale peaks at -20 dBFS and sits a little under -20 LUFS.
  expect(whole.body.truePeakDbtp).toBeCloseTo(-20, 0);
  expect(whole.body.integratedLufs).toBeGreaterThan(-26);
  expect(whole.body.integratedLufs).toBeLessThan(-19);
  const tone = await loudness("?from=0.5&to=1.5");
  expect(tone.body).toMatchObject({ mediaId: "voice", from: 0.5, to: 1.5 });
  expect(tone.body.truePeakDbtp).toBeCloseTo(-20, 0);
  // The silent half has no peak, and sits at the bottom of the scale.
  const silent = (await loudness("?from=2.5&to=3.5")).body;
  expect(silent).toMatchObject({ mediaId: "voice", from: 2.5, to: 3.5, truePeakDbtp: null });
  expect(silent.integratedLufs).toBeLessThanOrEqual(-70);
  // A start too small to write as a decimal is the start of the file.
  expect((await loudness("?from=1e-9&to=1.5")).body.truePeakDbtp).toBeCloseTo(-20, 0);
  // A range someone asked for is measured while the project's media work is paused: a running edit asks for these,
  // and pausing the caching doesn't stop it.
  workspace.ctx.repos.projects.update(projectId, { mediaPaused: true });
  try {
    expect(await loudness("?from=0.25&to=1.25")).toMatchObject({ status: 200, body: { mediaId: "voice", from: 0.25, to: 1.25 } });
  } finally { workspace.ctx.repos.projects.update(projectId, { mediaPaused: false }); }
});

it("refuses a range that isn't one, and a source with no sound", async () => {
  const refused = async (query: string, media?: string) => { const { status, body } = await loudness(query, media); return [status, body.error.code]; };
  expect(await refused("?from=-1")).toEqual([400, "bad_range"]);
  expect(await refused("?from=2&to=2")).toEqual([400, "bad_range"]);
  expect(await refused("?from=2&to=1")).toEqual([400, "bad_range"]);
  expect(await refused("?from=soon")).toEqual([400, "bad_param"]);
  // Past the recording's end FFmpeg hears nothing, and writes a summary of -70 LUFS with a peak at full scale.
  expect(await refused("?from=5&to=6")).toEqual([400, "bad_range"]);
  expect(await refused("?from=4")).toEqual([400, "bad_range"]);
  expect(await refused("?to=-1")).toEqual([400, "bad_range"]);
  expect(await refused("?to=0")).toEqual([400, "bad_range"]);
  expect(await refused("", "screen")).toEqual([400, "no_audio"]);
  expect(await refused("", "nothing")).toEqual([404, "not_found"]);
  expect((await loudness("", "voice", "prj_other")).status).toBe(404);
});

it("reads the beats of a click track made by FFmpeg, bars and all, and keeps the reading", async () => {
  const { ctx } = workspace;
  // 20 s at 120 BPM in four, from 0.25 s: a low kick on each bar's first beat, a high tick on the others, as AAC in an
  // .m4a, the kind of file a music bed comes as.
  const beat = "mod(t-0.25\\,0.5)", bar = "mod(t-0.25\\,2)";
  const kick = `0.8*sin(2*PI*60*${bar})*exp(-${bar}/0.08)*lt(${bar}\\,0.3)`;
  const tick = `0.4*sin(2*PI*2000*${beat})*exp(-${beat}/0.01)*lt(${beat}\\,0.1)*gte(${bar}\\,0.4)`;
  await ffmpeg(["-f", "lavfi", "-i", `aevalsrc=gte(t\\,0.25)*(${kick}+${tick}):d=20:s=44100`, "-c:a", "aac", "-b:a", "192k", "-y",
    join(ctx.paths.media(projectId), "bed.m4a")]);
  ctx.repos.projects.putMedia(projectId, { id: "bed", name: "Bed", path: "bed.m4a", kind: "audio", duration: 20 }, "ready");
  const read = async (query = "") => {
    const res = await workspace.app.request(`/api/projects/${projectId}/media/bed/music-beats${query}`, { headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}` } });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const { status, body } = await read();
  expect(status).toBe(200);
  expect(body).toMatchObject({ mediaId: "bed", from: 0, tempo: { bpm: expect.closeTo(120, 0) }, meter: { beatsPerBar: 4 } });
  const truth = Array.from({ length: 39 }, (_, k) => 0.25 + k * 0.5);
  const off = (found: number[], times: number[]) => Math.max(...times.map(t => Math.min(...found.map(f => Math.abs(f - t)))));
  // AAC starts its sound a little late and smears a click: still within a frame at 30 fps.
  expect(off(body.beats, truth.slice(1, -1))).toBeLessThan(1 / 30);
  expect(off(body.downbeats, truth.filter((_, k) => k % 4 === 0).slice(1, -1))).toBeLessThan(1 / 30);
  // A stretch is read on its own; out of range and too long are refused.
  expect((await read("?from=4&to=14")).body).toMatchObject({ from: 4, to: expect.closeTo(14, 1) });
  expect((await read("?from=30")).status).toBe(400);
  expect((await read("", )).body).toEqual(body);
  expect((await workspace.app.request(`/api/projects/${projectId}/media/screen/music-beats`, { headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}` } })).status).toBe(400);
});

it("answers a reading of the picture for what went wrong: the caller's mistake, a recording not ready, or the engine's fault", async () => {
  const { ctx } = workspace;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(ctx.paths.media(projectId), "clip.mp4"), "");
  ctx.repos.projects.putMedia(projectId, { id: "clip", name: "Clip", path: "clip.mp4", kind: "video", duration: 4 }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "fresh", name: "Fresh", path: "clip.mp4", kind: "video" }, "ready");
  const ask = async (route: string, media: string, query = "", signal?: AbortSignal) => {
    const res = await workspace.app.request(`/api/projects/${projectId}/media/${media}/${route}${query}`,
      { headers: { Authorization: `Bearer ${accessToken(ctx)}` }, signal });
    return { status: res.status, code: res.status === 499 ? undefined : ((await res.json()) as any).error?.code };
  };
  for (const route of ["screen-text", "faces"]) {
    expect(await ask(route, "clip", "?from=5")).toEqual({ status: 400, code: "bad_range" });
    expect(await ask(route, "clip", "?from=2&to=1")).toEqual({ status: 400, code: "bad_range" });
    expect(await ask(route, "voice")).toEqual({ status: 400, code: "no_picture" });
    expect(await ask(route, "fresh")).toEqual({ status: 409, code: "not_ready" });
    // The screen recording's file was never there.
    expect(await ask(route, "screen")).toEqual({ status: 404, code: "not_found" });
  }
  picture.next = async () => { throw new Error("the model wouldn't load"); };
  expect(await ask("screen-text", "clip")).toEqual({ status: 500, code: "internal_error" });
  // The caller goes away once the reading is under way.
  const gone = new AbortController();
  picture.next = signal => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    gone.abort();
  });
  expect((await ask("screen-text", "clip", "", gone.signal)).status).toBe(499);
});

it("says what it can't read when it is sent something that isn't a picture", async () => {
  const ask = async (body?: FormData, project = projectId) => {
    const res = await workspace.app.request(`/api/projects/${project}/picture-text`, { method: "POST", body, headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}` } });
    return { status: res.status, code: ((await res.json()) as any).error?.code };
  };
  const file = (data: string) => { const form = new FormData(); form.append("file", new Blob([data]), "page.png"); return form; };
  expect(await ask(file("not a picture"))).toEqual({ status: 400, code: "not_a_picture" });
  expect(await ask(file(""))).toEqual({ status: 400, code: "missing_file" });
  expect(await ask(file("not a picture"), "prj_none")).toMatchObject({ status: 404 });
});
