import {
  DEFAULT_TASK_MODELS, MediaModelSetting, REVIEW_TASK_ID, TASK_MODELS_MAX, TaskModelConfiguration, TaskModelType, taskModelRevision, type ServerSettings,
} from "@scarlet/shared";
import { ChatModel, sameJson } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { DeviceLinks } from "./links.js";

// An old Scarlet expects a bare array from /library/index and ignores the Accept header.
export const MODEL_INDEX = "application/vnd.scarlet.library-models+json";
const clock = z.object({ time: z.number().int().nonnegative().safe(), origin: z.string().uuid() });
const choice = clock.extend({ value: MediaModelSetting });
const task = clock.extend({
  id: TaskModelType.shape.id, position: z.number().int().nonnegative().safe(), value: TaskModelType.nullable(),
});
const configuration = clock.extend({ id: TaskModelConfiguration.shape.id, value: TaskModelConfiguration.nullable() });
const Snapshot = z.object({
  defaultProjectModel: clock.extend({ value: ChatModel.nullable() }).optional(),
  listening: choice, watching: choice, imageGeneration: choice,
  // Keep removals so an offline machine cannot bring back a deleted task or an old Review override.
  tasks: z.array(task).max(5000),
  // A peer with the original Task models sync protocol has no saved configurations yet.
  configurations: z.array(configuration).max(5000).default([]),
});
type Snapshot = z.infer<typeof Snapshot>;
type Clock = z.infer<typeof clock>;
type Models = Pick<ServerSettings, "defaultProjectModel" | "listening" | "watching" | "imageGeneration" | "taskModels" | "taskModelConfigurations">;
const newer = (a: Clock, b: Clock) => a.time > b.time || (a.time === b.time && a.origin > b.origin);

function settings(snapshot: Snapshot): Models {
  const { listening, watching, imageGeneration, tasks, configurations } = snapshot;
  const taskModels = tasks.filter(t => t.value).sort((a, b) =>
    Number(a.id === REVIEW_TASK_ID) - Number(b.id === REVIEW_TASK_ID) ||
    a.position - b.position || (a.id < b.id ? -1 : 1)).map(t => t.value!);
  const models: Models = { listening: listening.value, watching: watching.value, imageGeneration: imageGeneration.value, taskModels };
  if (snapshot.defaultProjectModel?.value) models.defaultProjectModel = snapshot.defaultProjectModel.value;
  if (configurations.length) {
    models.taskModelConfigurations = configurations.flatMap(row => row.value ? [row.value] : []).sort((a, b) => a.id < b.id ? -1 : 1);
  }
  return models;
}

/** Older libraries have no edit dates. Existing choices beat untouched defaults, and any subsequent edit beats both. */
function local(models: Models, origin: string, previous?: Snapshot): Snapshot {
  const stamp = (old: Clock | undefined, isDefault: boolean) =>
    ({ origin, time: previous ? Math.max(Date.now(), (old?.time ?? 0) + 1) : isDefault ? 0 : 1 });
  const media = (key: "listening" | "watching" | "imageGeneration") => {
    const old = previous?.[key], value = models[key];
    return old && sameJson(old.value, value) ? old : { ...stamp(old, value === "auto"), value };
  };
  const tasks = new Map(previous?.tasks.map(t => [t.id, t]));
  const active = new Set(models.taskModels.map(t => t.id));
  let position = 0;
  for (const t of tasks.values()) if (t.value) position = Math.max(position, t.position + 1);
  for (const value of models.taskModels) {
    const old = tasks.get(value.id);
    if (old && sameJson(value, old.value)) continue;
    const stock = DEFAULT_TASK_MODELS.find(t => t.id === value.id);
    tasks.set(value.id, { ...stamp(old, sameJson(value, stock)), id: value.id, position: old?.value ? old.position : position++, value });
  }
  for (const { id } of previous?.tasks ?? DEFAULT_TASK_MODELS) {
    const old = tasks.get(id);
    if (!active.has(id) && old?.value !== null) tasks.set(id, { ...stamp(old, false), id, position: 0, value: null });
  }
  // A saved configuration is a single named snapshot. Editing it never changes the active choices.
  const configurations = new Map(previous?.configurations?.map(row => [row.id, row]));
  const saved = new Map(models.taskModelConfigurations?.map(value => [value.id, value]));
  for (const id of new Set([...configurations.keys(), ...saved.keys()])) {
    const old = configurations.get(id);
    const value = saved.get(id) ?? null;
    if (!old || !sameJson(old.value, value)) configurations.set(id, { ...stamp(old, false), id, value });
  }
  const oldDefault = previous?.defaultProjectModel;
  const value = models.defaultProjectModel ?? null;
  const defaultProjectModel = oldDefault && sameJson(oldDefault.value, value) ? oldDefault
    : value || oldDefault ? { ...stamp(oldDefault, false), value } : undefined;
  const snapshot = {
    ...(defaultProjectModel && { defaultProjectModel }),
    listening: media("listening"), watching: media("watching"), imageGeneration: media("imageGeneration"),
    tasks: [...tasks.values()], configurations: [...configurations.values()],
  };
  // An import can reorder the list. A simple deletion must leave all other rows' clocks alone.
  const ordered = settings(snapshot).taskModels;
  if (models.taskModels.some((row, i) => ordered[i]?.id !== row.id)) {
    models.taskModels.forEach(({ id }, position) => {
      const row = tasks.get(id)!;
      if (row.position !== position) Object.assign(row, stamp(row, false), { position });
    });
  }
  return snapshot;
}

