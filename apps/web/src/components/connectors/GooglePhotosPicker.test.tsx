// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GooglePhotosSelection, GooglePhotosSession } from "@scarlet/shared";
import * as client from "../../lib/client";
import * as connectors from "../../lib/connectors";
import { desktop } from "../../lib/desktop";
import { GooglePhotosPicker } from "./GooglePhotosPicker";

const projectId = "studio one";
const route = "/connectors/google-photos/projects/studio%20one/picker";
const session: GooglePhotosSession = { sessionId: "picker/1", pickerUri: "https://photos.google.com/picker/one", pollAfterMs: 1200 };
const poll = route + "/picker%2F1";
const image = { id: "still", name: "Sketch.jpg", kind: "image" as const, createdAt: "2026-06-18T14:23:00Z", ready: true, alreadyImported: false };
const video = { ...image, id: "film", name: "Painting.mp4", kind: "video" as const, width: 1920, height: 1080 };
const ready: GooglePhotosSelection = { pending: false, files: [
  video, image, { ...image, name: "Old.jpg", id: "old", alreadyImported: true },
  { ...video, name: "Processing.mp4", id: "later", ready: false },
] };
let selection: GooglePhotosSelection;
let el: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const importsChanged = vi.fn();
let stop: () => void;
const calls: { path: string; body: unknown }[] = [];
const render = (initial?: GooglePhotosSession) => act(async () => {
  root.render(<GooglePhotosPicker projectId={projectId} session={initial} onClose={onClose} />);
});
const button = (label: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!;
const click = (label: string) => act(async () => button(label).click());
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const rows = () => [...el.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(desktop, "openUrl").mockResolvedValue(undefined);
  vi.spyOn(client, "loggedFetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url), "https://local.test").pathname.replace(/^\/api/, "");
    calls.push({ path, body: init?.body && JSON.parse(String(init.body)) });
    const data = path.endsWith("/status") ? { configured: true, connected: true, account: "editor@example.org" }
      : path === route ? session : path === poll ? selection : { imports: [] };
    return new Response(JSON.stringify(data));
  });
  calls.length = 0;
  selection = ready;
  stop = connectors.watchConnectorImports(importsChanged);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  stop();
  el.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("waits for the picker and explicit confirmation before importing only the checked, ready files", async () => {
  selection = { pending: true, pollAfterMs: 2200 };
  await render();
  await click("Choose from Google Photos");
  expect(desktop.openUrl).toHaveBeenCalledExactlyOnceWith(session.pickerUri);
  expect(calls.at(-1)).toEqual({ path: route, body: {} });
  await advance(1199);
  expect(calls.at(-1)?.path).toBe(route);
  await advance(1);
  expect(calls.at(-1)).toEqual({ path: poll, body: {} });
  selection = ready;
  await advance(2199);
  expect(rows()).toHaveLength(0);
  await advance(1);
  expect(rows().map(row => [row.checked, row.disabled])).toEqual([[true, false], [true, false], [false, true], [false, true]]);
  expect(el.textContent).toContain("1920×1080");
  expect(el.textContent).toContain(new Date(image.createdAt).toLocaleDateString());
  expect(el.textContent).toContain("Google Photos transcode");
  expect(el.textContent).toContain("Already imported");
  expect(el.textContent).toContain("Still processing");
  expect(el.textContent).not.toContain("0 B");
  expect(el.querySelector("img")).toBeNull();
  await act(async () => rows()[1]!.click());
  expect(calls.some(call => call.path.endsWith("/import"))).toBe(false);
  await click("Add 1 file");
  expect(calls.at(-1)).toEqual({ path: poll + "/import", body: { ids: [video.id] } });
  expect(importsChanged).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
});

it("resumes an existing selection from Settings without reopening the browser", async () => {
  vi.mocked(client.loggedFetch).mockResolvedValueOnce(Response.json({ ...session, resumed: true }));
  await act(async () => root.render(<GooglePhotosPicker projectId={projectId} startOnOpen onClose={onClose} />));
  await advance(session.pollAfterMs);
  expect(desktop.openUrl).not.toHaveBeenCalled();
  expect(button("Add 2 files")).toBeDefined();
  expect(calls).toEqual([{ path: poll, body: {} }]);
});

it("lets the editor review an existing selection without automatically opening the browser or downloading", async () => {
  await render(session);
  await advance(session.pollAfterMs);
  expect(desktop.openUrl).not.toHaveBeenCalled();
  expect(button("Add 2 files")).toBeDefined();
  await act(async () => rows()[0]!.click());
  await act(async () => rows()[1]!.click());
  expect(button("Add files").disabled).toBe(true);
  await click("Cancel selection");
  expect(calls.at(-1)).toEqual({ path: poll + "/cancel", body: {} });
  expect(calls.some(call => call.path.endsWith("/import"))).toBe(false);
  expect(onClose).toHaveBeenCalledOnce();
});

it("rechecks processing files without restoring anything the editor unchecked", async () => {
  await render(session);
  await advance(session.pollAfterMs);
  await act(async () => rows()[1]!.click());
  selection = { pending: false, files: ready.files.map(file => ({ ...file, ready: true })) };
  await click("Check again");
  await advance(0);
  expect(rows().map(row => [row.checked, row.disabled])).toEqual([[true, false], [false, false], [false, true], [false, false]]);
  await act(async () => rows()[3]!.click());
  await click("Add 2 files");
  expect(calls.at(-1)).toEqual({ path: poll + "/import", body: { ids: [video.id, "later"] } });
});

it("retries a rejected confirmation with the editor’s original choices intact", async () => {
  await render(session);
  await advance(session.pollAfterMs);
  await act(async () => rows()[0]!.click());
  vi.mocked(client.loggedFetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Try again." } }), { status: 503 }));
  await click("Add 1 file");
  expect(el.textContent).toContain("Try again.");
  expect(onClose).not.toHaveBeenCalled();
  await click("Add 1 file");
  expect(calls.at(-1)).toEqual({ path: poll + "/import", body: { ids: [image.id] } });
  expect(onClose).toHaveBeenCalledOnce();
});

it("stops checking when the project closes during a pending selection", async () => {
  selection = { pending: true, pollAfterMs: 1000 };
  await render(session);
  await advance(1200);
  await act(async () => root.render(null));
  const count = calls.length;
  await advance(10_000);
  expect(calls).toHaveLength(count);
});

it.each(["https://photos.google.com.invalid/picker", "http://photos.google.com/picker/foo", "https://user@photos.google.com/picker/foo"])("does not open an invalid picker URL %s", async pickerUri => {
  await render({ ...session, pickerUri });
  await click("Open Google Photos");
  expect(desktop.openUrl).not.toHaveBeenCalled();
  expect(el.textContent).toContain("Couldn’t open Google Photos");
});

it("opens Google’s picker whatever path its link has, and shows a file without a date", async () => {
  const pickerUri = "https://photos.google.com/integration/picker/auth/one";
  selection = { pending: false, files: [{ ...image, createdAt: undefined }] };
  await render({ ...session, pickerUri });
  await click("Open Google Photos");
  expect(desktop.openUrl).toHaveBeenCalledExactlyOnceWith(pickerUri);
  await advance(session.pollAfterMs);
  expect(el.querySelector(".remote-video-sub")?.textContent).toBe("Photo");
});
