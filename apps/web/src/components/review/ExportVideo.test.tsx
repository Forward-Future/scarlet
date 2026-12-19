// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fullRenderContext, ScarletApiError } from "@scarlet/shared";
import { snapToFrame, timelineDuration } from "@scarlet/timeline";
import { selectOption } from "../../../test/selectOption";
import * as client from "../../lib/client";
import { api } from "../../lib/client";
import * as linkedDevices from "../../lib/linkedDevices";
import { rememberDevice } from "../../lib/deviceScope";
import { desktop } from "../../lib/desktop";
import { exportFile, exportJobKey, restoreLinkedExport, useExports } from "../../lib/exportJobs";
import { fmtBytes, playbackClock } from "../../lib/format";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { forgetOnScreenErrors } from "../../lib/problemReportStore";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { ExportStarNotice } from "../shell/ExportStarNotice";
import { ExportSheet } from "./ExportVideo";
import { ExportMenuItem } from "./ExportMenuItem";
import ExportInterruptions from "../shell/ExportInterruptions";

let root: Root;
let container: HTMLDivElement;
let data: ProjectData;
const initialStore = useProjectStore.getState();
const initialUi = useUiStore.getState();
const studio = "11111111-1111-4111-8111-111111111111";
const picker = () => container.querySelector<HTMLButtonElement>("#export-device")!;
const submit = () => act(async () => container.querySelector<HTMLButtonElement>('[type="submit"]')!.click());

function linkedProject() {
  vi.spyOn(client, "activeDevice", "get").mockReturnValue(studio);
  rememberDevice({ id: studio, name: "Mac Studio" });
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue(null);
  const render = { ...buildDb().renders[0]!, id: "rnd_studio", projectId: PRJ, version: data.project.head!, kind: "full" as const, quality: "delivery" as const, range: null, state: "done" as const, progress: 1, projectSettings: data.project.settings };
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  const save = vi.spyOn(linkedDevices, "deviceCall").mockResolvedValue({ path: "/Movies/Scarlet Exports/Final (2).mp4" });
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue();
  return { choose, request, save, render, release };
}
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
  useUiStore.setState(initialUi, true);
  localStorage.clear();
  useExports.setState({ jobs: {} });
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("estimates accelerated Original HDR from the encoder target when the exported range includes HDR", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
  const settings = buildDb().settings;
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, render: { ...settings.render, hwaccel: "auto", accelerateHdrExports: true } } });
  const project = { ...data.project, settings: { ...data.project.settings, width: 3840, height: 2160, fps: 60 } };
  const media = data.media.map(m => m.kind === "video" ? { ...m, color: { hdr: "hlg" as const } } : m);
  useProjectStore.setState({ current: { ...data, project, media } });
  await act(async () => root.render(<ExportSheet hasCut onClose={vi.fn()} />));
  const seconds = snapToFrame(timelineDuration(data.timeline!), 60);
  expect(button("Original quality")?.textContent).toContain(fmtBytes(Math.round(80_320_000 / 8 * seconds)));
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

