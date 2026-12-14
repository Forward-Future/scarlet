import { useState } from "react";
import { newId, sameJson } from "@scarlet/timeline";
import { TaskModelChoices, type ServerSettings, type TaskModelConfiguration } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { ConfirmDialog, Icon, InlineError, Modal } from "../ui/primitives";

type Configuration = TaskModelConfiguration;
type Action =
  | { kind: "save"; id: string; choices: TaskModelChoices }
  | { kind: "apply" | "replace"; target: Configuration; choices: TaskModelChoices }
  | { kind: "rename" | "delete"; target: Configuration };
type Dialog = Action | { kind: "manage" };

/** Edit only the requested snapshot. Another computer may have changed the list while a dialog was open. */
function patch(current: ServerSettings, action: Action, name: string): Partial<ServerSettings> {
  const list = current.taskModelConfigurations ?? [];
  if (action.kind !== "save" && !list.some(c => sameJson(c, action.target))) {
    throw new Error("This configuration changed on another computer. Close this dialog and try again.");
  }
  // Compare with what was visible when the dialog opened, even after a live refresh.
  if ("choices" in action && !sameJson(TaskModelChoices.parse(current), action.choices)) {
    throw new Error("Your task models changed. Check the current choices and try again.");
  }
  if (action.kind === "apply") return action.target.settings;
  if (action.kind === "delete") return { taskModelConfigurations: list.filter(c => c.id !== action.target.id) };
  if (action.kind !== "replace" && list.some(c => c.name.toLowerCase() === name.toLowerCase() && (action.kind === "save" || c.id !== action.target.id))) {
    throw new Error("A configuration already has that name. Choose another name.");
  }
  if (action.kind === "save") return { taskModelConfigurations: [...list, { id: action.id, name, settings: action.choices }] };
  const updated = action.kind === "replace" ? { ...action.target, settings: action.choices } : { ...action.target, name };
  return { taskModelConfigurations: list.map(c => c.id === action.target.id ? updated : c) };
}

