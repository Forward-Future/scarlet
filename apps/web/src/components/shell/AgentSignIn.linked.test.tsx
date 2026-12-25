// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentAvailability, ComputerProviderUpdates, ProviderUpdateStartResult } from "@scarlet/shared";
import { desktop } from "../../lib/desktop";

let peers: ComputerProviderUpdates[] = [];
let onStart: ((body: { provider: string; targetVersion?: string }) => { computers: ComputerProviderUpdates[]; results: ProviderUpdateStartResult[] }) | null = null;
const calls: { path: string; method: string; body?: unknown }[] = [];

vi.mock("../../lib/linkedDevices", () => ({
  devicesAvailable: true,
  deviceCall: async (path: string, method = "GET", body?: unknown) => {
    calls.push({ path, method, body });
    if (path === "/provider-updates" || path === "/provider-updates?fresh=1") {
      return { computers: peers };
    }
    if (path === "/provider-updates/start") {
      if (!onStart) return { computers: peers, results: [] };
      const reply = onStart(body as { provider: string; targetVersion?: string });
      peers = reply.computers;
      return reply;
    }
    throw new Error(`unexpected deviceCall: ${method} ${path}`);
  },
}));

const { resetOtherComputersProviderUpdatesForTest } = await import("../../lib/otherComputersProviderUpdates");
const { AgentUpdate, UpdateAllProviders } = await import("./AgentSignIn");

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  peers = [];
  onStart = null;
  calls.length = 0;
  resetOtherComputersProviderUpdatesForTest();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  resetOtherComputersProviderUpdatesForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

