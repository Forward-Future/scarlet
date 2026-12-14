import { expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir, totalmem } from "node:os";
import { PassThrough } from "node:stream";
import { ServerSettings } from "@scarlet/shared";
import { autoRenderConcurrency, availableMemory, cpuBusy, effectiveRenderLimits, graphicsChips, graphicsLoad, lastingVmStat, loadText, logMachine, machineLine, mediaToolsLine, parseHwaccels, parseVmStat, parseVmStatSnapshot, renderConcurrency, settingsLine, watchMachine } from "./machine.js";

it("says what computer the engine runs on in fields the log export lets through", () => {
  expect(machineLine()).toMatch(/^os=[a-z0-9]+ os_release=[A-Za-z0-9._+-]+ arch=[a-z0-9_]+ cpu_model="[A-Za-z0-9 ()@.,+\/_#:-]+" cores=\d+ memory_gb=\d+\.\d$/);
});

it("says how much room the library's disk has, and leaves it out where the disk can't say", () => {
  expect(machineLine(tmpdir())).toMatch(/ memory_gb=\d+\.\d disk_free_gb=\d+\.\d disk_total_gb=\d+\.\d$/);
  expect(machineLine("/no/such/folder/anywhere")).toMatch(/ memory_gb=\d+\.\d$/);
});

it("says which FFmpeg runs, and the hardware decoders and encoders its build has", async () => {
  expect(parseHwaccels("Hardware acceleration methods:\r\ncuda\r\ndxva2\r\nqsv\r\nd3d11va\r\n\r\n")).toEqual(["cuda", "dxva2", "qsv", "d3d11va"]);
  // The FFmpeg on this machine: a version, and words the log export lets through.
  expect(await mediaToolsLine()).toMatch(/^ffmpeg_version=[A-Za-z0-9._+-]+ hwaccels=[a-z0-9_,]+ hw_encoders=[a-z0-9_,]+$/);
  expect(await mediaToolsLine("/no/such/ffmpeg")).toBe("ffmpeg_version=unknown hwaccels=none hw_encoders=none");
});

it("says the settings that change decoding, encoding and transcription", () => {
  const settings = ServerSettings.parse({ transcription: { provider: "whispercpp" }, render: { previewHeight: 720, concurrency: 2, concurrencyChosen: true } });
  expect(settingsLine(settings)).toBe("hwaccel=auto preview_height=720 render_concurrency=2 transcription=whispercpp local_model=whispercpp media_storage=auto check_in=balanced");
});

it("reserves headroom without raising the emergency stop threshold", () => {
  const settings = ServerSettings.parse({ transcription: {}, render: { memoryReserveGB: 16 } });
  const GB = 1024 ** 3;
  const host = { cores: 16, memory: 64 * GB, available: 12 * GB, system: "darwin" };
  expect(effectiveRenderLimits(settings, host)).toEqual({ concurrency: 2, burst: 0, lowMemory: true });
  expect(effectiveRenderLimits(settings, { ...host, available: 18 * GB }).lowMemory).toBe(false);
  expect(effectiveRenderLimits(settings, { ...host, memory: 8 * GB, available: 4 * GB }).lowMemory).toBe(false);
});

