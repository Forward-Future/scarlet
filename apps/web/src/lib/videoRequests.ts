// WebKit can hold just six HTTP/1 connections to the engine. A speculative
// render can wait indefinitely for memory, so leave room for two stills and
// the control request that promotes the next frame to the playhead.
type Kind = "stream" | "warmup";
interface Job {
  kind: Kind;
  urgent(): boolean;
  attempt?: AbortController;
  start(): void;
}
const jobs = new Set<Job>();
const MAX_SPECULATIVE = 3;
const MAX_STREAMS = 2;

/** Call after a priority change, including one that demotes a running read. */
export function refreshVideoRequests() {
  let total = 0, streams = 0;
  // Open-card preparation goes first but still counts against the limit:
  // even its two movies can be waiting for an encoder. Only a real
  // playhead bypasses the budget. Otherwise prefer ongoing reads.
  const rank = (job: Job) => (job.urgent() ? 2 : 0) + Number(!!job.attempt);
  const ordered = [...jobs].sort((a, b) => rank(b) - rank(a));
  for (const job of ordered) {
    if (job.kind !== "stream" || !job.urgent()) {
      if (total >= MAX_SPECULATIVE || (job.kind === "stream" && streams >= MAX_STREAMS)) {
        // Parking excess reads must release their sockets, but their callers
        // still own the same promise and can promote them again at any time.
        const attempt = job.attempt;
        job.attempt = undefined;
        attempt?.abort();
        continue;
      }
      total++;
      if (job.kind === "stream") streams++;
    }
    if (!job.attempt) job.start();
  }
}

/** Hold the slot until the body has been read. Always fetch with the attempt signal. */
export function withVideoRequest<T>(kind: Kind, signal: AbortSignal, urgent: () => boolean,
  request: (attempt: AbortSignal, restart: () => void) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const job: Job = {
      kind, urgent,
      start() {
        const attempt = job.attempt = new AbortController();
        const restart = () => {
          if (job.attempt !== attempt) return;
          job.attempt = undefined;
          attempt.abort();
          refreshVideoRequests();
        };
        async function run() {
          try {
            const value = await request(attempt.signal, restart);
            if (job.attempt === attempt) { finish(); resolve(value); }
          } catch (error) {
            if (job.attempt === attempt) { finish(); reject(error); }
          }
        }
        void run();
      },
    };
    function finish() {
      jobs.delete(job);
      signal.removeEventListener("abort", abort);
      refreshVideoRequests();
    }
    function abort() {
      job.attempt?.abort();
      job.attempt = undefined;
      finish();
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
    jobs.add(job);
    refreshVideoRequests();
  });
}
