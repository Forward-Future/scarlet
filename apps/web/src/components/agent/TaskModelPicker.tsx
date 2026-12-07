import type { AgentEffort, AgentId, AgentOptionId } from "@scarlet/shared";
import type { OnlineAgent } from "../../stores/hosts";
import type { ModelChoice } from "../../stores/modelPicker";
import { ModelSelectorPicker, type ModelPickerSelection, type ModelPickerSpecialOption } from "./ModelSelectorPicker";

/** "same", or a model as "agent:model". */
export type TaskModelValue = string;

export type TaskModelSelection = ModelPickerSelection;

const MAIN_MODEL_OPTION: readonly ModelPickerSpecialOption[] = [
  { value: "same", label: "Main model", description: "Your main model does it" },
];

/**
 * The full model selector for choosing which model (and thinking effort / speed) handles an editing task in
 * Settings → Models › Task models, with "Main model" leading the list.
 */
export function TaskModelPicker({ id, label, value, effort, serviceTier, choices, agents, missing, onChange }: {
  id: string;
  /** The field's name for screen readers, such as "Model for Motion graphics". */
  label: string;
  value: TaskModelValue;
  /** Optional saved thinking effort for the chosen task model. */
  effort?: AgentEffort;
  /** Optional saved speed tier for the chosen task model. */
  serviceTier?: AgentOptionId;
  /** The models signed in now that the editor shows in the selector. */
  choices: ModelChoice[];
  agents: OnlineAgent[];
  /** The model saved for this work when it isn't signed in now: it stays chosen and says so. */
  missing?: { agent: string; model?: string; name: string };
  onChange(value: TaskModelSelection): void;
}) {
  return (
    <ModelSelectorPicker
      id={id}
      label={label}
      value={value}
      effort={effort}
      serviceTier={serviceTier}
      choices={choices}
      agents={agents}
      missing={missing ? { agent: missing.agent as AgentId, model: missing.model, name: missing.name, status: "not signed in" } : undefined}
      leadingOptions={MAIN_MODEL_OPTION}
      muted={value === "same"}
      onChange={onChange}
    />
  );
}
