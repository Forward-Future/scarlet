// @vitest-environment happy-dom
import type { LinkedDevicesView, UsageGroupBy, UsageResponse } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UsageSettings } from "./UsageSettings";

const device = { id: "11111111-1111-4111-8111-111111111111", name: "Studio" };
const laptop = { id: "22222222-2222-4222-8222-222222222222", name: "Laptop", online: true };
let view: LinkedDevicesView;
let localRuns: number;
let linkedRuns: number;
const read = vi.fn(async (id: string, by: UsageGroupBy): Promise<UsageResponse> => {
  const runs = id ? linkedRuns : localRuns;
  const at = runs ? new Date().toISOString() : null;
  const total = {
    runs, inputTokens: 70 * runs, outputTokens: 10 * runs, reasoningTokens: 5 * runs,
    cacheReadTokens: 15 * runs, cacheWriteTokens: 5 * runs, totalTokens: 100 * runs, firstAt: at, lastAt: at,
  };
  const key = by === "project" ? "prj_same" : by === "day" ? "2026-12-10" : by === "agent" ? "test" : null;
  return { by, total, groups: runs ? [{ key, ...total }] : [] };
});

vi.mock("../../lib/linkedDevices", () => ({
  devicesAvailable: true,
  useDeviceList: () => ({ view, peers: [], refresh: vi.fn(), error: "" }),
}));
vi.mock("../../lib/client", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/client")>(),
  clientForDevice: (id = "") => ({
    usage: (by: UsageGroupBy) => read(id, by),
    projects: async () => ({ projects: id ? [] : [{ id: "prj_same", name: "Interview" }] }),
    trash: async () => ({ projects: id ? [{ id: "prj_same", name: "Field recording" }] : [] }),
  }),
}));

let el: HTMLDivElement;
let root: Root;
const render = () => act(async () => { root.render(<UsageSettings />); });
const figure = () => el.querySelector(".usage-figure")?.getAttribute("title");
const picker = () => el.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Filter usage by computer"]');
const rows = () => [...el.querySelectorAll(".usage-row")].map(row => row.textContent);
async function select(name: string) {
  await act(async () => picker()!.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent?.includes(name));
  await act(async () => option!.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 10, 12));
  view = { state: "on", device, peers: [laptop] };
  localRuns = 2;
  linkedRuns = 3;
  read.mockClear();
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("includes the linked library even when this computer has no runs, and filters both ways", async () => {
  localRuns = 0;
  await render();
  expect(picker()?.textContent).toContain("All computers");
  expect(figure()).toBe("300 tokens");
  expect(rows()[0]).toContain("Field recording");
  await select(device.name);
  expect(figure()).toBe("0 tokens");
  expect(rows()).toHaveLength(0);
  expect(el.querySelector(".usage-bar-col")).toBeNull();
  await select(laptop.name);
  expect(figure()).toBe("300 tokens");
  expect(el.querySelector(".usage-meta")?.textContent).toContain("3 runs");
  expect(read).toHaveBeenCalledWith(laptop.id, "project");
});

it("keeps project identities separate and merges matching days and breakdowns across computers", async () => {
  await render();
  expect(figure()).toBe("500 tokens");
  expect(el.querySelector(".usage-meta")?.textContent).toContain("5 runs");
  expect(el.querySelector('[aria-label="Today: 500 tokens, 5 runs"]')).not.toBeNull();
  const [first, second] = rows();
  expect(first).toContain("Field recording");
  expect(first).toContain(laptop.name);
  expect(first).toContain("Trash");
  expect(second).toContain("Interview");
  expect(second).toContain(device.name);
  expect(second).not.toContain("Trash");
  for (const label of ["Providers", "Models"]) {
    const tab = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.includes(label));
    await act(async () => tab!.click());
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("350 input · 50 output · 100 cached · 5 runs");
  }
  await select(laptop.name);
  expect(figure()).toBe("300 tokens");
  expect(rows()[0]).toContain("210 input · 30 output · 60 cached · 3 runs");
  expect(el.querySelector('[aria-label="Today: 300 tokens, 3 runs"]')).not.toBeNull();
  await select("All computers");
  expect(figure()).toBe("500 tokens");
});

