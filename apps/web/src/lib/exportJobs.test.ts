// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { fullRenderContext, ScarletApiError, type Render } from "@scarlet/shared";
import { flushAppLog, startAppLog, stopAppLog } from "./appLog";
import { api, clientForDevice, connectDesktopEngine, localApi } from "./client";
import { rememberDevice } from "./deviceScope";
import { lastLinkedExport, rememberLinkedExport } from "./exportDownload";
import { pendingExports, rememberExport, type PendingExport } from "./exportRecovery";
import { desktop } from "./desktop";
import { exportCounting, exportFailureSeen, exportFile, exportJobKey, resumeExports, useExports, videoExport, type ExportFile, type ExportJob } from "./exportJobs";
import { buildDb, PRJ } from "./mock/fixtures";
import { useProjectStore, type ProjectData } from "../stores/project";
import { useUiStore } from "../stores/ui";

const initial = useProjectStore.getState();
const NAME = "My private film.mp4";
const DESTINATION = { ticket: 4, path: `/Users/me/Movies/${NAME}` };
let project: ProjectData;
let render: Render;
let lines: string[], levels: string[];
const job = (device = "") => useExports.getState().jobs[exportJobKey(PRJ, device)];
/** What has been logged, the routine lines waiting to be written too. */
const logged = () => { flushAppLog(); return lines; };
/** The line saying how an export ended, which says nothing of where the file went. */
const ended = (event: string, more = "") => expect.stringMatching(new RegExp(`^\\[export\\] ${event} project=${PRJ} format=mp4${more} ms=\\d+$`));
const video: ExportFile = { name: NAME, format: "mp4", video: { kind: "export", quality: "delivery" } };
/** Everything the desktop and the engine are asked while an export runs. */
const answers = () => ({
  checkpoint: vi.spyOn(api, "recordCheckpoint").mockResolvedValue(),
  keep: vi.spyOn(desktop, "keepVideoExport").mockResolvedValue(),
  discard: vi.spyOn(desktop, "discardVideoExport").mockResolvedValue(),
  save: vi.spyOn(desktop, "finishVideoExport").mockResolvedValue(DESTINATION.path),
  release: vi.spyOn(api, "releaseRender").mockResolvedValue(),
  request: vi.spyOn(api, "requestRender").mockImplementation(async () => ({ render })),
  found: vi.spyOn(api, "render").mockImplementation(async () => ({ render })),
});
let asked: ReturnType<typeof answers>;

beforeEach(() => {
  const db = buildDb();
  const found = db.projects.find(p => p.id === PRJ)!;
  project = { id: PRJ, project: found, timeline: db.timelines[found.head!]!, media: found.media, changes: [], notes: [], tasks: [], renders: [], taskEvents: {} };
  render = { ...db.renders[0]!, id: "rnd_export", projectId: PRJ, version: found.head!, kind: "export", quality: "delivery", range: null, state: "running", progress: 0.3, projectSettings: found.settings };
  useProjectStore.setState({ current: project, status: "ready" });
  useExports.setState({ jobs: {} });
  localStorage.clear();
  useUiStore.setState({ exportNotice: null, exportStarNotice: "unseen" });
  lines = [];
  levels = [];
  startAppLog((batch, level) => { for (const line of batch) { lines.push(line.replace(/^(\[\w+\]) \S+ \S+ /, "$1 ")); levels.push(level); } });
  asked = answers();
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue(DESTINATION);
});
afterEach(() => {
  stopAppLog();
  useProjectStore.setState(initial, true);
  vi.restoreAllMocks();
});

it("saves a finished render to the place the editor picked and tells the engine the export is settled", async () => {
  render = { ...render, state: "done", progress: 1 };
  await exportFile(project, video);
  expect(asked.keep).toHaveBeenCalledExactlyOnceWith(4);
  expect(asked.request).toHaveBeenCalledExactlyOnceWith(PRJ, expect.objectContaining({ kind: "export", quality: "delivery", version: project.project.head, export: { name: NAME, ...DESTINATION } }));
  expect(asked.save).toHaveBeenCalledExactlyOnceWith(4, api.renderFileUrl("rnd_export"));
  // The result says which video it is the export of, and of which mix.
  expect(job()).toEqual({ phase: "done", path: DESTINATION.path, context: fullRenderContext(project.project), mix: "main" });
  expect(asked.release).toHaveBeenCalledExactlyOnceWith("rnd_export", asked.request.mock.calls[0]![1].owner);
  // The ticket was used up by the save: there is nothing left to discard, and nothing went wrong to log.
  expect(asked.discard).not.toHaveBeenCalled();
  expect(logged()).toEqual([ended("done")]);
  expect(asked.checkpoint.mock.calls).toEqual([
    [{ event: "export.started", route: "render" }], [{ event: "export.saved", route: "render" }],
  ]);
  // The first video saved offers the star, once, and records the completion notice.
  expect(useUiStore.getState().exportNotice).toEqual({ projectId: PRJ, context: fullRenderContext(project.project), path: DESTINATION.path, format: "mp4" });
  expect(useUiStore.getState().exportStarNotice).toBe("visible");
});

it("exports under the name the editor gave the file in the save dialog, not the one the dialog opened on", async () => {
  render = { ...render, state: "done", progress: 1 };
  const picked = { ticket: 6, path: "/Users/me/Movies/Renamed in the dialog.mp4" };
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue(picked);
  await exportFile(project, video);
  expect(desktop.chooseVideoExport).toHaveBeenCalledExactlyOnceWith(NAME);
  expect(asked.request).toHaveBeenCalledExactlyOnceWith(PRJ, expect.objectContaining({ export: { name: "Renamed in the dialog.mp4", ...picked } }));
});

it("does nothing for a project with no edit yet, or when the editor closes the save dialog", async () => {
  await exportFile({ ...project, project: { ...project.project, head: null } }, video);
  expect(desktop.chooseVideoExport).not.toHaveBeenCalled();
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue(null);
  await exportFile(project, video);
  expect(job()).toBeUndefined();
  expect(asked.request).not.toHaveBeenCalled();
  expect(logged()).toEqual([ended("dialog-cancelled")]);
  expect(asked.checkpoint).toHaveBeenCalledExactlyOnceWith({ event: "export.destination_cancelled", route: "render" });
});

it("says before rendering that the chosen drive has no room for the video, and exports anyway when told to", async () => {
  const gb = 1024 ** 3;
  render = { ...render, state: "done", progress: 1 };
  const choose = vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ...DESTINATION, freeBytes: 2 * gb });
  await exportFile(project, { ...video, expectedBytes: 6 * gb });
  expect(job()).toMatchObject({ phase: "failed", noRoom: true, error: "This video needs about 6.00 GB and that drive has 2.00 GB free. Make room, or export to another drive." });
  expect(asked.request).not.toHaveBeenCalled();
  expect(asked.discard).toHaveBeenCalledExactlyOnceWith(4);
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "done", path: DESTINATION.path });
  // Room enough, and a drive that can't say how much it has.
  for (const freeBytes of [6 * gb, undefined]) {
    choose.mockResolvedValue({ ...DESTINATION, freeBytes });
    await exportFile(project, { ...video, expectedBytes: 6 * gb });
    expect(job()).toMatchObject({ phase: "done" });
  }
});

