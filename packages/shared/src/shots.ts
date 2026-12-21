/** Keeping a moment's look, when the editor asks for one to be saved. */
import { z } from "zod/v3";
import { Id, Seconds, SHOT_LIMITS } from "@scarlet/timeline";

/** One of a shot's pictures, where what changes on it from one use to the next can't be told from its page. */
export const SaveShotPicture = z.object({
  mediaId: Id,
  /** It looks the same every time: a frame, a logo, a shade. */
  same: z.boolean().optional(),
  /** What the shot calls it. */
  name: z.string().trim().min(1).max(SHOT_LIMITS.layerName).optional(),
  /** The settings of its design that are part of the look, by name. Its single words and numbers when absent. */
  settings: z.array(z.string().trim().min(1).max(60)).max(SHOT_LIMITS.fields).optional(),
  /** For a page drawn from no saved design: a name for each thing that changes, and its exact text or file on the page. */
  changes: z.record(z.string().regex(/^[A-Za-z][\w-]{0,39}$/, "Name each one with letters, digits, _ or -"), z.string().min(1).max(4000)).optional(),
});
export type SaveShotPicture = z.infer<typeof SaveShotPicture>;

/** A stretch of a saved version to keep the look of. */
export const SaveShotRequest = z.object({
  name: z.string().trim().min(1).max(SHOT_LIMITS.name),
  /** The kind of moment it is for, in a sentence. */
  when: z.string().trim().min(1).max(SHOT_LIMITS.when),
  from: Seconds, to: Seconds,
  /** A second in the stretch where it has settled, when that isn't where the most of it is up and still. */
  at: Seconds.optional(),
  /** The project's latest when absent. */
  version: Id.optional(),
  camera: Id.optional(), screen: Id.optional(),
  /** The saved shot this is the new look of, by id or name. */
  replaces: z.string().trim().min(1).max(120).optional(),
  pictures: z.array(SaveShotPicture).max(SHOT_LIMITS.layers).optional(),
  /** The style it goes in, by id or name: the one the request works in when absent. */
  styleGuideId: z.string().trim().min(1).max(120).optional(),
  /** Seconds to wait for the presenter to be found in the recordings, when they haven't been looked at yet. */
  wait: z.number().finite().min(0).max(240).optional(),
});
export type SaveShotRequest = z.infer<typeof SaveShotRequest>;

/** What keeping a shot came to. `notes` says how it was read, so the caller can put a wrong guess right. */
export interface SavedShotResult { shot: { id: string; name: string; when: string; layers: string[] }; styleGuide: { id: string; name: string }; replaced?: boolean; notes: string[] }
