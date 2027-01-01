// @vitest-environment happy-dom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startAppLog, stopAppLog } from "../../lib/appLog";
import { api } from "../../lib/client";
import * as cutStream from "../../lib/cutStream";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { joinClock } from "../../lib/joinClock";
import { reportPlaybackRenderProgress, resetPlaybackProgress } from "../../lib/playbackProgress";
import { player } from "../../lib/player";
import { applyOps, emptyTimeline, makeMediaClip, type Timeline } from "@scarlet/timeline";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { setPlaybackScope, useCaughtUpStore, useShownCutStore } from "../../stores/shownCut";
import { CutStream } from "./CutStream";

const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
const timeline = db.timelines[project.head!]!;
let root: Root;
let container: HTMLDivElement;
let log: { line: string; level: string }[];
const initial = usePlayerStore.getState();
const onStart = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePlayerStore.setState({ time: 4, rate: 1, playing: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onStart.mockClear();
  log = [];
  // An element with nothing to play yet doesn't report that it is playing; the test's own events say when it does.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => new Promise(() => {}));
  startAppLog((lines, level) => log.push(...lines.map(line => ({ line, level }))));
});

afterEach(async () => {
  await act(async () => root.unmount());
  stopAppLog();
  container.remove();
  usePlayerStore.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (proposed = false) => act(async () => root.render(<CutStream project={project} timeline={timeline} version={project.head!} onStart={onStart} proposed={proposed} />));
const video = () => container.querySelector("video")!;
const alert = () => container.querySelector('[role="alert"]')?.textContent;
/** Whether the player marks its video as waiting for a section. The monitor's play button shows that, in place of its icon. */
const waiting = () => video().hasAttribute("data-waiting");
const button = () => container.querySelector("button");
const posterOf = () => video().getAttribute("poster")!;

it("keeps the player mounted and reports the playback budget for an older timeline", async () => {
  const old = structuredClone(timeline);
  old.tracks[0]!.clips[0]!.timelineIn = 86_401;
  const open = vi.spyOn(cutStream, "openCutStream");
  await act(async () => root.render(<CutStream project={project} timeline={old} version={project.head!} onStart={onStart} />));
  expect(alert()).toMatch(/24 hours/);
  expect(video()).toBeTruthy();
  await act(async () => player.play());
  expect(open).not.toHaveBeenCalled();
});
/** The stream's lines in the log, without their clock. */
const streamLines = () => log.filter(l => l.line.includes(" stream ")).map(l => [l.level, l.line.replace(/^\[playback\] \S+ \+\d+ms /, "")]);
type Opened = { start: number; fail(reason: unknown): void; session: ReturnType<typeof cutStream.openCutStream> };
/** The engine's stream, standing in: it opens, and can be told to fail later. */
const streams = () => {
  const opened: Opened[] = [];
  const open = vi.spyOn(cutStream, "openCutStream").mockImplementation((video, _ranges, start, _load, fail) => {
    const session = { bufferThrough: vi.fn(async () => {}), seek: vi.fn(), finishSeek: vi.fn(), dispose: vi.fn(), sourceTime: () => video.currentTime };
    opened.push({ start, fail, session });
    return session;
  });
  return { open, opened };
};

it("opens the stream on the first play, from where the editor is, and says a section is on its way", async () => {
  const { open, opened } = streams();
  await show();
  expect(video().getAttribute("aria-label")).toBe("The video");
  // Nothing is asked of the engine until the editor plays.
  expect(open).not.toHaveBeenCalled();
  expect([waiting(), button()]).toEqual([false, null]);
  await act(async () => player.play());
  expect(onStart).toHaveBeenCalledTimes(1);
  expect(opened.map(o => o.start)).toEqual([4]);
  // It draws nothing of its own over the picture: the play button would cover it.
  expect([waiting(), container.querySelector('[role="status"]')]).toEqual([true, null]);
  // Playing again while it is open doesn't open a second stream.
  await act(async () => player.play());
  expect(open).toHaveBeenCalledTimes(1);
  await act(async () => { video().dispatchEvent(new Event("playing")); });
  expect(waiting()).toBe(false);
  // A section that isn't in yet says so again, and goes once it can play.
  await act(async () => { video().dispatchEvent(new Event("waiting")); });
  expect(waiting()).toBe(true);
  await act(async () => { video().dispatchEvent(new Event("canplay")); });
  expect(waiting()).toBe(false);
  // Seeks go to the stream that is open, and it is closed with the player.
  await act(async () => player.seek(9));
  expect(opened[0]!.session.seek).toHaveBeenCalledWith(9);
  vi.spyOn(opened[0]!.session, "sourceTime").mockReturnValue(9);
  vi.spyOn(video(), "readyState", "get").mockReturnValue(1);
  await act(async () => { video().currentTime = 4; video().dispatchEvent(new Event("seeked")); });
  expect(usePlayerStore.getState().time).toBe(9);
  await act(async () => root.render(null));
  expect(opened[0]!.session.dispose).toHaveBeenCalledTimes(1);
});

it.each([false, true])("marks the joined audition as loading through its last required fragment (cancel: %s)", async cancel => {
  const { opened } = streams();
  const cut = { start: 5, end: 7 };
  await act(async () => root.render(<CutStream project={project} timeline={timeline} version={project.head!} onStart={onStart}
    joins={joinClock([cut], 30)} />));
  await act(async () => player.prepare());
  const session = opened[0]!.session;
  let finish!: () => void;
  let reportProgress!: (done: number, total: number) => void;
  vi.spyOn(session, "bufferThrough").mockImplementation((_start, _end, signal, onProgress) => new Promise<void>((resolve, reject) => {
    finish = resolve;
    reportProgress = (done, total) => onProgress?.(done, total);
    onProgress?.(0, 2);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  let release!: () => void;
  try {
    await act(async () => { release = player.audition({ start: 3, end: 10, skips: [{ ...cut, removed: true }] }, 30); });
    await act(async () => {
      video().dispatchEvent(new Event("loadeddata"));
      video().dispatchEvent(new Event("canplay"));
    });
    expect(waiting()).toBe(true);
    expect(video().dataset.waitStage).toBe("rendering");
    expect(video().dataset.waitProgress).toBe("0/2");
    await act(async () => { reportProgress(1, 2); });
    expect(video().dataset.waitProgress).toBe("1/2");
    await act(async () => { if (cancel) player.toggle(); else finish(); });
    expect(waiting()).toBe(false);
    expect(video().dataset.waitStage).toBeUndefined();
    expect(video().dataset.waitProgress).toBeUndefined();
    expect(video().play).toHaveBeenCalledTimes(cancel ? 0 : 1);
  } finally { await act(async () => release?.()); }
});

it("says why a stream that couldn't open didn't, logs it as a failure, and opens one again on Retry", async () => {
  const open = vi.spyOn(cutStream, "openCutStream").mockImplementation(() => { throw new Error("This device cannot play segmented previews."); });
  await show();
  await act(async () => player.play());
  expect(alert()).toBe("This device cannot play segmented previews.");
  expect(button()?.textContent?.trim()).toBe("Retry");
  // The stream never existed to log its own failure, so the player does: once, at a level a search for failures finds.
  expect(streamLines()).toEqual([["warn", `stream open-failed version=${project.head} sections=${open.mock.calls[0]![1].length} error="Error: This device cannot play segmented previews."`]]);
  // Retry is play: it asks for a stream again.
  const { opened } = streams();
  await act(async () => button()!.click());
  expect(opened).toHaveLength(1);
  expect(alert()).toBeUndefined();
  expect(waiting()).toBe(true);
  expect(streamLines()).toHaveLength(1);
});

it("says why a stream that failed part-way did, without logging what the stream already logged, and retries with a new one", async () => {
  const { opened } = streams();
  await show();
  await act(async () => player.play());
  await act(async () => { video().dispatchEvent(new Event("play")); });
  expect(usePlayerStore.getState().playing).toBe(true);
  // The stream has let go of its video by then: paused and emptied, it never says `pause`.
  await act(async () => opened[0]!.fail(new Error("Couldn’t load the preview file.")));
  expect(alert()).toBe("Couldn’t load the preview file.");
  expect(button()?.textContent?.trim()).toBe("Retry");
  expect(streamLines()).toEqual([]);
  expect(usePlayerStore.getState().playing).toBe(false);
  await act(async () => button()!.click());
  expect(opened).toHaveLength(2);
  expect(alert()).toBeUndefined();
});

it.each([
  ["planned", "24 hours"],
  ["opened", "cannot play"],
])("doesn't say it plays a video that can't be %s", async (what, why) => {
  // A video with nothing to play says that it plays, and waits for good.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event("play"));
    return new Promise(() => {});
  });
  vi.spyOn(cutStream, "openCutStream").mockImplementation(() => { throw new Error("This device cannot play segmented previews."); });
  const shown = structuredClone(timeline);
  if (what === "planned") shown.tracks[0]!.clips[0]!.timelineIn = 86_401;
  await act(async () => root.render(<CutStream project={project} timeline={shown} version={project.head!} onStart={onStart} />));
  for (const press of ["play", "shuttleForward"] as const) {
    await act(async () => player[press]());
    expect(alert()).toContain(why);
    expect([usePlayerStore.getState().playing, usePlayerStore.getState().shuttleRate]).toEqual([false, 0]);
  }
});

it("leaves the side that is playing alone when the stream waiting behind it fails", async () => {
  const { opened } = streams();
  await act(async () => root.render(<CutStream project={project} timeline={timeline} version={project.head!} onStart={onStart} parkedAt={4} />));
  const other = document.createElement("video");
  player.attach(other);
  try {
    other.dispatchEvent(new Event("play"));
    await act(async () => opened[0]!.fail(new Error("Couldn’t load the preview file.")));
    expect(usePlayerStore.getState().playing).toBe(true);
  } finally { player.detach(); }
});

it("opens the stream at the shuttle's speed, not the one chosen before it", async () => {
  const { opened } = streams();
  usePlayerStore.setState({ rate: 2 });
  await show();
  await act(async () => player.shuttleForward());
  expect(opened).toHaveLength(1);
  expect([usePlayerStore.getState().shuttleRate, video().playbackRate]).toEqual([1, 1]);
});

it("waits for play before opening a suggested video at the current time", async () => {
  const { opened } = streams();
  usePlayerStore.setState({ time: 7 });
  await show(true);
  expect(video().getAttribute("aria-label")).toBe("Suggested video");
  expect(onStart).not.toHaveBeenCalled();
  expect(opened).toEqual([]);
  expect(usePlayerStore.getState().time).toBe(7);
  await act(async () => player.play());
  expect(onStart).toHaveBeenCalledTimes(1);
  expect(opened.map(o => o.start)).toEqual([7]);
  expect(waiting()).toBe(true);
  await act(async () => { video().dispatchEvent(new Event("loadeddata")); });
  expect([waiting(), button()]).toEqual([false, null]);
});

it("keeps the open stream through a project update that leaves the frame rate as it was", async () => {
  const { open, opened } = streams();
  await show();
  await act(async () => player.play());
  expect(open).toHaveBeenCalledTimes(1);
  // Media processing paused, or the socket reconnected: the project and its settings are new objects, nothing else is.
  await act(async () => root.render(<CutStream project={{ ...project, settings: { ...project.settings }, mediaPaused: true }} timeline={timeline} version={project.head!} onStart={onStart} />));
  expect(opened[0]!.session.dispose).not.toHaveBeenCalled();
  await act(async () => player.play());
  expect(open).toHaveBeenCalledTimes(1);
  // A new frame rate plans the stream again.
  await act(async () => root.render(<CutStream project={{ ...project, settings: { ...project.settings, fps: 25 } }} timeline={timeline} version={project.head!} onStart={onStart} />));
  expect(opened[0]!.session.dispose).toHaveBeenCalledTimes(1);
});

it("requests a monitor poster only for the visible side and cancels it when parked again", async () => {
  streams();
  const fetchFrame = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetchFrame);
  const display = (parkedAt?: number) => act(async () => root.render(
    <CutStream project={project} timeline={timeline} version={project.head!} onStart={onStart} parkedAt={parkedAt} />));
  await display(8);
  expect(fetchFrame).not.toHaveBeenCalled();
  expect(posterOf()).toBeNull();
  await display();
  expect(fetchFrame).toHaveBeenCalledOnce();
  await display(9);
  expect(fetchFrame.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  expect(fetchFrame).toHaveBeenCalledOnce();
});

it("promotes the parked stream when the cut opens from another copy of its timeline", async () => {
  const { open, opened } = streams();
  await act(async () => root.render(<CutStream project={project} timeline={timeline} version={project.head!} onStart={onStart} parkedAt={4} />));
  const parked = video();
  expect(player.element()).not.toBe(parked);
  expect(open).toHaveBeenCalledOnce();
  await act(async () => root.render(<CutStream project={project} timeline={structuredClone(timeline)} version={project.head!} onStart={onStart} />));
  expect(player.element()).toBe(parked);
  await act(async () => player.prepare());
  expect(open).toHaveBeenCalledOnce();
  expect(opened[0]!.session.dispose).not.toHaveBeenCalled();
});

it("plays on through a new version of the working cut, from where the editor was", async () => {
  const { open, opened } = streams();
  await show();
  await act(async () => player.play());
  const el = video();
  const paused = vi.spyOn(el, "paused", "get").mockReturnValue(false);
  // Closing a stream stops its video, as the engine's does.
  vi.mocked(opened[0]!.session.dispose).mockImplementation(() => { paused.mockReturnValue(true); });
  // An edit lands while the cut plays.
  await act(async () => root.render(<CutStream project={project} timeline={timeline} version="next" onStart={onStart} />));
  expect(opened[0]!.session.dispose).toHaveBeenCalledTimes(1);
  expect(player.element()).toBe(el);
  expect(open).toHaveBeenCalledTimes(2);
  expect(opened[1]!.start).toBe(4);
  expect(el.play).toHaveBeenCalledTimes(2);
  // Paused by the editor, the next version stays paused.
  await act(async () => player.pause());
  await act(async () => root.render(<CutStream project={project} timeline={timeline} version="later" onStart={onStart} />));
  expect(open).toHaveBeenCalledTimes(2);
  expect(el.play).toHaveBeenCalledTimes(2);
});

it("shows the video as it plays before it plays: every layer at the playhead, not the top clip's footage", async () => {
  // A screen with the camera inset over it is the video's picture there. The camera's own footage is not.
  const fetchFrame = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetchFrame);
  const framed = structuredClone(timeline);
  const camera = framed.tracks.find(t => t.kind === "video")!;
  framed.tracks.push({ ...camera, id: "inset", clips: camera.clips.map(c => ({ ...c, id: `${c.id}_inset`, transform: { x: 0.3, y: 0.3, scale: 0.3, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } })) });
  await act(async () => root.render(<CutStream project={project} timeline={framed} version="framed" onStart={onStart} />));
  const poster = new URL(String(fetchFrame.mock.calls[0]![0]));
  expect(posterOf()).toBeNull();
  expect(poster.pathname).toMatch(new RegExp(`/projects/${PRJ}/versions/framed/frame$`));
  expect(poster.searchParams.get("view")).toBe("monitor");
  expect(poster.searchParams.get("frame")).toBe(String(Math.floor(4 * project.settings.fps)));
});

it("keeps the picture up while a version saved during a pause loads its own", async () => {
  const first = new Blob(["before"]), second = new Blob(["after"]);
  let finish!: (value: Response) => void;
  const next = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({ ok: true, blob: async () => first }).mockReturnValueOnce(next));
  const urls = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:held").mockReturnValueOnce("blob:second");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  await act(async () => root.render(<CutStream project={project} timeline={timeline} version="before" onStart={onStart} />));
  expect(posterOf()).toBe("blob:first");
  await act(async () => root.unmount());
  expect(revoke).toHaveBeenCalledWith("blob:first");
  root = createRoot(container);
  await act(async () => root.render(<CutStream project={project} timeline={timeline} version="after" onStart={onStart} />));
  expect(posterOf()).toBe("blob:held");
  expect(urls.mock.calls[1]![0]).toBe(first);
  await act(async () => finish({ ok: true, blob: async () => second } as Response));
  expect(posterOf()).toBe("blob:second");
  expect(urls.mock.calls[2]![0]).toBe(second);
  expect(revoke).toHaveBeenCalledWith("blob:held");
});

it("asks only for the frame at a saved place restored as the project opens", async () => {
  const fetchFrame = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetchFrame);
  usePlayerStore.setState({ time: 0 });
  // The workspace restores the place in a layout effect, after its player has rendered.
  function Workspace() {
    useLayoutEffect(() => usePlayerStore.setState({ time: 4 }), []);
    return <CutStream project={project} timeline={timeline} version={project.head!} onStart={onStart} />;
  }
  await act(async () => root.render(<Workspace />));
  expect(fetchFrame.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("frame"))).toEqual([String(Math.floor(4 * project.settings.fps))]);
});

