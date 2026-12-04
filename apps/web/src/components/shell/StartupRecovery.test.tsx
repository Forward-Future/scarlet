// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { StartupRecovery } from "./StartupRecovery";

it("opens native logs while the engine is offline and can copy an error without the native bridge", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const info = vi.spyOn(desktop, "info").mockResolvedValue({
    logDir: "/fixture/logs", configFile: "", dataDir: "", workDir: "", platform: "windows", version: "test", arch: "x64",
  });
  const open = vi.spyOn(desktop, "openPath").mockResolvedValue();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label);
  try {
    await act(async () => root.render(<StartupRecovery title="Reconnecting" detail="Engine stopped" showLogs />));
    await act(async () => button("Open logs")!.click());
    expect(open).toHaveBeenCalledWith("/fixture/logs");
    info.mockClear();
    await act(async () => root.render(<StartupRecovery title="Scarlet couldn’t start" detail="Bridge unavailable" />));
    expect(button("Open logs")).toBeUndefined();
    await act(async () => button("Copy error details")!.click());
    expect(copy).toHaveBeenCalledWith("Scarlet couldn’t start\nBridge unavailable");
    expect(info).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Error details copied.");
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("sends a report of what stopped Scarlet in one press", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  const send = vi.spyOn(desktop, "sendProblemReport").mockResolvedValue({ id: "a", reference: "AAAA-BBBB" });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StartupRecovery title="Scarlet couldn’t start" detail="Engine exited with code 1" showLogs />));
    expect([...container.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Report a problem", "Open logs", "Copy error details"]);
    const report = () => [...container.querySelectorAll("button")].find(b => b.textContent === "Report a problem")!;
    // Starting failed: the report is the main button. The screen moves the window from its top strip.
    expect(report().className).toBe("btn-primary");
    expect(container.querySelector('main > [data-tauri-drag-region="deep"]')).not.toBeNull();
    // While Scarlet is only on its way back it is a quiet one, so a routine reconnect doesn't invite a report.
    await act(async () => root.render(<StartupRecovery title="Reconnecting to Scarlet…" detail="Waiting for Scarlet to come back." showLogs waiting />));
    expect(report().className).toBe("btn-ghost");
    await act(async () => root.render(<StartupRecovery title="Scarlet couldn’t start" detail="Engine exited with code 1" showLogs />));
    await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Report a problem")!.click());
    expect(send.mock.calls[0]![0].about).toBe("Scarlet couldn’t start: Engine exited with code 1");
    expect(container.textContent).toContain("Report sent");
  } finally {
    await act(async () => root.unmount());
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("offers to switch back to the default library when a custom library drive is disconnected", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const change = vi.spyOn(desktop, "changeLibraryLocation").mockResolvedValue("/default/data");
  const reconnect = vi.spyOn(desktop, "engineStatus").mockResolvedValue({ state: "starting", url: null, error: null } as never);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <StartupRecovery title="Scarlet couldn’t start" detail="Could not prepare the Scarlet workspace: Custom library folder unavailable: /Volumes/SSD/Scarlet Library" showLogs />,
    ));
    const resetBtn = [...container.querySelectorAll("button")].find(b => b.textContent === "Use default library")!;
    expect(resetBtn.className).toBe("btn-primary");
    await act(async () => {
      resetBtn.click();
      await vi.dynamicImportSettled();
    });
    expect(change).toHaveBeenCalledWith("", "reset");
    expect(reconnect).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
