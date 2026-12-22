// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fullRenderContext, type FileSend, type SourceCacheStatus, type Task } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import * as linkedDevices from "../../lib/linkedDevices";
import * as client from "../../lib/client";
import { api } from "../../lib/client";
import { useExports } from "../../lib/exportJobs";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore } from "../../stores/project";
import { BackgroundActivityButton } from "../../pages/simple/BackgroundActivityButton";
import { CachingMenuItem, MediaButton, useVideoCaching } from "./MediaMenuItems";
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
  useExports.setState({ jobs: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(media: MediaAsset[], tasks: Task[] = [], onOpen = vi.fn(), mediaPaused = false, importing = 0, importProblem?: string, close = vi.fn(), onOpenExport = vi.fn()) {
  // Inside act, so a test can show the controls again with other files or tasks.
  await act(async () => useProjectStore.setState({ current: {
    id: PRJ, project: { ...project, mediaPaused }, timeline: null, media, changes: [], notes: [], renders: [], tasks, taskEvents: {}, versions: [],
  } }));
  await act(async () => root.render(<>
    <BackgroundActivityButton importing={importing} onOpenMedia={onOpen} onOpenExport={onOpenExport} />
    <MediaButton importProblem={importProblem} onOpen={onOpen} />
    <CachingFigure />
    <CachingMenuItem close={close} />
  </>));
  await act(async () => {});
  return container.querySelector<HTMLButtonElement>("button.simple-media")!;
}
const activityPill = () => container.querySelector<HTMLButtonElement>("button.activity-trigger");
const activityMenu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Background activity"]');
const openActivity = async () => { await act(async () => { activityPill()!.click(); }); return activityMenu()!; };
/** What the header's Media summary says while videos cache. */
function CachingFigure() {
  const { label } = useVideoCaching();
  return label ? <span className="caching-figure">{label}</span> : null;
}
/** Whether the Media icon button carries the amber attention mark. */
const marked = (btn: Element) => btn.classList.contains("needs-you");
/** All menu rows from CachingMenuItem (Pause / Resume media processing). */
const extraMenuRows = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];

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

it("stays quiet as an icon named Media while every file was read and has its transcript", async () => {
  // A transcription that failed before the transcript was made is no longer a problem.
  const btn = await show([video("cam"), video("mic")], [transcription("mic", "failed")]);
  expect(btn.getAttribute("aria-label")).toBe("Media");
  expect(btn.title).toBe("Media");
  expect(marked(btn)).toBe(false);
  expect(btn.getAttribute("aria-description")).toBeNull();
  expect(btn.querySelector(".progress-line")).toBeNull();
  expect(activityPill()).toBeNull();
  expect(extraMenuRows()).toHaveLength(0);
});

it("marks the Media button when a file couldn't be read, and names the file", async () => {
  const btn = await show([video("cam"), video("broken", { status: "failed" })]);
  expect(marked(btn)).toBe(true);
  expect(btn.title).toBe("Media · Couldn’t read broken.mov");
  expect(btn.getAttribute("aria-description")).toBe("Couldn’t read broken.mov");
});

it("keeps the file warning on Media independent of computer problems", async () => {
  const btn = await show([video("broken", { status: "failed" })]);
  await act(async () => useProjectStore.getState().applyEvent({ type: "project.resources", projectId: PRJ, resources: { memory: "low" } }));
  expect(btn.title).toBe("Media · Couldn’t read broken.mov");
  expect(btn.getAttribute("aria-description")).toBe("Couldn’t read broken.mov");
});

it("marks the Media button when a linked source file is missing", async () => {
  const btn = await show([video("cam"), video("external", { storage: "linked", missing: true })]);
  expect(marked(btn)).toBe(true);
  expect(btn.title).toBe("Media · Missing file: external.mov");
  expect(btn.getAttribute("aria-description")).toBe("Missing file: external.mov");
});

it("marks the Media button when a transcription stopped and the recording still has no transcript", async () => {
  const btn = await show([video("cam", { transcriptId: undefined }), video("mic")], [transcription("cam", "failed")]);
  expect(marked(btn)).toBe(true);
  expect(btn.getAttribute("aria-description")).toBe("Transcription stopped for cam.mov");
});

it("counts the files instead of naming one when several have a problem", async () => {
  const btn = await show([video("cam", { transcriptId: undefined }), video("broken", { status: "failed" })], [transcription("cam", "failed")]);
  expect(marked(btn)).toBe(true);
  expect(btn.getAttribute("aria-description")).toBe("2 files need attention");
});

it("marks the Media button with the file that failed to import, and names a file the project couldn't read ahead of that", async () => {
  // A failed import never became one of the project's files, so nothing else in the project names it.
  const btn = await show([video("cam")], [], vi.fn(), false, 0, "Couldn’t add IMG_0412.JPG");
  expect(marked(btn)).toBe(true);
  expect(btn.title).toBe("Media · Couldn’t add IMG_0412.JPG");
  expect(btn.getAttribute("aria-description")).toBe("Couldn’t add IMG_0412.JPG");
  const broken = await show([video("cam"), video("broken", { status: "failed" })], [], vi.fn(), false, 0, "Couldn’t add IMG_0412.JPG");
  expect(broken.getAttribute("aria-description")).toBe("Couldn’t read broken.mov");
});

it("opens Media directly on click and keeps the problem description when videos are cached", async () => {
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }] });
  const onOpen = vi.fn();
  const btn = await show([video("cam"), video("broken", { status: "failed" })], [], onOpen);
  expect(marked(btn)).toBe(true);
  expect(btn.getAttribute("aria-description")).toBe("Couldn’t read broken.mov");
  expect(btn.title).toBe("Media · Couldn’t read broken.mov");
  await act(async () => btn.click());
  expect(onOpen).toHaveBeenCalledOnce();
});

