// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import * as imports from "../../components/media/UploadDropzone";
import * as client from "../../lib/client";
import * as linkedDevices from "../../lib/linkedDevices";
import { desktop } from "../../lib/desktop";
import { player } from "../../lib/player";
import * as usage from "../../lib/usageCheckpoints";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { SampleProjectStart } from "./SampleProjectStart";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const initialUi = useUiStore.getState();
const files = ["/videos/My interview.mov", "/videos/Cutaway.mov"];
const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!;
const click = async (label: string) => act(async () => button(label).click());

function Destination() {
  const { pathname, search } = useLocation();
  return <output>{pathname}{search}</output>;
}

const renderSample = () => act(async () => root.render(<MemoryRouter initialEntries={["/p/sample"]}><Routes>
  <Route path="/p/sample" element={<SampleProjectStart notice="" firstProject />} />
  <Route path="/p/:id" element={<Destination />} />
</Routes></MemoryRouter>));

async function show() {
  const made = createProject("My interview");
  const create = vi.spyOn(useProjectStore.getState(), "createProject").mockResolvedValue(made);
  const enqueue = vi.spyOn(imports, "enqueueImports").mockResolvedValue(undefined);
  const checkpoint = vi.spyOn(usage, "recordCheckpoint").mockResolvedValue();
  const pick = vi.spyOn(desktop, "pickFiles").mockResolvedValue(files);
  const pause = vi.spyOn(player, "pause").mockImplementation(() => {});
  await renderSample();
  return { made, create, enqueue, checkpoint, pick, pause };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useUiStore.setState(initialUi, true);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the sample open when either the picker or New project is cancelled, and distinguishes picker errors", async () => {
  const { pick, checkpoint, create, enqueue, pause } = await show();
  pick.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("Could not open file picker."));
  await click("Edit my own footage");
  expect(pause).toHaveBeenCalledOnce();
  expect(container.querySelector("dialog, [role=alert]")).toBeNull();
  await click("Edit my own footage");
  expect(container.querySelector("[role=alert]")?.textContent).toContain("Could not open file picker.");
  await click("Edit my own footage");
  expect(container.querySelector("[role=alert]")).toBeNull();
  expect(container.querySelector("dialog")).not.toBeNull();
  await click("Cancel");
  expect(container.querySelector("dialog")).toBeNull();
  expect(button("Edit my own footage").disabled).toBe(false);
  expect(create).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  expect(checkpoint.mock.calls.map(([body]) => body)).toEqual([
    "sample_import_clicked", "sample_import_cancelled", "sample_import_clicked", "sample_import_failed", "sample_import_clicked",
  ].map(step => ({ event: "onboarding.progress", step })));
});

it("imports only into the new project, preserving files and the suggested name if creation needs a retry", async () => {
  const { made, create, enqueue } = await show();
  create.mockRejectedValueOnce(new Error("Could not create the project."));
  await click("Edit my own footage");
  expect(container.querySelector<HTMLInputElement>("#np-name")?.value).toBe("My interview");
  expect(container.querySelectorAll(".new-project-files li")).toHaveLength(2);
  await click("Create project");
  expect(container.querySelector("[role=alert]")?.textContent).toContain("Could not create the project.");
  expect(enqueue).not.toHaveBeenCalled();
  await click("Create project");
  expect(create).toHaveBeenLastCalledWith({ name: "My interview" });
  expect(enqueue).toHaveBeenCalledOnce();
  expect(enqueue).toHaveBeenCalledWith(made.id, files, expect.anything());
  expect(container.querySelector("output")?.textContent).toBe(`/p/${made.id}?panel=media`);
  expect(useUiStore.getState().firstEditHint).toBe(made.id);
});

it("keeps the selected files and restores Work from when another computer connects after the sample opens", async () => {
  const device = { id: "here", name: "Laptop" };
  const studio = { id: "studio", name: "Studio" };
  localStorage.setItem("scarlet.newProjectDevice", studio.id);
  const list = { peers: [], refresh: vi.fn(), error: "" };
  const devices = vi.spyOn(linkedDevices, "useDeviceList").mockReturnValue({ ...list,
    view: { state: "starting", device, peers: [{ ...studio, online: false, status: "reconnecting" }] } });
  vi.spyOn(client, "clientForDevice").mockReturnValue(Object.assign(Object.create(client.api), {
    libraryMedia: vi.fn().mockResolvedValue({ projects: [], folderVideos: [] }),
  }));
  await show();
  await click("Edit my own footage");
  const picker = () => container.querySelector<HTMLButtonElement>("#np-home");
  expect(picker()?.disabled).toBe(true);
  expect(container.textContent).toContain("Connecting to your other computers…");
  devices.mockReturnValue({ ...list, view: { state: "on", device, peers: [{ ...studio, online: true }] } });
  await renderSample();
  expect(picker()?.disabled).toBe(false);
  expect(picker()?.textContent).toBe("Studio");
  expect(container.textContent).not.toContain("Connecting to your other computers…");
  expect(container.querySelectorAll(".new-project-files li")).toHaveLength(2);
});

it("names the destination and stays on the same computer when the sample is on a linked computer", async () => {
  const device = "11111111-1111-4111-8111-111111111111";
  vi.spyOn(client, "activeDevice", "get").mockReturnValue(device);
  localStorage.setItem("scarlet.device." + device, "Studio");
  const { made } = await show();
  await click("Edit my own footage");
  expect(container.querySelector("dialog h2")?.textContent).toBe("New project on Studio");
  await click("Create project");
  expect(container.querySelector("output")?.textContent).toBe(`/p/${made.id}?device=${device}&panel=media`);
});
