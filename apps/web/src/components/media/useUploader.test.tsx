// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { ScarletApiError, type ProjectSummary } from "@scarlet/shared";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";
import { api } from "../../lib/client";

const importLocalFile = vi.hoisted(() => vi.fn());
const changeFileSend = vi.hoisted(() => vi.fn(async (_method: string, _id: string, _body: { sources: string[]; importIds: string[] }) => {}));
const localRequest = vi.hoisted(() => vi.fn(async () => ({})));
const remote = vi.hoisted(() => ({ activeDevice: "" }));
const store = vi.hoisted(() => ({
  upsertMedia: vi.fn(), updateProject: vi.fn(async () => {}),
  current: null as { id: string; project: Project; media: MediaAsset[] } | null,
}));
vi.mock("../../lib/client", async (original) => {
  const mod = await original<typeof import("../../lib/client")>();
  return { ...mod, localRequest, get activeDevice() { return remote.activeDevice; } };
});
vi.mock("../../lib/linkedDevices", () => ({ changeFileSend }));
vi.mock("../../lib/upload", () => ({ importLocalFile }));
vi.mock("../../stores/project", () => ({ useProjectStore: { getState: () => store } }));

let expandMediaPaths: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  remote.activeDevice = "";
  importLocalFile.mockReset();
  changeFileSend.mockReset().mockResolvedValue(undefined);
  store.updateProject.mockClear();
  store.current = null;
  vi.restoreAllMocks();
  expandMediaPaths = vi.spyOn(api, "expandMediaPaths").mockImplementation(async paths => ({ files: [...paths], folders: 0, emptyFolders: [] }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const video = (name: string, width: number, height: number, fps: number) => ({ id: `med_${name}`, name, kind: "video", path: name, width, height, fps }) as MediaAsset;
const summary = (project: Project, changes: Partial<ProjectSummary> = {}): ProjectSummary =>
  ({ id: project.id, name: project.name, settings: project.settings, head: project.head ?? null, mediaCount: 0, poster: null, pendingChanges: 0, openNotes: 0, ...changes });

/** The uploader of the project's screen, or of its card when `card` is given. */
async function uploader(projectId: string, card?: ProjectSummary) {
  const { useUploader } = await import("./UploadDropzone");
  let uploads!: ReturnType<typeof useUploader>;
  function Probe() { uploads = useUploader(projectId, card); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  return { uploads, unmount: () => act(async () => root.unmount()) };
}

/** Add files by path the way the project's screen or its card does, and wait for them to arrive. */
async function addFiles(projectId: string, paths: string[], card?: ProjectSummary) {
  const { uploads, unmount } = await uploader(projectId, card);
  await uploads.startPaths(paths);
  await unmount();
}

it("gives a project created empty the format of the first video added on its screen, once", async () => {
  const project = createProject("Interview");
  store.current = { id: project.id, project, media: [] };
  importLocalFile.mockResolvedValueOnce({ id: "med_voice", name: "voice.wav", kind: "audio", path: "voice.wav" })
    .mockResolvedValueOnce(video("camera.mp4", 3840, 2160, 29.97)).mockResolvedValueOnce(video("phone.mov", 1080, 1920, 60));
  await addFiles(project.id, ["/clips/voice.wav", "/clips/camera.mp4", "/clips/phone.mov"]);
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 3840, height: 2160, aspect: "16:9", fps: 29.97 }, expectedFormat: { settings: project.settings, head: null } }, project.id);
});

it("leaves the format alone when the project already has a video, an edit or a format of its own", async () => {
  const project = createProject("Interview");
  for (const current of [
    { project, media: [video("first.mp4", 1920, 1080, 30)] },
    { project: { ...project, head: "ver_first" }, media: [] },
    { project: { ...project, settings: { ...project.settings, aspect: "9:16" as const, width: 1080, height: 1920 } }, media: [] },
  ]) {
    store.current = { id: project.id, ...current };
    importLocalFile.mockResolvedValueOnce(video("camera.mp4", 3840, 2160, 29.97));
    await addFiles(project.id, ["/clips/camera.mp4"]);
  }
  expect(importLocalFile).toHaveBeenCalledTimes(3);
  expect(store.updateProject).not.toHaveBeenCalled();
});

