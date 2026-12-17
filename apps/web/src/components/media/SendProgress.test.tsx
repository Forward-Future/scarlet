// @vitest-environment happy-dom
import type { FileSend, FileSendItem } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const changeFileSend = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../lib/linkedDevices", () => ({
  changeFileSend,
  cachedComputer: (id: string) => ({ name: id === "here" ? "MacBook" : id === "spark" ? "spark-fd61" : "Mac Studio" }),
}));
const { SendProgress } = await import("./SendProgress");

const send: FileSend = {
  id: "s1", projectId: "p1", destination: "d1", state: "sending", phase: "sending", name: "a.mp4", file: 1, files: 2,
  sent: 1024 ** 3, total: 4 * 1024 ** 3, rate: 1024 ** 3 / 60, route: "local",
  items: [
    { name: "a.mp4", size: 2 * 1024 ** 3, sent: 1024 ** 3, state: "sending" },
    { name: "b.mp4", size: 2 * 1024 ** 3, sent: 0, state: "queued" },
  ],
};
let el: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); });
const show = (patch: Partial<FileSend> = {}, detailed = false) =>
  act(async () => root.render(<SendProgress send={{ ...send, ...patch }} detailed={detailed} />));
const press = (label: string) => act(async () => [...el.querySelectorAll("button")].find(b => b.textContent === label)!.click());

it("shows filename, speed, ETA, connection path, and controls in compact view", async () => {
  await show();
  expect(el.querySelector(".file-send-head > span")!.textContent).toBe("Sending file 1 of 2 · a.mp4");
  expect(el.querySelector('[role="status"]')!.textContent).toBe("25% · 1.00 GB of 4.00 GB · 17.1 MB/s · About 3 min left · Local network");
  expect(el.querySelector(".file-send-list")).toBeNull();

  await press("Pause");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: true }, undefined);
  await press("Cancel");
  expect(changeFileSend).toHaveBeenLastCalledWith("DELETE", "s1", undefined, undefined);

  await show({ state: "paused", phase: undefined, rate: undefined });
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Paused · 25% · 1.00 GB of 4.00 GB");
  await press("Resume");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: false }, undefined);

  await show({ state: "waiting", phase: undefined, rate: undefined, retries: 2 });
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Waiting for Mac Studio · retrying… · 25% · 1.00 GB of 4.00 GB");

  await show({ state: "failed", phase: undefined, rate: undefined, error: "a.mp4: No space left" });
  expect(el.querySelector(".file-send-head > span")!.textContent).toBe("Some files weren’t sent");
  expect(el.querySelector('[role="alert"]')!.textContent).toBe("a.mp4: No space left");
  await press("Retry");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: false }, undefined);
});

it("names the source when receiving, saves here, and controls the job on its source computer", async () => {
  const incoming = { source: "studio", destination: "here" };
  await show(incoming);
  expect(el.querySelector(".file-send-head > span")!.textContent).toBe("Receiving file 1 of 2 · a.mp4");
  expect(el.querySelector("progress")!.getAttribute("aria-label")).toBe("Receiving files from Mac Studio");
  await press("Pause");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: true }, "studio");
  await show({ ...incoming, state: "paused" }, true);
  expect(el.querySelector(".file-send-head > span")!.textContent).toBe("Receiving file 1 of 2 from Mac Studio");
  await press("Resume");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: false }, "studio");
  await press("Cancel");
  expect(changeFileSend).toHaveBeenLastCalledWith("DELETE", "s1", undefined, "studio");

  await show({ ...incoming, state: "waiting" }, true);
  expect(el.textContent).toContain("Waiting for Mac Studio");
  await show({ ...incoming, phase: "finishing", items: [{ ...send.items![0]!, state: "finishing" }, send.items![1]!] }, true);
  expect(el.textContent).toContain("Saving a.mp4 on this device");
  expect(el.querySelector(".file-send-item-meta")!.textContent).toBe("Saving on this device…");
  await show({ ...incoming, state: "failed" }, true);
  expect(el.textContent).toContain("Some files weren’t received");
  await press("Retry");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: false }, "studio");

  const thirdParty = { source: "spark", destination: "studio", remote: true };
  await show({ ...thirdParty, phase: "finishing", items: [{ ...send.items![0]!, state: "finishing" }, send.items![1]!] }, true);
  expect(el.querySelector(".file-send-head > span")!.textContent).toBe("Receiving file 1 of 2 from spark-fd61");
  expect(el.textContent).toContain("Saving a.mp4 on Mac Studio");
  expect(el.querySelector(".file-send-item-meta")!.textContent).toBe("Saving on Mac Studio…");
  await press("Pause");
  expect(changeFileSend).toHaveBeenLastCalledWith("PUT", "s1", { paused: true }, "spark", "studio");
  await press("Cancel");
  expect(changeFileSend).toHaveBeenLastCalledWith("DELETE", "s1", undefined, "spark", "studio");
});

