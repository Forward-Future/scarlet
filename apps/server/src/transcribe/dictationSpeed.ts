import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Whether the large model reads the editor's dictations quickly enough on this computer's CPU. The small model was
 * chosen for CPU dictation for speed (localModel.ts), but it hears short numbers worse, and a timestamp is most of
 * what an editor says to Scarlet (2026-12-08). So the large model, once it is on the computer, reads dictations
 * there too, for as long as it keeps up: two readings in a row slower than `SLOW_MS` hand dictation to the small model
 * on this computer from then on. The verdict is kept in a small file, so a slow computer waits on it once, not every
 * time Scarlet starts.
 */
export const SLOW_MS = 3_500;
const SLOW_RUNS = 2;

interface Saved { tooSlow?: boolean; slowRuns?: number; lastMs?: number }

export class DictationSpeed {
  private state: Saved;
  private saving = Promise.resolve();
  constructor(private readonly file?: string, private readonly log?: (message: string) => void) {
    this.state = file ? readSaved(file) : {};
  }

  /** Whether the large model has shown it is too slow for dictation here. */
  get largeTooSlow() { return !!this.state.tooSlow; }

  /** Record the CPU reading immediately. The returned promise settles after all queued disk writes. */
  noteLarge(ms: number) {
    if (this.state.tooSlow || !(ms >= 0)) return this.saving;
    const slowRuns = ms > SLOW_MS ? (this.state.slowRuns ?? 0) + 1 : 0;
    const tooSlow = slowRuns >= SLOW_RUNS;
    this.state = { slowRuns, lastMs: Math.round(ms), ...(tooSlow && { tooSlow }) };
    if (tooSlow) this.log?.(`[transcribe] dictation: the large model took ${Math.round(ms)} ms on the CPU, so the smaller model reads dictations on this computer from now on`);
    // One write at a time, each of the latest state, so overlapping readings never interleave in the file.
    const file = this.file;
    if (file) this.saving = this.saving.then(() => save(file, this.state)).catch(() => {});
    return this.saving;
  }
}

function readSaved(file: string): Saved {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Saved;
    return parsed && typeof parsed === "object" ? {
      tooSlow: parsed.tooSlow === true || undefined,
      slowRuns: typeof parsed.slowRuns === "number" ? parsed.slowRuns : undefined,
      lastMs: typeof parsed.lastMs === "number" ? parsed.lastMs : undefined,
    } : {};
  } catch {
    return {};
  }
}

async function save(file: string, state: Saved) {
  await mkdir(dirname(file), { recursive: true });
  const part = `${file}.part`;
  await writeFile(part, JSON.stringify(state));
  await rename(part, file);
}

const byFile = new Map<string, DictationSpeed>();
/** The one record for a library folder's file, shared by every provider built for it. */
export function dictationSpeed(file: string, log?: (message: string) => void) {
  let speed = byFile.get(file);
  if (!speed) byFile.set(file, speed = new DictationSpeed(file, log));
  return speed;
}
