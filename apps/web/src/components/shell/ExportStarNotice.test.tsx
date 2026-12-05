// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { useUiStore } from "../../stores/ui";
import { ExportStarNotice } from "./ExportStarNotice";

const indexCss = readFileSync(`${import.meta.dirname}/../../index.css`, "utf8");

let root: Root;
let element: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useUiStore.setState({ exportNotice: null, exportStarNotice: "unseen" });
  element = document.createElement("div");
  document.body.appendChild(element);
  root = createRoot(element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  useUiStore.setState({ exportNotice: null, exportStarNotice: "unseen" });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("renders the emphasized completion strip with green styling tokens, badge, and action buttons", async () => {
  useUiStore.setState({
    exportNotice: { path: "/Users/me/Movies/Interview_final.mp4", format: "mp4" },
    exportStarNotice: "visible",
  });
  await act(async () => root.render(<ExportStarNotice />));

  const aside = element.querySelector('aside[aria-label="Export complete"]');
  expect(aside).not.toBeNull();
  expect(aside!.classList.contains("export-notice")).toBe(true);
  expect(aside!.querySelector(".export-notice-badge")).not.toBeNull();
  expect(aside!.querySelector(".export-notice-action")?.textContent).toBe("Show in folder");
  expect(aside!.querySelector(".export-notice-secondary")?.textContent).toContain("Star on GitHub");
  expect(aside!.querySelector(".export-notice-dismiss")).not.toBeNull();
  expect(aside!.textContent).toContain("Video exported");
  expect(aside!.textContent).toContain("Interview_final.mp4");

  // Ensure the stylesheet defines the emphasized completion-green surface rather than neutral bg-panel.
  expect(indexCss).toMatch(/\.export-notice\s*\{[^}]*--color-ok/);
  expect(indexCss).toMatch(/\.export-notice-badge\s*\{[^}]*background:\s*var\(--color-ok\)/);
  expect(indexCss).toMatch(/\.export-notice-action\s*\{[^}]*--color-ok/);
});

it("highlights action errors cleanly and clears the notice on dismiss", async () => {
  vi.spyOn(desktop, "revealPath").mockRejectedValueOnce(new Error("File was moved"));
  useUiStore.setState({
    exportNotice: { path: "/Users/me/Movies/Cut.mp4", format: "mp4" },
    exportStarNotice: "seen",
  });
  await act(async () => root.render(<ExportStarNotice />));

  const reveal = element.querySelector<HTMLButtonElement>(".export-notice-action")!;
  await act(async () => reveal.click());
  const err = element.querySelector(".export-notice-error");
  expect(err?.textContent).toBe("File was moved");

  const dismiss = element.querySelector<HTMLButtonElement>(".export-notice-dismiss")!;
  await act(async () => dismiss.click());
  expect(element.querySelector('aside[aria-label="Export complete"]')).toBeNull();
});

it("shows the remote device label instead of Show in folder when exported on another device", async () => {
  useUiStore.setState({
    exportNotice: { path: "/Users/me/Movies/Remote.mp4", format: "mp4", device: "Mac Studio" },
    exportStarNotice: "seen",
    wsStatus: "open",
  });
  await act(async () => root.render(<ExportStarNotice />));

  const aside = element.querySelector('aside[aria-label="Export complete"]');
  expect(aside).not.toBeNull();
  expect(aside!.textContent).toContain("Mac Studio");
  expect(aside!.querySelector(".export-notice-action")).toBeNull();
  const deviceLabel = aside!.querySelector(".computer-connected")!.parentElement!;
  expect(deviceLabel.firstElementChild?.textContent).toBe("Mac Studio");
  expect(deviceLabel.lastElementChild?.classList.contains("computer-connected")).toBe(true);
});