it("saves a linked video on its computer by default and gets that exact file here without rendering again", async () => {
  const { choose, request, save, render, release } = linkedProject();
  const copy = vi.spyOn(desktop, "getVideoExport").mockResolvedValue("/local/Cut.mp4");
  const reveal = vi.spyOn(desktop, "revealPath").mockResolvedValue();
  const open = (sheet: boolean) => act(async () => root.render(<>{sheet && <ExportSheet hasCut onClose={() => {}} />}<ExportStarNotice /></>));
  await open(true);
  expect(picker().textContent).toContain("Mac Studio");
  expect(container.textContent).toContain("Folder · Scarlet Exports");
  await submit();
  expect(choose).not.toHaveBeenCalled();
  expect(request.mock.calls[0]![1].export).toMatchObject({ onHost: true, ticket: 0 });
  expect(save).toHaveBeenCalledWith(`/exports/${studio}`, "POST", { renderId: render.id, owner: request.mock.calls[0]![1].owner });
  expect(release).toHaveBeenCalledOnce();
  await open(false);
  expect(container.textContent).toContain("Mac Studio");
  expect(button("Show in folder")).toBeUndefined();

  // Cancelling the first local dialog leaves the finished file available from Export.
  await act(async () => button("Get file")!.click());
  expect(choose).toHaveBeenCalledWith("Final (2).mp4");
  expect(copy).not.toHaveBeenCalled();
  await act(async () => useUiStore.getState().dismissExportNotice());
  // Leaving a linked project reloads the window. Its last export belongs only to that computer and project.
  useExports.setState({ jobs: {} });
  restoreLinkedExport("prj_other");
  expect(useExports.getState().jobs).toEqual({});
  restoreLinkedExport(PRJ);
  await open(true);
  expect(container.textContent).not.toContain("Earlier version");
  choose.mockResolvedValue({ ticket: 7, path: "/local/Cut.mp4" });
  await act(async () => button("Get file")!.click());
  expect(copy).toHaveBeenCalledExactlyOnceWith(7, client.clientForDevice(studio).renderFileUrl(render.id), expect.any(Function), expect.any(AbortSignal));
  expect(request).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
  expect(container.querySelector('[aria-label="Last export"]')?.textContent).toContain("Final (2).mp4");
  expect(container.textContent).toContain("Cut.mp4");
  expect(container.textContent).toContain("This device · local");
  reveal.mockRejectedValueOnce(new Error("Finder did not respond"));
  await act(async () => button("Show in folder")!.click());
  expect(container.textContent).toContain("Finder did not respond");
  await act(async () => button("Show in folder")!.click());
  expect(reveal).toHaveBeenLastCalledWith("/local/Cut.mp4");
  expect(container.textContent).not.toContain("Finder did not respond");
  expect(copy).toHaveBeenCalledOnce();
});

it("uses the published video after reopening, reports copy progress and cancels only the copy", async () => {
  const { choose, request, save } = linkedProject();
  const downloadId = "22222222-2222-4222-8222-222222222222";
  save.mockResolvedValue({ path: "/Movies/Scarlet Exports/Final.mp4", downloadId });
  const discard = vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const copy = vi.spyOn(desktop, "getVideoExport").mockImplementationOnce(async (_ticket, _url, report, signal) => {
    report({ bytes: 5, total: 10 });
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Copy cancelled"))));
  }).mockResolvedValue("/Desktop/My copy.mp4");
  await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  await submit();
  await act(async () => root.render(null));
  useExports.setState({ jobs: {} });
  restoreLinkedExport(PRJ);
  await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  choose.mockResolvedValue({ ticket: 21, path: "/Desktop/My copy.mp4" });
  await act(async () => button("Get file")!.click());
  expect(copy.mock.calls[0]![1]).toBe(client.clientForDevice(studio).fileUrl(`/exports/${downloadId}/file`));
  expect(container.textContent).toContain("50%");
  await act(async () => button("Cancel copy")!.click());
  expect(discard).toHaveBeenCalledWith(21);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  choose.mockResolvedValue({ ticket: 22, path: "/Desktop/My copy.mp4" });
  await act(async () => button("Get file")!.click());
  expect(container.textContent).toContain("My copy.mp4");
  expect(request).toHaveBeenCalledOnce();
});

it("keeps each tab's file, destination, and reveal action separate", async () => {
  const { choose, request } = linkedProject();
  const reveal = vi.spyOn(desktop, "revealPath").mockResolvedValue();
  const switchTo = (name: string) => act(async () => container.querySelector<HTMLButtonElement>("#export-tab-" + name)!.click());
  const result = () => container.querySelector(".export-result")?.textContent;
  await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  const name = container.querySelector<HTMLInputElement>("#export-name")!;
  const change = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await change("../elsewhere");
  await submit();
  expect(request).not.toHaveBeenCalled();
  await change("New cut.mp4");
  await submit();
  expect(request.mock.calls[0]![1].export?.name).toBe("New cut.mp4");
  await switchTo("captions");
  expect(result()).toBeUndefined();
  expect(container.textContent).toContain("Save captions on this device");
  choose.mockResolvedValue({ ticket: 23, path: "/Captions/Interview.srt" });
  vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/Captions/Interview.srt");
  await act(async () => exportFile(data, { name: "Interview.srt", format: "srt", video: { kind: "full", quality: "delivery" } }));
  expect(result()).toContain("Interview.srt");
  await switchTo("timeline");
  expect(result()).toBeUndefined();
  expect(container.textContent).toContain("Save the timeline and footage on this device");
  choose.mockResolvedValue({ ticket: 24, path: "/Handoffs/Interview" });
  vi.spyOn(api, "handoff").mockResolvedValue({ files: [], mediaBytes: 0 });
  vi.spyOn(desktop, "finishFolderExport").mockResolvedValue("/Handoffs/Interview");
  await submit();
  expect(result()).toContain("Handoffs");
  await switchTo("captions");
  await act(async () => button("Show in folder")!.click());
  expect(reveal).toHaveBeenCalledExactlyOnceWith("/Captions/Interview.srt");
  await switchTo("video");
  expect(result()).toContain("Final (2).mp4");
  expect(button("Get file")).toBeDefined();
  expect(button("Show in folder")).toBeUndefined();
});

