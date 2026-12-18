// @vitest-environment happy-dom
import type { FileSend } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { desktop } from "../../lib/desktop";

const changeFileSend = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../lib/linkedDevices", () => ({ changeFileSend, cachedComputer: () => ({ name: "Mac Studio" }) }));
vi.mock("../../lib/client", () => ({
  api: { frameUrl: (id: string) => `frame:${id}` },
  localApi: () => ({ fileUrl: (path: string, params?: Record<string, unknown>) => `local:${path}?w=${params?.w}` }),
  errorMessage: (e: unknown) => String(e),
}));
const { SendingProjectView } = await import("./SendingProjectView");

const GB = 1024 ** 3;
const send: FileSend = {
  id: "s1", projectId: "p1", destination: "d1", state: "sending", phase: "sending", name: "b.mp4", file: 2, files: 3,
  sent: 4 * GB, total: 8 * GB, rate: GB / 60, route: "local",
  items: [
    { name: "a.mov", size: 3 * GB, sent: 3 * GB, state: "done" },
    { name: "b.mp4", size: 4 * GB, sent: GB, state: "sending" },
    { name: "c.wav", size: GB, sent: 0, state: "queued" },
  ],
};
const arrived = { id: "m1", name: "a.mov", kind: "video", path: "a.mov", duration: 125 } as MediaAsset;

let el: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); changeFileSend.mockClear(); });
const show = (sends: FileSend[], media: MediaAsset[] = [arrived]) => act(async () => root.render(
  <MemoryRouter><SendingProjectView projectName="ai news 2" computer="Mac Studio" sends={sends} media={media} /></MemoryRouter>,
));
const press = (label: string) => act(async () => [...el.querySelectorAll("button")].find(b => b.textContent === label)!.click());
const cards = () => [...el.querySelectorAll(".sending-card")];

it("fills the window with each file on its way, its overall progress, and Pause and Cancel", async () => {
  await show([send]);
  expect(el.querySelector(".sending-project-name")!.textContent).toBe("ai news 2");
  expect(el.querySelector(".sending-project-computer")!.textContent).toBe("Mac Studio");
  expect(el.querySelector("h1")!.textContent).toBe("Sending to Mac Studio");
  expect(el.querySelector('[role="status"]')!.textContent).toBe("50% · 4.00 GB of 8.00 GB · 17.1 MB/s · About 4 min left · Local network");
  expect(el.querySelector("progress")!.value).toBe(0.5);

  expect(cards().map(c => c.querySelector(".sending-card-name")!.textContent)).toEqual(["a.mov", "b.mp4", "c.wav"]);
  // The file that arrived shows its own picture and length, ready.
  const [first, second, third] = cards();
  expect(first!.querySelector("img")!.getAttribute("src")).toBe("frame:m1");
  expect(first!.querySelector(".is-ready")!.textContent).toContain("Ready");
  expect(first!.querySelector(".is-length")!.textContent).toBe("2:05");
  // The video on its way shows its local preview thumbnail and fills as it goes; the audio item stays a glyph.
  expect(second!.querySelector("img")!.getAttribute("src")).toBe("local:/devices/sends/s1/items/1/frame?w=640");
  expect(second!.querySelector(".sending-poster")!.classList.contains("has-picture")).toBe(true);
  expect(second!.querySelector(".is-state")!.textContent).toBe("25%");
  expect(second!.querySelector<HTMLElement>(".sending-poster-fill")!.style.getPropertyValue("--share")).toBe("0.25");
  expect(second!.querySelector(".sending-card-meta")!.textContent).toBe("25% · 1.00 GB of 4.00 GB");
  expect(third!.querySelector(".is-state")!.textContent).toBe("Queued");
  expect(third!.querySelector("img")).toBeNull();
  // Closing the window quits Scarlet, and nothing is sent until it opens again.
  expect(el.querySelector(".sending-project-note")!.textContent).toBe(
    "The project opens here once everything has arrived. You can go back to Projects: sending carries on while Scarlet is open.");

  await press("Pause");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: true });
  await press("Cancel");
  expect(changeFileSend).toHaveBeenLastCalledWith("DELETE", "s1", undefined);
});

it("offers Resume while paused, and Retry and Dismiss once sending failed", async () => {
  await show([{ ...send, state: "paused", phase: undefined, rate: undefined }]);
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Paused · 50% · 4.00 GB of 8.00 GB");
  await press("Resume");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: false });

  await show([{ ...send, state: "failed", phase: undefined, rate: undefined, error: "b.mp4: No space left" }]);
  expect(el.querySelector("h1")!.textContent).toBe("Some files weren’t sent");
  expect(el.querySelector('[role="alert"]')!.textContent).toBe("b.mp4: No space left");
  await press("Retry");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: false });
  await press("Dismiss");
  expect(changeFileSend).toHaveBeenLastCalledWith("DELETE", "s1", undefined);
});

