import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { PlaybackLevels } from "./playbackLevels.js";

const audio = await import("@scarlet/render");
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

let project: Project;
let levels: PlaybackLevels;
let log: ReturnType<typeof vi.fn>;
let measure: ReturnType<typeof vi.spyOn>;
let media: AbortController;
let canStartCache: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  project = { ...createProject("Interview"), media: [{ id: "camera", name: "camera.mov", kind: "video", path: "camera.mov", hash: "first", hasAudio: true }] } as Project;
  log = vi.fn();
  media = new AbortController();
  canStartCache = vi.fn(() => true);
  const ctx = {
    repos: { projects: { get: () => project } },
    paths: { media: () => "/nowhere/media", segments: () => "/nowhere/segments", lutRoots: [] },
    shutdown: new AbortController().signal,
    mediaSignal: () => media.signal,
    renders: { canStartCache },
    track: <T,>(work: Promise<T>) => work,
    log,
  } as unknown as Ctx;
  levels = new PlaybackLevels(ctx);
  vi.spyOn(audio, "loudnessReady").mockResolvedValue(false);
  // A source the decoder can't read: every whole-program mix of it fails the same way.
  measure = vi.spyOn(audio, "resolveLoudness").mockRejectedValue(new Error("Invalid data found when processing input"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("doesn't mix again a level that keeps failing on the same inputs on every check, and tries again later or once they change", async () => {
  const timeline = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), version: "v2" };
  timeline.audioEffects = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
  const check = async (stream?: string) => {
    expect(await levels.temporary(project, timeline, stream)).toBe(true);
    levels.playable(project.id, timeline.version, project.settings);
    await settle();
  };
  await check("one");
  expect(measure).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("background loudness failed"));
  // Each new stream, playback file and cut window used to queue another whole-program mix that failed the same way.
  await check("two");
  await check();
  await check("three");
  expect(measure).toHaveBeenCalledTimes(1);
  // A while later it is tried again, and after another failure it waits longer.
  vi.setSystemTime(Date.now() + 60_001);
  await check("four");
  expect(measure).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 60_001);
  await check("five");
  expect(measure).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 60_000);
  await check("six");
  expect(measure).toHaveBeenCalledTimes(3);
  // A source that changed (relinked, re-encoded) is tried at once.
  project = { ...project, media: project.media.map(asset => ({ ...asset, hash: "second" })) };
  await check("seven");
  expect(measure).toHaveBeenCalledTimes(4);
  // Once it succeeds, a later failure starts the wait afresh.
  measure.mockResolvedValueOnce(timeline);
  project = { ...project, media: project.media.map(asset => ({ ...asset, hash: "third" })) };
  await check("eight");
  expect(measure).toHaveBeenCalledTimes(5);
  await check("nine");
  expect(measure).toHaveBeenCalledTimes(6);
  vi.setSystemTime(Date.now() + 60_001);
  await check("ten");
  expect(measure).toHaveBeenCalledTimes(7);
});

it("plays with temporary levels while memory is low and measures the mix once it recovers", async () => {
  const timeline = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), version: "v2" };
  timeline.audioEffects = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
  levels.pauseForMemory(true);
  expect(await levels.temporary(project, timeline, "first")).toBe(true);
  levels.playable(project.id, timeline.version, project.settings);
  await settle();
  expect(measure).not.toHaveBeenCalled();
  levels.pauseForMemory(false);
  levels.pauseForMemory(false);
  await settle();
  expect(measure).toHaveBeenCalledTimes(1);
});

it("waits for space before starting a whole-program measurement even before the next sample", async () => {
  const timeline = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), version: "v2" };
  timeline.audioEffects = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
  canStartCache.mockReturnValue(false);
  expect(await levels.temporary(project, timeline)).toBe(true);
  levels.playable(project.id, timeline.version, project.settings);
  expect(measure).not.toHaveBeenCalled();
  expect(canStartCache).toHaveBeenCalledWith(project.id);
  canStartCache.mockReturnValue(true);
  levels.pauseForMemory(false);
  await settle();
  expect(measure).toHaveBeenCalledTimes(1);
});

it.each(["disk", "memory", "media paused"])("interrupts the background measurement and respects recovery and cancellation (%s)", async reason => {
  const timeline = { ...timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), version: "v2" };
  timeline.audioEffects = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
  const stopped = Promise.withResolvers<never>();
  measure.mockReturnValueOnce(stopped.promise).mockResolvedValueOnce(timeline);
  expect(await levels.temporary(project, timeline, "first")).toBe(true);
  levels.playable(project.id, timeline.version, project.settings);
  const signal = measure.mock.calls[0]![3].signal as AbortSignal;
  levels.pauseForMemory(true);
  expect(signal.aborted).toBe(false);
  levels.pauseForMemory(reason !== "disk", reason === "disk", reason !== "disk");
  expect(signal.aborted).toBe(true);
  if (reason === "media paused") media.abort();
  // Pressure can clear before the encoder acknowledges the stop.
  if (reason === "disk") levels.pauseForMemory(false);
  expect(measure).toHaveBeenCalledTimes(1);
  stopped.reject(Error("stopped"));
  await settle();
  if (reason !== "disk") expect(measure).toHaveBeenCalledTimes(1);
  levels.pauseForMemory(false);
  levels.pauseForMemory(false);
  await settle();
  expect(measure).toHaveBeenCalledTimes(reason === "media paused" ? 1 : 2);
  expect(log).not.toHaveBeenCalled();
});
