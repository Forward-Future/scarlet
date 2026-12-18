/**
 * Tells an FFmpeg run whose graphics chip has stopped answering from one that is only slow, which is never stopped.
 *
 * A stuck run waits for good: it writes nothing new and uses next to no processor time, 0.005 s a minute. A slow one uses
 * plenty, also while it has nothing to write yet. On its way to the first picture of a recording with a single keyframe it
 * takes 7 s a minute even when the pictures never leave the chip, and 12 s when they do (M-series Mac, 2026-12-15). So a busy
 * computer and a long wait for the first picture are told from a stuck chip by processor time. The clock alone never
 * decides, since a computer that sleeps stops the run and not the clock.
 *
 * A run whose recording isn't here yet stands just as still: a cloud folder can keep the file online, and a network drive can
 * stop answering. So a look only counts when everything the run reads can be read.
 */
import { execFile } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

/**
 * How often a run is looked at, and until when a chip that got stuck is left alone: for reading recordings, and for encoding by
 * its maker's name. Tests change these.
 */
export const chipWatch = { everyMs: 15_000, restUntil: 0, encodersRestUntil: new Map<string, number>() };
/** Standing still for this many looks, a minute, means the chip isn't coming back. */
const STILL_LOOKS = 4;
/** A run that had a processor for more of that time than this was working: 0.03 s of the minute, about two pictures a second. */
const WORKING = 1 / 2000;
/** Without a rest, every part of the video that follows would wait a minute for the chip too. */
const REST_MS = 10 * 60_000;
/** A drive that takes longer than this to answer can hold a run up by itself. */
const ANSWER_MS = 1_000;

/** Whose chip a run encodes on, if it does: "nvenc" is NVIDIA's. */
const encodingChip = (args: readonly string[]) =>
  args.map((arg, i) => arg === "-c:v" ? /_(videotoolbox|nvenc|qsv|amf|mf|vaapi)$/.exec(args[i + 1] ?? "")?.[1] : undefined).find(Boolean);

/** Whether FFmpeg gives this run's decoding or encoding to the graphics chip. */
export const usesGraphicsChip = (args: readonly string[]) => args.includes("-hwaccel") || !!encodingChip(args);

/** Whether the encoder this run asks for got stuck a moment ago. */
export const encoderRests = (args: readonly string[]) => performance.now() < (chipWatch.encodersRestUntil.get(encodingChip(args) ?? "") ?? 0);

/** When each maker's encoder last got something done, as far as the watch has seen. */
const lastEncoded = new Map<string, number>();

const ask = async (bin: string, args: string[]) =>
  (await promisify(execFile)(bin, args, { windowsHide: true, timeout: 10_000 })).stdout.trim();

/** The processor time a process has had so far, in seconds. Undefined when the system doesn't say. */
export async function processorSeconds(pid: number): Promise<number | undefined> {
  try {
    let seconds: number;
    if (process.platform === "linux") {
      // `ps` rounds to whole seconds here. The process's name comes first, in brackets, and can hold anything.
      const line = await readFile(`/proc/${pid}/stat`, "utf8");
      const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
      seconds = (Number(fields[11]) + Number(fields[12])) / 100;
    } else if (process.platform === "win32") {
      // A package manager's FFmpeg can be a launcher that waits for the real one, so what it started counts too.
      // The PowerShell that asks doesn't.
      seconds = Number(await ask("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `[long](Get-CimInstance Win32_Process -Filter 'ProcessId=${pid} or ParentProcessId=${pid}' | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { $_.KernelModeTime + $_.UserModeTime } | Measure-Object -Sum).Sum`])) / 1e7;
    } else {
      // "12:03.45", minutes and seconds.
      seconds = (await ask("/bin/ps", ["-o", "time=", "-p", String(pid)])).split(":").reduce((total, part) => total * 60 + Number(part), 0);
    }
    // A run that has been going for a while used some. Windows answers 0 when it couldn't look.
    return seconds > 0 ? seconds : undefined;
  } catch { return undefined; }
}

async function readable(file: string): Promise<boolean> {
  const info = await stat(file);
  // A file kept online shows its whole size and takes up no space. A tiny one can do that as well.
  if (!info.isFile() || info.size - info.blocks * 512 >= 4096) return false;
  const opened = await open(file);
  // Somewhere else each time, since what was read before comes from memory.
  try { await opened.read(Buffer.alloc(1), 0, 1, Math.floor(Math.random() * info.size)); } finally { await opened.close(); }
  return true;
}

let asking: Promise<unknown> = Promise.resolve();
/**
 * Whether all these files can be read now. The runs ask one after another: a drive that doesn't answer keeps the thread that
 * asked it until it does, and the engine reads all its files with a few of those.
 */
async function allReadable(files: string[]): Promise<boolean> {
  if (!files.length) return true;
  let waiting = true, timer: NodeJS.Timeout | undefined;
  const answer = asking.then(async () => {
    for (const file of files) if (!waiting || !await readable(file)) return false;
    return true;
  }).catch(() => false);
  asking = answer;
  const late = new Promise<false>(done => { timer = setTimeout(done, ANSWER_MS, false); });
  try { return await Promise.race([answer, late]); } finally { waiting = false; clearTimeout(timer); }
}

/**
 * Call `stuck` once the process has stood still for a minute. `written` changes whenever the run writes something. Returns
 * what ends the watch, and hears there whether the run ended well.
 */
export function watchGraphicsChip(pid: number, args: readonly string[], written: () => unknown, stuck: () => void, processor = processorSeconds): (well?: boolean) => void {
  const encoder = encodingChip(args);
  // FFmpeg's address for a slice of a file (`seekInput`) ends in the file's own.
  const files = args.filter((_, i) => args[i - 1] === "-i").map(input => input.replace(/^concat:subfile.*,,:file:/s, "")).filter(input => isAbsolute(input));
  const encoded = () => { if (encoder) lastEncoded.set(encoder, performance.now()); };
  let seen = written();
  let looks: Array<{ at: number; used: number }> = [];
  let timer: NodeJS.Timeout | undefined;
  let ended = false;
  const look = async (due: number) => {
    const at = performance.now(), before = seen;
    seen = written();
    if (seen !== before) encoded();
    // A look this late means the computer slept.
    const still = seen === before && at - due <= chipWatch.everyMs;
    // A system that doesn't say how much was used leaves the run alone.
    const used = still && await allReadable(files) ? await processor(pid) : undefined;
    if (ended) return;
    if (used === undefined || written() !== seen) looks = [];
    else {
      const first = looks.at(-STILL_LOOKS);
      if (first && used - first.used < (at - first.at) / 1000 * WORKING) {
        chipWatch.restUntil = at + REST_MS;
        // The chip had nothing to read here, so its encoder is what got stuck. If that got something done elsewhere meanwhile, only
        // this run hangs, and an export under way keeps it.
        if (encoder && !args.includes("-hwaccel") && (lastEncoded.get(encoder) ?? 0) < first.at) chipWatch.encodersRestUntil.set(encoder, at + REST_MS);
        return stuck();
      }
      looks.push({ at, used });
    }
    next();
  };
  const next = () => {
    const due = performance.now() + chipWatch.everyMs;
    timer = setTimeout(() => void look(due), chipWatch.everyMs).unref();
  };
  next();
  return well => {
    ended = true;
    clearTimeout(timer);
    if (well) encoded();
  };
}
