import type { Stats } from "node:fs";
import { link, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import type { Ctx } from "../context.js";

interface Read {
  result: Promise<unknown>;
  stop: AbortController;
  users: number;
}
export type VideoAccessPool = "read" | "metadata" | "browse";

interface Pool {
  pending: Map<string, Read>;
  running: Set<AbortSignal>;
  waiting: Map<() => void, () => void>;
}
const poolsByKind: Record<VideoAccessPool, WeakMap<Ctx, Pool>> = {
  read: new WeakMap(),
  metadata: new WeakMap(),
  browse: new WeakMap(),
};
const SLOT_WAIT_MS = 250;

function poolFor(ctx: Ctx, kind: VideoAccessPool): Pool {
  const pools = poolsByKind[kind];
  let pool = pools.get(ctx);
  if (!pool) pools.set(ctx, pool = { pending: new Map(), running: new Set(), waiting: new Map() });
  return pool;
}

function poolLimit(kind: VideoAccessPool, workers: number): number {
  const read = Math.max(1, Math.min(4, Math.floor(workers / 2)));
  if (kind === "read") return read;
  const metadata = Math.max(1, Math.min(2, Math.floor(workers / 4)));
  if (kind === "metadata") return metadata;
  // Isolate interactive browsing from scans, probes and file opens, keeping 4 libuv workers free on desktop
  // (16 workers) so several folders waiting on OS permission prompts cannot wedge unrelated folders or the engine.
  return Math.max(1, Math.min(6, workers - read - metadata - (workers >= 12 ? 4 : 0)));
}

/**
 * A native filesystem call may stay blocked even after cancellation. Keep its slot and
 * key until it actually returns, so refreshing cannot strand another worker on it.
 * The key identifies the whole result. Concurrent callers share the first read's deadline.
 * Reserve metadataOnly for path and index checks that never open file contents.
 */
export async function boundedVideoAccess<T>(
  ctx: Ctx,
  key: string,
  work: (signal: AbortSignal) => Promise<T>,
  { signal, timeoutMs = 2_000, metadataOnly = false, pool, slotWaitMs = SLOT_WAIT_MS }: {
    signal?: AbortSignal; timeoutMs?: number; metadataOnly?: boolean; pool?: VideoAccessPool; slotWaitMs?: number;
  } = {},
): Promise<T | undefined> {
  signal?.throwIfAborted();
  const kind: VideoAccessPool = pool ?? (metadataOnly ? "metadata" : "read");
  const { pending, running, waiting } = poolFor(ctx, kind);
  let read = pending.get(key);
  if (!read) {
    // Let the index fallback and interactive browsing run even if every content read is blocked. Desktop has 16 workers, Node defaults to 4.
    const workers = Number(process.env.UV_THREADPOOL_SIZE) || 4;
    const limit = poolLimit(kind, workers);
    const full = running.size >= limit;
    if (full && [...running].every(s => s.aborted)) return undefined;
    const stop = new AbortController();
    const result = new Promise<T | undefined>((resolve, reject) => {
      const expire = () => stop.abort();
      const timer = setTimeout(expire, timeoutMs);
      let slotTimer: ReturnType<typeof setTimeout> | undefined;
      const start = async () => {
        if (waiting.delete(start)) clearTimeout(slotTimer);
        running.add(stop.signal);
        try {
          await Promise.resolve(); // Register the key before calling work, even if it throws synchronously.
          stop.signal.throwIfAborted();
          resolve(await work(stop.signal));
        } catch (error) {
          reject(error);
        } finally {
          clearTimeout(timer);
          pending.delete(key);
          running.delete(stop.signal);
          waiting.keys().next().value?.();
        }
      };
      stop.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        if (waiting.delete(start)) {
          clearTimeout(slotTimer);
          pending.delete(key);
        } else if (running.has(stop.signal) && running.size >= limit && [...running].every(s => s.aborted)) {
          for (const abortWaiter of [...waiting.values()]) abortWaiter();
        }
        resolve(undefined);
      }, { once: true });
      // A row of thumbnails can arrive at once. Give fast reads a chance to free a slot.
      if (full) {
        waiting.set(start, expire);
        slotTimer = setTimeout(expire, slotWaitMs);
      } else void start();
    });
    read = { result, stop, users: 0 };
    pending.set(key, read);
  }
  if (read.stop.signal.aborted) return undefined;
  read.users++;
  const shared = read.result as Promise<T | undefined>;
  if (!signal) return shared;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      reject(signal.reason);
      if (--read.users === 0) read.stop.abort();
    };
    signal.addEventListener("abort", cancel, { once: true });
    shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

const folderChecks = new Map<string, { since: number; answer: Promise<Stats> }>();

/**
 * stat, giving up with ETIMEDOUT. On a mapped drive or a mounted share it can go without an answer for minutes. Everyone who
 * asks meanwhile shares that one check and counts from its start, so a folder holds one file worker and is waited for once.
 * It takes no slot, so it can run inside a read that has one.
 */
export async function statInTime(path: string, timeoutMs: number): Promise<Stats> {
  let check = folderChecks.get(path);
  if (!check) {
    check = { since: performance.now(), answer: stat(path).finally(() => folderChecks.delete(path)) };
    folderChecks.set(path, check);
  }
  const left = Math.max(0, check.since + timeoutMs - performance.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("The folder didn’t answer in time."), { code: "ETIMEDOUT" })), left);
  });
  return Promise.race([check.answer, late]).finally(() => clearTimeout(timer));
}

/**
 * What `userFoldersFor` gives, without the system's own folder while its drive doesn't answer. One such drive must not hold
 * up what is in the home folder.
 */
export async function foldersInReach(folders: string[], timeoutMs: number, onError?: (error: unknown, folder: string) => void): Promise<string[]> {
  const [system, ...home] = folders;
  if (!home.length) return folders;
  const error = await statInTime(system!, timeoutMs).then(() => undefined, (e: NodeJS.ErrnoException) => e);
  if (error?.code !== "ETIMEDOUT") return folders;
  onError?.(error, system!);
  return home;
}

/** Make the first of these folders that can be made. The system's own Videos folder can be on a drive that isn't connected. */
export async function makeFolder(folders: string[]): Promise<string> {
  let failure: unknown;
  for (const folder of folders) {
    try {
      await mkdir(folder, { recursive: true });
      return folder;
    } catch (error) {
      failure ??= error;
    }
  }
  throw failure;
}

/** What link() answers on a drive without hard links, such as exFAT, FAT or some network shares. Windows says EISDIR. */
const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV", "EISDIR"]);

/**
 * Give a finished video the name `path`, never in the place of another file. "linked" leaves its old name for the caller
 * to remove, and false says that the name is taken. A rename replaces what has the name, so on a drive without hard links
 * an empty file takes it first: of two videos of one name that arrive together, one has to look for the next name.
 */
export async function takeName(video: string, path: string): Promise<"linked" | "moved" | false> {
  try {
    await link(video, path);
    return "linked";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") return false;
    if (!NO_HARD_LINKS.has(code)) throw e;
  }
  try {
    await (await open(path, "wx")).close();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
  try {
    await rename(video, path);
  } catch (e) {
    await unlink(path).catch(() => {});
    throw e;
  }
  return "moved";
}
