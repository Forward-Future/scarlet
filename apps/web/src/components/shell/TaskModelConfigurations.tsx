import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { newId, sameJson } from "@scarlet/timeline";
import { REVIEW_TASK_ID, TaskModelChoices, type ServerSettings, type TaskModelConfiguration } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { useModelPreferences } from "../../stores/modelPicker";
import { Dropdown, MenuItem } from "./Dropdown";
import { ConfirmDialog, Icon, InlineError, Modal } from "../ui/primitives";

type Configuration = TaskModelConfiguration;
type Action =
  | { kind: "save"; id: string; choices: TaskModelChoices }
  | { kind: "apply" | "replace"; target: Configuration; choices: TaskModelChoices }
  | { kind: "rename" | "delete"; target: Configuration };
type Dialog = Action | { kind: "manage" };

/** Ignore the removed built-in Review entry when matching, saving, or applying legacy presets. */
const visibleChoices = (choices: TaskModelChoices): TaskModelChoices =>
  choices.taskModels.some(t => t.id === REVIEW_TASK_ID)
    ? { ...choices, taskModels: choices.taskModels.filter(t => t.id !== REVIEW_TASK_ID) }
    : choices;

/** Edit only the requested snapshot. Another computer may have changed the list while a dialog was open. */
function patch(current: ServerSettings, action: Action, name: string): Partial<ServerSettings> {
  const list = current.taskModelConfigurations ?? [];
  if (action.kind !== "save" && !list.some(c => sameJson(c, action.target))) {
    throw new Error("This preset changed on another computer. Close this dialog and try again.");
  }
  // Compare with what was visible when the dialog opened, even after a live refresh.
  if ("choices" in action && !sameJson(visibleChoices(TaskModelChoices.parse(current)), visibleChoices(action.choices))) {
    throw new Error("Your task models changed. Check the current choices and try again.");
  }
  if (action.kind === "apply") return visibleChoices(action.target.settings);
  if (action.kind === "delete") return { taskModelConfigurations: list.filter(c => c.id !== action.target.id) };
  if (action.kind !== "replace" && list.some(c => c.name.toLowerCase() === name.toLowerCase() && (action.kind === "save" || c.id !== action.target.id))) {
    throw new Error("A preset already has that name. Choose another name.");
  }
  if (action.kind === "save") return { taskModelConfigurations: [...list, { id: action.id, name, settings: visibleChoices(action.choices) }] };
  const updated = action.kind === "replace" ? { ...action.target, settings: visibleChoices(action.choices) } : { ...action.target, name };
  return { taskModelConfigurations: list.map(c => c.id === action.target.id ? updated : c) };
}

/**
 * Named snapshots of the Built-in and custom task models. Editing never rewrites a saved preset:
 * the menu remembers the last matched or chosen preset on this computer so it can show it as edited and offer Update.
 */
