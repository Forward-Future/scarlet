// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { onDeviceRefresh } from "./deviceRefresh";

const news = () => window.dispatchEvent(new CustomEvent("scarlet:device-change", { detail: "devices.updated" }));
const asked = () => window.dispatchEvent(new Event("scarlet:device-change"));
const tick = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

/** Reads that end when told to. */
function reads() {
  const out: (() => void)[] = [], reasons: boolean[] = [];
  const stop = onDeviceRefresh(automatic => { reasons.push(automatic); return new Promise<void>(resolve => out.push(resolve)); });
  stops.push(stop);
  return { reasons, stop, end: async (i: number) => { out[i]!(); await tick(); } };
}
const stops: (() => void)[] = [];
afterEach(() => { stops.splice(0).forEach(stop => stop()); vi.useRealTimers(); });

it("reads once more for all the news that came during a read, not once for each", async () => {
  const { reasons, end } = reads();
  for (let i = 0; i < 230; i++) { news(); await tick(); }
  expect(reasons).toHaveLength(1);
  await end(0);
  expect(reasons).toHaveLength(2);
  await end(1);
  expect(reasons).toHaveLength(2);
  news();
  await tick();
  expect(reasons).toHaveLength(3);
});

it("keeps each list's reads apart: one computer that doesn't answer never holds another's back", async () => {
  const slow = reads(), quick = reads();
  news(); await tick();
  await quick.end(0);
  news(); await tick();
  expect([slow.reasons.length, quick.reasons.length]).toEqual([1, 2]);
});

it("reads at once when the editor asks, and doesn't repeat it for the news before", async () => {
  const { reasons, end } = reads();
  news(); await tick();
  news(); await tick();
  asked(); await tick();
  expect(reasons).toEqual([true, false]);
  await end(0);
  await end(1);
  expect(reasons).toEqual([true, false]);
});

it("reads again after one that failed or never answered, and never once it is stopped", async () => {
  vi.useFakeTimers();
  let fail = true;
  const refresh = vi.fn(() => fail ? Promise.reject(new Error("offline")) : new Promise(() => {}));
  const rejected = vi.fn();
  process.on("unhandledRejection", rejected);
  const stop = onDeviceRefresh(refresh);
  try {
    news(); await tick();
    fail = false;
    news(); await tick();
    expect(refresh).toHaveBeenCalledTimes(2);
    news(); await vi.advanceTimersByTimeAsync(14_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    news(); await tick();
    stop();
    news(); await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(rejected).not.toHaveBeenCalled();
  } finally { process.off("unhandledRejection", rejected); stop(); }
});
