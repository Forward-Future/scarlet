import { z } from "zod/v3";

/**
 * Alpha features in testing before public release.
 * Add one entry here + one boolean in `AlphaFeatures` to gate a new feature; remove it to graduate to public.
 */
export const ALPHA_FEATURES = [
  {
    id: "transitions",
    name: "Expanded transitions & packs",
    description: "Visual transition preview menu, 6 extra pro styles (zoom, blur, light leak, film burn, wipe, spin), custom video packs, and pack support in AI prompts.",
  },
] as const;

export type AlphaFeatureId = (typeof ALPHA_FEATURES)[number]["id"];

export const AlphaFeatures = z.object({
  transitions: z.boolean().default(false),
}).default({ transitions: false });

export type AlphaFeatures = z.infer<typeof AlphaFeatures>;

export const DEFAULT_ALPHA_FEATURES: AlphaFeatures = {
  transitions: false,
};

/** Built-in transition types available to all users even when the Transitions alpha switch is off. */
export const PUBLIC_TRANSITION_TYPES: ReadonlySet<string> = new Set([
  "dissolve",
  "dip",
  "push",
  "slide",
  "whip",
]);
