import type { UsageCheckpoint } from "@scarlet/shared";
import { recordCheckpoint } from "./usageCheckpoints";

export type OnboardingStep = Extract<UsageCheckpoint, { event: "onboarding.progress" }>["step"];

export function recordOnboarding(step: OnboardingStep) {
  recordCheckpoint({ event: "onboarding.progress", step });
}
