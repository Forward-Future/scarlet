import type { UsageCheckpoint } from "@scarlet/shared";
import { localApi } from "./client";

/** Even in a linked project, the local engine owns this editor's reporting preference.
 * A missing client during startup or a failed request must never block an action. */
export async function recordCheckpoint(body: UsageCheckpoint): Promise<void> {
  try {
    await localApi().recordCheckpoint(body);
  } catch { /* Best effort, like edit review decisions. */ }
}
