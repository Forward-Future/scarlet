import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as render from "@scarlet/render";
import { ScarletClient } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import { pictureLane } from "../services/pictureWork.js";
import { storeVersion } from "../services/timeline.js";

const shared = vi.hoisted(() => ({ instead: undefined as undefined | ((signal?: AbortSignal) => Promise<Array<Buffer | undefined>>), calls: 0 }));
vi.mock("@scarlet/render", async load => {
  const real = await load<typeof import("@scarlet/render")>();
  return { ...real, renderConsecutiveFramesFFmpeg: (...args: Parameters<typeof real.renderConsecutiveFramesFFmpeg>) => {
    shared.calls++;
    return shared.instead ? shared.instead(args[4]) : real.renderConsecutiveFramesFFmpeg(...args);
  } };
});

let directory: string, made: ReturnType<typeof createApp>, client: ScarletClient, id: string, version: string;
const page = Array.from({ length: 12 }, (_, i) => (6 + i) / 30);
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-page-of-frames-"));
  made = createApp({ dataDir: directory, env: {}, log: () => {} });
  const { ctx, app } = made;
  ({ id } = ctx.repos.projects.insert(createProject("Page", { width: 640, height: 360, fps: 30 })));
  ctx.paths.ensureProject(id);
  const file = join(ctx.paths.media(id), "camera.mp4");
  await render.runCapture(render.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", file]);
  const { previewClock } = await render.probeMedia(file);
  ctx.repos.projects.putMedia(id, { id: "m", kind: "video", name: "camera", path: "camera.mp4", hasAudio: false,
    hasAlpha: false, width: 640, height: 360, duration: 2, fps: 30, previewClock }, "ready");
  const timeline = emptyTimeline(id);
  timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 2, 0)];
  ({ version } = storeVersion(ctx, id, timeline, { parent: null }));
  ctx.repos.projects.initializeHead(id, null, version);
  client = new ScarletClient({ baseUrl: "https://inspection.local", token: accessToken(ctx), fetch: async (input, init) => app.request(input, init) });
});
afterAll(async () => { await made.ctx.close(); await rm(directory, { recursive: true, force: true }); });

const read = (times: number[], options = {}, signal?: AbortSignal) => client.timelinePictures(id, { version, times, width: 320, ...options }, signal);
const count = async (work: () => Promise<unknown>) => { shared.calls = 0; await work(); return shared.calls; };

it("draws a page of frames in a row with one read, as it draws them one by one", async () => {
  const alone = [];
  for (const time of page) alone.push(...(await read([time])).pictures);
  const start = render.spawnStats.ffmpeg, together = await read(page);
  expect(render.spawnStats.ffmpeg - start).toBe(1);
  expect(together.pictures.map(picture => picture.time)).toEqual(page);
  expect(together.pictures.map((picture, i) => picture.jpeg === alone[i]!.jpeg)).toEqual(page.map(() => true));

  // What the shared read leaves out, or all of a page whose read failed, is drawn one by one.
  shared.instead = async () => alone.map((picture, i) => i % 4 ? Buffer.from(picture.jpeg, "base64") : undefined);
  let before = render.spawnStats.ffmpeg;
  expect(await read(page)).toEqual(together);
  expect(render.spawnStats.ffmpeg - before).toBe(3);
  shared.instead = async () => page.map(() => undefined);
  before = render.spawnStats.ffmpeg;
  expect(await read(page)).toEqual(together);
  expect(render.spawnStats.ffmpeg - before).toBe(12);
  shared.instead = undefined;
});

it("shares no read for moments apart, a part of the picture, or Scarlet's own engine", async () => {
  expect(await count(() => read([0.1, 0.5, 0.9, 1.3]))).toBe(0);
  expect(await count(() => read(page.slice(0, 3), { area: [0, 0, 0.5, 0.5] }))).toBe(0);
  const settings = made.ctx.settings();
  const spy = vi.spyOn(made.ctx, "settings").mockReturnValue({ ...settings, render: { ...settings.render, engine: "scarlet", hwaccel: "auto" } });
  try { expect(await count(() => read(page.slice(0, 3)))).toBe(0); }
  finally { spy.mockRestore(); }
});

it("lets the editor's frame in while a page is read, and stops the read when the request is called off", async () => {
  const lane = pictureLane(made.ctx), stop = new AbortController(), gone = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>();
  shared.instead = signal => new Promise((_, reject) => {
    reading.resolve();
    signal!.addEventListener("abort", () => { gone.resolve(); reject(signal!.reason); }, { once: true });
  });
  try {
    const asked = read(page, {}, stop.signal).catch((error: unknown) => error);
    await reading.promise;
    expect(await lane.run(async () => "shown", { priority: true })).toBe("shown");
    stop.abort();
    await gone.promise;
    expect(await asked).toBeInstanceOf(Error);
  } finally { shared.instead = undefined; }
});