it("gives a project created empty the format of the first video dropped on its card", async () => {
  const project = createProject("Interview");
  // Another project is on screen.
  const other = createProject("Elsewhere");
  store.current = { id: other.id, project: other, media: [] };
  importLocalFile.mockResolvedValueOnce(video("camera.mp4", 3840, 2160, 29.97));
  await addFiles(project.id, ["/clips/camera.mp4"], summary(project));
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 3840, height: 2160, aspect: "16:9", fps: 29.97 }, expectedFormat: { settings: project.settings, head: null } }, project.id);

  // A card whose project has a video already, or whose engine doesn't name it and has files, keeps its format.
  store.updateProject.mockClear();
  for (const card of [summary(project, { mediaCount: 1, poster: { mediaId: "med_first", time: 2 } }), summary(project, { mediaCount: 1, poster: undefined })]) {
    importLocalFile.mockResolvedValueOnce(video("camera.mp4", 3840, 2160, 29.97));
    await addFiles(project.id, ["/clips/camera.mp4"], card);
  }
  expect(store.updateProject).not.toHaveBeenCalled();
});

it("leaves the match to a new project's first files still waiting, so files added behind them don't set its format", async () => {
  const project = createProject("Interview");
  store.current = { id: project.id, project, media: [] };
  const { enqueueImports } = await import("./UploadDropzone");
  const { matchFirstClip } = await import("../../lib/firstClipFormat");
  let release!: () => void;
  importLocalFile.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(video("wide.mov", 1280, 720, 24)); }))
    .mockResolvedValueOnce(video("tall.mov", 1080, 1920, 60));
  const first = enqueueImports(project.id, ["/clips/wide.mov"], matchFirstClip(project));
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledTimes(1));
  const { uploads, unmount } = await uploader(project.id);
  const later = uploads.startPaths(["/clips/tall.mov"]);
  release();
  await Promise.all([first, later]);
  await unmount();
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 1280, height: 720, aspect: "16:9", fps: 24 }, expectedFormat: { settings: project.settings, head: null } }, project.id);
});

it("tells the engine which download was cancelled, since it goes on by itself with one it resumed after a restart", async () => {
  const project = createProject("Interview");
  const { enqueueImports } = await import("./UploadDropzone");
  let request: AbortSignal | undefined;
  importLocalFile.mockImplementationOnce((...args: unknown[]) => new Promise((_, reject) => {
    request = args[5] as AbortSignal;
    request.addEventListener("abort", () => reject(request!.reason));
  }));
  const adding = enqueueImports(project.id, ["https://media.example/clip.mp4"]);
  await vi.waitFor(() => expect(importLocalFile).toHaveBeenCalledOnce());
  const { uploads, unmount } = await uploader(project.id);
  await act(async () => uploads.localImport!.cancelDownload!());
  await adding;
  await unmount();
  expect(request!.aborted).toBe(true);
  expect(localRequest).toHaveBeenCalledExactlyOnceWith("DELETE", `/projects/${project.id}/media/import/${importLocalFile.mock.calls[0]![3]}`);
  expect((await import("../../lib/pendingImports")).pendingImports(project.id)).toEqual([]);
});

it("expands a dropped folder into its video files, imports all of them, and sets the project format from the best video", async () => {
  const project = createProject("Tier list");
  store.current = { id: project.id, project, media: [] };
  const folder = "D:\\Matt B\\tier list vid + kotlin\\raw";
  const clipA = `${folder}\\a.mp4`;
  const clipB = `${folder}\\b.mov`;
  expandMediaPaths.mockResolvedValueOnce({ files: [clipA, clipB], folders: 1, emptyFolders: [] });
  importLocalFile.mockResolvedValueOnce(video("a.mp4", 1080, 1920, 60))
    .mockResolvedValueOnce(video("b.mov", 3840, 2160, 30));

  await addFiles(project.id, [folder]);
  expect(expandMediaPaths).toHaveBeenCalledExactlyOnceWith([folder]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual([clipA, clipB]);
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 3840, height: 2160, aspect: "16:9", fps: 30 }, expectedFormat: { settings: project.settings, head: null } }, project.id);
});

