// @vitest-environment happy-dom
import { act, createRef, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyOps, emptyTimeline, makeMediaClip, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { player } from "../lib/player";
import { usePlayerStore } from "../stores/player";
import { useProjectStore, type ProjectData } from "../stores/project";
import { setLiveFileWaiting, setPlaybackScope, useCaughtUpStore, useShownCutStore } from "../stores/shownCut";
import { CutPreview } from "./WatchPage";
import { ProjectDeskContext } from "../components/shell/ProjectDeskContext";
import { ProjectTabCache } from "../stores/projectTabCache";

const initialProject = useProjectStore.getState();
const initialPlayer = usePlayerStore.getState();
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: true });
    this.dispatchEvent(new Event("pause"));
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setLiveFileWaiting(false);
  setPlaybackScope("review");
  useCaughtUpStore.setState({ caughtUp: undefined, waiting: false });
  useProjectStore.setState(initialProject, true);
  usePlayerStore.setState(initialPlayer, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeLongTimeline(projectId: string, version: string, duration = 60): Timeline {
  const tl = emptyTimeline(projectId);
  tl.version = version;
  const videoTrack = tl.tracks.find(t => t.kind === "video")!;
  videoTrack.clips.push(makeMediaClip("med_1", 0, duration, 0, { id: "clip_main", volume: 1 }));
  return tl;
}

function addCaption(tl: Timeline, start: number, end: number, version: string): Timeline {
  const next = structuredClone(tl);
  next.version = version;
  next.tracks.push({
    id: `cap_${version}`,
    kind: "caption",
    name: "Captions",
    muted: false,
    hidden: false,
    clips: [{ id: `c_${version}`, kind: "caption", timelineIn: start, timelineOut: end, text: "Update", enabled: true }],
  });
  return next;
}

function setupProject(version = "v1", duration = 60) {
  const db = buildDb();
  const baseProject = db.projects.find(p => p.id === PRJ)!;
  const project = { ...baseProject, head: version };
  const timeline = makeLongTimeline(project.id, version, duration);
  const current = {
    id: project.id,
    project,
    timeline,
    media: project.media,
    changes: [],
    notes: [],
    tasks: [],
    renders: [],
    taskEvents: {},
  } as unknown as ProjectData;
  useProjectStore.setState({ current });
  return { project, timeline };
}

function saveTimeline(next: Timeline) {
  const cur = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...cur, project: { ...cur.project, head: next.version }, timeline: next } });
}

function renderPreview(opts: { cacheUrl?: string; source?: MediaAsset; address?: string; cache?: ProjectTabCache; seek?: Ref<(time: number) => void> } = {}) {
  const workingCache = {
    cache: opts.cacheUrl ? { state: "ready" as const, url: opts.cacheUrl, renderId: "rnd_1" } : { state: "uncached" as const },
    startCache: () => {},
  };
  return act(async () => root.render(
    <MemoryRouter initialEntries={opts.address ? [opts.address] : undefined}>
      <ProjectDeskContext.Provider value={opts.cache ? { cache: opts.cache, leavingForLibrary() {}, reportStatus() {} } : null}>
        <CutPreview
          workingCache={workingCache}
          onRetryDraft={() => {}}
          source={opts.source}
          hasCut
          autoPlaySource={false}
          spot={0}
          active
          onMedia={() => {}}
          simple={{ marks: [], seekFromMessage: opts.seek }}
        />
      </ProjectDeskContext.Provider>
    </MemoryRouter>,
  ));
}

function videoEl() {
  return container.querySelector<HTMLVideoElement>(".watch-monitor video")!;
}

function noticeText() {
  return container.querySelector(".caught-up-notice")?.textContent ?? null;
}

function statusPillText() {
  return container.querySelector(".monitor-status-notice")?.textContent ?? null;
}

