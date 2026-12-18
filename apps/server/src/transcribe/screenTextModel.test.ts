import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "scarlet-text-")), standIn = join(dir, "runtime.cjs");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A stand-in for ONNX Runtime. Its finder takes bright pixels for text. Its reader's words are a digest of a line's
 * pixels, its place in its batch and the batch's shape, so a line read in other company reads as something else. Like
 * the real one, it holds its thread for as long as a run takes: until as many readers `meet` as a test asks for, with the
 * finder at its second frame beside them, or while they are `held`, until a file says go.
 */
writeFileSync(standIn, `
  const fs = require("node:fs"), { isMainThread, threadId } = require("node:worker_threads");
  const told = () => JSON.parse(fs.readFileSync(__filename + ".json", "utf8"));
  exports.Tensor = class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } };
  exports.InferenceSession = { create: async (model, options) => ({
    inputNames: ["pixels"], outputNames: ["answer"],
    release: async () => { fs.appendFileSync(__filename + ".released", (model.endsWith("reader") ? "reader" : "finder") + "\\n"); },
    run: async ({ pixels: { data, dims } }) => {
      const { meet, held, fails } = told(), reads = model.endsWith("reader"), from = Date.now();
      if (fails === "threads" ? !isMainThread : model.endsWith(fails)) throw new Error("The model failed.");
      if (fails === "leaves" && !isMainThread) process.exit(3);
      if (fails === "long lines" && !isMainThread && reads && dims[3] > 1600) throw new Error("The model failed.");
      const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      const until = holds => { for (const end = Date.now() + 20000; !holds() && Date.now() < end;) pause(); };
      fs.appendFileSync(__filename + ".begun", reads ? "r" : "f");
      const begun = kind => fs.readFileSync(__filename + ".begun", "utf8").split(kind).length - 1;
      if (meet && (reads || begun("f") > 1)) { until(() => begun("r") >= meet && begun("f") > 1); pause(); }
      if (held && reads && !isMainThread) until(() => fs.existsSync(__filename + ".go"));
      let answer;
      if (!reads) answer = { data: Float32Array.from({ length: dims[2] * dims[3] }, (_, i) => data[i] > 0 ? 0.9 : 0.1), dims: [1, 1, dims[2], dims[3]] };
      else {
        const [n, , high, wide] = dims, size = data.length / n, steps = 16, classes = 18;
        answer = { data: new Float32Array(n * steps * classes), dims: [n, steps, classes] };
        for (let k = 0; k < n; k++) {
          let digest = 2166136261 ^ n ^ wide << 8 ^ k << 24;
          for (let i = k * size; i < (k + 1) * size; i++) digest = Math.imul(digest ^ Math.round(data[i] * 1e6), 16777619);
          for (let s = 0; s < 8; s++) {
            answer.data[(k * steps + 2 * s) * classes + 1 + (digest >>> 4 * s & 15)] = 0.8 + s / 100;
            answer.data[(k * steps + 2 * s + 1) * classes] = 1;
          }
        }
      }
      fs.appendFileSync(__filename + ".log", JSON.stringify({ reads, dims, thread: threadId, main: isMainThread, from, to: Date.now(), cores: options.intraOpNumThreads, spins: options.extra?.session?.intra_op?.allow_spinning !== "0" }) + "\\n");
      return { answer };
    } }) };
`);
vi.mock("./uhm.js", async importOriginal => ({ ...await importOriginal<object>(), runtimePath: () => standIn, loadRuntime: () => createRequire(standIn)(standIn) }));

const WIDTH = 1000, HEIGHT = 500, letters = join(dir, "letters.txt");
writeFileSync(letters, [..."0123456789abcdef"].join("\n") + "\n");
type Line = { x: number; y: number; wide: number; seed: number };
/** A frame with a line of made-up text wherever one is asked for. */
function frame(lines: readonly Line[]) {
  const rgb = Buffer.alloc(WIDTH * HEIGHT * 3, 20);
  for (const { x, y, wide, seed } of lines) for (let v = 0; v < 8; v++) for (let u = 0; u < wide; u++) {
    const shade = 150 + (Math.imul(seed * 7919 + v * 131 + (u >> 2), 2654435761) >>> 25);
    rgb.fill(shade, ((y + v) * WIDTH + x + u) * 3, ((y + v) * WIDTH + x + u) * 3 + 3);
  }
  return rgb;
}
/** Two columns of eighteen lines, and four lines across both, long enough to be read apart from the others. */
const page = Array.from({ length: 40 }, (_, i): Line => i < 36 ? { x: 10 + 500 * (i % 2), y: 8 + 22 * (i >> 1), wide: 40 + (i * 37) % 400, seed: i }
  : { x: 10, y: 8 + 22 * (i - 18), wide: 900 + i, seed: i });
