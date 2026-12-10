import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ScarletClient, Task } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { z } from "zod/v3";
import { describeError, json, type ToolRegistrar } from "./tool-result.js";

type Wait = "none" | "ready" | "transcribed";
interface FileResult {
  mediaId?: string;
  name?: string;
  kind?: MediaAsset["kind"];
  duration?: number;
  status: "ready" | "ingesting" | "failed" | "unknown";
  reason?: string;
  deduplicatedFrom?: string;
  transcribed?: boolean;
  timedOut?: boolean;
}

function summarize(media: MediaAsset): FileResult {
  const { id: mediaId, name, kind, duration, status = "ready" } = media;
  const reason = media.missing ? "Source file missing. Locate it in Scarlet."
    : status === "failed" ? media.error || "Scarlet could not read this file." : undefined;
  return { mediaId, name, kind, duration, status: reason ? "failed" : status, reason,
    ...(media.transcriptId && { transcribed: true }) };
}

function failure(result: FileResult, error: unknown, signal: AbortSignal) {
  if (signal.aborted && signal.reason?.name === "TimeoutError") {
    result.timedOut = true;
    result.reason = result.mediaId ? "Timed out. Continue with media_wait." : "Import timed out. Retry the path to check whether it was added.";
  } else {
    result.status = "failed";
    result.reason = signal.aborted ? "The request or project session was closed." : describeError(error);
  }
}

type Transcription = Pick<Task, "id" | "state" | "error">;

/** Observe the original job. Preparing a transcript here could retry a failed job or start a paid one. */
async function waitForWords(client: ScarletClient, job: Transcription, signal: AbortSignal, result: FileResult) {
  try {
    let waited = true;
    while (job.state === "running" || job.state === "queued" || job.state === "claimed") {
      signal.throwIfAborted();
      if (!waited) await delay(1000, undefined, { signal });
      const response = await client.waitForTranscription(job.id, signal);
      // Words are readable before final alignment finishes.
      if ((response.task.progress?.words?.fraction ?? 0) >= 1) {
        result.transcribed = true;
        return;
      }
      job = response.task;
      waited = !!response.waited;
    }
    if (job.state === "done") result.transcribed = true;
    else {
      result.status = "failed";
      result.reason = job.error || `Transcription ${job.state}.`;
    }
  } catch (error) {
    failure(result, error, signal);
  }
}

/** One deadline for every file. Only ingest and the short gap before a transcription starts need polling. */
async function settle(client: ScarletClient, projectId: string, rows: FileResult[], until: Wait, signal: AbortSignal) {
  const pending = new Map<string, FileResult>();
  for (const row of rows) {
    if (row.mediaId && row.status !== "failed" && until !== "none" &&
        (row.status !== "ready" || (until === "transcribed" && !row.transcribed))) pending.set(row.mediaId, row);
  }
  const results = new Map(pending);
  const jobs: Promise<void>[] = [];
  try {
    while (pending.size) {
      signal.throwIfAborted();
      const { media, transcriptions } = await client.mediaStatus(projectId, [...pending.keys()], until === "transcribed", signal);
      const byId = new Map(media.map(m => [m.id, m]));
      for (const [id, row] of pending) {
        const asset = byId.get(id);
        if (!asset) {
          row.status = "failed";
          row.reason = "Media not found in this project.";
        } else {
          Object.assign(row, summarize(asset));
          if (row.status === "ingesting") continue;
          if (until === "transcribed" && row.status === "ready" && !row.transcribed) {
            row.transcribed = false;
            const job = transcriptions && Object.hasOwn(transcriptions, id) ? transcriptions[id] : undefined;
            if (asset.kind === "image" || asset.hasAudio === false) {
              row.status = "failed";
              row.reason = "This file has no audio to transcribe.";
            } else if (job) jobs.push(waitForWords(client, job, signal, row));
            else if (asset.transcriptionOnImport && transcriptions) continue;
            else {
              row.status = "failed";
              row.reason = "No transcription scheduled. Use media_manage with action transcribe.";
            }
          }
        }
        pending.delete(id);
      }
      if (pending.size) await delay(1000, undefined, { signal });
    }
  } catch (error) {
    for (const row of pending.values()) failure(row, error, signal);
  }
  await Promise.all(jobs);
  const media = rows.map(row => {
    const result = row.mediaId && results.get(row.mediaId);
    return result ? { ...result, deduplicatedFrom: row.deduplicatedFrom } : row;
  });
  return { projectId, timedOut: media.some(row => row.timedOut), media };
}