it("keeps a CachedVideo rolling smoothly across an earlier cut, shifts the clock, and resyncs on pause", async () => {
  const { timeline: v1 } = setupProject("v1", 60);
  setPlaybackScope("working");
  usePlayerStore.setState({ time: 22 });
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v1/file" });

  const el = videoEl();
  Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(el, "duration", { configurable: true, value: 60 });
  await act(async () => {
    el.dispatchEvent(new Event("loadedmetadata"));
    player.play();
  });
  expect(usePlayerStore.getState().playing).toBe(true);
  expect(el.paused).toBe(false);
  expect(el.currentTime).toBe(22);

  // Cut 3 seconds before the playhead while watching v1's cached file.
  const v2 = { ...applyOps(v1, [{ op: "rippleDelete", start: 4, end: 7 }]), version: "v2" };
  await act(async () => saveTimeline(v2));

  // Shown cut updates immediately, the same <video> keeps playing uninterrupted, no pause pill appears,
  // and the displayed clock + duration shift by -3 seconds.
  expect(useShownCutStore.getState().head).toBe("v2");
  expect(videoEl()).toBe(el);
  expect(el.paused).toBe(false);
  expect(el.currentTime).toBe(22);
  expect(noticeText()).toBeNull();
  expect(usePlayerStore.getState().time).toBeCloseTo(19, 3);
  expect(usePlayerStore.getState().duration).toBeCloseTo(57, 3);

  // As the underlying file keeps advancing, reported timeline time stays shifted by -3s.
  await act(async () => {
    el.currentTime = 24.5;
    el.dispatchEvent(new Event("timeupdate"));
  });
  expect(usePlayerStore.getState().time).toBeCloseTo(21.5, 3);

  // Re-render as v2's new cache arrives: the locked v1 file stays on screen while playing, then switches cleanly on pause.
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v2/file" });
  expect(videoEl()).toBe(el);
  expect(el.getAttribute("src")).toBe("http://127.0.0.1/renders/v1/file");

  await act(async () => {
    player.pause();
    await Promise.resolve();
  });
  expect(videoEl().getAttribute("src")).toBe("http://127.0.0.1/renders/v2/file");
  expect(usePlayerStore.getState().time).toBeCloseTo(21.5, 3);
  expect(statusPillText()).toBeNull();
});

it("carries on from the same place when the file has to load again after an earlier cut", async () => {
  const { timeline: v1 } = setupProject("v1", 60);
  setPlaybackScope("working");
  usePlayerStore.setState({ time: 22 });
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v1/file" });
  const el = videoEl();
  const ready = (value: number) => Object.defineProperty(el, "readyState", { configurable: true, value });
  ready(4);
  Object.defineProperty(el, "duration", { configurable: true, value: 60 });
  await act(async () => {
    el.dispatchEvent(new Event("loadedmetadata"));
    player.play();
  });
  await act(async () => saveTimeline({ ...applyOps(v1, [{ op: "rippleDelete", start: 4, end: 7 }]), version: "v2" }));
  await act(async () => {
    el.currentTime = 24.5;
    el.dispatchEvent(new Event("timeupdate"));
  });
  expect(usePlayerStore.getState().time).toBeCloseTo(21.5, 3);

  // A read fails, twice: each time the file still on screen, the one from before the cut, loads again from its start.
  vi.spyOn(el, "load").mockImplementation(() => {
    ready(0);
    el.currentTime = 0;
    Object.defineProperty(el, "paused", { configurable: true, value: true });
  });
  for (let i = 0; i < 2; i++) {
    await act(async () => { el.dispatchEvent(new Event("error")); });
    ready(4);
    await act(async () => { el.dispatchEvent(new Event("loadedmetadata")); });
    await act(async () => { el.dispatchEvent(new Event("timeupdate")); });
    expect(el.paused).toBe(false);
    expect(el.currentTime).toBeCloseTo(24.5, 3);
    expect(usePlayerStore.getState().time).toBeCloseTo(21.5, 3);
  }
});

it("keeps a CachedVideo rolling silently for an edit safely ahead, and only asks to pause right before reaching it", async () => {
  const { timeline: v1 } = setupProject("v1", 60);
  setPlaybackScope("working");
  usePlayerStore.setState({ time: 10 });
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v1/file" });

  const el = videoEl();
  Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(el, "duration", { configurable: true, value: 60 });
  await act(async () => {
    el.dispatchEvent(new Event("loadedmetadata"));
    player.play();
  });

  // Add a caption at 30..35s while watching at 10s -> applies silently with zero pause pill.
  const v2 = addCaption(v1, 30, 35, "v2");
  await act(async () => saveTimeline(v2));
  expect(useShownCutStore.getState().head).toBe("v2");
  expect(videoEl()).toBe(el);
  expect(noticeText()).toBeNull();

  // Still well before 30s -> still quiet.
  await act(async () => {
    el.currentTime = 25;
    el.dispatchEvent(new Event("timeupdate"));
  });
  expect(noticeText()).toBeNull();

  // Approaching within 2s of 30s -> NOW show "New edits ready · pause to see them".
  await act(async () => {
    el.currentTime = 28.5;
    el.dispatchEvent(new Event("timeupdate"));
  });
  expect(noticeText()).toBe("New edits ready · pause to see them");

  // Pausing while warned unlocks cleanly and shows the "Timeline updated" confirmation.
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v2/file" });
  await act(async () => {
    player.pause();
    await Promise.resolve();
  });
  expect(noticeText()).toBeNull();
  expect(videoEl().getAttribute("src")).toBe("http://127.0.0.1/renders/v2/file");
  expect(statusPillText()).toBe("Timeline updated · new edits applied");
});

