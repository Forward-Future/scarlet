import { FfmpegError } from "../render/ffmpeg.js";
import { taskFailureReason } from "../telemetry/failureReason.js";

export function localWorkerCrash(error: unknown): boolean {
  const worker = error instanceof Error && error.cause instanceof FfmpegError ? error.cause : error;
  if (!(worker instanceof FfmpegError)) return false;
  // A Metal allocation failure can end with "failed to load model" even when the weights are intact.
  if (/ggml_metal[^\n]*(?:failed to allocate|out of memory|device lost)/i.test(worker.stderr)) return true;
  return taskFailureReason({ kind: "transcribe", error: worker.message }, worker.stderr) === "crashed";
}