it("saves a timeline file straight from the engine, with no render", async () => {
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 12, path: "/Users/me/cut.otio" });
  await exportFile(project, { name: "cut.otio", format: "otio", video: { kind: "export", quality: "delivery" } });
  expect(asked.request).not.toHaveBeenCalled();
  expect(asked.save).toHaveBeenCalledExactlyOnceWith(12, api.otioUrl(PRJ, project.project.head!));
  expect(asked.checkpoint.mock.calls).toEqual([
    [{ event: "export.started", route: "otio" }], [{ event: "export.saved", route: "otio" }],
  ]);
  expect(job()).toMatchObject({ phase: "done" });
  expect(useUiStore.getState().exportNotice).toEqual({ projectId: PRJ, context: fullRenderContext(project.project), path: DESTINATION.path, format: "otio" });
  // Only a video export offers the star.
  expect(useUiStore.getState().exportStarNotice).toBe("unseen");
});

it("saves caption files from the caption URL, with the range, and does not start a video render", async () => {
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 13, path: "/Users/me/cut.srt" });
  await exportFile(project, { name: "cut.srt", format: "srt", trackId: "c1", video: { kind: "export", quality: "delivery", range: { start: 1, end: 6 } } });
  expect(asked.request).not.toHaveBeenCalled();
  expect(asked.save).toHaveBeenCalledExactlyOnceWith(13, api.srtUrl(PRJ, project.project.head!, { trackId: "c1", start: 1, end: 6 }));
  expect(job()).toMatchObject({ phase: "done" });
  expect(useUiStore.getState().exportNotice).toEqual({ projectId: PRJ, context: fullRenderContext(project.project), path: DESTINATION.path, format: "srt" });
  expect(useUiStore.getState().exportStarNotice).toBe("unseen");

  useExports.setState({ jobs: {} });
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 14, path: "/Users/me/cut.vtt" });
  await exportFile(project, { name: "cut.vtt", format: "vtt", video: { kind: "full", quality: "delivery" } });
  expect(asked.request).not.toHaveBeenCalled();
  expect(asked.save).toHaveBeenLastCalledWith(14, api.vttUrl(PRJ, project.project.head!));
  expect(useUiStore.getState().exportNotice).toEqual({ projectId: PRJ, context: fullRenderContext(project.project), path: DESTINATION.path, format: "vtt" });
});

it("doesn't count a caption or timeline file as the video's export, and keeps the video's own export through one", async () => {
  const context = fullRenderContext(project.project);
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 15, path: "/Users/me/cut.vtt" });
  await exportFile(project, { name: "cut.vtt", format: "vtt", video: { kind: "full", quality: "delivery" } });
  expect(job()).toMatchObject({ phase: "done", context, sidecar: "captions" });
  expect(videoExport(job())).toBeUndefined();
  // Captions saved after the video leave the video exported.
  useExports.setState({ jobs: { [PRJ]: { phase: "done", path: "/Users/me/cut.mp4", context } } });
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 16, path: "/Users/me/cut.srt" });
  await exportFile(project, { name: "cut.srt", format: "srt", video: { kind: "full", quality: "delivery" } });
  expect(job()).toMatchObject({ phase: "done", sidecar: "captions" });
  expect(videoExport(job())).toEqual({ path: "/Users/me/cut.mp4", context });
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 17, path: "/Users/me/cut.otio" });
  await exportFile(project, { name: "cut.otio", format: "otio", video: { kind: "export", quality: "delivery" } });
  expect(videoExport(job())).toEqual({ path: "/Users/me/cut.mp4", context });
  // A caption file that couldn't be saved leaves the video exported too, also once another try is given up.
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 18, path: "/Users/me/cut.srt" });
  asked.save.mockRejectedValueOnce("Could not write to the chosen folder (permission denied)");
  await exportFile(project, { name: "cut.srt", format: "srt", video: { kind: "full", quality: "delivery" } });
  expect(job()).toMatchObject({ phase: "failed" });
  expect(videoExport(job())).toEqual({ path: "/Users/me/cut.mp4", context });
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue(null);
  await exportFile(project, { name: "cut.srt", format: "srt", video: { kind: "full", quality: "delivery" } });
  expect(videoExport(job())).toEqual({ path: "/Users/me/cut.mp4", context });
});

it("doesn't count the folder for another app as the video's export", async () => {
  const context = fullRenderContext(project.project);
  vi.spyOn(api, "handoff").mockResolvedValue({ files: [] } as never);
  vi.spyOn(desktop, "finishFolderExport").mockResolvedValue("/Users/me/Exports/Interview");
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 19, path: "/Users/me/Exports/Interview" });
  await exportFile(project, { name: "Interview", format: "folder", video: { kind: "export", quality: "delivery" } });
  expect(job()).toMatchObject({ phase: "done", path: "/Users/me/Exports/Interview", sidecar: "timeline" });
  expect(videoExport(job())).toBeUndefined();
  // Made after the video, it leaves the video exported.
  useExports.setState({ jobs: { [PRJ]: { phase: "done", path: "/Users/me/cut.mp4", context } } });
  await exportFile(project, { name: "Interview", format: "folder", video: { kind: "export", quality: "delivery" } });
  expect(videoExport(job())).toEqual({ path: "/Users/me/cut.mp4", context });
});

it("saves a folder for another app: asks the engine what goes in it, linked where it will be, and has the app write it", async () => {
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue({ ticket: 14, path: "/Users/me/Exports/Interview" });
  const files = [{ path: "Interview.fcpxml", text: "<fcpxml/>" }, { path: "Media/cam.mov", source: "/lib/cam.mov", size: 3 }];
  const handoff = vi.spyOn(api, "handoff").mockResolvedValue({ files, mediaBytes: 3 });
  const write = vi.spyOn(desktop, "finishFolderExport").mockResolvedValue("/Users/me/Exports/Interview");
  await exportFile(project, { name: "Interview", format: "folder", video: { kind: "export", quality: "delivery" } });
  expect(asked.request).not.toHaveBeenCalled();
  expect(handoff).toHaveBeenCalledExactlyOnceWith(PRJ, project.project.head!, "/Users/me/Exports/Interview");
  expect(write).toHaveBeenCalledExactlyOnceWith(14, files);
  expect(job()).toMatchObject({ phase: "done", path: "/Users/me/Exports/Interview" });
  expect(useUiStore.getState().exportNotice).toEqual({ projectId: PRJ, context: fullRenderContext(project.project), path: "/Users/me/Exports/Interview", format: "folder" });
  expect(useUiStore.getState().exportStarNotice).toBe("unseen");
});

it.each([
  ["failed", "ffmpeg ran out of disk", "ffmpeg ran out of disk"],
  ["failed", undefined, "The render stopped."],
  ["cancelled", undefined, "The render stopped."],
] as const)("fails the export when its render %s, with the engine's reason when it gave one", async (state, error, shown) => {
  render = { ...render, state, error };
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "failed", error: shown, file: video });
  expect(asked.save).not.toHaveBeenCalled();
  // The picked place is let go once the engine knows.
  expect(asked.release).toHaveBeenCalledTimes(1);
  expect(asked.discard).toHaveBeenCalledExactlyOnceWith(4);
  expect(logged()).toEqual([`[error] export phase=rendering format=mp4 error=${JSON.stringify(shown)}`]);
  expect(levels).toEqual(["warn"]);
});