it("holds back immediately on a CachedVideo when an edit touches the moment currently playing", async () => {
  const { timeline: v1 } = setupProject("v1", 60);
  setPlaybackScope("working");
  usePlayerStore.setState({ time: 10 });
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v1/file" });

  const el = videoEl();
  Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(el, "duration", { configurable: true, value: 60 });
  await act(async () => {
    el.dispatchEvent(new Event("loadedmetadata"));
    player.play();
  });

  // Caption right at 9..13s overlaps what is currently playing at 10s -> hold back!
  const v2 = addCaption(v1, 9, 13, "v2");
  await act(async () => saveTimeline(v2));
  expect(useShownCutStore.getState().head).toBe("v1");
  expect(videoEl()).toBe(el);
  expect(noticeText()).toBe("New edits ready · pause to see them");
});

it("applies working-cut saves immediately without interruption while watching a raw clip in Notes mode", async () => {
  const { project, timeline: v1 } = setupProject("v1", 60);
  const rawSource = project.media.find(m => m.kind === "video")!;
  setPlaybackScope("source");
  await renderPreview({ source: rawSource });

  const el = videoEl();
  Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(el, "duration", { configurable: true, value: 60 });
  el.currentTime = 10;
  await act(async () => {
    el.dispatchEvent(new Event("loadedmetadata"));
    player.play();
  });

  // Even a cut right at 9..13s on the working timeline never interrupts Notes mode on the raw source clip.
  const v2 = { ...applyOps(v1, [{ op: "rippleDelete", start: 9, end: 13 }]), version: "v2" };
  await act(async () => saveTimeline(v2));
  expect(useShownCutStore.getState().head).toBe("v2");
  expect(videoEl()).toBe(el);
  expect(el.paused).toBe(false);
  expect(useCaughtUpStore.getState().waiting).toBeFalsy();
  expect(noticeText()).toBeNull();
});

it("unlocks a locked CachedVideo cleanly when seeking away from the live-shifted position", async () => {
  const { timeline: v1 } = setupProject("v1", 60);
  setPlaybackScope("working");
  usePlayerStore.setState({ time: 22 });
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v1/file" });

  const el = videoEl();
  Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(el, "duration", { configurable: true, value: 60 });
  await act(async () => {
    el.dispatchEvent(new Event("loadedmetadata"));
    player.play();
  });

  const v2 = { ...applyOps(v1, [{ op: "rippleDelete", start: 4, end: 7 }]), version: "v2" };
  await act(async () => saveTimeline(v2));
  expect(usePlayerStore.getState().time).toBeCloseTo(19, 3);
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v2/file" });
  expect(videoEl().getAttribute("src")).toBe("http://127.0.0.1/renders/v1/file");

  // Seeking directly to 5s unlocks the v1 file without seeking it and hands over cleanly to v2 at 5s.
  await act(async () => { player.seek(5, true); });
  expect(usePlayerStore.getState().time).toBe(5);
  expect(videoEl().getAttribute("src")).toBe("http://127.0.0.1/renders/v2/file");
});

