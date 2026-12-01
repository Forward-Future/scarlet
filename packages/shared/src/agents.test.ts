import { expect, it } from "vitest";
import { CUSTOM_MODEL_HARNESS, modelIdLabel, providerOfModel, RECOMMENDED_MODELS } from "./agents.js";

it("keeps what Scarlet knows about models and providers in one shared table", () => {
  expect(providerOfModel("claude-opus-5-5")).toBe("claude");
  expect(providerOfModel("opus")).toBe("claude");
  expect(providerOfModel("gemini-4-neon")).toBe("gemini");
  expect(providerOfModel("gpt-6.2-sol")).toBe("codex");
  expect(providerOfModel("o4-mini")).toBe("codex");
  expect(providerOfModel("qwen3:30b")).toBeNull();
  expect(modelIdLabel("claude-opus-5-5")).toBe("Claude Opus 5.5");
  expect(modelIdLabel("gpt-6.2-sol")).toBe("gpt-6.2-sol");
  expect(RECOMMENDED_MODELS.claude).toContain("opus");
  expect(CUSTOM_MODEL_HARNESS.openai).toBe("codex");
});