it("fails when the edit changed while the save dialog was open, before anything is rendered", async () => {
  vi.mocked(desktop.chooseVideoExport).mockImplementation(async () => {
    useProjectStore.setState({ current: { ...project, project: { ...project.project, head: "another-version" } } });
    return DESTINATION;
  });
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "failed", error: "The video changed. Export again to use the latest version." });
  expect(asked.request).not.toHaveBeenCalled();
  expect(asked.discard).toHaveBeenCalledExactlyOnceWith(4);
  expect(logged()).toEqual(['[error] export phase=choosing format=mp4 error="The video changed. Export again to use the latest version."']);
});

it("fails when the engine hands back a render for something other than what was asked", async () => {
  render = { ...render, state: "done", version: "another-version" };
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "failed", error: "The export no longer matches the video." });
  expect(asked.save).not.toHaveBeenCalled();
});

it("keeps the file's name and its folder out of the log when the save fails", async () => {
  render = { ...render, state: "done" };
  asked.save.mockRejectedValue(new Error(`Could not write ${DESTINATION.path}: disk full`));
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "failed", error: `Could not write ${DESTINATION.path}: disk full` });
  expect(logged()).toEqual(['[error] export phase=saving format=mp4 error="Could not write …: disk full"']);
  // The save's ticket was not used up, so it is discarded.
  expect(asked.discard).toHaveBeenCalledExactlyOnceWith(4);
});

it("keeps a place picked in the save dialog out of the log too: the name the editor gave the file there, and its folder", async () => {
  render = { ...render, state: "done" };
  const picked = { ticket: 4, path: "/Users/me/Client work/Renamed secret.mp4" };
  vi.mocked(desktop.chooseVideoExport).mockResolvedValue(picked);
  asked.save.mockRejectedValue(new Error(`Could not write ${picked.path}: disk full`));
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "failed", error: `Could not write ${picked.path}: disk full` });
  // A failure that names another file beside it (the partial save), with the address it was read from.
  useExports.setState({ jobs: {} });
  asked.save.mockRejectedValue(`Permission denied (os error 13) at path /Users/me/Client work/.tmpAbC123 from http://127.0.0.1:4100/api/renders/rnd_export/file?token=s3cret ${"x".repeat(400)}`);
  await exportFile(project, video);
  expect(logged()).toEqual([
    '[error] export phase=saving format=mp4 error="Could not write …: disk full"',
    expect.stringMatching(/^\[error\] export phase=saving format=mp4 error="Permission denied \(os error 13\) at path …\/\.tmpAbC123 from … x+…"$/),
  ]);
  expect(lines[1]!.length).toBeLessThan(360);
});

it("keeps the file's name, its folder and the engine's address out of what a report of the failure carries, and shows the editor the whole reason", async () => {
  render = { ...render, state: "done" };
  const raw = `Permission denied (os error 13) at path /Users/me/Movies/.tmpAbC123 for ${NAME} from http://127.0.0.1:4100/api/renders/rnd_export/file?token=s3cret`;
  asked.save.mockRejectedValue(raw);
  await exportFile(project, video);
  // The sheet shows the reason as it came; a report is sent to someone else.
  expect(job()).toMatchObject({ phase: "failed", error: raw, reported: "Permission denied (os error 13) at path …/.tmpAbC123 for … from …" });
  // A reason that names nothing of the editor's is reported as it is.
  useExports.setState({ jobs: {} });
  asked.save.mockRejectedValue("Could not write to the chosen folder (permission denied)");
  await exportFile(project, video);
  expect(job()).toMatchObject({ error: "Could not write to the chosen folder (permission denied)", reported: "Could not write to the chosen folder (permission denied)" });
});

it("keeps a left-over export's place out of the log when its save fails", async () => {
  const kept: Render = { ...render, id: "rnd_kept", state: "done", export: { owner: "11111111-1111-4111-8111-111111111111", name: NAME, ticket: 7, path: "/Users/me/Client work/Renamed secret.mp4" } };
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [kept] });
  asked.save.mockRejectedValue("Could not write /Users/me/Client work/Renamed secret.mp4: disk full");
  await resumeExports();
  await vi.waitFor(() => expect(asked.release).toHaveBeenCalledTimes(1));
  expect(logged()).toEqual(['[error] export phase=saving format=mp4 resumed=true error="Could not write …: disk full"']);
  expect(asked.checkpoint).toHaveBeenCalledExactlyOnceWith({ event: "export.save_failed", route: "render", failureReason: "out_of_disk" });
});

it("leaves the picked place for the next launch when the engine can't be told the export is settled", async () => {
  render = { ...render, state: "failed" };
  asked.release.mockRejectedValue(new TypeError("Load failed"));
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "failed" });
  expect(asked.discard).not.toHaveBeenCalled();
});

it("skips the render when cancelled while the desktop is keeping its destination", async () => {
  let kept!: () => void;
  asked.keep.mockImplementation(() => new Promise<void>(resolve => { kept = resolve; }));
  const running = exportFile(project, video);
  await vi.waitFor(() => expect(asked.keep).toHaveBeenCalledWith(DESTINATION.ticket));
  (job() as ExportJob).cancel();
  kept();
  await running;
  expect(asked.request).not.toHaveBeenCalled();
  expect(asked.discard).toHaveBeenCalledExactlyOnceWith(DESTINATION.ticket);
  expect(job()).toBeUndefined();
});

it("stops quietly when the editor cancels: the render is released, the place let go, and nothing is logged as a failure", async () => {
  vi.useFakeTimers();
  try {
    const running = exportFile(project, video);
    await vi.advanceTimersByTimeAsync(0);
    expect(job()).toMatchObject({ phase: "rendering", progress: 0.3, waiting: false });
    (job() as ExportJob).cancel();
    expect(job()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    await running;
    expect(asked.release).toHaveBeenCalledWith("rnd_export", expect.any(String));
    expect(asked.discard).toHaveBeenCalledExactlyOnceWith(4);
    expect(asked.save).not.toHaveBeenCalled();
    expect(job()).toBeUndefined();
    expect(logged()).toEqual([ended("cancelled")]);
  } finally {
    vi.useRealTimers();
  }
});

it("follows the render to the end, waiting through an engine that is away and failing on one that says no", async () => {
  vi.useFakeTimers();
  try {
    const polls: (() => Promise<{ render: Render }>)[] = [
      async () => { throw new TypeError("Load failed"); },
      async () => { throw new ScarletApiError(503, "unavailable", "Engine restarting"); },
      async () => ({ render: { ...render, state: "queued", progress: 0.3 } }),
      async () => ({ render: { ...render, progress: 0.8 } }),
      async () => { throw new ScarletApiError(404, "not_found", "No such render"); },
    ];
    const seen: unknown[] = [];
    vi.spyOn(api, "render").mockImplementation(() => polls.shift()!());
    const running = exportFile(project, video);
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(750);
      const now = job();
      seen.push(now && "progress" in now ? [now.progress, !!now.waiting] : now?.phase);
    }
    await running;
    // Away twice: still rendering. Then queued behind another, then moving, then gone.
    expect(seen).toEqual([[0.3, false], [0.3, false], [0.3, true], [0.8, false], "failed"]);
    expect(job()).toMatchObject({ phase: "failed", error: "No such render" });
  } finally {
    vi.useRealTimers();
  }
});

