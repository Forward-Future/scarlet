// @vitest-environment happy-dom
import { act, Profiler, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MediaAsset } from "@scarlet/timeline";
import { fullRenderContext } from "@scarlet/shared";
import { api } from "../../lib/client";
import * as cutStream from "../../lib/cutStream";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { player } from "../../lib/player";
import * as sourcePlayback from "../../lib/sourcePlayback";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { Player } from "./Player";

const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
const clip = project.media.find(m => m.kind === "video")!;
const stores = [useProjectStore.getState(), usePlayerStore.getState()] as const;
let root: Root;
let container: HTMLDivElement;
const onMedia = vi.fn(), onRejectOriginal = vi.fn();

const open = (over: Partial<ProjectData> = {}) => useProjectStore.setState({ status: "ready", refreshFullRenders: vi.fn(),
  current: { id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, ...over } });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePlayerStore.setState({ time: 0, rate: 1, playing: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onMedia.mockClear();
  onRejectOriginal.mockClear();
  open();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(stores[0], true);
  usePlayerStore.setState(stores[1], true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (props: Partial<ComponentProps<typeof Player>> = {}) => act(async () => root.render(
  <Player autoPlaySource={false} cut={false} hidden={false} active onRejectOriginal={onRejectOriginal} onMedia={onMedia} {...props} />));
const video = () => container.querySelector("video");
const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
/** A clip the engine made a whole preview file for, as older projects have. */
const prepared = (over: Partial<MediaAsset> = {}): MediaAsset => ({ ...clip, status: "ready", previewMode: undefined, originalPlaybackType: undefined, ...over });

it("keeps the cut player out of agent progress updates", async () => {
  const commit = vi.fn();
  await act(async () => root.render(<Profiler id="player" onRender={commit}>
    <Player autoPlaySource={false} cut hidden={false} active onRejectOriginal={onRejectOriginal} onMedia={onMedia} />
  </Profiler>));
  commit.mockClear();
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, taskEvents: { report: [] } } })));
  expect(commit).not.toHaveBeenCalled();
});

it("shows a blank project prompt in an empty project, and points at Media when nothing there can play yet", async () => {
  open({ media: [] });
  await show();
  expect(container.textContent).toContain("Blank project");
  expect(container.textContent).toContain("start from scratch");
  await act(async () => button("Add footage")!.click());
  expect(onMedia).toHaveBeenCalledTimes(1);
  await act(async () => open());
  await show();
  expect(container.textContent).toContain("No playable footage yet");
  expect(button("View media")).toBeDefined();
  expect(video()).toBeNull();
});

it("says a clip's preview is being prepared, and why it couldn't be when that failed", async () => {
  await show({ source: prepared({ status: "ingesting", preparation: undefined }) });
  expect(container.textContent).toContain("Preparing a compatible preview…");
  expect(video()).toBeNull();
  await show({ source: prepared({ status: "failed", error: "This file has no video stream." }) });
  expect(container.textContent).toBe("This file has no video stream.");
  await show({ source: prepared({ status: "failed", error: undefined }) });
  expect(container.textContent).toBe("The preview couldn’t be prepared.");
});

it("paints a page layer behind the native picture before navigation can detach it", async () => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  container.className = "watch-monitor";
  await show({ source: prepared() });
  const el = video()!;
  const canvas = container.querySelector<HTMLCanvasElement>(".video-frame > canvas")!;
  expect(el.previousElementSibling).toBe(canvas);
  expect(drawImage).not.toHaveBeenCalled();
  Object.defineProperties(el, { readyState: { value: 4 }, videoWidth: { value: 3840 }, videoHeight: { value: 2160 } });
  await act(async () => { el.dispatchEvent(new Event("loadeddata")); });
  expect(drawImage).toHaveBeenCalledWith(el, 0, 0, 960, 540);
  expect(canvas.hidden).toBe(false);
  await act(async () => { el.dispatchEvent(new Event("pause")); });
  expect(drawImage).toHaveBeenCalledTimes(1);
  Object.defineProperty(el, "paused", { value: false, configurable: true });
  await act(async () => { el.dispatchEvent(new Event("play")); });
  expect(canvas.hidden).toBe(true);
  await act(async () => {
    el.currentTime = 10;
    for (const event of ["timeupdate", "seeked", "playing"]) el.dispatchEvent(new Event(event));
  });
  expect(canvas.hidden).toBe(true);
  expect(drawImage).toHaveBeenCalledTimes(1);
  Object.defineProperty(el, "paused", { value: true });
  await act(async () => { el.dispatchEvent(new Event("pause")); });
  expect(canvas.hidden).toBe(false);
  await act(async () => { el.dispatchEvent(new Event("emptied")); });
  expect(canvas.hidden).toBe(true);
  expect(drawImage).toHaveBeenCalledTimes(2);
  await show({ source: prepared(), hidden: true });
  await act(async () => { el.currentTime = 11; el.dispatchEvent(new Event("seeked")); });
  expect(drawImage).toHaveBeenCalledTimes(2);
});

