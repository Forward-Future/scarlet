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
  needsCount: 2,
  conversationRows: [
    { id: "t2", title: "Should I keep the intro music?", status: "Needs your answer", question: true, needs: true },
  ],
  needsRows: [
    { key: "r1", time: "0:04", label: "Tighten opening pause", needs: true, value: "−0.4s", thumbDataUrl: "data:image/jpeg;base64,/9j/thumb" },
  ],
  workingCount: 0,
  doneCount: 3,
  clips: [{ start: 0, end: 18.6 }],
  marks: [{ time: 4.5, need: true }],
  posterDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
};

it("shows the last remembered unified 2-column workspace greyed out and inert behind Reconnecting and Go to Projects", async () => {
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
  // Single unified Edits and conversations column beside the player — never the legacy 3-column layout.
  expect(backdrop.querySelector(".rr-rail")).not.toBeNull();
  expect(backdrop.querySelector(".rr-stage")).not.toBeNull();
  expect(backdrop.querySelector(".rr-chat")).toBeNull();
  expect(backdrop.querySelector(".rr-edits")).toBeNull();
  expect(backdrop.textContent).toContain("Should I keep the intro music?");
  expect(backdrop.textContent).toContain("Needs your answer");
  expect(backdrop.textContent).toContain("Tighten opening pause");
  expect(backdrop.textContent).toContain("−0.4s");
  expect(backdrop.textContent).not.toContain("Safe edits");
  expect(backdrop.querySelector(".rr-sec.is-heading")?.textContent).toBe("Needs review2");
  expect(backdrop.querySelector(".rr-rail-foot .rr-sec:last-child")?.textContent).toBe("Done3");
  expect(backdrop.textContent).not.toContain("That’s everything for now");
  expect(backdrop.querySelector<HTMLImageElement>(".rr-edit-row .rr-poster img")?.src).toBe("data:image/jpeg;base64,/9j/thumb");
  expect(backdrop.querySelector<HTMLImageElement>("img.rr-poster-img")?.src).toBe("data:image/jpeg;base64,/9j/4AAQ");
  expect(backdrop.querySelector(".rr-project-pill")?.textContent).toContain("Founder Interview — Episode 14");
  expect(backdrop.querySelector(".rr-version-pill")?.textContent).toContain("Main");
  expect(backdrop.querySelector(".rr-version-pill")?.textContent).toContain("16:9");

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

it("renders completed snapshots cleanly in the unified 2-column layout with fallback posters and completion state", async () => {
  const { conversationRows: _dropConv, ...base } = fullSnapshot;
  const completed: RemoteProjectSnapshot = {
    ...base,
    needsCount: 0,
    needsRows: [],
    workingCount: 0,
    doneCount: 3,
  };
  await act(async () => root.render(
    <MemoryRouter>
      <RemoteReconnectView
        deviceId={DEVICE}
        deviceName="Mac Studio"
        projectId="prj_remote"
        status="reconnecting"
        snapshot={completed}
      />
    </MemoryRouter>,
  ));

  const backdrop = host.querySelector(".remote-reconnect-backdrop")!;
  expect(backdrop.querySelector(".rr-rail")).not.toBeNull();
  expect(backdrop.querySelector(".rr-chat")).toBeNull();
  expect(backdrop.querySelector(".rr-edits")).toBeNull();
  expect(backdrop.querySelector(".rr-sec.is-heading")?.textContent).toBe("Needs review0");
  expect(backdrop.textContent).toContain("That’s everything for now");
  expect(backdrop.querySelector(".rr-rail-foot .rr-sec:last-child")?.textContent).toBe("Done3");
});

it("leaves Needs review blank while remembered work is running and keeps the empty-project line when idle", async () => {
  const { conversationRows: _dropConv, ...base } = fullSnapshot;
  for (const doneCount of [0, 3]) {
    await act(async () => root.render(
      <MemoryRouter>
        <RemoteReconnectView
          deviceId={DEVICE}
          deviceName="Mac Studio"
          projectId="prj_remote"
          status="reconnecting"
          snapshot={{ ...base, needsCount: 0, needsRows: [], workingCount: 1, doneCount }}
        />
      </MemoryRouter>,
    ));
    const backdrop = host.querySelector(".remote-reconnect-backdrop")!;
    expect(backdrop.querySelector(".rr-sec.is-heading")?.textContent).toBe("Needs review0");
    expect(backdrop.querySelector(".rr-empty, .rr-edits-end")).toBeNull();
    expect(backdrop.textContent).not.toContain("Nothing waits on you.");
    expect(backdrop.textContent).not.toContain("Edits Scarlet makes show up here.");
    expect(backdrop.textContent).not.toContain("That’s everything for now");
  }

  await act(async () => root.render(
    <MemoryRouter>
      <RemoteReconnectView
        deviceId={DEVICE}
        deviceName="Mac Studio"
        projectId="prj_remote"
        status="reconnecting"
        snapshot={{ ...base, needsCount: 0, needsRows: [], workingCount: 0, doneCount: 0 }}
      />
    </MemoryRouter>,
  ));
  expect(host.querySelector(".remote-reconnect-backdrop .rr-empty")?.textContent).toBe("Edits Scarlet makes show up here.");
});