function merge(here: Snapshot, there: Snapshot): Snapshot {
  const latest = <T extends Clock>(a: T, b: T) => newer(b, a) ? b : a;
  const mergeRows = <T extends Clock & { id: string }>(localRows: T[], remoteRows: T[]) => {
    const merged = new Map(localRows.map(row => [row.id, row]));
    for (const row of remoteRows) {
      const old = merged.get(row.id);
      merged.set(row.id, old ? latest(old, row) : row);
    }
    return [...merged.values()];
  };
  // Concurrent additions can exceed the editor's limit. Keep the local list intact and still sync
  // the independent helpers and Review. The differing lists stay unconfirmed until there is room.
  const rows = mergeRows(here.tasks, there.tasks);
  const full = rows.filter(t => t.value && t.id !== REVIEW_TASK_ID).length > TASK_MODELS_MAX;
  const defaultProjectModel = here.defaultProjectModel && there.defaultProjectModel
    ? latest(here.defaultProjectModel, there.defaultProjectModel) : here.defaultProjectModel ?? there.defaultProjectModel;
  return {
    ...(defaultProjectModel && { defaultProjectModel }),
    listening: latest(here.listening, there.listening), watching: latest(here.watching, there.watching),
    imageGeneration: latest(here.imageGeneration, there.imageGeneration),
    configurations: mergeRows(here.configurations, there.configurations),
    tasks: full ? [...here.tasks.filter(t => t.id !== REVIEW_TASK_ID), ...rows.filter(t => t.id === REVIEW_TASK_ID)] : rows,
  };
}

/** The new-project default travels independently of task choices and presets. Keep the clocks separate from linked_assets, which older builds prune. */
export class TaskModelSync {
  private receiving = false;

  constructor(private links: DeviceLinks, notify: () => void) {
    const { db, repos } = links.ctx;
    db.exec("CREATE TABLE IF NOT EXISTS linked_task_models (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL)");
    repos.settings.onTaskModelsChanged = (previous, next, initial) => {
      if (this.receiving || taskModelRevision(previous) === taskModelRevision(next)) return;
      const updated = local(next, links.id, this.snapshot(previous));
      // An undated pre-sync choice must never beat an explicit pick on another computer.
      if (initial && updated.defaultProjectModel) updated.defaultProjectModel.time = 1;
      this.save(updated);
      db.afterCommit(notify);
    };
  }

  private save(snapshot: Snapshot) {
    this.links.ctx.db.prepare("INSERT OR REPLACE INTO linked_task_models VALUES(1,?)").run(JSON.stringify(snapshot));
  }

  private readSnapshot(models = this.links.ctx.settings()): { old: Snapshot | undefined; current: Snapshot } {
    const row = this.links.ctx.db.prepare("SELECT json FROM linked_task_models WHERE id=1").get() as { json: string } | undefined;
    const old = row ? JSON.parse(row.json) as Snapshot : undefined;
    // A different Scarlet version may have written these settings while this one was closed.
    const current = local(models, this.links.id, old);
    return { old, current };
  }

  snapshot(models = this.links.ctx.settings()): Snapshot {
    const { old, current } = this.readSnapshot(models);
    if (!sameJson(old, current)) this.save(current);
    return current;
  }

  /** Return the other computer's actual choices, before merging, for the confirmation shown in Settings. */
  accept(input: unknown, maxTime: number): string {
    const remote = Snapshot.parse(input);
    for (const rows of [remote.tasks, remote.configurations]) {
      const ids = new Set<string>();
      for (const row of rows) {
        if (ids.has(row.id) || (row.value && row.id !== row.value.id)) throw new Error("Invalid linked task model entry.");
        ids.add(row.id);
      }
    }
    if ([...(remote.defaultProjectModel ? [remote.defaultProjectModel] : []), remote.listening, remote.watching, remote.imageGeneration, ...remote.tasks, ...remote.configurations].some(r => r.time > maxTime)) {
      throw new Error("Linked model timestamp is too far in the future.");
    }
    const { old, current } = this.readSnapshot();
    if (sameJson(old, current) && sameJson(current, merge(current, remote))) {
      return taskModelRevision(settings(remote));
    }
    const ctx = this.links.ctx;
    ctx.db.transaction(() => {
      const before = this.snapshot();
      const after = merge(before, remote);
      if (sameJson(before, after)) return;
      const next = settings(after);
      const current = ctx.settings();
      const patch: Record<string, unknown> = Object.fromEntries(Object.entries(next).filter(([key, value]) => !sameJson(current[key as keyof Models], value)));
      if (after.defaultProjectModel?.value === null && current.defaultProjectModel) patch.defaultProjectModel = null;
      if (Object.keys(patch).length) {
        this.receiving = true;
        try { ctx.repos.settings.update(patch); } finally { this.receiving = false; }
        ctx.bus.publish({ type: "task_models.updated" });
      }
      this.save(after);
    }, "immediate")();
    return taskModelRevision(settings(remote));
  }
}