it("plays a clip's prepared preview from where the editor was, and offers to try again when it can't be played", async () => {
  usePlayerStore.setState({ time: 30, rate: 2 });
  await show({ source: prepared({ duration: undefined }) });
  expect(video()?.getAttribute("src")).toBe(api.mediaFileUrl(clip.id, true));
  expect(video()?.getAttribute("aria-label")).toBe(clip.name);
  Object.defineProperty(video()!, "duration", { configurable: true, value: 20 });
  await act(async () => { video()!.dispatchEvent(new Event("loadedmetadata")); });
  // The file is shorter than where the editor was: it opens at its end, at their speed.
  expect([video()!.currentTime, video()!.playbackRate]).toEqual([20, 2]);
  await act(async () => { video()!.dispatchEvent(new Event("error")); });
  expect(video()).toBeNull();
  expect(container.textContent).toContain("Couldn’t play this video.");
  expect(onRejectOriginal).not.toHaveBeenCalled();
  await act(async () => button("Retry")!.click());
  expect(video()?.getAttribute("src")).toBe(api.mediaFileUrl(clip.id, true));
});

it("opens a clip's prepared preview at the shuttle's speed when the shuttle was started before it loaded", async () => {
  await show({ source: prepared() });
  await act(async () => { player.shuttleForward(); player.shuttleForward(); });
  Object.defineProperty(video()!, "duration", { configurable: true, value: 20 });
  await act(async () => { video()!.dispatchEvent(new Event("loadedmetadata")); });
  expect([usePlayerStore.getState().shuttleRate, video()!.playbackRate]).toEqual([2, 2]);
});

it("starts on a clip's original file when the browser can play it, and hands over to the preview when it turns out it can't", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
  // Still being prepared, so the original is all there is to play.
  const original = prepared({ status: "ingesting", preparation: undefined, originalPlaybackType: "video/quicktime-test" });
  await show({ source: original });
  expect(video()?.getAttribute("src")).toBe(api.mediaFileUrl(clip.id));
  Object.defineProperty(video()!, "currentTime", { configurable: true, value: 8 });
  await act(async () => { video()!.dispatchEvent(new Event("error")); });
  // Where it had got to is kept, and the page is told so it can fall back to the prepared preview.
  expect(onRejectOriginal).toHaveBeenCalledWith(clip.id);
  expect(usePlayerStore.getState().time).toBe(8);
  expect(container.textContent).not.toContain("Couldn’t play this video.");
  await show({ source: original, rejectedOriginal: clip.id });
  expect(container.textContent).toContain("Preparing a compatible preview…");
});

it("plays a video with several audio tracks from its preview of the chosen track, never its original", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
  const opened = vi.spyOn(sourcePlayback, "openSourcePlayback").mockReturnValue({ prepare() {}, seek() {}, dispose() {} } as unknown as ReturnType<typeof sourcePlayback.openSourcePlayback>);
  const tracks = { audioStreams: [{ index: 0 }, { index: 1 }], originalPlaybackType: "video/mp4", duration: 600 };
  await show({ source: prepared({ ...tracks, previewMode: "on-demand" }) });
  // The original would play whichever track the player picks: its preview plays first, then parts made of the track.
  expect(opened.mock.calls[0]![1]).toMatchObject({ original: api.mediaFileUrl(clip.id, true) });
  expect(opened.mock.calls[0]![1].chunkUrl(2)).toBe(api.sourcePreviewUrl(clip.id, 2));
  // Another track picked opens its own preview.
  await show({ source: prepared({ ...tracks, previewMode: "on-demand", audioTrack: 1 }) });
  expect(opened).toHaveBeenCalledTimes(2);
  // One audio track plays the original, as ever.
  await show({ source: prepared({ originalPlaybackType: "video/mp4", duration: 600 }) });
  expect(opened.mock.calls[2]![1]).toMatchObject({ original: api.mediaFileUrl(clip.id) });
});

