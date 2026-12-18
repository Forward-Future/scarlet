// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as client from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { useProjectStore } from "../../stores/project";
import { ProjectBackup, useOpenBackup } from "./ProjectBackup";

const project = { name: "Weekly interview", id: "prj_interview" };
const files = { mediaCount: 2, mediaBytes: 10 * 1024, projectBytes: 1024, exportBytes: 0 };
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
const click = (text: string) => act(async () => button(text).click());
const render = () => act(async () => root.render(<ProjectBackup project={project} onClose={vi.fn()} />));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(desktop, "pickFolder").mockResolvedValue("/Volumes/T9");
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows one optional export, updates the total and only copies after destination and confirmation", async () => {
  const local = vi.spyOn(client, "localRequest").mockResolvedValueOnce({ ...files, exportName: "Final.mp4", exportBytes: 4096 })
    .mockResolvedValueOnce({ jobId: "copy" }).mockResolvedValueOnce({ result: { folder: "/Volumes/T9/Weekly interview", bytes: 11264 } });
  await render();
  expect(button("Back up").disabled).toBe(true);
  expect(container.textContent).toContain("15 KB");
  const option = container.querySelector<HTMLInputElement>("input")!;
  expect(option.checked).toBe(true);
  await act(async () => option.click());
  expect(container.textContent).toContain("11 KB");
  await click("Choose folder…");
  expect(local).toHaveBeenCalledTimes(1);
  await click("Back up");
  expect(local).toHaveBeenCalledWith("POST", "/projects/prj_interview/backup", { folder: "/Volumes/T9", includeExport: false });
  expect(container.textContent).toContain("Backup saved");
  expect(container.textContent).toContain("/Volumes/T9/Weekly interview");
});

it("omits the option without an export, recovers a failed check, and can cancel a copy", async () => {
  const local = vi.spyOn(client, "localRequest").mockRejectedValueOnce(new Error("Reconnect the drive."))
    .mockResolvedValueOnce(files).mockResolvedValueOnce({ jobId: "copy" }).mockResolvedValueOnce({ copied: 12, total: 4096 }).mockResolvedValueOnce({});
  await render();
  expect(container.textContent).toContain("Reconnect the drive");
  await click("Try again");
  expect(container.querySelector("input")).toBeNull();
  await click("Choose folder…");
  await click("Back up");
  expect(container.querySelector("progress")?.value).toBe(12);
  await click("Cancel");
  expect(local).toHaveBeenCalledWith("DELETE", "/project-backups/copy");
});

it("opens a new project only after a confirmed and successful restore", async () => {
  const local = vi.spyOn(client, "localRequest").mockResolvedValueOnce({ jobId: "restore" })
    .mockResolvedValueOnce({ result: { projectId: "copy", name: "Interview" } });
  vi.spyOn(useProjectStore.getState(), "loadList").mockResolvedValue(undefined);
  function Library() {
    const backup = useOpenBackup();
    return <>{backup.button(false)}{backup.dialog}</>;
  }
  await act(async () => root.render(<MemoryRouter><Routes>
    <Route path="/" element={<Library />} /><Route path="/p/copy" element={<div>Restored copy</div>} />
  </Routes></MemoryRouter>));
  await click("Open backup");
  expect(local).not.toHaveBeenCalled();
  await click("Open copy");
  expect(local).toHaveBeenCalledWith("POST", "/projects/restore", { folder: "/Volumes/T9" });
  expect(container.textContent).toBe("Restored copy");
});
