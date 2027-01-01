import { z } from "zod/v3";

/** Keep the original settings key so existing alpha choices survive upgrades. */
export interface AlphaFeatureMeta {
  readonly id: AlphaFeatureId;
  readonly name: string;
  readonly description: string;
}

export const AlphaFeatures = z.object({
  learnFromVideos: z.boolean().default(false),
}).default({});

export type AlphaFeatures = z.infer<typeof AlphaFeatures>;

export type AlphaFeatureId = keyof AlphaFeatures;

export const ALPHA_FEATURES: readonly AlphaFeatureMeta[] = [{
  id: "learnFromVideos",
  name: "Learn from videos",
  description: "Study reference videos or links in Settings to draft a linked Style and Skill.",
}];

export const DEFAULT_ALPHA_FEATURES: AlphaFeatures = AlphaFeatures.parse({});