it("shares one transfer across the notice and sheet, and retries a failed copy without another export", async () => {
  const { choose, request } = linkedProject();
  const discard = vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const copy = vi.spyOn(desktop, "getVideoExport").mockRejectedValueOnce("The engine could not deliver the file (503 Service Unavailable)")
    .mockResolvedValue("/local/Cut.mp4");
  await act(async () => root.render(<><ExportSheet hasCut onClose={() => {}} /><ExportStarNotice /></>));
  await submit();
  const actions = () => [...container.querySelectorAll<HTMLButtonElement>('[data-log-control="get-export"]')];
  expect(actions()).toHaveLength(2);
  choose.mockResolvedValue({ ticket: 6, path: "/local/Cut.mp4" });
  await act(async () => actions().forEach(action => action.click()));
  expect(choose).toHaveBeenCalledOnce();
  expect(discard).toHaveBeenCalledExactlyOnceWith(6);
  expect(container.textContent).toContain("Reconnect and try again");
  choose.mockResolvedValue({ ticket: 7, path: "/local/Cut.mp4" });
  await act(async () => actions()[1]!.click());
  expect(copy).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledOnce();
  expect(container.querySelectorAll('[data-log-control="reveal-export"]')).toHaveLength(2);
  expect(container.textContent).not.toContain("Reconnect and try again");
  const notice = () => container.querySelector(".export-notice")!.textContent;
  expect(notice()).toContain("Copy saved");
  expect(notice()).toContain("Cut.mp4");
  expect(notice()).not.toContain("Final (2).mp4");
  expect(notice()).not.toContain("Mac Studio");
  await act(async () => useProjectStore.setState({ current: { ...data, project: { ...data.project, head: "ver_later" } } }));
  expect(notice()).toContain("Earlier version");
  expect(container.querySelectorAll(".export-result [role=status]")).toHaveLength(2);
  for (const row of container.querySelectorAll(".export-result [role=status]")) expect(row.textContent).toContain("Earlier version");
});

it.each([true, false])("keeps the chosen computer when retrying a failed linked export after an edit (on host %s)", async onHost => {
  const { choose, request, save, render } = linkedProject();
  request.mockRejectedValueOnce(new Error("Render interrupted"));
  choose.mockResolvedValue({ ticket: 8, path: "/local/Cut.mp4" });
  vi.spyOn(desktop, "keepVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const local = vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/local/Cut.mp4");
  const open = () => act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  await open();
  await selectOption(picker(), onHost ? /Mac Studio/ : /This device/);
  await submit();
  expect(button("Retry")).toBeDefined();
  await act(async () => root.render(null));
  const version = "ver_new";
  useProjectStore.setState({ current: { ...data, project: { ...data.project, head: version } } });
  request.mockResolvedValue({ render: { ...render, version } });
  await open();
  expect(picker().textContent).toContain(onHost ? "Mac Studio" : "This device");
  await submit();
  expect(choose).toHaveBeenCalledTimes(onHost ? 0 : 2);
  expect(request.mock.calls[1]![1].export).not.toHaveProperty("path");
  expect(save).toHaveBeenCalledTimes(onHost ? 1 : 0);
  expect(local).toHaveBeenCalledTimes(onHost ? 0 : 1);
  expect(useExports.getState().jobs[exportJobKey(PRJ, studio)]).toMatchObject({ phase: "done", path: onHost ? "/Movies/Scarlet Exports/Final (2).mp4" : "/local/Cut.mp4" });
});

