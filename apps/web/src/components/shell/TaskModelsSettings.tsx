import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { newId } from "@scarlet/timeline";
import { REVIEW_TASK_ID, TASK_MODELS_MAX, skillGuides, skillLeadTasks, taskModelChoice, type ServerSettings, type TaskModelSyncView, type AgentHost, type AgentId, type TaskModelType } from "@scarlet/shared";
import { AGENT_LABEL, onlineAgents, useHostsStore, type OnlineAgent } from "../../stores/hosts";
import { hiddenModelChoices, modelChoices, useModelPreferences, type ModelChoice } from "../../stores/modelPicker";
import { useSkillsStore } from "../../stores/skills";
import { describeModelSync } from "../../lib/librarySync";
import { SyncStatusView } from "../ui/SyncStatus";
import { ModelPickerFooter } from "../agent/ModelSelectorPicker";
import { skillDisplayLabel } from "../agent/skillSuggestions";
import { TaskModelPicker } from "../agent/TaskModelPicker";
import { isComposing } from "../../lib/hotkeys";
import { ConfirmDialog, Icon, InlineError } from "../ui/primitives";
import { Dropdown, MenuItem } from "./Dropdown";
import { MediaModelRows } from "./ListeningSettings";
import { sameComputer } from "../../lib/computerApi";
import { saveSettings } from "../../lib/settingsSaves";
import { TaskModelConfigurations } from "./TaskModelConfigurations";
import { useServerSetting } from "./useServerSetting";

/** A model's plain name, as the hosts signed in to it call it: its label, else its id, else its agent's name. */
export function taskModelName(hosts: readonly AgentHost[], by: { agent: string; model?: string }): string {
  const label = hosts.filter(h => h.online).flatMap(h => h.agents).find(a => a.id === by.agent && a.modelLabels?.[by.model ?? ""])?.modelLabels?.[by.model ?? ""];
  return label ?? by.model ?? AGENT_LABEL[by.agent as AgentId] ?? by.agent;
}

const skillList = new Intl.ListFormat("en-GB");

/**
 * Built-in specialized models (Hearing, Vision, Image generation) and editable custom tasks
 * (Motion graphics, and any the editor adds) whose work the main model hands off.
 */
