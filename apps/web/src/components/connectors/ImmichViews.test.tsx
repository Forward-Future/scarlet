// @vitest-environment happy-dom
import type { ImmichItem } from "@scarlet/shared";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startAppLog, stopAppLog } from "../../lib/appLog";
import { startUiLog, stopUiLog } from "../../lib/uiLog";
import { ImmichViews, type ImmichMode } from "./ImmichViews";

const { preview } = vi.hoisted(() => ({ preview: vi.fn() }));
vi.mock("../../lib/client", () => ({ localPreview: preview }));

const a: ImmichItem = {
  id: "a", name: "Video10.mp4", status: "ready", revision: "fixture", capturedAt: "2026-04-04T12:30:00Z", duration: "2:03",
  size: 2048, width: 3840, height: 2160, fps: 60, favorite: true, playable: true,
};
const b: ImmichItem = {
  ...a, id: "b", name: "Video2.mp4", capturedAt: "2026-04-04T12:29:00Z", duration: "10:00", durationMs: 600_000,
  size: 4096, width: 1080, height: 1920, fps: 30, favorite: false, playable: false,
};
const clips: ImmichItem[] = [
  b, { ...a, id: "linked", status: "existing" }, a,
  { ...b, id: "missing", status: "unavailable", reason: "Original missing." },
  { ...a, id: "old", name: "Other.mov", capturedAt: "2026-04-02T12:30:00Z", size: undefined },
];

let container: HTMLDivElement, root: Root;
const select = vi.fn();
const button = (text: string) => [...container.querySelectorAll("button")].find(el =>
  el.textContent?.trim() === text || el.getAttribute("aria-label") === text)!;
const tick = (name: string) => [...container.querySelectorAll("input")].find(el => el.getAttribute("aria-label") === "Select " + name)!;
const click = async (label: string) => act(async () => button(label).click());
const videos = () => preview.mock.calls.filter(([, request]) => request.kind === "video");

function Picker({ items, start }: { items: ImmichItem[]; start: ImmichMode }) {
  const [mode, onMode] = useState(start);
  const [selected, setSelected] = useState(new Set<string>());
  const [activeId, onActive] = useState<string>();
  return <ImmichViews sessionId="session" videos={items} mode={mode} onMode={onMode} activeId={activeId}
    onActive={onActive} selected={selected} onSelect={(ids, on) => {
      select(ids, on);
      const next = new Set(selected);
      for (const id of ids) on ? next.add(id) : next.delete(id);
      setSelected(next);
    }} />;
}
const render = (start: ImmichMode, items = clips) => act(async () => root.render(<Picker items={items} start={start} />));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  preview.mockReset().mockResolvedValue(new ArrayBuffer(1));
  select.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("groups the visible clips by day and selects only eligible IDs, even with repeated filenames", async () => {
  await render("grid");
  expect(container.querySelectorAll("section")).toHaveLength(2);
  expect(container.textContent).toContain("4 videos");
  expect(container.textContent).toContain("4K · 60 fps");
  expect(container.textContent).toContain("1080p · 30 fps");
  expect(container.textContent).toContain("In project");
  expect(container.querySelector('[title="Original missing."]')).not.toBeNull();
  expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(3);
  await click("Select day");
  expect(select).toHaveBeenLastCalledWith(["a", "b"], true);
  expect(tick(a.name).checked).toBe(true);
  expect(tick("Other.mov").checked).toBe(false);
  await click("Deselect day");
  expect(select).toHaveBeenLastCalledWith(["a", "b"], false);
  await act(() => tick(b.name).click());
  expect(select).toHaveBeenLastCalledWith(["b"], true);
  expect(videos()).toHaveLength(0);
});

