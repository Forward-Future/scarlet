// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputerUpdate } from "@scarlet/shared";
import { desktop, type UpdateStatus } from "../../lib/desktop";
import { enableUpdateStatus } from "../../lib/updateStatus";
import { UpdateButton } from "./UpdateButton";
import { UpdateSettings } from "./UpdateSettings";

const requests: { ids: string[]; offers: unknown[] }[] = [];
let disconnect = false;
let listed: ComputerUpdate[] = [];
vi.mock("../../lib/linkedDevices", () => ({
  devicesAvailable: true,
  cachedComputer: () => ({ name: "MacBook Pro", kind: "laptop" }),
  deviceCall: async (path: string, method?: string, body?: typeof requests[number]) => {
    if (path === "/updates/restart") {
      expect(method).toBe("POST");
      requests.push(body!);
      if (disconnect) return { computers: [], failures: [{ name: "Mac Studio", error: "Connection lost." }] };
      listed = listed.map(c => body!.ids.includes(c.id) ? { ...c, restarting: true } : c);
    }
    return { computers: listed };
  },
}));

const studio: ComputerUpdate = { id: "11111111-1111-4111-8111-111111111111", name: "Mac Studio", kind: "mac-studio", version: "1.4.0", ready: "1.5.0", release: true };
const mini: ComputerUpdate = { id: "22222222-2222-4222-8222-222222222222", name: "Mac mini", kind: "mac-mini", version: "1.3.0", ready: "1.4.9", release: true };
const blocked = { ...mini, blocked: "Restart Scarlet on that computer to update it." };
const offer = ({ id, ready, release }: ComputerUpdate) => ({ id, ready, release });
let root: Root, container: HTMLDivElement;
const status = vi.fn<() => Promise<UpdateStatus>>();
const trigger = () => container.querySelector<HTMLButtonElement>(".update-corner button")!;
const press = (button: HTMLButtonElement) => act(async () => { button.click(); await vi.advanceTimersByTimeAsync(0); });
const named = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const group = () => container.querySelector<HTMLButtonElement>(".computer-updates header .btn-primary")!;
const refresh = () => act(async () => {
  window.dispatchEvent(new Event("scarlet:device-change"));
  await vi.advanceTimersByTimeAsync(5000);
});
async function open(about = false) {
  await act(async () => root.render(about ? <UpdateSettings /> : <UpdateButton />));
  await refresh();
  if (!about) await press(trigger());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  requests.length = 0;
  disconnect = false;
  listed = [studio];
  status.mockResolvedValue({ ready: null, building: null, source: "release" });
  vi.spyOn(desktop, "updateStatus").mockImplementation(status);
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  vi.spyOn(desktop, "restartForUpdate").mockRejectedValue("Restart cancelled.");
  enableUpdateStatus("release");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("checks here and refreshes linked computers from one button in the heading", async () => {
  listed = [{ ...studio, ready: undefined }];
  const check = vi.spyOn(desktop, "checkForRelease").mockResolvedValue(null);
  await open();
  const button = named("Check for updates");
  expect(button.closest("header")?.querySelector("h2")?.textContent).toBe("Scarlet updates");
  expect(container.querySelector(".computer-update-row button")).toBeNull();
  listed = [studio];
  await press(button);
  expect(check).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Scarlet is up to date.");
  expect(named("Update Mac Studio")).not.toBeNull();
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
});

it("opens without installing, distinguishes this Mac, and updates only the Studio", async () => {
  await open();
  expect(trigger().textContent).toBe("Updates (1)");
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  const info = () => [...container.querySelectorAll(".computer-update-info")].map(row => [...row.children].map(el => el.textContent));
  expect(container.querySelector(".computer-update-name span")?.textContent).toBe("This computer");
  expect(info()).toEqual([[`v${__SCARLET_VERSION__}`, "No update ready"], ["v1.4.0", "v1.5.0 ready"]]);
  expect(named("Update this computer")).toBeNull();
  expect(group()).toBeNull();
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger());
  await press(trigger());
  await press(named("Update Mac Studio"));
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Restarting Scarlet…");
  expect(named("Update Mac Studio")).toBeNull();
  expect(info()[1]).toEqual(["v1.4.0", "Restarting Scarlet…"]);
  listed = [{ ...studio, version: "1.5.0", ready: undefined }];
  await refresh();
  expect(info()[1]).toEqual(["v1.5.0", "No update ready"]);
  expect(trigger().textContent).toBe("Updates");
  expect(named("Update Mac Studio")).toBeNull();
  listed = [];
  await refresh();
  expect(container.childElementCount).toBe(0);
});

