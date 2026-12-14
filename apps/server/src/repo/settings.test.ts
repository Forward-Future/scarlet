import { expect, it } from "vitest";
import { REVIEW_TASK_ID, TASK_MODELS_MAX } from "@scarlet/shared";
import { Db, openDb } from "../db.js";
import { migrate, retireDefaultCuttingTask } from "../dbMigrations.js";
import { createRepos } from "./index.js";
import { deepMerge } from "./settings.js";

it("persists the automatic review separately so older releases can read a full list of tasks", () => {
  const db = openDb(":memory:");
  const { settings } = createRepos(db, "none");
  const tasks = Array.from({ length: TASK_MODELS_MAX }, (_, i) => ({ id: "custom-" + i, name: "Task", description: "", model: "same" }));
  const review = { id: REVIEW_TASK_ID, name: "Review", description: "", model: "claude:reviewer", effort: "high" };
  settings.update({ taskModels: [...tasks, review] });
  const raw = () => JSON.parse((db.prepare("SELECT json FROM settings WHERE id = 1").get() as { json: string }).json);
  expect(raw().taskModels).toEqual(tasks);
  expect(settings.update({ checkIn: settings.get().checkIn }).taskModels).toEqual([...tasks, review]);
  expect(settings.update({ taskModels: tasks }).taskModels).toEqual(tasks);
  expect(raw().finalReviewer).toBeUndefined();
  db.close();
});

it("reads an Off saved before as the engine Scarlet ships with, since transcription can't be turned off", () => {
  const repos = createRepos(openDb(":memory:"), "whispercpp");
  repos.settings.update({ transcription: { provider: "none" } });
  expect(repos.settings.get().transcription.provider).toBe("whispercpp");
});

it("keeps saying none where the build has no engine to run", () => {
  const repos = createRepos(openDb(":memory:"), "none");
  expect(repos.settings.get().transcription.provider).toBe("none");
  repos.settings.update({ transcription: { provider: "openai" } });
  expect(repos.settings.get().transcription.provider).toBe("openai");
});

it("counts a number of render jobs as chosen only once someone saves a different one", () => {
  const repos = createRepos(openDb(":memory:"), "none");
  // The Settings page sends the whole render section back, with the default it was given.
  repos.settings.update({ render: { ...repos.settings.get().render, hwaccel: "none" } });
  expect(repos.settings.get().render.concurrencyChosen).toBeUndefined();
  repos.settings.update({ render: { concurrency: 3 } });
  expect(repos.settings.get().render).toMatchObject({ concurrency: 3, concurrencyChosen: true });
  repos.settings.update({ render: { concurrency: null } });
  expect(repos.settings.get().render.concurrencyChosen).toBeUndefined();
});

it("retires an untouched default Cutting task once while keeping a customized or newly added Cutting task", () => {
  const db = new Db(":memory:");
  migrate(db);
  db.prepare("INSERT INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify({
    taskModels: [
      { id: "cutting", name: "Cutting", description: "Cutting words, pauses, retakes and mistakes, and tightening the video.", model: "same" },
      { id: "motion-graphics", name: "Motion graphics", description: "Titles.", model: "codex:gpt-6.1-sol" },
    ],
  }));
  retireDefaultCuttingTask(db);
  const repos = createRepos(db, "none");
  expect(repos.settings.get().taskModels.map(t => t.id)).toEqual(["motion-graphics"]);
  // Adding a Cutting task manually later stays even before a separate model is picked.
  repos.settings.update({ taskModels: [{ id: "cutting", name: "Cutting", description: "", model: "same" }, ...repos.settings.get().taskModels] });
  retireDefaultCuttingTask(db);
  expect(repos.settings.get().taskModels.map(t => t.id)).toEqual(["cutting", "motion-graphics"]);

  // An existing Cutting task explicitly given a model of its own is preserved.
  const customDb = new Db(":memory:");
  migrate(customDb);
  customDb.prepare("INSERT INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify({
    taskModels: [
      { id: "cutting", name: "Cutting", description: "Cutting words.", model: "claude:opus" },
      { id: "motion-graphics", name: "Motion graphics", description: "Titles.", model: "same" },
    ],
  }));
  retireDefaultCuttingTask(customDb);
  expect(createRepos(customDb, "none").settings.get().taskModels.map(t => [t.id, t.model])).toEqual([
    ["cutting", "claude:opus"],
    ["motion-graphics", "same"],
  ]);
});

