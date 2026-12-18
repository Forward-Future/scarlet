import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { colorFrameJpeg } from "@scarlet/mcp/color-analysis";
import { taskCapabilities, TaskPrompt } from "@scarlet/shared";
import { ClipMask, createProject, emptyTimeline, makeMediaClip, makeTrack, Transform, type Timeline } from "@scarlet/timeline";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import { snapshot } from "../devices/projectSnapshot.js";
import * as machine from "./machine.js";
import { openingPictures } from "./openingPictures.js";
import { pictureLane } from "./pictureWork.js";
import { createSkill, taskSkillContext, updateSkill } from "./skills.js";
import * as sourceColor from "./sourceColor.js";
import { projectBusy } from "./storage.js";
import { hostTaskPrompt } from "./taskPrompts.js";
import { createTask, saveTask } from "./tasks.js";
import { storeVersion } from "./timeline.js";

let ctx: Ctx, dir: string, id: string, cut: Timeline;
const media = { id: "cam", kind: "video" as const, name: "Camera", duration: 12, fps: 24, width: 96, height: 54, path: "cam.mp4" };
const request = () => createTask(ctx, { projectId: id, kind: "edit", agent: "gemini", instruction: "Improve the footage.",
  context: {}, createdBy: { type: "human", name: "Editor" } });

beforeEach(async () => {
  // These fixtures expect background decoding to be admitted, regardless of host memory pressure.
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 1, burst: 0, lowMemory: false });
  dir = await mkdtemp(join(tmpdir(), "scarlet-opening-"));
  ({ ctx } = createApp({ dataDir: dir, env: {}, log() {} }));
  id = ctx.repos.projects.insert(createProject("Opening")).id;
  ctx.paths.ensureProject(id);
  await writeFile(join(ctx.paths.media(id), media.path), "camera");
  ctx.repos.projects.putMedia(id, media, "ready");
  const jpeg = colorFrameJpeg({ width: 96, height: 54, rgb: new Uint8Array(96 * 54 * 3).fill(100) });
  vi.spyOn(ctx.render, "extractFrame").mockResolvedValue(Buffer.from(jpeg, "base64"));
  await sourceColor.prepareSourceColor(ctx, id, media);
  cut = emptyTimeline(id);
  // Samples at source seconds 2, 6 and 10. Only 6 survives, at 1.5 in the cut.
  cut.tracks[0]!.clips = [makeMediaClip(media.id, 3, 9, 0, { speed: 2 })];
  const { version } = storeVersion(ctx, id, cut, { parent: null });
  ctx.repos.projects.initializeHead(id, null, version);
  // Exercise real disk and sheet reads without racing the optional first-message deadline.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await ctx.close();
  await rm(dir, { recursive: true, force: true });
});

