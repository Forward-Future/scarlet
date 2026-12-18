/**
 * Whether the processor or the graphics chip has had no room for a while: background work then takes less of the
 * computer, and the editor is told if it lasts.
 *
 * Memory and disk space already pause work and warn (`RenderQueue`). On 2026-12-17 an 18-core Mac had about 30 threads
 * wanting a turn: Scarlet was reading several whole 4K recordings at once, four to six cores each, beside its speech
 * helpers, while other apps wanted the processor too. Nothing held any of it back unless the editor was playing, and
 * nothing said so.
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism, loadavg, platform } from "node:os";
import type { ResourcePressure } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { editorFirst } from "./editorFirst.js";
import { cpuBusy, cpuTicks, effectiveRenderLimits, graphicsLoad } from "./machine.js";
import { scarletProcessorSeconds } from "./scarletMemory.js";

const TICK_MS = 5_000;
/** Asking about the graphics chip or a process starts a small program, so it is asked half as often. */
const ASK_MS = 10_000;
/** The share of the computer that must want a turn beside background work before that work gives way to it. */
const OTHERS_WANT = 25;

/**
 * Turns on once readings have averaged `on` or more for `onMs`, and off once they have averaged under `off` for `offMs`.
 * An average, since a computer with no room still reads a little lower now and then.
 */
export class Sustained {
  active = false;
  private seen: { reading: number; at: number }[] = [];
  constructor(private readonly on: number, private readonly onMs: number, private readonly off: number, private readonly offMs: number) {}

  /** No reading counts as an idle one: a chip that stops answering must not leave a warning up. */
  sample(reading: number | undefined, now: number): boolean {
    this.seen.push({ reading: reading ?? 0, at: now });
    const from = now - (this.active ? this.offMs : this.onMs);
    const recent = this.seen.filter(({ at }) => at > from);
    // Until something was read before it, the window isn't full.
    if (recent.length === this.seen.length) return this.active;
    this.seen = [this.seen.at(-recent.length - 1)!, ...recent];
    const average = recent.reduce((sum, { reading }) => sum + reading, 0) / recent.length;
    if (this.active ? average < this.off : average >= this.on) {
      this.active = !this.active;
      this.seen = [this.seen.at(-1)!];
    }
    return this.active;
  }
}

let crowded = false;
/** Whether the computer has no room for more: background work then runs one job at a time and starts no guesses. */
export function computerCrowded(): boolean { return crowded; }

export interface GraphicsReading {
  /** 0 to 100, the busiest chip's. */
  busy?: number;
  /** Nanoseconds each process has used the chip for, where the system says (macOS). */
  used?: Map<number, number>;
}

type Exec = (file: string, args: string[], signal?: AbortSignal) => Promise<string>;
const exec: Exec = (file, args, signal) => new Promise((resolve, reject) =>
  execFile(file, args, { signal, timeout: 5_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout)));

