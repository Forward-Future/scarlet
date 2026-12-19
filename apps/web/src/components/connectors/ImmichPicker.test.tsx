// @vitest-environment happy-dom
import type { ImmichItem, ImmichReview } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectOption } from "../../../test/selectOption";
import { startAppLog, stopAppLog } from "../../lib/appLog";
import { startUiLog, stopUiLog } from "../../lib/uiLog";
import { ImmichConnectionCard } from "./ImmichPicker";

const { local, tools } = vi.hoisted(() => ({ local: vi.fn(), tools: vi.fn() }));
vi.mock("../../lib/client", () => ({
  localRequest: local, localPreview: vi.fn().mockRejectedValue(new Error("No preview")), errorMessage: (e: Error) => e.message,
}));
vi.mock("../../lib/videoTools", () => ({ requireVideoTools: tools }));

const sessionId = "session";
const connection = {
  sessionId, origin: "https://photos.example.com",
  albums: [{ id: "weekend", name: "Weekend" }, { id: "work", name: "Work trip" }],
};
const projects = [
  { id: "archived", name: "Archived", archived: true },
  { id: "first", name: "Film" }, { id: "second", name: "Travel edit" },
];
const first: ImmichItem = {
  id: "a", name: "Camera.mp4", capturedAt: "2026-12-01T04:30:12Z", duration: "1:23", durationMs: 83000,
  favorite: true, size: 2 * 1024 ** 3, status: "ready", revision: "fixture",
};
const second = { ...first, id: "b", name: "Lake.mp4", favorite: false, size: 1024 ** 3 };
const weekend: ImmichReview = {
  snapshotId: "one", approved: true, mounts: [], videos: [first, second,
    { ...first, id: "c", name: "Bridge.mp4", status: "existing" },
    { ...first, id: "d", name: "Tree.mp4", status: "unavailable", reason: "Original missing." },
  ],
};
const work = { ...weekend, snapshotId: "two", videos: [{ ...first, id: "e", name: "Street.mp4" }] };
const unapproved: ImmichReview = {
  snapshotId: "check", approved: false, mounts: [{ id: "drive", label: "Media NAS", count: 2 }],
  videos: [first, second].map(item => ({ ...item, status: "unavailable" })),
};

let container: HTMLDivElement, root: Root;
const dialog = () => container.querySelector("dialog")!;
const button = (text: string) => [...(dialog() ?? container).querySelectorAll("button")].find(el =>
  el.textContent?.trim() === text || el.getAttribute("aria-label") === text)!;
