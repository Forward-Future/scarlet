import { z } from "zod/v3";

/**
 * The editor's setting for how much Scarlet checks with them. It names the kinds of cut and kept repeat a pass brings
 * them, never a number, share or quota: asked for a share of its cuts (2026-11-19 to 2026-11-29) or kept repeats
 * (until 2026-12-02), a pass filled the quota with cuts that were fine and lines said twice on purpose for emphasis.
 * The kinds are the editor's and the judgment is the model's: nothing here judges a cut or sets a quota.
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

/**
 * Which repeated lines a pass would leave in each step stages for the editor, by kind and never a share or quota.
 * Deliberate emphasis, rhetorical questions, callbacks, parallel phrasing and ordinary grammar stay kept without asking.
 */
export const CHECK_IN_REPEAT_REASONS: Record<CheckIn, string> = {
  less: "a repeat that still looks like a plain accidental stumble or restart you couldn't settle cleanly",
  balanced: "a repeat where you genuinely can't tell whether the speaker accidentally restarted or retried the line rather than meaning it",
  more: "a repeat where you genuinely can't tell whether it was an accidental restart or retake, or where cutting a repeated phrasing is a pacing call for the editor",
};

/** The same kinds in the editor's words, for Settings. */
export const CHECK_IN_KINDS: Record<CheckIn, string> = {
  less: "a cut that still sounds wrong once it has listened, or a repeated line that looks like an accidental stumble it couldn’t cut cleanly",
  balanced: "a cut that still sounds wrong once it has listened, a cut that leaves out a take saying something the kept one doesn’t, or a repeated line it genuinely can’t tell was accidental rather than meant for emphasis",
  more: "a cut that still sounds wrong once it has listened, a cut that leaves out a take saying something the kept one doesn’t, a cut that picked between takes on taste, or a repeated line you might want to tighten on taste",
};
