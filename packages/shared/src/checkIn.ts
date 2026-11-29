import { z } from "zod/v3";

/**
 * The editor's setting for how much Scarlet checks with them. It names the kinds of cut a pass brings them, never a
 * number of them: asked for a share of its cuts, a pass filled it with doubts it could have heard for itself and with
 * cuts that were fine, and the editor changed 5 of the 125 applied edits it flagged, as often as the ones it didn't (13
 * of 375; 2026-11-19 to 2026-11-29). The kinds are the editor's and the judgment is the model's: nothing here judges a cut.
 */
export const CheckIn = z.enum(["less", "balanced", "more"]);
export type CheckIn = z.infer<typeof CheckIn>;

/**
 * The cuts each step brings the editor, in the prompt's words. Each step brings what the one before it does and more.
 * A cut's sound comes first because the run can settle it by ear; what a dropped take said, only the editor can.
 */
export const CHECK_IN_REASONS: Record<CheckIn, string> = {
  less: "a cut that still plays wrong once you have heard it, or whose sound you doubt and couldn't hear",
  balanced: "a cut that still plays wrong once you have heard it, or whose sound you doubt and couldn't hear; and a cut that dropped a delivery saying something the one you kept doesn't, such as another fact, claim, example or meaning, which only the editor can weigh",
  more: "a cut that still plays wrong once you have heard it, or whose sound you doubt and couldn't hear; a cut that dropped a delivery saying something the one you kept doesn't, such as another fact, claim, example or meaning; and a cut that chose between deliveries saying the same thing, on pace, emphasis or wording",
};

/** The same kinds in the editor's words, for Settings. */
export const CHECK_IN_KINDS: Record<CheckIn, string> = {
  less: "a cut that still sounds wrong once it has listened",
  balanced: "a cut that still sounds wrong once it has listened, or that leaves out a take saying something the kept one doesn’t",
  more: "a cut that still sounds wrong once it has listened, that leaves out a take saying something the kept one doesn’t, or that picked between takes on taste",
};

/**
 * How many of the repeated lines a pass would leave in it stages for the editor, from the top of its order by how
 * likely each is a restart. A kept repeat plays on and is never shown, so these are its only way to them; as calls they
 * are worth the editor's time (they changed 15 of 43 calls; 2026-11-19 to 2026-11-29), so this stays a share.
 */
export const CHECK_IN_SHARE: Record<CheckIn, string> = { less: "about one in ten", balanced: "about one in four", more: "about half" };
