// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SourceCacheStatus, Task } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore } from "../../stores/project";
import { CachingMenuItem, MediaMenuItem, useVideoCaching } from "./MediaMenuItems";
import { cachePercent, useSourceCaches } from "./sourceCaches";

const initial = useProjectStore.getState();
const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
// The fixture's video was read and already has its transcript.
const video = (id: string, extra: Partial<MediaAsset> = {}): MediaAsset => ({ ...db.media[PRJ]!.find(m => m.kind === "video")!, id, name: `${id}.mov`, ...extra });
const transcription = (mediaId: string, state: Task["state"]): Task => ({
  ...db.tasks[0]!, id: `transcribe-${mediaId}`, projectId: PRJ, kind: "transcribe", agent: "api", context: { mediaId },
  state, instruction: `Transcribe ${mediaId}`,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useProjectStore.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(media: MediaAsset[], tasks: Task[] = [], onOpen = vi.fn(), mediaPaused = false, importing = 0, importFailed = false, close = vi.fn()) {
  // Inside act, so a test can show the rows again with other files or tasks.
  await act(async () => useProjectStore.setState({ current: {
    id: PRJ, project: { ...project, mediaPaused }, timeline: null, media, changes: [], notes: [], renders: [], tasks, taskEvents: {}, versions: [],
  } }));
  await act(async () => root.render(<>
    <MediaMenuItem importing={importing} importFailed={importFailed} onOpen={onOpen} close={close} />
    <CachingFigure />
    <CachingMenuItem close={close} />
  </>));
  await act(async () => {});
  return container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[0]!;
}
/** What the menu's Media row says while videos cache. */
function CachingFigure() {
  const { label } = useVideoCaching();
  return label ? <span className="caching-figure">{label}</span> : null;
}
/** What the row's mark says, for someone who can't see it. */
const mark = (row: Element) => row.querySelector(".menu-dot")?.getAttribute("aria-label") ?? null;
/** All menu rows after Media (Pause / Resume media processing). */
const extraMenuRows = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].slice(1);

it("shares cache reads between views and leaves both idle when a poll returns the same statuses", async () => {
  await show([video("cam")]);
  await act(async () => root.render(null));
  const reads = vi.mocked(api.sourceCaches).mockClear().mockImplementation(async () => ({ caches: [{ mediaId: "cam", state: "ready" }] }));
  const paint = vi.fn();
  function View() { useSourceCaches(); paint(); return null; }
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<><View /><View /></>));
    expect(reads).toHaveBeenCalledTimes(1);
    paint.mockClear();
    await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, taskEvents: { working: [] } } })));
    expect(reads).toHaveBeenCalledTimes(1);
    // With nothing caching, store changes say when to read, so the poll only checks in once a minute.
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(reads).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    expect(reads).toHaveBeenCalledTimes(2);
    expect(paint).not.toHaveBeenCalled();
    await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: 1 } } })));
    expect(reads).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.render(null));
    vi.useRealTimers();
  }
});

it("is only the word Media, with no mark, while every file was read and has its transcript", async () => {
  // A transcription that failed before the transcript was made is no longer a problem.
  const row = await show([video("cam"), video("mic")], [transcription("mic", "failed")]);
  expect(row.textContent).toBe("Media");
  expect(mark(row)).toBeNull();
  expect(row.getAttribute("aria-description")).toBeNull();
  expect(extraMenuRows()).toHaveLength(0);
});

it("marks the Media row when a file couldn't be read, and names the file", async () => {
  const row = await show([video("cam"), video("broken", { status: "failed" })]);
  expect(row.textContent).toBe("Media");
  expect(mark(row)).toBe("Couldn’t read broken.mov");
  expect(row.getAttribute("aria-description")).toBe("Couldn’t read broken.mov");
});

