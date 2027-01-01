// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StyleGuideColorAdjustments, type StyleGuideGraphic, type StyleGuideRecord, type StyleGuideTransition } from "@scarlet/shared";
import { api } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { ColorLookPreview } from "./ColorLookPreview";
import { GraphicPreview } from "./GraphicPreview";
import { PreviewBackdropBar } from "./PreviewBackdropBar";
import { PreviewBackdropMedia } from "./PreviewBackdropMedia";
import { StyleStage } from "./StyleStage";
import { TransitionPreview } from "./TransitionPreview";
import type { StyleSoundPlayer } from "./stageAudio";

let root: Root;
let container: HTMLDivElement;
const now = "2026-12-02T12:00:00.000Z";

const lowerThird: StyleGuideGraphic = {
  id: "gfx_lt",
  name: "Lower third",
  kind: "graphic",
  html: "<p>Name</p>",
  editableText: true,
  duration: 4,
  width: 1920,
  height: 1080,
  hasAlpha: true,
  usageRule: "Introduce speakers",
};

const push: StyleGuideTransition = {
  id: "tr_push",
  name: "Smooth push",
  type: "push",
  duration: 0.45,
  direction: "left",
  usageRule: "Between sections",
  isDefault: true,
};

const baseGuide: StyleGuideRecord = {
  id: "sg_brand",
  name: "studio-editorial",
  description: "Clean editorial look",
  instructions: "",
  isDefault: false,
  assets: [],
  transitions: [push],
  graphics: [lowerThird],
  sounds: [],
  colorLook: {
    name: "Warm studio",
    notes: "Subtle warmth",
    adjustments: StyleGuideColorAdjustments.parse({ warmth: 0.3 }),
  },
  createdAt: now,
  updatedAt: now,
};

const guideWithVideoBackdrop: StyleGuideRecord = {
  ...baseGuide,
  previewBackdrop: {
    kind: "video",
    name: "Scott Kelly.mp4",
    width: 1280,
    height: 720,
    duration: 10,
    sourceProjectId: "prj_1",
    sourceProjectName: "Scott Kelly Interview",
    sourceMediaId: "med_1",
    sourceTime: 8,
    updatedAt: now,
  },
};