it("leaves a transcription the pause stopped unmarked while the project is paused", async () => {
  const media = [video("cam", { transcriptId: undefined })];
  const stopped = { ...transcription("cam", "failed"), interrupted: true };
  // It starts again on resume, so there is nothing for the editor to deal with.
  expect(marked(await show(media, [stopped], vi.fn(), true))).toBe(false);
  // One that failed by itself is still a problem while paused, and so is a cut-off one once the project isn't.
  expect(marked(await show(media, [transcription("cam", "failed")], vi.fn(), true))).toBe(true);
  expect(marked(await show(media, [stopped]))).toBe(true);
});

it("says Paused on Media and offers Resume for as long as the project is paused, whatever its videos are doing", async () => {
  const updateProject = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ updateProject });
  const rows = () => extraMenuRows().map(row => row.textContent);
  // Resume stays available while the project is paused, even after every video finishes caching.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }] });
  const btn = await show([video("cam")], [], vi.fn(), true);
  // The menu's row says what it resumes: the chat's own Pause and Resume are for editing.
  expect([rows(), btn.title, btn.getAttribute("aria-description")])
    .toEqual([["Resume media processing"], "Media · Paused", "Media processing is paused"]);
  await act(async () => extraMenuRows()[0]!.click());
  expect(updateProject).toHaveBeenCalledExactlyOnceWith({ mediaPaused: false }, PRJ);
  // A project with no video is the same, and so is one whose video waits to cache.
  await show([], [], vi.fn(), true);
  expect(rows()).toEqual(["Resume media processing"]);
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "uncached", queued: true, initial: true }] });
  await show([video("cam")], [], vi.fn(), true);
  expect(rows()).toEqual(["Resume media processing"]);
  // Not paused, with nothing to cache, there is no row.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "mic", state: "ready" }] });
  await show([video("mic")]);
  expect(rows()).toEqual([]);
});

it.each([true, false])("weights active cache batches by length (initial %s)", async initial => {
  const figure = () => container.querySelector(".caching-figure")?.textContent;
  /** The engine's next answer, read as it is when a cache finishes. */
  const then = async (caches: Awaited<ReturnType<typeof api.sourceCaches>>["caches"], revision: number) => {
    vi.mocked(api.sourceCaches).mockResolvedValue({ caches });
    await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: revision } } })));
    await act(async () => {});
  };
  // The first of two videos is nearly cached and the second waits its turn: the two are half done between them.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", initial, progress: 0.9 }, { mediaId: "screen", state: "uncached", queued: true, initial }, { mediaId: "old", state: "ready" }] });
  await show([video("cam"), video("screen"), video("old")]);
  expect(figure()).toBe("Caching 45%");
  // The second starts. The figure was the average of the videos caching at that moment, which dropped to 5% here.
  await then([{ mediaId: "cam", state: "ready" }, { mediaId: "screen", state: "caching", initial, progress: 0.05 }], 1);
  expect(figure()).toBe("Caching 52%");
  // It says 100% only once every video is cached, as Media's rows do. Rounded, 99.6% read 100% beside a row at 99%.
  await then([{ mediaId: "cam", state: "ready" }, { mediaId: "screen", state: "caching", initial, progress: 0.996 }], 2);
  expect(figure()).toBe("Caching 99%");
  await then([{ mediaId: "cam", state: "ready" }, { mediaId: "screen", state: "ready" }], 3);
  expect(figure()).toBeUndefined();

  // A long video counts for more than a short one: ten minutes cached and a fifth of thirty more is 40% of the footage.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "short", state: "caching", initial: true }, { mediaId: "long", state: "uncached", initial: true, queued: true }] });
  await show([video("short", { duration: 600 }), video("long", { duration: 1800 })]);
  await then([{ mediaId: "short", state: "ready" }, { mediaId: "long", state: "caching", initial: true, progress: 0.2 }], 4);
  expect(figure()).toBe("Caching 40%");
  // A video whose length isn't known can't be weighed, so the videos then count alike.
  await show([video("short", { duration: 600 }), video("long", { duration: undefined })]);
  expect(figure()).toBe("Caching 60%");
  // One video reads as its own row in Media does, and has no figure until the engine has one.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "only", state: "caching", initial: true, progress: 0.29 }] });
  await show([video("only", { duration: 3487 })]);
  expect(figure()).toBe(`Caching ${cachePercent({ progress: 0.29 })}`);
  await then([{ mediaId: "only", state: "caching", initial: true }], 5);
  expect(figure()).toBe("Caching");
});