it.each([
  { version: "v1", time: 8, keep: true },
  { version: "v2", time: 8, keep: false },
  { version: "v1", time: 19, keep: false },
])("only reuses the picture after Settings for the same video and place ($version at $time)", async ({ version, time, keep }) => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  setupProject("v1");
  usePlayerStore.setState({ time: 8 });
  await renderPreview({ cacheUrl: "/first.mp4" });
  const video = videoEl();
  Object.defineProperties(video, { readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  video.currentTime = 8;
  await act(async () => { video.dispatchEvent(new Event("loadeddata")); });
  await act(async () => { root.render(null); });
  setupProject(version);
  // Leaving the workspace resets the shared clock before the bookmark seeks on the way back.
  usePlayerStore.setState({ time: 0 });
  await renderPreview({ cacheUrl: "/second.mp4", address: `/?t=${time}` });
  expect(!!container.querySelector(".monitor-load-held canvas")).toBe(keep);
  const incoming = videoEl();
  Object.defineProperties(incoming, { readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  await act(async () => { incoming.dispatchEvent(new Event("loadeddata")); });
  expect(container.querySelector(".monitor-load-held")).toBeNull();
});

it("opens with the library's first video picture when the summary has no poster field", async () => {
  container.className = "simple-stage";
  const { project } = setupProject("open-with-poster");
  useProjectStore.setState({ list: [buildDb().summaries[project.id]!] });
  await renderPreview({ cacheUrl: "/late.mp4" });
  expect(container.querySelector(".monitor-load-held img")?.getAttribute("src")).toContain(project.media[0]!.id);
  expect(container.style.getPropertyValue("--opening-poster")).toContain(project.media[0]!.id);
  const incoming = videoEl();
  Object.defineProperties(incoming, { readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  await act(async () => { incoming.dispatchEvent(new Event("loadeddata")); });
  expect(container.style.getPropertyValue("--opening-poster")).toBe("");
});

it("holds the exact frame across several tab switches, including an interrupted return", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  const cache = new ProjectTabCache();
  const show = async (id: string, time: number) => {
    const { project } = setupProject("v1");
    useProjectStore.setState(s => ({ current: { ...s.current!, id, project: { ...project, id } } }));
    await renderPreview({ cacheUrl: "/" + id + ".mp4", address: "/?t=" + time, cache });
  };
  for (const id of ["first", "second", "third"]) {
    await show(id, 8);
    const video = videoEl();
    Object.defineProperties(video, { readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
    video.currentTime = 8;
    await act(async () => { video.dispatchEvent(new Event("loadeddata")); });
    await act(async () => root.render(null));
  }
  await show("first", 8);
  const saved = container.querySelector(".monitor-load-held canvas");
  expect(saved).toBeTruthy();
  await act(async () => root.render(null));
  await show("first", 8);
  expect(container.querySelector(".monitor-load-held canvas")).toBe(saved);
  await act(async () => root.render(null));
  await show("first", 19);
  expect(container.querySelector(".monitor-load-held canvas")).toBeNull();
});

it.each(["Play", "seek", "different time", "different version", "replaced footage"])("only defers decoding for an exact paused tab poster until needed (%s)", async action => {
  const cache = new ProjectTabCache();
  const { project, timeline } = setupProject("paused");
  const { interactiveFrameUrl, cutFrameUrl } = await import("../components/review/thumbs");
  const posterTimeline = action === "different version" ? { ...timeline, version: "previous" } : timeline;
  const url = interactiveFrameUrl(cutFrameUrl(project, posterTimeline, action === "different time" ? 9 : 8, true, true))!;
  cache.forProject(project.id).poster = { url, picture: new Blob(["paused"]) };
  if (action === "replaced footage") useProjectStore.setState(s => ({
    current: { ...s.current!, renderSettingsRevision: 1 },
  }));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:paused");
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.spyOn(useProjectStore.getState(), "refreshFullRenders").mockResolvedValue();
  const open = vi.spyOn(await import("../lib/cutStream"), "openCutStream").mockImplementation(el => ({
    seek() {}, finishSeek() {}, dispose() {}, sourceTime: () => el.currentTime, bufferThrough: async () => {},
  }));
  const seek = createRef<(time: number) => void>();
  usePlayerStore.setState({ time: 4 });
  await renderPreview({ address: "/?t=8", cache, seek });
  expect(usePlayerStore.getState().time).toBe(8);
  if (action === "Play" || action === "seek") {
    expect(videoEl().getAttribute("poster")).toBe("blob:paused");
    expect(open).not.toHaveBeenCalled();
    await act(async () => action === "Play" ? player.play() : seek.current!(14));
  } else expect(videoEl().getAttribute("poster")).toBeNull();
  expect(open).toHaveBeenCalledOnce();
  expect(open.mock.calls[0]![2]).toBe(action === "seek" ? 14 : 8);
});

it("leaves Ctrl to the text in the message box on a Mac, and plays with Command there", async () => {
  const computer = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
  setupProject("v1", 60);
  setPlaybackScope("working");
  await renderPreview({ cacheUrl: "http://127.0.0.1/renders/v1/file" });
  const played = [vi.spyOn(player, "shuttleReverse"), vi.spyOn(player, "toggle"), vi.spyOn(player, "shuttleForward")]
    .map(action => action.mockImplementation(() => {}));
  // The message box, as the page draws it.
  const box = document.createElement("div");
  box.className = "composer-box";
  const field = box.appendChild(document.createElement("textarea"));
  container.append(box);
  /** Whether the press was taken from the text, and how often each of rewind, play/pause and play forward has run. */
  const press = (key: string, init: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true, ...init });
    field.dispatchEvent(e);
    return [e.defaultPrevented, played.map(action => action.mock.calls.length)];
  };
  // ⌃K deletes to the end of the line there, also on a Russian keyboard.
  for (const key of ["j", "k", "l"]) expect([key, press(key, { ctrlKey: true })]).toEqual([key, [false, [0, 0, 0]]]);
  expect(press("л", { code: "KeyK", ctrlKey: true })).toEqual([false, [0, 0, 0]]);
  expect(press("k", { metaKey: true })).toEqual([true, [0, 1, 0]]);

  computer.mockReturnValue("Windows NT 10.0");
  expect(press("j", { ctrlKey: true })).toEqual([true, [1, 1, 0]]);
  expect(press("k", { ctrlKey: true })).toEqual([true, [1, 2, 0]]);
  expect(press("д", { code: "KeyL", ctrlKey: true })).toEqual([true, [1, 2, 1]]);
});