export function TaskModelsSettings({ sync, syncFailed = false, actions, statusTarget }: {
  sync?: TaskModelSyncView;
  syncFailed?: boolean;
  /** Optional Models page heading slot for the Preset menu. Omit when rendering standalone. */
  actions?: HTMLElement | null;
  /** Optional Models page heading slot for sync warnings. Omit when rendering standalone. */
  statusTarget?: HTMLElement | null;
} = {}) {
  const { hosts, customOpenaiModels, customClaudeModels, customGeminiModels, status } = useHostsStore();
  const prefs = useModelPreferences();
  const skills = useSkillsStore(s => s.skills);
  const linkedByTask = useMemo(() => {
    const byTask = new Map<string, Set<string>>();
    for (const skill of skills) {
      if (!skill.enabled) continue;
      const label = skillDisplayLabel(skill);
      for (const id of new Set([...skillLeadTasks(skill), ...skillGuides(skill)])) {
        let names = byTask.get(id);
        if (!names) byTask.set(id, (names = new Set()));
        names.add(label);
      }
    }
    return new Map([...byTask].map(([id, names]) => [id, [...names].sort((a, b) => a.localeCompare(b))]));
  }, [skills]);
  const listening = useServerSetting("listening");
  const watching = useServerSetting("watching");
  const imageGeneration = useServerSetting("imageGeneration");
  const tasks = useServerSetting("taskModels");
  const { value, error, choose, busy } = tasks;
  const configurations = useServerSetting("taskModelConfigurations");
  const [committing, setCommitting] = useState(false);
  const [focusId, setFocusId] = useState<string>();
  const [headActions, setHeadActions] = useState<HTMLDivElement | null>(null);
  // Delete asks first, as every press that deletes does.
  const [deleting, setDeleting] = useState<TaskModelType>();
  if (!value) return error ? <InlineError>{error}</InlineError> : null;
  const saving = committing || busy || listening.busy || watching.busy || imageGeneration.busy;
  const editable = value.filter(type => type.id !== REVIEW_TASK_ID);
  const choices = listening.value && watching.value && imageGeneration.value
    ? { listening: listening.value, watching: watching.value, imageGeneration: imageGeneration.value, taskModels: editable }
    : undefined;
  const commit = async (edit: (current: ServerSettings) => Partial<ServerSettings>) => {
    const current = sameComputer();
    setCommitting(true);
    try {
      const { settings } = await saveSettings(edit);
      if (!current()) return;
      for (const field of [listening, watching, imageGeneration, tasks, configurations]) field.accept(settings);
      useHostsStore.getState().applyModelSettings(settings);
    } finally {
      setCommitting(false);
    }
  };
  const display = describeModelSync(sync, syncFailed);
  const syncLabel = display && <SyncStatusView display={display} />;
  const syncNode = syncLabel && <span role="status" className="inline-flex">{syncLabel}</span>;
  const agents = onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels);
  // The selector shows the models the editor shows in the chat's, and the one already chosen for a row.
  const all = modelChoices(agents);
  const save = (edit: (rows: TaskModelType[]) => TaskModelType[]) => void choose(edit(value), sync ? edit : undefined);
  const clean = (type: TaskModelType): TaskModelType => ({
    id: type.id,
    name: type.name,
    description: type.description,
    model: type.model,
    ...(type.model !== "same" && type.effort ? { effort: type.effort } : {}),
    ...(type.model !== "same" && type.serviceTier ? { serviceTier: type.serviceTier } : {}),
  });
  const update = (id: string, patch: Partial<TaskModelType>) => save(rows => rows.map(t => t.id === id ? clean({ ...t, ...patch }) : t));
  const add = () => {
    // Two computers can each add their first task while disconnected.
    const id = `task-${newId()}`;
    setFocusId(id);
    save(rows => [...rows, { id, name: "New task", description: "", model: "same" }]);
  };
  const hidden = hiddenModelChoices(prefs, all);
  const choicesFor = (type: TaskModelType) => all.filter(c => !hidden.has(c) || c.key === type.model);
  // A model chosen that isn't signed in now stays chosen, and says so. While the models are read, it isn't called missing.
  const missingFor = (type: TaskModelType) => {
    const saved = type.model !== "same" && status !== "loading" && !all.some(c => c.key === type.model) ? taskModelChoice(type) : undefined;
    return saved && { ...saved, name: taskModelName(hosts, saved) };
  };
  const standaloneStatus = statusTarget === undefined && syncNode;
  const standaloneActions = actions === undefined;
  return (
    <ModelPickerFooter.Provider value={syncLabel}>
    {statusTarget ? createPortal(syncNode, statusTarget) : null}
    <section className="card task-models-card" aria-labelledby="task-models-heading">
      <h2 id="task-models-heading" className="sr-only">Task models</h2>
      {(standaloneStatus || standaloneActions) && (
        <div className="task-models-head">
          {standaloneStatus}
          {standaloneActions && <div ref={setHeadActions} className="task-models-head-actions" />}
        </div>
      )}
      {choices && configurations.value !== null && (
        <TaskModelConfigurations
          choices={choices}
          configurations={configurations.value ?? []}
          linked={!!sync?.peers.length}
          busy={saving}
          commit={commit}
          actionsTarget={actions !== undefined ? actions : headActions}
        />
      )}
      {configurations.error && <div className="mb-3"><InlineError>{configurations.error}</InlineError></div>}

      <div className="task-models-group" inert={committing}>
        <div className="task-models-group-head">
          <h3 className="eyebrow">Built-in</h3>
        </div>
        <ul className="task-models-list" aria-label="Built-in models">
          <MediaModelRows listening={listening} watching={watching} imageGeneration={imageGeneration} />
        </ul>
      </div>

      <div className="task-models-group task-models-group-custom" inert={committing}>
        <div className="task-models-group-head">
          <h3 className="eyebrow">Custom tasks</h3>
          {editable.length < TASK_MODELS_MAX && (
            <button type="button" className="btn-quiet task-models-add-btn" onClick={add}>
              <Icon name="plus" size={12} />Add task
            </button>
          )}
        </div>
        <ul className="task-models-list" aria-label="Custom task models">
          {editable.map(type => (
            <TaskModelRow key={type.id} type={type} linkedSkills={linkedByTask.get(type.id) ?? []} choices={choicesFor(type)} agents={agents} missing={missingFor(type)} focus={focusId === type.id}
              onFocused={() => setFocusId(undefined)} onChange={patch => update(type.id, patch)}
              onDelete={() => setDeleting(type)} />
          ))}
        </ul>
        {editable.length === 0 && (
          <p className="task-models-empty">Add a task to send specific work to another model.</p>
        )}
      </div>

      {error && <div className="mt-2"><InlineError>{error}</InlineError></div>}
      {deleting && (() => {
        const usedBy = linkedByTask.get(deleting.id) ?? [];
        const body = usedBy.length > 0
          ? `Used by ${skillList.format(usedBy)}. Scarlet stops handing this kind of work to a separate model, and ${usedBy.length === 1 ? "that skill falls" : "those skills fall"} back to your main model.`
          : "Scarlet stops handing this kind of work to a separate model. Your main model handles it instead.";
        return (
          <ConfirmDialog open danger onClose={() => setDeleting(undefined)} title={`Delete “${deleting.name}”?`} confirmLabel="Delete"
            body={body} onConfirm={() => save(rows => rows.filter(t => t.id !== deleting.id))} />
        );
      })()}
    </section>
    </ModelPickerFooter.Provider>
  );
}