it("leaves out a video that failed or isn't to be cached, as the project list does, so the figure can reach the end", async () => {
  const figure = () => container.querySelector(".caching-figure")?.textContent;
  // One video is half cached, one failed and one was never asked for: the project list says 50%, and so does the menu.
  const caches: SourceCacheStatus[] = [{ mediaId: "cam", state: "caching", initial: true, progress: 0.5 }, { mediaId: "screen", state: "failed" }, { mediaId: "broll", state: "uncached" }];
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches });
  await show([video("cam"), video("screen"), video("broll")]);
  expect(figure()).toBe("Caching 50%");
  // Nearly done, it reads 99% where it would have stopped at a third.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", initial: true, progress: 0.995 }, ...caches.slice(1)] });
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: 1 } } })));
  await act(async () => {});
  expect(figure()).toBe("Caching 99%");
});

it("stays quiet when videos are idle, and reports files being added in the activity pill", async () => {
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "uncached" }] });
  expect((await show([video("cam")])).title).toBe("Media");
  expect(activityPill()).toBeNull();
  const adding = await show([video("cam")], [], vi.fn(), false, 2);
  expect(adding.title).toBe("Media");
  expect(activityPill()!.textContent).toBe("Adding 2 files…");
  expect(activityPill()!.getAttribute("aria-description")).toBe("Adding 2 files");
});

it("pauses and resumes processing during audio-only transcription from the menu or the activity card", async () => {
  const mic = { ...video("mic", { transcriptId: undefined }), kind: "audio" as const };
  const update = vi.spyOn(api, "updateProject").mockImplementation(async (_id, body) => ({
    project: { ...project, mediaPaused: body.mediaPaused === true },
  }));
  const btn = await show([mic], [transcription(mic.id, "running")]);
  const toggle = () => extraMenuRows()[0]!;
  expect(btn.title).toBe("Media");
  expect(activityPill()!.textContent).toBe("Transcribing…");
  expect(activityPill()!.querySelector(".activity-ring.is-spinning")).not.toBeNull();
  expect(toggle().textContent).toBe("Pause media processing");
  await act(async () => toggle().click());
  expect(update).toHaveBeenNthCalledWith(1, PRJ, { mediaPaused: true });
  expect(toggle().textContent).toBe("Resume media processing");
  expect(activityPill()!.textContent).toBe("Paused");
  expect(activityPill()!.querySelector(".activity-ring-paused")).not.toBeNull();
  const card = await openActivity();
  const resumeBtn = [...card.querySelectorAll<HTMLButtonElement>(".activity-foot-btn")].find(b => b.textContent === "Resume")!;
  await act(async () => resumeBtn.click());
  expect(update).toHaveBeenNthCalledWith(2, PRJ, { mediaPaused: false });
  expect(activityPill()!.textContent).toBe("Transcribing…");
});

it("omits Pause from the More menu until media processing is working or paused", async () => {
  // Empty project: no Pause menu item.
  await show([]);
  expect(extraMenuRows()).toHaveLength(0);
  // Cached video with nothing running: no Pause menu item, Media button is quiet.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }] });
  const ready = await show([video("cam")]);
  expect(ready.getAttribute("aria-description")).toBeNull();
  expect(ready.title).toBe("Media");
  expect(extraMenuRows()).toHaveLength(0);
  // A file being read shows Pause media processing in the menu.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [] });
  await show([video("cam", { status: "ingesting", preparation: { stage: "waveform", fraction: 0.2 } })]);
  expect(extraMenuRows().map(item => item.textContent)).toEqual(["Pause media processing"]);
});

