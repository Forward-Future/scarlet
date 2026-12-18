import { execFile } from "node:child_process";
import { totalmem } from "node:os";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { promisify } from "node:util";
import { nativeFrameBinary, releaseIdleCaptionBrowsers, releaseIdleFrames } from "@scarlet/render";
import { audioWorker } from "../transcribe/audioWorker.js";
import { crisperWorker } from "../transcribe/crisperWorker.js";
import { whisperWorker } from "../transcribe/whisperWorker.js";

const run = promisify(execFile);

/** Each pool checks its own busy state synchronously. Never stop a process based on a sampled PID. */
export function releaseIdleHelpers() {
  return [audioWorker.releaseIdle(), whisperWorker.releaseIdle(), crisperWorker.releaseIdle(), releaseIdleFrames(), releaseIdleCaptionBrowsers()].some(Boolean);
}

/**
 * The desktop, this engine and all they started, with the sum of the listing's third column (kilobytes of memory, or
 * processor seconds). Include other jobs launched by the desktop, but never a terminal or test runner hosting a solo engine.
 */
export function scarletProcesses(output: string, engine: number, desktop?: number, probe?: number) {
  const processes = new Map<number, { parent: number; amount: number; name: string }>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match && Number(match[1]) !== probe) {
      processes.set(Number(match[1]), { parent: Number(match[2]), amount: Number(match[3]), name: match[4]! });
    }
  }
  const self = processes.get(engine);
  if (!self) return;
  const owned = new Set([engine]);
  if (desktop && self.parent === desktop && /^scarlet-desktop(?:\.exe)?$/i.test(processes.get(desktop)?.name ?? "")) owned.add(desktop);
  const children = new Map<number, number[]>();
  for (const [pid, { parent }] of processes) {
    const group = children.get(parent) ?? [];
    group.push(pid);
    children.set(parent, group);
  }
  let total = 0;
  // Set iteration visits newly added descendants once, even with out-of-order rows or recycled IDs.
  for (const pid of owned) {
    total += processes.get(pid)!.amount;
    for (const child of children.get(pid) ?? []) owned.add(child);
  }
  return { pids: [...owned], total };
}

/** What a Mac's kernel says of these processes. Undefined on other systems, or without the helper that asks it. */
async function askMac(what: "--memory-footprint" | "--processor-seconds", pids: number[], signal: AbortSignal) {
  const binary = process.platform !== "darwin" ? null : isSea() ? join(dirname(process.execPath), "scarlet-frames") : nativeFrameBinary();
  if (!binary) return;
  const measurement = run(binary, [what, ...pids.map(String)], { signal, timeout: 3000 });
  measurement.child.stdin?.end();
  return Number((await measurement).stdout.trim());
}

/**
 * Processor seconds Scarlet has used so far, with what its finished helpers used: most of its FFmpeg runs are over
 * before anything could look at them. Undefined on Windows, which keeps no such count.
 */
export async function scarletProcessorSeconds(signal: AbortSignal, desktop?: number): Promise<number | undefined> {
  if (process.platform === "win32") return;
  const mac = process.platform === "darwin";
  // On Linux `-S` adds the finished ones. A Mac's `ps` takes the option and leaves them out.
  const listing = run("/bin/ps", mac ? ["-A", "-o", "pid=,ppid=,rss=,ucomm="] : ["-A", "-S", "-o", "pid=,ppid=,cputimes=,ucomm="],
    { signal, timeout: 3000, maxBuffer: 1024 * 1024 });
  const sample = scarletProcesses((await listing).stdout, process.pid, desktop, listing.child.pid);
  if (!sample) return;
  const seconds = mac ? await askMac("--processor-seconds", sample.pids, signal) : sample.total;
  return seconds !== undefined && Number.isFinite(seconds) ? seconds : undefined;
}

/** Only the two byte counts leave the engine. OS-owned processes outside this tree are not attributed. */
export async function scarletMemory(signal: AbortSignal, desktop?: number) {
  const options = { signal, windowsHide: true, timeout: 3000, maxBuffer: 1024 * 1024 };
  const listing = process.platform === "win32"
    ? run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,Name | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $([long]($_.WorkingSetSize / 1KB)) $($_.Name)" }'], options)
    : run("/bin/ps", ["-A", "-o", "pid=,ppid=,rss=,ucomm="], options);
  const { stdout } = await listing;
  const sample = scarletProcesses(stdout, process.pid, desktop, listing.child.pid);
  if (!sample) return;
  const scarletBytes = await askMac("--memory-footprint", sample.pids, signal) ?? sample.total * 1024;
  const totalBytes = totalmem();
  if (Number.isSafeInteger(scarletBytes) && scarletBytes > 0 && totalBytes > 0) return { scarletBytes, totalBytes };
}
