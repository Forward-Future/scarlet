import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, type ChildProcess } from "node:child_process";
import { constants, setPriority } from "node:os";
import { spawnObserver } from "@scarlet/render";

/**
 * While the editor plays or scrubs, the processes of work nobody is waiting on (an import's transcripts, speaker
 * analysis, proxies, preview caches) run at the system's background priority, so the editor's playback sections and
 * pictures get the machine. They return to normal priority a moment after the editor stops.
 *
 * On 2026-11-16 a project of two 58-minute recordings was imported while the editor watched another. Its Whisper,
 * alignment, speaker analysis and proxies took about eight cores for half an hour, and 3-second playback sections
 * that had taken 0.1-0.5 s took 20-50 s each, so playback stalled every few seconds.
 *
 * Work marks itself with `backgroundWork.run(stillBackground, job)`. Every process it spawns, through the engine's
 * `run` or the render package, is adopted for as long as it runs. `stillBackground` is asked again twice a
 * second: work turns urgent when a dialogue pass starts reading its recording, or something a pass waits on queues
 * behind it, and then it runs at normal priority whatever the editor does.
 *
 * A dictation is the editor waiting too, and for seconds (`wait`). On 2026-11-29 an editor's log showed four dictations
 * of 46 to 62 s among nine of 2 to 5 s: each of the four was read while some fifty imported files were transcribed,
 * analysed for speakers and cached, and nothing told that work the editor was waiting. While they wait, every process
 * background work started yields, the ones a pass is waiting on too, and it starts no new one.
 *
 * It yields as well while the processor or the graphics chip has no room and something beside it wants a turn
 * (`giveWay`, from computerLoad.ts): another app, or a request the editor is waiting on.
 *
 * On a Mac the background priority is Darwin's (`taskpolicy -b`): efficiency cores, throttled disk and GPU, and it
 * can be lifted again (`taskpolicy -B`). On Windows it is below normal. Elsewhere a raised nice value can't be
 * lowered again without root, so nothing changes.
 */

/** Whether the work is still nobody's to wait for. */
export type StillBackground = () => boolean;

/** How long after the editor's last request their playback still counts as under way. */
const ACTIVE_MS = 10_000;
/** How long after they asked for something, or it was made, they still count as asking: the next of a scrub's pictures follows. */
const ASKING_MS = 500;
/** How often adopted processes are checked while any run. */
const CHECK_MS = 500;
/** The longest background work holds off starting a process for something the editor waits on, in case that never ends. */
const WAIT_MS = 30_000;

type Adopted = { stillBackground: StillBackground; lowered: boolean };

export type PriorityApplier = (pid: number, background: boolean) => Promise<void>;

const taskpolicy = (pid: number, background: boolean) => new Promise<void>((resolve, reject) =>
  execFile("/usr/sbin/taskpolicy", [background ? "-b" : "-B", "-p", String(pid)], { timeout: 5_000 }, error => error ? reject(error) : resolve()));

const platformApplier: PriorityApplier | undefined = process.platform === "darwin" ? taskpolicy
  : process.platform === "win32" ? async (pid, background) =>
    setPriority(pid, background ? constants.priority.PRIORITY_BELOW_NORMAL : constants.priority.PRIORITY_NORMAL)
    : undefined;

export class EditorFirst {
  private readonly context = new AsyncLocalStorage<StillBackground | undefined>();
  private readonly adopted = new Map<number, Adopted>();
  private lastActive = -Infinity;
  /** Playback the editor is waiting for, such as a section being rendered. */
  private holds = 0;
  /** What the editor is waiting for that takes seconds, such as a dictation, each by name. */
  private readonly waits = new Set<{ what: string }>();
  private readonly cleared = new Set<() => void>();
  /** Whether the computer has no room and something else wants it. */
  private crowdedOut = false;
  /** Since when adopted processes have been at background priority, and what for: the log says when that starts and ends. */
  private yielding: { since: number; why: string } | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private failed = false;
  log: ((message: string) => void) | undefined;

  constructor(private readonly apply = platformApplier, private readonly now = () => performance.now()) {}

  /**
   * Run `job` as background work: the processes it starts yield to the editor while `stillBackground()` holds. Without
   * one, someone asked for the job, and it isn't part of whatever background work it is started from.
   */
  run<T>(stillBackground: StillBackground | undefined, job: () => T): T {
    return this.context.run(stillBackground, job);
  }

  /** The background work the caller is part of, if any. */
  current(): StillBackground | undefined {
    return this.context.getStore();
  }

  /** The editor asked for something they're looking at: a picture, a playback section. `hold` where it has to be made. */
  touch() {
    const was = this.asking();
    this.lastActive = this.now();
    if (!was) this.check();
  }

