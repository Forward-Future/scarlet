// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";

const importLocalFile = vi.hoisted(() => vi.fn(async (_projectId: string, path: string) => ({ id: `med_${path.length}`, name: path.split("/").pop()!, kind: "video", path } as unknown as MediaAsset)));
const store = vi.hoisted(() => ({ upsertMedia: vi.fn(), updateProject: vi.fn(async () => {}), current: null as { id: string; project: Project; media?: MediaAsset[] } | null }));
vi.mock("../../lib/upload", () => ({ importLocalFile }));
vi.mock("../../stores/project", () => ({ useProjectStore: { getState: () => store } }));

const SAVED = "scarlet.imports.v1";

beforeEach(() => {
  localStorage.clear();
  importLocalFile.mockReset();
  store.upsertMedia.mockClear();
  store.updateProject.mockClear();
  store.current = null;
  vi.resetModules();
});

/** Scarlet quit with `saved` on this computer. The next launch starts from that alone. */
async function relaunch(saved: string) {
  vi.resetModules();
  importLocalFile.mockClear();
  localStorage.setItem(SAVED, saved);
  return import("./UploadDropzone");
}

const video = (name: string, width: number, height: number, fps: number) => ({ id: `med_${name}`, name, kind: "video", path: name, width, height, fps }) as MediaAsset;

/** Queue files, hold the first one mid-copy, and return what a quit at that moment leaves saved. */
async function savedMidImport(projectId: string, paths: string[], firstFiles?: Project) {
  const { enqueueImports } = await import("./UploadDropzone");
  const { matchFirstClip } = await import("../../lib/firstClipFormat");
  let release!: () => void;
  importLocalFile.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ id: "med_held", name: "held" } as unknown as MediaAsset); }));
  const job = enqueueImports(projectId, paths, firstFiles && matchFirstClip(firstFiles));
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledTimes(1));
  const saved = localStorage.getItem(SAVED)!;
  release();
  await job;
  return saved;
}

it("restores the chosen media folder when an import resumes after quitting", async () => {
  const { resumeImports } = await relaunch(JSON.stringify([{
    projectId: "prj", source: "/shoot/take.mov", folder: "Rushes/shoot", at: new Date().toISOString(), started: false,
  }]));
  await resumeImports("prj", []);
  expect(importLocalFile).toHaveBeenCalledExactlyOnceWith("prj", "/shoot/take.mov", expect.any(Function),
    expect.any(String), false, undefined, "Rushes/shoot");
});

it("remembers imports until each file is in the project, and carries on with the rest after a quit", async () => {
  const { enqueueImports } = await import("./UploadDropzone");
  const { pendingImports } = await import("../../lib/pendingImports");
  let release!: () => void;
  importLocalFile.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ id: "med_a", name: "a.mov" } as unknown as MediaAsset); }));
  const job = enqueueImports("prj", ["/clips/a.mov", "/clips/b.mov", "https://example.com/c.mp4"]);
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledTimes(1));
  expect(pendingImports("prj").map(i => i.source)).toEqual(["/clips/a.mov", "/clips/b.mov", "https://example.com/c.mp4"]);
  const saved = localStorage.getItem("scarlet.imports.v1")!;
  release();
  await job;
  expect(pendingImports("prj")).toEqual([]);

  // Scarlet quit while the first file was copying. The next launch starts from what was saved.
  vi.resetModules();
  importLocalFile.mockClear();
  // The quit came a little after that snapshot: b.mov's copy had begun as well.
  localStorage.setItem("scarlet.imports.v1", JSON.stringify(JSON.parse(saved).map((i: { source: string }) => i.source === "/clips/b.mov" ? { ...i, started: true } : i)));
  const relaunched = await import("./UploadDropzone");
  // b.mov reached the project just before the quit, so it isn't added twice.
  await relaunched.resumeImports("prj", [{ id: "med_b", name: "b.mov", kind: "video", path: "med_b.mov", importId: JSON.parse(saved)[1].importId } as MediaAsset]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/a.mov", "https://example.com/c.mp4"]);
  expect((await import("../../lib/pendingImports")).pendingImports("prj")).toEqual([]);
  // Reopening the project again finds nothing left to do.
  importLocalFile.mockClear();
  await relaunched.resumeImports("prj", []);
  expect(importLocalFile).not.toHaveBeenCalled();
});

it.each([
  ["and both windows see the list change", true, false],
  ["and the second read the list only as it opened", false, false],
  ["and an older Scarlet had saved the list", false, true],
])("adds each file once when Scarlet is opened again while files are importing, %s", async (_case, live, older) => {
  // As the engine does it: a file sent again under the same identity is the one already there.
  const project = new Map<string, string>(), copying: (() => void)[] = [];
  importLocalFile.mockImplementation(async (_project: string, path: string, ...[, importId]: unknown[]) => {
    if (path === "/shoot/long.mov") await new Promise<void>(resolve => copying.push(resolve));
    project.set(importId as string, path);
    return { id: importId, name: path, kind: "video", path, importId } as MediaAsset;
  });
  const files = ["/shoot/long.mov", "/shoot/a.mov", "/shoot/b.mov"];
  if (older) localStorage.setItem(SAVED, JSON.stringify(files.map(source => ({ projectId: "prj", source, at: "2026-12-14T10:00:00.000Z", started: false }))));
  const first = await import("./UploadDropzone");
  const adding = older ? first.resumeImports("prj", []) : first.enqueueImports("prj", files);
  await vi.waitFor(() => expect(copying).toHaveLength(1));
  const saved = localStorage.getItem(SAVED)!;
  vi.resetModules();
  const second = await import("./UploadDropzone");
  const resumed = second.resumeImports("prj", []);
  await vi.waitFor(() => expect(copying).toHaveLength(2));
  copying[0]!();
  await adding;
  if (!live) localStorage.setItem(SAVED, saved);
  copying[1]!();
  await resumed;
  expect([...project.values()]).toEqual(files);
});