it("updates locally and across linked computers, waiting until the linked computer finishes", async () => {
  const studioId = "11111111-1111-4111-8111-111111111111";
  const requestId = "22222222-2222-4222-8222-222222222222";
  peers = [{
    id: studioId,
    name: "Mac Studio",
    providers: { claude: { installed: true, version: "2.0.0", latestVersion: "2.1.0", updatable: true } },
  }];
  onStart = () => ({
    computers: [{
      id: studioId,
      name: "Mac Studio",
      providers: { claude: { installed: true, version: "2.0.0", updatable: true, updating: true, requestId } },
    }],
    results: [{ id: studioId, name: "Mac Studio", status: "started", requestId }],
  });
  let finishLocal!: (version: string) => void;
  const localUpdate = vi.spyOn(desktop, "agentUpdate").mockImplementation(() => new Promise(resolve => { finishLocal = resolve; }));

  const claude: AgentAvailability = { id: "claude", installed: true, loggedIn: true, version: "2.0.0", latestVersion: "2.1.0" };
  await act(async () => root.render(<AgentUpdate agent={claude} />));
  await flush();
  expect(container.textContent).toContain("Version 2.1.0 is available · also on Mac Studio");

  await act(async () => button("Update")!.click());
  await flush();
  expect(localUpdate).toHaveBeenCalledWith("claude");
  expect(calls.some(c => c.path === "/provider-updates/start" && c.method === "POST")).toBe(true);
  expect(container.textContent).toContain("Updating Claude Code…");

  // Once this computer finishes, the row keeps showing the linked computer until it completes.
  await act(async () => { finishLocal("2.1.0"); });
  await act(async () => root.render(<AgentUpdate agent={{ ...claude, version: "2.1.0", latestVersion: undefined }} />));
  await flush();
  expect(container.textContent).toContain("Updating on Mac Studio…");

  peers = [{
    id: studioId,
    name: "Mac Studio",
    providers: { claude: { installed: true, version: "2.1.0", updatable: true, requestId, outcome: "updated" } },
  }];
  await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
  await flush();
  expect(container.textContent).toContain("Updated to 2.1.0 on 2 computers");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("offers an update available only on a linked computer and includes it in Update all", async () => {
  const studioId = "11111111-1111-4111-8111-111111111111";
  const requestId = "33333333-3333-4333-8333-333333333333";
  peers = [{
    id: studioId,
    name: "Mac Studio",
    providers: { codex: { installed: true, version: "0.171.0", latestVersion: "0.174.0", updatable: true } },
  }];
  const agents: AgentAvailability[] = [
    { id: "claude", installed: true, version: "2.0.0", latestVersion: "2.1.0" },
    // Not installed on this computer at all, only on Mac Studio.
    { id: "codex", installed: false },
  ];
  await act(async () => root.render(<><UpdateAllProviders agents={agents} /><AgentUpdate agent={agents[1]!} /></>));
  await flush();
  expect(button("Update all")).toBeDefined();
  expect(container.textContent).toContain("Version 0.174.0 is available on Mac Studio");

  onStart = () => ({
    computers: [{
      id: studioId,
      name: "Mac Studio",
      providers: { codex: { installed: true, version: "0.174.0", updatable: true, requestId, outcome: "updated" } },
    }],
    results: [{ id: studioId, name: "Mac Studio", status: "started", requestId }],
  });
  const localUpdate = vi.spyOn(desktop, "agentUpdate");
  await act(async () => button("Update")!.click());
  await flush();
  expect(localUpdate).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Updated on Mac Studio");
});

it("reports offline or busy linked computers alongside a local update", async () => {
  const studioId = "11111111-1111-4111-8111-111111111111";
  onStart = () => ({
    computers: [{ id: studioId, name: "Mac Studio", unavailable: "offline", providers: {} }],
    results: [{ id: studioId, name: "Mac Studio", status: "offline", error: "Offline." }],
  });
  vi.spyOn(desktop, "agentUpdate").mockResolvedValue("1.2.0");
  const gemini: AgentAvailability = { id: "gemini", installed: true, version: "1.1.0", latestVersion: "1.2.0" };
  await act(async () => root.render(<AgentUpdate agent={gemini} />));
  await flush();
  await act(async () => button("Update")!.click());
  await act(async () => root.render(<AgentUpdate agent={{ ...gemini, version: "1.2.0", latestVersion: undefined }} />));
  await flush();
  expect(container.textContent).toContain("Updated to 1.2.0");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Mac Studio: Offline.");
});

it("keeps waiting while the link to a computer is checked again, and stops once it is offline", async () => {
  const studioId = "11111111-1111-4111-8111-111111111111";
  const requestId = "44444444-4444-4444-8444-444444444444";
  const computer = (state: Partial<ComputerProviderUpdates>): ComputerProviderUpdates[] => [{ id: studioId, name: "Mac Studio", providers: {}, ...state }];
  const updating = computer({ providers: { codex: { installed: true, version: "0.171.0", updatable: true, updating: true, requestId } } });
  peers = computer({ providers: { codex: { installed: true, version: "0.171.0", latestVersion: "0.174.0", updatable: true } } });
  onStart = () => ({ computers: updating, results: [{ id: studioId, name: "Mac Studio", status: "started", requestId }] });
  const poll = async (next: ComputerProviderUpdates[]) => {
    peers = next;
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); });
    await flush();
  };
  const alert = () => container.querySelector('[role="alert"]')?.textContent;
  await act(async () => root.render(<AgentUpdate agent={{ id: "codex", installed: false }} />));
  await flush();
  const start = async () => { await act(async () => button("Update")!.click()); await flush(); };

  // One missed keepalive there reads as reconnecting for a poll, with the update still running.
  await start();
  await poll(computer({ unavailable: "reconnecting" }));
  expect(alert()).toBeUndefined();
  await poll(updating);
  await poll(computer({ providers: { codex: { installed: true, version: "0.174.0", updatable: true, requestId, outcome: "updated" } } }));
  expect(container.textContent).toContain("Updated on Mac Studio");
  expect(alert()).toBeUndefined();

  // A link that never comes back still ends the wait, and one that is offline ends it at once.
  await poll(computer({ providers: { codex: { installed: true, version: "0.171.0", latestVersion: "0.174.0", updatable: true } } }));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  await start();
  for (let i = 0; i < 3; i++) await poll(computer({ unavailable: "reconnecting" }));
  expect(alert()).toBe("Mac Studio: Lost connection before the update finished.");
  await poll(computer({ providers: { codex: { installed: true, version: "0.171.0", latestVersion: "0.174.0", updatable: true } } }));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  await start();
  await poll(computer({ unavailable: "offline" }));
  expect(alert()).toBe("Mac Studio: Went offline before the update finished.");
});
