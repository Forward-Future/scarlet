import { FfmpegError } from "../render/ffmpeg.js";
import { taskFailureReason } from "../telemetry/failureReason.js";

export function localWorkerFailure(error: unknown) {
  const worker = error instanceof Error && error.cause instanceof FfmpegError ? error.cause : error;
  if (!(worker instanceof FfmpegError)) return;
  // A Metal allocation failure can end with "failed to load model" even when the weights are intact.
  if (/ggml_metal[^\n]*(?:failed to allocate|out of memory|device lost)/i.test(worker.stderr)) return "crashed";
  return taskFailureReason({ kind: "transcribe", error: worker.message }, worker.stderr);
}

/** FFmpeg can report a resource shortage as an ordinary exit rather than dying by signal. */
export function retryableDecodeFailure(error: unknown) {
  const reason = localWorkerFailure(error);
  return reason === "crashed" || (reason === "ffmpeg_error" && error instanceof FfmpegError
    && /pthread_create failed|resource temporarily unavailable|cannot allocate memory/i.test(error.stderr));
}
