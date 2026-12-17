/**
 * Runs of a model side by side, in the audio helper (audioWorker.ts). ONNX Runtime holds the thread that asks for a run
 * until the run is done, so one thread has one run at a time however many cores are idle. Each thread here has a
 * session of its own and does nothing but run it: what goes in and what the answer means stay with whoever asked.
 *
 * A thread is never stopped. Stopping one in the middle of a run ends the whole process with an error (onnxruntime-node
 * 1.22, 2026-12-16), and stopping an idle one gives none of its memory back. They go when the helper goes.
 */
import { Worker } from "node:worker_threads";

/** Inline, because the packaged engine is one file with no module to start a thread from. */
const THREAD = `
  const { createRequire } = require("node:module");
  const { parentPort, workerData: { runtime, model, options } } = require("node:worker_threads");
  const ort = createRequire(runtime)(runtime), session = ort.InferenceSession.create(model, options);
  session.catch(() => {});
  let turn = Promise.resolve();
  parentPort.on("message", ({ data, dims }) => {
    turn = turn.then(async () => {
      const ready = await session, answer = await ready.run({ [ready.inputNames[0]]: new ort.Tensor("float32", data, dims) });
      const { data: values, dims: shape } = answer[ready.outputNames[0]];
      parentPort.postMessage({ data: values, dims: shape });
    }).catch(error => parentPort.postMessage({ error: String(error && error.message || error) }));
  });
`;

/** Numbers and their shape: what a model is given, and what it answers. */
export interface Values { data: Float32Array<ArrayBuffer>; dims: readonly number[] }
type Job = { input: () => Values; resolve(answer: Values): void; reject(error: Error): void };
type Thread = { worker: Worker; jobs: Job[] };
/** The threads that run one model, and how many of them may be at work. */
type Lane = { model: string; most: number; threads: Thread[]; waiting: Job[] };

/** A thread is handed its next input while it runs one, so it never waits for the numbers to be made. */
const IN_HAND = 2;

export class InferenceCrew {
  private readonly lanes = new Map<string, Lane>();

  constructor(private readonly runtime: string, private readonly options: object) {}

  /** Run `model` on what `input` makes, on one of at most `most` threads. The input is made only once a thread is ready for it. */
  run(model: string, most: number, input: () => Values): Promise<Values> {
    let lane = this.lanes.get(model);
    if (!lane) this.lanes.set(model, lane = { model, most, threads: [], waiting: [] });
    lane.most = most;
    return new Promise((resolve, reject) => {
      lane.waiting.push({ input, resolve, reject });
      this.hand(lane);
    });
  }

  /** Drop whatever is still waiting for a thread. Runs under way end by themselves. */
  drop() {
    for (const lane of this.lanes.values()) for (const job of lane.waiting.splice(0)) job.reject(new Error("Nothing waits for this run any more."));
  }

  private hand(lane: Lane) {
    while (lane.waiting.length) {
      const usable = lane.threads.slice(0, lane.most);
      let thread = usable.reduce<Thread | undefined>((best, t) => best && best.jobs.length <= t.jobs.length ? best : t, undefined);
      const another = (!thread || thread.jobs.length > 0) && usable.length < lane.most;
      if (!another && (!thread || thread.jobs.length >= IN_HAND)) return;
      const job = lane.waiting.shift()!;
      try {
        if (another || !thread) lane.threads.push(thread = this.start(lane));
        const { data, dims } = job.input();
        thread.worker.postMessage({ data, dims }, [data.buffer]);
        thread.jobs.push(job);
      } catch (error) { job.reject(error as Error); }
    }
  }

  private start(lane: Lane): Thread {
    const worker = new Worker(THREAD, { eval: true, workerData: { runtime: this.runtime, model: lane.model, options: this.options } });
    const thread: Thread = { worker, jobs: [] };
    worker.on("message", (answer: Values & { error?: string }) => {
      const job = thread.jobs.shift()!;
      if (answer.error === undefined) job.resolve(answer);
      else job.reject(new Error(answer.error));
      this.hand(lane);
    });
    let why = new Error("A thread that ran a model stopped.");
    worker.on("error", error => { why = error as Error; });
    // Another would go the same way, so nothing is left waiting for it.
    worker.once("exit", () => {
      lane.threads.splice(lane.threads.indexOf(thread), 1);
      for (const job of [...thread.jobs.splice(0), ...lane.waiting.splice(0)]) job.reject(why);
    });
    return thread;
  }
}