it("shows caching and transcription in the activity pill and card without stray dots at 0% or averaged counts", async () => {
  // Starting at 0% shows a spinning arc and Preparing… rather than a stray dot or 0% label.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", initial: true, progress: 0 }] });
  const startingTx = { ...transcription("cam", "running"), progress: { stage: "transcribing" as const, fraction: 0 } };
  await show([video("cam", { name: "Screen.mp4", transcriptId: undefined })], [startingTx]);
  expect(activityPill()!.textContent).toBe("Preparing…");
  expect(activityPill()!.querySelector(".activity-ring.is-spinning")).not.toBeNull();
  const startingCard = await openActivity();
  expect([...startingCard.querySelectorAll<HTMLElement>(".activity-bar > span")].map(el => [el.style.width, el.style.opacity]))
    .toEqual([["0%", "0"], ["0%", "0"]]);
  await act(async () => { activityPill()!.click(); });

  // Two active jobs with progress show "2 running" (no averaged %) and list each job's real bar in the card.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", initial: true, progress: 0.03 }] });
  const running = { ...transcription("cam", "running"), progress: { stage: "transcribing" as const, fraction: 0.45 } };
  const cachingBtn = await show([video("cam", { name: "Screen.mp4", transcriptId: undefined })], [running]);
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: 1 } } })));
  await act(async () => {});
  expect(cachingBtn.textContent).toBe("");
  expect(activityPill()!.textContent).toBe("2 running");
  const card = await openActivity();
  expect([...card.querySelectorAll<HTMLElement>(".activity-bar > span")].map(el => el.style.width)).toEqual(["3%", "45%"]);
  expect(activityPill()!.getAttribute("aria-description")).toBe("Caching 3%. Transcribing 45%");
  await act(async () => { activityPill()!.click(); });

  // Queued transcription alone shows Queued.
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [] });
  const queued = { ...transcription("clip", "queued"), progress: { stage: "queued" as const, fraction: 0 } };
  await show([video("clip", { transcriptId: undefined })], [queued]);
  expect(activityPill()!.textContent).toBe("Queued");

  // Single background transcription names the job and percentage directly in the pill.
  const mic = { ...video("mic", { transcriptId: undefined }), kind: "audio" as const };
  const micRunning = { ...transcription(mic.id, "running"), progress: { stage: "transcribing" as const, fraction: 0.62 } };
  await show([mic], [micRunning]);
  expect(activityPill()!.textContent).toBe("Transcribing62%");
  const micCard = await openActivity();
  expect(micCard.querySelector<HTMLElement>(".activity-bar > span")?.style.width).toBe("62%");
});

it("says what transcription is waiting for until it resumes, even with another file queued", async () => {
  const cam = video("cam", { transcriptId: undefined });
  const other = video("other", { transcriptId: undefined });
  const queued = { ...transcription("other", "queued"), progress: { stage: "queued" as const, fraction: 0 } };
  const blocked = { ...transcription("cam", "running"), progress: { stage: "aligning" as const, fraction: 0.45, blockedBy: "memory" as const } };
  await show([cam, other], [blocked, queued]);
  expect(activityPill()!.textContent).toBe("Waiting");
  expect(activityPill()!.getAttribute("aria-description")).toBe("Waiting for memory");
  const running = { ...blocked, progress: { ...blocked.progress, blockedBy: undefined } };
  await show([cam], [running]);
  expect(activityPill()!.textContent).toBe("Transcribing45%");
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

const incoming: FileSend = { id: "in", projectId: PRJ, destination: "here", source: "studio", state: "sending",
  name: "interview.mov", file: 1, files: 2, sent: 170, total: 1000, rate: 1 };

it("shows the incoming batch alongside an export and caching without capping at two, and links to Media and Export", async () => {
  vi.spyOn(linkedDevices, "cachedComputer").mockReturnValue({ name: "Studio" });
  const sends = vi.spyOn(linkedDevices, "useFileSends").mockReturnValue([
    { ...incoming, projectId: "other", sent: 10 }, { ...incoming, source: undefined, destination: "studio", sent: 40 }, incoming,
  ]);
  const open = vi.fn();
  const openExport = vi.fn();
  const btn = await show([], [], open, false, 0, undefined, vi.fn(), openExport);
  expect(btn.textContent).toBe("");
  expect(activityPill()!.textContent).toBe("Receiving17%");
  expect(activityPill()!.getAttribute("aria-description")).toContain("Receiving file 1 of 2 from Studio · 17%");
  expect(activityPill()!.getAttribute("aria-description")).toContain("About 14 min left");
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", initial: true, progress: 0.6 }] });
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, media: [video("cam")] } })));
  await act(async () => useExports.setState({ jobs: { [PRJ]: {
    file: { name: "Interview.mp4", format: "mp4", video: { kind: "full", quality: "delivery" } },
    context: fullRenderContext(project), version: project.head!, phase: "rendering", progress: .42, cancel: vi.fn(),
  } } }));
  await act(async () => {});
  expect(activityPill()!.textContent).toBe("3 running");
  const card = await openActivity();
  expect([...card.querySelectorAll<HTMLElement>(".activity-bar > span")].map(el => el.style.width)).toEqual(["17%", "42%", "60%"]);
  expect(card.textContent).toContain("Interview.mp4");
  expect(activityPill()!.getAttribute("aria-description")).toContain("Exporting 42%");
  await act(async () => card.querySelector<HTMLButtonElement>(".activity-row-link")!.click());
  expect(openExport).toHaveBeenCalledOnce();
  await act(async () => btn.click());
  expect(open).toHaveBeenCalledOnce();
  sends.mockReturnValue([]);
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }] });
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, media: [], sourcePreviewRevisions: { cam: 1 } } })));
  await act(async () => {});
  expect(activityPill()!.textContent).toBe("Exporting42%");
  const exportCard = await openActivity();
  expect(exportCard.querySelector(".activity-foot-btn.is-link")?.textContent).toBe("Open Export");
  await act(async () => exportCard.querySelector<HTMLButtonElement>(".activity-foot-btn.is-link")!.click());
  expect(openExport).toHaveBeenCalledTimes(2);
  await act(async () => useExports.setState({ jobs: {} }));
  expect(activityPill()).toBeNull();
  expect(btn.title).toBe("Media");
});