it("takes the finished render from the socket without waiting to ask", async () => {
  vi.useFakeTimers();
  try {
    const poll = vi.spyOn(api, "render");
    const running = exportFile(project, video);
    await vi.advanceTimersByTimeAsync(100);
    initial.applyEvent({ type: "render.updated", projectId: PRJ, render: { ...render, state: "done", progress: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    await running;
    expect(poll).not.toHaveBeenCalled();
    expect(job()).toEqual({ phase: "done", path: DESTINATION.path, context: fullRenderContext(project.project), mix: "main" });
  } finally {
    vi.useRealTimers();
  }
});

it("runs one export for a project at a time", async () => {
  vi.useFakeTimers();
  try {
    const first = exportFile(project, video);
    await vi.advanceTimersByTimeAsync(0);
    await exportFile(project, { ...video, name: "second.mp4" });
    expect(desktop.chooseVideoExport).toHaveBeenCalledTimes(1);
    (job() as ExportJob).cancel();
    await vi.advanceTimersByTimeAsync(1000);
    await first;
  } finally {
    vi.useRealTimers();
  }
});

it("picks up an export left over from the last session, and tells the editor how it ended", async () => {
  const owner = "11111111-1111-4111-8111-111111111111";
  const kept: Render = { ...render, id: "rnd_kept", state: "failed", error: "The encoder crashed", range: { start: 0, end: 4 }, exportOptions: { height: 480 },
    export: { owner, name: NAME, ...DESTINATION } };
  // One the window already tracks, and a render that isn't an export, are left alone.
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [kept, { ...render, id: "rnd_plain" }] });
  await resumeExports();
  await vi.waitFor(() => expect(job()).toMatchObject({ phase: "failed", error: "The encoder crashed" }));
  expect(job()).toMatchObject({ file: { name: NAME, format: "mp4", video: { kind: "export", quality: "delivery", range: { start: 0, end: 4 }, exportOptions: { height: 480 } } },
    context: fullRenderContext({ id: PRJ, head: kept.version, settings: kept.projectSettings! }) });
  expect(desktop.chooseVideoExport).not.toHaveBeenCalled();
  expect(asked.request).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(asked.release).toHaveBeenCalledExactlyOnceWith("rnd_kept", owner));
  expect(logged()).toEqual(['[error] export phase=rendering format=mp4 resumed=true error="The encoder crashed"']);
});

it("treats a left-over export whose destination is gone as already settled, without a failure", async () => {
  const kept: Render = { ...render, id: "rnd_kept", state: "done", export: { owner: "11111111-1111-4111-8111-111111111111", name: NAME, ...DESTINATION } };
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [kept] });
  asked.save.mockRejectedValue("Export destination expired");
  await resumeExports();
  await vi.waitFor(() => expect(asked.release).toHaveBeenCalledTimes(1));
  expect(job()).toBeUndefined();
  expect(logged()).toEqual([ended("expired", " resumed=true")]);
});

it("leaves settlement to the other Scarlet window when it already has the resumed export", async () => {
  const kept: Render = { ...render, state: "done", export: { owner: "11111111-1111-4111-8111-111111111111", name: NAME, ...DESTINATION } };
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [kept] });
  asked.save.mockRejectedValue("Export is already saving in another Scarlet window.");
  await resumeExports();
  await vi.waitFor(() => expect(job()).toBeUndefined());
  expect(asked.save).toHaveBeenCalledTimes(1);
  expect(asked.release).not.toHaveBeenCalled();
  expect(asked.discard).not.toHaveBeenCalled();
  expect(logged()).toEqual([ended("other-window", " resumed=true")]);
});

it("leaves settlement to another Scarlet window that resumed an export this window started", async () => {
  // The other window picked up every export the engine owed, this one too, and claimed its save first.
  render = { ...render, state: "done", progress: 1 };
  asked.save.mockRejectedValue("Export is already saving in another Scarlet window.");
  await exportFile(project, video);
  expect(job()).toBeUndefined();
  expect(asked.release).not.toHaveBeenCalled();
  expect(asked.discard).not.toHaveBeenCalled();
  expect(logged()).toEqual([ended("other-window")]);
});

it.each([["a new export", false], ["a resumed export", true]])("lets go of %s whose destination record can't be read, so a failure shown never saves later", async (_, resumed) => {
  render = { ...render, state: "done", progress: 1 };
  asked.save.mockRejectedValue("Export destinations could not be saved or read.");
  // Even when the engine can't hear that the export is settled, the destination is given up.
  asked.release.mockRejectedValue(new TypeError("Load failed"));
  if (resumed) {
    vi.spyOn(api, "exports").mockResolvedValue({ renders: [{ ...render, export: { owner: "11111111-1111-4111-8111-111111111111", name: NAME, ...DESTINATION } }] });
    await resumeExports();
  } else {
    await exportFile(project, video);
  }
  await vi.waitFor(() => expect(asked.discard).toHaveBeenCalledExactlyOnceWith(DESTINATION.ticket));
  expect(job()).toMatchObject({ phase: "failed", error: "Export destinations could not be saved or read." });
  expect(asked.release).toHaveBeenCalledExactlyOnceWith("rnd_export", resumed ? "11111111-1111-4111-8111-111111111111" : asked.request.mock.calls[0]![1].owner);
});

it("counts an export's percent only while it moves", () => {
  const job: ExportJob = { file: video, context: "c", version: "v", phase: "rendering", progress: 0.42, cancel: () => {} };
  expect(exportCounting(job)).toBe(true);
  // Not before the render starts, not once the picture is done, and not while the file is saved.
  expect([{ ...job, waiting: true }, { ...job, progress: 0.966 }, { ...job, phase: "saving" as const }, { ...job, phase: "choosing" as const }].map(exportCounting))
    .toEqual([false, false, false, false]);
});

it("records that a failure was shown, once, and leaves any other state alone", async () => {
  render = { ...render, state: "failed", error: "Disk full" };
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "failed", error: "Disk full" });
  expect(job()).not.toHaveProperty("seen");
  exportFailureSeen(PRJ);
  expect(job()).toMatchObject({ phase: "failed", error: "Disk full", seen: true });
  const shown = job();
  exportFailureSeen(PRJ);
  expect(job()).toBe(shown);
  // A finished export has nothing to mark as seen.
  useExports.setState({ jobs: { [PRJ]: { phase: "done", path: DESTINATION.path, context: "c" } } });
  exportFailureSeen(PRJ);
  expect(job()).toEqual({ phase: "done", path: DESTINATION.path, context: "c" });
});

it.each([408, 429, 500, 502, 503, 504])("resumes a temporary %s transfer failure without rendering again", async status => {
  render = { ...render, state: "done", progress: 1 };
  asked.save.mockRejectedValueOnce(`The engine could not deliver the file (${status} Temporary)`).mockResolvedValue(DESTINATION.path);
  vi.useFakeTimers();
  try {
    const saving = exportFile(project, video);
    await vi.advanceTimersByTimeAsync(500);
    expect(asked.save).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600);
    await saving;
    expect(asked.save).toHaveBeenCalledTimes(2);
    expect(job()).toMatchObject({ phase: "done", path: DESTINATION.path });
  } finally { vi.useRealTimers(); }
});