it("sorts by numeric values with unknown sizes last and returns to the sorted table with its selection", async () => {
  await render("table", [a, b, clips[4]!]);
  const names = () => [...container.querySelectorAll("tbody strong")].map(el => el.textContent);
  expect(names()).toEqual([a.name, b.name, "Other.mov"]);
  await click("Size");
  expect(names()).toEqual([b.name, a.name, "Other.mov"]);
  await click("Size");
  expect(names()).toEqual([a.name, b.name, "Other.mov"]);
  await click("Duration");
  expect(names()[0]).toBe(b.name);
  await click("Format");
  expect(names()[0]).toBe(b.name);
  await click("Filename");
  expect(names()).toEqual(["Other.mov", b.name, a.name]);
  await act(() => tick("all available videos").click());
  expect(select).toHaveBeenCalledWith(["old", "b", "a"], true);
  await act(() => container.querySelectorAll<HTMLButtonElement>("tbody button")[1]!.click());
  expect(container.textContent).toContain("2 of 3");
  await click("Selected");
  await click("Next video");
  expect(container.querySelector("h3")!.textContent).toBe(a.name);
  await click("Back to table");
  expect(names()).toEqual(["Other.mov", b.name, a.name]);
  expect(tick(b.name).checked).toBe(false);
  expect(tick("all available videos").indeterminate).toBe(true);
  expect(videos()).toHaveLength(0);
});

it("requests muted playback only on Play and stops it when the viewer changes clips", async () => {
  await render("grid", [a, b]);
  await click("Preview " + a.name);
  expect(container.querySelector("video")).toBeNull();
  expect(videos()).toHaveLength(0);
  await click("Play preview");
  expect(videos()).toHaveLength(1);
  const [path, body, signal] = videos()[0]!;
  expect(path).toBe("/immich/preview");
  expect(body).toEqual({ sessionId: "session", assetId: "a", kind: "video" });
  expect(container.querySelector("video")!.muted).toBe(true);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
  await click("Next video");
  expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  expect(signal.aborted).toBe(true);
  expect(container.querySelector("video")).toBeNull();
  expect(container.textContent).toContain("Still frame");
  await act(() => { button("Next video").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
  expect(container.querySelector("h3")!.textContent).toBe(a.name);
  expect(videos()).toHaveLength(1);
  await click("Back to gallery");
  expect(container.querySelectorAll("article")).toHaveLength(2);
});

it.each(["request", "decode"])("retains the still and selection after a failed video %s", async problem => {
  await render("viewer", [a]);
  if (problem === "request") preview.mockRejectedValueOnce(new Error("Private server error"));
  await click("Play preview");
  if (problem === "decode") await act(() => { container.querySelector("video")!.dispatchEvent(new Event("error")); });
  expect(container.querySelector("video")).toBeNull();
  expect(container.querySelector(".iv-screen img")).not.toBeNull();
  expect(container.textContent).toContain("Video preview unavailable");
  expect(container.textContent).not.toContain("Private server error");
  await click("Select");
  expect(select).toHaveBeenCalledWith(["a"], true);
});

it("does not put filenames into the action log", async () => {
  const lines: string[] = [];
  startAppLog(batch => lines.push(...batch));
  startUiLog();
  try {
    await render("grid", [a]);
    await act(() => tick(a.name).click());
    await click(a.name);
  } finally {
    stopUiLog();
    stopAppLog();
  }
  expect(lines.join("\n")).toContain("control=button");
  expect(lines.join("\n")).not.toContain(a.name);
});

it("leaves a selectable still when artwork fails and makes direction overrides in names visible", async () => {
  const name = "Camera\u202emp4.mov";
  await render("grid", [{ ...a, name }]);
  expect(container.textContent).not.toContain(name);
  expect(container.textContent).toContain("Camera\\u202emp4.mov");
  await act(() => { container.querySelector("img")!.dispatchEvent(new Event("error")); });
  expect(container.querySelector("img")).toBeNull();
  await act(() => tick("Camera\\u202emp4.mov").click());
  expect(select).toHaveBeenCalledWith(["a"], true);
});

it("abandons an unfinished preview on return and ignores bytes arriving after cancellation", async () => {
  await render("grid", [a]);
  const list = container.querySelector<HTMLElement>(".iv-list")!;
  list.scrollTop = 500;
  await act(() => { list.dispatchEvent(new Event("scroll")); });
  await click(a.name);
  let finish!: () => void;
  preview.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(new ArrayBuffer(4)); }));
  await click("Play preview");
  await click("Back to gallery");
  expect(videos()[0]![2].aborted).toBe(true);
  await act(async () => finish());
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  expect(container.querySelector(".iv-list")!.scrollTop).toBe(500);
});
