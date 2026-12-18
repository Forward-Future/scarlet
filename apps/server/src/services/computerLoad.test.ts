import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Ctx } from "../context.js";
import { computerCrowded, parseMacGraphics, readGraphics, Sustained, watchLoad, type LoadHost } from "./computerLoad.js";
import { editorFirst } from "./editorFirst.js";
import * as machine from "./machine.js";

it("turns on once readings have averaged high for long enough, and off once they have averaged low", () => {
  const high = new Sustained(90, 10_000, 75, 15_000);
  const turns = (readings: (number | undefined)[], from: number) => readings.map((reading, i) => high.sample(reading, from + i * 5_000));
  expect(turns([20, 95, 60, 95, 84], 0)).not.toContain(true);
  // One a little lower doesn't start the count over.
  expect(turns([97], 25_000)).toEqual([true]);
  expect(turns([80, 70, 80, 60], 30_000)).toEqual([true, true, true, false]);
  expect(turns([99, 99], 50_000)).toEqual([false, true]);
  // Nothing read is nothing used.
  expect(turns([undefined, undefined, undefined], 60_000)).toEqual([true, true, false]);
});

it("reads a Mac's graphics chip and what each program has used of it", async () => {
  const listing = `+-o AGXAcceleratorG16X  <class AGXAcceleratorG16X>
  | {
  |   "PerformanceStatistics" = {"In use system memory"=2,"Tiler Utilization %"=3,"Device Utilization %"=87,"Renderer Utilization %"=80}
  +-o AGXDeviceUserClient  <class AGXDeviceUserClient>
  |   {
  |     "AppUsage" = ({"API"="Metal","accumulatedGPUTime"=2000},{"API"="Metal","accumulatedGPUTime"=500})
  |     "IOUserClientCreator" = "pid 41, WindowServer"
  +-o AGXDeviceUserClient  <class AGXDeviceUserClient>
        "AppUsage" = ({"API"="Metal","accumulatedGPUTime"=70})
        "IOUserClientCreator" = "pid 902, ffmpeg"
  +-o AGXDeviceUserClient  <class AGXDeviceUserClient>
        "AppUsage" = ({"API"="Metal","accumulatedGPUTime"=1})
        "IOUserClientCreator" = "pid 41, WindowServer"`;
  expect(parseMacGraphics(listing)).toEqual({ busy: 87, used: new Map([[41, 2501], [902, 70]]) });
  expect(parseMacGraphics("")).toEqual({ used: new Map() });
  expect(await readGraphics(async () => { throw new Error("gone"); }, "darwin")).toEqual({});
});

it("reads the busiest NVIDIA or AMD chip elsewhere, and says nothing when no driver answers", async () => {
  const drm = mkdtempSync(join(tmpdir(), "scarlet-drm-"));
  try {
    const none = async () => { throw new Error("nvidia-smi not found"); };
    expect(await readGraphics(none, "linux", drm)).toEqual({});
    expect(await readGraphics(none, "win32", drm)).toEqual({});
    for (const [card, busy] of [["card0", "31\n"], ["card1", "64\n"]] as const) {
      mkdirSync(join(drm, card, "device"), { recursive: true });
      writeFileSync(join(drm, card, "device/gpu_busy_percent"), busy);
    }
    mkdirSync(join(drm, "card1-HDMI-A-1"));
    expect(await readGraphics(none, "linux", drm)).toEqual({ busy: 64 });
    expect(await readGraphics(async () => "12, 100, 8000\n98, 100, 8000\n", "win32", drm)).toEqual({ busy: 98 });
  } finally { rmSync(drm, { recursive: true, force: true }); }
});