it("saves the file again when the engine went away under the save, and shows a failure that isn't the engine's", async () => {
  render = { ...render, state: "done", progress: 1 };
  // The engine restarted while the file was read: it is gone for one ask, then back with the render under its id.
  const there = asked.found.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  asked.save.mockRejectedValueOnce("error decoding response body").mockResolvedValue(DESTINATION.path);
  vi.useFakeTimers();
  const exporting = exportFile(project, video);
  await vi.advanceTimersByTimeAsync(1500);
  vi.useRealTimers();
  await exporting;
  expect(there).toHaveBeenCalledTimes(2);
  expect(asked.save).toHaveBeenCalledTimes(2);
  expect(job()).toEqual({ phase: "done", path: DESTINATION.path, context: fullRenderContext(project.project), mix: "main" });
  expect(logged()).toEqual([ended("done")]);

  // A folder that can't be written is the editor's to see, at once and with the engine there throughout.
  useExports.setState({ jobs: {} });
  asked.save.mockReset().mockRejectedValue("Could not write to the chosen folder (permission denied)");
  await exportFile(project, video);
  expect(asked.save).toHaveBeenCalledTimes(1);
  expect(job()).toMatchObject({ phase: "failed", error: "Could not write to the chosen folder (permission denied)" });

  // A file that stopped arriving part-way is read again too, in the app's own words for it. One that never gets
  // through ends on those words, not the HTTP library's.
  useExports.setState({ jobs: {} });
  asked.save.mockReset().mockRejectedValueOnce("The export stopped arriving from the engine.").mockResolvedValue(DESTINATION.path);
  await exportFile(project, video);
  expect(asked.save).toHaveBeenCalledTimes(2);
  expect(job()).toMatchObject({ phase: "done", path: DESTINATION.path });
  useExports.setState({ jobs: {} });
  asked.save.mockReset().mockRejectedValue("The export stopped arriving from the engine.");
  await exportFile(project, video);
  expect(asked.save).toHaveBeenCalledTimes(4);
  expect(job()).toMatchObject({ phase: "failed", error: "The export stopped arriving from the engine." });

  // An export shown as failed that the engine still owes is picked up when the engine is back.
  asked.save.mockReset().mockResolvedValue(DESTINATION.path);
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [{ ...render, export: { name: NAME, ticket: 4, owner: "own", path: DESTINATION.path } }] });
  await resumeExports();
  await vi.waitFor(() => expect(job()).toMatchObject({ phase: "done" }));
});

it("carries remainingSeconds from live render updates and clears it once saving begins", async () => {
  render = { ...render, state: "running", progress: 0.35, remainingSeconds: 240 };
  let finishSave!: (path: string) => void;
  asked.save.mockImplementation(() => new Promise<string>(resolve => { finishSave = resolve; }));

  const exporting = exportFile(project, video);
  await vi.waitFor(() => expect(job()).toMatchObject({ phase: "rendering", progress: 0.35, remainingSeconds: 240 }));

  // Socket update advances progress and updates remainingSeconds before the next poll.
  const nextRender: Render = { ...render, progress: 0.62, remainingSeconds: 95 };
  useProjectStore.setState({ current: { ...project, renders: [nextRender] } });
  await vi.waitFor(() => expect(job()).toMatchObject({ phase: "rendering", progress: 0.62, remainingSeconds: 95 }));

  // Finishing the render transitions to saving and clears remainingSeconds.
  const doneRender: Render = { ...render, state: "done", progress: 1, remainingSeconds: undefined };
  useProjectStore.setState({ current: { ...project, renders: [doneRender] } });
  await vi.waitFor(() => expect(job()).toMatchObject({ phase: "saving", remainingSeconds: undefined }));

  finishSave(DESTINATION.path);
  await exporting;
  expect(job()).toMatchObject({ phase: "done", path: DESTINATION.path });
});

const offline = new ScarletApiError(503, "device_offline", "That computer isn’t reachable right now.");
function interrupted() {
  const current = job();
  if (current?.phase !== "interrupted") throw new Error("Expected an interrupted export");
  return current;
}

it("offers to resume after the linked computer drops out as the export starts", async () => {
  useUiStore.setState({ exportStarNotice: "visible", exportNotice: { path: "/Movies/Old.mp4", format: "mp4" } });
  const signal = vi.spyOn(desktop, "alertExportInterrupted").mockResolvedValue();
  const owed = vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  const options = { range: { start: 1, end: 6 }, exportOptions: { height: 480, bestQuality: true } };
  const custom = { ...video, video: { ...video.video, ...options } };
  render = { ...render, ...options, state: "done" };
  asked.request.mockRejectedValueOnce(offline);
  // An edit made in the meantime shouldn't change what's exported.
  vi.spyOn(api, "projectHeader").mockResolvedValue({ project: { ...project.project, head: "new-version" } });
  const running = exportFile(project, custom);
  await vi.waitFor(() => expect(job()).toMatchObject({ phase: "interrupted", file: custom, resume: expect.any(Function) }));
  expect(signal).toHaveBeenCalledOnce();
  expect(useUiStore.getState()).toMatchObject({ exportNotice: null, exportStarNotice: "seen" });
  expect(asked.discard).not.toHaveBeenCalled();
  expect(JSON.stringify(localStorage)).not.toContain("/Users/me");
  expect(pendingExports()).toMatchObject([{ mode: "ask", request: { version: project.project.head, ...options } }]);
  await resumeExports();
  await exportFile(project, video);
  expect(asked.request).toHaveBeenCalledTimes(1);
  const resume = interrupted().resume!;
  owed.mockRejectedValueOnce(offline);
  resume();
  resume();
  await vi.waitFor(() => expect(owed).toHaveBeenCalledTimes(2));
  expect(interrupted().resume).toBeUndefined();
  expect(pendingExports()[0]?.mode).toBe("automatic");
  window.dispatchEvent(new Event("scarlet:reconnected"));
  await running;
  expect(asked.request.mock.calls).toEqual([asked.request.mock.calls[0], asked.request.mock.calls[0]]);
  expect(desktop.chooseVideoExport).toHaveBeenCalledOnce();
  expect(asked.save).toHaveBeenCalledExactlyOnceWith(4, api.renderFileUrl(render.id));
  expect(job()).toMatchObject({ phase: "done", path: DESTINATION.path, context: fullRenderContext(project.project) });
  expect(pendingExports()).toEqual([]);
});

it("reattaches to an accepted export after a lost reply without submitting or saving twice", async () => {
  asked.request.mockRejectedValueOnce(offline);
  const running = exportFile(project, video);
  await vi.waitFor(() => expect(job()?.phase).toBe("interrupted"));
  const owner = asked.request.mock.calls[0]![1].owner!;
  const accepted: Render = { ...render, state: "done", export: { owner, name: NAME, ...DESTINATION } };
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [accepted] });
  await resumeExports();
  expect(asked.save).not.toHaveBeenCalled();
  interrupted().resume!();
  await running;
  expect(asked.request).toHaveBeenCalledTimes(1);
  expect(asked.save).toHaveBeenCalledOnce();
  expect(asked.release).toHaveBeenCalledExactlyOnceWith(render.id, owner);
});