it.each(["listening", "watching", "imageGeneration"] as const)("replaces the entire %s selection on save", key => {
  const db = openDb(":memory:");
  const { settings } = createRepos(db, "none");
  const model = "test:example";
  settings.update({ [key]: model });
  settings.update({ [key]: { model, effort: "a", serviceTier: "b" } });
  expect(createRepos(db, "none").settings.get()[key]).toEqual({ model, effort: "a", serviceTier: "b" });
  expect(settings.update({ [key]: { model, effort: "a" } })[key]).toEqual({ model, effort: "a" });
  expect(settings.update({ [key]: "auto" })[key]).toBe("auto");
});

it.each(["Remove only the first take.", ""])("preserves the editor's Cutting description on upgrade, including %j", description => {
  const db = new Db(":memory:");
  try {
    migrate(db);
    const task = { id: "cutting", name: "Cutting", description, model: "same" };
    db.prepare("INSERT INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify({ taskModels: [task] }));
    retireDefaultCuttingTask(db);
    expect(createRepos(db, "none").settings.get().taskModels).toEqual([task]);
  } finally { db.close(); }
});

it("keeps another release's fields on disk without accepting unknown patches or reviving a cleared field", () => {
  const db = openDb(":memory:");
  try {
    const original = {
      otherSetting: "future",
      transcription: { language: "en", otherOption: 1 },
      render: { otherOption: true }, alphaFeatures: { otherToggle: true },
      listening: { model: "test:ears", otherOption: true },
      taskModels: [{ id: "titles", name: "Titles", model: "same", otherOption: 1 }],
    };
    db.prepare("INSERT INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify(original));
    const { settings } = createRepos(db, "none");
    const updated = settings.update({ transcription: { language: null, injected: true }, otherSetting: "altered", alphaFeatures: { projectTabs: true } });
    expect(updated).not.toHaveProperty("otherSetting");
    expect(updated.transcription).not.toHaveProperty("otherOption");
    expect(updated.alphaFeatures).toEqual({ projectTabs: true, learnFromVideos: false });
    const stored = JSON.parse((db.prepare("SELECT json FROM settings WHERE id = 1").get() as { json: string }).json);
    expect(stored).toMatchObject({ ...original, transcription: { otherOption: 1 } });
    expect(stored.transcription).not.toHaveProperty("language");
    expect(stored.transcription).not.toHaveProperty("injected");
    expect(createRepos(db, "none").settings.get()).toEqual(updated);
  } finally { db.close(); }
});

it("merges no key that would reach an object's prototype, as JSON.parse can spell them", () => {
  const patch = JSON.parse(`{"transcription":{"localModel":"custom","__proto__":{"whisperCppPath":"/tmp/x"},
    "constructor":{"prototype":{"whisperModelPath":"/etc/hostname"}}},"prototype":{"a":1}}`) as Record<string, unknown>;
  const merged = deepMerge({ transcription: { provider: "none" } }, patch) as { transcription: Record<string, unknown> };
  expect(merged).toEqual({ transcription: { provider: "none", localModel: "custom" } });
  expect(Object.getPrototypeOf(merged.transcription)).toBe(Object.prototype);
  expect(merged.transcription.whisperCppPath).toBeUndefined();
  const repos = createRepos(openDb(":memory:"), "none");
  repos.settings.update(patch);
  expect(repos.settings.get().transcription).not.toHaveProperty("whisperCppPath");
  expect(repos.settings.get().transcription).not.toHaveProperty("whisperModelPath");
});

it("saves nothing when the check refuses the settings a patch would make", () => {
  const repos = createRepos(openDb(":memory:"), "none");
  expect(() => repos.settings.update({ promptSuggestions: false }, next => {
    if (!next.promptSuggestions) throw new Error("refused");
  })).toThrow("refused");
  expect(repos.settings.get().promptSuggestions).toBe(true);
});
