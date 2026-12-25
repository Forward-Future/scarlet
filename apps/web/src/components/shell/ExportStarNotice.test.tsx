// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { useUiStore } from "../../stores/ui";
import { ExportStarNotice } from "./ExportStarNotice";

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
