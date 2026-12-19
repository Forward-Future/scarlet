// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { clientForDevice, localApi } from "../../lib/client";
import { announceProjectTrashed, announceTrashed, TrashUndoNote, useTrashUndo } from "./TrashUndo";

const first = { id: "prj_first", name: "First" };
const second = { id: "prj_second", name: "Second" };
const device = { id: "abcd1234-1111-2222-3333-444444444444", name: "Studio" };
const restored = { project: createProject("Restored") };
const el = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const action = () => el.querySelector<HTMLButtonElement>(".trash-undo-action")!;
const shortcut = (key = "z") => window.dispatchEvent(new KeyboardEvent("keydown", { key, code: "KeyZ", ctrlKey: true, cancelable: true }));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  document.body.append(el);
  root = createRoot(el);
  await act(() => root.render(<TrashUndoNote onRestored={vi.fn()} />));
});

afterEach(async () => {
  await act(() => root.unmount());
  el.remove();
  useTrashUndo.setState({ last: null });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a partial failure visible and retries just the failed project on its own computer", async () => {
  const local = vi.spyOn(localApi(), "restoreProject").mockResolvedValue(restored);
  const remote = vi.spyOn(clientForDevice(device.id), "restoreProject")
    .mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(restored);
  await act(() => announceTrashed([first, { ...second, device }]));
  await act(async () => action().click());
  await act(() => { vi.advanceTimersByTime(15_000); });
  expect(el.textContent).toContain("Offline");
  expect(el.textContent).toContain("Second");
  expect(el.textContent).not.toContain("First");
  expect(action().textContent).toBe("Try again");
  await act(async () => action().click());
  expect(local.mock.calls).toEqual([[first.id]]);
  expect(remote.mock.calls).toEqual([[second.id], [second.id]]);
  expect(el.textContent).toBe("");
});

it.each(["succeeds", "fails"])("leaves a newer move alone when a slow restore %s", async outcome => {
  let finish!: () => void;
  const restore = vi.spyOn(localApi(), "restoreProject").mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => outcome === "fails" ? reject(new Error("Offline")) : resolve(restored);
  })).mockResolvedValue(restored);
  await act(() => announceTrashed([first]));
  await act(() => { shortcut(); shortcut(); });
  expect(restore).toHaveBeenCalledTimes(1);
  await act(() => announceTrashed([second]));
  expect(action().disabled).toBe(false);
  await act(async () => finish());
  expect(el.textContent).toContain("Second");
  expect(action().textContent).toBe("Undo");
  await act(async () => { shortcut(); });
  expect(restore.mock.calls).toEqual([[first.id], [second.id]]);
  expect(el.textContent).toBe("");
});

it("takes a project back out with Ctrl+Z on a keyboard that types another alphabet", async () => {
  const restore = vi.spyOn(localApi(), "restoreProject").mockResolvedValue(restored);
  await act(() => announceTrashed([first]));
  await act(async () => { shortcut("я"); });
  expect(restore.mock.calls).toEqual([[first.id]]);
  expect(el.textContent).toBe("");
});

it("does not reopen a dismissed failure or keep the next note held", async () => {
  let fail!: () => void;
  vi.spyOn(localApi(), "restoreProject").mockImplementationOnce(() => new Promise((_, reject) => {
    fail = () => reject(new Error("Offline"));
  }));
  await act(() => announceTrashed([first]));
  await act(() => action().focus());
  await act(() => action().click());
  await act(() => el.querySelector<HTMLButtonElement>(".trash-undo-close")!.click());
  await act(async () => fail());
  expect(el.textContent).toBe("");
  await act(() => announceTrashed([second]));
  await act(() => announceTrashed([]));
  expect(el.textContent).toContain("Second");
  await act(() => { vi.advanceTimersByTime(8000); });
  expect(el.textContent).toBe("");
});

it.each([["Macintosh", "⌘Z"], ["Windows NT 10.0", "Ctrl+Z"], ["Linux x86_64", "Ctrl+Z"]])("names the Undo key on %s", async (system, keys) => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(system);
  await act(() => announceTrashed([first]));
  expect(action().title).toBe(`Undo (${keys})`);
});

it("carries the linked project's computer across one reload and discards expired moves", async () => {
  const reload = async () => {
    vi.resetModules();
    return (await import("./TrashUndo")).useTrashUndo.getState().last;
  };
  announceProjectTrashed(first.id, first.name, device.id);
  expect((await reload())?.projects).toMatchObject([{ ...first, device: { id: device.id } }]);
  expect(await reload()).toBeNull();
  announceProjectTrashed(first.id, first.name, device.id);
  vi.advanceTimersByTime(8000);
  expect(await reload()).toBeNull();
});

it.each(["Undo", "Dismiss", "its time running out"])("offers Undo for a linked computer's project without a reload, and not again after one once %s ends it", async end => {
  const restore = vi.spyOn(clientForDevice(device.id), "restoreProject").mockResolvedValue(restored);
  await act(() => announceProjectTrashed(first.id, first.name, device.id));
  expect(el.textContent).toContain("“First” moved to Trash");
  if (end === "Undo") await act(async () => action().click());
  else if (end === "Dismiss") await act(() => el.querySelector<HTMLButtonElement>(".trash-undo-close")!.click());
  else await act(() => { vi.advanceTimersByTime(8000); });
  expect(el.textContent).toBe("");
  expect(restore.mock.calls).toEqual(end === "Undo" ? [[first.id]] : []);
  expect(sessionStorage.getItem("scarlet.trashUndo")).toBeNull();
});