it("plays a sound-only recording with several audio tracks from its chosen-track preview and reloads on track switch", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
  const audio: MediaAsset = {
    ...prepared({ kind: "audio", name: "podcast.mka", originalPlaybackType: "audio/mp4", duration: 120 }),
    audioStreams: [{ index: 0 }, { index: 1 }],
  };
  await show({ source: audio });
  expect(video()?.getAttribute("src")).toBe(api.mediaFileUrl(audio.id, true, 0));
  await show({ source: { ...audio, audioTrack: 1 } });
  expect(video()?.getAttribute("src")).toBe(api.mediaFileUrl(audio.id, true, 1));
  await show({ source: { ...audio, audioTrack: "all" } });
  expect(video()?.getAttribute("src")).toBe(api.mediaFileUrl(audio.id, true, "all"));
});

it("plays a long clip section by section, and the edit as a stream until its file is saved", async () => {
  const opened = vi.spyOn(sourcePlayback, "openSourcePlayback").mockReturnValue({ prepare() {}, seek() {}, dispose() {} } as unknown as ReturnType<typeof sourcePlayback.openSourcePlayback>);
  await show({ source: prepared({ previewMode: "on-demand", duration: 600 }) });
  expect(opened).toHaveBeenCalledTimes(1);
  expect(opened.mock.calls[0]![1]).toMatchObject({ duration: 600 });
  // The edit has no saved file yet: it streams, opened only once the editor plays.
  const stream = vi.spyOn(cutStream, "openCutStream").mockImplementation(el => ({ seek() {}, finishSeek() {}, async bufferThrough() {}, sourceTime: () => el.currentTime, dispose() {} }));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => new Promise(() => {}));
  await show({ cut: true });
  expect(video()?.getAttribute("aria-label")).toBe("The video");
  expect(video()?.hasAttribute("src")).toBe(false);
  expect(useProjectStore.getState().refreshFullRenders).toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();
  await act(async () => player.play());
  expect(stream).toHaveBeenCalledTimes(1);
});

it("plays the timeline on screen as itself while the edit's new timeline hasn't been read, not the new version at its places", async () => {
  // The edit moved on to v_new, its file is even saved, and its timeline couldn't be read yet: the one before stays on screen.
  const shown = db.timelines[project.head!]!;
  const keys = { context: fullRenderContext({ ...project, head: "v_new" }), preview: "preview-key", delivery: "delivery-key" };
  const full = db.renders.find(r => r.kind === "full")!;
  const saved = { ...full, id: "new-file", projectId: PRJ, version: "v_new", range: null, key: "preview-key", state: "done" as const };
  open({ project: { ...project, head: "v_new" }, timeline: shown, renders: [saved], fullRenderKeys: keys });
  const loader = vi.spyOn(cutStream, "playbackLoader");
  const stream = vi.spyOn(cutStream, "openCutStream").mockImplementation(el => ({ seek() {}, finishSeek() {}, async bufferThrough() {}, sourceTime: () => el.currentTime, dispose() {} }));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => new Promise(() => {}));
  await show({ cut: true });
  expect(video()?.hasAttribute("src")).toBe(false);
  await act(async () => player.play());
  expect(stream).toHaveBeenCalledTimes(1);
  expect(loader).toHaveBeenCalledWith(PRJ, shown.version, project.settings.fps);
  // Once the new timeline is read, the stream that was playing plays the new version.
  await act(async () => open({ project: { ...project, head: "v_new" }, timeline: { ...shown, version: "v_new" }, renders: [saved], fullRenderKeys: keys }));
  await act(async () => player.play());
  expect(loader).toHaveBeenLastCalledWith(PRJ, "v_new", project.settings.fps);
  // A player opened then plays the new version's saved file.
  await act(async () => root.unmount());
  root = createRoot(container);
  await show({ cut: true });
  expect(video()?.getAttribute("src")).toBe(api.renderFileUrl("new-file"));
});