it("marks the Media row when a linked source file is missing", async () => {
  const row = await show([video("cam"), video("external", { storage: "linked", missing: true })]);
  expect(row.textContent).toBe("Media");
  expect(mark(row)).toBe("Missing file: external.mov");
  expect(row.getAttribute("aria-description")).toBe("Missing file: external.mov");
});

it("marks the Media row when a transcription stopped and the recording still has no transcript", async () => {
  const row = await show([video("cam", { transcriptId: undefined }), video("mic")], [transcription("cam", "failed")]);
  expect(mark(row)).toBe("Transcription stopped for cam.mov");
});

it("counts the files instead of naming one when several have a problem", async () => {
  const row = await show([video("cam", { transcriptId: undefined }), video("broken", { status: "failed" })], [transcription("cam", "failed")]);
  expect(row.querySelectorAll(".menu-dot")).toHaveLength(1);
  expect(mark(row)).toBe("2 files need attention");
});

it("marks the Media row when a file failed to import, and names a file the project couldn't read ahead of that", async () => {
  // A failed import never became one of the project's files: Media's list of imports is all that says why.
  const row = await show([video("cam")], [], vi.fn(), false, 0, true);
  expect(row.textContent).toBe("Media");
  expect(mark(row)).toBe("Some files need attention");
  expect(row.getAttribute("aria-description")).toBe("Some files need attention");
  expect(mark(await show([video("cam"), video("broken", { status: "failed" })], [], vi.fn(), false, 0, true))).toBe("Couldn’t read broken.mov");
});

it("puts the problem ahead of the caching line on hover, and opens Media on a click", async () => {
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }] });
  const onOpen = vi.fn(), close = vi.fn();
  const row = await show([video("cam"), video("broken", { status: "failed" })], [], onOpen, false, 0, false, close);
  expect(row.getAttribute("aria-description")).toBe("Couldn’t read broken.mov. Video cached for playback");
  await act(async () => row.click());
  expect(close).toHaveBeenCalledOnce();
  expect(onOpen).toHaveBeenCalledOnce();
});

it("leaves a transcription the pause stopped unmarked while the project is paused", async () => {
  const media = [video("cam", { transcriptId: undefined })];
  const stopped = { ...transcription("cam", "failed"), interrupted: true };
  // It starts again on resume, so there is nothing for the editor to deal with.
  expect(mark(await show(media, [stopped], vi.fn(), true))).toBeNull();
  // One that failed by itself is still a problem while paused, and so is a cut-off one once the project isn't.
  expect(mark(await show(media, [transcription("cam", "failed")], vi.fn(), true))).toBe("Transcription stopped for cam.mov");
  expect(mark(await show(media, [stopped]))).toBe("Transcription stopped for cam.mov");
});

it("says Paused and offers Resume for as long as the project is paused, whatever its videos are doing", async () => {
  const updateProject = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ updateProject });
  const rows = () => extraMenuRows().map(row => row.textContent);
  // Resume stays available while the project is paused, even after every video finishes caching.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }] });
  const row = await show([video("cam")], [], vi.fn(), true);
  // The menu's row says what it resumes: the chat's own Pause and Resume are for editing.
  expect([rows(), row.querySelector(".menu-value")?.textContent, row.getAttribute("aria-description")])
    .toEqual([["Resume media processing"], "Paused", "Media processing is paused"]);
  await act(async () => extraMenuRows()[0]!.click());
  expect(updateProject).toHaveBeenCalledExactlyOnceWith({ mediaPaused: false }, PRJ);
  // A project with no video is the same, and so is one whose video waits to cache.
  await show([], [], vi.fn(), true);
  expect(rows()).toEqual(["Resume media processing"]);
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "uncached", queued: true }] });
  await show([video("cam")], [], vi.fn(), true);
  expect(rows()).toEqual(["Resume media processing"]);
  // Not paused, with nothing to cache, there is no row.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "mic", state: "ready" }] });
  await show([video("mic")]);
  expect(rows()).toEqual([]);
});