it("downloads a link once however often its project reopens, and again after a quit unless its file had arrived", async () => {
  const { enqueueImports, resumeImports } = await import("./UploadDropzone");
  const { pendingImports } = await import("../../lib/pendingImports");
  const link = "https://example.com/clips/interview.mp4?token=abc";
  let finish!: () => void;
  importLocalFile.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ id: "med_link", name: "interview.mp4" } as unknown as MediaAsset); }));
  const added = enqueueImports("prj", [link]);
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledTimes(1));
  expect(pendingImports("prj").map(i => i.source)).toEqual([link]);
  const saved = localStorage.getItem(SAVED)!;
  // The editor leaves the project and comes back while the link is still downloading.
  await resumeImports("prj", []);
  expect(importLocalFile).toHaveBeenCalledExactlyOnceWith("prj", link, expect.any(Function), JSON.parse(saved)[0].importId, false, expect.any(AbortSignal));
  finish();
  await added;
  expect(store.upsertMedia).toHaveBeenCalledExactlyOnceWith("prj", expect.objectContaining({ id: "med_link" }));
  expect(pendingImports("prj")).toEqual([]);

  // A link that failed isn't tried again when the project reopens.
  importLocalFile.mockRejectedValueOnce(new Error("Unreachable"));
  await enqueueImports("prj", [link]);
  expect(pendingImports("prj")).toEqual([]);
  importLocalFile.mockClear();
  await resumeImports("prj", []);
  expect(importLocalFile).not.toHaveBeenCalled();

  // Scarlet quit mid-download. The next launch starts the link again.
  const relaunched = await relaunch(saved);
  await relaunched.resumeImports("prj", []);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual([link]);
  expect((await import("../../lib/pendingImports")).pendingImports("prj")).toEqual([]);

  // The quit came just after the file arrived instead. The engine named it for the link's last part, so it isn't downloaded twice.
  const arrived = await relaunch(saved);
  await arrived.resumeImports("prj", [{ id: "med_link", name: "interview.mp4", kind: "video", path: "med_link.mp4", importId: JSON.parse(saved)[0].importId } as MediaAsset]);
  expect(importLocalFile).not.toHaveBeenCalled();
  expect((await import("../../lib/pendingImports")).pendingImports("prj")).toEqual([]);
});

