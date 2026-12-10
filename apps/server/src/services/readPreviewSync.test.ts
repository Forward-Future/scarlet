import { beforeEach, expect, it, vi } from "vitest";
import type { Ctx } from "../context.js";
import type { VideoMedia } from "./pictureReading.js";
import { readPreviewSync } from "./readPreviewSync.js";

const mock = vi.hoisted(() => ({ frames: vi.fn(), compare: vi.fn(), stamps: new Map<string, number>() }));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return { ...fs, stat: async (...args: Parameters<typeof fs.stat>) => {
    const stamp = mock.stamps.get(String(args[0]));
    return stamp === undefined ? fs.stat(...args) : { dev: 1, ino: stamp, size: 1024, mtimeMs: stamp, ctimeMs: stamp, isFile: () => true };
  } };
});
vi.mock("@scarlet/render", async real => ({
  ...await real<object>(), resolveMediaFileAsync: async (_dir: string, media: VideoMedia) => media.path, screenFrames: mock.frames,
}));
vi.mock("./previewSync.js", async real => ({ ...await real<object>(), matchPreview: mock.compare }));
vi.mock("./pictureWork.js", () => ({
  pictureDecoder: async () => undefined,
  pictureLane: () => ({ run: (read: () => Promise<number>) => read() }),
}));

const project = new AbortController();
const video = (id: string, duration: number): VideoMedia => ({
  id, projectId: "project", name: id, path: id + ".mp4", hash: id, kind: "video", duration, width: 1920, height: 1080,
});
const camera = video("camera", 60), screen = video("screen", 58);
const signal = new AbortController().signal;
const context = () => ({
  projectSignal: () => project.signal, paths: { media: () => "media" }, settings: () => ({ render: { hwaccel: "none" } }),
}) as unknown as Ctx;

beforeEach(() => {
  mock.stamps.set("camera.mp4", 1).set("screen.mp4", 2);
  mock.frames.mockReset().mockResolvedValue(45);
  mock.compare.mockReset().mockReturnValue(null);
});

it("samples separate ends on each source clock, and caches only for the same ordered source pair", async () => {
  const ctx = context();
  const vote = { support: 12, uncertainty: .1, offset: 2 };
  mock.compare.mockReturnValueOnce({ ...vote, screenAt: 1 }).mockReturnValueOnce({ ...vote, screenAt: 56 });
  const sync = await readPreviewSync(ctx, camera, screen, signal);
  expect(sync).toMatchObject({ offset: 2, matchedWindows: 2 });
  expect(mock.frames.mock.calls.map(([file, range, options]) => [file, range.start, range.end, options.width])).toEqual([
    ["camera.mp4", 0, 10, 160], ["screen.mp4", 0, 3, 320],
    ["camera.mp4", 50, 60, 160], ["screen.mp4", 55, 58, 320],
  ]);
  expect(await readPreviewSync(ctx, camera, screen, signal)).toEqual(sync);
  expect(mock.frames).toHaveBeenCalledTimes(4);
  expect(await readPreviewSync(ctx, camera, { ...screen, hash: "replaced" }, signal)).toBeNull();
  expect(mock.frames).toHaveBeenCalledTimes(6);
  expect(await readPreviewSync(ctx, screen, camera, signal)).toBeNull();
  expect(mock.frames).toHaveBeenCalledTimes(8);
});

function linkedVideo(media: VideoMedia, stamp: number): VideoMedia {
  return { ...media, storage: "linked", fingerprintStamp: { size: 1024, mtimeMs: stamp, ctimeMs: stamp } };
}

function suggest(offset: number) {
  mock.compare.mockImplementation((_: unknown, window: { start: number }) =>
    ({ offset, screenAt: window.start + 1, support: 12, uncertainty: .1 }));
}

it("remeasures a linked screen replaced at the same path with the same imported hash and size", async () => {
  const ctx = context(), linked = linkedVideo(screen, 2);
  suggest(2);
  expect(await readPreviewSync(ctx, camera, linked, signal)).toMatchObject({ offset: 2 });
  mock.stamps.set("screen.mp4", 3);
  suggest(-1);
  expect(await readPreviewSync(ctx, camera, linkedVideo(screen, 3), signal)).toMatchObject({ offset: -1 });
});

it("discards a linked camera replaced during decoding without caching a result for either file", async () => {
  const ctx = context(), linked = linkedVideo(camera, 1);
  suggest(2);
  mock.frames.mockImplementationOnce(async () => {
    mock.stamps.set("camera.mp4", 3);
    return 45;
  });
  expect(await readPreviewSync(ctx, linked, screen, signal)).toBeNull();
  suggest(-1);
  expect(await readPreviewSync(ctx, linkedVideo(camera, 3), screen, signal)).toMatchObject({ offset: -1 });
  mock.stamps.set("camera.mp4", 1);
  suggest(.5);
  expect(await readPreviewSync(ctx, linked, screen, signal)).toMatchObject({ offset: .5 });
});

it("declines a linked recording whose current file no longer matches its imported audio information", async () => {
  const linked = linkedVideo({ ...screen, hasAudio: false }, 1);
  suggest(2);
  expect(await readPreviewSync(context(), camera, linked, signal)).toBeNull();
  expect(await readPreviewSync(context(), camera, { ...linked, fingerprintStamp: undefined }, signal)).toBeNull();
  expect(mock.frames).not.toHaveBeenCalled();
});

it("skips short sources and abandoned requests, and retries an interrupted decode", async () => {
  const ctx = context();
  expect(await readPreviewSync(ctx, camera, video("tiny", 3), signal)).toBeNull();
  await expect(readPreviewSync(ctx, camera, screen, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(mock.frames).not.toHaveBeenCalled();
  mock.frames.mockRejectedValueOnce(new Error("interrupted"));
  await expect(readPreviewSync(ctx, camera, screen, signal)).rejects.toThrow("interrupted");
  expect(await readPreviewSync(ctx, camera, screen, signal)).toBeNull();
  expect(mock.frames).toHaveBeenCalledTimes(3);
});
