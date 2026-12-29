// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { localApi } from "./client";
import { openLocalDictation } from "./localDictation";

afterEach(() => vi.restoreAllMocks());

it("bounds preview work, skips silence and never promotes partial words to a final transcript", async () => {
  let resolve!: (result: { text: string }) => void;
  const read = vi.spyOn(localApi(), "speechToText").mockImplementation(() => new Promise(done => { resolve = done; }));
  const update = vi.fn();
  const stream = openLocalDictation(16_000, update)!;
  stream.showPreview!(true);
  const chunk = new Float32Array(16_000);
  stream.write(chunk);
  expect(read).not.toHaveBeenCalled();
  for (let i = 0; i < 15; i++) stream.write(chunk.fill(.2));
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]![1]).toMatchObject({ local: "preview" });
  resolve({ text: "First" });
  await Promise.resolve();
  expect(update).toHaveBeenCalledWith({ type: "preview", text: "First" });
  for (let i = 0; i < 10; i++) stream.write(chunk);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1]![0].size).toBe(44 + 12 * 32_000);
  await expect(stream.finish(new AbortController().signal)).resolves.toBeUndefined();
  resolve({ text: "Late" });
  await Promise.resolve();
  expect(update).toHaveBeenCalledOnce();
});

it("discards a pending preview and stops reading after cancel", async () => {
  const read = vi.spyOn(localApi(), "speechToText").mockResolvedValue({ text: "Discard" });
  const update = vi.fn();
  const stream = openLocalDictation(16_000, update)!;
  stream.showPreview!(true);
  stream.write(new Float32Array(16_000).fill(.1));
  stream.cancel();
  expect(read.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  await Promise.resolve();
  expect(update).not.toHaveBeenCalled();
});

it("reads a hidden recording once during a pause, and immediately when revealed", async () => {
  const read = vi.spyOn(localApi(), "speechToText").mockResolvedValue({ text: "Cut the pause" });
  const stream = openLocalDictation(16_000, vi.fn())!;
  const talk = new Float32Array(16_000).fill(.1);
  const quiet = new Float32Array(16_000);
  stream.write(talk);
  expect(read).not.toHaveBeenCalled();
  stream.write(quiet);
  await Promise.resolve();
  stream.write(quiet);
  expect(read).toHaveBeenCalledOnce();
  stream.write(talk);
  stream.showPreview!(true);
  expect(read).toHaveBeenCalledTimes(2);
});
