// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fullRenderContext, ScarletApiError } from "@scarlet/shared";
import { snapToFrame, timelineDuration } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { exportFile, useExports } from "../../lib/exportJobs";
import { playbackClock } from "../../lib/format";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { forgetOnScreenErrors } from "../../lib/problemReportStore";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { ExportSheet } from "./ExportVideo";
import { ExportMenuItem } from "./ExportMenuItem";
import ExportInterruptions from "../shell/ExportInterruptions";

let root: Root;
let container: HTMLDivElement;
let data: ProjectData;
const initialStore = useProjectStore.getState();
const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.includes(text));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  data = { id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: [], notes: [], tasks: [], renders: [], taskEvents: {} };
  useProjectStore.setState({ current: data, status: "ready" });
  useExports.setState({ jobs: {} });
  vi.spyOn(api, "recordCheckpoint").mockResolvedValue();
  forgetOnScreenErrors();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(initialStore, true);
  useExports.setState({ jobs: {} });
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("records one open and one explicit dismissal, even with repeated renders and tab changes", async () => {
  const close = vi.fn();
  const draw = () => act(async () => root.render(<StrictMode><ExportSheet hasCut onClose={close} /></StrictMode>));
  await draw();
  await draw();
  await act(async () => button("Timeline")!.click());
  await act(async () => button("Cancel")!.click());
  expect(close).toHaveBeenCalledOnce();
  expect(vi.mocked(api.recordCheckpoint).mock.calls).toEqual([
    [{ event: "export.opened" }], [{ event: "export.dismissed", route: "handoff" }],
  ]);
});

it("keeps cancelling the system dialog separate from dismissing the sheet", async () => {
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue(null);
  await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await act(async () => button("Cancel")!.click());
  expect(vi.mocked(api.recordCheckpoint).mock.calls).toEqual([
    [{ event: "export.opened" }], [{ event: "export.destination_cancelled", route: "render" }],
  ]);
});

it("reports a failed export without the file's name, its folder or the engine's address, and still shows the editor the whole reason", async () => {
  const picked = { ticket: 4, path: "/Users/ana/Client work/Renamed secret.mp4" };
  const raw = `Permission denied (os error 13) at path /Users/ana/Client work/.tmpAbC123 for Renamed secret.mp4 from http://127.0.0.1:4100/api/renders/rnd_export/file?token=s3cret`;
  const render = { ...buildDb().renders[0]!, id: "rnd_export", projectId: PRJ, version: data.project.head!, kind: "export" as const, quality: "delivery" as const, range: null, state: "done" as const, progress: 1, projectSettings: data.project.settings };
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue(picked);
  vi.spyOn(desktop, "keepVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "finishVideoExport").mockRejectedValue(raw);
  vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  vi.spyOn(api, "render").mockResolvedValue({ render });
  vi.spyOn(api, "releaseRender").mockResolvedValue();
  const send = vi.spyOn(desktop, "sendProblemReport").mockResolvedValue({ id: "3f2a91bc-0000-4000-8000-000000000000", reference: "3F2A-91BC" });
  await act(() => exportFile(data, { name: "Interview.mp4", format: "mp4", video: { kind: "export", quality: "delivery" } }));
  expect(useExports.getState().jobs[PRJ]).toMatchObject({ phase: "failed", error: raw, context: fullRenderContext(data.project) });

  await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  // The sheet tells the editor all of it: the file and the folder are theirs.
  expect(container.textContent).toContain(raw);
  await act(async () => button("Report this problem")!.click());
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0].about).toBe("Export failed: Permission denied (os error 13) at path …/.tmpAbC123 for … from …");
  expect(container.textContent).toContain("Report sent");
});