it("reads several sends to one project as one", async () => {
  const other: FileSend = { ...send, id: "s2", name: "d.mp4", file: 1, files: 1, sent: 0, total: 2 * GB, rate: undefined, state: "sending",
    items: [{ name: "d.mp4", size: 2 * GB, sent: 0, state: "queued" }] };
  await show([send, other]);
  expect(cards()).toHaveLength(4);
  expect(cards()[3]!.querySelector("img")!.getAttribute("src")).toBe("local:/devices/sends/s2/items/0/frame?w=640");
  // Falls back cleanly to the icon glyph if a local preview frame fails to load.
  await act(async () => { cards()[3]!.querySelector("img")!.dispatchEvent(new Event("error")); });
  expect(cards()[3]!.querySelector("img")).toBeNull();
  expect(cards()[3]!.querySelector(".sending-poster-glyph")).not.toBeNull();
  expect(el.querySelector('[role="status"]')!.textContent).toBe("40% · 4.00 GB of 10.00 GB · 17.1 MB/s · About 6 min left · Local network");
  await press("Pause");
  expect(changeFileSend).toHaveBeenCalledWith("PUT", "s1", { paused: true });
  expect(changeFileSend).toHaveBeenCalledWith("PUT", "s2", { paused: true });
});

it("retries and dismisses only the send that failed, leaving the others going or paused", async () => {
  const failed: FileSend = { ...send, state: "failed", phase: undefined, rate: undefined, error: "b.mp4: No space left" };
  const going: FileSend = { ...send, id: "s2", name: "d.mp4", file: 1, files: 1, sent: 0, total: 2 * GB,
    items: [{ name: "d.mp4", size: 2 * GB, sent: GB, state: "sending" }] };
  const paused: FileSend = { ...going, id: "s3", name: "e.mp4", state: "paused", phase: undefined, rate: undefined,
    items: [{ name: "e.mp4", size: 2 * GB, sent: 0, state: "paused" }] };
  await show([going, failed, paused]);
  expect(el.querySelector("h1")!.textContent).toBe("Some files weren’t sent");
  await press("Retry");
  expect(changeFileSend.mock.calls).toEqual([["PUT", "s1", { paused: false }]]);
  changeFileSend.mockClear();
  await press("Dismiss");
  expect(changeFileSend.mock.calls).toEqual([["DELETE", "s1", undefined]]);
});

it("offers to report sending that gets nowhere for a minute, and sending that failed", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const minute = () => act(async () => { vi.advanceTimersByTime(60_000); });
  const report = () => el.querySelector<HTMLButtonElement>('[data-log-control="report-problem"]');
  const other: FileSend = { ...send, id: "s2", name: "d.mp4", file: 1, files: 1, sent: 0, total: 2 * GB, rate: undefined,
    items: [{ name: "d.mp4", size: 2 * GB, sent: 0, state: "sending" }] };
  await show([send, other]);
  await minute();
  expect(report()?.textContent).toBe("Report a problem");
  await show([{ ...send, phase: "stalled" }, other]);
  expect(report()).not.toBeNull();
  // The bar covers both: one that moves is progress, and starts a new minute.
  await show([{ ...send, phase: "stalled" }, { ...other, sent: 1 }]);
  expect(report()).toBeNull();
  await minute();
  expect(report()).not.toBeNull();
  for (const change of [{ state: "paused" }, { state: "waiting" }, { phase: "finishing", sent: send.total }] as const) {
    await show([{ ...send, ...change }]);
    await minute();
    expect(report(), JSON.stringify(change)).toBeNull();
  }

  const sent = vi.spyOn(desktop, "sendProblemReport").mockResolvedValue({ id: "rep", reference: "AAAA-BBBB" });
  await show([other, { ...send, state: "failed", phase: undefined, rate: undefined, error: "b.mp4: No space left",
    items: [{ name: "b.mp4", size: 4 * GB, sent: GB, state: "failed", error: "No space left" }] }]);
  await minute();
  expect(el.textContent).not.toContain("Taking longer than expected?");
  expect(report()?.textContent).toBe("Report this problem");
  await act(async () => report()!.click());
  expect(sent.mock.calls[0]![0].about).toBe("Sending files failed: No space left");
});

it("shows Already there for reused files and Checking… while verifying a match", async () => {
  await show([{
    ...send,
    phase: "checking",
    reusedFiles: 1,
    reusedBytes: 3 * GB,
    items: [
      { name: "a.mov", size: 3 * GB, sent: 3 * GB, state: "done", reused: true },
      { name: "b.mp4", size: 4 * GB, sent: 0, state: "sending" },
    ],
  }]);
  const [first, second] = cards();
  expect(first!.querySelector(".is-ready")!.textContent).toContain("Already there");
  expect(first!.querySelector(".sending-card-meta")!.textContent).toBe("Already on Mac Studio · 3.00 GB");
  expect(second!.querySelector(".is-state")!.textContent).toContain("Checking…");
  expect(second!.querySelector(".sending-card-meta")!.textContent).toBe("Checking on Mac Studio… · 4.00 GB");
});

it("shows remote-to-remote copies without local frame URLs and forwards source and destination controls", async () => {
  await show([{
    ...send,
    id: "r1",
    source: "spark",
    destination: "d1",
    remote: true,
    items: [{ name: "remote.mp4", size: 4 * GB, sent: GB, state: "sending" }],
    files: 1,
    file: 1,
  }], []);
  expect(el.querySelector("h1")!.textContent).toBe("Copying to Mac Studio");
  expect(cards()[0]!.querySelector("img")).toBeNull();
  await press("Pause");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "r1", { paused: true }, "spark", "d1");
  await press("Cancel");
  expect(changeFileSend).toHaveBeenLastCalledWith("DELETE", "r1", undefined, "spark", "d1");
});
