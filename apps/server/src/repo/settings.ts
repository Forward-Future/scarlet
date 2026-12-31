import { REVIEW_TASK_ID, ServerSettings } from "@scarlet/shared";
import type { Db } from "../db.js";
import { conflict } from "../errors.js";

/** Settings are a single JSON row; zod defaults fill anything missing. */
const DEFAULT_SETTINGS_INPUT = { transcription: {}, render: {} };
const TASK_MODEL_KEYS = ["defaultProjectModel", "listening", "watching", "imageGeneration", "taskModels", "taskModelConfigurations"] as const;

type LocalProvider = "whispercpp" | "none";
export type DefaultProvider = LocalProvider | (() => LocalProvider);

/** A patch changes what it names and keeps the rest. null clears a field: JSON can't carry undefined, so that's how an emptied one arrives. */
export function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    // JSON.parse makes "__proto__" an own key. Merged, it would set the result's prototype, whose fields zod then reads.
    if (v === undefined || k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (v === null) {
      delete out[k];
      continue;
    }
    // Each picker saves a complete choice. An omitted option returns to the provider default.
    const cur = k === "defaultProjectModel" || k === "listening" || k === "watching" || k === "imageGeneration" ? undefined : out[k];
    if (v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object" && !Array.isArray(cur)) {
      out[k] = deepMerge(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Two releases can share a library during an update. Keep fields that only the newer
 * release understands on disk. The public settings and incoming patches still go
 * through this release's schema, and an explicit clear must stay cleared.
 */
function forStorage(raw: string | undefined, previous: ServerSettings, merged: ServerSettings, patch: Record<string, unknown>) {
  const original = raw ? JSON.parse(raw) as Record<string, unknown> : {};
  const stored: Record<string, unknown> = { ...original, ...merged };
  for (const key of ["transcription", "render", "alphaFeatures"] as const) {
    const value = original[key];
    if (!value || typeof value !== "object") continue;
    const extras = Object.entries(value).filter(([field]) => !Object.hasOwn(previous[key], field));
    stored[key] = { ...Object.fromEntries(extras), ...merged[key] };
  }
  // The settings trigger distinguishes an explicit clear from a field an older writer left out.
  const transcription = patch.transcription as Record<string, unknown> | undefined;
  if (transcription?.elevenLabs === null) {
    stored.transcription = { ...(stored.transcription as ServerSettings["transcription"]), elevenLabs: null };
  }
  // Pickers replace their whole selection, including its tuning, only when changed.
  for (const key of TASK_MODEL_KEYS) {
    if (patch[key] === undefined && original[key] != null) stored[key] = original[key];
  }
  if (patch.defaultProjectModel === null) delete stored.defaultProjectModel;
  if (patch.taskModelConfigurations === null) delete stored.taskModelConfigurations;
  // Older releases sharing this library treat every task as a hand-off and accept only 20.
  // Keep the automatic reviewer outside that list on disk so they can still read and save settings.
  if (patch.taskModels !== undefined) {
    stored.taskModels = merged.taskModels.filter(t => t.id !== REVIEW_TASK_ID);
    stored.finalReviewer = merged.taskModels.find(t => t.id === REVIEW_TASK_ID);
  }
  return stored;
}

export class SettingsRepo {
  /** When linking is available, record model revisions in the same transaction as the choices. */
  onTaskModelsChanged?: (previous: ServerSettings, next: ServerSettings, initial: boolean) => void;
  private cache: ServerSettings | null = null;
  private raw?: string;
  private revision = 0;
  private liveRevision = 0;
  private liveController = new AbortController();
  private cachedDefault?: LocalProvider;
  private transcriptionController = new AbortController();

  get transcriptionSignal(): AbortSignal {
    return this.transcriptionController.signal;
  }
  transcriptionPolicy() {
    const settings = this.get().transcription;
    return { settings, revision: this.revision, signal: this.transcriptionSignal };
  }
  liveDictationPolicy(): ReturnType<SettingsRepo["transcriptionPolicy"]> {
    const settings = this.get().transcription;
    return { settings, revision: this.liveRevision, signal: this.liveController.signal };
  }
  constructor(private readonly db: Db, private readonly defaultProvider: DefaultProvider = "none") {}

  /** An environment override can retire an old identity without changing the editor's saved switch. */
  retireTelemetryIdentity(): void {
    this.db.prepare(`INSERT INTO settings (id, json, telemetry_revision) VALUES (1, '{}', 1)
      ON CONFLICT(id) DO UPDATE SET telemetry_revision = telemetry_revision + 1`).run();
  }

  telemetryPreference(): { enabled: boolean; revision: number } {
    const row = this.db.prepare("SELECT json_extract(json, '$.telemetryEnabled') AS enabled, telemetry_revision AS revision FROM settings WHERE id = 1")
      .get() as { enabled: number | null; revision: number } | undefined;
    return { enabled: row?.enabled !== 0, revision: row?.revision ?? 0 };
  }

  get(): ServerSettings {
    const row = this.db.prepare("SELECT json, transcription_revision, live_dictation_revision FROM settings WHERE id = 1").get() as
      { json: string; transcription_revision: number; live_dictation_revision: number } | undefined;
    const revision = row?.transcription_revision ?? 0;
    // Both counters only increase. Live recordings depend on both file settings and microphone consent.
    const liveRevision = revision + (row?.live_dictation_revision ?? 0);
    const defaultProvider = typeof this.defaultProvider === "function" ? this.defaultProvider() : this.defaultProvider;
    if (this.cache && this.raw === row?.json && this.revision === revision && this.liveRevision === liveRevision && this.cachedDefault === defaultProvider) return this.cache;
    const defaults = { ...DEFAULT_SETTINGS_INPUT, transcription: { provider: defaultProvider } };
    const saved = row ? JSON.parse(row.json) : {};
    if (saved.transcription?.elevenLabs === null) delete saved.transcription.elevenLabs;
    if (saved.finalReviewer?.id === REVIEW_TASK_ID && Array.isArray(saved.taskModels)
      && !saved.taskModels.some((t: { id: string }) => t.id === REVIEW_TASK_ID)) {
      saved.taskModels.push(saved.finalReviewer);
    }
    const settings = ServerSettings.parse(deepMerge(defaults, saved));
    // Transcription can't be turned off any more: an "Off" saved before goes back to the engine Scarlet ships with.
    // "none" stays only for a build that has no engine to run, where it says transcription is unavailable.
    if (settings.transcription.provider === "none") settings.transcription.provider = defaultProvider;
    const prior = this.cache?.transcription;
    const transcription = settings.transcription;
    const revoke = prior && (this.revision !== revision || transcription.provider !== prior.provider);
    const revokeLive = prior && (revoke || this.liveRevision !== liveRevision);
    this.liveRevision = liveRevision;
    this.cache = settings;
    this.cachedDefault = defaultProvider;
    this.raw = row?.json;
    this.revision = revision;
    if (revokeLive) {
      const previous = this.liveController;
      this.liveController = new AbortController();
      previous.abort(conflict("transcription_settings_changed", "Dictation stopped because its settings changed."));
    }
    if (revoke) {
      const previous = this.transcriptionController;
      this.transcriptionController = new AbortController();
      const optionsChanged = prior.provider === "elevenlabs" && transcription.provider === prior.provider &&
        (transcription.language !== prior.language || JSON.stringify(transcription.elevenLabs) !== JSON.stringify(prior.elevenLabs));
      previous.abort(conflict("transcription_settings_changed", optionsChanged
        ? "Transcription stopped because its settings changed."
        : "Transcription stopped because the provider changed in Settings or a different local model was selected."));
    }
    return this.cache;
  }

  /** `check` sees the settings the patch would save, and refuses them by throwing before anything is written. */
  update(patch: Record<string, unknown>, check?: (next: ServerSettings, previous: ServerSettings) => void): ServerSettings {
    this.db.savepoint(() => {
      const previous = this.get();
      // Import the old desktop preference once, without overwriting a linked choice that arrived during startup.
      const initial = "initialProjectModel" in patch && !("defaultProjectModel" in patch);
      if (initial && !previous.defaultProjectModel) patch = { ...patch, defaultProjectModel: patch.initialProjectModel };
      // A number of render jobs the editor saves is theirs; until then the engine sizes it to the computer. A patch that
      // only repeats the saved number (a form sending the whole section back) chooses nothing.
      const render = patch.render as Record<string, unknown> | undefined;
      if (render && render.concurrency !== undefined && render.concurrencyChosen === undefined &&
          (render.concurrency === null || render.concurrency !== previous.render.concurrency)) {
        patch = { ...patch, render: { ...render, concurrencyChosen: render.concurrency === null ? null : true } };
      }
      const merged = ServerSettings.parse(deepMerge(previous as unknown as Record<string, unknown>, patch));
      check?.(merged, previous);
      // A first save also passes through the policy revision trigger.
      if (this.raw === undefined) this.db.prepare("INSERT INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify(previous));
      this.db.prepare("UPDATE settings SET json = ? WHERE id = 1").run(JSON.stringify(forStorage(this.raw, previous, merged, patch)));
      if (this.onTaskModelsChanged && TASK_MODEL_KEYS.some(key => key in patch)) {
        this.onTaskModelsChanged(previous, this.get(), initial);
      }
    });
    return this.get();
  }
}