export function registerMediaImportTools(tool: ToolRegistrar, client: ScarletClient, projectId: string, waitLeft: (margin: number) => number) {
  const session = new AbortController();
  const timeoutSeconds = z.number().positive().optional().describe("Seconds for the entire batch including import approval, capped by the client’s tool deadline. Defaults to that deadline.");
  function deadline(seconds = Infinity, call?: AbortSignal) {
    const timeout = AbortSignal.timeout(Math.ceil(Math.min(seconds, waitLeft(2)) * 1000));
    return AbortSignal.any(call ? [timeout, session.signal, call] : [timeout, session.signal]);
  }

  tool("media_import",
    "Add local audio, video or image files to the selected project. Scarlet checks folder access and may ask the editor for permission. Returns one result per path in order, including mediaId, duration in seconds when known, status, deduplicatedFrom for existing files and reasons for failures. Use media_wait to continue after a timeout.",
    {
      paths: z.array(z.string().min(1).max(32767)).min(1).max(100).describe("Absolute file paths on the computer running Scarlet."),
      wait: z.enum(["none", "ready", "transcribed"]).optional().describe("none returns after registration, ready waits for ingest (default), transcribed also waits for readable words without starting transcription."),
      timeoutSeconds,
    },
    async ({ paths, wait = "ready", timeoutSeconds }, call) => {
      const signal = deadline(timeoutSeconds, call);
      const files = new Map<string, FileResult>();
      const rows: FileResult[] = [];
      // An approval for one file can cover its siblings. Never open concurrent prompts for the batch.
      for (const path of paths) {
        const existing = files.get(path);
        if (existing) {
          rows.push({ ...existing, deduplicatedFrom: existing.mediaId });
          continue;
        }
        if (signal.aborted) {
          rows.push({ name: win32.basename(path), status: "failed", timedOut: signal.reason?.name === "TimeoutError",
            reason: "Import not attempted. The batch ended before this file. Retry the path." });
          continue;
        }
        let row: FileResult;
        try {
          const { media, deduplicatedFrom } = await client.importLocalMedia(projectId, path, signal);
          row = { ...summarize(media), deduplicatedFrom };
        } catch (error) {
          row = { name: win32.basename(path), status: "unknown" };
          failure(row, error, signal);
        }
        files.set(path, row);
        rows.push(row);
      }
      return json(await settle(client, projectId, rows, wait, signal));
    });

  tool("media_wait",
    "Wait for specific files in the selected project. Returns each file’s status in input order, with failure reasons and timedOut on unfinished files. Repeat with those mediaIds to continue. Does not start or retry transcription.",
    {
      mediaIds: z.array(z.string().min(1).max(128)).min(1).max(100),
      until: z.enum(["ready", "transcribed"]).optional().describe("Wait for ingest (ready, default) or for readable transcript words (transcribed)."),
      timeoutSeconds,
    },
    async ({ mediaIds, until = "ready", timeoutSeconds }, call) =>
      json(await settle(client, projectId, mediaIds.map(mediaId => ({ mediaId, status: "unknown" })), until, deadline(timeoutSeconds, call))));

  return {
    close: () => session.abort(),
    deadline,
    async replacement(id: string | undefined, path: string | undefined, until: Wait, signal: AbortSignal) {
      const row: FileResult = path ? summarize((await client.importLocalMedia(projectId, path, signal)).media)
        : { mediaId: id, status: "unknown" };
      return (await settle(client, projectId, [row], until, signal)).media[0]!;
    },
  };
}
