/**
 * Process-wide FIFO gate around Gemini (`agy`) startup authentication and probe commands.
 *
 * On macOS, `agy` stores its Google OAuth token in the system keychain via `/usr/bin/security -i`
 * (`add-generic-password -U`). Concurrent `agy` processes refreshing an expired access token race on
 * that keychain update (exit 45 / `-25299`), causing `agy` to fall back to a token file inside its
 * `--gemini-dir` and delete the keychain entry. Serializing `agy` auth startup (through `session/new`,
 * plus `agy models`, model-catalog, and quota probes) prevents the race while keeping `session/prompt`
 * turns concurrent.
 */
interface Waiter {
  grant: () => void;
}

let locked = false;
const queue: Waiter[] = [];

function createReleaser(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = queue.shift();
    if (next) {
      next.grant();
    } else {
      locked = false;
    }
  };
}

/**
 * Acquire exclusive access for one `agy` auth phase. Returns an idempotent `release` function,
 * or `"cancelled"` if `signal` aborts before the gate is granted.
 */
export function acquireGeminiAuthGate(signal?: AbortSignal): Promise<(() => void) | "cancelled"> {
  if (signal?.aborted) return Promise.resolve("cancelled");
  if (!locked) {
    locked = true;
    return Promise.resolve(createReleaser());
  }
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const idx = queue.indexOf(waiter);
      if (idx >= 0) queue.splice(idx, 1);
      resolve("cancelled");
    };
    const waiter: Waiter = {
      grant: () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(createReleaser());
      },
    };
    queue.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** How long a check of the sign-in, the models or the limits waits for its turn at the gate. */
const CHECK_WAIT_MS = 15_000;

/**
 * A check's turn at the gate, or undefined when it doesn't come in time: a Gemini run stuck on its start may cost what is
 * known of Gemini, not of the other assistants, which are checked with it.
 */
export async function geminiAuthTurn(): Promise<(() => void) | undefined> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), CHECK_WAIT_MS);
  const turn = await acquireGeminiAuthGate(late.signal);
  clearTimeout(timer);
  return turn === "cancelled" ? undefined : turn;
}