it("runs as many render jobs as the computer has room for, unless someone chose a number", () => {
  const GB = 1024 ** 3;
  // A laptop keeps the two it always had; an 18-core, 36 GB Mac runs four; a workstation stops at eight.
  expect(autoRenderConcurrency(8, 16 * GB)).toBe(2);
  expect(autoRenderConcurrency(4, 8 * GB)).toBe(2);
  expect(autoRenderConcurrency(18, 36 * GB)).toBe(4);
  expect(autoRenderConcurrency(32, 12 * GB)).toBe(3);
  expect(autoRenderConcurrency(64, 256 * GB)).toBe(8);
  // Every library saved the old default of 2 without anyone choosing it.
  const saved = ServerSettings.parse({ transcription: {}, render: { concurrency: 2 } });
  expect(renderConcurrency(saved, 4)).toBe(4);
  expect(renderConcurrency({ render: { ...saved.render, concurrency: 1, concurrencyChosen: true } }, 4)).toBe(1);
  // Memory-safe limits bound concurrency + burst by total RAM (keeping 1 burst slot on >=6 GB hosts) and throttle under low live RAM.
  expect(effectiveRenderLimits(saved, { cores: 4, memory: 4 * GB, available: 2 * GB, system: "win32" })).toEqual({ concurrency: 2, burst: 0, lowMemory: false });
  expect(effectiveRenderLimits(saved, { cores: 3, memory: 7 * GB, available: 3 * GB, system: "darwin" })).toEqual({ concurrency: 2, burst: 1, lowMemory: false });
  expect(effectiveRenderLimits(saved, { cores: 8, memory: 8 * GB, available: 4 * GB, system: "win32" })).toEqual({ concurrency: 2, burst: 1, lowMemory: false });
  expect(effectiveRenderLimits(saved, { cores: 16, memory: 16 * GB, available: 8 * GB, system: "win32" })).toEqual({ concurrency: 4, burst: 1, lowMemory: false });
  expect(effectiveRenderLimits(saved, { cores: 18, memory: 36 * GB, available: 12 * GB, system: "darwin" })).toEqual({ concurrency: 4, burst: 2, lowMemory: false });
  expect(effectiveRenderLimits(saved, { cores: 32, memory: 96 * GB, available: 48 * GB, system: "darwin" })).toEqual({ concurrency: 8, burst: 2, lowMemory: false });
  expect(effectiveRenderLimits(saved, { cores: 32, memory: 96 * GB, available: 6 * GB, system: "darwin" })).toEqual({ concurrency: 2, burst: 0, lowMemory: true });
  expect(effectiveRenderLimits(saved, { cores: 32, memory: 96 * GB, available: 2 * GB, system: "darwin" })).toEqual({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  expect(effectiveRenderLimits(saved, { cores: 32, memory: 96 * GB, available: 24 * GB, compressorRatio: 0.4, system: "darwin" })).toEqual({ concurrency: 2, burst: 0, lowMemory: true });
  expect(effectiveRenderLimits(saved, { cores: 32, memory: 96 * GB, available: 24 * GB, compressorRatio: 0.48, system: "darwin" })).toEqual({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  expect(effectiveRenderLimits(saved, { cores: 18, memory: 36 * GB, available: 1.5 * GB, system: "darwin" })).toEqual({ concurrency: 2, burst: 0, lowMemory: true });
  expect(effectiveRenderLimits(saved, { cores: 16, memory: 32 * GB, available: 1.2 * GB, system: "linux" })).toEqual({ concurrency: 2, burst: 0, lowMemory: true });
  const chosen = { render: { ...saved.render, concurrency: 6, concurrencyChosen: true } };
  const laptop = { cores: 8, memory: 16 * GB, system: "darwin" };
  expect(effectiveRenderLimits(chosen, { ...laptop, available: 0.8 * GB })).toEqual({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
  expect(effectiveRenderLimits(chosen, { ...laptop, available: 1.8 * GB })).toEqual({ concurrency: 2, burst: 0, lowMemory: true });
  expect(effectiveRenderLimits(chosen, { ...laptop, available: 8 * GB })).toEqual({ concurrency: 6, burst: 0, lowMemory: false });
  // Choosing one worker doesn't turn ordinary low memory into an emergency.
  expect(effectiveRenderLimits({ render: { ...chosen.render, concurrency: 1 } }, { ...laptop, available: 1.8 * GB }))
    .toEqual({ concurrency: 1, burst: 0, lowMemory: true });
  // Modern macOS vm_stat: dirty anonymous pages in `Pages inactive` must not be counted as free memory.
  const saturatedMac = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free: 32768.",
    "Pages active: 1500000.",
    "Pages inactive: 1000000.",
    "Pages speculative: 4096.",
    "Pages wired down: 524288.",
    "Pages purgeable: 8192.",
    "File-backed pages: 32768.",
    "Anonymous pages: 2471328.",
    "Pages occupied by compressor: 3211264.",
  ].join("\n");
  const snap = parseVmStatSnapshot(saturatedMac, 96 * GB);
  expect(snap?.available).toBe((32768 + 32768 + 8192) * 16384);
  expect(snap?.compressorBytes).toBe(3211264 * 16384);
  expect(parseVmStat(saturatedMac, 96 * GB)).toBe((32768 + 32768 + 8192) * 16384);
  // Minimal vm_stat without File-backed/Anonymous excludes `Pages inactive`.
  expect(parseVmStat("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.\nPages active: 500.\nPages inactive: 200.\nPages speculative: 50.\nPages purgeable: 25.\n")).toBe(175 * 16384);
  expect(parseVmStat("unrecognized")).toBeUndefined();
});

it("holds recovered work for the first Mac reading, then keeps checking even if vm_stat fails", async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  const GB = 1024 ** 3;
  const settings = ServerSettings.parse({ transcription: {}, render: { concurrency: 4, concurrencyChosen: true } });
  const limits = () => effectiveRenderLimits(settings, { system: "darwin", memory: 16 * GB });
  const run = vi.fn<() => Promise<string>>()
    .mockRejectedValueOnce(new Error("vm_stat failed"))
    .mockResolvedValueOnce("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 32768.")
    .mockResolvedValueOnce("unreadable")
    .mockRejectedValueOnce(new Error("vm_stat failed"))
    .mockRejectedValueOnce(new Error("vm_stat failed"));
  const notify = vi.fn();
  try {
    expect(limits().lowMemory).toBe(false);
    watchMachine(shutdown.signal, notify, { system: "darwin", run, fallback: () => 8 * GB });
    expect(limits()).toMatchObject({ criticalMemory: true, concurrency: 1, burst: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).toHaveBeenCalledOnce();
    expect(limits()).toEqual({ concurrency: 4, burst: 0, lowMemory: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(limits().criticalMemory).toBe(true);
    expect(availableMemory("darwin")).toBe(GB / 2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(limits().criticalMemory).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(notify).toHaveBeenCalledTimes(4);
    expect(limits().criticalMemory).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(limits().lowMemory).toBe(false);
  } finally {
    shutdown.abort();
    vi.useRealTimers();
  }
  expect(availableMemory("darwin")).toBeUndefined();
});

it("holds new work after a stall, including when an earlier Mac probe finally returns", async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  const settings = ServerSettings.parse({ transcription: {}, render: {} });
  const limits = () => effectiveRenderLimits(settings, { system: "darwin", memory: 16 * 1024 ** 3 });
  const healthy = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 524288.";
  const delayed = Promise.withResolvers<string>();
  const run = vi.fn(async () => healthy).mockResolvedValueOnce(healthy).mockReturnValueOnce(delayed.promise);
  const notify = vi.fn(limits);
  try {
    await watchMachine(shutdown.signal, notify, { system: "darwin", run });
    expect(limits().lowMemory).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    // The engine was blocked. Admission can run before the first timer has had a chance to fire.
    vi.setSystemTime(Date.now() + 57_000);
    expect(limits()).toMatchObject({ criticalMemory: true, concurrency: 1, burst: 0 });
    delayed.resolve(healthy);
    await vi.advanceTimersByTimeAsync(0);
    expect(notify.mock.results.at(-1)?.value.criticalMemory).toBe(true);
    expect(availableMemory("darwin")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(notify.mock.results.at(-1)?.value.lowMemory).toBe(false);
    expect(limits().lowMemory).toBe(false);
  } finally {
    shutdown.abort();
    vi.useRealTimers();
  }
});

it("alerts running work while a Mac probe is still pending, without piling up more probes", async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  const delayed = Promise.withResolvers<string>();
  const healthy = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 524288.";
  const run = vi.fn(() => delayed.promise).mockResolvedValueOnce(healthy);
  const readings: (number | undefined)[] = [];
  try {
    await watchMachine(shutdown.signal, () => readings.push(availableMemory("darwin")), { system: "darwin", run });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(readings).toEqual([8 * 1024 ** 3, undefined]);
  } finally {
    shutdown.abort();
    delayed.resolve(healthy);
    vi.useRealTimers();
  }
});

it("times out a stuck Mac probe soon enough to use a fresh fallback and retry", async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  const run = vi.fn((_file: string, _args: string[], _signal?: AbortSignal, timeout = 15_000) =>
    new Promise<string>((_, reject) => setTimeout(() => reject(new Error("timed out")), timeout)));
  try {
    watchMachine(shutdown.signal, undefined, { system: "darwin", run, fallback: () => 8 * 1024 ** 3 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(availableMemory("darwin")).toBe(8 * 1024 ** 3);
    expect(run.mock.calls.length).toBeGreaterThan(1);
  } finally {
    shutdown.abort();
    vi.useRealTimers();
  }
});

it("treats a Mac probe that ran out of memory as pressure despite a generous OS estimate", async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  const settings = ServerSettings.parse({ transcription: {}, render: {} });
  const limits = () => effectiveRenderLimits(settings, { system: "darwin", memory: 16 * 1024 ** 3 });
  const run = vi.fn(async () => "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 524288.")
    .mockRejectedValueOnce(Object.assign(new Error("out of memory"), { code: "ENOMEM" }));
  try {
    await watchMachine(shutdown.signal, undefined, { system: "darwin", run, fallback: () => 8 * 1024 ** 3 });
    expect(limits().criticalMemory).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(limits().lowMemory).toBe(false);
  } finally {
    shutdown.abort();
    vi.useRealTimers();
  }
});

it("does not let a Mac reading from a stopped engine wake its queue or change the next engine's limits", async () => {
  const stopped = new AbortController(), current = new AbortController();
  const notify = vi.fn();
  const old = Promise.withResolvers<string>();
  const stats = (pages: number) => `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${pages}.`;
  try {
    const first = watchMachine(stopped.signal, notify, { system: "darwin", run: () => old.promise });
    stopped.abort();
    const awake = vi.fn();
    await watchMachine(current.signal, awake, { system: "darwin", run: async () => stats(524288) });
    expect(awake).toHaveBeenCalledOnce();
    old.resolve(stats(1));
    await first;
    expect(notify).not.toHaveBeenCalled();
    expect(availableMemory("darwin")).toBe(8 * 1024 ** 3);
  } finally {
    current.abort();
  }
});

it("asks one lasting vm_stat over and over, and never answers with what it printed before the question", async () => {
  const heading = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n" +
    "    free   active   specul inactive throttle    wired  prgable   faults file-backed anonymous cmprssed cmprssor swapouts\n";
  const report = (free: number) => `  ${free}   963415    38734   921207        0  2074824       12   12753M      711410    98304K  7757490  2236898   148 \n`;
  const vmStat = () => Object.assign(new EventEmitter(), { stdout: Object.assign(new PassThrough(), { unref: vi.fn() }), unref: vi.fn(), kill: vi.fn() });
  const started: ReturnType<typeof vmStat>[] = [];
  const ask = lastingVmStat((() => started[started.push(vmStat()) - 1]) as unknown as Parameters<typeof lastingVmStat>[0]);
  const available = async (reading: Promise<string>) => parseVmStatSnapshot(await reading)?.available;

  const first = ask("/usr/bin/vm_stat", []);
  started[0]!.stdout.write(heading + report(100).slice(0, 40));
  started[0]!.stdout.write(report(100).slice(40));
  expect(await first).toBe("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.\nPages speculative: 38734.\nPages purgeable: 12.\n" +
    "Pages wired down: 2074824.\nFile-backed pages: 711410.\nAnonymous pages: 98304000.\nPages occupied by compressor: 2236898.");
  // The engine was held while three reports came. It asks first and only then reads what was waiting.
  const second = ask("/usr/bin/vm_stat", []);
  started[0]!.stdout.write(report(200) + report(300) + report(400));
  await new Promise(resolve => setTimeout(resolve, 20));
  started[0]!.stdout.write(heading + report(500));
  expect(await available(second)).toBe((500 + 711410 + 12) * 16384);
  // It was held again, past the time for an answer. The report that came meanwhile is read before giving up on it.
  const held = ask("/usr/bin/vm_stat", [], undefined, 20);
  setTimeout(() => started[0]!.stdout.write(report(550)), 20);
  expect(await available(held)).toBe((550 + 711410 + 12) * 16384);
  expect(started).toHaveLength(1);

  // One that stops, or says nothing in time, is replaced at the next question.
  const third = ask("/usr/bin/vm_stat", []);
  started[0]!.emit("exit", 1);
  await expect(third).rejects.toThrow("vm_stat stopped");
  await expect(ask("/usr/bin/vm_stat", [], undefined, 20)).rejects.toThrow("no reading");
  expect(started[1]!.kill).toHaveBeenCalled();
  const fifth = ask("/usr/bin/vm_stat", []);
  started[1]!.stdout.write(heading + report(600));
  started[2]!.stdout.write(heading + report(700));
  expect(await available(fifth)).toBe((700 + 711410 + 12) * 16384);
});

it("keeps the lasting vm_stat when the engine is held in the very turn it asks", async () => {
  const heading = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n" +
    "    free   active   specul inactive throttle    wired  prgable   faults file-backed anonymous cmprssed cmprssor swapouts\n";
  const report = (free: number) => `  ${free}   963415    38734   921207        0  2074824       12   12753M      711410    98304K  7757490  2236898   148 \n`;
  const vmStat = () => Object.assign(new EventEmitter(), { stdout: Object.assign(new PassThrough(), { unref: vi.fn() }), unref: vi.fn(), kill: vi.fn() });
  const started: ReturnType<typeof vmStat>[] = [];
  const ask = lastingVmStat((() => started[started.push(vmStat()) - 1]) as unknown as Parameters<typeof lastingVmStat>[0]);
  const first = ask("/usr/bin/vm_stat", []);
  started[0]!.stdout.write(heading + report(100));
  await first;
  const held = ask("/usr/bin/vm_stat", [], undefined, 50);
  // Other work due in the same turn takes longer than the time for an answer.
  for (const until = Date.now() + 120; Date.now() < until;);
  setTimeout(() => started[0]!.stdout.write(report(200)), 10);
  expect(parseVmStatSnapshot(await held)?.available).toBe((200 + 711410 + 12) * 16384);
  expect(started).toHaveLength(1);
});

it("says so when the lasting vm_stat can't start for want of memory", async () => {
  const ask = lastingVmStat(() => { throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" }); });
  await expect(ask("/usr/bin/vm_stat", [])).rejects.toMatchObject({ code: "ENOMEM" });
});

it.runIf(process.platform === "darwin")("reads the same memory from the lasting vm_stat as from a single one, and stops it with the engine", async () => {
  const shutdown = new AbortController();
  let stopped: Promise<unknown> | undefined;
  const ask = lastingVmStat((file, signal) => {
    const child = spawn(file, ["1"], { signal, stdio: ["ignore", "pipe", "ignore"] });
    stopped = new Promise(resolve => child.once("exit", resolve));
    return child;
  });
  const total = totalmem();
  const lasting = parseVmStatSnapshot(await ask("/usr/bin/vm_stat", [], shutdown.signal), total)!;
  const single = parseVmStatSnapshot(execFileSync("/usr/bin/vm_stat", { encoding: "utf8" }), total)!;
  expect(Math.abs(lasting.available - single.available)).toBeLessThan(total / 8);
  expect(Math.abs(lasting.compressorBytes! - single.compressorBytes!)).toBeLessThan(total / 8);
  shutdown.abort();
  await stopped;
});

it("reads how busy the cores were between two readings", () => {
  expect(cpuBusy({ busy: 100, total: 1000 }, { busy: 197, total: 1100 })).toBe(97);
  expect(cpuBusy({ busy: 100, total: 1000 }, { busy: 100, total: 1100 })).toBe(0);
  // No time between the readings says nothing.
  expect(cpuBusy({ busy: 100, total: 1000 }, { busy: 100, total: 1000 })).toBeUndefined();
  expect(loadText(97, 1.2 * 1024 ** 3)).toBe("cpu_busy=97 free_gb=1.2");
  expect(loadText(undefined, 8 * 1024 ** 3)).toBe("free_gb=8.0");
});

it("names the graphics chips as each system lists them, and none where it can't", async () => {
  const windows = vi.fn(async () => "NVIDIA GeForce RTX 4070|32.0.15.6094\r\nIntel(R) UHD Graphics 770|31.0.101.5186\r\n");
  expect(await graphicsChips(windows, "win32")).toEqual([
    { name: "NVIDIA GeForce RTX 4070", driver: "32.0.15.6094" }, { name: "Intel(R) UHD Graphics 770", driver: "31.0.101.5186" }]);
  expect(windows).toHaveBeenCalledWith("powershell.exe", expect.arrayContaining(["-NoProfile"]));
  expect(await graphicsChips(async () => JSON.stringify({ SPDisplaysDataType: [{ sppci_model: "Apple M5 Max" }] }), "darwin")).toEqual([{ name: "Apple M5 Max" }]);
  expect(await graphicsChips(async () => "NVIDIA RTX A4000, 550.120\n", "linux")).toEqual([{ name: "NVIDIA RTX A4000", driver: "550.120" }]);
  expect(await graphicsChips(async () => { throw new Error("not found"); }, "linux")).toEqual([]);
});

it("reads how busy an NVIDIA chip is and how much of its memory is in use, and nothing without NVIDIA's tool", async () => {
  expect(await graphicsLoad(async () => "98, 7782, 8192\n3, 512, 24564\n")).toEqual([
    "gpu=0 busy=98 used_gb=7.6 total_gb=8.0", "gpu=1 busy=3 used_gb=0.5 total_gb=24.0"]);
  expect(await graphicsLoad(async () => "[N/A], [N/A], [N/A]\n")).toEqual([]);
  expect(await graphicsLoad(async () => { throw Object.assign(new Error("spawn nvidia-smi ENOENT"), { code: "ENOENT" }); })).toEqual([]);
});

it("logs the computer when the engine is ready, and each graphics chip once the system has named it", async () => {
  const lines: string[] = [];
  logMachine(line => lines.push(line), undefined, async () => [{ name: 'NVIDIA GeForce RTX 4070 "Ti"', driver: "32.0.15.6094" }, { name: "Intel(R) UHD Graphics 770" }],
    { tools: async () => "ffmpeg_version=9.0.2 hwaccels=cuda hw_encoders=h264_nvenc" });
  await vi.waitFor(() => expect(lines).toHaveLength(4));
  expect(lines[0]).toMatch(/^\[lifecycle\] machine os=/);
  // A quote in a name would end the field early, so it is left out.
  expect(lines.slice(1).sort()).toEqual([
    '[lifecycle] graphics_chip chip="Intel(R) UHD Graphics 770"',
    '[lifecycle] graphics_chip chip="NVIDIA GeForce RTX 4070 Ti" driver=32.0.15.6094',
    "[lifecycle] media_tools ffmpeg_version=9.0.2 hwaccels=cuda hw_encoders=h264_nvenc",
  ]);
  // An engine that stopped before the system answered says no more.
  const stopped = new AbortController(), late: string[] = [];
  stopped.abort();
  logMachine(line => late.push(line), stopped.signal, async () => [{ name: "Apple M5 Max" }], { tools: async () => "ffmpeg_version=9.0.2" });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(late).toHaveLength(1);
});
