/** Keeping a moment's look: the editor's yes to a finished shot, or their asking for one to be saved. */
import { z } from "zod/v3";
import { Id, Seconds, SHOT_LIMITS, type ShotLook } from "@scarlet/timeline";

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

/**
 * A finished shot Scarlet asks the editor about, at the end of the request that made it. Its layout and picture wait
 * with the project, and nothing is saved until they say yes.
 */
export const ShotOffer = z.object({
  id: Id,
  name: SaveShotRequest.shape.name,
  when: SaveShotRequest.shape.when,
  /** The saved shot a yes gives this new look. */
  replaces: z.object({ id: Id, name: z.string() }).optional(),
  /** The style a yes puts it in, as it was offered. A new one when the editor has none. */
  styleGuide: z.object({ id: Id, name: z.string() }).optional(),
  /** Where it is in the video, on the version it was read from. */
  version: Id, from: Seconds, to: Seconds, at: Seconds,
  state: z.enum(["offered", "saved", "declined"]),
  /** Where a yes put it. */
  saved: z.object({ styleGuideId: Id, styleGuideName: z.string(), shotId: Id }).optional(),
  createdAt: z.string().datetime(),
});
export type ShotOffer = z.infer<typeof ShotOffer>;

export const AnswerShotOfferRequest = z.object({ save: z.boolean() });
export type AnswerShotOfferRequest = z.infer<typeof AnswerShotOfferRequest>;

/** What keeping or offering a shot came to. `notes` says how it was read, so the caller can put a wrong guess right. */
export interface SavedShotResult { shot: { id: string; name: string; when: string; layers: string[] }; styleGuide: { id: string; name: string }; replaced?: boolean; notes: string[] }
/** `look` tells whether a later save changed what was offered. `dropped` names earlier offers of the request there was no more room for. */
export interface OfferedShotResult { offer: ShotOffer; look: ShotLook; layers: string[]; notes: string[]; dropped?: string[] }
