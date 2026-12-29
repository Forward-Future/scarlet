import { setTimeout as delay } from "node:timers/promises";
import type { GooglePhotosSession, ScarletClient } from "@scarlet/shared";
import { z } from "zod/v3";
import { json, type ToolRegistrar } from "./tool-result.js";

export function registerGooglePhotosTools(tool: ToolRegistrar, client: ScarletClient, projectId: string,
  deadline: (seconds?: number, call?: AbortSignal) => AbortSignal) {
  // The engine owns the session and enforces its project. Keep only the interval for the most recent picker.
  let lastPicker: Pick<GooglePhotosSession, "sessionId" | "pollAfterMs"> | undefined;
  tool("google_photos_picker",
    "Start a Google Photos picker for this project. Give the pickerUri to the editor to choose photos or videos. The editor must confirm the selection in Scarlet’s Media before any download. Use google_photos_wait with the returned sessionId. Videos from Google Photos are transcodes.",
    {},
    async (_, call) => {
      const signal = deadline(undefined, call);
      const { sessionId, pickerUri, pollAfterMs } = await client.startGooglePhotosPicker(projectId, signal);
      signal.throwIfAborted();
      lastPicker = { sessionId, pollAfterMs };
      return json({ projectId, sessionId, pickerUri, pollAfterMs });
    });

  tool("google_photos_wait",
    "Wait for the editor to confirm a Google Photos selection in Scarlet’s Media and for import to finish. Returns the final state and mediaIds of imported files, including partial imports if cancelled or failed. This only reads the session’s status. If timedOut, repeat with the same sessionId. Use media_wait for ingest or transcripts in batches of up to 100 IDs.",
    {
      sessionId: z.string().uuid().describe("The sessionId from google_photos_picker in this project."),
      timeoutSeconds: z.number().finite().positive().optional().describe("Seconds to wait, capped by the client’s tool deadline. Defaults to that deadline."),
    },
    async ({ sessionId, timeoutSeconds }, call) => {
      const signal = deadline(timeoutSeconds, call);
      const interval = lastPicker?.sessionId === sessionId ? Math.max(1000, lastPicker.pollAfterMs) : 3000;
      const target = { projectId, sessionId };
      let state: "waiting" | "importing" = "waiting";
      try {
        while (true) {
          signal.throwIfAborted();
          const result = await client.googlePhotosPickerResult(projectId, sessionId, signal);
          signal.throwIfAborted();
          if (result.state === "done" || result.state === "cancelled" || result.state === "failed") {
            return json({ ...target, state: result.state, mediaIds: result.mediaIds, error: result.error });
          }
          state = result.state;
          await delay(interval, undefined, { signal });
        }
      } catch (error) {
        if (signal.aborted && signal.reason?.name === "TimeoutError") return json({ ...target, state, mediaIds: [], timedOut: true });
        throw error;
      }
    });
}
