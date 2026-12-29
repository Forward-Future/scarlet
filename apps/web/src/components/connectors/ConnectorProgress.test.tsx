// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectors, watchConnectorImports, type ConnectorImport } from "../../lib/connectors";
import { desktop } from "../../lib/desktop";
import { ConnectorProgress } from "./ConnectorProgress";

const drive = vi.hoisted(() => ({ list: vi.fn(), change: vi.fn() }));
vi.mock("../../lib/connectors", () => ({
  connectors: vi.fn(() => ({ ...drive })),
  watchConnectorImports: vi.fn(() => () => {}),
}));

const camera: ConnectorImport = {
  id: "camera", name: "Camera.mp4", size: 4 * 1024 ** 3, received: 1024 ** 3, state: "downloading",
};
const screen: ConnectorImport = {
  id: "screen", name: "Screen.mp4", size: 2 * 1024 ** 3, received: 0, state: "queued",
};
const active = vi.fn();
let el: HTMLDivElement;
let root: Root;
let jobs: ConnectorImport[];
const mount = (project = "interview", device?: string) => act(async () => {
  root.render(<ConnectorProgress projectId={project} device={device} onActiveChange={active} />);
});
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const changed = () => act(async () => vi.mocked(watchConnectorImports).mock.calls.at(-1)![0]());
const click = (text: string) => act(async () => {
  const button = [...el.querySelectorAll("button")].find(b => b.textContent === text);
  expect(button).toBeDefined();
  button!.click();
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  jobs = [camera];
  drive.list.mockImplementation(async () => jobs);
  drive.change.mockResolvedValue([]);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows a Google Photos transcode with indeterminate progress until its size is known", async () => {
  jobs = [{ ...camera, size: 0, received: 1024, transcoded: true }];
  await act(async () => root.render(<ConnectorProgress projectId="interview" provider="google-photos" />));
  expect(connectors).toHaveBeenCalledWith(null, "google-photos");
  expect(el.textContent).toContain("Google Photos transcode");
  expect(el.textContent).not.toContain("100%");
  expect(el.textContent).not.toContain(" of ");
  expect(el.querySelector("progress")?.hasAttribute("value")).toBe(false);
  await click("Pause");
  expect(drive.change).toHaveBeenCalledWith("interview", camera.id, "pause");
  jobs = [{ ...camera, size: 0, received: 0, transcoded: true, state: "paused" }];
  await changed();
  expect(el.textContent).toContain("Paused");
  expect(el.textContent).not.toContain("Downloading");
});

it("shows multi-gigabyte progress on the project computer and controls the selected download there", async () => {
  await mount("interview", "studio");
  expect(connectors).toHaveBeenCalledWith("studio");
  expect(drive.list).toHaveBeenCalledWith("interview");
  expect(active).toHaveBeenLastCalledWith(true);
  expect(el.textContent).toContain("25% · 1.00 GB of 4.00 GB");
  const meter = el.querySelector<HTMLProgressElement>('progress[aria-label="Camera.mp4"]')!;
  expect(meter.value).toBe(camera.received);
  expect(meter.max).toBe(camera.size);

  jobs = [{ ...camera, state: "paused" }];
  await click("Pause");
  expect(drive.change).toHaveBeenLastCalledWith("interview", camera.id, "pause");
  expect(el.textContent).toContain("Paused · 25%");
  jobs = [{ ...camera, state: "queued" }];
  await click("Resume");
  expect(drive.change).toHaveBeenLastCalledWith("interview", camera.id, "resume");
  expect(el.textContent).toContain("Queued");
  jobs = [];
  await click("Cancel");
  expect(drive.change).toHaveBeenLastCalledWith("interview", camera.id, "cancel");
  expect(active).toHaveBeenLastCalledWith(false);
  expect(el.childElementCount).toBe(0);
});

it("retries the failed file locally without affecting the active download and reports a failed action", async () => {
  jobs = [camera, { ...screen, state: "failed", error: "Drive is offline" }];
  await mount();
  expect(connectors).toHaveBeenCalledWith(undefined);
  expect(el.textContent).toContain("Drive is offline");
  expect(el.querySelectorAll("progress")).toHaveLength(1);
  drive.change.mockRejectedValueOnce(new Error("Failed to resume"));
  await click("Retry");
  expect(drive.change).toHaveBeenLastCalledWith("interview", screen.id, "resume");
  expect(el.textContent).toContain("Failed to resume");
  jobs = [camera, screen];
  await click("Retry");
  expect(el.textContent).not.toContain("Failed to resume");
  expect(el.textContent).toContain("Camera.mp4");
  expect(el.textContent).toContain("Screen.mp4");
  expect(el.querySelectorAll("progress")).toHaveLength(2);
});

it("offers a report after a minute with nothing new from a download, and at once when an import fails", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const report = () => el.querySelector<HTMLButtonElement>('[data-log-control="report-problem"]');
  await mount();
  await advance(59_000);
  expect(report()).toBeNull();
  await advance(1_000);
  expect(report()?.textContent).toBe("Report a problem");
  jobs = [{ ...camera, received: camera.received + 1 }];
  await advance(900);
  expect(report()).toBeNull();
  // Work that is waiting, or has nothing left to measure, stays quiet.
  for (const still of [{ state: "paused" }, { state: "queued" }, { received: camera.size }] as const) {
    jobs = [{ ...camera, ...still }];
    await changed();
    await advance(61_000);
    expect(report()).toBeNull();
  }
  const send = vi.spyOn(desktop, "sendProblemReport").mockResolvedValue({ id: "rep", reference: "AAAA-BBBB" });
  jobs = [{ ...camera, state: "failed", error: "Google Drive is busy. Try again in a little while." }];
  await changed();
  expect(report()?.textContent).toBe("Report this problem");
  await act(async () => report()!.click());
  expect(send.mock.calls[0]![0].about).toBe("Google Drive import failed: Google Drive is busy. Try again in a little while.");
});

it("shows newly queued files immediately and polls until the last one arrives", async () => {
  jobs = [];
  await mount();
  expect(el.childElementCount).toBe(0);
  jobs = [screen];
  await changed();
  expect(el.textContent).toContain("Queued");
  expect(active).toHaveBeenLastCalledWith(true);
  jobs = [{ ...screen, received: screen.size / 2, state: "downloading" }];
  await advance(900);
  expect(el.textContent).toContain("50%");
  jobs = [];
  await advance(900);
  expect(el.childElementCount).toBe(0);
  expect(active).toHaveBeenLastCalledWith(false);
  const reads = drive.list.mock.calls.length;
  await advance(3000);
  expect(drive.list).toHaveBeenCalledTimes(reads);
});

it("hides the previous computer’s filenames and controls even when the project ID stays the same", async () => {
  await mount();
  expect(el.textContent).toContain(camera.name);
  drive.list.mockRejectedValueOnce(new Error("Computer is offline"));
  await mount("interview", "studio");
  expect(connectors).toHaveBeenLastCalledWith("studio");
  expect(drive.list).toHaveBeenCalledTimes(2);
  expect(el.textContent).not.toContain(camera.name);
  expect(el.querySelector("button")).toBeNull();
  jobs = [screen];
  await changed();
  expect(el.textContent).toContain(screen.name);
});