it("keeps a linked project's sending progress separate from paused caches, waits and failures", async () => {
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("studio");
  const outgoing = { ...incoming, source: undefined, destination: "studio", sent: 350 };
  const sends = vi.spyOn(linkedDevices, "useFileSends").mockReturnValue([incoming, outgoing]);
  const btn = await show([], [], vi.fn(), true);
  expect(activityPill()!.textContent).toBe("Sending35%");
  for (const [state, label] of [["paused", "Paused"], ["waiting", "Waiting"]] as const) {
    sends.mockReturnValue([{ ...outgoing, state }]);
    await show([]);
    expect(activityPill()!.textContent).toBe(label);
    expect(activityPill()!.querySelector(".activity-ring.is-spinning")).toBeNull();
  }
  sends.mockReturnValue([{ ...outgoing, sent: 1000 }]);
  await show([]);
  expect(activityPill()!.textContent).toBe("Saving…");
  expect(activityPill()!.querySelector(".activity-ring.is-spinning")).not.toBeNull();
  sends.mockReturnValue([{ ...outgoing, state: "failed" }]);
  await show([]);
  expect(activityPill()).toBeNull();
  expect(marked(btn)).toBe(true);
  expect(btn.title).toContain("Transfer failed");
});

it("shows a new video's caching progress and goes quiet when it finishes, even while the timeline renders", async () => {
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "caching", initial: true, progress: .42 }] });
  const btn = await show([video("cam")]);
  const render = { ...db.renders.find(r => r.kind === "full")!, version: project.head!, state: "running" as const, progress: .35 };
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, renders: [
    render, { ...render, id: "preview", kind: "preview" }, { ...render, id: "section", kind: "playback" },
  ] } })));
  expect(activityPill()!.textContent).toBe("Caching42%");
  expect(activityPill()!.getAttribute("aria-description")).toBe("Caching 42%");
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: "cam", state: "ready" }] });
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { cam: 1 } } })));
  await act(async () => {});
  expect(activityPill()).toBeNull();
  expect(btn.title).toBe("Media");
});

it("shows rebuilds alongside imports and keeps progress visible until both finish", async () => {
  const existing = [{ mediaId: "old", state: "caching" as const, progress: .8 }, { mediaId: "ready", state: "ready" as const }];
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: existing });
  await show([video("old"), video("ready")]);
  expect(activityPill()!.textContent).toBe("Caching80%");
  expect(extraMenuRows().map(row => row.textContent)).toContain("Pause media processing");

  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [...existing, { mediaId: "new", state: "caching", initial: true, progress: .25 }] });
  await show([video("old"), video("ready"), video("new")]);
  expect(activityPill()!.textContent).toBe("Caching52%");
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [...existing, { mediaId: "new", state: "ready" }] });
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { new: 1 } } })));
  await act(async () => {});
  expect(activityPill()!.textContent).toBe("Caching90%");
});
