/**
 * What computer the engine runs on and how busy it is, for the log.
 *
 * On 2026-11-29 an editor's log showed four dictations of 46 to 62 s among nine of 2 to 5 s, and frames that took
 * 14 to 24 s beside them. The log said which requests were slow, and nothing about the computer: not its processor,
 * its memory or its graphics chip, and not whether it was the processor or the graphics chip that had no room. So the
 * engine says what it runs on when it starts, and how busy the computer was beside each request that was slow.
 */
import { execFile } from "node:child_process";
import { arch, cpus, freemem, platform, release, totalmem } from "node:os";

/**
 * Every line here is `event key=value …` with the keys the log export lets through (`support_field` in
 * apps/desktop/src-tauri/src/logs/sanitize.rs): a sentence would stay in the editor's own log and never reach a report.
 */
const GB = 1024 ** 3;
const gigabytes = (bytes: number) => (bytes / GB).toFixed(1);
/** A part's name as a quoted value: the letters, digits and marks hardware names are made of, and no quote of its own. */
const named = (name: string) => `"${name.replace(/[^A-Za-z0-9 ()@.,+/_#:-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 96)}"`;

/** The computer in one line: system, processor, cores and memory. */
export function machineLine(): string {
  const cores = cpus();
  return `os=${platform()} os_release=${release().replace(/[^A-Za-z0-9._+-]+/g, "-")} arch=${arch()} cpu_model=${named(cores[0]?.model || "unknown")} cores=${cores.length} memory_gb=${gigabytes(totalmem())}`;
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
let recent: { ticks: CpuTicks; busy?: number } | undefined;

/**
 * Keep a reading of the last few seconds, so a line about something that just ended slowly can say how busy the
 * computer was meanwhile without each request reading the cores itself.
 */
export function watchMachine(shutdown: AbortSignal) {
  recent = { ticks: cpuTicks() };
  const timer = setInterval(() => {
    const ticks = cpuTicks();
    recent = { ticks, busy: cpuBusy(recent!.ticks, ticks) };
  }, RECENT_MS);
  timer.unref();
  shutdown.addEventListener("abort", () => clearInterval(timer), { once: true });
}

/** The computer over the last few seconds: `cpu_busy=97 free_gb=1.2`. Without the watch, just its free memory. */
export function recentLoad(): string {
  return loadText(recent?.busy);
}

type Exec = (file: string, args: string[]) => Promise<string>;

const exec: Exec = (file, args) => new Promise((resolve, reject) =>
  execFile(file, args, { timeout: 15_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout)));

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
    return listed(await run("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"]), ",");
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
 * What the engine runs on, in the log once it is ready. A line for each graphics chip follows when the system has
 * named them, unless the engine has stopped meanwhile.
 */
export function logMachine(log: (line: string) => void, stopped?: AbortSignal, chips: () => Promise<GraphicsChip[]> = graphicsChips) {
  log(`[lifecycle] machine ${machineLine()}`);
  void chips().then(found => {
    if (stopped?.aborted) return;
    for (const chip of found) log(`[lifecycle] graphics_chip chip=${named(chip.name)}${chip.driver ? ` driver=${chip.driver}` : ""}`);
  });
}
