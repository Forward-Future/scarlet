import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { COLOR_READ, type CaptionFonts } from "@scarlet/render";
import type { Render } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import * as renderKeys from "./renderKeys.js";
import { computeRenderContentKey, projectCaptionFonts, type RenderInput, type RenderVersion } from "./renderKeys.js";
import { storeVersion } from "./timeline.js";

let app: ScarletApp | undefined;
let dir: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (app) await app.ctx.close();
  app = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function setupCaptionedProject() {
  dir = mkdtempSync(join(tmpdir(), "scarlet-render-keys-"));
  app = createApp({
    dataDir: dir,
    skillsSeedDir: join(dir, "empty-seed"),
    env: { SCARLET_CHROME: "" },
    render: scarletRenderAdapter,
  });
  const { ctx } = app;
  const project = ctx.repos.projects.insert(createProject("KeyMemo"));
  ctx.repos.projects.putMedia(project.id, {
    id: "cam", kind: "video", name: "Cam", path: "cam.mp4", duration: 10, hasAudio: true, color: { read: COLOR_READ },
  }, "ready");
  const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 5 }]);
  timeline.tracks.push({
    id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false,
    captionStyle: { fontFamily: "BrandKeyFace", fontWeight: "bold" },
    clips: [{ id: "c1", kind: "caption", enabled: true, timelineIn: 0, timelineOut: 2, text: "Hello", words: [] }],
  });
  const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
  const saved = ctx.repos.projects.get(project.id)!;
  const fontFolder = join(ctx.paths.styleGuidesLibrary, "sg_1", "assets", "sga_1");
  mkdirSync(fontFolder, { recursive: true });
  writeFileSync(join(fontFolder, "BrandKeyFace-Bold.woff2"), "woff2");
  return { ctx, project: saved, version, fontFolder };
}

it("forwards passed fonts through computeRenderContentKey export->full recursion with identical output", () => {
  const { ctx, project, version } = setupCaptionedProject();
  const versions = new Map<string, RenderVersion>();
  const input: RenderInput = { projectId: project.id, version, kind: "export", quality: "delivery", range: null };

  const expected = computeRenderContentKey(ctx, versions, project, input);
  expect(expected).toBeTruthy();

  const inner = projectCaptionFonts(ctx, project);
  const fontsSpy = vi.fn<CaptionFonts>((...args) => inner(...args));
  const createSpy = vi.spyOn(renderKeys, "projectCaptionFonts");

  const actual = computeRenderContentKey(ctx, versions, project, input, undefined, undefined, false, undefined, undefined, fontsSpy);
  expect(actual).toBe(expected);
  expect(fontsSpy).toHaveBeenCalledTimes(1);
  expect(createSpy).not.toHaveBeenCalled();

  // Reusing the same CaptionFonts across priorRevision checks does not re-walk styleGuidesLibrary.
  const readdir = vi.spyOn(fs, "readdirSync");
  const sgReads = () => readdir.mock.calls.filter(([p]) => String(p).startsWith(ctx.paths.styleGuidesLibrary)).length;
  const beforeKey = computeRenderContentKey(ctx, versions, project, input, undefined, undefined, false, undefined, "before-section-color");
  readdir.mockClear();
  const beforeKeyShared = computeRenderContentKey(ctx, versions, project, input, undefined, undefined, false, undefined, "before-section-color", fontsSpy);
  expect(beforeKeyShared).toBe(beforeKey);
  expect(sgReads()).toBe(0);
});

it("reuses one projectCaptionFonts per assertQueuedSourceUnchanged call without caching across calls", () => {
  const { ctx, project, version, fontFolder } = setupCaptionedProject();
  const input: RenderInput = { projectId: project.id, version, kind: "export", quality: "delivery", range: null };
  const currentKey = computeRenderContentKey(ctx, new Map(), project, input)!;
  const render = {
    id: "rnd_1",
    projectId: project.id,
    version,
    key: "k-mix6",
    kind: "export",
    quality: "delivery",
    range: null,
    state: "queued",
    progress: 0,
    createdAt: new Date().toISOString(),
    previewContentKey: "export-v1-stale",
  } as unknown as Render;
  // Also exercise the non-mix6 20+ priorRevision scan path.
  const fullRender = { ...render, key: "k-current" } as Render;

  const assertFn = (ctx.renders as unknown as {
    assertQueuedSourceUnchanged(r: Render, p: Project, currentKey?: string): void;
  }).assertQueuedSourceUnchanged.bind(ctx.renders);

  const createSpy = vi.spyOn(renderKeys, "projectCaptionFonts");
  const readdir = vi.spyOn(fs, "readdirSync");
  const sgReads = () => readdir.mock.calls.filter(([p]) => String(p).startsWith(ctx.paths.styleGuidesLibrary)).length;

  expect(() => assertFn(fullRender, project, currentKey)).toThrow(/source changed/i);
  expect(createSpy).toHaveBeenCalledTimes(1);
  // styleGuidesLibrary has 4 dirs (root, sg_1, assets, sga_1); walked once instead of 25+ times.
  expect(sgReads()).toBe(4);

  // A second call creates a fresh instance and immediately sees a newly added/updated font.
  readdir.mockClear();
  writeFileSync(join(fontFolder, "BrandKeyFace-Bold.woff2"), "updated-woff2-bytes");
  expect(() => assertFn({ ...fullRender, previewContentKey: currentKey }, project)).toThrow(/source changed/i);
  expect(createSpy).toHaveBeenCalledTimes(2);
  expect(sgReads()).toBe(4);
  const updatedKey = computeRenderContentKey(ctx, new Map(), project, input)!;
  expect(updatedKey).not.toBe(currentKey);
  expect(() => assertFn({ ...fullRender, previewContentKey: updatedKey }, project)).not.toThrow();
});