/** macOS lists the chip's own figures, then every program using it with the time it has had. */
export function parseMacGraphics(text: string): GraphicsReading {
  const busy = [...text.matchAll(/"Device Utilization %"=(\d+)/g)].map(match => Number(match[1]));
  const used = new Map<number, number>();
  for (const client of text.split("+-o ").slice(1)) {
    const pid = Number(/"IOUserClientCreator" = "pid (\d+),/.exec(client)?.[1]);
    if (!pid) continue;
    for (const [, time] of client.matchAll(/"accumulatedGPUTime"=(\d+)/g)) used.set(pid, (used.get(pid) ?? 0) + Number(time));
  }
  return { ...(busy.length && { busy: Math.max(...busy) }), used };
}

/** How busy the graphics chips are. Empty where nothing says: Intel's anywhere but a Mac, and AMD's on Windows. */
export async function readGraphics(run: Exec = exec, system: string = platform(), drm = "/sys/class/drm"): Promise<GraphicsReading> {
  if (system === "darwin") return run("/usr/sbin/ioreg", ["-r", "-w", "0", "-c", "IOAccelerator"]).then(parseMacGraphics, () => ({}));
  const busy = (await graphicsLoad(run === exec ? undefined : run)).map(chip => Number(/ busy=(\d+)/.exec(chip)?.[1]));
  if (system === "linux") {
    try {
      for (const card of readdirSync(drm)) {
        if (!/^card\d+$/.test(card)) continue;
        try { busy.push(Number(readFileSync(`${drm}/${card}/device/gpu_busy_percent`, "utf8"))); } catch { /* Only AMD's driver has it. */ }
      }
    } catch { /* No graphics driver. */ }
  }
  const known = busy.filter(Number.isFinite);
  return known.length ? { busy: Math.max(...known) } : {};
}

/** The processor share of these processes on a Mac, 0 to 100 of the whole computer. */
async function processShare(pids: number[], cores: number, run: Exec): Promise<number> {
  // `ps` fails when every one of them has ended.
  const text = await run("/bin/ps", ["-o", "pcpu=", "-p", pids.join(",")]).catch(() => "");
  return text.split("\n").reduce((sum, line) => sum + (Number(line) || 0), 0) / cores;
}

export interface LoadHost {
  system?: string;
  cores?: number;
  /** Processor use since the last call, 0 to 100. */
  processor?: () => number | undefined;
  /** Threads wanting a turn, on average over the last minute. Windows doesn't say. */
  queued?: () => number;
  graphics?: () => Promise<GraphicsReading>;
  run?: Exec;
  /** Processor seconds Scarlet has used since it started. */
  scarletSeconds?: () => Promise<number | undefined>;
  now?: () => number;
}

/**
 * Watch the processor and the graphics chip until `ctx` shuts down. The engine that serves an editor starts it, once.
 * Two marks for each: `crowded` after ten seconds nearly full, which only slows work nobody waits for, and the warning
 * after thirty seconds of it with work still waiting, for what that didn't settle.
 */
export function watchLoad(ctx: Ctx, host: LoadHost = {}) {
  const { system = platform(), cores = availableParallelism(), queued = () => loadavg()[0]!, now = () => performance.now() } = host;
  const run: Exec = host.run ?? ((file, args) => exec(file, args, ctx.shutdown));
  const graphics = host.graphics ?? (() => readGraphics(host.run, system));
  const scarletSeconds = host.scarletSeconds ?? (() => scarletProcessorSeconds(ctx.shutdown, ctx.options.desktopPid));
  let ticks = cpuTicks();
  const processor = host.processor ?? (() => {
    const last = ticks;
    ticks = cpuTicks();
    return cpuBusy(last, ticks);
  });
  const tight = { processor: new Sustained(90, 10_000, 75, 15_000), graphics: new Sustained(90, 10_000, 75, 15_000) };
  const warn = { processor: new Sustained(90, 30_000, 80, 15_000), graphics: new Sustained(95, 30_000, 85, 15_000) };
  // One export filling every core is a computer in use, not an overloaded one: that has half as much again waiting.
  let line = false;
  let chip: GraphicsReading & { at?: number } = {}, chipBefore = chip;
  let spent: { at: number; seconds: number } | undefined, share: number | undefined;
  let asked = -Infinity, asking = false, reported = "{}";

  /** Background work gives way only to something: alone on the computer, it may as well finish soon. */
  const giveWay = async (busy: number) => {
    const pids = editorFirst.snapshot().map(({ pid }) => pid);
    // Below normal costs a Windows process nothing until another wants the processor, so there it needs no asking.
    if (!pids.length || system !== "darwin") return editorFirst.giveWay(crowded);
    let others = tight.processor.active ? busy - await processShare(pids, cores, run) : 0;
    const { used, at } = chip, { used: usedBefore, at: before } = chipBefore;
    if (tight.graphics.active && used && usedBefore && at! > before!) {
      const mine = pids.reduce((sum, pid) => sum + Math.max(0, (used.get(pid) ?? 0) - (usedBefore.get(pid) ?? 0)), 0);
      others = Math.max(others, (chip.busy ?? 0) - mine / 1e6 / (at! - before!) * 100);
    }
    // Once it has given way it stays so until there is room: it uses less now, and that alone is no reason to go back.
    if (crowded && others >= OTHERS_WANT) editorFirst.giveWay(true);
  };

  const ask = async (busy: number) => {
    const watched = ctx.bus.listenerCount("resources.changed") > 0;
    chipBefore = chip;
    chip = watched || ctx.pending.size || editorFirst.snapshot().length ? { ...await graphics(), at: now() } : {};
    if (ctx.shutdown.aborted) return;
    await giveWay(busy);
    if (!watched || !tight.processor.active) { spent = share = undefined; return; }
    const seconds = await scarletSeconds().catch(() => undefined), at = now();
    share = seconds !== undefined && spent && at > spent.at
      ? Math.min(100, Math.max(0, seconds - spent.seconds) / ((at - spent.at) / 1000 * cores) * 100) : undefined;
    spent = seconds === undefined ? undefined : { at, seconds };
  };

  const report = (busy: number | undefined) => {
    const load: Pick<ResourcePressure, "processor" | "graphics"> = {
      // In steps of five, so an open warning doesn't flicker.
      ...(warn.processor.active && line && { processor: share === undefined ? {} : { scarletPercent: Math.round(share / 5) * 5 } }),
      ...(warn.graphics.active && { graphics: true }),
    };
    const said = JSON.stringify(load);
    if (said === reported) return;
    reported = said;
    ctx.log(`[lifecycle] computer_load phase=${said === "{}" ? "normal" : "high"}${busy === undefined ? "" : ` cpu_busy=${busy}`}` +
      `${chip.busy === undefined ? "" : ` gpu_busy=${chip.busy}`}${share === undefined ? "" : ` scarlet_busy=${Math.round(share)}`} background=${editorFirst.snapshot().length}`);
    ctx.renders.reportLoad(load);
  };

  const failed = (error: unknown) => {
    if (!ctx.shutdown.aborted) ctx.log(`[lifecycle] reading how busy the computer is failed and will run again: ${(error as Error).message}`);
  };

  const tick = () => {
    const at = now(), busy = processor();
    tight.processor.sample(busy, at);
    tight.graphics.sample(chip.busy, at);
    warn.processor.sample(busy, at);
    // Windows doesn't say how much waits, so there an export is given the benefit of the doubt.
    line = system === "win32" ? !ctx.renders.exporting() : queued() > (line ? cores : 1.5 * cores);
    warn.graphics.sample(chip.busy, at);
    crowded = tight.processor.active || tight.graphics.active;
    if (!crowded) editorFirst.giveWay(false);
    report(busy);
    // Starting a program is slow, and can fail, just when memory runs out. That has its own warning and its own limits,
    // and the last reading of the graphics chip says less and less.
    if (effectiveRenderLimits(ctx.settings()).criticalMemory) { chip = {}; return; }
    if (asking || at - asked < ASK_MS - TICK_MS / 2) return;
    asked = at;
    asking = true;
    // Not `ctx.track`: this is no work of the library's, and would count as some to whatever asks if it is idle.
    void ask(busy ?? 0).catch(error => failed(error)).finally(() => { asking = false; });
  };
  const timer = setInterval(() => {
    try { tick(); } catch (error) { failed(error); }
  }, TICK_MS);
  timer.unref();
  ctx.shutdown.addEventListener("abort", () => {
    clearInterval(timer);
    crowded = false;
    editorFirst.giveWay(false);
  }, { once: true });
}
