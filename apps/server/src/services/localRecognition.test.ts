import { afterEach, expect, it, vi } from "vitest";
import { FfmpegError } from "../render/ffmpeg.js";
import { AudioLane } from "./audioWork.js";
import { runLocalRecognition } from "./localRecognition.js";

afterEach(() => { vi.useRealTimers(); });

function batch() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const lane = new AudioLane(), policy = new AbortController().signal;
  const crashed = new Error("Couldn’t transcribe.", { cause: new FfmpegError("whisper-cli exited with signal SIGSEGV", [], "") });
  const starts: string[] = [];
  const read = (id: string, error?: Error, options: { projectId?: string; manual?: boolean; signal?: AbortSignal; model?: string } = {}) =>
    runLocalRecognition({ lane, policy, projectId: "one", work: { mediaId: id, kind: "transcript" }, signal: new AbortController().signal,
      model: "whispercpp", more: false, manual: false, log: () => {}, ...options }, async () => {
      starts.push(id);
      if (error) throw error;
      return id;
    }).catch(e => e);
  return { starts, read, crashed };
}

it("backs off after distinct recordings crash without tying up other work, then releases the batch after a successful probe", async () => {
  const { starts, read, crashed } = batch();
  const done = Promise.all(["a", "b", "c", "d", "e", "f"].map((id, i) => read(id, i < 4 ? crashed : undefined)));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(starts).toEqual(["a", "b", "c"]);
  expect(await read("other", undefined, { projectId: "two" })).toBe("other");
  expect(await read("different", undefined, { model: "custom" })).toBe("different");
  await vi.advanceTimersByTimeAsync(20_100);
  expect(starts).toEqual(["a", "b", "c", "other", "different", "d"]);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(await done).toEqual([crashed, crashed, crashed, crashed, "e", "f"]);
});

it("honors cancellation during backoff and a manual retry can release the waiting recordings immediately", async () => {
  const { starts, read, crashed } = batch();
  const cancelled = new AbortController();
  const done = Promise.all([read("a", crashed), read("b", crashed), read("c", crashed), read("d", undefined, { signal: cancelled.signal }), read("e")]);
  await vi.advanceTimersByTimeAsync(1);
  cancelled.abort();
  expect(await read("manual", undefined, { manual: true })).toBe("manual");
  expect(await done).toEqual([crashed, crashed, crashed, cancelled.signal.reason, "e"]);
  expect(starts).toEqual(["a", "b", "c", "manual", "e"]);
});

it("keeps reading the batch after ordinary FFmpeg errors on three different recordings", async () => {
  const { starts, read } = batch();
  const bad = new Error("Couldn’t transcribe.", { cause: new FfmpegError("ffmpeg exited with code 1", [], "Stream map matches no streams") });
  const done = Promise.all([read("a", bad), read("b", bad), read("c", bad), read("d")]);
  await vi.advanceTimersByTimeAsync(1);
  expect(starts).toEqual(["a", "b", "c", "d"]);
  expect(await done).toEqual([bad, bad, bad, "d"]);
});

it("does not delay a batch for bad files, repeated tries on one recording or crashes separated by success", async () => {
  const { starts, read, crashed } = batch();
  const bad = new FfmpegError("ffmpeg exited with code 1", [], "invalid data found");
  await Promise.all([read("a", bad), read("b", bad), read("c", bad), read("d", crashed), read("d", crashed),
    read("d", crashed), read("e", crashed), read("f"), read("g", crashed), read("h")]);
  expect(starts).toHaveLength(10);
});