  /** The editor is waiting for this until the returned release is called, however long it takes. */
  hold(): () => void {
    // Touched before the hold counts, so a hold that starts the editor's activity lowers background work at once.
    this.touch();
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      this.lastActive = this.now();
    };
  }

  /**
   * Makes something the editor asked for. They count as waiting from when its turn has come until it is made, and not
   * in line: what is ahead of it there can be work nobody asked for, which would take ten times as long at background
   * priority. Low on memory, a strip's stills waited out a whole transcription that way and slowed it by half and more
   * (2026-12-17). `touch` when they ask: that alone counts for one who joins what is already being made for another.
   */
  async making<T>(job: () => Promise<T>): Promise<T> {
    const made = this.hold();
    try { return await job(); } finally { made(); }
  }

  /**
   * The editor is waiting for `what` (one word, for the log), which takes seconds: every process background work started yields until the
   * returned release is called, whoever else waits on it, and background work starts no new process meanwhile.
   */
  wait(what: string): () => void {
    const waiting = { what };
    this.waits.add(waiting);
    this.lastActive = this.now();
    this.check();
    return () => {
      if (!this.waits.delete(waiting)) return;
      this.lastActive = this.now();
      if (this.waits.size) return;
      for (const start of [...this.cleared]) start();
      this.check();
    };
  }

  /** The computer has no room for background work beside everything else: it yields until this is taken back. */
  giveWay(on: boolean) {
    if (on === this.crowdedOut) return;
    this.crowdedOut = on;
    this.check();
  }

  /** Whether the editor is waiting for something `wait` named. */
  waiting(): boolean {
    return this.waits.size > 0;
  }

  /**
   * Resolves once the editor waits for nothing `wait` named, or after WAIT_MS: background work calls it before it
   * starts a process.
   */
  clear(signal?: AbortSignal): Promise<void> {
    if (!this.waits.size) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (settle: () => void) => {
        clearTimeout(timer);
        this.cleared.delete(start);
        signal?.removeEventListener("abort", stopped);
        settle();
      };
      const start = () => done(resolve);
      const stopped = () => done(() => reject(signal!.reason));
      const timer = setTimeout(start, WAIT_MS);
      timer.unref?.();
      this.cleared.add(start);
      signal?.addEventListener("abort", stopped, { once: true });
    });
  }

  /**
   * Whether something the editor asked for is being made, or was a moment ago. Background work that is soon done and
   * that they open next, such as the next card's preview, yields only then and not for as long as they play.
   */
  asking(): boolean {
    return this.holds > 0 || this.waits.size > 0 || this.now() - this.lastActive < ASKING_MS;
  }

  editorActive(): boolean {
    return this.holds > 0 || this.waits.size > 0 || this.now() - this.lastActive < ACTIVE_MS;
  }

  /** Whether processes can be put behind the editor's here. Where they can't, background work that can wait for the editor should. */
  get lowers(): boolean {
    return !!this.apply;
  }

  /** Adopt a process started inside background work, until it exits. */
  adoptChild(child: ChildProcess) {
    const stillBackground = this.current();
    if (!stillBackground || child.pid === undefined) return;
    const release = this.adopt(child.pid, stillBackground);
    child.once("exit", release);
    child.once("error", release);
  }

  /** Adopt a running process. The returned release forgets it; callers release once the process has exited, so no priority is put back. */
  adopt(pid: number, stillBackground: StillBackground): () => void {
    if (!this.apply) return () => {};
    const entry: Adopted = { stillBackground, lowered: false };
    this.adopted.set(pid, entry);
    this.settle(pid, entry);
    this.note();
    if (!this.timer) {
      this.timer = setInterval(() => this.check(), CHECK_MS);
      this.timer.unref?.();
    }
    return () => {
      if (this.adopted.get(pid) !== entry) return;
      this.adopted.delete(pid);
      if (!this.adopted.size) { clearInterval(this.timer); this.timer = undefined; }
      this.note();
    };
  }

  /** Change the priority of an adopted process the editor's activity or its work's urgency has moved. */
  check() {
    for (const [pid, entry] of this.adopted) this.settle(pid, entry);
    this.note();
  }

  /**
   * One line when background work starts to yield and one when it has the computer back, with what it yielded to
   * (a word: `dictation`, `playback`, `load`), as fields the log export lets through.
   */
  private note() {
    let lowered = 0;
    for (const entry of this.adopted.values()) if (entry.lowered) lowered++;
    if (lowered && !this.yielding) {
      const why = this.waits.size ? [...this.waits][0]!.what : this.editorActive() ? "playback" : "load";
      this.yielding = { since: this.now(), why };
      this.log?.(`[media] background_yields why=${why} count=${lowered} of=${this.adopted.size}`);
    } else if (!lowered && this.yielding) {
      const { since, why } = this.yielding;
      this.yielding = undefined;
      this.log?.(`[media] background_resumes why=${why} ms=${Math.round(this.now() - since)}`);
    }
  }

  /** Processes adopted now, and whether each runs at background priority. */
  snapshot(): Array<{ pid: number; lowered: boolean }> {
    return [...this.adopted].map(([pid, { lowered }]) => ({ pid, lowered }));
  }

  private settle(pid: number, entry: Adopted) {
    let background: boolean;
    try { background = this.waits.size > 0 || ((this.crowdedOut || this.editorActive()) && entry.stillBackground()); }
    catch { background = false; }
    if (background === entry.lowered) return;
    entry.lowered = background;
    this.apply!(pid, background).catch((error: NodeJS.ErrnoException & { code?: unknown }) => {
      // Not changed, so the next check tries again.
      if (this.adopted.get(pid) === entry && entry.lowered === background) entry.lowered = !background;
      // A process that has just exited can't change priority, and that isn't worth a line.
      if (this.adopted.get(pid) !== entry || this.failed) return;
      this.failed = true;
      this.log?.(`[media] couldn't change a background process's priority, so it stays where it was: ${error.message}`);
    });
  }
}

/** The engine's: process priority is the machine's, so one serves every engine in the process. */
export const editorFirst = new EditorFirst();

spawnObserver.spawned = child => editorFirst.adoptChild(child);
spawnObserver.priority = editorFirst;
