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

const studio: ComputerUpdate = { id: "11111111-1111-4111-8111-111111111111", name: "Mac Studio", kind: "mac-studio", ready: "1.5.0", release: true };
const mini: ComputerUpdate = { id: "22222222-2222-4222-8222-222222222222", name: "Mac mini", kind: "mac-mini", ready: "1.4.9", release: true };
const blocked = { ...mini, blocked: "Restart Scarlet on that computer to update it." };
const offer = ({ id, ready, release }: ComputerUpdate) => ({ id, ready, release });
let root: Root, container: HTMLDivElement;
const status = vi.fn<() => Promise<UpdateStatus>>();
const trigger = () => container.querySelector<HTMLButtonElement>(".update-corner button")!;
const press = (button: HTMLButtonElement) => act(async () => { button.click(); await vi.advanceTimersByTimeAsync(0); });
const named = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const group = () => container.querySelector<HTMLButtonElement>(".computer-updates > button")!;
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
  status.mockResolvedValue({ ready: null, building: null });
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

it("opens without installing, distinguishes this Mac, and updates only the Studio", async () => {
  await open();
  expect(trigger().textContent).toBe("Linked computer updates");
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  expect(container.textContent).toContain("MacBook Pro · This computerNo update ready");
  expect(named("Update this computer")).toBeNull();
  expect(group()).toBeNull();
  const check = vi.spyOn(desktop, "checkForRelease").mockResolvedValue(null);
  await press(named("Check this computer for updates"));
  expect(check).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Scarlet is up to date.");
  expect(requests).toEqual([]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger());
  await press(trigger());
  await press(named("Update Mac Studio"));
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
  expect(desktop.restartForUpdate).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Restarting Scarlet…");
  expect(named("Update Mac Studio")).toBeNull();
  listed = [];
  await refresh();
  expect(container.childElementCount).toBe(0);
});

it("lets About update just this computer or one linked computer, leaving the others alone", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.5.0", building: null });
  await open(true);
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
  expect(named("Update this computer")).toBeNull();
  expect(group().textContent).toBe("Update both linked computers");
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
  expect(group().textContent).toBe("Update both computers");
  await press(group());
  expect(requests).toEqual([{ ids: [studio.id], offers: [offer(studio)] }]);
});

// Last because an accepted local restart lasts until Scarlet closes.
it("checks unsaved work first and restarts here only after all selected computers accept", async () => {
  listed = [studio, mini];
  status.mockResolvedValue({ ready: "1.5.0", building: null });
  vi.mocked(desktop.restartForUpdate).mockResolvedValue();
  await open();
  expect(group().textContent).toBe("Update all 3 computers");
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
