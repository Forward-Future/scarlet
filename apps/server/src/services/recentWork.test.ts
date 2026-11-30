import { expect, it } from "vitest";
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