let stop: AbortController, bus: EventEmitter, lines: string[], now: number;
const report = vi.fn();
/** Four cores, and nothing on them until a test says so. */
const load = { processor: 0, queued: 0, graphics: 0, used: new Map<number, number>(), background: 0, scarlet: undefined as number | undefined };
let asks: number, exporting: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  stop = new AbortController();
  bus = new EventEmitter();
  lines = [];
  now = 0;
  asks = 0;
  exporting = false;
  report.mockReset();
  Object.assign(load, { processor: 0, queued: 0, graphics: 0, used: new Map(), background: 0, scarlet: undefined });
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
});
afterEach(() => {
  stop.abort();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function watch(host: LoadHost = {}, open = true) {
  if (open) bus.on("resources.changed", () => {});
  const ctx = { shutdown: stop.signal, bus, pending: new Set(), options: {}, settings: () => ({}), log: (line: string) => lines.push(line), renders: { reportLoad: report, exporting: () => exporting } };
  watchLoad(ctx as unknown as Ctx, {
    system: "darwin", cores: 4, now: () => now, processor: () => load.processor, queued: () => load.queued,
    graphics: async () => { asks++; return { busy: load.graphics, used: new Map(load.used) }; },
    run: async () => `${load.background * 4}\n`, scarletSeconds: async () => load.scarlet, ...host,
  });
}
async function pass(seconds: number, each?: () => void) {
  for (let i = 0; i < seconds; i += 5) {
    now += 5_000;
    each?.();
    await vi.advanceTimersByTimeAsync(5_000);
  }
}
/** Background processes, and whether they have been asked to give way. */
function background(count: number) {
  vi.spyOn(editorFirst, "snapshot").mockReturnValue(Array.from({ length: count }, (_, i) => ({ pid: 500 + i, lowered: false })) as ReturnType<typeof editorFirst.snapshot>);
  return vi.spyOn(editorFirst, "giveWay").mockImplementation(() => {});
}

it("holds background work back before it warns, warns only when that wasn't enough, and clears both", async () => {
  watch();
  Object.assign(load, { processor: 99, queued: 12 });
  await pass(10);
  expect(computerCrowded()).toBe(false);
  await pass(5);
  expect(computerCrowded()).toBe(true);
  expect(report).not.toHaveBeenCalled();
  await pass(20);
  expect(report.mock.calls).toEqual([[{ processor: {} }]]);
  expect(lines.at(-1)).toBe("[lifecycle] computer_load phase=high cpu_busy=99 gpu_busy=0 background=0");
  Object.assign(load, { processor: 20, queued: 2 });
  await pass(20);
  expect(report).toHaveBeenLastCalledWith({});
  expect(report).toHaveBeenCalledTimes(2);
  expect(computerCrowded()).toBe(false);
  expect(lines.at(-1)).toMatch(/phase=normal/);
});

it("doesn't call a computer one export keeps busy overloaded, on Windows too, which can't say what waits", async () => {
  watch();
  Object.assign(load, { processor: 100, queued: 5 });
  await pass(120);
  expect(computerCrowded()).toBe(true);
  expect(report).not.toHaveBeenCalled();
  stop.abort();
  expect(computerCrowded()).toBe(false);
  stop = new AbortController();
  exporting = true;
  watch({ system: "win32" });
  await pass(60);
  expect(report).not.toHaveBeenCalled();
  exporting = false;
  await pass(5);
  expect(report).toHaveBeenCalledWith({ processor: {} });
});

it("says how much of a full processor is Scarlet's, in steps", async () => {
  watch();
  Object.assign(load, { processor: 99, queued: 12, scarlet: 100 });
  // Two and a half of four cores.
  await pass(60, () => { load.scarlet! += 2.5 * 5; });
  expect(report).toHaveBeenLastCalledWith({ processor: { scarletPercent: 65 } });
  // Its count can fall when a helper's parent goes. That is no use at all, not less than none.
  await pass(20, () => { load.scarlet = 1; });
  expect(report).toHaveBeenLastCalledWith({ processor: { scarletPercent: 0 } });
});

it("warns of a full graphics chip on its own, and drops the warning when the chip stops answering", async () => {
  let answers = true;
  watch({ graphics: async () => answers ? { busy: 99 } : {} });
  await pass(60);
  expect(report.mock.calls).toEqual([[{ graphics: true }]]);
  answers = false;
  await pass(40);
  expect(report).toHaveBeenLastCalledWith({});
});

it("has background work give way only once something else wants the computer, and until there is room", async () => {
  const giveWay = background(2);
  watch();
  Object.assign(load, { processor: 99, queued: 12, background: 90 });
  await pass(60);
  expect(giveWay).not.toHaveBeenCalledWith(true);
  load.background = 60;
  await pass(10);
  expect(giveWay).toHaveBeenLastCalledWith(true);
  // It uses less now. That alone is no reason to go back.
  load.background = 90;
  giveWay.mockClear();
  await pass(30);
  expect(giveWay).not.toHaveBeenCalled();
  load.processor = 30;
  await pass(20);
  expect(giveWay).toHaveBeenLastCalledWith(false);
});

it("tells background work's share of the graphics chip from everyone else's", async () => {
  const giveWay = background(1);
  watch();
  load.graphics = 99;
  const spend = (share: number) => () => load.used.set(500, (load.used.get(500) ?? 0) + share * 5e9);
  await pass(60, spend(0.95));
  expect(giveWay).not.toHaveBeenCalledWith(true);
  await pass(20, spend(0.3));
  expect(giveWay).toHaveBeenLastCalledWith(true);
});

it("follows the load alone where lowered work loses nothing by it", async () => {
  const giveWay = background(1);
  watch({ system: "win32" });
  Object.assign(load, { processor: 99, background: 99 });
  await pass(30);
  expect(giveWay).toHaveBeenLastCalledWith(true);
});

it("asks about the graphics chip only while someone or something needs it, and never as memory runs out", async () => {
  watch({}, false);
  await pass(60);
  expect(asks).toBe(0);
  bus.on("resources.changed", () => {});
  await pass(60);
  expect(asks).toBe(6);
  load.graphics = 99;
  await pass(60);
  expect(report).toHaveBeenLastCalledWith({ graphics: true });
  const before = asks;
  vi.mocked(machine.effectiveRenderLimits).mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  await pass(60);
  expect(asks).toBe(before);
  // What it read before that doesn't keep a warning up.
  expect(report).toHaveBeenLastCalledWith({});
});