it("offers to resume at the last known progress when the link drops during rendering", async () => {
  vi.useFakeTimers();
  try {
    asked.found.mockRejectedValueOnce(offline);
    const running = exportFile(project, video);
    await vi.advanceTimersByTimeAsync(750);
    expect(interrupted().progress).toBe(0.3);
    const owner = asked.request.mock.calls[0]![1].owner!;
    const kept: Render = { ...render, progress: 0.72, export: { owner, name: NAME, ...DESTINATION } };
    vi.spyOn(api, "exports").mockResolvedValue({ renders: [kept] });
    interrupted().resume!();
    await vi.advanceTimersByTimeAsync(0);
    expect(job()).toMatchObject({ phase: "rendering", progress: 0.72 });
    initial.applyEvent({ type: "render.updated", projectId: PRJ, render: { ...kept, state: "done", progress: 1 } });
    await running;
    expect(asked.request).toHaveBeenCalledTimes(1);
    expect(asked.save).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("resumes a dropped file transfer with its original ticket and finished render", async () => {
  render = { ...render, state: "done" };
  asked.save.mockRejectedValueOnce("The export stopped arriving from the engine.");
  asked.found.mockRejectedValueOnce(offline);
  const running = exportFile(project, video);
  await vi.waitFor(() => expect(job()?.phase).toBe("interrupted"));
  const owner = asked.request.mock.calls[0]![1].owner!;
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [{ ...render, export: { owner, name: NAME, ...DESTINATION } }] });
  interrupted().resume!();
  await running;
  expect(asked.request).toHaveBeenCalledOnce();
  expect(asked.save.mock.calls).toEqual([[4, api.renderFileUrl(render.id)], [4, api.renderFileUrl(render.id)]]);
  expect(job()?.phase).toBe("done");
});

it("cancels an interrupted export and releases even a late acknowledgement without saving", async () => {
  asked.request.mockRejectedValueOnce(offline);
  const running = exportFile(project, video);
  await vi.waitFor(() => expect(job()?.phase).toBe("interrupted"));
  const waiting = interrupted();
  const owner = asked.request.mock.calls[0]![1].owner!;
  vi.spyOn(api, "exports").mockRejectedValueOnce(offline).mockResolvedValue({ renders: [{ ...render, state: "done", export: { owner, name: NAME, ...DESTINATION } }] });
  waiting.cancel();
  waiting.resume!();
  await running;
  await resumeExports();
  expect(job()).toBeUndefined();
  expect(asked.release).toHaveBeenCalledExactlyOnceWith(render.id, owner);
  expect(asked.save).not.toHaveBeenCalled();
  expect(asked.discard).toHaveBeenCalledExactlyOnceWith(4);
  expect(pendingExports()).toEqual([]);
});

function leftOver(mode: PendingExport["mode"]): PendingExport {
  return { projectId: PRJ, mode, progress: 0, device: "", settings: project.project.settings, request: {
    ...video.video, version: project.project.head!, owner: crypto.randomUUID(), export: { ...DESTINATION, name: NAME },
  } };
}

it("restores the offer after a restart while offline, without scheduling a retry before approval", async () => {
  rememberExport(leftOver("ask"));
  vi.spyOn(api, "exports").mockRejectedValueOnce(offline).mockResolvedValue({ renders: [] });
  await expect(resumeExports()).rejects.toBe(offline);
  expect(interrupted().resume).toBeTypeOf("function");
  await resumeExports();
  expect(asked.request).not.toHaveBeenCalled();
  expect(desktop.chooseVideoExport).not.toHaveBeenCalled();
  interrupted().cancel();
  expect(asked.discard).toHaveBeenCalledOnce();
});

it("restores automatic retry after a restart and checks the original ticket before rendering", async () => {
  const pending = leftOver("automatic");
  rememberExport(pending);
  render = { ...render, state: "done" };
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "projectHeader").mockResolvedValue({ project: project.project });
  await Promise.all([resumeExports(), resumeExports()]);
  await vi.waitFor(() => expect(job()?.phase).toBe("done"));
  expect(asked.keep).toHaveBeenCalledExactlyOnceWith(4);
  expect(asked.request).toHaveBeenCalledExactlyOnceWith(PRJ, expect.objectContaining({ owner: pending.request.owner, version: pending.request.version }));
  expect(asked.save).toHaveBeenCalledOnce();
  expect(desktop.chooseVideoExport).not.toHaveBeenCalled();
  expect(pendingExports()).toEqual([]);
});

it("never substitutes a changed video format for the original export on retry", async () => {
  rememberExport(leftOver("automatic"));
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "projectHeader").mockResolvedValue({ project: { ...project.project, settings: { ...project.project.settings, fps: 50 } } });
  await resumeExports();
  await vi.waitFor(() => expect(job()).toMatchObject({ phase: "failed", recoveryFailed: true, error: expect.stringContaining("format changed") }));
  expect(asked.request).not.toHaveBeenCalled();
  expect(asked.discard).toHaveBeenCalledExactlyOnceWith(4);
  expect(pendingExports()).toEqual([]);
});

it("cancels an unconfirmed export immediately if the other computer is already back", async () => {
  asked.request.mockRejectedValueOnce(offline);
  const running = exportFile(project, video);
  await vi.waitFor(() => expect(job()?.phase).toBe("interrupted"));
  const owner = asked.request.mock.calls[0]![1].owner!;
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [{ ...render, export: { owner, name: NAME, ...DESTINATION } }] });
  interrupted().cancel();
  await running;
  await vi.waitFor(() => expect(asked.release).toHaveBeenCalledExactlyOnceWith(render.id, owner));
  expect(asked.save).not.toHaveBeenCalled();
  expect(pendingExports()).toEqual([]);
});

it("exports locally while a copy with the same id waits for a linked computer", async () => {
  const device = "12345678-1234-4123-8123-123456789abc";
  rememberExport({ ...leftOver("ask"), device });
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  await resumeExports();
  const remote = job(device);
  expect(remote?.phase).toBe("interrupted");
  expect(job()).toBeUndefined();
  render = { ...render, state: "done", progress: 1 };
  await exportFile(project, video);
  expect(job()).toMatchObject({ phase: "done", path: DESTINATION.path });
  expect(job(device)).toBe(remote);
  if (remote?.phase === "interrupted") remote.cancel();
  expect(job()?.phase).toBe("done");
});

it("follows an approved retry on its own computer even when Scarlet restarts in the library", async () => {
  const device = "12345678-1234-4123-8123-123456789abc";
  const peer = clientForDevice(device);
  const pending = { ...leftOver("automatic"), device };
  rememberLinkedExport(device, PRJ, { renderId: "rnd_previous", name: "Previous.mp4", context: fullRenderContext(project.project) });
  rememberExport(pending);
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  vi.spyOn(peer, "exports").mockResolvedValue({ renders: [] });
  vi.spyOn(peer, "projectHeader").mockResolvedValue({ project: project.project });
  const remoteRequest = vi.spyOn(peer, "requestRender").mockResolvedValue({ render });
  const poll = vi.spyOn(peer, "render").mockResolvedValue({ render: { ...render, state: "done", progress: 1 } });
  const release = vi.spyOn(peer, "releaseRender").mockResolvedValue();
  await resumeExports();
  await vi.waitFor(() => expect(job(device)?.phase).toBe("rendering"));
  expect(pendingExports()[0]).toMatchObject({ device, renderId: render.id, mode: "automatic" });
  expect(asked.request).not.toHaveBeenCalled();
  expect(remoteRequest).toHaveBeenCalledTimes(1);
  expect(remoteRequest.mock.calls[0]![1].export).toEqual({ name: NAME, ticket: DESTINATION.ticket });
  // A different engine can report even the same render id. Only the owning engine may finish this save.
  initial.applyEvent({ type: "render.updated", projectId: PRJ, render: { ...render, state: "failed" } });
  await vi.waitFor(() => expect(job(device)?.phase).toBe("done"), { timeout: 2_000 });
  expect(poll).toHaveBeenCalledWith(render.id);
  expect(asked.save).toHaveBeenCalledExactlyOnceWith(DESTINATION.ticket, peer.renderFileUrl(render.id));
  expect(videoExport(job(device))).toEqual({ path: DESTINATION.path, context: fullRenderContext(project.project) });
  expect(lastLinkedExport(device, PRJ)).toBeUndefined();
  expect(release).toHaveBeenCalledExactlyOnceWith(render.id, pending.request.owner);
  expect(pendingExports()).toEqual([]);
});