it("keeps nested media and references under the open folder, adding the documents before footage", async () => {
  const project = createProject("Interview");
  store.current = { id: project.id, project, media: [] };
  const references = await import("../../pages/projectReferencesApi");
  const add = vi.spyOn(references, "addProjectReferences").mockResolvedValue(undefined);
  const files = ["/Shoot/clip.mov", "/Shoot/Notes/script.docx", "/Shoot/Graphics/frame.png"];
  expandMediaPaths.mockResolvedValueOnce({ files, folders: 1, emptyFolders: [], fileFolders: {
    "/Shoot/clip.mov": "Shoot", "/Shoot/Notes/script.docx": "Shoot/Notes", "/Shoot/Graphics/frame.png": "Shoot/Graphics",
  } });
  importLocalFile.mockResolvedValueOnce(video("clip.mov", 1920, 1080, 30))
    .mockResolvedValueOnce({ id: "frame", kind: "image", name: "frame.png", path: "frame.png" });
  const { uploads, unmount } = await uploader(project.id);
  await act(async () => { await uploads.startPaths(["/Shoot"], { folder: "Rushes" }); });
  await unmount();
  expect(add).toHaveBeenCalledExactlyOnceWith(project.id, ["/Shoot/Notes/script.docx"], "Rushes/Shoot/Notes");
  expect(add.mock.invocationCallOrder[0]).toBeLessThan(importLocalFile.mock.invocationCallOrder[0]!);
  expect(importLocalFile.mock.calls.map(call => [call[1], call[6]])).toEqual([
    ["/Shoot/clip.mov", "Rushes/Shoot"], ["/Shoot/Graphics/frame.png", "Rushes/Shoot/Graphics"],
  ]);
});

it("reports a clear error when a dropped folder contains no supported files", async () => {
  const project = createProject("Empty folder");
  store.current = { id: project.id, project, media: [] };
  const folder = "D:\\Matt B\\tier list vid + kotlin\\docs";
  expandMediaPaths.mockResolvedValueOnce({ files: [], folders: 1, emptyFolders: [{ path: folder, name: "docs" }] });

  const { useUploader } = await import("./UploadDropzone");
  let latest!: ReturnType<typeof useUploader>;
  function Probe() { latest = useUploader(project.id); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => { await latest.startPaths([folder]); });
  expect(importLocalFile).not.toHaveBeenCalled();
  expect(latest.items).toEqual([expect.objectContaining({
    name: "docs",
    error: "No supported files found in “docs”.",
  })]);
  await act(async () => root.unmount());
});

it("expands a folder in place if enqueueImports receives a directory directly and the server replies path_is_directory", async () => {
  const project = createProject("Resumed folder");
  store.current = { id: project.id, project, media: [] };
  const folder = "/footage/raw";
  const clip = "/footage/raw/take1.mp4";
  expandMediaPaths.mockResolvedValueOnce({ files: [clip], folders: 1, emptyFolders: [] });
  importLocalFile.mockRejectedValueOnce(new ScarletApiError(400, "path_is_directory", "raw is a folder"))
    .mockResolvedValueOnce(video("take1.mp4", 1920, 1080, 30));

  const { enqueueImports } = await import("./UploadDropzone");
  const { matchFirstClip } = await import("../../lib/firstClipFormat");
  await enqueueImports(project.id, [folder], matchFirstClip(project));
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual([folder, clip]);
  // The file goes in under an identity of its own.
  expect((importLocalFile.mock.calls[1] as unknown[])[3]).toEqual(expect.any(String));
  expect(store.updateProject).toHaveBeenCalledExactlyOnceWith(
    { settings: { width: 1920, height: 1080, aspect: "16:9", fps: 30 }, expectedFormat: { settings: project.settings, head: null } }, project.id);
});