/** One kind of work: its name and what counts as it, saved when the editor leaves the field or presses Enter, and its model, saved when picked. */
function TaskModelRow({ type, linkedSkills, choices, agents, missing, focus, onFocused, onChange, onDelete }: {
  type: TaskModelType;
  linkedSkills: readonly string[];
  choices: ModelChoice[];
  agents: OnlineAgent[];
  missing?: { agent: string; model?: string; name: string };
  focus: boolean;
  onFocused(): void;
  onChange(patch: Partial<TaskModelType>): void;
  onDelete(): void;
}) {
  // A linked edit can arrive while the editor is typing. Only untouched fields follow it immediately.
  const [draftName, setName] = useState<string>();
  const [draftDescription, setDescription] = useState<string>();
  const [editingDescription, setEditingDescription] = useState(false);
  const name = draftName ?? type.name;
  const description = draftDescription ?? type.description;
  const nameField = useRef<HTMLInputElement>(null);
  const descriptionField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!focus) return;
    nameField.current?.focus();
    nameField.current?.select();
    onFocused();
  }, [focus, onFocused]);

  useLayoutEffect(() => {
    const el = descriptionField.current;
    if (!el) return;
    if (!editingDescription) { el.style.height = ""; return; }
    const fit = () => {
      el.style.height = "0px";
      // `scrollHeight` excludes the 1px top and bottom borders under border-box sizing.
      const borders = el.offsetHeight - el.clientHeight;
      el.style.height = el.scrollHeight > 0 ? `${el.scrollHeight + borders}px` : "";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [description, editingDescription]);

  const saveName = () => {
    const next = name.trim();
    // A name can't be empty: an emptied one goes back to what it was.
    setName(undefined);
    if (next && next !== type.name) onChange({ name: next });
  };
  const saveDescription = () => {
    setEditingDescription(false);
    const next = description.replace(/\s+/g, " ").trim();
    setDescription(undefined);
    if (next !== type.description) onChange({ description: next });
  };
  const onFieldKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    // While an input method composes, Enter and Esc are its own.
    if (isComposing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      e.currentTarget.blur();
    } else if (e.key === "Escape") {
      // Esc puts the field back as it was saved, and stops there instead of leaving Settings.
      e.preventDefault();
      e.stopPropagation();
      if (e.currentTarget === nameField.current) setName(undefined);
      else setDescription(undefined);
    }
  };
  const shownName = type.name;
  return (
    <li className="task-model-row">
      <div className="task-model-text">
        <input ref={nameField} className="task-model-name" data-save-on-blur="" aria-label="Task name" value={name} maxLength={40}
          onChange={e => setName(e.target.value)} onBlur={saveName} onKeyDown={onFieldKeyDown} />
        <div className={`task-model-description-wrap${editingDescription ? " is-editing" : ""}`}>
          <span className={`task-model-description-preview${description ? "" : " is-placeholder"}`} aria-hidden="true">
            {description || "What counts as this work"}
          </span>
          <textarea ref={descriptionField} rows={1}
            className="task-model-description" data-save-on-blur="" aria-label={`What counts as ${shownName}`}
            placeholder="What counts as this work" value={description} maxLength={300}
            onFocus={() => setEditingDescription(true)} onChange={e => setDescription(e.target.value)}
            onBlur={saveDescription} onKeyDown={onFieldKeyDown} />
        </div>
        {linkedSkills.length > 0 && (
          <p className="task-model-skills">Used by {skillList.format(linkedSkills)}</p>
        )}
      </div>
      <div className="task-model-menu-cell">
        <Dropdown align="right" width={150} label={`Actions for ${shownName}`} triggerClass="btn-icon task-model-menu"
          button={<Icon name="more" size={14} />}>
          {closeMenu => (
            <>
              <MenuItem onClick={() => { closeMenu(); requestAnimationFrame(() => { nameField.current?.focus(); nameField.current?.select(); }); }}>
                <Icon name="pencil" size={13} />Edit
              </MenuItem>
              <MenuItem danger onClick={() => { closeMenu(); onDelete(); }}>
                <Icon name="trash" size={13} />Delete
              </MenuItem>
            </>
          )}
        </Dropdown>
      </div>
      <div className="task-model-pick">
        <TaskModelPicker id={`task-model-${type.id}`} label={`Model for ${shownName}`} value={type.model}
          effort={type.effort} serviceTier={type.serviceTier} choices={choices} agents={agents}
          missing={missing} onChange={next => onChange({ model: next.model, effort: next.effort, serviceTier: next.serviceTier })} />
      </div>
    </li>
  );
}
