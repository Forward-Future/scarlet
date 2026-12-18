// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { MediaAsset } from "@scarlet/timeline";
import { api, connectDesktopEngine, localApi } from "./client";
import { canPlayOriginal, canPreviewMedia, isPreparingMedia, importLocalFile, reportImportCheck } from "./upload";

const media = (extra: Partial<MediaAsset> = {}) => ({ id: "med_1", name: "A001.mov", kind: "video", duration: 12, ...extra }) as MediaAsset;

afterEach(() => {
  vi.restoreAllMocks();
});

it("tracks a picked path through the engine and stops forwarding progress after import", async () => {
  const progress = vi.fn();
  const imported = media();
  const importFile = vi.spyOn(api, "importMedia").mockImplementation(async () => {
    reportImportCheck("other", 0.1);
    reportImportCheck("import-1", 0.4);
    return { media: imported };
  });
  await expect(importLocalFile("prj_1", "/clips/A001.mov", progress, "import-1", true)).resolves.toEqual(imported);
  expect(importFile).toHaveBeenCalledExactlyOnceWith("prj_1", { path: "/clips/A001.mov", importId: "import-1", deferFormat: true });
  reportImportCheck("import-1", 1);
  expect(progress).toHaveBeenCalledExactlyOnceWith(0.4);
});

it("adds files to this computer's own project while one on another computer is open", async () => {
  history.replaceState(null, "", "/p/prj_1?device=22222222-2222-4222-8222-222222222222");
  connectDesktopEngine("http://127.0.0.1:4111", "token");
  try {
    const there = vi.spyOn(api, "importMedia");
    const here = vi.spyOn(localApi(), "importMedia").mockResolvedValue({ media: media() });
    await importLocalFile("prj_1", "/clips/A001.mov", vi.fn(), "import-1");
    expect(here).toHaveBeenCalledExactlyOnceWith("prj_1", { path: "/clips/A001.mov", importId: "import-1" });
    expect(there).not.toHaveBeenCalled();
  } finally {
    history.replaceState(null, "", "/");
    connectDesktopEngine(window.location.origin, "");
  }
});

it("passes a download link and cancellation signal to the engine, then stops forwarding progress on failure", async () => {
  const progress = vi.fn();
  const { signal } = new AbortController();
  const importFile = vi.spyOn(api, "importMedia").mockRejectedValue(new Error("Download stopped"));
  const url = "https://example.org/clip.mp4";
  await expect(importLocalFile("prj_1", url, progress, "import-2", false, signal)).rejects.toThrow("Download stopped");
  expect(importFile).toHaveBeenCalledExactlyOnceWith("prj_1", { url, importId: "import-2" }, signal);
  reportImportCheck("import-2", 1);
  expect(progress).not.toHaveBeenCalled();
});

it("knows footage that is still being prepared from footage that is ready", () => {
  expect(isPreparingMedia(media({ status: "ingesting" }))).toBe(true);
  expect(isPreparingMedia(media({ status: "ready" }))).toBe(false);
  // Footage saved before imports had a status: no length yet means still being read, except for a picture.
  expect(isPreparingMedia(media({ status: undefined, duration: 0 }))).toBe(true);
  expect(isPreparingMedia(media({ status: undefined, duration: 12 }))).toBe(false);
  expect(isPreparingMedia(media({ status: undefined, kind: "image", duration: 0 }))).toBe(false);
  expect(isPreparingMedia(media({ status: "failed", duration: 0 }))).toBe(false);
});

it("plays an original only when it is video or sound in a format this window can play", () => {
  const asked: string[] = [];
  vi.spyOn(HTMLVideoElement.prototype, "canPlayType").mockImplementation(type => { asked.push(type); return type === "video/mp4" ? "probably" : ""; });
  expect(canPlayOriginal(media({ originalPlaybackType: "video/mp4" }))).toBe(true);
  expect(canPlayOriginal(media({ originalPlaybackType: "video/x-prores" }))).toBe(false);
  // A type that isn't the footage's own kind, a picture, or no type at all is never asked about.
  expect(canPlayOriginal(media({ originalPlaybackType: "audio/mp4" }))).toBe(false);
  expect(canPlayOriginal(media({ kind: "image", originalPlaybackType: "image/png" }))).toBe(false);
  expect(canPlayOriginal(media({ originalPlaybackType: undefined }))).toBe(false);
  // HDR plays from its preview, tone-mapped to SDR as the video and its export are; ordinary footage plays as it is.
  expect(canPlayOriginal(media({ originalPlaybackType: "video/mp4", color: { hdr: "hlg" } }))).toBe(false);
  expect(canPlayOriginal(media({ originalPlaybackType: "video/mp4", color: {} }))).toBe(true);
  // A recording with several audio tracks plays from its preview of the chosen track: the original plays whichever the
  // player picks.
  expect(canPlayOriginal(media({ originalPlaybackType: "video/mp4", audioStreams: [{ index: 0 }, { index: 1 }] }))).toBe(false);
  expect(canPlayOriginal(media({ kind: "audio", originalPlaybackType: "audio/mp4", audioStreams: [{ index: 0 }, { index: 1 }] }))).toBe(false);
  // The window is asked once for each format.
  expect(canPlayOriginal(media({ id: "med_2", originalPlaybackType: "video/mp4" }))).toBe(true);
  expect(asked).toEqual(["video/mp4", "video/x-prores"]);
});

it("can preview footage that is prepared on demand, already has a preview, or plays as it is", () => {
  vi.spyOn(HTMLVideoElement.prototype, "canPlayType").mockReturnValue("");
  expect(canPreviewMedia(media({ previewMode: "on-demand" }))).toBe(true);
  expect(canPreviewMedia(media({ status: "ready" }))).toBe(true);
  expect(canPreviewMedia(media({ status: "ingesting", originalPlaybackType: "video/x-unplayable" }))).toBe(false);
});
