import { contentHash } from "@scarlet/timeline";
import { describe, expect, it } from "vitest";
import { ServerSettings } from "./api.js";
import { REVIEW_TASK_ID, DEFAULT_TASK_MODELS, TASK_MODELS_MAX, TaskModelConfiguration, TaskModelType, taskModelChoice, taskModelId, taskModelKey, taskModelRevision } from "./taskModels.js";

describe("TaskModelType", () => {
  it("keeps the full editing task allowance alongside one automatic reviewer", () => {
    const tasks = Array.from({ length: TASK_MODELS_MAX }, (_, i) => ({ id: "task-" + i, name: "Custom" }));
    const review = { id: REVIEW_TASK_ID, name: "Review", model: "claude:reviewer" };
    const schema = ServerSettings.shape.taskModels;
    expect(schema.safeParse([...tasks, review]).success).toBe(true);
    expect(schema.safeParse([...tasks, { id: "extra", name: "Extra" }]).success).toBe(false);
    expect(schema.safeParse([review, review]).success).toBe(false);
  });

  it("fills in an empty description and the chat's model, and trims the name", () => {
    expect(TaskModelType.parse({ id: "color", name: "  Color  " })).toEqual({ id: "color", name: "Color", description: "", model: "same" });
  });

  it("refuses bad ids, empty names and models that aren't agent:model", () => {
    expect(TaskModelType.safeParse({ id: "-color", name: "Color" }).success).toBe(false);
    expect(TaskModelType.safeParse({ id: "Color", name: "Color" }).success).toBe(false);
    expect(TaskModelType.safeParse({ id: "a".repeat(41), name: "Color" }).success).toBe(false);
    expect(TaskModelType.safeParse({ id: "color", name: "   " }).success).toBe(false);
    expect(TaskModelType.safeParse({ id: "color", name: "Color", model: "gpt" }).success).toBe(false);
    expect(TaskModelType.safeParse({ id: "color", name: "Color", model: "codex:gpt 5" }).success).toBe(false);
    expect(TaskModelType.safeParse({ id: "color", name: "Color", model: "codex:" }).success).toBe(true);
  });

  it("accepts optional thinking effort and speed tier and rejects bad option ids", () => {
    expect(TaskModelType.parse({ id: "motion", name: "Motion", model: "codex:gpt-6.2-sol", effort: "xhigh", serviceTier: "priority" }))
      .toEqual({ id: "motion", name: "Motion", description: "", model: "codex:gpt-6.2-sol", effort: "xhigh", serviceTier: "priority" });
    expect(TaskModelType.safeParse({ id: "motion", name: "Motion", model: "codex:gpt-6.2-sol", effort: "bad effort" }).success).toBe(false);
    expect(TaskModelType.safeParse({ id: "motion", name: "Motion", model: "codex:gpt-6.2-sol", serviceTier: "-bad" }).success).toBe(false);
  });

  it("starts every editor with a valid Motion graphics starter type", () => {
    expect(DEFAULT_TASK_MODELS.map(type => TaskModelType.parse(type))).toEqual(DEFAULT_TASK_MODELS);
    expect(DEFAULT_TASK_MODELS.map(type => type.name)).toEqual(["Motion graphics"]);
    expect(TASK_MODELS_MAX).toBeGreaterThan(DEFAULT_TASK_MODELS.length);
    // A mock checkout screen wasn't taken for motion graphics: the request's own model made it, with no motion (2026-11-30).
    expect(DEFAULT_TASK_MODELS[0]!.description).toContain("mock screens and app interfaces");
  });
});