it("counts caching across all the project's videos by their length, so the figure only goes up", async () => {
  const figure = () => container.querySelector(".caching-figure")?.textContent;
  /** The engine's next answer, read as it is when a cache finishes. */
  const then = async (caches: Awaited<ReturnType<typeof api.sourceCaches>>["caches"], revision: number) => {
    vi.mocked(api.sourceCaches).mockResolvedValue({ caches });
    await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: revision } } })));
    await act(async () => {});
  };
  // The first of two videos is nearly cached and the second waits its turn: the two are half done between them.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", progress: 0.9 }, { mediaId: "screen", state: "uncached", queued: true }] });
  await show([video("cam"), video("screen")]);
  expect(figure()).toBe("Caching 45%");
  // The second starts. The figure was the average of the videos caching at that moment, which dropped to 5% here.
  await then([{ mediaId: "cam", state: "ready" }, { mediaId: "screen", state: "caching", progress: 0.05 }], 1);
  expect(figure()).toBe("Caching 52%");
  // It says 100% only once every video is cached, as Media's rows do. Rounded, 99.6% read 100% beside a row at 99%.
  await then([{ mediaId: "cam", state: "ready" }, { mediaId: "screen", state: "caching", progress: 0.996 }], 2);
  expect(figure()).toBe("Caching 99%");
  await then([{ mediaId: "cam", state: "ready" }, { mediaId: "screen", state: "ready" }], 3);
  expect(figure()).toBeUndefined();

  // A long video counts for more than a short one: ten minutes cached and a fifth of thirty more is 40% of the footage.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "short", state: "ready" }, { mediaId: "long", state: "caching", progress: 0.2 }] });
  await show([video("short", { duration: 600 }), video("long", { duration: 1800 })]);
  expect(figure()).toBe("Caching 40%");
  // A video whose length isn't known can't be weighed, so the videos then count alike.
  await show([video("short", { duration: 600 }), video("long", { duration: undefined })]);
  expect(figure()).toBe("Caching 60%");
  // One video reads as its own row in Media does, and has no figure until the engine has one.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "only", state: "caching", progress: 0.29 }] });
  await show([video("only", { duration: 3487 })]);
  expect(figure()).toBe(`Caching ${cachePercent({ progress: 0.29 })}`);
  await then([{ mediaId: "only", state: "caching" }], 4);
  expect(figure()).toBe("Caching");
});

it("leaves out a video that failed or isn't to be cached, as the project list does, so the figure can reach the end", async () => {
  const figure = () => container.querySelector(".caching-figure")?.textContent;
  // One video is half cached, one failed and one was never asked for: the project list says 50%, and so does the menu.
  const caches: SourceCacheStatus[] = [{ mediaId: "cam", state: "caching", progress: 0.5 }, { mediaId: "screen", state: "failed" }, { mediaId: "broll", state: "uncached" }];
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches });
  await show([video("cam"), video("screen"), video("broll")]);
  expect(figure()).toBe("Caching 50%");
  // Nearly done, it reads 99% where it would have stopped at a third.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", progress: 0.995 }, ...caches.slice(1)] });
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: 1 } } })));
  await act(async () => {});
  expect(figure()).toBe("Caching 99%");
});

it("counts a single video as one video, and says how many files are being added", async () => {
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "uncached" }] });
  expect((await show([video("cam")])).getAttribute("aria-description")).toBe("0 of 1 video cached");
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }, { mediaId: "mic", state: "uncached" }] });
  expect((await show([video("cam"), video("mic")])).getAttribute("aria-description")).toBe("1 of 2 videos cached");
  const adding = await show([video("cam")], [], vi.fn(), false, 2);
  expect(adding.getAttribute("aria-description")).toBe("Adding 2 files");
  expect(adding.querySelector(".menu-value")?.textContent).toBe("Adding 2 files");
});

