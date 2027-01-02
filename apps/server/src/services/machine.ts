/**
 * What computer the engine runs on and how busy it is, for the log.
 *
 * On 2026-11-29 an editor's log showed four dictations of 46 to 62 s among nine of 2 to 5 s, and frames that took
 * 14 to 24 s beside them. The log said which requests were slow, and nothing about the computer: not its processor,
 * its memory or its graphics chip, and not whether it was the processor or the graphics chip that had no room. So the
 * engine says what it runs on when it starts, and how busy the computer was beside each request that was slow.
 */
import { execFile, spawn } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import type { Socket } from "node:net";
import { arch, availableParallelism, cpus, freemem, platform, release, totalmem } from "node:os";
import { ffmpegEncoders, ffmpegVersion, resolveFfmpeg, runCapture } from "@scarlet/render";
import { selectedLocalModel, type LocalTranscriptionModel, type ServerSettings } from "@scarlet/shared";

/**
 * Every line here is `event key=value …` with the keys the log export lets through (`support_field` in
 * apps/desktop/src-tauri/src/logs/sanitize.rs): a sentence would stay in the editor's own log and never reach a report.
 */
const GB = 1024 ** 3;
const gigabytes = (bytes: number) => (bytes / GB).toFixed(1);
/** A part's name as a quoted value: the letters, digits and marks hardware names are made of, and no quote of its own. */
const named = (name: string) => `"${name.replace(/[^A-Za-z0-9 ()@.,+/_#:-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 96)}"`;

/**
 * The computer in one line: system, processor, cores and memory, and with `dataDir` the free and whole space of the
 * disk the library is on (imports, preview copies and renders all write there).
 */
export function machineLine(dataDir?: string): string {
  const cores = cpus();
  let disk = "";
  if (dataDir) {
    try {
      const fs = statfsSync(dataDir);
      disk = ` disk_free_gb=${gigabytes(Number(fs.bavail) * Number(fs.bsize))} disk_total_gb=${gigabytes(Number(fs.blocks) * Number(fs.bsize))}`;
    } catch { /* A disk that can't say leaves the fields out. */ }
  }
  return `os=${platform()} os_release=${release().replace(/[^A-Za-z0-9._+-]+/g, "-")} arch=${arch()} cpu_model=${named(cores[0]?.model || "unknown")} cores=${cores.length} memory_gb=${gigabytes(totalmem())}${disk}`;
}

/** The hardware decoders `ffmpeg -hwaccels` lists, one word to a line under its heading. */
export function parseHwaccels(text: string): string[] {
  return lines(text).filter(line => /^[a-z0-9_]{2,24}$/.test(line));
}

/**
 * The FFmpeg the engine runs, in one line: its version, the hardware decoders and the hardware video encoders its build
 * has. `ffmpeg_version=9.0.2 hwaccels=cuda,d3d11va,qsv hw_encoders=h264_nvenc,hevc_nvenc`. A build lists what it was
 * made with, not what this computer's chips can do: the lines a decode or an encode leaves say that.
 */
export async function mediaToolsLine(bin = resolveFfmpeg()): Promise<string> {
  const [version, accels, encoders] = await Promise.all([
    ffmpegVersion(bin).catch(() => ""),
    runCapture(bin, ["-hide_banner", "-hwaccels"]).then(result => parseHwaccels(result.stdout.toString("utf8"))).catch(() => []),
    ffmpegEncoders(bin).catch(() => new Set<string>()),
  ]);
  const number = (/version\s+n?(\d+(?:\.\d+)+)/.exec(version) ?? /version\s+([A-Za-z0-9._+-]{1,48})/.exec(version))?.[1] ?? "unknown";
  const hardware = [...encoders].filter(name => /^(h264|hevc|av1)_(nvenc|qsv|amf|videotoolbox|mf|vaapi)$/.test(name)).sort();
  return `ffmpeg_version=${number} hwaccels=${accels.join(",") || "none"} hw_encoders=${hardware.join(",") || "none"}`;
}

