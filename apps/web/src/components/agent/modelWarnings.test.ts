import { ScarletApiError, type SelectedModelIssue } from "@scarlet/shared";
import { expect, it } from "vitest";
import { modelIssueSummary, modelRequestError } from "./modelWarnings";

const vision: SelectedModelIssue = {
  agent: "codex", model: "example", modelLabel: "Example", explicit: true, role: "vision", roleLabel: "Vision",
  reason: "model_unavailable", shortStatus: "Unavailable", message: "Example isn’t available for Vision on Studio.",
};
const hearing = { ...vision, role: "hearing", roleLabel: "Hearing", message: "Example isn’t available for Hearing on Studio." } as const;

it("groups send and retry errors by missing model, keeping other failures distinct", () => {
  const motion = { ...vision, model: "other", modelLabel: "Other", role: "task", roleLabel: "Motion graphics",
    message: "Other isn’t available for Motion graphics on Studio." };
  const response = new ScarletApiError(409, "selected_model_unavailable", "Repeated messages", {
    computerName: "Studio", issues: [vision, hearing, vision, motion],
  });
  expect(modelRequestError(response)).toBe("Example isn’t available for Vision or Hearing on Studio. " + motion.message);
});

it("combines account errors across models, retaining all affected roles", () => {
  const issues = [vision, { ...hearing, model: "other" }].map(i => ({ ...i, reason: "signed_out" as const }));
  expect(modelIssueSummary(issues, "Studio")).toBe("Codex is signed out on Studio. Vision and Hearing can’t run.");
  const automatic = issues.map(i => ({ ...i, explicit: false }));
  expect(modelIssueSummary(automatic, "Studio")).toBe("Codex is signed out on Studio. Vision and Hearing aren’t available.");
});

it("preserves the server explanation without usable details and leaves unrelated errors alone", () => {
  for (const details of [undefined, { issues: [null, {}, 42] }]) {
    expect(modelRequestError(new ScarletApiError(409, "selected_model_unavailable", "Try again.", details))).toBe("Try again.");
  }
  expect(modelRequestError(new ScarletApiError(409, "stale_review", "This review changed."))).toBeUndefined();
});