it("says which dropped folder held more than was added, and adds the rest of it", async () => {
  const project = createProject("Camera card");
  store.current = { id: project.id, project, media: [] };
  const card = { path: "/Volumes/CARD", name: "CARD" }, clips = ["/Volumes/CARD/C0001.mp4", "/Volumes/CARD/C0002.mp4"];
  const leftOut = { name: "CARD", error: "Some files in “CARD” may have been left out. Scarlet can only add so much at once." };
  importLocalFile.mockImplementation(async (_id: string, path: string) => {
    if (path === card.path) throw new ScarletApiError(400, "path_is_directory", "CARD is a folder");
    return video(path.split("/").pop()!, 1920, 1080, 30);
  });
  const { useUploader } = await import("./UploadDropzone");
  let latest!: ReturnType<typeof useUploader>;
  function Probe() { latest = useUploader(project.id); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));

  expandMediaPaths.mockResolvedValueOnce({ files: [clips[0]!], folders: 1, emptyFolders: [], limitedFolders: [card] });
  await act(async () => { await latest.startPaths([card.path]); });
  expect(latest.items).toEqual([expect.objectContaining(leftOut)]);
  await act(async () => latest.dismiss(latest.items[0]!.id));

  // The same for a folder left waiting by an older session, which is searched when its turn comes.
  expandMediaPaths.mockResolvedValueOnce({ files: [clips[1]!], folders: 1, emptyFolders: [], limitedFolders: [card] });
  await act(async () => { await latest.startPaths([card.path], { expand: false }); });
  expect(latest.items).toEqual([expect.objectContaining(leftOut)]);
  expect(importLocalFile.mock.calls.map(call => call[1])).toEqual([clips[0], card.path, clips[1]]);
  await act(async () => { latest.dismiss(latest.items[0]!.id); root.unmount(); });
});

it("sends files added on a remote project through FileSends instead of importLocalFile", async () => {
  const studioId = "22222222-2222-4222-8222-222222222222";
  remote.activeDevice = studioId;
  const project = createProject("Remote shoot");
  store.current = { id: project.id, project, media: [] };

  // Media picker (expand: false) sends deduplicated paths straight to /api/devices/sends.
  const { uploads, unmount } = await uploader(project.id);
  await act(async () => {
    await uploads.startPaths(["/clips/a.mov", "/clips/b.mov", "/clips/a.mov"], { expand: false });
  });
  expect(changeFileSend).toHaveBeenCalledExactlyOnceWith("POST", "", {
    destination: studioId, projectId: project.id, sources: ["/clips/a.mov", "/clips/b.mov"], importIds: [expect.any(String), expect.any(String)],
  });
  expect(importLocalFile).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);

  // Dropped folders expand on the local computer and send the expanded files through FileSends too.
  changeFileSend.mockClear();
  expandMediaPaths.mockResolvedValueOnce({ files: ["/clips/raw/take1.mp4", "/clips/raw/take2.mp4"], folders: 1, emptyFolders: [] });
  await act(async () => { await uploads.startPaths(["/clips/raw"]); });
  expect(changeFileSend).toHaveBeenCalledExactlyOnceWith("POST", "", {
    destination: studioId, projectId: project.id, sources: ["/clips/raw/take1.mp4", "/clips/raw/take2.mp4"], importIds: [expect.any(String), expect.any(String)],
  });
  expect(importLocalFile).not.toHaveBeenCalled();
  await unmount();
});

it("hands files for another computer over once, however often the window carries on with its imports meanwhile", async () => {
  remote.activeDevice = "22222222-2222-4222-8222-222222222222";
  const { enqueueImports, resumeAllImports, resumeImports } = await import("./UploadDropzone");
  // The engine waits for the other computer to answer before it does.
  let answer!: () => void;
  changeFileSend.mockImplementation(() => new Promise<void>(resolve => { answer = resolve; }));
  const files = ["/clips/a.mov", "/clips/b.mov"];
  const added = enqueueImports("prj", files);
  // The link comes back, the project is read again, and the editor drops the same files once more.
  void resumeAllImports();
  void resumeImports("prj", []);
  void enqueueImports("prj", files);
  expect(changeFileSend.mock.calls.map(call => call[2].sources)).toEqual([files]);
  answer();
  await added;
  expect(localStorage.length).toBe(0);
});

