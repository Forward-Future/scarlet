// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { ReportProblemHost } from "../../components/shell/ReportProblem";
import { desktop } from "../../lib/desktop";
import { useProblemReport } from "../../lib/problemReportStore";
import { useInterfaceZoom } from "../../stores/interfaceZoom";
import { SimpleHeader } from "./SimpleHeader";

it("resizes the interface repeatedly in More and resets it from the percentage", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const zoom = vi.spyOn(desktop, "setInterfaceZoom").mockResolvedValue();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter>
      <SimpleHeader projectName="Interview" importing={0} importFailed={false} threadInput={undefined}
        menuSays="" toLearn={0} transcript={false} escClosesTranscript={false} setTranscript={vi.fn()} setPanel={vi.fn()}
        openLearnings={vi.fn()} exportReady={false} />
    </MemoryRouter>));
    const more = container.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
    await act(async () => more.click());
    const [minus, reset, plus] = container.querySelectorAll<HTMLButtonElement>('[aria-label="Interface zoom"] [role="menuitem"]');
    plus!.focus();
    for (let i = 0; i < 5; i++) await act(async () => plus!.click());
    expect(plus!.getAttribute("aria-disabled")).toBe("true");
    expect(reset!.textContent).toBe("140%");
    expect(document.activeElement).toBe(plus);
    await act(async () => { plus!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
    expect(document.activeElement).toBe(reset);
    await act(async () => reset!.click());
    expect(reset!.textContent).toBe("100%");
    await act(async () => minus!.click());
    expect(reset!.textContent).toBe("90%");
    expect(zoom.mock.calls).toEqual([[1.1], [1.2], [1.3], [1.4], [1], [0.9]]);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.activeElement).toBe(more);
    expect(container.querySelector('[role="menu"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useInterfaceZoom.setState(useInterfaceZoom.getInitialState());
    localStorage.removeItem("scarlet.interfaceZoom");
    document.documentElement.style.removeProperty("--interface-zoom");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["Macintosh", "⌘,", "⌘⇧B"],
  ["Windows", "Ctrl+,", "Ctrl+Shift+B"],
  ["Linux", "Ctrl+,", "Ctrl+Shift+B"],
])("shows the %s shortcuts in More and opens the report form without sending", async (platform, settingsKey, reportKey) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(platform);
  vi.spyOn(desktop, "onReportProblem").mockResolvedValue(() => {});
  const send = vi.spyOn(desktop, "sendProblemReport");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter>
      <SimpleHeader projectName="Interview" importing={0} importFailed={false} threadInput={undefined}
        menuSays="" toLearn={0} transcript={false} escClosesTranscript={false} setTranscript={vi.fn()} setPanel={vi.fn()}
        openLearnings={vi.fn()} exportReady={false} />
      <ReportProblemHost />
    </MemoryRouter>));
    const more = container.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
    await act(async () => more.click());
    const report = container.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Report a problem"]')!;
    const settings = container.querySelector('[role="menuitem"][href="/settings"]')!;
    for (const [row, key] of [[settings, settingsKey], [report, reportKey]] as const) {
      expect(row.querySelector(".menu-value")?.textContent).toBe(key);
      expect(row.getAttribute("aria-description")).toBe(key);
    }
    expect(container.querySelectorAll('[role="menuitem"] .menu-value[aria-hidden="true"]')).toHaveLength(2);
    await act(async () => { more.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    expect(document.activeElement).toBe(report);
    await act(async () => report.click());
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(container.querySelector("dialog[open] h2")?.textContent).toBe("Report a problem");
    expect(document.activeElement).toBe(container.querySelector("dialog[open] textarea"));
    expect(send).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useProblemReport.getState().hide();
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