export function TaskModelConfigurations({ choices, configurations, linked, busy, commit, actionsTarget }: {
  choices: TaskModelChoices;
  configurations: Configuration[];
  linked: boolean;
  busy: boolean;
  commit(edit: (current: ServerSettings) => Partial<ServerSettings>): Promise<void>;
  /** When supplied, portals only the trigger button into the page heading so modals and errors stay in the section. */
  actionsTarget?: HTMLElement | null;
}) {
  const [dialog, setDialog] = useState<Dialog>();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const preferred = useModelPreferences(s => s.taskModelPreset);
  const setPreferred = useModelPreferences(s => s.setTaskModelPreset);

  // Two computers can save the same name offline. Give both copies stable, distinct labels.
  const sorted = [...configurations].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const seen = new Map<string, number>();
  const labels = new Map(sorted.map(c => {
    const key = c.name.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return [c.id, count === 1 ? c.name : `${c.name} (${count})`];
  }));
  const current = visibleChoices(choices);
  const matching = sorted.filter(c => sameJson(visibleChoices(c.settings), current));
  const active = matching.find(c => c.id === preferred) ?? matching[0];
  const base = !active && preferred ? sorted.find(c => c.id === preferred) : undefined;
  const activeId = active?.id;
  const matchesPreferred = matching.some(c => c.id === preferred);

  useEffect(() => {
    if (activeId && !matchesPreferred) setPreferred(activeId);
  }, [activeId, matchesPreferred, setPreferred]);

  const open = (next?: Dialog) => {
    setError("");
    setName(next?.kind === "rename" ? next.target.name : "");
    setDialog(next);
  };
  const close = () => { if (!busy) open(); };
  const perform = async (action: Action) => {
    await commit(current => patch(current, action, name.trim()));
    if (action.kind === "delete") {
      if (preferred === action.target.id) setPreferred(undefined);
    } else if (action.kind !== "rename") {
      // Renaming a preset doesn't choose it: the remembered base stays the one last matched or chosen.
      setPreferred(action.kind === "save" ? action.id : action.target.id);
    }
  };
  const run = (action: Action) => {
    setError("");
    void perform(action).then(() => open(), e => setError(errorMessage(e)));
  };
  const pick = (id: string) => {
    const target = configurations.find(c => c.id === id);
    if (!target) return;
    if (sameJson(visibleChoices(target.settings), current)) return setPreferred(id);
    const action = { kind: "apply", target, choices: current } as const;
    if (!active) open(action);
    else run(action);
  };

  const selected = active && labels.get(active.id);
  const baseLabel = base && labels.get(base.id);
  const triggerLabel = selected ? `Preset: ${selected}` : baseLabel ? `Preset: ${baseLabel}, edited` : "Preset: Unsaved";
  const triggerTitle = selected ?? (baseLabel
    ? `Edited from “${baseLabel}”. Your model choices are already saved.`
    : "Current choices don’t match a saved preset. Your model choices are already saved.");

  const trigger = configurations.length === 0 ? (
    <button type="button" className="btn-ghost task-preset-trigger" data-tauri-drag-region="false" disabled={busy}
      onClick={() => open({ kind: "save", id: newId(), choices: current })}>
      Save preset…
    </button>
  ) : (
    <Dropdown
      align="right"
      width={228}
      label={triggerLabel}
      triggerClass="btn-ghost task-preset-trigger"
      button={
        <span className="task-preset-face" title={triggerTitle}>
          <span className="task-preset-muted">Preset:</span>
          {selected ? <span className="task-preset-name">{selected}</span>
            : baseLabel ? <>
              <span className="task-preset-name">{baseLabel}</span>
              <span className="task-preset-muted">· edited</span>
            </>
            : <span className="task-preset-muted">Unsaved</span>}
          <span className="task-preset-chevron" aria-hidden><Icon name="chevron" size={11} /></span>
        </span>
      }
    >
      {closeMenu => (
        <>
          <div className="task-preset-group" role="presentation">Saved presets</div>
          {sorted.map(c => (
            <MenuItem key={c.id} disabled={busy} onClick={() => { closeMenu(); pick(c.id); }}>
              <span className="min-w-0 flex-1 truncate">{labels.get(c.id)}</span>
              {c.id === active?.id ? <Icon name="check" size={13} />
                : c.id === base?.id ? <span className="task-preset-tag">edited</span> : null}
            </MenuItem>
          ))}
          <div className="my-1 border-t border-seam" role="separator" />
          {base && baseLabel && (
            <MenuItem disabled={busy} onClick={() => { closeMenu(); run({ kind: "replace", target: base, choices: current }); }}>
              <span className="truncate">Update “{baseLabel}”</span>
            </MenuItem>
          )}
          <MenuItem disabled={busy} onClick={() => { closeMenu(); open({ kind: "save", id: newId(), choices: current }); }}>
            Save as new preset…
          </MenuItem>
          <MenuItem disabled={busy} className="text-muted" onClick={() => { closeMenu(); open({ kind: "manage" }); }}>
            Manage presets…
          </MenuItem>
        </>
      )}
    </Dropdown>
  );

  const naming = dialog?.kind === "save" || dialog?.kind === "rename";
  const confirming = dialog?.kind === "delete" || dialog?.kind === "apply" || dialog?.kind === "replace";
  const targetName = confirming && (labels.get(dialog.target.id) ?? dialog.target.name);
  const reverting = dialog?.kind === "apply" && dialog.target.id === base?.id;

  return <>
    {actionsTarget !== undefined ? (actionsTarget ? createPortal(trigger, actionsTarget) : null) : trigger}
    {naming && <Modal open onClose={close} title={dialog.kind === "save" ? "Save preset" : "Rename preset"}>
      <form onSubmit={e => { e.preventDefault(); if (name.trim() && !busy) run(dialog); }}>
        <label htmlFor="configuration-name" className="label">Preset name</label>
        <input id="configuration-name" className="field w-full" value={name} maxLength={60} disabled={busy}
          onChange={e => { setName(e.target.value); setError(""); }} />
        {dialog.kind === "save" && <p className="mt-2 text-muted">
          Includes Built-in and custom task models, effort, and speed. Leaves Default model for new projects unchanged.
          {linked && " Syncs across linked computers."}
        </p>}
        <InlineError>{error}</InlineError>
        <div className="flex justify-end gap-2 mt-4">
          <button className="btn-ghost" type="button" disabled={busy} onClick={close}>Cancel</button>
          <button className="btn-primary" type="submit" disabled={busy || !name.trim()}>{dialog.kind === "save" ? "Save" : "Rename"}</button>
        </div>
      </form>
    </Modal>}
    {dialog?.kind === "manage" && <Modal open title="Saved presets" onClose={close} width={480}>
      {configurations.length === 0 && <p className="text-muted">No saved presets.</p>}
      {sorted.map(target => <div key={target.id} className="flex items-center gap-2 py-2 border-b border-line last:border-0">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{labels.get(target.id)}</span>
        {matching.includes(target) ? <span className="text-muted">Current</span> :
          <button className="btn-ghost" title="Replace with current task models" onClick={() => open({ kind: "replace", target, choices: current })}>Replace…</button>}
        <button className="btn-icon" title="Rename" aria-label={`Rename ${labels.get(target.id)}`} onClick={() => open({ kind: "rename", target })}><Icon name="pencil" /></button>
        <button className="btn-icon" title="Delete" aria-label={`Delete ${labels.get(target.id)}`} onClick={() => open({ kind: "delete", target })}><Icon name="trash" /></button>
      </div>)}
    </Modal>}
    {confirming &&
      <ConfirmDialog open danger={dialog.kind === "delete"} onClose={close}
        title={dialog.kind === "delete" ? `Delete “${targetName}”?`
          : dialog.kind === "apply" ? `${reverting ? "Revert" : "Switch"} to “${targetName}”?`
          : `Replace “${targetName}”?`}
        body={dialog.kind === "delete" ? `This removes the saved preset${linked ? " from all linked computers" : ""}. Your current models stay the same.`
          : dialog.kind === "apply" ? (baseLabel
            ? `Your changes to “${baseLabel}” aren’t saved. To keep them, cancel and update or save them first.`
            : "Your current task models and custom tasks aren’t saved as a preset. To keep them, cancel and save them first.")
          : `This replaces the saved preset with your current task models and custom tasks${linked ? " on all linked computers" : ""}.`}
        confirmLabel={dialog.kind === "delete" ? "Delete" : dialog.kind === "apply" ? (reverting ? "Revert" : "Switch") : "Replace"}
        onConfirm={() => perform(dialog)} />}
    {!naming && error && <div className="mb-3"><InlineError>{error}</InlineError></div>}
  </>;
}