it("sets a new project's format once every first file is in after a quit interrupted the import", async () => {
  const project = createProject("Interview");
  const saved = await savedMidImport(project.id, ["/clips/a.mov", "/clips/b.mov"], project);
  expect(JSON.parse(saved).map((i: { source: string; setsFormat?: boolean }) => [i.source, i.setsFormat])).toEqual([["/clips/a.mov", true], ["/clips/b.mov", true]]);

  // Scarlet quit while the first file was copying. The project reopens as it was created.
  const relaunched = await relaunch(saved);
  store.current = { id: project.id, project };
  let finishSecond!: () => void;
  importLocalFile.mockResolvedValueOnce(video("a.mov", 720, 1280, 24))
    .mockImplementationOnce(() => new Promise(resolve => { finishSecond = () => resolve(video("b.mov", 3840, 2160, 60)); }));
  const resumed = relaunched.resumeImports(project.id, []);
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledTimes(2));
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/a.mov", "/clips/b.mov"]);
  expect(importLocalFile.mock.calls.map(call => (call as unknown[])[4])).toEqual([true, true]);
  // The format waits for the file still copying. Both stay saved as first files until it is set.
  expect(store.updateProject).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(SAVED)!).map((i: { source: string; setsFormat?: boolean }) => [i.source, i.setsFormat]))
    .toEqual([["/clips/a.mov", true], ["/clips/b.mov", true]]);
  finishSecond();
  await resumed;
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 3840, height: 2160, aspect: "16:9", fps: 60 }, expectedFormat: { settings: project.settings, head: null } }, project.id);
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it("counts a first file that reached the project just before the quit with the rest", async () => {
  const project = createProject("Interview");
  const saved = await savedMidImport(project.id, ["/clips/a.mov", "/clips/b.mov"], project);
  const relaunched = await relaunch(saved);
  store.current = { id: project.id, project };
  importLocalFile.mockResolvedValueOnce(video("b.mov", 1080, 1080, 30));
  const arrived = { ...video("a.mov", 3840, 2160, 60), importId: JSON.parse(saved)[0].importId };
  await relaunched.resumeImports(project.id, [arrived]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/b.mov"]);
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 3840, height: 2160, aspect: "16:9", fps: 60 }, expectedFormat: { settings: project.settings, head: null } }, project.id);
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it("sets the format after a quit that came once every first file was in", async () => {
  const project = createProject("Interview");
  const at = "2026-11-06T20:00:00.000Z";
  const saved = ["a", "b"].map(name => ({ projectId: project.id, source: `/clips/${name}.mov`, at, setsFormat: true, started: true, importId: crypto.randomUUID() }));
  const { resumeImports } = await relaunch(JSON.stringify(saved));
  store.current = { id: project.id, project };
  await resumeImports(project.id, [{ ...video("a.mov", 3024, 1964, 60), importId: saved[0]!.importId }, { ...video("b.mov", 1920, 1080, 30), importId: saved[1]!.importId }]);
  expect(importLocalFile).not.toHaveBeenCalled();
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 1920, height: 1080, aspect: "16:9", fps: 30 }, expectedFormat: { settings: project.settings, head: null } }, project.id);
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it("keeps a new project's first files saved while another project is on screen, and matches its format once it opens", async () => {
  const project = createProject("Interview");
  const at = "2026-11-06T20:00:00.000Z";
  const first = ["/clips/voice.wav", "/clips/a.mov"].map(source => ({ projectId: project.id, source, at, setsFormat: true }));
  const { resumeImports } = await relaunch(JSON.stringify([...first, { projectId: project.id, source: "/clips/extra.mov", at }]));
  // voice.wav reached the project just before the quit.
  const voice = { id: "med_voice", name: "voice.wav", kind: "audio", path: "voice.wav", provenance: { by: "human", createdAt: at } } as MediaAsset;
  // Another project has the screen, so nothing shows whether this one is still new. Only the file added later carries on.
  const elsewhere = createProject("Elsewhere");
  store.current = { id: elsewhere.id, project: elsewhere };
  await resumeImports(project.id, [voice]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/extra.mov"]);
  expect(importLocalFile).toHaveBeenCalledWith(project.id, "/clips/extra.mov", expect.any(Function), expect.any(String), true, undefined);
  expect(JSON.parse(localStorage.getItem(SAVED)!)).toEqual(first);
  expect(store.updateProject).not.toHaveBeenCalled();

  // The project opens as it was created.
  store.current = { id: project.id, project };
  importLocalFile.mockClear();
  importLocalFile.mockResolvedValueOnce(video("a.mov", 720, 1280, 24));
  await resumeImports(project.id, [voice]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/a.mov"]);
  expect(importLocalFile).toHaveBeenCalledWith(project.id, "/clips/a.mov", expect.any(Function), expect.any(String), true, undefined);
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 720, height: 1280, aspect: "9:16", fps: 24 }, expectedFormat: { settings: project.settings, head: null } }, project.id);
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it("still imports first files that waited for their project when it opens no longer new, and keeps its format", async () => {
  const project = createProject("Interview");
  const first = { projectId: project.id, source: "/clips/a.mov", at: "2026-11-06T20:00:00.000Z", setsFormat: true };
  const { resumeImports } = await relaunch(JSON.stringify([first]));
  // No project is on screen yet.
  await resumeImports(project.id, []);
  expect(importLocalFile).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(SAVED)!)).toEqual([first]);

  // The project opens with an edit made before the quit.
  store.current = { id: project.id, project: { ...project, head: "ver_first" } };
  importLocalFile.mockResolvedValueOnce(video("a.mov", 720, 1280, 24));
  await resumeImports(project.id, []);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/a.mov"]);
  expect(store.updateProject).not.toHaveBeenCalled();
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it("leaves the format alone when the files waiting weren't a new project's first", async () => {
  const project = createProject("Interview");
  const saved = await savedMidImport(project.id, ["/clips/extra.mov"]);
  const relaunched = await relaunch(saved);
  // The project is still as it was created, so its format would follow a first file.
  store.current = { id: project.id, project };
  importLocalFile.mockResolvedValueOnce(video("extra.mov", 720, 1280, 24));
  await relaunched.resumeImports(project.id, []);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/extra.mov"]);
  expect(store.updateProject).not.toHaveBeenCalled();
});

it("lets only a new project's first files set its format, not one added behind them", async () => {
  const project = createProject("Interview");
  const { enqueueImports } = await import("./UploadDropzone");
  const { matchFirstClip } = await import("../../lib/firstClipFormat");
  let release!: () => void;
  importLocalFile.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ id: "med_held", name: "held" } as unknown as MediaAsset); }));
  const first = enqueueImports(project.id, ["/clips/voice.wav"], matchFirstClip(project));
  const later = enqueueImports(project.id, ["/clips/extra.mov"]);
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledTimes(1));
  const saved = localStorage.getItem(SAVED)!;
  release();
  await Promise.all([first, later]);

  const relaunched = await relaunch(saved);
  store.current = { id: project.id, project };
  const voice = { id: "med_voice", name: "voice.wav", kind: "audio", path: "voice.wav" } as MediaAsset;
  importLocalFile.mockResolvedValueOnce(voice).mockResolvedValueOnce(video("extra.mov", 720, 1280, 24));
  await relaunched.resumeImports(project.id, []);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/voice.wav", "/clips/extra.mov"]);
  // The first selection only had audio, so the next file can now supply the first video.
  expect(importLocalFile).toHaveBeenCalledWith(project.id, "/clips/extra.mov", expect.any(Function), expect.any(String), false, undefined);
  expect(store.updateProject).not.toHaveBeenCalled();

  // The file added later can also have reached the project before the quit, with the first one still to come.
  const again = await relaunch(JSON.stringify(JSON.parse(saved).map((i: { source: string }) => i.source === "/clips/extra.mov" ? { ...i, started: true } : i)));
  importLocalFile.mockResolvedValueOnce(voice);
  const arrived = { ...video("extra.mov", 720, 1280, 24), importId: JSON.parse(saved)[1].importId };
  await again.resumeImports(project.id, [arrived]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/voice.wav"]);
  expect(store.updateProject).not.toHaveBeenCalled();
});

it("carries on with a list saved before first files were marked", async () => {
  const at = "2026-11-06T20:00:00.000Z";
  localStorage.setItem(SAVED, JSON.stringify([
    { projectId: "prj", source: "/clips/a.mov", at }, { projectId: "other", source: "/clips/z.mov", at }, { projectId: "prj", source: "https://example.com/c.mp4", at },
  ]));
  const { resumeImports } = await import("./UploadDropzone");
  const { pendingImports } = await import("../../lib/pendingImports");
  expect(pendingImports("prj")).toEqual([{ projectId: "prj", source: "/clips/a.mov", at }, { projectId: "prj", source: "https://example.com/c.mp4", at }]);
  await resumeImports("prj", []);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/a.mov", "https://example.com/c.mp4"]);
  expect(pendingImports("prj")).toEqual([]);
  expect(pendingImports("other")).toEqual([{ projectId: "other", source: "/clips/z.mov", at }]);
});

