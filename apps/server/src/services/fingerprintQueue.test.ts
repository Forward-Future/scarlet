import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fingerprintInTurn } from "./fingerprintQueue.js";

const GB = 1e9;
let clock: number, engine: object, started: string[], reads: Map<string, { told: (bytes: number) => void; end: () => void; fail: (error: Error) => void }>;
beforeEach(() => {
  clock = 0; engine = {}; started = []; reads = new Map();
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => vi.restoreAllMocks());

function add(name: string, signal = new AbortController().signal) {
  const done = fingerprintInTurn(engine, signal, told => new Promise<string>((resolve, reject) => {
    started.push(name);
    reads.set(name, { told, end: () => resolve(name), fail: reject });
  }));
  done.catch(() => {});
  return done;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
/** The recording has come in up to `bytes`, `seconds` after the last thing that happened. */
async function read(name: string, bytes: number, seconds: number) {
  await settle();
  clock += seconds * 1000;
  reads.get(name)!.told(bytes);
  await settle();
}

it("reads one recording at a time from a drive with no speed to spare", async () => {
  const first = add("first"), second = add("second"), third = add("third");
  await read("first", 1 * GB, 2);
  await read("first", 3 * GB, 4);
  expect(started).toEqual(["first"]);
  reads.get("first")!.end();
  expect(await first).toBe("first");
  await settle();
  expect(started).toEqual(["first", "second"]);
  reads.get("second")!.end();
  await second;
  await settle();
  reads.get("third")!.end();
  expect(await third).toBe("third");
});

it("starts a second beside one that comes in fast, and never a third", async () => {
  const first = add("first");
  add("second"); add("third");
  // The first few megabytes can come from memory, so they say little about the drive.
  await read("first", 0.1 * GB, 0.05);
  expect(started).toEqual(["first"]);
  await read("first", 0.9 * GB, 0.4);
  expect(started).toEqual(["first", "second"]);
  await read("second", 0.9 * GB, 0.4);
  await read("first", 1.8 * GB, 0.1);
  expect(started).toEqual(["first", "second"]);
  reads.get("first")!.end();
  await first;
  await settle();
  expect(started).toEqual(["first", "second", "third"]);
});

it("reads one at a time from an outside drive as fast as its port, where two would share that speed", async () => {
  add("first"); add("second");
  // 1 GB a second, about what a 10 Gb/s port brings in.
  for (const gb of [1, 2, 3, 4]) await read("first", gb * GB, 1);
  expect(started).toEqual(["first"]);
});

it("goes by how a recording is coming in now, not how it began", async () => {
  add("first");
  await read("first", 1 * GB, 0.4);
  await read("first", 2 * GB, 5);
  add("second");
  await settle();
  expect(started).toEqual(["first"]);
  await read("first", 3 * GB, 0.4);
  expect(started).toEqual(["first", "second"]);
});

it("lets a paused recording go at once, and the one behind it keeps its turn", async () => {
  const paused = new AbortController(), first = add("first"), second = add("second", paused.signal);
  add("third");
  const reason = new Error("The project was paused.");
  paused.abort(reason);
  await expect(second).rejects.toBe(reason);
  await settle();
  expect(started).toEqual(["first"]);
  reads.get("first")!.end();
  await first;
  await settle();
  expect(started).toEqual(["first", "third"]);
  await expect(add("late", paused.signal)).rejects.toBe(reason);
});

it("goes on to the next after one that can't be read, and keeps each engine's turns apart", async () => {
  const first = add("first");
  add("second");
  await settle();
  reads.get("first")!.fail(new Error("The drive was unplugged."));
  await expect(first).rejects.toThrow("The drive was unplugged.");
  await settle();
  expect(started).toEqual(["first", "second"]);
  engine = {};
  add("elsewhere");
  await settle();
  expect(started).toEqual(["first", "second", "elsewhere"]);
});
