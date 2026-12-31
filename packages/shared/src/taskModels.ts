/**
 * Task models: kinds of work the editor gives to a model of their choosing (Settings → Models). The model running a
 * request hands each piece of such work to that model (`hand_off`), and its edits join the request.
 */
import { contentHash, type ChatModel } from "@scarlet/timeline";
import { z } from "zod/v3";
import { AgentEffort, AgentOptionId, ModelTuning } from "./agents.js";

/** Keep the original string form for automatic, disabled and untuned choices. */
const mediaKey = z.string().regex(/^[a-z]+:[^\s]+$/);
export const MediaModelSetting = z.union([
  z.enum(["auto", "off"]), mediaKey, ModelTuning.extend({ model: mediaKey }),
]);
export type MediaModelSetting = z.infer<typeof MediaModelSetting>;

export function mediaModelKey(setting: MediaModelSetting): string {
  return typeof setting === "string" ? setting : setting.model;
}

/** A kind of work the editor named, what counts as it, and the model that does it. */
export const TaskModelType = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  name: z.string().trim().min(1).max(40),
  /** One plain sentence on what counts as this work. The model running a request reads it. */
  description: z.string().trim().max(300).default(""),
  /** "same": the main model does it, as with no task models. Otherwise one model as "agent:model" (`taskModelKey`). */
  model: z.string().regex(/^(same|[a-z]+:[^\s]*)$/).default("same"),
  /** Optional thinking effort for this task's model (ignored when `model` is "same"). */
  effort: AgentEffort.optional(),
  /** Optional speed tier for this task's model (ignored when `model` is "same"). */
  serviceTier: AgentOptionId.optional(),
});
export type TaskModelType = z.infer<typeof TaskModelType>;

/** The starter kind of work every editor begins with. It can be renamed, given a model or deleted like any custom task. */
export const DEFAULT_TASK_MODELS: TaskModelType[] = [
  { id: "motion-graphics", name: "Motion graphics", description: "Titles, lower thirds, callouts, animated text, visual explainers, diagrams, mock screens and app interfaces, and end cards.", model: "same" },
];

/** The built-in final check runs automatically and is never offered as a hand-off. */
export const REVIEW_TASK_ID = "scarlet-final-review";

export const TASK_MODELS_MAX = 20;

/** A complete snapshot of the Task models card. Never include accounts or other saved configurations. */
export const TaskModelChoices = z.object({
  listening: MediaModelSetting,
  watching: MediaModelSetting,
  imageGeneration: MediaModelSetting,
  taskModels: z.array(TaskModelType).max(TASK_MODELS_MAX + 1).refine(types => {
    const reviews = types.filter(t => t.id === REVIEW_TASK_ID).length;
    return reviews <= 1 && types.length - reviews <= TASK_MODELS_MAX;
  }, "Choose up to one reviewer in addition to the editing tasks."),
});
export type TaskModelChoices = z.infer<typeof TaskModelChoices>;

export const TaskModelConfiguration = z.object({
  id: z.string().regex(/^[a-z0-9]{12}$/),
  name: z.string().trim().min(1).max(60),
  settings: TaskModelChoices,
});
export type TaskModelConfiguration = z.infer<typeof TaskModelConfiguration>;

/** A sync report confirms both current choices and all saved configurations, regardless of their display order. */
export function taskModelRevision({ defaultProjectModel, listening, watching, imageGeneration, taskModels, taskModelConfigurations }: TaskModelChoices & {
  defaultProjectModel?: ChatModel;
  taskModelConfigurations?: TaskModelConfiguration[];
}): string {
  const choices = { ...(defaultProjectModel && { defaultProjectModel }), listening, watching, imageGeneration, taskModels };
  if (!taskModelConfigurations?.length) return contentHash(choices);
  const sorted = [...taskModelConfigurations].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return contentHash({ ...choices, taskModelConfigurations: sorted });
}

/** A model as a task type saves it: "agent:model", with nothing after the colon for the CLI's own default. */
export function taskModelKey(choice: { agent: string; model?: string }): string {
  return `${choice.agent}:${choice.model ?? ""}`;
}

/** The model a task type names (with any chosen effort or speed), or none for "same". */
export function taskModelChoice(
  type: Pick<TaskModelType, "model"> & Partial<Pick<TaskModelType, "effort" | "serviceTier">>,
): { agent: string; model?: string; effort?: AgentEffort; serviceTier?: AgentOptionId } | undefined {
  if (type.model === "same") return undefined;
  const at = type.model.indexOf(":");
  if (at <= 0) return undefined;
  const model = type.model.slice(at + 1);
  return {
    agent: type.model.slice(0, at),
    ...(model && { model }),
    ...(type.effort && { effort: type.effort }),
    ...(type.serviceTier && { serviceTier: type.serviceTier }),
  };
}

/** A new type's id from its name, unlike the ids already taken. */
export function taskModelId(name: string, taken: readonly string[]): string {
  const base = name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "task";
  let id = base, n = 2;
  while (taken.includes(id)) id = `${base}-${n++}`;
  return id;
}

/** What a request heard back from the model it handed a piece of work to (`POST /projects/:id/hand-off`). */
/** The model a hand-off runs on, with the name its host gives it when it has one. */
export type HandOffModel = { agent: string; model?: string; label?: string; effort?: AgentEffort; serviceTier?: AgentOptionId };

export type HandOffResult =
  | { state: "done"; handoffId: string; summary: string; changeIds: string[]; by: HandOffModel }
  | { state: "working"; handoffId: string; by: HandOffModel }
  | { state: "failed"; handoffId: string; error: string; by: HandOffModel }
  | { state: "unavailable"; reason: string };