const STUDIO = "12345678-1234-4123-8123-123456789abc";
/** Open a page of another computer, or of none. The window loads again for it and keeps nothing it had in memory. */
function openPage(address: string) {
  vi.useFakeTimers();
  vi.clearAllTimers();
  onTestFinished(() => {
    vi.useRealTimers();
    history.replaceState(null, "", "/");
    connectDesktopEngine(window.location.origin, "");
  });
  useExports.setState({ jobs: {} });
  useUiStore.setState({ exportNotice: null });
  history.replaceState(null, "", address);
  connectDesktopEngine("http://127.0.0.1:4111", "token");
  vi.spyOn(localApi(), "recordCheckpoint").mockResolvedValue();
}
/** Start an export on the page that is open, and return it as its computer then lists it. */
async function startExport(device: string): Promise<Render> {
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  void exportFile(project, video);
  await vi.waitFor(() => expect(job(device)).toMatchObject({ phase: "rendering", progress: 0.3 }));
  return { ...render, export: { owner: request.mock.calls[0]![1].owner!, name: NAME, ticket: DESTINATION.ticket } };
}

it.each([
  ["a linked project's export from Projects", STUDIO, `/p/${PRJ}?device=${STUDIO}`, "/"],
  // The copy on the other computer has the same id.
  ["this computer's export from a linked project", "", `/p/${PRJ}`, `/p/${PRJ}?device=${STUDIO}`],
])("finishes %s, where the editor chose and once", async (_, device, from, to) => {
  openPage(from);
  const owed = await startExport(device);
  openPage(to);
  const owner = clientForDevice(device);
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  vi.spyOn(owner, "exports").mockResolvedValue({ renders: [owed] });
  const release = vi.spyOn(owner, "releaseRender").mockResolvedValue();
  vi.spyOn(owner, "render").mockResolvedValue({ render: { ...owed, state: "done", progress: 1 } });
  await Promise.all([resumeExports(), resumeExports()]);
  await vi.waitFor(() => expect(job(device)).toMatchObject({ phase: "done", path: DESTINATION.path }), { timeout: 3_000 });
  expect(asked.save).toHaveBeenCalledExactlyOnceWith(DESTINATION.ticket, owner.renderFileUrl(render.id));
  expect(release).toHaveBeenCalledExactlyOnceWith(render.id, owed.export!.owner);
  expect(useUiStore.getState().exportNotice).toMatchObject({ projectId: PRJ, path: DESTINATION.path, format: "mp4" });
  expect(desktop.chooseVideoExport).toHaveBeenCalledOnce();
  expect(pendingExports()).toEqual([]);
});

it("keeps an export that stops while the editor is elsewhere until its project can say why", async () => {
  openPage(`/p/${PRJ}?device=${STUDIO}`);
  const owed = await startExport(STUDIO);
  const stopped: Render = { ...owed, state: "failed", error: "The encoder crashed" };
  openPage("/");
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  const peer = clientForDevice(STUDIO);
  const list = vi.spyOn(peer, "exports").mockResolvedValue({ renders: [owed] });
  const poll = vi.spyOn(peer, "render").mockResolvedValue({ render: stopped });
  const releasedAway = vi.spyOn(peer, "releaseRender").mockResolvedValue();
  await resumeExports();
  await vi.waitFor(() => expect(poll).toHaveBeenCalledOnce(), { timeout: 3_000 });
  await vi.waitFor(() => expect(job(STUDIO)?.phase).not.toBe("rendering"));
  // The link comes back: there is still nowhere to show it.
  list.mockResolvedValue({ renders: [stopped] });
  await resumeExports();
  await vi.advanceTimersByTimeAsync(1000);
  expect(releasedAway).not.toHaveBeenCalled();
  expect(asked.discard).not.toHaveBeenCalled();
  expect(logged().filter(line => line.includes("The encoder crashed"))).toHaveLength(1);

  openPage(`/p/${PRJ}?device=${STUDIO}`);
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [stopped] });
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue();
  await resumeExports();
  await vi.waitFor(() => expect(job(STUDIO)).toMatchObject({ phase: "failed", error: "The encoder crashed" }));
  await vi.waitFor(() => expect(asked.discard).toHaveBeenCalledExactlyOnceWith(DESTINATION.ticket));
  expect(release).toHaveBeenCalledExactlyOnceWith(render.id, owed.export!.owner);
  expect(asked.save).not.toHaveBeenCalled();
  expect(pendingExports()).toEqual([]);
});

it("asks a computer that is away for the export it accepted once it is back", async () => {
  openPage(`/p/${PRJ}?device=${STUDIO}`);
  const owed = await startExport(STUDIO);
  openPage("/");
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  const peer = clientForDevice(STUDIO);
  const list = vi.spyOn(peer, "exports").mockRejectedValue(offline);
  vi.spyOn(peer, "releaseRender").mockResolvedValue();
  await resumeExports();
  await resumeExports();
  await vi.advanceTimersByTimeAsync(0);
  expect(list).toHaveBeenCalledOnce();
  // It isn't known to be interrupted: nothing asks the editor to resume it.
  expect(job(STUDIO)).toBeUndefined();
  list.mockResolvedValue({ renders: [{ ...owed, state: "done", progress: 1 }] });
  window.dispatchEvent(new Event("scarlet:device-change"));
  await vi.waitFor(() => expect(job(STUDIO)?.phase).toBe("done"));
  expect(list).toHaveBeenCalledTimes(2);
  expect(asked.save).toHaveBeenCalledOnce();
});

it("forgets an accepted export its computer no longer owes", async () => {
  openPage(`/p/${PRJ}?device=${STUDIO}`);
  const owed = await startExport(STUDIO);
  expect(pendingExports()).toMatchObject([{ device: STUDIO, renderId: render.id, request: { owner: owed.export!.owner } }]);
  // The folder it goes to is only ever the desktop's to know.
  expect(JSON.stringify(localStorage)).not.toContain("/Users/me");
  openPage("/");
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  vi.spyOn(clientForDevice(STUDIO), "exports").mockResolvedValue({ renders: [] });
  await resumeExports();
  await vi.waitFor(() => expect(pendingExports()).toEqual([]));
  expect(job(STUDIO)).toBeUndefined();
  expect(asked.save).not.toHaveBeenCalled();
});

it("keeps the previous host download when a recovered export fails before the project opens", async () => {
  const device = "12345678-1234-4123-8123-123456789abc";
  const previous = { name: "Previous.mp4", context: "old edit", renderId: "rnd_previous", downloadId: crypto.randomUUID() };
  rememberLinkedExport(device, PRJ, previous);
  rememberExport({ ...leftOver("automatic"), device });
  asked.keep.mockRejectedValueOnce("Export destination expired");
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  await resumeExports();
  await vi.waitFor(() => expect(job(device)).toMatchObject({ phase: "failed", recoveryFailed: true }));
  expect(videoExport(job(device))).toMatchObject({ path: previous.name, context: previous.context, download: expect.anything() });
  expect(lastLinkedExport(device, PRJ)).toEqual(previous);
});