/** The sheet beside its row in the menu: `save` exports from it under a name, all of the video or from one time to another. */
async function exporting() {
  let name = "", count = 0;
  vi.spyOn(desktop, "chooseVideoExport").mockImplementation(async () => ({ ticket: 7, path: `/Movies/${name}` }));
  vi.spyOn(desktop, "keepVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "finishVideoExport").mockImplementation(async () => `/Movies/${name}`);
  vi.spyOn(linkedDevices, "deviceCall").mockImplementation(async () => ({ path: `/Movies/Scarlet Exports/${name}` }));
  vi.spyOn(api, "releaseRender").mockResolvedValue();
  vi.spyOn(api, "requestRender").mockImplementation(async (projectId, { version, kind, quality, range }) => ({ render: {
    ...buildDb().renders[0]!, id: `rnd_${++count}`, projectId, version: version!, kind: kind!, quality: quality!, range: range ?? null, state: "done", progress: 1 } }));
  await act(async () => root.render(<>
    <ExportMenuItem ready onOpen={() => {}} close={() => {}} />
    <ExportSheet hasCut onClose={() => {}} />
  </>));
  return {
    async save(as: string, ...range: [start: string, end: string] | []) {
      name = as;
      await act(async () => button(range.length ? "Custom" : "Whole video")!.click());
      for (const [i, id] of ["#export-start", "#export-end"].entries()) {
        const field = container.querySelector<HTMLInputElement>(id);
        if (field) await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, range[i]);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      await submit();
    },
    open: (mix: ProjectData) => act(async () => useProjectStore.setState({ current: mix })),
    row: () => container.querySelector('[role="menuitem"]')!.getAttribute("title"),
    last: () => container.querySelector('[aria-label="Last export"] .export-result')?.textContent,
  };
}
const mixOf = (branch: string): ProjectData => ({ ...data, project: { ...data.project, branch, branchId: `mix_${branch}`, head: `ver_${branch}` }, timeline: { ...data.timeline!, version: `ver_${branch}` } });

it("doesn't take a few seconds of the video for its export", async () => {
  const { save, row, last } = await exporting();
  await save("Teaser.mp4", "0:01", "0:05");
  expect(vi.mocked(api.requestRender).mock.calls[0]![1].range).toEqual({ start: 1, end: 5 });
  expect(row()).toBe("Not exported since your last edit");
  expect(last()).toContain("Teaser.mp4");
  await save("Interview.mp4");
  expect(row()).toBe("Exported · Interview.mp4");
  // A part saved after the whole video leaves that exported.
  await save("Second teaser.mp4", "0:01", "0:05");
  expect(row()).toBe("Exported · Interview.mp4");
  expect(last()).toContain("Second teaser.mp4");
  // A range picked over the whole video leaves nothing out.
  await save("All of it.mp4", "0:00", playbackClock(snapToFrame(timelineDuration(data.timeline!), data.project.settings.fps)));
  expect(row()).toBe("Exported · All of it.mp4");
});

it("keeps each mix's last export when another mix is exported", async () => {
  const { save, open, row, last } = await exporting();
  const short = mixOf("Short");
  await save("Main.mp4");
  await open(short);
  await save("Short.mp4");
  await open(data);
  expect(row()).toBe("Exported · Main.mp4");
  expect(last()).toContain("Main.mp4");
  expect(last()).not.toContain("Earlier version");
  await open(mixOf("Square"));
  expect(row()).toBe("Not exported since your last edit");
  expect(last()).toBeUndefined();

  // Captions, an export that stops and one that is given up leave every mix's file where it was.
  await open(data);
  await act(async () => exportFile(data, { name: "Main.srt", format: "srt", video: { kind: "full", quality: "delivery" } }));
  vi.mocked(desktop.finishVideoExport).mockRejectedValueOnce(new Error("Disk full"));
  await save("Stopped.mp4");
  expect(container.textContent).toContain("Disk full");
  vi.mocked(desktop.chooseVideoExport).mockResolvedValueOnce(null);
  await save("Given up.mp4");
  expect(row()).toBe("Exported · Main.mp4");
  await open(short);
  expect(row()).toBe("Exported · Short.mp4");
  expect(last()).toContain("Short.mp4");
});

it("remembers each mix's export on the linked computer when the window loads again", async () => {
  linkedProject();
  const { save, open, row, last } = await exporting();
  const reload = () => act(async () => { useExports.setState({ jobs: {} }); restoreLinkedExport(PRJ); });
  const short = mixOf("Short");
  // What an earlier Scarlet remembered: the last file alone.
  localStorage.setItem(`scarlet.linkedExport.${studio}.${PRJ}`, JSON.stringify({ renderId: "rnd_before", name: "Before.mp4", context: fullRenderContext(data.project) }));
  await reload();
  expect(row()).toBe("Exported · Before.mp4");
  await save("Main.mp4");
  await open(short);
  await save("Short.mp4");
  await save("Teaser.mp4", "0:01", "0:05");
  await reload();
  expect(row()).toBe("Exported · Short.mp4");
  expect(last()).toContain("Teaser.mp4");
  await open(data);
  expect(row()).toBe("Exported · Main.mp4");
  expect(last()).toContain("Main.mp4");
  // Its next one goes to a folder on this device, which isn't remembered: the older file is no longer Main's last.
  await selectOption(picker(), /This device/);
  await save("Here.mp4");
  expect(row()).toBe("Exported · Here.mp4");
  await reload();
  expect(row()).toBe("Not exported since your last edit");
  await open(short);
  expect(row()).toBe("Exported · Short.mp4");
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

it("offers to export anyway when the chosen drive looked too full, and doesn't ask again", async () => {
  const render = { ...buildDb().renders[0]!, id: "rnd_export", projectId: PRJ, version: data.project.head!, kind: "export" as const, quality: "delivery" as const, range: null, state: "done" as const, progress: 1, projectSettings: data.project.settings };
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 4, path: "/Volumes/Card/Interview.mp4", freeBytes: 1024 });
  vi.spyOn(desktop, "keepVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "finishVideoExport").mockResolvedValue("/Volumes/Card/Interview.mp4");
  vi.spyOn(api, "releaseRender").mockResolvedValue();
  const request = vi.spyOn(api, "requestRender").mockResolvedValue({ render });
  await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  await submit();
  expect(container.textContent).toContain("Make room, or export to another drive.");
  // A full drive is nothing to report.
  expect(button("Report this problem")).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
  await act(async () => button("Export anyway")!.click());
  expect(request).toHaveBeenCalledOnce();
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

it("offers reporting for a stalled export until progress resumes, excluding the queue and final mix", async () => {
  vi.useFakeTimers();
  try {
    const job = {
      file: { name: "Interview.mp4", format: "mp4" as const, video: { kind: "export" as const, quality: "delivery" as const } },
      context: fullRenderContext(data.project), version: data.project.head!, phase: "rendering" as const, cancel: vi.fn(),
    };
    const update = (progress: number, waiting = false) => act(() => {
      useExports.setState({ jobs: { [PRJ]: { ...job, progress, waiting } } });
    });
    const minute = () => act(() => { vi.advanceTimersByTime(60_000); });
    update(0.4, true);
    await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
    minute();
    expect(button("Report a problem")).toBeUndefined();
    update(0.4);
    minute();
    expect(button("Report a problem")).toBeDefined();
    update(0.401);
    expect(button("Report a problem")).toBeUndefined();
    update(0.97);
    minute();
    expect(button("Report a problem")).toBeUndefined();
    expect(job.cancel).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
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

it("remembers explicit export choices, keeps the range fresh and isolates versions and linked projects", async () => {
  const extra = { id: "c2", kind: "caption" as const, name: "Titles", muted: false, hidden: false, clips: [] };
  useProjectStore.setState({ current: { ...data, timeline: { ...data.timeline!, tracks: [...data.timeline!.tracks, extra] } } });
  const open = async () => {
    await act(async () => root.render(null));
    sessionStorage.clear();
    await act(async () => root.render(<ExportSheet hasCut onClose={() => {}} />));
  };
  const pick = (name: string) => act(async () => button(name)!.click());
  const resolution = () => container.querySelector<HTMLButtonElement>("#export-resolution")!;
  const track = () => container.querySelector<HTMLButtonElement>("#export-track")!;
  const audio = () => container.querySelector<HTMLInputElement>("#export-processed-audio")!;
  await open();
  await selectOption(resolution(), "1280 × 720");
  await pick("Custom");
  await pick("Captions");
  await pick("WebVTT");
  await selectOption(track(), "Titles");
  await pick("Timeline");
  await act(async () => audio().click());
  await open();
  expect(resolution().textContent).toBe("1280 × 720");
  expect(container.querySelector("#export-start")).toBeNull();
  await pick("Captions");
  expect(button("WebVTT")!.getAttribute("aria-pressed")).toBe("true");
  expect(track().textContent).toBe("Titles");
  await pick("Timeline");
  expect(audio().checked).toBe(true);

  linkedProject();
  await open();
  expect(resolution().textContent).toContain("Project");
  await pick("Captions");
  expect(track().textContent).toBe("Captions");
  await pick("Timeline");
  expect(audio().checked).toBe(false);
});
