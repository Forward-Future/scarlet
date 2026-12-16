// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";

const importLocalFile = vi.hoisted(() => vi.fn(async (_projectId: string, path: string) => ({ id: `med_${path.length}`, name: path.split("/").pop()!, kind: "video", path } as unknown as MediaAsset)));
const store = vi.hoisted(() => ({ upsertMedia: vi.fn(), updateProject: vi.fn(async () => {}), current: null as { id: string; project: Project } | null }));
vi.mock("../../lib/upload", () => ({ importLocalFile }));
vi.mock("../../stores/project", () => ({ useProjectStore: { getState: () => store } }));

const SAVED = "scarlet.imports.v1";

beforeEach(() => {
  localStorage.clear();
  importLocalFile.mockClear();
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
  const at = JSON.parse(saved)[0].at as string;
  // b.mov reached the project just before the quit, so it isn't added twice.
  await relaunched.resumeImports("prj", [{ id: "med_b", name: "b.mov", kind: "video", path: "med_b.mov", provenance: { by: "human", createdAt: at } } as MediaAsset]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual(["/clips/a.mov", "https://example.com/c.mp4"]);
  expect((await import("../../lib/pendingImports")).pendingImports("prj")).toEqual([]);
  // Reopening the project again finds nothing left to do.
  importLocalFile.mockClear();
  await relaunched.resumeImports("prj", []);
  expect(importLocalFile).not.toHaveBeenCalled();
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
  const arrived = { ...video("extra.mov", 720, 1280, 24), provenance: { by: "human", createdAt: JSON.parse(saved)[1].at as string } } as MediaAsset;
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
  let release!: () => void;
  importLocalFile.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ id: "med_a", name: "a.mov" } as unknown as MediaAsset); }));
  const job = enqueueImports("prj", ["/clips/a.mov", "/clips/b.mov"]);
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledTimes(1));
  window.history.replaceState(null, "", `/p/prj_there?device=${studio}`);
  try {
    expect(pendingImports("prj")).toEqual([]);
    expect(pendingImports("prj", "").map(i => i.source)).toEqual(["/clips/a.mov", "/clips/b.mov"]);
    release();
    await job;
    expect(importLocalFile.mock.calls.map(call => call.slice(0, 2))).toEqual([["prj", "/clips/a.mov"], ["prj", "/clips/b.mov"]]);
    expect(localStorage.getItem(SAVED)).toBeNull();
    expect(localStorage.getItem(`${SAVED}.${studio}`)).toBeNull();
  } finally { window.history.replaceState(null, "", "/"); }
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