it("shows destination, per-file progress, phases, and relay details in detailed view", async () => {
  await show({ route: "relay", relay: "sfo" }, true);
  expect(el.querySelector(".file-send-head > span")!.textContent).toBe("Sending file 1 of 2 to Mac Studio");
  const route = el.querySelector(".file-send-route")!;
  expect(route.textContent).toBe("Via relay");
  expect(route.className).toContain("is-relay");
  expect(route.getAttribute("title")).toContain("sfo");

  const rows = () => [...el.querySelectorAll(".file-send-item")].map(li => [
    li.querySelector(".file-send-item-name")!.textContent,
    li.querySelector(".file-send-item-meta")!.textContent,
  ]);
  expect(rows()).toEqual([
    ["a.mp4", "50% · 1.00 GB of 2.00 GB"],
    ["b.mp4", "Queued · 2.00 GB"],
  ]);

  // Mid-batch finishing: file 1's bytes all arrived and the other computer is saving it before file 2 starts.
  await show({
    phase: "finishing", sent: 2 * 1024 ** 3, rate: undefined, route: "direct",
    items: [
      { name: "a.mp4", size: 2 * 1024 ** 3, sent: 2 * 1024 ** 3, state: "finishing" },
      { name: "b.mp4", size: 2 * 1024 ** 3, sent: 0, state: "queued" },
    ],
  }, true);
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Saving a.mp4 on Mac Studio… · 50% · 2.00 GB of 4.00 GB · Direct");
  expect(el.querySelector("progress")!.getAttribute("value")).toBe("0.5");
  expect(rows()).toEqual([
    ["a.mp4", "Saving on Mac Studio…"],
    ["b.mp4", "Queued · 2.00 GB"],
  ]);

  // Stalled transfer: shows network wait and hides stale speed/ETA.
  await show({ phase: "stalled", rate: 1024 ** 3 / 60 }, true);
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Waiting on network… · 25% · 1.00 GB of 4.00 GB · Local network");
  expect(rows()[0]).toEqual(["a.mp4", "Waiting on network… · 1.00 GB of 2.00 GB"]);

  // Connecting at the start of a transfer.
  await show({ phase: "connecting", sent: 0, rate: undefined, route: undefined, items: [
    { name: "a.mp4", size: 2 * 1024 ** 3, sent: 0, state: "sending" },
    { name: "b.mp4", size: 2 * 1024 ** 3, sent: 0, state: "queued" },
  ] }, true);
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Connecting to Mac Studio… · 0% · 0 B of 4.00 GB");
  expect(el.querySelector("progress")!.hasAttribute("value")).toBe(false);

  // Reconnecting / waiting after a restart preserves and displays already-transferred bytes.
  await show({ phase: "connecting", sent: 1024 ** 3, rate: undefined, route: undefined, items: [
    { name: "a.mp4", size: 2 * 1024 ** 3, sent: 1024 ** 3, state: "sending" },
    { name: "b.mp4", size: 2 * 1024 ** 3, sent: 0, state: "queued" },
  ] }, true);
  expect(el.querySelector("progress")!.getAttribute("value")).toBe("0.25");
  expect(rows()[0]).toEqual(["a.mp4", "Connecting… · 1.00 GB of 2.00 GB"]);

  await show({ state: "waiting", phase: undefined, sent: 1024 ** 3, rate: undefined, route: undefined, retries: 1, items: [
    { name: "a.mp4", size: 2 * 1024 ** 3, sent: 1024 ** 3, state: "waiting" },
    { name: "b.mp4", size: 2 * 1024 ** 3, sent: 0, state: "queued" },
  ] }, true);
  expect(rows()[0]).toEqual(["a.mp4", "Waiting · 1.00 GB of 2.00 GB"]);

  // Finishing the last file shows indeterminate bar and Saving on Mac Studio.
  await show({
    phase: "finishing", name: "b.mp4", file: 2, sent: 4 * 1024 ** 3, rate: undefined, route: "local",
    items: [
      { name: "a.mp4", size: 2 * 1024 ** 3, sent: 2 * 1024 ** 3, state: "done" },
      { name: "b.mp4", size: 2 * 1024 ** 3, sent: 2 * 1024 ** 3, state: "finishing" },
    ],
  }, true);
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Saving on Mac Studio… · 4.00 GB · Local network");
  expect(el.querySelector("progress")!.hasAttribute("value")).toBe(false);
  expect(rows()).toEqual([
    ["a.mp4", "Added · 2.00 GB"],
    ["b.mp4", "Saving on Mac Studio…"],
  ]);
});