it("stops an approved retry during the reconnect check without sending another request", async () => {
  let answer!: (value: { renders: Render[] }) => void;
  const checking = new Promise<{ renders: Render[] }>(resolve => { answer = resolve; });
  asked.request.mockRejectedValueOnce(offline);
  vi.spyOn(api, "exports").mockReturnValueOnce(checking).mockResolvedValue({ renders: [] });
  const running = exportFile(project, video);
  await vi.waitFor(() => expect(job()?.phase).toBe("interrupted"));
  interrupted().resume!();
  await vi.waitFor(() => expect(api.exports).toHaveBeenCalledOnce());
  interrupted().cancel();
  answer({ renders: [] });
  await running;
  expect(asked.request).toHaveBeenCalledOnce();
  expect(job()).toBeUndefined();
  expect(asked.save).not.toHaveBeenCalled();
});

it("does not start a render for a destination already used in another window", async () => {
  rememberExport(leftOver("automatic"));
  asked.keep.mockRejectedValueOnce("Export destination expired");
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  await resumeExports();
  await vi.waitFor(() => expect(job()).toMatchObject({ phase: "failed", recoveryFailed: true }));
  expect(asked.request).not.toHaveBeenCalled();
  expect(asked.save).not.toHaveBeenCalled();
  expect(pendingExports()).toEqual([]);
});

it("reconciles repeated lost host-save responses without rendering or choosing a destination again", async () => {
  const device = "12345678-1234-4123-8123-123456789abc";
  rememberDevice({ id: device, name: "Studio" });
  const peer = clientForDevice(device);
  const pending = { ...leftOver("automatic"), device, renderId: render.id };
  pending.request.export = { name: NAME, ticket: 0, onHost: true };
  rememberExport(pending);
  const owed: Render = { ...render, state: "done", export: { ...pending.request.export, owner: pending.request.owner } };
  vi.spyOn(api, "exports").mockResolvedValue({ renders: [] });
  vi.spyOn(peer, "exports").mockResolvedValue({ renders: [owed] });
  const submit = vi.spyOn(peer, "requestRender");
  const release = vi.spyOn(peer, "releaseRender").mockResolvedValue();
  const requests: string[] = [];
  const hostSave = vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
    requests.push(String(url));
    return requests.length <= 4
      ? Response.json({ error: { code: "device_offline", message: "MacBook is offline." } }, { status: 503 })
      : Response.json({ path: "Movies/Scarlet Exports/Interview.mp4", downloadId: pending.request.owner });
  });
  vi.useFakeTimers();
  try {
    await resumeExports();
    await vi.advanceTimersByTimeAsync(0);
    expect(hostSave).toHaveBeenCalledOnce();
    expect(job(device)?.phase).toBe("interrupted");
    await vi.advanceTimersByTimeAsync(6100);
    expect(job(device)).toMatchObject({ phase: "done", path: "Movies/Scarlet Exports/Interview.mp4" });
  } finally { vi.useRealTimers(); }
  expect(hostSave).toHaveBeenCalledTimes(5);
  expect(requests.every(url => url.endsWith("/api/devices/exports/" + device))).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  expect(desktop.chooseVideoExport).not.toHaveBeenCalled();
  expect(asked.keep).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledExactlyOnceWith(render.id, pending.request.owner);
  expect(pendingExports()).toEqual([]);
  const download = videoExport(job(device))?.download;
  expect(download).toBeDefined();
  expect(useUiStore.getState().exportNotice).toMatchObject({ device: "Studio", download });
  expect(lastLinkedExport(device, PRJ)).toEqual({ name: "Interview.mp4", context: fullRenderContext(project.project),
    renderId: render.id, downloadId: pending.request.owner });
  expect(JSON.stringify(localStorage)).not.toContain("Movies/Scarlet Exports");
  const copy = vi.spyOn(desktop, "getVideoExport").mockResolvedValue(DESTINATION.path);
  await download!.getState().getFile();
  expect(copy.mock.calls[0]![1]).toBe(peer.fileUrl(`/exports/${pending.request.owner}/file`));
});

it("saves a timeline file again from the computer the export began on after a tab moved the window to another", async () => {
  const studio = "12345678-1234-4123-8123-123456789abc";
  const client = await import("./client");
  client.connectDesktopEngine("http://127.0.0.1:5999", "token");
  vi.spyOn(api, "recordCheckpoint").mockResolvedValue();
  vi.spyOn(api, "me").mockResolvedValue({} as Awaited<ReturnType<typeof api.me>>);
  const address = api.otioUrl(PRJ, project.project.head!);
  const there = vi.spyOn(clientForDevice(studio), "otioUrl");
  asked.save.mockImplementationOnce(async () => {
    client.setActiveDevice(studio);
    throw "The export stopped arriving from the engine.";
  });
  try { await exportFile(project, { ...video, name: "cut.otio", format: "otio" }); }
  finally { client.setActiveDevice(""); }
  expect(asked.save.mock.calls).toEqual([[DESTINATION.ticket, address], [DESTINATION.ticket, address]]);
  expect(there).not.toHaveBeenCalled();
});

it("recovers an accepted export when Scarlet reopens directly on an offline linked project", async () => {
  const page = `/p/${PRJ}?device=${STUDIO}`;
  openPage(page);
  const owed = await startExport(STUDIO);
  openPage(page);
  vi.spyOn(localApi(), "exports").mockResolvedValue({ renders: [] });
  const list = vi.spyOn(api, "exports").mockRejectedValue(offline);
  const submit = vi.spyOn(api, "requestRender");
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue();
  await resumeExports();
  expect(list).toHaveBeenCalledOnce();
  expect(job(STUDIO)).toBeUndefined();
  list.mockResolvedValue({ renders: [{ ...owed, state: "done", progress: 1 }] });
  window.dispatchEvent(new Event("scarlet:reconnected"));
  await vi.waitFor(() => expect(job(STUDIO)?.phase).toBe("done"));
  expect(list).toHaveBeenCalledTimes(2);
  expect(submit).not.toHaveBeenCalled();
  expect(asked.save).toHaveBeenCalledExactlyOnceWith(DESTINATION.ticket, api.renderFileUrl(render.id));
  expect(release).toHaveBeenCalledOnce();
  expect(pendingExports()).toEqual([]);
});

it.each([true, false])("delivers an offline cancellation once after reopening (same linked project: %s)", async same => {
  openPage(same ? `/p/${PRJ}?device=${STUDIO}` : "/");
  const saved = { ...leftOver("cancelled"), device: STUDIO, renderId: render.id };
  rememberExport(saved);
  vi.spyOn(localApi(), "exports").mockResolvedValue({ renders: [] });
  const peer = clientForDevice(STUDIO);
  const list = vi.spyOn(peer, "exports").mockRejectedValue(offline);
  const release = vi.spyOn(peer, "releaseRender").mockResolvedValue();
  await resumeExports();
  expect(release).not.toHaveBeenCalled();
  list.mockResolvedValue({ renders: [{ ...render, export: { ...saved.request.export, owner: saved.request.owner } }] });
  window.dispatchEvent(new Event(same ? "scarlet:reconnected" : "scarlet:device-change"));
  await vi.waitFor(() => expect(pendingExports()).toEqual([]));
  expect(release).toHaveBeenCalledExactlyOnceWith(render.id, saved.request.owner);
  expect(asked.save).not.toHaveBeenCalled();
  expect(job(STUDIO)).toBeUndefined();
});
