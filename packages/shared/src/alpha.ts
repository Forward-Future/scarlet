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

export const AlphaFeatures = z.object({}).default({});

export type AlphaFeatures = z.infer<typeof AlphaFeatures>;

export type AlphaFeatureId = keyof AlphaFeatures;

export const ALPHA_FEATURES: readonly AlphaFeatureMeta[] = [];

export const DEFAULT_ALPHA_FEATURES: AlphaFeatures = {};
