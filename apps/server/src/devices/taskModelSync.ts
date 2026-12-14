import {
  DEFAULT_TASK_MODELS, MediaModelSetting, REVIEW_TASK_ID, TASK_MODELS_MAX, TaskModelType, taskModelRevision, type ServerSettings,
} from "@scarlet/shared";
import { sameJson } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { DeviceLinks } from "./links.js";

// An old Scarlet expects a bare array from /library/index and ignores the Accept header.
export const MODEL_INDEX = "application/vnd.scarlet.library-models+json";
const clock = z.object({ time: z.number().int().nonnegative().safe(), origin: z.string().uuid() });
const choice = clock.extend({ value: MediaModelSetting });
const task = clock.extend({
  id: TaskModelType.shape.id, position: z.number().int().nonnegative().safe(), value: TaskModelType.nullable(),
});
const Snapshot = z.object({
  listening: choice, watching: choice, imageGeneration: choice,
  // Keep removals so an offline machine cannot bring back a deleted task or an old Review override.
  tasks: z.array(task).max(5000),
});
type Snapshot = z.infer<typeof Snapshot>;
type Clock = z.infer<typeof clock>;
type Models = Pick<ServerSettings, "listening" | "watching" | "imageGeneration" | "taskModels">;
const newer = (a: Clock, b: Clock) => a.time > b.time || (a.time === b.time && a.origin > b.origin);

function settings(snapshot: Snapshot): Models {
  const { listening, watching, imageGeneration, tasks } = snapshot;
  const taskModels = tasks.filter(t => t.value).sort((a, b) =>
    Number(a.id === REVIEW_TASK_ID) - Number(b.id === REVIEW_TASK_ID) ||
    a.position - b.position || (a.id < b.id ? -1 : 1)).map(t => t.value!);
  return { listening: listening.value, watching: watching.value, imageGeneration: imageGeneration.value, taskModels };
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
  const snapshot = { listening: media("listening"), watching: media("watching"), imageGeneration: media("imageGeneration"), tasks: [...tasks.values()] };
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
  const tasks = new Map(here.tasks.map(t => [t.id, t]));
  for (const row of there.tasks) {
    const old = tasks.get(row.id);
    tasks.set(row.id, old ? latest(old, row) : row);
  }
  // Concurrent additions can exceed the editor's limit. Keep the local list intact and still sync
  // the independent helpers and Review. The differing lists stay unconfirmed until there is room.
  const rows = [...tasks.values()];
  const full = rows.filter(t => t.value && t.id !== REVIEW_TASK_ID).length > TASK_MODELS_MAX;
  return {
    listening: latest(here.listening, there.listening), watching: latest(here.watching, there.watching),
    imageGeneration: latest(here.imageGeneration, there.imageGeneration),
    tasks: full ? [...here.tasks.filter(t => t.id !== REVIEW_TASK_ID), ...rows.filter(t => t.id === REVIEW_TASK_ID)] : rows,
  };
}

/** Only these four settings travel. Keep the clocks separate from linked_assets, which older builds prune. */
export class TaskModelSync {
  private receiving = false;

  constructor(private links: DeviceLinks, notify: () => void) {
    const { db, repos } = links.ctx;
    db.exec("CREATE TABLE IF NOT EXISTS linked_task_models (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL)");
    repos.settings.onTaskModelsChanged = (previous, next) => {
      if (this.receiving || taskModelRevision(previous) === taskModelRevision(next)) return;
      this.save(local(next, links.id, this.snapshot(previous)));
      db.afterCommit(notify);
    };
  }

  private save(snapshot: Snapshot) {
    this.links.ctx.db.prepare("INSERT OR REPLACE INTO linked_task_models VALUES(1,?)").run(JSON.stringify(snapshot));
  }

  snapshot(models = this.links.ctx.settings()): Snapshot {
    const row = this.links.ctx.db.prepare("SELECT json FROM linked_task_models WHERE id=1").get() as { json: string } | undefined;
    const old = row ? JSON.parse(row.json) as Snapshot : undefined;
    // A different Scarlet version may have written these settings while this one was closed.
    const current = local(models, this.links.id, old);
    if (!sameJson(old, current)) this.save(current);
    return current;
  }

  /** Return the other computer's actual choices, before merging, for the confirmation shown in Settings. */
  accept(input: unknown, maxTime: number): string {
    const remote = Snapshot.parse(input);
    const ids = new Set<string>();
    for (const row of remote.tasks) {
      if (ids.has(row.id) || (row.value && row.id !== row.value.id)) throw new Error("Invalid linked task.");
      ids.add(row.id);
    }
    if ([remote.listening, remote.watching, remote.imageGeneration, ...remote.tasks].some(r => r.time > maxTime)) {
      throw new Error("Linked model timestamp is too far in the future.");
    }
    const ctx = this.links.ctx;
    ctx.db.transaction(() => {
      const before = this.snapshot();
      const after = merge(before, remote);
      if (sameJson(before, after)) return;
      const next = settings(after);
      const current = ctx.settings();
      const patch = Object.fromEntries(Object.entries(next).filter(([key, value]) => !sameJson(current[key as keyof Models], value)));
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
