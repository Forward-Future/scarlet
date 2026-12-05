// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop, type UpdateStatus } from "../../lib/desktop";
import { enableUpdateStatus } from "../../lib/updateStatus";
import { UpdateButton } from "./UpdateButton";
import { UpdateSettings } from "./UpdateSettings";

// Both are on screen at once in Settings › About, so they're tested that way.
const first = "b".repeat(40), second = "c".repeat(40);
const building = (revision: string) => ({ revision, done: 0.42, step: 0, stepStarted: 0, stepSeconds: 0 });
let root: Root, element: HTMLDivElement;
const status = vi.fn<() => Promise<UpdateStatus>>();
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(5000); });
const corner = () => element.querySelector(".update-corner .update-button");
const buttons = () => [...element.querySelectorAll<HTMLButtonElement>(".about-updates button")];
const labels = () => buttons().map(button => button.textContent);
const said = () => element.querySelector(".about-updates [role=status]")!.textContent;
const press = (label: string) => act(async () => buttons().find(button => button.textContent === label)!.click());
async function open() {
  await act(async () => root.render(<><UpdateButton /><UpdateSettings /></>));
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
  expect(corner()).toBeNull();
  expect(labels()).toEqual(["Check for updates"]);
  status.mockResolvedValue({ ready: null, building: building(first) });
  await poll();
  expect(corner()!.textContent).toBe("Updating42%");
  expect(labels()).toEqual(["Updating 42%"]);
  expect(buttons()[0]!.disabled).toBe(true);
  expect(said()).toBe("Preparing update…");
  status.mockResolvedValue({ ready: first, building: null });
  await poll();
  expect(corner()!.textContent).toBe("Restart to update");
  expect(labels()).toEqual(["Restart to update", "Check for updates"]);
  expect(said()).toBe("Update ready");
  // A newer build takes over both while it is under way.
  status.mockResolvedValue({ ready: first, building: building(second) });
  await poll();
  expect(corner()!.textContent).toBe("Updating42%");
  expect(labels()).toEqual(["Updating 42%"]);
  expect(said()).toBe("Preparing update…");
});

it("drops what a check found once the updater has it under way, and doesn't bring it back", async () => {
  const latest = vi.spyOn(desktop, "latestUpdateRevision").mockResolvedValue(second);
  await open();
  await press("Check for updates");
  expect(said()).toBe(__SCARLET_REVISION__ ? "An update is available." : "Couldn’t identify the installed version.");
  status.mockResolvedValue({ ready: null, building: building(second) });
  await poll();
  expect(said()).toBe("Preparing update…");
  status.mockResolvedValue({ ready: second, building: null });
  await poll();
  expect(said()).toBe("Update ready");
  // Asked again, the newest build is the one that's ready.
  await press("Check for updates");
  expect(latest).toHaveBeenCalledTimes(2);
  expect(said()).toBe("Update ready");
  status.mockResolvedValue({ ready: null, building: null });
  await poll();
  expect(said()).toBe("");
});

it("checks the release manifest, not Git, when Scarlet updates from releases", async () => {
  enableUpdateStatus("release");
  const git = vi.spyOn(desktop, "latestUpdateRevision");
  const check = vi.spyOn(desktop, "checkForRelease").mockResolvedValueOnce(null).mockResolvedValue("0.2.0");
  await open();
  await press("Check for updates");
  expect(said()).toBe("Scarlet is up to date.");
  await press("Check for updates");
  expect(said()).toBe("Version 0.2.0 is available. Scarlet is getting it ready.");
  status.mockResolvedValue({ ready: null, building: building("0.2.0"), source: "release" });
  await poll();
  expect(said()).toBe("Updating to version 0.2.0.");
  status.mockResolvedValue({ ready: "0.2.0", building: null, source: "release" });
  await poll();
  expect(said()).toBe("Version 0.2.0 is ready.");
  expect(check).toHaveBeenCalledTimes(2);
  expect(git).not.toHaveBeenCalled();
});

// Last: a restart that was accepted lasts until the app closes.
it("restarts from either one, and both say so or why not", async () => {
  status.mockResolvedValue({ ready: first, building: null });
  const restart = vi.spyOn(desktop, "restartForUpdate").mockRejectedValueOnce("An edit is running.").mockReturnValue(new Promise(() => {}));
  await open();
  await press("Restart to update");
  expect(restart).toHaveBeenLastCalledWith(first);
  expect(said()).toBe("An edit is running.");
  expect(element.querySelector(".update-corner [role=alert]")!.textContent).toBe("An edit is running.");
  await press("Restart to update");
  expect(corner()!.textContent).toBe("Restarting…");
  expect(labels()).toEqual(["Restarting…"]);
  expect(buttons()[0]!.disabled).toBe(true);
});