it("never falls back to the reason as it came: a failure with nothing prepared for a report says only that the export failed", async () => {
  const send = vi.spyOn(desktop, "sendProblemReport").mockResolvedValue({ id: "3f2a91bc-0000-4000-8000-000000000000", reference: "3F2A-91BC" });
  const raw = "Could not write /Users/ana/Client work/Renamed secret.mp4: disk full";
  await act(async () => useExports.setState({ jobs: { [PRJ]: { phase: "failed", error: raw, file: { name: "Interview.mp4", format: "mp4", video: { kind: "export", quality: "delivery" } }, context: fullRenderContext(data.project) } } }));
  await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  expect(container.textContent).toContain(raw);
  await act(async () => button("Report this problem")!.click());
  expect(send.mock.calls[0]![0].about).toBe("Export failed");
});

it("shows rounded remaining render time beside the percentage and drops it when finishing", async () => {
  const baseJob = {
    file: { name: "cracked 3.mp4", format: "mp4" as const, video: { kind: "export" as const, quality: "delivery" as const, exportOptions: { bestQuality: true } } },
    context: fullRenderContext(data.project),
    version: data.project.head!,
    phase: "rendering" as const,
    progress: 0.39,
    reused: { seconds: 211, progress: 0.21 },
    cancel: () => {},
  };

  // Warmup (no estimate yet): percentage only.
  await act(async () => useExports.setState({ jobs: { [PRJ]: baseJob } }));
  await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  expect(api.recordCheckpoint).not.toHaveBeenCalled();
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Exporting · 39%");

  // Once the estimator reports remainingSeconds, show rounded time beside the percent.
  await act(async () => useExports.setState({ jobs: { [PRJ]: { ...baseJob, remainingSeconds: 245 } } }));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Exporting · 39% · About 4 min left");

  // Under 45 seconds shows "Less than a minute left".
  await act(async () => useExports.setState({ jobs: { [PRJ]: { ...baseJob, progress: 0.91, remainingSeconds: 25 } } }));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Exporting · 91% · Less than a minute left");

  // Once picture encoding reaches 97%, switch cleanly to "Finishing…" with no lingering countdown.
  await act(async () => useExports.setState({ jobs: { [PRJ]: { ...baseJob, progress: 0.97, remainingSeconds: 10 } } }));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Finishing…");
});

it("pre-fills Video Custom range from initialRange and clamps an end slightly past the timeline duration", async () => {
  await act(async () => root.render(<ExportSheet hasCut initialRange={{ start: 4.473, end: 10.25 }} onClose={() => {}} />));
  expect(container.querySelector("#export-tab-video")?.getAttribute("aria-selected")).toBe("true");
  expect(container.querySelector<HTMLInputElement>("#export-start")?.value).toBe("0:04.473");
  expect(container.querySelector<HTMLInputElement>("#export-end")?.value).toBe("0:10.250");
  expect(container.querySelector('[type="submit"]')?.hasAttribute("disabled")).toBe(false);

  // Clamps end cleanly when it slightly overshoots the timeline duration.
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(<ExportSheet hasCut initialRange={{ start: 4.473, end: 9999 }} onClose={() => {}} />));
  expect(container.querySelector<HTMLInputElement>("#export-start")?.value).toBe("0:04.473");
  expect(container.querySelector('[type="submit"]')?.hasAttribute("disabled")).toBe(false);
});

it("takes a new range Scarlet asks for while Export is already open, kept to the video", async () => {
  // The sheet is a modal, drawn outside the container.
  const page = container.ownerDocument;
  const range = () => [page.querySelector<HTMLInputElement>("#export-start")?.value, page.querySelector<HTMLInputElement>("#export-end")?.value];
  const chosen = () => page.querySelector('#export-range [aria-pressed="true"]')?.textContent;
  const end = playbackClock(snapToFrame(timelineDuration(data.timeline!), data.project.settings.fps));
  await act(async () => root.render(<ExportSheet hasCut initialRange={{ start: 1, end: 3 }} onClose={() => {}} />));
  expect(range()).toEqual(["0:01.000", "0:03.000"]);

  // Another reply's Open Export, pressed with the sheet still open, its end past the video's.
  await act(async () => root.render(<ExportSheet hasCut initialRange={{ start: 4.473, end: 99_999 }} onClose={() => {}} />));
  expect(range()).toEqual(["0:04.473", end]);
  expect(page.querySelector('[type="submit"]')?.hasAttribute("disabled")).toBe(false);

  // One that starts at or past the video's end holds none of it: the sheet offers the whole video.
  await act(async () => root.render(<ExportSheet hasCut initialRange={{ start: 90_000, end: 99_999 }} onClose={() => {}} />));
  expect(chosen()).toBe("Whole video");
  expect(page.querySelector('[type="submit"]')?.hasAttribute("disabled")).toBe(false);
});