describe("saved task model configurations", () => {
  const settings = { listening: "off", watching: "auto", imageGeneration: "test:images", taskModels: DEFAULT_TASK_MODELS };
  const a = { id: "aaaaaaaaaaaa", name: "Podcast", settings };
  const b = { id: "bbbbbbbbbbbb", name: "News", settings };

  it("validates complete choices and keeps only the task model settings", () => {
    expect(TaskModelConfiguration.parse({ ...a, name: "  Podcast  ",
      settings: { ...settings, talkingToYou: "Private", taskModelConfigurations: [b] } })).toEqual(a);
    for (const patch of [{ id: "bad" }, { name: "  " }, { name: "a".repeat(61) },
      { settings: { ...settings, taskModels: undefined } }, { settings: { ...settings, listening: "bad" } }]) {
      expect(TaskModelConfiguration.safeParse({ ...a, ...patch }).success).toBe(false);
    }
    expect(ServerSettings.shape.taskModelConfigurations.safeParse([a, a]).success).toBe(false);
  });

  it("confirms saved content regardless of order and preserves the original revision when empty", () => {
    const revision = (taskModelConfigurations: TaskModelConfiguration[]) => taskModelRevision({ ...settings, taskModelConfigurations });
    expect(revision([])).toBe(contentHash(settings));
    expect(taskModelRevision(settings)).toBe(revision([]));
    expect(revision([a, b])).toBe(revision([b, a]));
    expect(revision([a])).not.toBe(revision([]));
    expect(revision([a])).not.toBe(revision([{ ...a, name: "Interview" }]));
    expect(revision([a])).not.toBe(revision([{ ...a, settings: { ...settings, watching: "off" } }]));
  });
});

describe("taskModelKey and taskModelChoice", () => {
  it("saves a model as agent:model and reads it back", () => {
    const key = taskModelKey({ agent: "claude", model: "opus" });
    expect(key).toBe("claude:opus");
    expect(taskModelChoice({ model: key })).toEqual({ agent: "claude", model: "opus" });
  });

  it("saves the CLI's own default with nothing after the colon, and reads it back with no model", () => {
    expect(taskModelKey({ agent: "codex" })).toBe("codex:");
    expect(taskModelChoice({ model: "codex:" })).toEqual({ agent: "codex" });
  });

  it("keeps colons inside the model's own name", () => {
    expect(taskModelChoice({ model: "gemini:models/x:latest" })).toEqual({ agent: "gemini", model: "models/x:latest" });
  });

  it("keeps optional effort and speed tier on a chosen model, and ignores them for same as chat", () => {
    expect(taskModelChoice({ model: "codex:gpt-6.2-sol", effort: "high", serviceTier: "priority" }))
      .toEqual({ agent: "codex", model: "gpt-6.2-sol", effort: "high", serviceTier: "priority" });
    expect(taskModelChoice({ model: "same", effort: "high", serviceTier: "priority" })).toBeUndefined();
  });

  it("gives no model for the chat's own and for a key without an agent", () => {
    expect(taskModelChoice({ model: "same" })).toBeUndefined();
    expect(taskModelChoice({ model: ":opus" })).toBeUndefined();
    expect(taskModelChoice({ model: "opus" })).toBeUndefined();
  });
});

describe("taskModelId", () => {
  it("makes an id from the name's letters and digits", () => {
    expect(taskModelId("Motion Graphics!", [])).toBe("motion-graphics");
    expect(taskModelId("  B-roll & Stock  ", [])).toBe("b-roll-stock");
  });

  it("keeps ids to 32 characters with no hyphen at either end", () => {
    expect(taskModelId("x".repeat(50), [])).toHaveLength(32);
    expect(taskModelId("Café", [])).toBe("cafe");
  });

  it("drops an accent inside a word instead of splitting the word", () => {
    expect(taskModelId("Étalonnage", [])).toBe("etalonnage");
  });

  it("falls back to task for a name with no letters or digits", () => {
    expect(taskModelId("!!!", [])).toBe("task");
    expect(taskModelId("", ["task"])).toBe("task-2");
  });

  it("numbers an id until it is unlike those taken", () => {
    expect(taskModelId("Cutting", ["cutting"])).toBe("cutting-2");
    expect(taskModelId("Cutting", ["cutting", "cutting-2", "cutting-3"])).toBe("cutting-4");
  });
});