it("cancels superseded posters and releases the last one on returning to Projects", async () => {
  const requests: AbortSignal[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>((_, init) => {
    requests.push(init!.signal!);
    return new Promise(() => {});
  }));
  usePlayerStore.setState({ time: 8 });
  for (let i = 0; i < 9; i++) {
    await act(async () => root.render(<CutStream project={project} timeline={timeline} version={`save-${i}`} onStart={onStart} />));
    expect(requests.filter(r => !r.aborted)).toHaveLength(1);
    // The video must not make its own uncancellable request, even for the first picture.
    expect(posterOf()).toBeNull();
  }
  expect(requests).toHaveLength(9);
  await act(async () => root.render(null));
  expect(requests.every(r => r.aborted)).toBe(true);
});

it("releases a slow poster request as soon as the video can show a frame", async () => {
  streams();
  const fetchFrame = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetchFrame);
  await show();
  await act(async () => player.play());
  const signal = fetchFrame.mock.calls[0]![1]!.signal!;
  expect(signal.aborted).toBe(false);
  await act(async () => { video().dispatchEvent(new Event("loadeddata")); });
  expect(signal.aborted).toBe(true);
  expect(fetchFrame).toHaveBeenCalledOnce();
});

it("publishes live playback render progress on data-wait-fraction and auto-prepares when catching up on pause", async () => {
  resetPlaybackProgress();
  const { opened } = streams();
  const canvas = document.createElement("canvas");
  useCaughtUpStore.setState({
    caughtUp: { id: 1, from: timeline, to: timeline, time: 4, frame: { canvas, video: document.createElement("video") } },
  });
  try {
    await show();
    // Mounting the new working cut while catching up on pause immediately prepares the current section.
    expect(opened).toHaveLength(1);
    expect(waiting()).toBe(true);
    expect(video().dataset.waitStage).toBe("rendering");
    expect(video().dataset.waitFraction).toBeUndefined();

    // Live playback render progress for the section covering 4s flows directly onto `data-wait-fraction`.
    const ranges = vi.mocked(cutStream.openCutStream).mock.calls[0]![1];
    const index = ranges.findIndex(r => 4 >= r.start && 4 < r.end);
    const targetIndex = index >= 0 ? index : 0;
    opened[0]!.session.waitingState = () => ({ ranges, first: targetIndex, last: targetIndex, isReady: () => false });
    await act(async () => {
      reportPlaybackRenderProgress({
        projectId: project.id,
        version: project.head!,
        kind: "playback",
        state: "running",
        range: ranges[targetIndex]!,
        progress: 0.64,
      });
    });
    expect(video().dataset.waitFraction).toBe("0.640");

    await act(async () => { video().dispatchEvent(new Event("canplay")); });
    expect(waiting()).toBe(false);
    expect(video().dataset.waitFraction).toBeUndefined();
  } finally {
    useCaughtUpStore.setState({ caughtUp: undefined, waiting: undefined });
    resetPlaybackProgress();
  }
});