it("keeps an offline computer visible, reads it on reconnect and drops its data when unlinked", async () => {
  view.peers = [{ ...laptop, online: false, status: "offline" }];
  await render();
  expect(figure()).toBe("200 tokens");
  expect(read.mock.calls.some(([id]) => id === laptop.id)).toBe(false);
  expect(el.querySelector('[aria-label="Reconnect to Laptop"]')).not.toBeNull();
  await select(laptop.name);
  expect(figure()).toBeNull();
  expect(el.textContent).not.toContain("No runs have reported tokens yet.");
  view = { ...view, peers: [laptop] };
  await render();
  expect(figure()).toBe("300 tokens");
  view = { ...view, peers: [] };
  await render();
  expect(picker()).toBeNull();
  expect(figure()).toBe("200 tokens");
  expect(el.textContent).not.toContain("Field recording");
});

it("keeps local usage readable when a linked read fails and includes the peer again on Refresh", async () => {
  const success = read.getMockImplementation()!;
  read.mockImplementation(async (id, by) => {
    if (id === laptop.id) throw new Error("Connection lost");
    return success(id, by);
  });
  try {
    await render();
    expect(figure()).toBe("200 tokens");
    expect(el.textContent).toContain(laptop.name);
    expect(el.textContent).not.toContain("Field recording");
  } finally {
    read.mockImplementation(success);
  }
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Token usage"] .usage-refresh')!.click());
  expect(figure()).toBe("500 tokens");
  expect(el.textContent).toContain("Field recording");
});

it("ignores a late reply from before a reconnect", async () => {
  const success = read.getMockImplementation()!;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await read.withImplementation(async (id, by) => {
    const report = await success(id, by);
    if (id === laptop.id) await waiting;
    return report;
  }, async () => {
    await render();
    expect(figure()).toBe("200 tokens");
    expect(el.textContent).toContain(laptop.name);
    view = { ...view, peers: [] };
    await render();
  });
  linkedRuns = 6;
  view = { ...view, peers: [laptop] };
  await render();
  expect(figure()).toBe("800 tokens");
  await act(async () => release());
  expect(figure()).toBe("800 tokens");
});

it("counts a moved run once across every breakdown and keeps later runs on either copy", async () => {
  const success = read.getMockImplementation()!;
  await read.withImplementation(async (id, by) => {
    const report = await success(id, by);
    const entry = (key: string) => ({
      id: key, projectId: "prj_same", agent: "test", model: null, at: new Date().toISOString(),
      inputTokens: 70, outputTokens: 10, cacheReadTokens: 15, cacheWriteTokens: 5, reasoningTokens: 5,
    });
    const entries = id ? [entry("shared"), entry("first"), entry("second")] : [entry("shared"), entry("third")];
    return { ...report, entries };
  }, async () => { await render(); });
  expect(figure()).toBe("400 tokens");
  expect(el.querySelector('[aria-label="Today: 400 tokens, 4 runs"]')).not.toBeNull();
  expect(rows()).toHaveLength(2);
  expect(rows().every(row => row?.includes("2 runs"))).toBe(true);
  for (const tab of [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')].slice(1)) {
    await act(async () => tab.click());
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("280 input · 40 output · 80 cached · 4 runs");
  }
  await select(laptop.name);
  expect(figure()).toBe("200 tokens");
  await select(device.name);
  expect(figure()).toBe("200 tokens");
});

it("follows a run through repeated moves even when only the other computer knows its earlier id", async () => {
  const success = read.getMockImplementation()!;
  await read.withImplementation(async (id, by) => ({
    ...await success(id, by),
    entries: (id ? ["first", "current"] : ["second"]).map(key => ({
      id: key, projectId: "prj_same", agent: "test", model: null, at: new Date().toISOString(),
      inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    })),
    previousIds: { [id ? "second" : "current"]: id ? "first" : "second" },
  }), async () => { await render(); });
  expect(figure()).toBe("100 tokens");
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toContain("Interview");
  await select(laptop.name);
  expect(figure()).toBe("0 tokens");
});
