// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop, type UpdateStatus } from "../../lib/desktop";
import { enableUpdateStatus } from "../../lib/updateStatus";
import { UpdateButton } from "./UpdateButton";
import { UpdateSettings } from "./UpdateSettings";

// Observe the header and the Updates page together to check they report the same status.
const first = "b".repeat(40), second = "c".repeat(40);
const building = (revision: string) => ({ revision, done: 0.42, step: 0, stepStarted: 0, stepSeconds: 0 });
let root: Root, element: HTMLDivElement;
const status = vi.fn<() => Promise<UpdateStatus>>();
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(5000); });
const shortcut = () => element.querySelector<HTMLButtonElement>('button.update-trigger')!;
const buttons = () => [...element.querySelectorAll<HTMLButtonElement>(".computer-updates button")];
const labels = () => buttons().map(button => button.textContent);
const said = () => element.querySelector(".computer-updates .computer-update-info [aria-live]")!.textContent;
const press = (label: string) => act(async () => buttons().find(button => button.textContent === label)!.click());
async function open() {
  await act(async () => root.render(<MemoryRouter><UpdateButton /><UpdateSettings /></MemoryRouter>));
  await poll();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  status.mockReset().mockResolvedValue({ ready: null, building: null });
  vi.spyOn(desktop, "updateStatus").mockImplementation(status);
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  enableUpdateStatus("local");
  element = document.createElement("div");
  root = createRoot(element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("says what the button at the top right says, as it changes", async () => {
  await open();
  expect(shortcut()).toBeNull();
  expect(labels()).toEqual(["Check"]);
  status.mockResolvedValue({ ready: null, building: building(first) });
  await poll();
  expect(shortcut().textContent).toBe("Update Scarlet 42%");
  expect(shortcut().getAttribute("aria-description")).toBe("Preparing Scarlet update · 42%");
  expect(labels()).toEqual(["Check", "Update"]);
  expect(buttons()[0]!.disabled).toBe(true);
  expect(said()).toBe("Preparing 42%");
  status.mockResolvedValue({ ready: first, building: null });
  await poll();
  expect(shortcut().textContent).toBe("Update Scarlet");
  expect(shortcut().getAttribute("aria-description")).toBe("Scarlet update is ready to install");
  expect(labels()).toEqual(["Check", "Update"]);
  expect(said()).toBe("Update ready");
  // A newer build takes over both while it is under way.
  status.mockResolvedValue({ ready: first, building: building(second) });
  await poll();
  expect(shortcut().textContent).toBe("Update Scarlet 42%");
  expect(shortcut().getAttribute("aria-description")).toBe("Preparing Scarlet update · 42%");
  expect(labels()).toEqual(["Check", "Update"]);
  expect(said()).toBe("Preparing 42%");
});

it("drops what a check found once the updater has it under way, and doesn't bring it back", async () => {
  const latest = vi.spyOn(desktop, "latestUpdateRevision").mockResolvedValue(second);
  await open();
  await press("Check");
  expect(said()).toBe(__SCARLET_REVISION__ ? "Update found. Not ready yet." : "Couldn’t identify the installed version.");
  status.mockResolvedValue({ ready: null, building: building(second) });
  await poll();
  expect(said()).toBe("Preparing 42%");
  status.mockResolvedValue({ ready: second, building: null });
  await poll();
  expect(said()).toBe("Update ready");
  // Asked again, the newest build is the one that's ready.
  await press("Check");
  expect(latest).toHaveBeenCalledTimes(2);
  expect(said()).toBe("Update ready");
  status.mockResolvedValue({ ready: null, building: null });
  await poll();
  expect(said()).toBe("No update ready");
});

it("checks the release manifest, not Git, when Scarlet updates from releases", async () => {
  enableUpdateStatus("release");
  const git = vi.spyOn(desktop, "latestUpdateRevision");
  const check = vi.spyOn(desktop, "checkForRelease").mockResolvedValueOnce(null).mockResolvedValue("0.2.0");
  await open();
  await press("Check");
  expect(said()).toBe("Scarlet is up to date.");
  await press("Check");
  expect(said()).toBe("Update found. Not ready yet.");
  status.mockResolvedValue({ ready: null, building: building("0.2.0"), source: "release" });
  await poll();
  expect(said()).toBe("Preparing 42%");
  status.mockResolvedValue({ ready: "0.2.0", building: null, source: "release" });
  await poll();
  expect(said()).toBe("Update ready");
  expect(element.querySelector(".computer-updates .computer-update-info > span")?.textContent).toBe(`v${__SCARLET_VERSION__} → v0.2.0`);
  expect(check).toHaveBeenCalledTimes(2);
  expect(git).not.toHaveBeenCalled();
});

// Last: a restart that was accepted lasts until the app closes.
it("shows restart progress and errors both on the Updates page and on the shortcut", async () => {
  status.mockResolvedValue({ ready: first, building: null });
  const restart = vi.spyOn(desktop, "restartForUpdate").mockRejectedValueOnce("An edit is running.").mockReturnValue(new Promise(() => {}));
  await open();
  await press("Update");
  expect(restart).toHaveBeenLastCalledWith(first);
  expect(said()).toBe("An edit is running.");
  expect(shortcut().classList.contains("is-warn")).toBe(true);
  expect(shortcut().textContent).toBe("Update issue");
  expect(shortcut().getAttribute("aria-description")).toBe("An edit is running.");
  await press("Update");
  expect(shortcut().textContent).toBe("Restarting…");
  expect(shortcut().getAttribute("aria-description")).toBe("Restarting Scarlet to install update…");
  expect(labels()).toEqual(["Check"]);
  expect(said()).toBe("Restarting Scarlet…");
  expect(buttons()[0]!.disabled).toBe(true);
});