/**
 * The settings that change how the engine draws, decodes, encodes and transcribes, as log fields: logged when the engine is
 * ready and again when one of them changes, so a slow stretch can be read against what was chosen at the time.
 */
export function settingsLine(settings: Pick<ServerSettings, "render" | "transcription" | "mediaStorage" | "checkIn">, localModel: LocalTranscriptionModel = selectedLocalModel(settings.transcription)): string {
  const { render, transcription } = settings;
  return `render_engine=${render.engine} hwaccel=${render.hwaccel} preview_height=${render.previewHeight} render_concurrency=${renderConcurrency(settings)} ` +
    `transcription=${transcription.provider} local_model=${localModel} media_storage=${settings.mediaStorage} check_in=${settings.checkIn}`;
}

/**
 * How many render jobs the engine runs side by side on this computer, and how many encoders a whole-video cache runs at
 * once. Every library saved the old default of 2, whatever it ran on, and on 2026-12-05 an 18-core, 36 GB Mac sat
 * mostly idle while the editor waited on sections: two jobs at once, and a running one killed for each more urgent one
 * (600 times that day). So unless someone chose a number (`concurrencyChosen`, set when one is saved), the computer
 * sets it: one job for every four cores (each 4K decode keeps about that many busy) and every 4 GB of memory, from 2
 * to 8. Windows, Linux and macOS alike.
 */
export function autoRenderConcurrency(cores = availableParallelism(), memory = totalmem()): number {
  return Math.max(2, Math.min(8, Math.floor(cores / 4), Math.floor(memory / (4 * GB))));
}

export function renderConcurrency(settings: Pick<ServerSettings, "render">, auto = autoRenderConcurrency()): number {
  return Math.max(1, settings.render.concurrencyChosen ? settings.render.concurrency : auto);
}

export interface VmStatMemory {
  /** Immediately usable memory without compressing or swapping dirty app pages, in bytes. */
  available: number;
  /** Bytes currently occupied by the macOS memory compressor, when reported. */
  compressorBytes?: number;
}

/**
 * Parse macOS `vm_stat` into immediately usable memory and compressor occupancy.
 *
 * On macOS `Pages active + Pages inactive + Pages speculative === File-backed pages + Anonymous pages`, so
 * `Pages inactive` includes dirty anonymous app memory that cannot be reclaimed without compressing or swapping.
 * Count only free + clean file-backed + purgeable pages, capped by `totalBytes - (wired + compressor + non-purgeable anonymous)`
 * when host memory is known.
 */
