// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { flushSaves, nativePreferenceWriter, onFlushSaves, savesSettled, trackSave } from "./pendingSaves";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

it("starts deferred writes once and waits for those already in flight as well as follow-up writes", async () => {
  const first = deferred();
  const last = deferred();
  const write = vi.fn(() => { trackSave(first.promise.then(() => trackSave(last.promise))); });
  const stop = onFlushSaves(write);
  try {
    expect(flushSaves(true)).toBe("saving");
    first.resolve();
    await first.promise;
    expect(flushSaves(false)).toBe("saving");
    expect(write).toHaveBeenCalledTimes(1);
    last.resolve();
    await vi.waitFor(() => expect(flushSaves(false)).toBe("ready"));
  } finally { stop(); }
  expect(flushSaves(true)).toBe("ready");
  expect(write).toHaveBeenCalledTimes(1);
});

it("reports a failed save to the native window and preserves the rejection for its caller", async () => {
  const request = deferred();
  const saving = trackSave(request.promise);
  expect(flushSaves(true)).toBe("saving");
  request.reject(new Error("offline"));
  await expect(saving).rejects.toThrow("offline");
  expect(flushSaves(false)).toBe("failed");
  expect(flushSaves(true)).toBe("ready");
});

it("leaves manual Save choices to the editor and still flushes other fields after a failure", () => {
  window.addEventListener("beforeunload", event => event.preventDefault(), { once: true });
  expect(flushSaves(true)).toBe("unsaved");
  const stop = onFlushSaves(() => { throw new Error("storage unavailable"); });
  const write = vi.fn();
  const remove = onFlushSaves(write);
  try {
    expect(flushSaves(true)).toBe("failed");
    expect(write).toHaveBeenCalledOnce();
  } finally { stop(); remove(); }
});

it("ignores superseded failures and never retries an older snapshot over a new choice", async () => {
  const old = deferred();
  const write = vi.fn(async (_value: string) => {}).mockReturnValueOnce(old.promise);
  const save = nativePreferenceWriter(write);
  save("old");
  save("new");
  expect(flushSaves(true)).toBe("saving");
  old.reject(new Error("disk full"));
  await vi.waitFor(() => expect(flushSaves(false)).toBe("ready"));
  expect(flushSaves(true)).toBe("ready");
  expect(write.mock.calls).toEqual([["old"], ["new"]]);

  write.mockRejectedValueOnce(new Error("disk full"));
  save("changed again");
  await vi.waitFor(() => expect(flushSaves(false)).toBe("failed"));
  save("last choice");
  expect(flushSaves(true)).toBe("saving");
  await vi.waitFor(() => expect(flushSaves(false)).toBe("ready"));
  expect(write.mock.calls).toEqual([["old"], ["new"], ["changed again"], ["last choice"]]);
});

it("waits for the saves on their way and the ones they begin, but no longer than it was given", async () => {
  expect(await savesSettled(1000)).toBe(true);
  const first = deferred(), last = deferred();
  trackSave(first.promise.then(() => trackSave(last.promise)));
  let settled: boolean | undefined;
  void savesSettled(60_000).then(done => { settled = done; });
  first.resolve();
  await first.promise;
  expect(await savesSettled(5)).toBe(false);
  expect(settled).toBeUndefined();
  last.resolve();
  await vi.waitFor(() => expect(settled).toBe(true));
});
