import { z } from "zod/v3";

/** A stretch of a finished edit that should have something else on picture, by the editor's words, skills and style. */
export const LayoutFinding = z.object({
  /** Timeline seconds of the version it was read on. */
  start: z.number().finite().min(0),
  end: z.number().finite().min(0),
  /** What should fill the picture there: the speaker, the speaker with a card, side by side, or a page with or without the speaker small in it. */
  layout: z.string().trim().min(1).max(60),
  /** What is in it. */
  shows: z.string().trim().max(400).optional().catch(undefined),
  check: z.string().trim().min(1).max(400),
  /** The words of the editor's it follows. */
  rule: z.string().trim().max(400).optional().catch(undefined),
});
export type LayoutFinding = z.infer<typeof LayoutFinding>;

/** What the run that placed the pictures heard back from a fresh look at them (`POST /projects/:id/layout-check`). */
export type LayoutCheckResult =
  | { state: "read"; layouts: LayoutFinding[] }
  | { state: "reading" }
  | { state: "unavailable"; reason: string };