describeLiveEditIntegration();

function describeLiveEditIntegration() {
  const initialProject = useProjectStore.getState();

  function longTimeline(version = "v1", duration = 60): Timeline {
    const tl = emptyTimeline(project.id);
    tl.version = version;
    const videoTrack = tl.tracks.find(t => t.kind === "video")!;
    videoTrack.clips.push(makeMediaClip("med_1", 0, duration, 0, { id: "clip_main", volume: 1 }));
    return tl;
  }

  function addCaption(tl: Timeline, start: number, end: number, version: string): Timeline {
    const next = structuredClone(tl);
    next.version = version;
    next.tracks.push({
      id: `cap_track_${version}`,
      kind: "caption",
      name: "Captions",
      muted: false,
      hidden: false,
      clips: [{ id: `cap_${version}`, kind: "caption", timelineIn: start, timelineOut: end, text: "Later", enabled: true }],
    });
    return next;
  }

  function mountLive(tl: Timeline) {
    const curProject = { ...project, head: tl.version };
    const current = { id: curProject.id, project: curProject, timeline: tl, media: curProject.media, changes: [], notes: [], tasks: [], renders: [], taskEvents: {} } as unknown as ProjectData;
    function LiveHost() {
      const shown = useShownCutStore();
      return <CutStream project={curProject} timeline={shown.timeline ?? tl} version={shown.head ?? tl.version} onStart={onStart} />;
    }
    return act(async () => {
      useProjectStore.setState({ current });
      setPlaybackScope("working");
      root.render(<LiveHost />);
    });
  }

  async function cleanupLive() {
    await act(async () => {
      root.render(null);
      setPlaybackScope("review");
      useCaughtUpStore.setState({ caughtUp: undefined, waiting: false });
      useProjectStore.setState(initialProject, true);
    });
  }

  function saveTimeline(next: Timeline) {
    const cur = useProjectStore.getState().current!;
    useProjectStore.setState({ current: { ...cur, project: { ...cur.project, head: next.version }, timeline: next } });
  }

  it("prepares both sides of the paused playhead after each save without covering the picture or starting playback", async () => {
    vi.useFakeTimers();
    const prepare = vi.spyOn(api, "preparePlayback").mockImplementation(() => new Promise(() => {}));
    const startBuffer = vi.fn();
    const open = vi.spyOn(cutStream, "openCutStream").mockImplementation((_el, _ranges, start) => ({
      startBuffer, bufferThrough: vi.fn(), seek() {}, finishSeek() {}, dispose() {}, sourceTime: () => start,
    }));
    try {
      const first = longTimeline("first", 100);
      first.tracks.find(t => t.kind === "video")!.clips[0] = makeMediaClip("med_1", 3.4, 100, 0);
      usePlayerStore.setState({ time: 76.529, playing: false, rate: 1 });
      await mountLive(first);
      const second = addCaption(first, 74, 76, "second");
      await act(async () => saveTimeline(second));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(prepare).toHaveBeenCalledExactlyOnceWith(project.id, "second", [72.6, 76.6], expect.any(AbortSignal), true);
      const pending = prepare.mock.calls[0]![3];
      const third = addCaption(second, 75, 76, "third");
      await act(async () => saveTimeline(third));
      expect(pending.aborted).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(prepare).toHaveBeenLastCalledWith(project.id, "third", [72.6, 76.6], expect.any(AbortSignal), true);
      expect(open).not.toHaveBeenCalled();
      expect(waiting()).toBe(false);
      expect(video().play).not.toHaveBeenCalled();
      await act(async () => player.play());
      expect(prepare.mock.calls[1]![3].aborted).toBe(false);
      expect(open.mock.calls[0]![2]).toBe(76.529);
      expect(startBuffer).toHaveBeenCalledWith(open.mock.calls[0]![1].find(r => r.start === 72.6));
    } finally { await cleanupLive(); vi.useRealTimers(); }
  });

  it("reserves no work mid-section and releases the paused pair as soon as the editor seeks away", async () => {
    vi.useFakeTimers();
    const prepare = vi.spyOn(api, "preparePlayback").mockImplementation(() => new Promise(() => {}));
    try {
      const first = longTimeline();
      usePlayerStore.setState({ time: 2.75, playing: false, rate: 1 });
      await mountLive(first);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(prepare).not.toHaveBeenCalled();
      // At 1.5× the same boundary is now less than a second of watching away.
      await act(async () => {
        usePlayerStore.setState({ rate: 1.5 });
        saveTimeline(addCaption(first, 20, 22, "second"));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(prepare).toHaveBeenCalledExactlyOnceWith(project.id, "second", [0, 4], expect.any(AbortSignal), true);
      const signal = prepare.mock.calls[0]![3];
      expect(signal.aborted).toBe(false);
      await act(async () => usePlayerStore.getState().setTime(18, true));
      expect(signal.aborted).toBe(true);
    } finally { await cleanupLive(); vi.useRealTimers(); }
  });

  it("finishes the first playback request while later edits keep arriving faster than the render", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const buffer = Object.assign(new EventTarget(), {
      timestampOffset: 0,
      updating: false,
      appendBuffer() {
        starts.push(buffer.timestampOffset);
        queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
      },
    });
    let source!: FakeSource;
    class FakeSource extends EventTarget {
      static isTypeSupported = () => true;
      constructor() { super(); source = this; }
      addSourceBuffer = () => buffer;
      readyState = "open";
      duration = 0;
    }
    vi.stubGlobal("MediaSource", FakeSource);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fakeStream");
    vi.spyOn(api, "fileUrl").mockImplementation(path => "https://scarlet.invalid/api" + path);
    const first: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init: RequestInit) => {
      if (!String(input).includes("/renders?")) return new Response("poster");
      if (JSON.parse(String(init.body)).range.start === 0) first.push(init.signal!);
      await new Promise(resolve => setTimeout(resolve, 1200));
      init.signal!.throwIfAborted();
      return new Response(new Uint8Array([1]));
    }));
    try {
      let current = longTimeline("v1", 100);
      usePlayerStore.setState({ time: 0, playing: false, playbackReady: false, rate: 1 });
      await mountLive(current);
      const el = video();
      const paused = vi.spyOn(el, "paused", "get").mockReturnValue(true);
      vi.spyOn(el, "readyState", "get").mockReturnValue(0);
      await act(async () => {
        player.play();
        paused.mockReturnValue(false);
        el.dispatchEvent(new Event("play"));
        source.dispatchEvent(new Event("sourceopen"));
      });
      expect(usePlayerStore.getState().playing).toBe(true);
      expect(usePlayerStore.getState().playbackReady).toBe(false);
      for (let i = 0; i < 8; i++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
        current = addCaption(current, 30 + 2 * i, 31 + 2 * i, "save" + i);
        await act(async () => saveTimeline(current));
        expect(useShownCutStore.getState().head).toBe(current.version);
        if (i >= 2) expect(starts[0]).toBe(0);
      }
      expect(first).toHaveLength(1);
      expect(first[0]!.aborted).toBe(false);
    } finally { await cleanupLive(); vi.useRealTimers(); }
  });

  function mockLiveSession() {
    let shift = 0;
    const update = vi.fn((_ranges, _load, opts: { delta: number }) => { shift += opts.delta; });
    const dispose = vi.fn();
    const open = vi.spyOn(cutStream, "openCutStream").mockImplementation((el, _ranges, start) => {
      el.currentTime = start;
      return {
        bufferThrough: vi.fn(async () => {}),
        seek: vi.fn(),
        finishSeek: vi.fn(),
        dispose,
        sourceTime: () => el.currentTime + shift,
        update,
        clockShift: () => shift,
        isCurrentReady: () => true,
        canLiveUpdate: () => true,
      };
    });
    return { open, update, dispose };
  }

  it("updates an open CutStream in place for an edit safely ahead without pausing or restarting", async () => {
    try {
      const { open, update, dispose } = mockLiveSession();
      const v1 = longTimeline("v1", 60);
      usePlayerStore.setState({ time: 10, rate: 1, playing: false });
      await mountLive(v1);
      await act(async () => player.play());
      const el = video();
      vi.spyOn(el, "paused", "get").mockReturnValue(false);
      vi.spyOn(el, "readyState", "get").mockReturnValue(4);
      await act(async () => { usePlayerStore.setState({ playing: true }); });
      expect(open).toHaveBeenCalledTimes(1);

      const v2 = addCaption(v1, 35, 40, "v2");
      await act(async () => saveTimeline(v2));

      expect(useShownCutStore.getState().head).toBe("v2");
      expect(useCaughtUpStore.getState().waiting).toBeFalsy();
      expect(update).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(1);
      expect(video()).toBe(el);
    } finally {
      await cleanupLive();
    }
  });

  it("absorbs an earlier cut with a live clock shift and resyncs cleanly on pause or seek", async () => {
    try {
      const { update, dispose } = mockLiveSession();
      const v1 = longTimeline("v1", 60);
      usePlayerStore.setState({ time: 21.5, rate: 1, playing: false });
      await mountLive(v1);
      await act(async () => player.play());
      const el = video();
      const pausedSpy = vi.spyOn(el, "paused", "get").mockReturnValue(false);
      vi.spyOn(el, "readyState", "get").mockReturnValue(4);
      await act(async () => { usePlayerStore.setState({ playing: true }); });

      // Cut 3 seconds before the playhead while playing at 21.5s -> shifts live to 18.5s without restarting.
      const v2 = { ...applyOps(v1, [{ op: "rippleDelete", start: 4, end: 7 }]), version: "v2" };
      await act(async () => saveTimeline(v2));

      expect(useShownCutStore.getState().head).toBe("v2");
      expect(useCaughtUpStore.getState().waiting).toBeFalsy();
      expect(update).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      expect(el.currentTime).toBe(21.5);
      expect(usePlayerStore.getState().time).toBeCloseTo(18.5, 3);
      expect(usePlayerStore.getState().duration).toBeCloseTo(57, 3);

      // Pausing cleanly disposes the shifted stream and prepares a zero-shift stream without flashing a notice.
      pausedSpy.mockReturnValue(true);
      await act(async () => {
        usePlayerStore.setState({ playing: false });
        await Promise.resolve();
      });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(useCaughtUpStore.getState().caughtUp?.noticeAt).toBeUndefined();
      expect(usePlayerStore.getState().time).toBeCloseTo(18.5, 3);
    } finally {
      await cleanupLive();
    }
  });

  it("holds back and asks to pause when an edit touches what is currently playing", async () => {
    try {
      const { open, update, dispose } = mockLiveSession();
      const v1 = longTimeline("v1", 60);
      usePlayerStore.setState({ time: 10, rate: 1, playing: false });
      await mountLive(v1);
      await act(async () => player.play());
      const el = video();
      vi.spyOn(el, "paused", "get").mockReturnValue(false);
      vi.spyOn(el, "readyState", "get").mockReturnValue(4);
      await act(async () => { usePlayerStore.setState({ playing: true }); });

      // Caption right over the playhead at 10s would interrupt playback -> hold back!
      const v2 = addCaption(v1, 9, 13, "v2");
      await act(async () => saveTimeline(v2));

      expect(useShownCutStore.getState().head).toBe("v1");
      expect(useCaughtUpStore.getState().waiting).toBe(true);
      expect(update).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      await cleanupLive();
    }
  });

  it("brings in an edit saved after the stream ran into missing footage", async () => {
    try {
      const { opened } = streams();
      const v1 = longTimeline("v1", 60);
      usePlayerStore.setState({ time: 10, rate: 1, playing: false });
      await mountLive(v1);
      await act(async () => player.play());
      await act(async () => { video().dispatchEvent(new Event("play")); });
      await act(async () => opened[0]!.fail(new Error("Couldn’t find the footage.")));
      expect(alert()).toBe("Couldn’t find the footage.");

      await act(async () => saveTimeline(addCaption(v1, 9, 13, "v2")));
      expect(useShownCutStore.getState().head).toBe("v2");
      expect(useCaughtUpStore.getState().waiting).toBeFalsy();
      expect(alert()).toBeUndefined();
    } finally {
      await cleanupLive();
    }
  });
}

it("restores a paused tab's exact poster without requesting it again or borrowing the outgoing clock", async () => {
  const tab = {};
  const fetchFrame = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("tab A")).mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetchFrame);
  const urls = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:paused");
  const showTab = (at: number) => act(async () => root.render(<CutStream project={project} timeline={timeline}
    version="paused-tab" onStart={onStart} tab={tab} openingTime={at} />));
  await showTab(8);
  expect(new URL(String(fetchFrame.mock.calls[0]![0])).searchParams.get("frame")).toBe(String(Math.floor(8 * project.settings.fps)));
  expect(posterOf()).toBe("blob:paused");
  await act(async () => root.render(null));
  usePlayerStore.setState({ time: 21 });
  await showTab(8);
  expect(posterOf()).toBe("blob:paused");
  expect(urls.mock.calls[1]![0]).toBe(urls.mock.calls[0]![0]);
  expect(fetchFrame).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  await showTab(18);
  expect(posterOf()).toBeNull();
  expect(fetchFrame).toHaveBeenCalledTimes(2);
});