it("collapses long file lists in detailed view until expanded", async () => {
  const many = Array.from({ length: 7 }, (_, i) => ({
    name: `clip-${i + 1}.mov`,
    size: 1024 ** 3,
    sent: i < 2 ? 1024 ** 3 : i === 2 ? 512 * 1024 ** 2 : 0,
    state: (i < 2 ? "done" : i === 2 ? "sending" : "queued") as FileSendItem["state"],
  }));
  await show({
    name: "clip-3.mov", file: 3, files: 7, sent: 2.5 * 1024 ** 3, total: 7 * 1024 ** 3, items: many,
  }, true);
  expect(el.querySelectorAll(".file-send-item")).toHaveLength(1);
  expect(el.querySelector(".file-send-item-name")!.textContent).toBe("clip-3.mov");
  const toggle = el.querySelector<HTMLButtonElement>(".file-send-toggle")!;
  expect(toggle.textContent).toBe("Show all 7 files · 2 added, 4 queued");

  await act(async () => toggle.click());
  expect(el.querySelectorAll(".file-send-item")).toHaveLength(7);
  expect(el.querySelector(".file-send-toggle")!.textContent).toBe("Show fewer files");
});

it("shows checking state and reused existing files clearly", async () => {
  await show({
    phase: "checking",
    sent: 0,
    rate: undefined,
    items: [
      { name: "a.mp4", size: 2 * 1024 ** 3, sent: 0, state: "sending" },
      { name: "b.mp4", size: 2 * 1024 ** 3, sent: 0, state: "queued" },
    ],
  }, true);
  expect(el.querySelector('[role="status"]')!.textContent).toBe("Checking on Mac Studio… · 0% · 0 B of 4.00 GB · Local network");
  expect(el.querySelector("progress")!.hasAttribute("value")).toBe(false);
  expect(el.querySelector(".file-send-item-meta")!.textContent).toBe("Checking on Mac Studio… · 2.00 GB");

  await show({
    phase: "sending",
    name: "b.mp4",
    file: 2,
    sent: 3 * 1024 ** 3,
    total: 4 * 1024 ** 3,
    reusedFiles: 1,
    reusedBytes: 2 * 1024 ** 3,
    items: [
      { name: "a.mp4", size: 2 * 1024 ** 3, sent: 2 * 1024 ** 3, state: "done", reused: true },
      { name: "b.mp4", size: 2 * 1024 ** 3, sent: 1024 ** 3, state: "sending" },
    ],
  }, true);
  expect(el.querySelector('[role="status"]')!.textContent).toContain("1 file already there");
  const metas = [...el.querySelectorAll(".file-send-item-meta")].map(n => n.textContent);
  expect(metas).toEqual(["Already on Mac Studio · 2.00 GB", "50% · 1.00 GB of 2.00 GB"]);
});
