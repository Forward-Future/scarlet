// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { RemoteProjectSnapshot } from "../../lib/remoteSnapshot";
import { useUiStore } from "../../stores/ui";
import { RemoteReconnectView } from "./RemoteReconnectView";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const initialUi = useUiStore.getState();

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useUiStore.setState(initialUi, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const fullSnapshot: RemoteProjectSnapshot = {
  version: 1,
  savedAt: Date.now(),
  deviceId: DEVICE,
  deviceName: "Mac Studio",
  projectId: "prj_remote",
  projectName: "Founder Interview — Episode 14",
  aspect: "16:9",
  width: 1280,
  height: 720,
  duration: 18.6,
  playhead: 4.5,
  hasMedia: true,
  full: true,
  turns: [
    { id: "t1", prompt: "Tighten the opening pauses", reply: "Trimmed two hesitant pauses.", replyPill: "2 edits" },
  ],
  needsCount: 2,
  needsRows: [
    { key: "r1", time: "0:04", label: "Tighten opening pause", needs: true },
  ],
  safeCount: 1,
  workingCount: 0,
  doneCount: 2,
  clips: [{ start: 0, end: 18.6 }],
  marks: [{ time: 4.5, need: true }],
  posterDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
};

it("shows the last remembered workspace greyed out and inert behind Reconnecting and Go to Projects", async () => {
  const goToProjects = vi.fn();
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  await act(async () => root.render(
    <MemoryRouter>
      <RemoteReconnectView
        deviceId={DEVICE}
        deviceName="Mac Studio"
        projectId="prj_remote"
        status="connecting"
        snapshot={fullSnapshot}
        onGoToProjects={goToProjects}
      />
    </MemoryRouter>,
  ));

  expect(host.querySelector('.remote-reconnect-drag[data-tauri-drag-region="deep"]')).not.toBeNull();
  const backdrop = host.querySelector(".remote-reconnect-backdrop")!;
  expect(backdrop.getAttribute("aria-hidden")).toBe("true");
  expect(backdrop.hasAttribute("inert")).toBe(true);
  expect(backdrop.textContent).toContain("Tighten the opening pauses");
  expect(backdrop.textContent).toContain("Trimmed two hesitant pauses.");
  expect(backdrop.textContent).toContain("Tighten opening pause");
  expect(backdrop.textContent).not.toContain("Safe edits");
  expect(backdrop.querySelector(".rr-edits-foot .rr-sec:last-child")?.textContent).toBe("Done3");
  await act(async () => useUiStore.getState().setAlphaFeatures({ unifiedReview: false }));
  expect(backdrop.textContent).toContain("Safe edits (1)");
  expect(backdrop.querySelector(".rr-edits-foot .rr-sec:last-child")?.textContent).toBe("Done2");
  expect(backdrop.textContent).not.toContain("That’s everything for now");
  expect(backdrop.querySelector<HTMLImageElement>("img.rr-poster")?.src).toBe("data:image/jpeg;base64,/9j/4AAQ");

  // The card waits a moment: a project that opens in its own time never shows it.
  expect(host.querySelector(".remote-reconnect-card")).toBeNull();
  await act(async () => { vi.advanceTimersByTime(2500); });
  const card = host.querySelector(".remote-reconnect-card")!;
  expect(card.querySelector("h1")?.textContent).toBe("Reconnecting to Mac Studio…");
  expect(card.textContent).toContain("Founder Interview — Episode 14");
  expect(card.querySelector(".remote-reconnect-detail")).toBeNull();
  expect(card.querySelector(".remote-reconnect-spin")).not.toBeNull();

  const projectsLink = card.querySelector<HTMLAnchorElement>('a[href="/"]')!;
  expect(projectsLink.textContent).toBe("Go to Projects");
  await act(async () => projectsLink.click());
  expect(goToProjects).toHaveBeenCalledOnce();
});

it("shows offline status with Try now and Go to Projects, and sign-in or settings links when needed", async () => {
  const tryNow = vi.fn();
  const signIn = vi.fn();
  await act(async () => root.render(
    <MemoryRouter>
      <RemoteReconnectView
        deviceId={DEVICE}
        deviceName="Mac Studio"
        projectId="prj_remote"
        status="offline"
        snapshot={null}
        feedback="Still offline"
        onTryNow={tryNow}
        onSignIn={signIn}
      />
    </MemoryRouter>,
  ));
  expect(host.querySelector(".remote-reconnect-title")?.textContent).toBe("Reconnecting to Mac Studio…");
  expect(host.querySelector(".remote-reconnect-detail")?.textContent).toContain("Mac Studio appears offline");
  expect(host.querySelector(".remote-reconnect-feedback")?.textContent).toBe("Still offline");
  const retryBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "Try now")!;
  await act(async () => retryBtn.click());
  expect(tryNow).toHaveBeenCalledOnce();

  await act(async () => root.render(
    <MemoryRouter>
      <RemoteReconnectView
        deviceId={DEVICE}
        deviceName="Mac Studio"
        projectId="prj_remote"
        status="signingIn"
        snapshot={null}
        onSignIn={signIn}
      />
    </MemoryRouter>,
  ));
  expect(host.querySelector(".remote-reconnect-title")?.textContent).toBe("Sign in to reach Mac Studio");
  const signInBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "Sign in")!;
  await act(async () => signInBtn.click());
  expect(signIn).toHaveBeenCalledOnce();

  await act(async () => root.render(
    <MemoryRouter>
      <RemoteReconnectView
        deviceId={DEVICE}
        deviceName="Mac Studio"
        projectId="prj_remote"
        status="off"
        snapshot={null}
      />
    </MemoryRouter>,
  ));
  expect(host.querySelector(".remote-reconnect-title")?.textContent).toBe("Computer linking is off");
  expect(host.querySelector('a[href="/settings"]')?.textContent).toBe("Settings");
  expect(host.querySelector('a[href="/"]')?.textContent).toBe("Go to Projects");
});
