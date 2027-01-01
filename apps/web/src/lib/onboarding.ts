import type { SignInFailure, UsageCheckpoint } from "@scarlet/shared";
import { recordCheckpoint } from "./usageCheckpoints";

export type OnboardingStep = Extract<UsageCheckpoint, { event: "onboarding.progress" }>["step"];

export function recordOnboarding(step: OnboardingStep, failure?: SignInFailure) {
  if (step === "sign_in_failed" && failure) {
    recordCheckpoint({ event: "onboarding.progress", step, provider: failure.provider, failureReason: failure.failureReason });
    return;
  }
  recordCheckpoint({ event: "onboarding.progress", step });
}
