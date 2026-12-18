// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as client from "../../lib/client";
import { api } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { MediaDrawer } from "./MediaDrawer";
import { MediaFileActions, MediaFolders, RemovedMedia } from "./MediaFolders";
import { indexMediaFolders, rememberMediaFolders, sourceFolder } from "./mediaFolderIndex";
import { WatchedFolders } from "./WatchedFolders";

let el: HTMLDivElement, root: Root, current: ProjectData;
const previous = useProjectStore.getState();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  current = {
    id: PRJ, project: { ...project, mediaFolders: ["Empty"], referenceFiles: [
      { id: "att_1", name: "script.pdf", size: 20, folder: "Shoot/Planning" },
    ] }, media: [{ ...db.media[PRJ]![0]!, name: "camera.mov", folder: "Shoot", provenance: { by: "human" } }],
    timeline: null, changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, versions: [],
  };
  useProjectStore.setState({ current, recheckMissingMedia: vi.fn() });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  vi.spyOn(api, "removedMedia").mockResolvedValue({ files: [] });
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  useProjectStore.setState(previous, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const click = (label: string) => act(async () => {
  const button = [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === label || b.getAttribute("aria-label") === label);
  expect(button, label).toBeTruthy();
  button!.click();
});

it("navigates from the root through a dropped folder, keeps references in place and sends new imports to the open folder", async () => {
  const startPaths = vi.fn();
  vi.spyOn(desktop, "pickFiles").mockResolvedValue(["/other/take.wav"]);
  await act(async () => root.render(<MemoryRouter><MediaDrawer onClose={vi.fn()} onPlay={vi.fn()}
    uploads={{ items: [], localImport: null, dismiss: vi.fn(), startPaths }} /></MemoryRouter>));
  expect([...el.querySelectorAll(".media-folder-item")].map(row => row.textContent)).toEqual(["Empty0 files", "Shoot2 files"]);
  expect(el.textContent).not.toContain("camera.mov");
  await click("Shoot2 files");
  expect(el.textContent).toContain("camera.mov");
  expect(el.textContent).not.toContain("script.pdf");
  await click("Planning1 file");
  expect(el.textContent).toContain("script.pdf");
  expect(el.textContent).not.toContain("camera.mov");
  await click("Add files");
  expect(startPaths).toHaveBeenCalledWith(["/other/take.wav"], { expand: false, folder: "Shoot/Planning" });
  await click("All media");
  expect(el.querySelectorAll(".media-folder-item")).toHaveLength(2);
});

it("creates a subfolder under the open folder and only offers removal for empty leaves", async () => {
  const updateProject = vi.fn(async () => {});
  const onOpen = vi.fn();
  useProjectStore.setState({ updateProject });
  const folders = indexMediaFolders(current.project, current.media);
  const render = (folder: string) => act(async () => root.render(
    <MediaFolders projectId={PRJ} folder={folder} editable folders={folders} onOpen={onOpen} />));
  await render("");
  expect(el.querySelectorAll(".media-folder-remove")).toHaveLength(1);
  await click("Remove folder Empty");
  await click("Remove");
  expect(updateProject).toHaveBeenCalledWith({ mediaFolder: { action: "remove", folder: "Empty" } }, PRJ);
  await render("Shoot");
  await click("New folder");
  const input = el.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Extras");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(updateProject).toHaveBeenCalledWith({ mediaFolder: { action: "create", folder: "Shoot/Extras" } }, PRJ);
  expect(onOpen).toHaveBeenCalledWith("Shoot/Extras");
});

it("confirms a move, removal and restore without calling permanent deletion", async () => {
  const file = current.media[0]!;
  const organize = vi.spyOn(api, "organizeMedia").mockResolvedValueOnce({ media: { ...file, folder: undefined } })
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ media: file });
  const erase = vi.spyOn(api, "removeMedia");
  const folders = indexMediaFolders(current.project, current.media);
  await act(async () => root.render(<MediaFileActions projectId={PRJ} file={file} folders={folders} />));
  await click("Options for camera.mov");
  await click("Move to folder…");
  await click("Move");
  expect(organize).toHaveBeenCalledWith(PRJ, file.id, { action: "move", folder: null });
  await click("Options for camera.mov");
  await click("Remove from project…");
  expect(el.textContent).toContain("stays on disk");
  await click("Remove");
  expect(organize).toHaveBeenCalledWith(PRJ, file.id, { action: "remove", name: file.name });
  expect(useProjectStore.getState().current?.media).toHaveLength(0);
  vi.mocked(api.removedMedia).mockResolvedValue({ files: [file] });
  await act(async () => root.render(<RemovedMedia projectId={PRJ} mediaCount={0} />));
  await click("Restore");
  expect(organize).toHaveBeenCalledWith(PRJ, file.id, { action: "restore" });
  expect(el.querySelector("details")).toBeNull();
  expect(useProjectStore.getState().current?.media[0]?.id).toBe(file.id);
  expect(erase).not.toHaveBeenCalled();
});

it("suggests only a dropped source that unambiguously matches this project and folder", () => {
  rememberMediaFolders(PRJ, { "/one/Shoot/Audio/take.wav": "Rushes/Shoot/Audio" });
  expect(sourceFolder(PRJ, "Rushes/Shoot/Audio")).toBe("/one/Shoot/Audio");
  expect(sourceFolder(PRJ, "Rushes/Shoot")).toBe("/one/Shoot");
  expect(sourceFolder(PRJ, "Rushes")).toBeUndefined();
  expect(sourceFolder("other", "Rushes/Shoot")).toBeUndefined();
  rememberMediaFolders(PRJ, { "/two/Shoot/take.mov": "Rushes/Shoot" });
  expect(sourceFolder(PRJ, "Rushes/Shoot")).toBeUndefined();
});

it("offers to watch a dropped folder only until it is watched, whichever way its accent is written", async () => {
  const dropped = "/one/Sesión".normalize("NFC"), header = document.createElement("div");
  vi.spyOn(client, "localRequest").mockResolvedValue({ folders: [
    { id: "w1", name: "Sesión", folder: dropped.normalize("NFD"), mediaFolder: "Sesión", results: [] },
  ] });
  const show = (source: string) => act(async () => root.render(<WatchedFolders projectId={PRJ} projectName="Interview" header={header}
    compact={false} notice="" currentFolder="Sesión" sourceFolder={source} />));
  await show("/two/Sesión");
  expect(header.textContent).toBe("Watch this folder");
  await show(dropped);
  expect(header.textContent).toBe("");
});

it("keeps the folder name being typed when Esc only puts away an input method's suggestions", async () => {
  await act(async () => root.render(
    <MediaFolders projectId={PRJ} folder="Shoot" editable folders={indexMediaFolders(current.project, current.media)} onOpen={vi.fn()} />));
  await click("New folder");
  const field = () => el.querySelector<HTMLInputElement>('input[aria-label="Folder name"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "取材");
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true })));
  expect(field()?.value).toBe("取材");
  await act(async () => field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(field()).toBeNull();
});