const tick = (name: string) => container.querySelector<HTMLInputElement>('input[aria-label="Select ' + name + '"]')!;
const click = (name: string) => act(async () => button(name).click());
const select = (name: string) => act(() => tick(name).click());
const choose = async (label: string, value: string) => {
  await selectOption(container.querySelector('[aria-label="' + label + '"]')!, value);
  await act(async () => {});
};
const calls = (action: string) => local.mock.calls.filter(([, path]) => path === "/immich/" + action);
const imports = () => calls("import").map(([, , body]) => body);
const render = (returnTo?: string) => act(async () => root.render(<ImmichConnectionCard returnTo={returnTo} />));
async function browse(review = weekend, returnTo?: string) {
  local.mockResolvedValueOnce({ connection }).mockResolvedValueOnce({ projects }).mockResolvedValueOnce(review);
  await render(returnTo);
  await click("Browse albums");
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  local.mockReset().mockRejectedValue(new Error("Unexpected request"));
  tools.mockReset().mockResolvedValue(true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("checks local status, connects with only URL and key, clears the key on failure and disconnects", async () => {
  local.mockResolvedValueOnce({ connection: null });
  await render();
  expect(local).toHaveBeenCalledExactlyOnceWith("GET", "/immich/status", undefined,
    expect.objectContaining({ cache: "no-store" }));
  await click("Connect");
  const fields = [...dialog().querySelectorAll("input")];
  expect(fields.map(field => field.name)).toEqual(["serverUrl", "apiKey"]);
  expect(dialog().textContent).not.toMatch(/choose folder|server folder/i);
  const key = fields[1]!;
  expect(key.type).toBe("password");
  expect(key.autocomplete).toBe("off");
  fields[0]!.value = connection.origin;
  key.value = "private-key";
  local.mockRejectedValueOnce(new Error("Check album access."));
  await click("Connect");
  expect(local).toHaveBeenLastCalledWith("POST", "/immich/connect",
    { serverUrl: connection.origin, apiKey: "private-key" }, expect.objectContaining({ cache: "no-store" }));
  expect(key.value).toBe("");
  expect(dialog().textContent).toContain("Check album access.");
  key.value = "replacement";
  local.mockResolvedValueOnce({ connection }).mockResolvedValueOnce({ projects }).mockResolvedValueOnce(weekend);
  await click("Connect");
  expect(container.querySelector('input[type="password"]')).toBeNull();
  expect(dialog().textContent).toContain("Weekend");
  await click("Close");
  expect(container.textContent).toContain(connection.origin);
  local.mockResolvedValueOnce({ ok: true });
  await click("Disconnect");
  expect(local).toHaveBeenLastCalledWith("POST", "/immich/disconnect", { sessionId }, expect.anything());
  expect(container.textContent).not.toContain(connection.origin);
  expect(localStorage.length).toBe(0);
});

it("browses without local projects and never submits a remote destination", async () => {
  local.mockResolvedValueOnce({ connection }).mockResolvedValueOnce({ projects: [] }).mockResolvedValueOnce(unapproved);
  await render("/p/second?device=other");
  await click("Browse albums");
  expect(calls("album")[0]![2]).toEqual({ sessionId, albumId: "weekend", projectId: undefined });
  expect(dialog().textContent).toContain("Create a project");
  expect(dialog().textContent).toContain(first.name);
  expect(button("Review selection").disabled).toBe(true);
  expect(imports()).toEqual([]);
});

it("requires a drive grant before selection and reviews the bytes to verify without copying originals", async () => {
  await browse(unapproved, "/p/second?device=other");
  expect(calls("album")[0]![2]).toEqual({ sessionId, albumId: "weekend", projectId: "first" });
  expect(tick(first.name)).toBeNull();
  expect(button("Review selection").disabled).toBe(true);
  local.mockResolvedValueOnce(weekend);
  await click("Allow Media NAS · 2 videos");
  expect(calls("approve")[0]![2]).toEqual({ sessionId, snapshotId: "check", mountId: "drive" });
  await click("Select day");
  await click("Review 2 videos");
  const totals = [...dialog().querySelectorAll("dl > div")].map(el => el.textContent);
  expect(totals).toContain("Selected footage2 videos · 2:46");
  expect(totals).toContain("Read from drive to verify3.00 GB");
  expect(totals).toContain("Originals copied to this computer0 B");
  expect(dialog().textContent).toContain("Leave files in place");
  await click("Remove " + second.name);
  await click("Back");
  expect(tick(first.name).checked).toBe(true);
  expect(tick(second.name).checked).toBe(false);
  expect(tools).not.toHaveBeenCalled();
  expect(imports()).toEqual([]);
});

it("shares selection across views and filters, remembering only the view on reopen", async () => {
  await browse();
  await select(first.name);
  await click("Viewer");
  expect(button("Selected").getAttribute("aria-pressed")).toBe("true");
  await click("Next video");
  await click("Select");
  await click("Table");
  expect(tick("all available videos").checked).toBe(true);
  await choose("Filter videos", "Favorites");
  expect(tick(second.name)).toBeNull();
  expect(button("Review 2 videos").disabled).toBe(false);
  await click("Close");
  local.mockResolvedValueOnce({ projects }).mockResolvedValueOnce(weekend);
  await click("Browse albums");
  expect(button("Table").getAttribute("aria-pressed")).toBe("true");
  expect(tick(second.name).checked).toBe(false);
  expect(button("Review selection").disabled).toBe(true);
  expect(localStorage.length).toBe(1);
  expect(localStorage.getItem("scarlet.immichView")).toBe("table");
});

it("rechecks the destination project, keeps unchanged selections and links only from the new snapshot", async () => {
  const changed = { ...first, id: "changed", name: "Replaced.mp4" };
  await browse({ ...weekend, videos: [...weekend.videos, changed] }, "/p/second?at=10");
  expect(calls("album")[0]![2].projectId).toBe("second");
  await click("Select day");
  local.mockResolvedValueOnce({ ...weekend, snapshotId: "rechecked", videos: [
    { ...first, status: "existing" }, second, { ...first, id: "new", name: "New.mp4" },
    { ...changed, revision: "replaced" },
  ] });
  await choose("Destination project", "Film");
  expect(calls("album")[1]![2]).toEqual({ sessionId, albumId: "weekend", projectId: "first" });
  expect(tick(first.name)).toBeNull();
  expect(tick(second.name).checked).toBe(true);
  expect(tick("New.mp4").checked).toBe(false);
  expect(tick(changed.name).checked).toBe(false);
  expect(dialog().textContent).toContain("2 videos skipped");
  await click("Review 1 video");
  local.mockResolvedValueOnce({ status: "added" });
  await click("Link 1 video");
  expect(imports()).toEqual([{ sessionId, projectId: "first", snapshotId: "rechecked", assetId: second.id }]);
  expect(dialog().textContent).toContain("1 video linked to Film");
  expect(button("Review selection").disabled).toBe(true);
});

it("preserves choices on switching albums and clears just the refreshed album", async () => {
  await browse();
  await select(first.name);
  local.mockResolvedValueOnce(work);
  await click("Work trip");
  await select("Street.mp4");
  local.mockResolvedValueOnce({ ...weekend, snapshotId: "again" });
  await click("Weekend");
  expect(tick(first.name).checked).toBe(true);
  expect(button("Review 2 videos").disabled).toBe(false);
  local.mockResolvedValueOnce({ ...weekend, snapshotId: "latest" });
  await click("Refresh album");
  expect(tick(first.name).checked).toBe(false);
  await click("Review 1 video");
  expect(dialog().textContent).toContain("Street.mp4");
  local.mockResolvedValueOnce({ status: "existing" });
  await click("Link 1 video");
  expect(imports()).toEqual([{ sessionId, projectId: "first", snapshotId: "two", assetId: "e" }]);
});

it("keeps the selection on cancelled setup and retries only unfinished imports after a network error", async () => {
  await browse();
  await click("Select day");
  await click("Review 2 videos");
  tools.mockResolvedValueOnce(false);
  await click("Link 2 videos");
  expect(imports()).toEqual([]);
  local.mockResolvedValueOnce({ status: "added" }).mockRejectedValueOnce(new Error("Network error."));
  await click("Link 2 videos");
  expect(dialog().textContent).toContain("Network error.");
  expect(dialog().textContent).not.toContain(first.name);
  expect(dialog().textContent).toContain(second.name);
  local.mockResolvedValueOnce({ status: "unavailable", reason: "Original changed." });
  await click("Link 1 video");
  expect(imports().map(item => item.assetId)).toEqual(["a", "b", "b"]);
  expect(dialog().textContent).toContain("1 unavailable");
  expect(tick(first.name)).toBeNull();
  expect(tick(second.name)).toBeNull();
});

it("aborts an in-flight batch on close and ignores late success", async () => {
  await browse();
  await click("Select day");
  await click("Review 2 videos");
  let finish!: () => void;
  local.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ status: "added" }); }));
  await click("Link 2 videos");
  expect(dialog().textContent).toContain("Checking video 1 of 2");
  await click("Stop and close");
  expect(calls("import")[0]![3].signal.aborted).toBe(true);
  await act(async () => finish());
  expect(dialog()).toBeNull();
  expect(imports()).toHaveLength(1);
});

it("keeps project, server, album and video names out of the action log, including menu options", async () => {
  const lines: string[] = [];
  startAppLog(batch => lines.push(...batch));
  startUiLog();
  try {
    await browse();
    await select(first.name);
    await click("Review 1 video");
    local.mockResolvedValueOnce(weekend);
    await choose("Destination project", "Travel edit");
    await click("Remove " + first.name);
    await click("Back");
    local.mockResolvedValueOnce(work);
    await choose("Immich album", "Work trip");
  } finally {
    stopUiLog();
    stopAppLog();
  }
  expect(lines.join("\n")).toContain("control=option");
  expect(lines.join("\n")).not.toMatch(/Weekend|Work trip|Travel edit|Camera\.mp4|photos\.example\.com/);
});

it("drops choices when the server expires an earlier album", async () => {
  await browse();
  await select(first.name);
  local.mockResolvedValueOnce({ ...work, expired: [weekend.snapshotId] });
  await click("Work trip");
  expect(button("Review selection").disabled).toBe(true);
  expect(dialog().textContent).toContain("older selection expired");
});