it.each([
  ["Caf%C3%A9%20take.mp4", "Café take.mp4"],
  ["Caf%C3%A9%20take.mp4", "Caf%C3%A9%20take.mp4"],
  ["Caf%C3%A9%20take%2Emp4", "Café take.mp4"],
])("recognises a saved link ending in %s when its file is named %s", async (segment, name) => {
  const at = "2026-11-06T20:00:00.000Z";
  const link = `https://example.com/clips/${segment}`;
  const { resumeImports } = await relaunch(JSON.stringify([{ projectId: "prj", source: link, at }]));
  const arrived = { ...video(name, 1920, 1080, 30), provenance: { by: "human", createdAt: at } } as MediaAsset;
  await resumeImports("prj", [arrived]);
  expect(importLocalFile).not.toHaveBeenCalled();
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it("carries on with files saved with a garbled mark, and doesn't let them set the format", async () => {
  const project = createProject("Interview");
  const at = "2026-11-06T20:00:00.000Z";
  const { resumeImports } = await relaunch(JSON.stringify([
    { projectId: project.id, source: "/clips/a.mov", at, setsFormat: "true" }, { projectId: project.id, source: "/clips/b.mov", at, setsFormat: null },
  ]));
  const { pendingImports } = await import("../../lib/pendingImports");
  expect(pendingImports(project.id)).toEqual([{ projectId: project.id, source: "/clips/a.mov", at }, { projectId: project.id, source: "/clips/b.mov", at }]);
  // The project is still as it was created, so its format would follow a first file.
  store.current = { id: project.id, project };
  importLocalFile.mockResolvedValueOnce(video("a.mov", 720, 1280, 24));
  await resumeImports(project.id, []);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/a.mov", "/clips/b.mov"]);
  expect(store.updateProject).not.toHaveBeenCalled();
  expect(pendingImports(project.id)).toEqual([]);
});

it("keeps interrupted files and links across a restart, with the same import ID, until the engine has gone away under a file five times", async () => {
  const { enqueueImports } = await import("./UploadDropzone");
  const { pendingImports } = await import("../../lib/pendingImports");
  const { ScarletApiError } = await import("@scarlet/shared");
  const path = "/clips/a.mov";
  const link = "https://example.com/b.mov";
  importLocalFile.mockRejectedValueOnce(new ScarletApiError(503, "http_error", ""));
  await enqueueImports("prj", [path, link]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual([path]);
  const [first, next] = pendingImports("prj");
  expect(first).toMatchObject({ source: path, interrupted: true, importId: expect.any(String) });
  expect(next).toMatchObject({ source: link, started: false });

  // A second quit during the same long copy keeps the file too: it was dropped there once, unsaid.
  let resumed = await relaunch(localStorage.getItem(SAVED)!);
  for (let interruptions = 2; interruptions <= 5; interruptions++) {
    importLocalFile.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await resumed.resumeImports("prj", []);
    expect(importLocalFile).toHaveBeenCalledExactlyOnceWith("prj", path, expect.any(Function), first!.importId, false, undefined);
    expect(pendingImports("prj")).toMatchObject([{ source: path, importId: first!.importId, interruptions }, { source: link }]);
    resumed = await relaunch(localStorage.getItem(SAVED)!);
  }
  // A file that takes the engine down every time stops there, and the files behind it go on.
  importLocalFile.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await resumed.resumeImports("prj", []);
  expect(pendingImports("prj").map(i => i.source)).toEqual([link]);
  await resumed.resumeImports("prj", []);
  expect(importLocalFile.mock.calls.at(-1)?.[1]).toBe(link);
  expect(pendingImports("prj")).toEqual([]);
});

it("resumes when the new project's read arrives before the old import reports the disconnect", async () => {
  const { enqueueImports, resumeImports } = await import("./UploadDropzone");
  const { api } = await import("../../lib/client");
  vi.spyOn(api, "media").mockResolvedValue({ media: [] });
  let reject!: (reason: Error) => void;
  importLocalFile.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  const job = enqueueImports("prj", ["/a.mov", "/b.mov"]);
  await vi.waitFor(() => expect(reject).toBeTypeOf("function"));
  await resumeImports("prj", []);
  reject(new TypeError("Failed to fetch"));
  await job;
  await vi.waitFor(() => expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/a.mov", "/a.mov", "/b.mov"]));
  expect((await import("../../lib/pendingImports")).pendingImports("prj")).toEqual([]);
});

it("keeps the retry for the next engine when a project read preceded the outage", async () => {
  const { enqueueImports, resumeImports } = await import("./UploadDropzone");
  const { pendingImports } = await import("../../lib/pendingImports");
  const { api } = await import("../../lib/client");
  const offline = new TypeError("Failed to fetch");
  vi.spyOn(api, "media").mockRejectedValue(offline);
  let disconnect!: (reason: Error) => void;
  let online = false;
  importLocalFile.mockImplementationOnce(() => new Promise((_resolve, reject) => { disconnect = reject; }))
    .mockImplementationOnce(async () => {
      if (!online) throw offline;
      return video("a.mov", 1920, 1080, 24);
    });
  const job = enqueueImports("prj", ["/a.mov"]);
  await vi.waitFor(() => expect(disconnect).toBeTypeOf("function"));
  const importId = pendingImports("prj")[0]!.importId;
  // Reopening the project during the copy can finish long before the engine goes down.
  await resumeImports("prj", []);
  disconnect(offline);
  await job;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(importLocalFile).toHaveBeenCalledTimes(1);
  expect(pendingImports("prj")).toMatchObject([{ source: "/a.mov", importId, interrupted: true }]);

  online = true;
  await resumeImports("prj", []);
  expect(importLocalFile).toHaveBeenLastCalledWith("prj", "/a.mov", expect.any(Function), importId, false, undefined);
  expect(importLocalFile).toHaveBeenCalledTimes(2);
  expect(pendingImports("prj")).toEqual([]);
});

it("carries on the imports of every project at launch, not only the one on screen", async () => {
  const { pendingImports } = await import("../../lib/pendingImports");
  // Files dropped on two projects' cards, and a third project in the Trash, when Scarlet quit.
  const at = new Date().toISOString();
  const { resumeAllImports } = await relaunch(JSON.stringify([
    { projectId: "prj_a", source: "/clips/a.mov", at, started: false }, { projectId: "prj_b", source: "/clips/b.mov", at, started: false },
    { projectId: "prj_trashed", source: "/clips/c.mov", at, started: false }]));
  const { api } = await import("../../lib/client");
  const { ScarletApiError } = await import("@scarlet/shared");
  vi.spyOn(api, "media").mockImplementation(async id => {
    if (id === "prj_trashed") throw new ScarletApiError(404, "not_found", "");
    return { media: [] };
  });
  importLocalFile.mockImplementation(async (_project: string, path: string) => video(path, 1920, 1080, 24));
  await resumeAllImports();
  await vi.waitFor(() => expect(importLocalFile.mock.calls.map(call => [call[0], call[1]])).toEqual([["prj_a", "/clips/a.mov"], ["prj_b", "/clips/b.mov"]]));
  await vi.waitFor(() => expect(pendingImports("prj_a").concat(pendingImports("prj_b"))).toEqual([]));
  // A project that can't be read keeps its files for when it can.
  expect(pendingImports("prj_trashed").map(i => i.source)).toEqual(["/clips/c.mov"]);
});

it("lets go of files left waiting for a project that is gone for good, and keeps those of one that can still come back", async () => {
  const at = new Date().toISOString(), old = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const { resumeAllImports } = await relaunch(JSON.stringify([
    { projectId: "prj_gone", source: "/clips/a.mov", at: old, setsFormat: true },
    { projectId: "prj_gone", source: "/clips/sent.mov", at: old, destination: "studio" },
    { projectId: "prj_trashed", source: "/clips/b.mov", at: old },
    // The drive its library is on came unplugged during the import, and the default library was opened instead.
    { projectId: "prj_away", source: "/clips/c.mov", at }]));
  const client = await import("../../lib/client");
  const { ScarletApiError } = await import("@scarlet/shared");
  // The linked computer that one file goes to is offline.
  vi.spyOn(await import("../../lib/linkedDevices"), "changeFileSend").mockRejectedValue(new TypeError("Failed to fetch"));
  const read = vi.spyOn(client.api, "media").mockImplementation(async id => { throw new ScarletApiError(404, "not_found", `project ${id} not found`); });
  const trash = vi.spyOn(client.api, "trash").mockRejectedValue(new TypeError("Failed to fetch"));
  const saved = (key = SAVED): string[] => JSON.parse(localStorage.getItem(key)!).map((i: { source: string }) => i.source);
  // While the Trash can't be read, any of the projects may be in it.
  await resumeAllImports();
  expect(saved()).toEqual(["/clips/a.mov", "/clips/b.mov", "/clips/c.mov"]);
  trash.mockResolvedValue({ projects: [{ id: "prj_trashed" }] as Awaited<ReturnType<typeof client.api.trash>>["projects"] });
  await resumeAllImports();
  expect(saved()).toEqual(["/clips/b.mov", "/clips/c.mov"]);
  // The one for another computer is kept with that computer's.
  expect(saved(`${SAVED}.studio`)).toEqual(["/clips/sent.mov"]);
  // The next start asks only for the projects that can come back.
  read.mockClear();
  await resumeAllImports();
  expect(read.mock.calls).toEqual([["prj_trashed"], ["prj_away"]]);
  expect(importLocalFile).not.toHaveBeenCalled();
});

const STUDIO = "22222222-2222-4222-8222-222222222222";
const LINKED = `${SAVED}.${STUDIO}`;
/** Open a page of another computer, or of none. The window loads again for it, with only what was saved. */
async function openPage(address: string) {
  vi.resetModules();
  importLocalFile.mockClear();
  onTestFinished(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  });
  history.replaceState(null, "", address);
  const client = await import("../../lib/client");
  client.connectDesktopEngine("http://127.0.0.1:4111", "token");
  // What this computer's engine is asked to send to another one.
  const handedOver = vi.fn(async (_url: string, init?: RequestInit) => {
    void init;
    return Response.json({ sends: [] }, { status: 202 });
  });
  vi.stubGlobal("fetch", handedOver);
  return { client, ...await import("./UploadDropzone"), handedOver,
    sent: () => handedOver.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => [new URL(url).pathname, JSON.parse(String(init!.body))]) };
}

it("carries on this computer's imports while a project on another computer is open, and leaves that project alone", async () => {
  const at = new Date().toISOString();
  localStorage.setItem(SAVED, JSON.stringify([
    { projectId: "prj", source: "/clips/a.mov", at, started: true, importId: crypto.randomUUID() },
    { projectId: "prj", source: "/clips/b.mov", at, started: false }, { projectId: "prj_other", source: "/clips/c.mov", at, started: false },
    // A new project's first files wait for it to be on screen, also when its copy on the other computer is.
    { projectId: "prj", source: "/clips/first.mov", at, started: false, setsFormat: true }]));
  // The project that is open has the same id: it was moved there and back.
  const { client, resumeAllImports, resumeImports, sent } = await openPage(`/p/prj?device=${STUDIO}`);
  store.current = { id: "prj", project: createProject("Interview") };
  const here = vi.spyOn(client.localApi(), "media").mockResolvedValue({ media: [] });
  const there = vi.spyOn(client.api, "media");
  await resumeImports("prj", []);
  expect(importLocalFile).not.toHaveBeenCalled();
  // The page has just loaded, and the engine reconnects while it is open.
  await Promise.all([resumeAllImports(), resumeAllImports()]);
  await vi.waitFor(() => expect(JSON.parse(localStorage.getItem(SAVED)!)).toMatchObject([{ source: "/clips/first.mov", setsFormat: true }]));
  expect(importLocalFile.mock.calls.map(call => [call[0], call[1]])).toEqual([["prj", "/clips/a.mov"], ["prj", "/clips/b.mov"], ["prj_other", "/clips/c.mov"]]);
  expect(here).toHaveBeenCalled();
  expect(there).not.toHaveBeenCalled();
  expect(store.upsertMedia).not.toHaveBeenCalled();
  expect(store.updateProject).not.toHaveBeenCalled();
  expect(sent()).toEqual([]);
});

it("asks this computer's own Trash about its projects while another computer's is open", async () => {
  const at = new Date(Date.now() - 31 * 86_400_000).toISOString();
  localStorage.setItem(SAVED, JSON.stringify(["prj_gone", "prj_trashed"].map(projectId => ({ projectId, source: `/clips/${projectId}.mov`, at, started: false }))));
  const { client, resumeAllImports } = await openPage(`/p/prj_theirs?device=${STUDIO}`);
  const { ScarletApiError } = await import("@scarlet/shared");
  vi.spyOn(client.localApi(), "media").mockImplementation(async id => { throw new ScarletApiError(404, "not_found", `project ${id} not found`); });
  vi.spyOn(client.localApi(), "trash").mockResolvedValue({ projects: [{ id: "prj_trashed" }] as Awaited<ReturnType<typeof client.api.trash>>["projects"] });
  const theirs = vi.spyOn(client.api, "trash").mockResolvedValue({ projects: [] });
  await resumeAllImports();
  expect(JSON.parse(localStorage.getItem(SAVED)!)).toMatchObject([{ projectId: "prj_trashed" }]);
  expect(theirs).not.toHaveBeenCalled();
});

/** Go back to a page of `device`: in a window loaded again for it, or in the same one, as a project's tab does. */
async function goBack(away: Awaited<ReturnType<typeof openPage>>, device: string, again: boolean) {
  if (again) return openPage(device ? `/p/prj?device=${device}` : "/p/prj");
  importLocalFile.mockClear();
  away.client.setActiveDevice(device);
  return away;
}
/** What the project's page says of files that couldn't be added. */
async function problemsShown(page: Awaited<ReturnType<typeof openPage>>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let items: ReturnType<typeof page.useUploader>["items"] = [];
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(() => { items = page.useUploader("prj").items; return null; })));
  await act(async () => root.unmount());
  return items;
}