const guideWithImageBackdrop: StyleGuideRecord = {
  ...baseGuide,
  previewBackdrop: {
    kind: "image",
    name: "studio-frame.jpg",
    width: 1280,
    height: 720,
    updatedAt: now,
  },
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("renders default studio silhouette, looping muted video, or still image based on previewBackdrop and reduced motion", async () => {
  await act(async () => root.render(<PreviewBackdropMedia guide={baseGuide} />));
  expect(container.querySelector(".sg-ab-scene-a")).not.toBeNull();
  expect(container.querySelector("video.sg-backdrop-media")).toBeNull();

  await act(async () => root.render(<PreviewBackdropMedia guide={guideWithVideoBackdrop} />));
  const video = container.querySelector<HTMLVideoElement>("video.sg-backdrop-media")!;
  expect(video).not.toBeNull();
  expect(video.muted).toBe(true);
  expect(video.loop).toBe(true);
  expect(video.getAttribute("src")).toContain("/preview-backdrop");
  expect(video.getAttribute("src")).toContain("variant=video");
  expect(video.getAttribute("poster")).toContain("variant=poster");

  // Video error falls back cleanly to the poster image.
  await act(async () => { video.dispatchEvent(new Event("error")); });
  expect(container.querySelector("video.sg-backdrop-media")).toBeNull();
  expect(container.querySelector<HTMLImageElement>("img.sg-backdrop-media")?.getAttribute("src")).toContain("variant=poster");

  // Still image backdrop renders an image directly.
  await act(async () => root.render(<PreviewBackdropMedia guide={guideWithImageBackdrop} />));
  expect(container.querySelector("video.sg-backdrop-media")).toBeNull();
  expect(container.querySelector<HTMLImageElement>("img.sg-backdrop-media")?.getAttribute("src")).toContain("variant=poster");

  // Reduced motion renders the poster instead of autoplaying video.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
  await act(async () => root.render(<PreviewBackdropMedia guide={guideWithVideoBackdrop} />));
  expect(container.querySelector("video.sg-backdrop-media")).toBeNull();
  expect(container.querySelector("img.sg-backdrop-media")).not.toBeNull();
});

it("shows custom preview footage behind transparent graphics and in TransitionPreview Clip A", async () => {
  await act(async () => root.render(<GraphicPreview guide={guideWithVideoBackdrop} graphic={lowerThird} onEnded={() => {}} />));
  expect(container.querySelector(".sg-graphic-stage video.sg-backdrop-media")).not.toBeNull();
  expect(container.querySelector(".sg-graphic-stage .sg-ab-scene-a")).toBeNull();

  await act(async () => root.render(<TransitionPreview transition={push} phase={0.3} guide={guideWithVideoBackdrop} />));
  const clipA = container.querySelector(".sg-ab-clip.is-a")!;
  expect(clipA.querySelector("video.sg-backdrop-media")).not.toBeNull();
  expect(clipA.querySelector(".sg-ab-tag")!.textContent).toBe("Clip A · Scott Kelly.mp4");
});

it("draws a custom backdrop image onto ColorLookPreview canvases when loaded", async () => {
  const drawImage = vi.fn();
  const SOURCE = [120, 100, 90, 255, 80, 90, 100, 255, 200, 180, 160, 255, 40, 40, 40, 255];
  const putImageData = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
    fillStyle: "",
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    fillRect() {},
    save() {},
    restore() {},
    beginPath() {},
    ellipse() {},
    fill() {},
    drawImage,
    getImageData: () => new ImageData(new Uint8ClampedArray(SOURCE), 2, 2),
    putImageData,
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext);

  const fetchMock = vi.fn(async () => new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview-frame");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  let createdImg: HTMLImageElement | undefined;
  const OrigImage = window.Image;
  vi.stubGlobal("Image", class MockImage extends OrigImage {
    constructor() {
      super();
      createdImg = this;
      Object.defineProperty(this, "naturalWidth", { value: 1280, configurable: true });
      Object.defineProperty(this, "naturalHeight", { value: 720, configurable: true });
    }
  });

  await act(async () => root.render(<ColorLookPreview look={baseGuide.colorLook!} backdropUrl="http://engine/backdrop.jpg" />));
  await act(async () => { await Promise.resolve(); });
  expect(createdImg).toBeDefined();
  await act(async () => { createdImg!.onload?.(new Event("load")); });

  expect(fetchMock).toHaveBeenCalledWith("http://engine/backdrop.jpg");
  expect(drawImage).toHaveBeenCalled();
  expect(putImageData).toHaveBeenCalled();
});

it("lets the editor upload footage, pick from an existing video, and reset in StyleStage", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const player: StyleSoundPlayer = { playingId: null, progress: 0, play: vi.fn(), stop: vi.fn() };
  let currentGuide: StyleGuideRecord = baseGuide;
  const onSave = vi.fn(async () => {});
  const renderStage = async () => {
    await act(async () => root.render(
      <StyleStage
        guide={currentGuide}
        disabled={false}
        player={player}
        graphics={<div className="overview-sheet">Overview</div>}
        onSave={onSave}
        onGuideUpdated={next => { currentGuide = next; }}
      />,
    ));
  };
  await renderStage();

  expect(container.querySelector(".sg-backdrop-bar")!.textContent).toContain("Default studio preview");

  // 1. Open "Get from existing video" modal, scrub moment, switch to Still frame, and apply.
  vi.spyOn(api, "styleGuidePreviewSources").mockResolvedValue({
    projects: [
      {
        projectId: "prj_1",
        projectName: "Scott Kelly Interview",
        clips: [
          { mediaId: "med_1", name: "Scott Kelly.mp4", kind: "video", duration: 43, width: 1280, height: 720, suggestedTime: 8 },
          { mediaId: "med_2", name: "B-roll.mp4", kind: "video", duration: 15, width: 1280, height: 720, suggestedTime: 3 },
        ],
      },
    ],
  });
  const setSpy = vi.spyOn(api, "setStyleGuidePreviewBackdrop").mockResolvedValue({ styleGuide: guideWithVideoBackdrop });

  const fromVideoBtn = [...container.querySelectorAll<HTMLButtonElement>(".sg-backdrop-btn")].find(b => b.textContent?.includes("Get from existing video"))!;
  await act(async () => { fromVideoBtn.click(); });
  await act(async () => { await Promise.resolve(); });

  const modal = container.querySelector("dialog[open]")!;
  expect(modal).not.toBeNull();
  expect(modal.textContent).toContain("Scott Kelly Interview");
  expect(modal.textContent).toContain("Scott Kelly.mp4");

  const useBtn = [...modal.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Use in preview")!;
  await act(async () => { useBtn.click(); });
  await act(async () => { await Promise.resolve(); });

  expect(setSpy).toHaveBeenCalledWith("sg_brand", { projectId: "prj_1", mediaId: "med_1", time: 8, mode: "video" });

  // Re-render with updated guide: bar shows clip name and stage auto-switched to the transparent graphic over it!
  await renderStage();
  expect(container.querySelector(".sg-backdrop-bar")!.textContent).toContain("Scott Kelly.mp4");
  expect(container.querySelector(".sg-graphic-stage video.sg-backdrop-media")).not.toBeNull();

  // Clicking inside the backdrop bar keeps the active graphic selected (never triggers outside-click deselect).
  await act(async () => {
    const bar = container.querySelector<HTMLElement>(".sg-backdrop-bar")!;
    bar.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    bar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(container.querySelector(".sg-graphic-stage")).not.toBeNull();

  // 2. Upload from desktop file picker replaces the backdrop.
  vi.spyOn(desktop, "pickFile").mockResolvedValue("/Users/editor/studio-frame.jpg");
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  setSpy.mockResolvedValueOnce({ styleGuide: guideWithImageBackdrop });
  const uploadBtn = [...container.querySelectorAll<HTMLButtonElement>(".sg-backdrop-btn")].find(b => b.textContent?.includes("Upload"))!;
  await act(async () => { uploadBtn.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(setSpy).toHaveBeenLastCalledWith("sg_brand", { path: "/Users/editor/studio-frame.jpg" });
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

  await renderStage();
  expect(container.querySelector(".sg-backdrop-bar")!.textContent).toContain("studio-frame.jpg");

  // 3. Reset clears the backdrop back to default.
  const clearSpy = vi.spyOn(api, "clearStyleGuidePreviewBackdrop").mockResolvedValue({ styleGuide: baseGuide });
  const resetBtn = container.querySelector<HTMLButtonElement>('[aria-label="Reset preview footage to default"]')!;
  await act(async () => { resetBtn.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(clearSpy).toHaveBeenCalledWith("sg_brand");

  await renderStage();
  expect(container.querySelector(".sg-backdrop-bar")!.textContent).toContain("Default studio preview");
});

it("reopens the picker on Still frame when the preview uses a still from that video", async () => {
  const { duration: _, ...backdrop } = guideWithVideoBackdrop.previewBackdrop!;
  const guide: StyleGuideRecord = { ...baseGuide, previewBackdrop: { ...backdrop, kind: "image" } };
  vi.spyOn(api, "styleGuidePreviewSources").mockResolvedValue({
    projects: [{ projectId: "prj_1", projectName: "Scott Kelly Interview", clips: [
      { mediaId: "med_1", name: "Scott Kelly.mp4", kind: "video", duration: 43, width: 1280, height: 720, suggestedTime: 4 },
    ] }],
  });
  const setSpy = vi.spyOn(api, "setStyleGuidePreviewBackdrop").mockResolvedValue({ styleGuide: guide });
  await act(async () => root.render(<PreviewBackdropBar guide={guide} disabled={false} onBackdropChanged={() => {}} />));
  const press = (text: string) => act(async () => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!.click());
  await press("Get from existing video");
  expect(container.querySelector('.sg-backdrop-mode [aria-pressed="true"]')?.textContent?.trim()).toBe("Still frame");
  await press("Use in preview");
  expect(setSpy).toHaveBeenCalledWith("sg_brand", { projectId: "prj_1", mediaId: "med_1", time: 8, mode: "image" });
});