const other = (at: number, seed: number) => page.map((line, i) => i === at ? { ...line, seed } : line);
/** Three requests of what a recording shows: lines that stay, change, come back, and a page never seen before. */
const requests = [
  [frame(page), frame(other(3, 900)), frame(page), frame(other(17, 901))],
  [frame(page.slice(0, 20)), frame(page.map(line => ({ ...line, seed: line.seed + 500 })))],
  [frame(page), frame([]), frame(page)],
];

type Run = { reads: boolean; dims: number[]; thread: number; main: boolean; from: number; to: number; cores: number; spins: boolean };
const runs = () => readFileSync(standIn + ".log", "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Run);
/** How many readers have to `meet` before any goes on, whether they are `held`, and which run `fails`. */
const tell = (told: { meet?: number; held?: boolean; fails?: string }) => writeFileSync(standIn + ".json", JSON.stringify(told));
/** The models this thread has let go of. */
const released = () => existsSync(standIn + ".released") ? readFileSync(standIn + ".released", "utf8").split("\n").filter(Boolean) : [];
const threads = (list: readonly Run[]) => new Set(list.map(run => run.thread)).size;
const forget = () => { writeFileSync(standIn + ".log", ""); writeFileSync(standIn + ".begun", ""); };
/** The most of these runs under way at one moment. */
const together = (list: readonly Run[]) => Math.max(0, ...list.map(run => list.filter(o => o.from <= run.from && o.to > run.from).length));

beforeEach(() => {
  tell({});
  forget();
  for (const left of [".released", ".go"]) rmSync(standIn + left, { force: true });
  vi.resetModules();
});
/** A helper that has read nothing yet. */
async function helper() {
  const { Sessions } = await import("./uhm.js"), { runScreenTextWorker } = await import("./screenTextModel.js");
  const said: string[] = [], sessions = new Sessions(text => said.push(text));
  const read = (frames: readonly Buffer[], readers?: number) => {
    const file = join(dir, "frames.rgb");
    writeFileSync(file, Buffer.concat(frames));
    return runScreenTextWorker(file, WIDTH, HEIGHT, join(dir, "finder"), join(dir, "reader"), letters, sessions, readers);
  };
  return { read, said };
}
async function readAll(readers?: number) {
  const { read } = await helper(), answers = [];
  for (const frames of requests) answers.push(await read(frames, readers));
  return answers;
}

describe("reading the text on screen with several readers", () => {
  // On Windows one reader reads on the graphics card, and there are never several (lineReaders).
  it.skipIf(process.platform === "win32")("reads the same words in the same batches as one reader does", async () => {
    const alone = await readAll(), batches = runs();
    expect(alone.map(answer => answer.map(lines => lines.length))).toEqual([[40, 40, 40, 40], [20, 40], [40, 0, 40]]);
    expect(new Set(alone[0]![0]!.map(line => line.text)).size).toBe(40);
    expect(batches.every(run => run.main)).toBe(true);
    // A line that comes back is known, so the changed lines and the second page are all there is to read after the first.
    expect(batches.filter(run => run.reads).map(run => run.dims[0])).toEqual([16, 16, 4, 4, 1, 1, 16, 16, 4, 4]);
    for (const readers of [2, 4]) {
      forget();
      vi.resetModules();
      expect(JSON.stringify(await readAll(readers))).toBe(JSON.stringify(alone));
      const inOrder = (list: readonly Run[]) => list.map(run => JSON.stringify([run.reads, run.dims])).sort();
      expect(inOrder(runs())).toEqual(inOrder(batches));
      expect(runs().some(run => run.main)).toBe(false);
      // The model's answers change with the number of cores a run is spread over, in their last digits.
      expect(new Set([...batches, ...runs()].map(run => run.cores)).size).toBe(1);
    }
  });

  it("has as many batches read at once as it may, each on a thread that leaves the cores to the others", async () => {
    tell({ meet: 3 });
    const { read, said } = await helper(), fresh = [page, ...[600, 700, 800].map(by => page.map(line => ({ ...line, seed: line.seed + by })))].map(frame);
    await read(fresh, 3);
    const reading = runs().filter(run => run.reads), finding = runs().filter(run => !run.reads);
    expect([together(reading), threads(reading)]).toEqual([3, 3]);
    expect([together(finding), threads(finding)]).toEqual([1, 1]);
    expect(together(runs())).toBe(4);
    expect(runs().every(run => !run.spins)).toBe(true);
    expect(said).toEqual(["screen text is read 3 batches at once on the CPU"]);
    forget();
    tell({ meet: 2 });
    await read(fresh.map(rgb => Buffer.from(rgb).reverse()), 2);
    expect(threads(runs().filter(run => run.reads))).toBe(2);
  });

  it("goes on with the threads it has once it may only read one batch at a time, since they keep their memory", async () => {
    const alone = await readAll();
    vi.resetModules();
    forget();
    const { read, said } = await helper(), answers = [await read(requests[0]!, 4)];
    forget();
    for (const frames of requests.slice(1)) answers.push(await read(frames, 1));
    expect(JSON.stringify(answers)).toBe(JSON.stringify(alone));
    expect(runs().some(run => run.main)).toBe(false);
    expect([together(runs()), threads(runs().filter(run => run.reads))]).toEqual([1, 1]);
    expect(said).toEqual(["screen text is read 4 batches at once on the CPU"]);
  });

  it.skipIf(process.platform === "win32")("lets go of the models it read with alone before the others load theirs", async () => {
    const { read } = await helper();
    await read(requests[0]!, 1);
    expect(released()).toEqual([]);
    await read(requests[1]!, 2);
    expect(released()).toEqual(["finder", "reader"]);
  });

  it.each(["threads", "leaves"])("reads with one again when the others can't (%s), and says so once", async fails => {
    const alone = await readAll();
    vi.resetModules();
    forget();
    tell({ fails });
    const { read, said } = await helper(), answers = [];
    for (const frames of requests) answers.push(await read(frames, 4));
    expect(JSON.stringify(answers)).toBe(JSON.stringify(alone));
    expect(runs().every(run => run.main)).toBe(true);
    expect(said.filter(text => /one batch at a time/.test(text))).toHaveLength(1);
  });

  it("drops what is still waiting for the others once one of them has failed", async () => {
    // The first batch fails, a long line of its own. Three batches of short ones follow on each page.
    const fresh = [frame(page.slice(36, 37)), ...Array.from({ length: 8 }, (_, i) => 600 + 100 * i).map(by => frame(page.slice(0, 36).map(line => ({ ...line, seed: line.seed + by }))))];
    const alone = await (await helper()).read(fresh), batches = runs().filter(run => run.reads).length;
    expect(batches).toBe(25);
    vi.resetModules();
    forget();
    tell({ held: true, fails: "long lines" });
    const { read } = await helper();
    expect(JSON.stringify(await read(fresh, 2))).toBe(JSON.stringify(alone));
    expect(runs().filter(run => run.reads && run.main)).toHaveLength(batches);
    // Of the 24 others, only the four already handed to the two threads are run.
    writeFileSync(standIn + ".go", "");
    const others = () => runs().filter(run => run.reads && !run.main).length;
    await vi.waitFor(() => expect(others()).toBe(4), 20_000);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(others()).toBe(4);
  });

  it("fails the runs that wait for a thread that can't start, and not the helper", async () => {
    const { InferenceCrew } = await import("./inferenceCrew.js"), options: Record<string, unknown> = {}, crew = new InferenceCrew(standIn, options);
    const run = (most: number) => crew.run(join(dir, "finder"), most, () => ({ data: new Float32Array(12), dims: [1, 3, 2, 2] }));
    const first = [run(1), run(1), run(1)];
    // A function can't be handed to another thread, so no other can be started from here on.
    options.broken = () => {};
    expect((await Promise.allSettled([...first, run(2)])).map(done => done.status)).toEqual(["fulfilled", "fulfilled", "rejected", "rejected"]);
  });

  it.each([1, 4])("keeps nothing of a reading that failed (%i at once)", async readers => {
    const alone = (await readAll())[0];
    vi.resetModules();
    const { read } = await helper();
    tell({ fails: "reader" });
    await expect(read(requests[0]!, readers)).rejects.toThrow("The model failed.");
    tell({});
    expect(JSON.stringify(await read(requests[0]!, readers))).toBe(JSON.stringify(alone));
  });
});
