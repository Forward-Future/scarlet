import { z } from "zod/v3";

/**
 * Alpha features in testing before public release.
 * Add one entry here + one boolean in `AlphaFeatures` to gate a new feature; remove it to graduate to public.
 */
export interface AlphaFeatureMeta {
  readonly id: AlphaFeatureId;
  readonly name: string;
  readonly description: string;
}

export const AlphaFeatures = z.object({
  unifiedReview: z.boolean().optional(),
}).default({});

export type AlphaFeatures = z.infer<typeof AlphaFeatures>;

export type AlphaFeatureId = keyof AlphaFeatures;

export const ALPHA_FEATURES: readonly AlphaFeatureMeta[] = [{
  id: "unifiedReview",
  name: "Edits and conversations",
  description: "Put edits and questions in one list. Open a conversation beside it and mark answers done when you’ve reviewed them.",
}];

export const DEFAULT_ALPHA_FEATURES: AlphaFeatures = {};
