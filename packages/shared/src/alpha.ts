import { z } from "zod/v3";

/** Keep the original settings key so existing layout choices survive upgrades. */
export interface AlphaFeatureMeta {
  readonly id: AlphaFeatureId;
  readonly name: string;
  readonly description: string;
}

export const AlphaFeatures = z.object({
  unifiedReview: z.boolean().default(true),
}).default({});

export type AlphaFeatures = z.infer<typeof AlphaFeatures>;

export type AlphaFeatureId = keyof AlphaFeatures;

export const ALPHA_FEATURES: readonly AlphaFeatureMeta[] = [{
  id: "unifiedReview",
  name: "Edits and conversations",
  description: "Keep edits and questions in one list. Open a conversation in the same column and mark answers done when you’ve reviewed them.",
}];

export const DEFAULT_ALPHA_FEATURES: AlphaFeatures = AlphaFeatures.parse({});
