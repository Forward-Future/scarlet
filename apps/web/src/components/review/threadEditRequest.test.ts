// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../lib/client";
import { requestThreadEdits } from "./threadEditRequest";

type ThreadEdits = Awaited<ReturnType<typeof api.threadEdits>>;
type Answer = { resolve(edits: ThreadEdits): void; reject(error: Error): void };
let asked: ({ thread: string; before: unknown } & Answer)[];
let thread: string;
let ids = 0;

const list = (version: string): ThreadEdits => ({ version, edits: [] });
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

beforeEach(() => {
  asked = [];
  thread = `thread-${ids++}`;
  vi.spyOn(api, "threadEdits").mockImplementation((_project, id, before) => new Promise((resolve, reject) => {
    asked.push({ thread: id, before, resolve, reject });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const read = (key: string, before?: { changeId: string; spot: number }) => requestThreadEdits(thread + key, "prj", thread, before);

it("reads a list once more after a saved edit's burst of changes, not once for each", async () => {
  const change = read("change"), approval = read("approval"), head = read("head");
  expect(read("change")).toBe(change);
  expect(asked).toHaveLength(1);
  asked[0]!.resolve(list("old"));
  expect((await change).version).toBe("old");
  await settle();
  // Sent after everything the last name stands for, so it answers for all of it.
  expect(asked).toHaveLength(2);
  asked[1]!.resolve(list("new"));
  expect((await approval).version).toBe("new");
  expect((await head).version).toBe("new");
  await settle();
  expect(asked).toHaveLength(2);
});

it("reads at once again when none is out", async () => {
  const first = read("a");
  asked[0]!.resolve(list("1"));
  await first;
  await settle();
  void read("b");
  expect(asked).toHaveLength(2);
});

it("keeps one more behind a second read too", async () => {
  void read("a");
  const b = read("b");
  asked[0]!.resolve(list("1"));
  await settle();
  const c = read("c"), d = read("d");
  expect(asked).toHaveLength(2);
  asked[1]!.resolve(list("2"));
  expect((await b).version).toBe("2");
  await settle();
  expect(asked).toHaveLength(3);
  asked[2]!.resolve(list("3"));
  expect(await Promise.all([c, d]).then(all => all.map(result => result.version))).toEqual(["3", "3"]);
});

it("doesn't hold back another request's list, or a cut's own comparison", () => {
  void read("a");
  void requestThreadEdits(thread + "other", "prj", thread + "-other");
  void read("cut", { changeId: "chg", spot: 1 });
  expect(asked.map(({ thread: id, before }) => [id === thread, before])).toEqual([[true, "list"], [false, "list"], [true, { changeId: "chg", spot: 1 }]]);
});

it("reads again after one that failed", async () => {
  const first = read("a"), second = read("b");
  asked[0]!.reject(new Error("restarting"));
  await expect(first).rejects.toThrow("restarting");
  await settle();
  asked[1]!.resolve(list("new"));
  expect((await second).version).toBe("new");
});

it("doesn't wait for ever on a read that never answers", async () => {
  vi.useFakeTimers();
  void read("a");
  const second = read("b");
  await vi.advanceTimersByTimeAsync(14_000);
  expect(asked).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(asked).toHaveLength(2);
  asked[1]!.resolve(list("new"));
  expect((await second).version).toBe("new");
});
