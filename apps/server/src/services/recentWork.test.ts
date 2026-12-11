import { expect, it, vi } from "vitest";
import { RecentWork } from "./recentWork.js";

it("starts slow work once, says when it isn't ready, and gives the result to the ask that comes back", async () => {
  const work = new RecentWork<string>();
  let runs = 0;
  let finish!: (value: string) => void;
  const make = () => { runs++; return new Promise<string>(done => { finish = done; }); };
  expect(await work.get("clip", make, 0)).toBeUndefined();
  expect(await work.get("clip", make, 0)).toBeUndefined();
  expect(runs).toBe(1);
  const waiting = work.get("clip", make, 5_000);
  finish("made");
  expect(await waiting).toBe("made");
  expect(await work.get("clip", make, 0)).toBe("made");
  expect(runs).toBe(1);
});

it("forgets work that failed, so the next ask runs it again and hears why", async () => {
  const work = new RecentWork<string>();
  let runs = 0;
  const make = async () => { runs++; throw new Error("no picture"); };
  await expect(work.get("clip", make, 1_000)).rejects.toThrow("no picture");
  await expect(work.get("clip", make, 1_000)).rejects.toThrow("no picture");
  expect(runs).toBe(2);
});

it("keeps only the latest few results", async () => {
  const work = new RecentWork<string>(60_000, 2);
  const runs: string[] = [];
  const make = (name: string) => async () => { runs.push(name); return name; };
  for (const name of ["a", "b", "c"]) expect(await work.get(name, make(name), 1_000)).toBe(name);
  expect(await work.get("c", make("c"), 0)).toBe("c");
  expect(await work.get("a", make("a"), 1_000)).toBe("a");
  expect(runs).toEqual(["a", "b", "c", "a"]);
});

// Watches run side by side: a fourth asked while three were still being made pushed the first out, and the ask that
// came back for it started it again from the beginning (2026-11-30).
it("never lets go of a run still going, however many are asked at once", async () => {
  const work = new RecentWork<string>(60_000, 3);
  const finish: Array<(v: string) => void> = [];
  let started = 0;
  const make = () => { started++; return new Promise<string>(done => finish.push(done)); };
  for (const key of ["a", "b", "c", "d"]) expect(await work.get(key, make, 0)).toBeUndefined();
  expect(started).toBe(4);
  // Asked again, the first is still the run under way, not a new one.
  expect(await work.get("a", make, 0)).toBeUndefined();
  expect(started).toBe(4);
  finish.forEach((done, i) => done(`clip ${i}`));
  expect(await work.get("a", make, 10)).toBe("clip 0");
  expect(started).toBe(4);
});

it("releases the expiry timer retaining each evicted clip", async () => {
  vi.useFakeTimers();
  try {
    const work = new RecentWork<Buffer>(60_000, 2);
    for (const key of ["a", "b", "c", "d"]) await work.get(key, async () => Buffer.from(key), 1_000);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