it("opens on the whole video when the range asked for starts past the video's end", async () => {
  await act(async () => root.render(<ExportSheet hasCut initialRange={{ start: 90_000, end: 99_999 }} onClose={() => {}} />));
  expect(container.ownerDocument.querySelector('#export-range [aria-pressed="true"]')?.textContent).toBe("Whole video");
  expect(container.ownerDocument.querySelector('[type="submit"]')?.hasAttribute("disabled")).toBe(false);
});

it("offers automatic recovery in the sheet without showing stale export progress", async () => {
  const cancel = vi.fn(), resume = vi.fn(), close = vi.fn();
  const job = {
    file: { name: "Interview.mp4", format: "mp4" as const, video: { kind: "full" as const, quality: "delivery" as const } },
    context: fullRenderContext(data.project), version: data.project.head!, phase: "interrupted" as const,
    progress: 0.39, remainingSeconds: 245, cancel, resume,
  };
  useExports.setState({ jobs: { [PRJ]: job } });
  await act(async () => root.render(<ExportSheet hasCut onClose={close} />));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Export interrupted");
  expect(container.textContent).toContain("Interview.mp4");
  expect(container.textContent).not.toMatch(/39%|4 min left|continues in the background/);
  expect(container.querySelector('[role="progressbar"], [role="tablist"]')).toBeNull();
  await act(async () => button("Resume automatically")!.click());
  expect(resume).toHaveBeenCalledOnce();
  expect(cancel).not.toHaveBeenCalled();

  await act(async () => useExports.setState({ jobs: { [PRJ]: { ...job, resume: undefined } } }));
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Waiting to reconnect");
  expect(button("Resume automatically")).toBeUndefined();
  await act(async () => button("Continue editing")!.click());
  expect(close).toHaveBeenCalledOnce();
  await act(async () => button("Cancel export")!.click());
  expect(cancel).toHaveBeenCalledOnce();
  expect(api.recordCheckpoint).not.toHaveBeenCalled();
});

it("shows a dropped export outside the sheet and clears the menu warning when automatic recovery is chosen", async () => {
  const offline = new ScarletApiError(503, "device_offline", "That computer isn’t reachable right now.");
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ path: "/Movies/Interview.mp4", ticket: 4 });
  vi.spyOn(desktop, "keepVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "alertExportInterrupted").mockResolvedValue();
  vi.spyOn(api, "requestRender").mockRejectedValue(offline);
  vi.spyOn(api, "exports").mockRejectedValue(offline);
  await act(async () => root.render(<>
    <ExportMenuItem ready onOpen={() => {}} close={() => {}} />
    <ExportInterruptions />
  </>));
  let exporting!: Promise<void>;
  await act(async () => {
    exporting = exportFile(data, { name: "Interview.mp4", format: "mp4", video: { kind: "full", quality: "delivery" } });
  });
  const row = container.querySelector('[role="menuitem"]')!;
  expect(row.querySelector(".menu-value")?.textContent).toBe("Interrupted");
  expect(row.querySelector(".menu-dot")?.getAttribute("aria-label")).toBe("Export interrupted");
  expect(desktop.alertExportInterrupted).toHaveBeenCalledOnce();
  await act(async () => button("Resume automatically")!.click());
  expect(row.querySelector(".menu-value")?.textContent).toBe("Waiting to reconnect");
  expect(row.querySelector(".menu-dot")).toBeNull();
  await act(async () => {
    button("Cancel export")!.click();
    await exporting;
  });
  expect(container.querySelector(".export-interruption-strip")).toBeNull();
  expect(desktop.discardVideoExport).toHaveBeenCalledExactlyOnceWith(4);
  localStorage.clear();
});
