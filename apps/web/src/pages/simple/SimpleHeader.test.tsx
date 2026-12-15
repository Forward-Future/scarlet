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

it.runIf(process.platform === "darwin")("keeps the headings along the window's top level with the Mac window buttons at every interface size", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter>
      <SimpleHeader projectName="Interview" importing={0} importFailed={false} threadInput={undefined}
        menuSays="" toLearn={0} transcript={false} escClosesTranscript={false} setTranscript={vi.fn()} setPanel={vi.fn()}
        openLearnings={vi.fn()} exportReady={false} />
    </MemoryRouter>));
    const { execFileSync } = await import("node:child_process");
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const styles = await Promise.all([
      import("../../index.css?inline"), import("../../studio.css?inline"), import("../../simple.css?inline"),
      import("./simpleWorkspace.css?inline"), import("./pictureFirstSidebar.css?inline"),
      import("../../components/shell/project-tabs.css?inline"), import("../../components/shell/remote-reconnect.css?inline"),
    ]);
    // With Reduce Motion on, as GitHub's Macs have it, a change counts as a transition that a page with no window never finishes.
    const html = `<!doctype html><html data-title-bar="overlay"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
      <style>${styles.map(s => s.default).join("\n")} *, ::before, ::after { transition: none !important; } body { margin: 0; }
        .simple-rail { width: 520px; height: 300px; } .top { position: absolute; inset: 0 0 auto; }</style>
      <div data-workspace><aside class="simple-rail">${container.innerHTML}<div class="learn-panel"></div></aside></div>
      <nav class="project-tabs top"><div class="project-tab">Interview</div></nav>
      <aside class="studio-drawer top"><div class="drawer-head flex items-center"><button class="btn-icon"></button></div></aside>
      <div class="rr-stage-topbar top"><span class="rr-topbar-center">Interview</span></div>`;
    const config = JSON.parse(readFileSync(join(import.meta.dirname, "../../../../desktop/src-tauri/tauri.conf.json"), "utf8"));
    // macOS 26 centres the buttons 2pt above this setting. The last one ends at 78pt.
    const level = config.app.windows[0].trafficLightPosition.y - 2;
    // The buttons stay put while the page zooms, so compare in the window's points.
    const measure = `[0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4].map(zoom => {
      document.documentElement.style.setProperty("--interface-zoom", zoom);
      const at = selector => document.querySelector(selector).getBoundingClientRect();
      const offLevel = [".simple-back", ".simple-more", ".project-tab", ".drawer-head button", ".rr-topbar-center"]
        .filter(selector => Math.abs((at(selector).top + at(selector).height / 2) * zoom - ${level}) >= 1);
      return { offLevel, arrowLeft: Math.round(at(".simple-back").left * zoom), tabClearsEdge: at(".project-tab").top * zoom >= 4,
        panelGap: Math.round(at(".learn-panel").top - at(".simple-header").bottom) };
    })`;
    const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "../../../test/measureLayout.swift")], {
      input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 60_000,
    });
    expect(JSON.parse(output)).toEqual(Array(8).fill({ offLevel: [], arrowLeft: 86, tabClearsEdge: true, panelGap: 10 }));
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
}, 65_000);