/** The name reflects the actual choices, even after a linked change or a restart. Editing never rewrites a saved copy. */
export function TaskModelConfigurations({ choices, configurations, linked, busy, commit }: {
  choices: TaskModelChoices;
  configurations: Configuration[];
  linked: boolean;
  busy: boolean;
  commit(edit: (current: ServerSettings) => Partial<ServerSettings>): Promise<void>;
}) {
  const [dialog, setDialog] = useState<Dialog>();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [preferred, setPreferred] = useState<string>();
  // Two computers can save the same name offline. Give both copies stable, distinct labels.
  const sorted = [...configurations].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const seen = new Map<string, number>();
  const labels = new Map(sorted.map(c => {
    const key = c.name.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return [c.id, count === 1 ? c.name : `${c.name} (${count})`];
  }));
  const matching = sorted.filter(c => sameJson(c.settings, choices));
  const active = matching.find(c => c.id === preferred) ?? matching[0];
  const open = (next?: Dialog) => {
    setError("");
    setName(next?.kind === "rename" ? next.target.name : "");
    setDialog(next);
  };
  const close = () => { if (!busy) open(); };
  const perform = async (action: Action) => {
    await commit(current => patch(current, action, name.trim()));
    if (action.kind !== "delete") setPreferred(action.kind === "save" ? action.id : action.target.id);
  };
  const run = (action: Action) => {
    setError("");
    void perform(action).then(() => open(), e => setError(errorMessage(e)));
  };
  const pick = (id: string) => {
    const target = configurations.find(c => c.id === id);
    if (!target) return;
    if (sameJson(target.settings, choices)) return setPreferred(id);
    const action = { kind: "apply", target, choices } as const;
    if (!active) open(action);
    else run(action);
  };
  const selected = active && labels.get(active.id);
  const naming = dialog?.kind === "save" || dialog?.kind === "rename";
  const confirming = dialog?.kind === "delete" || dialog?.kind === "apply" || dialog?.kind === "replace";
  const targetName = confirming && (labels.get(dialog.target.id) ?? dialog.target.name);
  return <>
    <div className="task-configuration-actions">
      {configurations.length > 0 && <>
        <label htmlFor="task-configuration">Configuration</label>
        <PreferenceSelect id="task-configuration" disabled={busy} value={active?.id ?? ""} valueLabel={selected ?? "Custom"}
          title={selected ?? "Current choices differ from your saved configurations"}
          options={sorted.map(c => ({ value: c.id, label: labels.get(c.id)! }))} onChange={pick} />
      </>}
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => open({ kind: "save", id: newId(), choices })}>
        <Icon name="plus" size={12} />{configurations.length ? "Save as…" : "Save configuration"}
      </button>
      {configurations.length > 0 && <button type="button" className="btn-quiet" disabled={busy} onClick={() => open({ kind: "manage" })}>Manage…</button>}
    </div>
    {naming && <Modal open onClose={close} title={dialog.kind === "save" ? "Save configuration" : "Rename configuration"}>
      <form onSubmit={e => { e.preventDefault(); if (name.trim() && !busy) run(dialog); }}>
        <label htmlFor="configuration-name" className="label">Configuration name</label>
        <input id="configuration-name" className="field w-full" value={name} maxLength={60} disabled={busy}
          onChange={e => { setName(e.target.value); setError(""); }} />
        {dialog.kind === "save" && <p className="mt-2 text-muted">Includes all task models, their effort and speed, and your custom tasks.{linked && " This configuration syncs across linked computers."}</p>}
        <InlineError>{error}</InlineError>
        <div className="flex justify-end gap-2 mt-4">
          <button className="btn-ghost" type="button" disabled={busy} onClick={close}>Cancel</button>
          <button className="btn-primary" type="submit" disabled={busy || !name.trim()}>{dialog.kind === "save" ? "Save" : "Rename"}</button>
        </div>
      </form>
    </Modal>}
    {dialog?.kind === "manage" && <Modal open title="Saved configurations" onClose={close} width={480}>
      {configurations.length === 0 && <p className="text-muted">No saved configurations.</p>}
      {sorted.map(target => <div key={target.id} className="flex items-center gap-2 py-2 border-b border-line last:border-0">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{labels.get(target.id)}</span>
        {matching.includes(target) ? <span className="text-muted">Current</span> :
          <button className="btn-ghost" title="Replace with current task models" onClick={() => open({ kind: "replace", target, choices })}>Replace…</button>}
        <button className="btn-icon" title="Rename" aria-label={`Rename ${labels.get(target.id)}`} onClick={() => open({ kind: "rename", target })}><Icon name="pencil" /></button>
        <button className="btn-icon" title="Delete" aria-label={`Delete ${labels.get(target.id)}`} onClick={() => open({ kind: "delete", target })}><Icon name="trash" /></button>
      </div>)}
    </Modal>}
    {confirming &&
      <ConfirmDialog open danger={dialog.kind === "delete"} onClose={close}
        title={dialog.kind === "delete" ? `Delete “${targetName}”?` : dialog.kind === "apply" ? `Switch to “${targetName}”?` : `Replace “${targetName}”?`}
        body={dialog.kind === "delete" ? `This removes the saved configuration${linked ? " from all linked computers" : ""}. Your current task models stay the same.`
          : dialog.kind === "apply" ? "Your current task models and custom tasks aren’t saved as a configuration. To keep them, cancel and save them first."
          : `This replaces the saved configuration with your current task models and custom tasks${linked ? " on all linked computers" : ""}.`}
        confirmLabel={dialog.kind === "delete" ? "Delete" : dialog.kind === "apply" ? "Switch" : "Replace"}
        onConfirm={() => perform(dialog)} />}
    {!naming && error && <InlineError>{error}</InlineError>}
  </>;
}