it("shows idle, offline and unknown versions and only offers live updates", async () => {
  listed = [
    studio,
    { ...mini, ready: undefined, unavailable: "offline" },
    { id: "older", name: "Older Mac", release: false, unavailable: "unreported" },
    { id: "dev", name: "Desktop", version: "123456789", appVersion: "1.2.0", release: false },
  ];
  await open(true);
  expect(container.textContent).toContain("Last known v1.3.0Offline");
  expect(container.textContent).toContain("Older MacVersion unavailable");
  expect(container.textContent).toContain("Desktopv1.2.0 · Build 1234567No update ready");
  expect(named("Update Mac mini")).toBeNull();
  expect(named("Update Desktop")).toBeNull();
  expect(group()).toBeNull();
  await press(named("Update Mac Studio"));
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
});

it("lets About update just this computer or one linked computer, leaving the others alone", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.5.0", building: null });
  await open(true);
  expect([...container.querySelectorAll("button")].filter(b => b.textContent?.startsWith("Check"))).toEqual([named("Check for updates")]);
  await press(named("Update this computer"));
  expect(desktop.restartForUpdate).toHaveBeenCalledWith("1.5.0");
  expect(requests).toEqual([]);
  await press(named("Update Mac mini"));
  expect(requests).toEqual([{ ids: [mini.id], offers: [offer(mini)] }]);
  expect(desktop.restartForUpdate).toHaveBeenCalledTimes(1);
  expect(named("Update Mac Studio").disabled).toBe(false);
});

it("keeps a newer local download visible and updates all ready linked computers without restarting here", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.4.0", building: { revision: "1.5.0", done: 0.42, step: 0, stepStarted: 0, stepSeconds: 0 } });
  await open();
  expect(container.textContent).toContain("Preparing update · 42%");
  expect(named("Check for updates").disabled).toBe(true);
  expect(named("Update this computer")).toBeNull();
  expect(group().textContent).toBe("Update all");
  await press(group());
  expect(requests).toEqual([{ ids: [studio.id, mini.id], offers: [offer(studio), offer(mini)] }]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
});

it("explains a blocked computer and leaves it out of the group", async () => {
  listed = [studio, blocked];
  status.mockResolvedValue({ ready: "1.5.0", building: null });
  await open();
  expect(container.textContent).toContain(blocked.blocked);
  expect(named("Update Mac mini")).toBeNull();
  expect(group().textContent).toBe("Update all");
  await press(group());
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
});

// Last because an accepted local restart lasts until Scarlet closes.
it("checks unsaved work first and restarts here only after all selected computers accept", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.5.0", building: null });
  vi.mocked(desktop.restartForUpdate).mockResolvedValue();
  await open();
  expect(group().textContent).toBe("Update all");
  expect(container.textContent).not.toContain("Scarlet will restart");
  const dirty = (event: Event) => event.preventDefault();
  window.addEventListener("beforeunload", dirty);
  try {
    await press(group());
    expect(requests).toEqual([]);
    expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  } finally { window.removeEventListener("beforeunload", dirty); }
  disconnect = true;
  await press(group());
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  expect(container.querySelector("[role=alert]")!.textContent).toContain("Mac Studio: Connection lost.");
  disconnect = false;
  await refresh();
  await press(group());
  expect(requests.at(-1)).toEqual({ ids: [studio.id, mini.id], offers: [offer(studio), offer(mini)] });
  expect(desktop.restartForUpdate).toHaveBeenCalledWith("1.5.0");
});