it("pauses and resumes processing from the More menu during audio-only transcription", async () => {
  const mic = { ...video("mic", { transcriptId: undefined }), kind: "audio" as const };
  const update = vi.spyOn(api, "updateProject").mockImplementation(async (_id, body) => ({
    project: { ...project, mediaPaused: body.mediaPaused === true },
  }));
  const row = await show([mic], [transcription(mic.id, "running")]);
  const toggle = () => extraMenuRows()[0]!;
  expect(row.getAttribute("aria-description")).toBe("Transcription in progress");
  expect(row.querySelector(".menu-value")?.textContent).toBe("Transcribing");
  expect(toggle().textContent).toBe("Pause media processing");
  await act(async () => toggle().click());
  expect(update).toHaveBeenNthCalledWith(1, PRJ, { mediaPaused: true });
  expect(toggle().textContent).toBe("Resume media processing");
  await act(async () => toggle().click());
  expect(update).toHaveBeenNthCalledWith(2, PRJ, { mediaPaused: false });
});

it("omits Pause from the More menu until media processing is working or paused", async () => {
  // Empty project: no Pause menu item.
  await show([]);
  expect(extraMenuRows()).toHaveLength(0);
  // Cached video with nothing running: no Pause menu item.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }] });
  const ready = await show([video("cam")]);
  expect(ready.getAttribute("aria-description")).toBe("Video cached for playback");
  expect(ready.querySelector(".menu-value")).toBeNull();
  expect(extraMenuRows()).toHaveLength(0);
  // A file being read shows Pause media processing in the menu.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [] });
  await show([video("cam", { status: "ingesting", preparation: { stage: "waveform", fraction: 0.2 } })]);
  expect(extraMenuRows().map(item => item.textContent)).toEqual(["Pause media processing"]);
});

it("shows caching and transcription progress values on the Media menu row", async () => {
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", progress: 0.03 }] });
  const running = { ...transcription("cam", "running"), progress: { stage: "transcribing" as const, fraction: 0.45 } };
  const cachingRow = await show([video("cam", { name: "Screen 2026-11-19.mp4", transcriptId: undefined })], [running]);
  expect(cachingRow.querySelector(".menu-value")?.textContent).toBe("Caching 3%");
  expect(cachingRow.getAttribute("aria-description")).toBe("Caching 3%. Transcription in progress");

  // Queued transcription alone shows Queued on the Media row.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [] });
  const queued = { ...transcription("clip", "queued"), progress: { stage: "queued" as const, fraction: 0 } };
  const queuedRow = await show([video("clip", { transcriptId: undefined })], [queued]);
  expect(queuedRow.querySelector(".menu-value")?.textContent).toBe("Queued");

  // Audio-only transcription shows its percent on the Media row.
  const mic = { ...video("mic", { transcriptId: undefined }), kind: "audio" as const };
  const micRunning = { ...transcription(mic.id, "running"), progress: { stage: "transcribing" as const, fraction: 0.62 } };
  const micRow = await show([mic], [micRunning]);
  expect(micRow.querySelector(".menu-value")?.textContent).toBe("Transcribing 62%");
});

it("reads the caches once at a time, and once more for a change that came meanwhile", async () => {
  await show([video("cam")]);
  await act(async () => root.render(null));
  let answer: (() => void) | undefined;
  const reads = vi.mocked(api.sourceCaches).mockClear().mockImplementation(() => new Promise(resolve => {
    answer = () => resolve({ caches: [{ mediaId: "cam", state: "ready" }] });
  }));
  function View() { useSourceCaches(); return null; }
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<View />));
    expect(reads).toHaveBeenCalledTimes(1);
    await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: 1 } } })));
    await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: 2 } } })));
    expect(reads).toHaveBeenCalledTimes(1);
    await act(async () => { answer!(); });
    expect(reads).toHaveBeenCalledTimes(2);
    await act(async () => { answer!(); });
    expect(reads).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.render(null));
    vi.useRealTimers();
  }
});