it("sends only the surviving source moment and measurements with the first turn, outside the stable prefix", async () => {
  const task = request();
  const prompt = TaskPrompt.parse(await hostTaskPrompt(ctx, task));
  expect(prompt.promptJpeg).toMatch(/^\/9j\//);
  expect(prompt.instruction).toContain('[1.5,"cam",6,');
  expect(prompt.instruction).not.toContain('"cam",2,');
  expect(prompt.instruction).toContain("## color-match (full skill");
  expect(prompt.instruction).toContain("No project or library Style is active.");
  expect(prompt.instruction).toContain("previewId");
  expect(prompt.instruction).toContain(task.instruction);
  expect(prompt.systemPrompt).not.toContain("Opening picture sheet");
  expect(ctx.render.extractFrame).toHaveBeenCalledTimes(3);
  const text = await hostTaskPrompt(ctx, { ...task, inputModalities: ["text"] });
  expect(text.promptJpeg).toBeUndefined();
  expect(text.instruction).toContain('[1.5,"cam",6,');
  expect(text.instruction).not.toContain("Picture tool arguments");
});

it("continues with the ordinary prompt when the opening pictures miss their deadline", async () => {
  const task = request();
  vi.spyOn(sourceColor, "readSourceColor").mockReturnValue(new Promise(() => {}));
  const timers = vi.spyOn(globalThis, "setTimeout");
  const pending = hostTaskPrompt(ctx, task);
  await vi.waitFor(() => expect(timers).toHaveBeenCalledWith(expect.any(Function), 650));
  await vi.advanceTimersByTimeAsync(650);
  const prompt = await pending;
  expect(prompt.promptJpeg).toBeUndefined();
  expect(prompt.instruction).toContain(task.instruction);
  expect(prompt.instruction).not.toContain("Opening picture sheet");
});

it("keeps no backup, move or cleanup waiting for colors an older recording's first request started reading while memory is low", async () => {
  await rm(sourceColor.sourceColorPath(ctx, id, media.id));
  ctx.repos.settings.update({ learningChecks: false });
  const lane = pictureLane(ctx);
  const capacity = { concurrency: 1, burst: 0, lowMemory: false };
  const limits = vi.mocked(machine.effectiveRenderLimits);
  limits.mockReturnValue({ ...capacity, lowMemory: true });
  try {
    const task = request();
    expect((await hostTaskPrompt(ctx, task)).promptJpeg).toBeUndefined();
    await vi.waitFor(() => expect(lane.queued).toBe(1), { timeout: 10_000 });
    expect(projectBusy(ctx, id)).toBe(true); // The request itself is still in line.
    saveTask(ctx, { ...task, state: "done" });
    await expect(snapshot(ctx, id, "backup")).resolves.toBeDefined();
    expect(projectBusy(ctx, id)).toBe(false);
  } finally {
    limits.mockReturnValue(capacity);
    lane.memoryChanged(capacity);
  }
});

it("leaves narrow tasks, reviews, disabled guides and masked, cropped, hidden or covered footage alone", async () => {
  const task = request();
  const project = ctx.repos.projects.get(id)!;
  const { lookGuides } = taskSkillContext(ctx, task);
  const images = () => openingPictures(ctx, project, cut, task, lookGuides, false, taskCapabilities(task));
  expect(await images()).toBeDefined();
  for (const context of [{ time: 0 }, { changeId: "one" }, { evidenceOnly: true }, { markedRange: { start: 0, end: 1 } },
    { mediaId: "cam" }, { layers: ["sound" as const] }, { dialogueOperation: "first-cut" as const }]) {
    expect((await hostTaskPrompt(ctx, { ...task, context })).promptJpeg).toBeUndefined();
  }
  expect(await openingPictures(ctx, project, cut, task, [], false, taskCapabilities(task))).toBeUndefined();
  const track = cut.tracks[0]!;
  track.hidden = true;
  expect(await images()).toBeUndefined();
  track.hidden = false;
  const overlay = makeTrack("video", "Cover");
  overlay.clips.push(makeMediaClip(media.id, 0, 1, 1));
  cut.tracks.push(overlay);
  expect(await images()).toBeUndefined();
  cut.tracks.pop();
  for (const transform of [{ cropLeft: .25 }, { scale: 2 }, { flipX: true }]) {
    track.clips = [makeMediaClip(media.id, 3, 9, 0, { transform: Transform.parse(transform) })];
    expect(await images()).toBeUndefined();
  }
  track.clips = [makeMediaClip(media.id, 3, 9, 0, { mask: ClipMask.parse({ shape: "rect", width: .2 }) })];
  expect(await images()).toBeUndefined();
  track.clips = [makeMediaClip(media.id, 3, 9, 0, { opacity: 0 })];
  expect(await images()).toBeUndefined();
});

it.each(["clip", "track"])("skips converted source pictures when the %s bypasses Log conversion", async level => {
  const camera = { ...media, color: { log: "S-Log3", gamut: "S-Gamut3.Cine" } };
  ctx.repos.projects.putMedia(id, camera, "ready");
  await sourceColor.prepareSourceColor(ctx, id, camera);
  const project = ctx.repos.projects.get(id)!;
  const task = request();
  const { lookGuides } = taskSkillContext(ctx, task);
  const images = () => openingPictures(ctx, project, cut, task, lookGuides, false, taskCapabilities(task));
  const track = cut.tracks[0]!;
  const clip = makeMediaClip(media.id, 3, 9, 0);
  track.clips = [clip];
  const target = level === "clip" ? clip : track;
  target.effects = [{ type: "grade", enabled: false, params: { exposure: 1 } }];
  expect((await images())?.promptJpeg).toBeDefined();
  target.effects = [{ type: "fromLog", enabled: false, params: {} }];
  expect(await images()).toBeUndefined();
});

it("uses the guide's declared kind of work, regardless of its name or origin", async () => {
  const task = request();
  const guide = createSkill(ctx, null, { name: "custom-studio", content: "---\nruns: look\n---\nKeep the tungsten light warm." });
  const other = createSkill(ctx, null, { name: "different-work", content: "Mix the levels." });
  task.context.skillIds = [other.id];
  expect((await hostTaskPrompt(ctx, task)).promptJpeg).toBeUndefined();
  task.context.skillIds = [guide.id];
  const prompt = await hostTaskPrompt(ctx, task);
  expect(prompt.promptJpeg).toBeDefined();
  expect((prompt.systemPrompt + prompt.instruction).match(/Keep the tungsten light warm/g)).toHaveLength(1);
  updateSkill(ctx, null, guide, { name: "renamed-studio" });
  expect((await hostTaskPrompt(ctx, task)).promptJpeg).toBeDefined();
});
