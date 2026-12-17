/**
 * New recordings are fingerprinted in turn: one at a time from a slow drive, where a second would only make both
 * slower, and two at a time while a drive has speed to spare. Two 3.1 GB files took 1.6 s together, one of them 1.5 s.
 */

/**
 * Bytes a second. A drive on a 10 Gb/s port stays under it, and so do a network drive and a computer that hashes no
 * faster. A Mac's own drive brings in as much as one thread can hash, 2 GB a second, and has more to give.
 */
const FAST = 1.2e9;
/** How much of a recording has to come in before its speed says anything: the first of it can be in memory already. */
const STRETCH = 512e6;
const MOST = 2;

type Turn = { fast: boolean };
const lanes = new WeakMap<object, { running: Set<Turn>; waiting: Array<() => void> }>();

/**
 * Run `read` when it is this recording's turn. `read` tells how many bytes have come in so far. A cancel ends the wait
 * at once, and the recordings behind keep their places.
 */
export async function fingerprintInTurn<T>(engine: object, signal: AbortSignal, read: (told: (bytes: number) => void) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let lane = lanes.get(engine);
  if (!lane) lanes.set(engine, lane = { running: new Set(), waiting: [] });
  const { running, waiting } = lane, turn: Turn = { fast: false };
  const next = () => {
    while (waiting.length && running.size < MOST && [...running].every(other => other.fast)) waiting.shift()!();
  };
  await new Promise<void>((resolve, reject) => {
    const start = () => {
      signal.removeEventListener("abort", leave);
      running.add(turn);
      resolve();
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(start), 1);
      reject(signal.reason);
    };
    signal.addEventListener("abort", leave, { once: true });
    waiting.push(start);
    next();
  });
  let from = { bytes: 0, at: performance.now() };
  try {
    return await read(bytes => {
      if (bytes - from.bytes < STRETCH) return;
      const at = performance.now();
      turn.fast = (bytes - from.bytes) / (at - from.at) * 1000 >= FAST;
      from = { bytes, at };
      next();
    });
  } finally {
    running.delete(turn);
    next();
  }
}