export function parseVmStatSnapshot(text: string, totalBytes?: number): VmStatMemory | undefined {
  const pageMatch = /page size of (\d+) bytes/i.exec(text);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 0;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return undefined;
  const read = (label: string) => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?`, "m").exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const free = read("Pages free");
  const speculative = read("Pages speculative");
  const purgeable = read("Pages purgeable");
  const fileBacked = read("File-backed pages");
  const anonymous = read("Anonymous pages");
  const wired = read("Pages wired down");
  const compressor = read("Pages occupied by compressor");
  if (free === undefined && speculative === undefined && purgeable === undefined && fileBacked === undefined && anonymous === undefined) {
    return undefined;
  }
  const compressorBytes = compressor !== undefined ? compressor * pageSize : undefined;
  // Modern macOS `vm_stat` reports `File-backed pages` (which already includes speculative file cache) and `Anonymous pages`.
  if (fileBacked !== undefined || anonymous !== undefined || wired !== undefined || compressor !== undefined) {
    const reclaimable = ((free ?? 0) + (fileBacked ?? 0) + (purgeable ?? 0)) * pageSize;
    if (totalBytes !== undefined && (anonymous !== undefined || wired !== undefined || compressor !== undefined)) {
      const nonReclaimable = ((wired ?? 0) + (compressor ?? 0) + Math.max(0, (anonymous ?? 0) - (purgeable ?? 0))) * pageSize;
      const byTotal = Math.max(0, totalBytes - nonReclaimable);
      return { available: fileBacked !== undefined ? Math.min(reclaimable, byTotal) : byTotal, compressorBytes };
    }
    if (fileBacked !== undefined) return { available: reclaimable, compressorBytes };
  }
  // Minimal synthetic output without file-backed/anonymous breakdown: never count `Pages inactive`, which may be dirty anonymous memory.
  return { available: ((free ?? 0) + (speculative ?? 0) + (purgeable ?? 0)) * pageSize, compressorBytes };
}

/**
 * Parse macOS `vm_stat` into immediately usable memory in bytes without counting dirty inactive app memory.
 */
export function parseVmStat(text: string, totalBytes?: number): number | undefined {
  return parseVmStatSnapshot(text, totalBytes)?.available;
}

/**
 * Memory immediately usable without heavy swapping: `/proc/meminfo` `MemAvailable` on Linux, cached `vm_stat`
 * free + clean file-backed + purgeable pages on macOS (when `watchMachine` is running), and `os.freemem()` on Windows.
 */
export function availableMemory(system: string = platform(), fallback: () => number = freemem): number | undefined {
  if (system === "linux") {
    try {
      const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
      if (m) return Number(m[1]) * 1024;
    } catch { /* Fall back to os.freemem(). */ }
  }
  if (system === "darwin") return currentMacReading(recent?.sampledAt) ? recent?.available : undefined;
  return fallback();
}

export interface RenderLimits {
  concurrency: number;
  burst: number;
  lowMemory: boolean;
  /** A one-worker preference alone says nothing about memory pressure. */
  criticalMemory?: boolean;
}

/**
 * A chosen limit is a ceiling, with no burst slots. Back off even below that ceiling when memory runs short,
 * without changing the saved preference. Automatic limits can also borrow slots for an urgent seek.
 */
export function effectiveRenderLimits(
  settings: Pick<ServerSettings, "render">,
  host: { cores?: number; memory?: number; available?: number; compressorRatio?: number; system?: string } = {},
): RenderLimits {
  const system = host.system ?? platform();
  const memory = host.memory ?? totalmem();
  const base = renderConcurrency(settings, autoRenderConcurrency(host.cores, memory));
  const available = host.available !== undefined ? host.available : availableMemory(system);
  const compressorRatio = host.compressorRatio !== undefined ? host.compressorRatio : (system === "darwin" ? recent?.compressorRatio : undefined);
  // Scale the headroom floor with host RAM (2 GB on 8-20 GB hosts, up to 8 GB on 96 GB workstations).
  const floor = memory >= 8 * GB ? Math.min(8 * GB, Math.max(2 * GB, Math.round(memory * 0.1))) : 1 * GB;
  // Even a smaller laptop needs room for the operating system alongside a single decoder.
  const criticalFloor = Math.max(memory >= 8 * GB ? GB : GB / 2, Math.round(floor * 0.35));
  // Queue recovery and background work until the Mac's first reading, and again after a stall until a fresh
  // reading arrives. With no watch running there is no such wake-up to wait for.
  const awaitingMac = system === "darwin" && recent !== undefined && available === undefined;
  const criticalMemory = awaitingMac || (available !== undefined && available < criticalFloor) || (compressorRatio !== undefined && compressorRatio >= 0.45);
  const lowMemory = criticalMemory || (available !== undefined && available < floor) || (compressorRatio !== undefined && compressorRatio >= 0.35);
  const concurrency = criticalMemory ? 1 : lowMemory ? Math.min(base, 2) : base;
  const memoryCap = Math.max(concurrency, Math.floor(memory / (3 * GB)), memory >= 6 * GB ? concurrency + 1 : concurrency);
  const wantedBurst = Math.min(2, Math.max(1, Math.ceil(concurrency / 2)));
  const burst = lowMemory || settings.render.concurrencyChosen ? 0 : Math.max(0, Math.min(wantedBurst, memoryCap - concurrency));
  return { concurrency, burst, lowMemory, ...(criticalMemory && { criticalMemory }) };
}

/** Aggregate counters only. The engine footprint is resident memory, excluding
 * independent encoder and decoder processes. Never substitute stale Mac data. */
export function engineMemoryLine(limits: RenderLimits, running: number, waiting: number) {
  const free = availableMemory();
  const phase = free === undefined ? "unknown" : limits.criticalMemory ? "critical" : limits.lowMemory ? "low" : "normal";
  return `[lifecycle] engine_memory phase=${phase} used_gb=${gigabytes(process.memoryUsage.rss())}` +
    (free === undefined ? "" : ` free_gb=${gigabytes(free)}`) +
    ` running=${running} waiting=${waiting} render_concurrency=${limits.concurrency}`;
}

/** Time every core has spent at work and in all, since the computer started. */
export type CpuTicks = { busy: number; total: number };

export function cpuTicks(): CpuTicks {
  let busy = 0, total = 0;
  for (const core of cpus()) {
    const { user, nice, sys, idle, irq } = core.times;
    const all = user + nice + sys + idle + irq;
    total += all;
    busy += all - idle;
  }
  return { busy, total };
}

/** The share of all cores at work between two readings, 0 to 100. Undefined when no time passed between them. */
export function cpuBusy(from: CpuTicks, to: CpuTicks = cpuTicks()): number | undefined {
  const total = to.total - from.total;
  return total > 0 ? Math.round(100 * Math.max(0, Math.min(1, (to.busy - from.busy) / total))) : undefined;
}

/** How busy the computer is, as fields for a log line: `cpu_busy=97 free_gb=1.2`. */
export function loadText(busy: number | undefined, free = freemem()): string {
  return `${busy === undefined ? "" : `cpu_busy=${busy} `}free_gb=${gigabytes(free)}`;
}

const RECENT_MS = 5_000;
const DARWIN_MEM_MS = 2_000;
// Allow two missed polls. Check on admission too, since requests may run before the timer after a stall.
function currentMacReading(start: number | undefined): boolean {
  if (start === undefined) return false;
  const age = Date.now() - start;
  return age >= 0 && age < 3 * DARWIN_MEM_MS;
}

type Reading = { ticks: CpuTicks; busy?: number; sampledAt?: number; available?: number; compressorRatio?: number };
let recent: Reading | undefined;

/**
 * Keep a reading of the last few seconds, so a line about something that just ended slowly can say how busy the
 * computer was meanwhile without each request reading the cores itself. On macOS, also samples `vm_stat` in the
 * background so `availableMemory()` and compressor pressure stay current without blocking the event loop.
 */
export function watchMachine(shutdown: AbortSignal, onMemorySample?: () => void,
  { system = platform(), run = lastingVmStat(), fallback = freemem }: { system?: string; run?: Exec; fallback?: () => number } = {}) {
  if (shutdown.aborted) return;
  const reading: Reading = { ticks: cpuTicks() };
  recent = reading;
  let sampling = false;
  let guardFallbackSince: number | undefined;
  const hostMemory = totalmem();
  const sampleDarwinMem = () => {
    if (system !== "darwin" || shutdown.aborted) return;
    // An outstanding probe can outlive our last usable reading. Tell running work to yield, even then.
    if (reading.available !== undefined && !currentMacReading(reading.sampledAt)) {
      reading.available = undefined;
      onMemorySample?.();
    }
    if (sampling) return;
    sampling = true;
    const started = Date.now();
    // Time out before the reading expires, or a broken vm_stat could keep even fresh fallback checks on hold.
    const probe = run("/usr/bin/vm_stat", [], shutdown, DARWIN_MEM_MS);
    return probe.catch((error: NodeJS.ErrnoException) => error?.code === "ENOMEM" ? null : "").then(out => {
      sampling = false;
      if (shutdown.aborted) return;
      // A result collected before the engine stalled can arrive long afterwards. Neither that result nor a
      // failure to allocate memory for the probe is evidence that the Mac has room to start work.
      const snap = out === null ? undefined : parseVmStatSnapshot(out, hostMemory);
      if (out === null || !currentMacReading(started)) {
        reading.available = undefined;
        guardFallbackSince = Date.now();
      } else if (!snap && currentMacReading(guardFallbackSince)) {
        // The OS fallback can count dirty inactive pages. Keep a recent compressor warning through transient
        // failures, but let a persistently unavailable vm_stat fall back without stranding the queue.
        if (reading.available !== undefined) reading.available = Math.min(reading.available, fallback());
      } else {
        reading.available = snap?.available ?? fallback();
        reading.compressorRatio = snap?.compressorBytes !== undefined && hostMemory > 0 ? snap.compressorBytes / hostMemory : undefined;
        if (snap) guardFallbackSince = started;
      }
      reading.sampledAt = started;
      recent = reading;
      onMemorySample?.();
    });
  };
  const first = sampleDarwinMem();
  const timer = setInterval(() => {
    const ticks = cpuTicks();
    reading.busy = cpuBusy(reading.ticks, ticks);
    reading.ticks = ticks;
    if (system !== "darwin") onMemorySample?.();
  }, RECENT_MS);
  timer.unref();
  const memTimer = system === "darwin" ? setInterval(sampleDarwinMem, DARWIN_MEM_MS) : undefined;
  memTimer?.unref();
  shutdown.addEventListener("abort", () => {
    clearInterval(timer);
    if (memTimer) clearInterval(memTimer);
    if (recent === reading) recent = undefined;
  }, { once: true });
  return first;
}

export function recentCpuBusy(): number | undefined { return recent?.busy; }

/** The computer over the last few seconds: `cpu_busy=97 free_gb=1.2`. Without the watch, just its available memory. */
export function recentLoad(): string {
  return loadText(recent?.busy, availableMemory() ?? freemem());
}

type Exec = (file: string, args: string[], signal?: AbortSignal, timeout?: number) => Promise<string>;

const exec: Exec = (file, args, signal, timeout = 15_000) => new Promise((resolve, reject) =>
  execFile(file, args, { signal, timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout)));

/** What a running `vm_stat` calls the counts that a single one spells out. */
const VM_STAT_COLUMNS = { "Pages free": "free", "Pages speculative": "specul", "Pages purgeable": "prgable", "Pages wired down": "wired",
  "File-backed pages": "file-backed", "Anonymous pages": "anonymous", "Pages occupied by compressor": "cmprssor" };

/**
 * One `vm_stat` that reports every second, asked like a new one each time and answering in its words. Starting a new
 * one every two seconds held the engine each time: for 6 ms on a busy Mac, and up to 400 ms on one short of memory.
 */
export function lastingVmStat(start = (file: string, signal?: AbortSignal) =>
  spawn(file, ["1"], { signal, stdio: ["ignore", "pipe", "ignore"] })): Exec {
  let stop: ((error: Error) => void) | undefined;
  let question: { listening: boolean; resolve(reading: string): void; reject(error: Error): void } | undefined;
  const open = (file: string, signal?: AbortSignal) => {
    const child = start(file, signal);
    let title = "", columns: string[] = [], rest = "";
    const end = (error: Error) => {
      if (stop !== end) return;
      stop = undefined;
      child.kill();
      question?.reject(error);
    };
    stop = end;
    child.on("error", end).on("exit", () => end(new Error("vm_stat stopped"))).unref();
    (child.stdout as Socket).unref();
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      const printed = (rest + text).split("\n");
      rest = printed.pop()!;
      let counts: string[] | undefined;
      for (const line of printed) {
        if (line.includes("page size of")) title = line;
        else if (/^\s*\d/.test(line)) counts = line.trim().split(/\s+/);
        else columns = line.trim().split(/\s+/);
      }
      if (!counts || !question?.listening || stop !== end) return;
      const count = (column: string) => counts[columns.indexOf(column)]?.replace("K", "000");
      question.resolve([title, ...Object.entries(VM_STAT_COLUMNS).map(([name, column]) => `${name}: ${count(column)}.`)].join("\n"));
      question = undefined;
    });
  };
  return (file, _args, signal, timeout = 15_000) => {
    let late: NodeJS.Timeout | undefined;
    return new Promise<string>((resolve, reject) => {
      const asked = question = { listening: !stop, resolve, reject };
      // A stall can use up the time for an answer, with the answer waiting to be read.
      const wait = () => { late = setTimeout(() => setImmediate(() => { if (question === asked) stop?.(new Error("vm_stat gave no reading")); }), timeout); };
      // After a stall, reports from before this was asked are still waiting to be read. They have been once this turn ends,
      // which is when the time for an answer starts: the rest of the turn can be a stall as well.
      if (stop) setImmediate(() => { asked.listening = true; if (question === asked && stop) wait(); });
      else { open(file, signal); wait(); }
    }).finally(() => clearTimeout(late));
  };
}

const lines = (text: string) => text.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);

/** A graphics chip as the system names it, with its driver's version where the system gives one. */
export type GraphicsChip = { name: string; driver?: string };

/**
 * The graphics chips by name, asked of the system once when the engine starts. Empty where the system can't say:
 * the engine works the same, the log just doesn't name them.
 */
export async function graphicsChips(run: Exec = exec, system: string = platform()): Promise<GraphicsChip[]> {
  const listed = (text: string, separator: string) => lines(text).map(line => {
    const [name = "", driver = ""] = line.split(separator).map(part => part.trim());
    return { name, ...(/^[A-Za-z0-9._+-]{1,48}$/.test(driver) && { driver }) };
  }).filter(chip => chip.name);
  try {
    if (system === "win32") {
      return listed(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + '|' + $_.DriverVersion }"]), "|");
    }
    if (system === "darwin") {
      const report = JSON.parse(await run("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"])) as { SPDisplaysDataType?: Array<{ sppci_model?: string; _name?: string }> };
      return (report.SPDisplaysDataType ?? []).map(chip => ({ name: chip.sppci_model ?? chip._name ?? "" })).filter(chip => chip.name);
    }
    try {
      const nvidia = listed(await run("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"]), ",");
      if (nvidia.length) return nvidia;
    } catch { /* Fall back to lspci for Intel/AMD GPUs on Linux. */ }
    return lines(await run("lspci", []))
      .map(line => /\b(?:VGA compatible controller|3D controller|Display controller):\s*(.+)$/i.exec(line)?.[1]?.trim() ?? "")
      .filter(Boolean)
      .map(name => ({ name }));
  } catch { return []; }
}

/** Whether this computer has NVIDIA's own reporting tool. Asked once: most computers don't, and it never appears later. */
let nvidia: boolean | undefined;

/**
 * How busy each NVIDIA graphics chip is and how much of its memory is in use, as fields for a log line:
 * `gpu=0 busy=98 used_gb=7.6 total_gb=8.0`. Empty on a computer without NVIDIA's tool, the only way the engine has to ask.
 */
export async function graphicsLoad(run: Exec = exec): Promise<string[]> {
  if (run === exec && nvidia === false) return [];
  try {
    const chips = lines(await run("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]));
    if (run === exec) nvidia = true;
    return chips.flatMap((chip, gpu) => {
      const [busy, used, total] = chip.split(",").map(part => Number(part.trim()));
      return [busy, used, total].every(Number.isFinite) ? [`gpu=${gpu} busy=${busy} used_gb=${(used! / 1024).toFixed(1)} total_gb=${(total! / 1024).toFixed(1)}`] : [];
    });
  } catch (error) {
    if (run === exec && (error as NodeJS.ErrnoException).code === "ENOENT") nvidia = false;
    return [];
  }
}

/**
 * What the engine runs on, in the log once it is ready. A line for each graphics chip and one for FFmpeg follow when
 * the system and FFmpeg have answered, unless the engine has stopped meanwhile.
 */
export function logMachine(log: (line: string) => void, stopped?: AbortSignal, chips: () => Promise<GraphicsChip[]> = graphicsChips,
  { dataDir, tools = mediaToolsLine }: { dataDir?: string; tools?: () => Promise<string> } = {}) {
  log(`[lifecycle] machine ${machineLine(dataDir)}`);
  void chips().then(found => {
    if (stopped?.aborted) return;
    for (const chip of found) log(`[lifecycle] graphics_chip chip=${named(chip.name)}${chip.driver ? ` driver=${chip.driver}` : ""}`);
  });
  void tools().then(line => { if (!stopped?.aborted) log(`[lifecycle] media_tools ${line}`); }, () => {});
}
