// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type MediaAsset } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { PreviewRange, timelineHdr, useMonitorCache } from "./hdrPreview";
import { watchHdrPlayback } from "./CachedVideo";

const project = createProject("test");
const source: MediaAsset = { id: "cam", kind: "video", path: "cam.mov", name: "Camera", color: { hdr: "hlg" } };
let root: Root, host: HTMLDivElement;
const screen = new EventTarget() as MediaQueryList;
let high = true;
let smooth = true;
let fail: (reason: "slow" | "error") => void;
function Monitor({ media = source }: { media?: MediaAsset }) {
  const { hdr } = useMonitorCache(project, [media], undefined, { source: media, automatic: false });
  if (hdr) fail = hdr.fail;
  return <><PreviewRange hdr={hdr} showing={!!hdr?.url} comparison={false} /><output>{hdr?.url}</output></>;
}
const show = (media?: MediaAsset) => act(async () => root.render(<Monitor media={media} />));
const click = () => act(async () => { host.querySelector("button")!.click(); });
const badge = () => host.querySelector(".preview-range")?.textContent;
beforeEach(() => {
  host = document.createElement("div");
  root = createRoot(host);
  high = smooth = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(screen, "matches", { configurable: true, get: () => high });
  vi.stubGlobal("matchMedia", (q: string) => q.startsWith("(video-") ? { matches: false } : screen);
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo: async () => ({ supported: true, smooth }) } });
  vi.spyOn(api, "sourceCache").mockResolvedValue({ state: "uncached" });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("ignores unused, hidden and disabled HDR footage", () => {
  const t = timelineFromKeepRanges(project.id, source.id, [{ start: 0, end: 2 }]);
  expect(timelineHdr([source], t)).toBe("hlg");
  expect(timelineHdr([{ ...source, id: "other" }], t)).toBeUndefined();
  t.tracks[0]!.hidden = true;
  expect(timelineHdr([source], t)).toBeUndefined();
  t.tracks[0]!.hidden = false;
  t.tracks[0]!.clips[0]!.enabled = false;
  expect(timelineHdr([source], t)).toBeUndefined();
});

it("plays the original, follows display changes, and remembers manual SDR until switched back", async () => {
  await show();
  expect(badge()).toBe("HDR");
  expect(host.querySelector("output")!.textContent).toBe(api.mediaFileUrl(source.id));
  high = false;
  await act(async () => { screen.dispatchEvent(new Event("change")); });
  expect(badge()).toBe("SDR");
  expect(host.querySelector("button")).toBeNull();
  high = true;
  await act(async () => { screen.dispatchEvent(new Event("change")); });
  expect(badge()).toBe("HDR");
  await click();
  expect(badge()).toBe("SDR");
  expect(localStorage.getItem("scarlet.sdrPreview")).toBe("true");
  await show({ ...source, id: "next" });
  expect(badge()).toBe("SDR");
  await click();
  expect(badge()).toBe("HDR");
  await show({ ...source, color: {} });
  expect(badge()).toBeUndefined();
});

it("keeps SDR if decoding would be slow", async () => {
  smooth = false;
  await show();
  expect(badge()).toBe("SDR");
  expect(host.querySelector("button")).toBeNull();
});

it("lets the editor retry after a problem without disabling HDR for other footage", async () => {
  await show();
  await act(async () => fail("slow"));
  expect(badge()).toBe("SDR");
  await click();
  expect(badge()).toBe("HDR");
  await act(async () => fail("error"));
  expect(badge()).toBe("SDR");
  await show({ ...source, id: "next" });
  expect(badge()).toBe("HDR");
});

it("ignores isolated drops, fast playback and seeks, then falls back for sustained drops", () => {
  vi.useFakeTimers();
  const video = document.createElement("video");
  vi.spyOn(video, "paused", "get").mockReturnValue(false);
  let total = 0;
  video.getVideoPlaybackQuality = () => ({ totalVideoFrames: total += 60, droppedVideoFrames: total / 5, creationTime: 0, corruptedVideoFrames: 0 });
  const fallback = vi.fn();
  const stop = watchHdrPlayback(video, fallback);
  vi.advanceTimersByTime(4000);
  video.dispatchEvent(new Event("seeking"));
  vi.advanceTimersByTime(4000);
  video.playbackRate = 2;
  vi.advanceTimersByTime(10_000);
  expect(fallback).not.toHaveBeenCalled();
  video.playbackRate = 1;
  vi.advanceTimersByTime(10_000);
  expect(fallback).toHaveBeenCalledTimes(1);
  stop?.();
});

it("keeps the edit's preview in SDR for the session once HDR failed or stuttered, until settings change or the editor tries again", async () => {
  const film = createProject("film");
  const timeline = timelineFromKeepRanges(film.id, source.id, [{ start: 0, end: 2 }]);
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [], fullRenderKeys: {} } as never);
  const requested = vi.spyOn(api, "requestRender");
  function Edit({ version, settingsRevision = 0, project = film }: { version: string; settingsRevision?: number; project?: typeof film }) {
    const { hdr } = useMonitorCache(project, [source], { ...timeline, version }, { version, automatic: false, settingsRevision });
    if (hdr) fail = hdr.fail;
    return <><PreviewRange hdr={hdr} showing={!!hdr?.url} comparison={false} /><output>{hdr?.enabled ? "hdr" : hdr?.fallback ?? "sdr"}</output></>;
  }
  const edit = (props: Parameters<typeof Edit>[0]) => act(async () => root.render(<Edit {...props} />));
  const state = () => host.querySelector("output")!.textContent;
  await edit({ version: "v1" });
  expect(state()).toBe("hdr");
  await act(async () => fail("slow"));
  expect(state()).toBe("slow");
  // A new version of the edit would only stutter again.
  await edit({ version: "v2" });
  expect(state()).toBe("slow");
  // Changed render settings try HDR again.
  await edit({ version: "v2", settingsRevision: 1 });
  expect(state()).toBe("hdr");
  await act(async () => fail("error"));
  await edit({ version: "v3", settingsRevision: 1 });
  expect(state()).toBe("error");
  // The player opening again doesn't start another HDR render that would fail.
  await act(async () => root.unmount());
  root = createRoot(host);
  await edit({ version: "v4", settingsRevision: 1 });
  expect(state()).toBe("error");
  // Another project tries HDR on its own.
  await edit({ version: "v4", settingsRevision: 1, project: createProject("other") });
  expect(state()).toBe("hdr");
  await edit({ version: "v4", settingsRevision: 1 });
  expect(state()).toBe("error");
  await click();
  expect(state()).toBe("hdr");
  expect(requested).not.toHaveBeenCalled();
});