it("leaves nothing to hand over again when Settings opens before the engine has answered", async () => {
  const studioId = "22222222-2222-4222-8222-222222222222";
  remote.activeDevice = studioId;
  onTestFinished(() => history.replaceState(null, "", "/"));
  history.replaceState(null, "", `/p/prj?device=${studioId}`);
  const { enqueueImports } = await import("./UploadDropzone");
  const added = enqueueImports("prj", ["/clips/a.mov"]);
  // Settings names no computer in its address.
  history.replaceState(null, "", "/settings");
  await added;
  expect(changeFileSend).toHaveBeenCalledOnce();
  expect({ ...localStorage }).toEqual({});
});

it("hands files over again under the same identity after a lost answer, except those that have arrived", async () => {
  const studioId = "22222222-2222-4222-8222-222222222222";
  remote.activeDevice = studioId;
  const { enqueueImports, resumeAllImports, resumeImports } = await import("./UploadDropzone");
  const offline = new TypeError("Failed to fetch");
  changeFileSend.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
  await enqueueImports("prj", ["/clips/a.mov", "/clips/b.mov"]);
  await resumeAllImports();
  await vi.waitFor(() => expect(changeFileSend).toHaveBeenCalledTimes(2));
  const [first, second] = changeFileSend.mock.calls.map(call => call[2]);
  expect(new Set(first!.importIds).size).toBe(2);
  expect(second).toEqual(first);
  await new Promise(resolve => setTimeout(resolve, 0));
  await resumeImports("prj", [{ ...video("a.mov", 1920, 1080, 24), importId: first!.importIds[0] }]);
  expect(changeFileSend).toHaveBeenCalledTimes(3);
  expect(changeFileSend.mock.calls[2]![2]).toEqual({ ...first, sources: ["/clips/b.mov"], importIds: [first!.importIds[1]] });
  expect(localStorage.length).toBe(0);
});

it("sends the files that can be read to another computer, names those that can't in one message, and keeps the rest if the engine goes away meanwhile", async () => {
  const studioId = "22222222-2222-4222-8222-222222222222";
  remote.activeDevice = studioId;
  const files = ["a", "gone", "b", "locked"].map(name => `/clips/${name}.mov`);
  const error = "“gone.mov”, “locked.mov” can’t be read on this computer.";
  changeFileSend.mockRejectedValueOnce(new ScarletApiError(400, "file_path", error, { unreadable: [files[1], files[3]] }))
    .mockRejectedValueOnce(new TypeError("Failed to fetch"));

  const { resumeAllImports, useUploader } = await import("./UploadDropzone");
  let latest!: ReturnType<typeof useUploader>;
  function Probe() { latest = useUploader("prj"); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => { await latest.startPaths(files, { expand: false }); });
  expect(latest.items).toEqual([expect.objectContaining({ name: "2 files", error })]);
  const [all, others] = changeFileSend.mock.calls.map(call => call[2]);
  expect(others).toEqual({ ...all, sources: [files[0], files[2]], importIds: [all!.importIds[0], all!.importIds[2]] });

  // The engine is back. Only the two it never answered for are handed over again.
  await act(async () => { await resumeAllImports(); });
  await vi.waitFor(() => expect(localStorage.length).toBe(0));
  expect(changeFileSend.mock.calls.slice(2).map(call => call[2])).toEqual([others]);
  await act(async () => { latest.dismiss(latest.items[0]!.id); root.unmount(); });
});

it("reports remote FileSends errors in the upload list cleanly", async () => {
  const studioId = "22222222-2222-4222-8222-222222222222";
  remote.activeDevice = studioId;
  const project = createProject("Remote error");
  store.current = { id: project.id, project, media: [] };
  changeFileSend.mockRejectedValueOnce(new Error("“locked.mov” can’t be read on this computer."));

  const { useUploader } = await import("./UploadDropzone");
  let latest!: ReturnType<typeof useUploader>;
  function Probe() { latest = useUploader(project.id); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => { await latest.startPaths(["/clips/locked.mov"], { expand: false }); });
  expect(latest.items).toEqual([expect.objectContaining({
    name: "locked.mov",
    error: "“locked.mov” can’t be read on this computer.",
  })]);
  await act(async () => root.unmount());
});