it.each([true, false])("keeps a file that can't be added while the editor is on another computer's project, and says why once they are back, the window loaded again = %s", async again => {
  const at = new Date().toISOString();
  localStorage.setItem(SAVED, JSON.stringify(["/clips/locked.mov", "/clips/b.mov"].map(source => ({ projectId: "prj", source, at, started: false }))));
  const away = await openPage(`/p/prj_theirs?device=${STUDIO}`);
  vi.spyOn(away.client.localApi(), "media").mockResolvedValue({ media: [] });
  const unreadable = new Error("“locked.mov” can’t be read.");
  importLocalFile.mockRejectedValueOnce(unreadable);
  await away.resumeAllImports();
  await vi.waitFor(() => expect(JSON.parse(localStorage.getItem(SAVED)!)).toMatchObject([{ source: "/clips/locked.mov" }]));
  // It isn't tried again and again there, where nothing can say why.
  await away.resumeAllImports();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/locked.mov", "/clips/b.mov"]);

  const back = await goBack(away, "", again);
  vi.spyOn(back.client.localApi(), "media").mockResolvedValue({ media: [] });
  importLocalFile.mockRejectedValueOnce(unreadable);
  await back.resumeAllImports();
  await back.resumeImports("prj", []);
  expect(await problemsShown(back)).toMatchObject([{ name: "locked.mov", error: "“locked.mov” can’t be read." }]);
  expect(importLocalFile).toHaveBeenCalledOnce();
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it("keeps a file that can't be added after a tab took the window to another computer, and shows the ones that arrive once it is back", async () => {
  const page = await openPage("/p/prj");
  vi.spyOn(page.client.localApi(), "media").mockResolvedValue({ media: [] });
  const begun: Array<{ arrive(): void; fail(error: Error): void }> = [];
  importLocalFile.mockImplementation((_id, path) => new Promise((resolve, reject) => {
    begun.push({ arrive: () => resolve({ id: `med_${path}`, name: path } as unknown as MediaAsset), fail: reject });
  }));
  const job = page.enqueueImports("prj", ["/clips/locked.mov", "/clips/b.mov", "/clips/c.mov"]);
  await vi.waitFor(() => expect(begun).toHaveLength(1));
  page.client.setActiveDevice(STUDIO);
  begun[0]!.fail(new Error("“locked.mov” can’t be read."));
  await vi.waitFor(() => expect(begun).toHaveLength(2));
  begun[1]!.arrive();
  await vi.waitFor(() => expect(begun).toHaveLength(3));
  // The project on screen there can be a copy of this one, with the same id.
  expect(store.upsertMedia).not.toHaveBeenCalled();
  page.client.setActiveDevice("");
  begun[2]!.arrive();
  await job;
  expect(store.upsertMedia).toHaveBeenCalledExactlyOnceWith("prj", expect.objectContaining({ name: "/clips/c.mov" }));
  expect(JSON.parse(localStorage.getItem(SAVED)!)).toMatchObject([{ source: "/clips/locked.mov" }]);

  await page.resumeAllImports();
  await vi.waitFor(() => expect(begun).toHaveLength(4));
  begun[3]!.fail(new Error("“locked.mov” can’t be read."));
  await vi.waitFor(async () => expect(await problemsShown(page)).toMatchObject([{ name: "locked.mov", error: "“locked.mov” can’t be read." }]));
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it.each(["page", "card"])("adds a dropped folder's files to the project it was dropped on, by its %s, though a tab took the window to another computer while the folder was read", async place => {
  const project = createProject("Interview");
  const page = await openPage(`/p/${project.id}`);
  const upload = await import("../../lib/upload");
  if (place === "page") store.current = { id: project.id, project, media: [] };
  let read!: () => void;
  vi.spyOn(page.client.localApi(), "expandMediaPaths").mockImplementation(() => new Promise(resolve => {
    read = () => resolve({ files: ["/shoot/a.mov"], folders: 2, emptyFolders: [{ name: "Empty", path: "/shoot/Empty" }], fileFolders: { "/shoot/a.mov": "Shoot" } });
  }));
  const format = vi.spyOn(page.client.localApi(), "updateProject").mockResolvedValue({ project });
  const theirs = vi.spyOn(page.client.clientForDevice(STUDIO), "updateProject");
  vi.mocked(upload.importLocalFile).mockResolvedValue(video("a.mov", 1080, 1920, 24));
  let uploads!: ReturnType<typeof page.useUploader>;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const card = { id: project.id, name: project.name, settings: project.settings, head: null, mediaCount: 0, poster: null, pendingChanges: 0, openNotes: 0 };
  const Probe = () => { uploads = page.useUploader(project.id, place === "card" ? card : undefined); return null; };
  await act(async () => root.render(createElement(Probe)));
  const dropped = uploads.startPaths(["/shoot"]);
  await vi.waitFor(() => expect(read).toBeDefined());
  page.client.setActiveDevice(STUDIO);
  store.current = null;
  await act(async () => { read(); await dropped; });
  expect(importLocalFile.mock.calls.map(call => call.slice(0, 2))).toEqual([[project.id, "/shoot/a.mov"]]);
  expect(page.sent()).toEqual([]);
  expect(format).toHaveBeenCalledExactlyOnceWith(project.id, expect.objectContaining({ settings: { width: 1080, height: 1920, aspect: "9:16", fps: 24 } }));
  expect(theirs).not.toHaveBeenCalled();
  expect(store.updateProject).not.toHaveBeenCalled();
  // What there is to say of it waits on that project's page.
  await act(async () => { page.client.setActiveDevice(""); root.render(createElement(Probe)); });
  await act(async () => root.render(createElement(() => { uploads = page.useUploader(project.id); return null; })));
  expect(uploads.items).toMatchObject([{ name: "Empty" }]);
  await act(async () => root.unmount());
});

it("hands files left waiting for another computer to this one's engine from Projects, each under one identity", async () => {
  const at = new Date().toISOString(), importId = crypto.randomUUID();
  const entry = (source: string) => ({ projectId: "prj", source, at, started: false, destination: STUDIO });
  localStorage.setItem(LINKED, JSON.stringify([{ ...entry("/clips/a.mov"), started: true, importId }, entry("/clips/b.mov")]));
  // An older Scarlet saved these with this computer's own, when Settings was open over the project.
  localStorage.setItem(SAVED, JSON.stringify([entry("/clips/c.mov")]));
  const { resumeAllImports, sent, handedOver } = await openPage("/");
  // The engine is gone before it can answer.
  handedOver.mockRejectedValue(new TypeError("Failed to fetch"));
  await resumeAllImports();
  await vi.waitFor(() => expect(sent()).toHaveLength(2));
  const saved = JSON.parse(localStorage.getItem(LINKED)!) as Array<{ source: string; importId: string }>;
  expect(saved.map(i => i.source)).toEqual(["/clips/a.mov", "/clips/b.mov", "/clips/c.mov"]);
  expect(saved[0]!.importId).toBe(importId);
  expect(localStorage.getItem(SAVED)).toBeNull();

  handedOver.mockReset().mockImplementation(async () => Response.json({ sends: [] }, { status: 202 }));
  await vi.waitFor(async () => {
    await resumeAllImports();
    expect(localStorage.getItem(LINKED)).toBeNull();
  });
  expect(sent()).toEqual([["/api/devices/sends", { destination: STUDIO, projectId: "prj", sources: saved.map(i => i.source), importIds: saved.map(i => i.importId) }]]);
  expect(importLocalFile).not.toHaveBeenCalled();
});

it.each([true, false])("sends the files saved for another computer that can be read, and keeps one that can't until that computer's page can say so, the window loaded again = %s", async again => {
  const at = new Date().toISOString();
  const saved = ["a", "gone", "b"].map(name => ({ projectId: "prj", source: `/clips/${name}.mov`, at, started: true, importId: crypto.randomUUID(), destination: STUDIO }));
  localStorage.setItem(LINKED, JSON.stringify(saved));
  // The engine takes none of the files while one can't be read, and names it.
  const engine = async (_url: string, init?: RequestInit) => {
    const { sources } = JSON.parse(String(init?.body ?? "{}")) as { sources?: string[] };
    const unreadable = sources?.filter(source => source === saved[1]!.source) ?? [];
    return unreadable.length
      ? Response.json({ error: { code: "file_path", message: "“gone.mov” can’t be read on this computer.", details: { unreadable } } }, { status: 400 })
      : Response.json({ sends: [] }, { status: 202 });
  };
  const away = await openPage("/");
  away.handedOver.mockImplementation(engine);
  await away.resumeAllImports();
  await vi.waitFor(() => expect(JSON.parse(localStorage.getItem(LINKED)!)).toEqual([saved[1]]));
  // It isn't tried again and again from Projects, where nothing can say why.
  await away.resumeAllImports();
  expect(away.sent().map(([, body]) => [body.sources, body.importIds])).toEqual([saved, [saved[0]!, saved[2]!]]
    .map(files => [files.map(i => i.source), files.map(i => i.importId)]));

  const back = await goBack(away, STUDIO, again);
  back.handedOver.mockImplementation(engine);
  await back.resumeAllImports();
  await back.resumeImports("prj", []);
  await vi.waitFor(async () => expect(await problemsShown(back)).toMatchObject([{ name: "gone.mov", error: "“gone.mov” can’t be read on this computer." }]));
  expect(localStorage.getItem(LINKED)).toBeNull();
});

it.each([true, false])("retries a resumed format save after another disconnect, with all files already imported = %s", async allArrived => {
  const project = createProject("Portrait");
  const file = { ...video("phone.mov", 1080, 1920, 24), importId: crypto.randomUUID() };
  const saved = [{ projectId: project.id, source: "/clips/phone.mov", at: new Date().toISOString(), started: true,
    importId: file.importId, setsFormat: true }];
  const { resumeImports } = await relaunch(JSON.stringify(saved));
  store.current = { id: project.id, project };
  if (!allArrived) importLocalFile.mockResolvedValueOnce(file);
  store.updateProject.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await resumeImports(project.id, allArrived ? [file] : []);
  expect(JSON.parse(localStorage.getItem(SAVED)!)).toMatchObject(saved);
  await resumeImports(project.id, [file]);
  expect(store.updateProject).toHaveBeenCalledTimes(2);
  expect(store.updateProject).toHaveBeenLastCalledWith(expect.objectContaining({
    settings: { width: 1080, height: 1920, aspect: "9:16", fps: 24 },
  }), project.id);
  expect(importLocalFile).toHaveBeenCalledTimes(allArrived ? 0 : 1);
  expect(localStorage.getItem(SAVED)).toBeNull();
});

it("clears a recovered batch with one storage write and leaves other projects alone", async () => {
  const at = new Date().toISOString();
  const files = Array.from({ length: 500 }, (_, i) => ({ ...video(`${i}.mov`, 1920, 1080, 30), importId: crypto.randomUUID() }));
  const other = { projectId: "other", source: "/clips/0.mov", at };
  const { resumeImports } = await relaunch(JSON.stringify([
    ...files.map(file => ({ projectId: "prj", source: `/clips/${file.name}`, at, started: true, importId: file.importId })), other,
  ]));
  const write = vi.spyOn(localStorage, "setItem");
  try {
    await resumeImports("prj", files);
    expect(write.mock.calls.filter(([key]) => key === SAVED)).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(SAVED)!)).toEqual([other]);
  } finally { write.mockRestore(); }
});

it("keeps the rest of a batch on this computer's list while a tab shows another computer's project", async () => {
  const studio = "11111111-1111-4111-8111-111111111111";
  const { enqueueImports } = await import("./UploadDropzone");
  const { pendingImports } = await import("../../lib/pendingImports");
  const { setActiveDevice } = await import("../../lib/client");
  let release!: () => void;
  importLocalFile.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ id: "med_a", name: "a.mov" } as unknown as MediaAsset); }));
  const job = enqueueImports("prj", ["/clips/a.mov", "/clips/b.mov"]);
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledTimes(1));
  setActiveDevice(studio);
  window.history.replaceState(null, "", `/p/prj_there?device=${studio}`);
  try {
    expect(pendingImports("prj")).toEqual([]);
    expect(pendingImports("prj", "").map(i => i.source)).toEqual(["/clips/a.mov", "/clips/b.mov"]);
    release();
    await job;
    expect(importLocalFile.mock.calls.map(call => call.slice(0, 2))).toEqual([["prj", "/clips/a.mov"], ["prj", "/clips/b.mov"]]);
    expect(localStorage.getItem(SAVED)).toBeNull();
    expect(localStorage.getItem(`${SAVED}.${studio}`)).toBeNull();
  } finally { setActiveDevice(""); window.history.replaceState(null, "", "/"); }
});

it("hands a file on its way to another computer over once, though the window comes back to its project meanwhile", async () => {
  const studio = "11111111-1111-4111-8111-111111111111";
  const { resumeAllImports } = await relaunch(JSON.stringify([
    { projectId: "prj", source: "/clips/a.mov", destination: studio, at: new Date().toISOString() },
  ]));
  const linked = await import("../../lib/linkedDevices");
  let answer!: () => void;
  const send = vi.spyOn(linked, "changeFileSend").mockImplementation(() => new Promise<void>(resolve => { answer = resolve; }));
  await resumeAllImports();
  await resumeAllImports();
  expect(send).toHaveBeenCalledOnce();
  answer();
  await vi.waitFor(() => expect(localStorage.getItem(SAVED) ?? "[]").toBe("[]"));
});
