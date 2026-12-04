// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ComputerUpdate } from "@scarlet/shared";
import { desktop } from "../../lib/desktop";
import { enableUpdateStatus } from "../../lib/updateStatus";

const calls: { path: string; method?: string; body?: unknown }[] = [];
let simulateDisconnect = false;
let listed: ComputerUpdate[] = [];
vi.mock("../../lib/linkedDevices", () => ({
  devicesAvailable: true,
  deviceCall: async (path: string, method?: string, body?: unknown) => {
    calls.push({ path, method, body });
    if (path === "/updates/restart" && simulateDisconnect) return {
      computers: [], failures: [{ name: "Mac Studio", error: "Connection lost." }],
    };
    if (path === "/updates/restart") listed = listed.map(computer => ({ ...computer, restarting: true }));
    return { computers: listed };
  },
}));

const { UpdateButton } = await import("./UpdateButton");

const studio: ComputerUpdate = { id: "11111111-1111-4111-8111-111111111111", name: "Mac Studio", kind: "mac-studio", ready: "1.5.0", release: true };
const offer = ({ id, ready, release }: ComputerUpdate) => ({ id, ready, release });
const laptop: ComputerUpdate = { id: "22222222-2222-4222-8222-222222222222", name: "MacBook Pro", kind: "laptop", ready: "1.5.0", release: true };

it("names a computer only someone there can update", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: "1.5.0", building: null, source: "release" });
  listed = [studio, { ...laptop, name: "Edit bay", blocked: "Ubuntu asks for your password there to install it. Restart Scarlet on that computer to update it." }];
  const container = document.createElement("div");
  const root = createRoot(container);
  enableUpdateStatus("release");
  try {
    await act(async () => { root.render(<UpdateButton />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector("button")!.textContent).toBe("Update both computers");
    expect(container.querySelector("[role=tooltip]")!.textContent)
      .toContain("Edit bay: Ubuntu asks for your password there to install it. Restart Scarlet on that computer to update it.");
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
  }
});

// Last: the restart it ends with belongs to the app and can only start once.
it("updates the editor's other computers from here, alone or with this one", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const status = vi.spyOn(desktop, "updateStatus").mockResolvedValue({ ready: null, building: null, source: "release" });
  const restart = vi.spyOn(desktop, "restartForUpdate").mockResolvedValue();
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = () => container.querySelector("button");
  const tip = () => [...container.querySelector("[role=tooltip]")!.firstElementChild!.children].map(line => line.textContent);
  enableUpdateStatus("release");
  try {
    // Nothing ready anywhere: no control.
    listed = [];
    await act(async () => { root.render(<UpdateButton />); await vi.advanceTimersByTimeAsync(5000); });
    expect(container.childElementCount).toBe(0);

    listed = [{ ...studio, name: "Edit bay", blocked: "Restart Scarlet on that computer to update it." }];
    await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); await vi.advanceTimersByTimeAsync(0); });
    expect(container.querySelector("[role=status]")!.textContent).toBe("Update available on Edit bay");
    expect(tip()).toContain("Edit bay: Restart Scarlet on that computer to update it.");

    // Only the studio has one ready: the button is for it, and pressing it asks only the studio.
    listed = [studio];
    await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); await vi.advanceTimersByTimeAsync(0); });
    expect(button()!.textContent).toBe("Update Mac Studio");
    expect(tip()[0]).toBe("Mac Studio has version 1.5.0 ready");
    expect(tip()).toContain("Updating restarts Scarlet on Mac Studio, and each opens again by itself. An edit Scarlet is working on there picks up where it left off.");
    await act(async () => { button()!.click(); await vi.advanceTimersByTimeAsync(0); });
    expect(calls.at(-1)).toEqual({ path: "/updates/restart", method: "POST", body: { ids: [studio.id], offers: [offer(studio)] } });
    expect(restart).not.toHaveBeenCalled();
    // While it restarts the control says so, and it goes once the studio is back on the new version.
    expect(container.querySelector("[role=status]")!.textContent).toBe("Updating Mac Studio…");
    listed = [];
    await act(async () => vi.advanceTimersByTimeAsync(4000).then(() => undefined));
    expect(container.childElementCount).toBe(0);

    // This computer and both others have it ready: one press restarts them all, the others first.
    listed = [studio, laptop];
    status.mockResolvedValue({ ready: "1.5.0", building: null, source: "release" });
    await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); await vi.advanceTimersByTimeAsync(5000); });
    expect(button()!.textContent).toBe("Update all computers");
    const dirty = (event: Event) => event.preventDefault();
    window.addEventListener("beforeunload", dirty);
    try {
      const attempts = calls.filter(call => call.path === "/updates/restart").length;
      await act(async () => { button()!.click(); await vi.advanceTimersByTimeAsync(0); });
      expect(calls.filter(call => call.path === "/updates/restart")).toHaveLength(attempts);
      expect(restart).not.toHaveBeenCalled();
    } finally { window.removeEventListener("beforeunload", dirty); }

    simulateDisconnect = true;
    await act(async () => { button()!.click(); await vi.advanceTimersByTimeAsync(0); });
    expect(restart).not.toHaveBeenCalled();
    expect(container.querySelector("[role=alert]")!.textContent).toContain("Mac Studio: Connection lost.");
    simulateDisconnect = false;
    await act(async () => { window.dispatchEvent(new Event("scarlet:device-change")); await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { button()!.click(); await vi.advanceTimersByTimeAsync(0); });
    expect(calls.at(-1)).toEqual({ path: "/updates/restart", method: "POST", body: { ids: [studio.id, laptop.id], offers: [offer(studio), offer(laptop)] } });
    expect(restart).toHaveBeenCalledWith("1.5.0");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
