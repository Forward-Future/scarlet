import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { STYLE_GUIDE_LIMITS } from "@scarlet/shared";
import { createProject, LEFT_OUT_READING } from "@scarlet/timeline";
import { createRepos } from "./repo/index.js";
import { createApp } from "./app.js";
import { Db, ensureGraphics, migrate, openDb } from "./db.js";
import { wireHostExportCompletion } from "./devices/export.js";
import { startWalCheckpointer } from "./walCheckpointer.js";
import { foldStrandedPasses, recordLeftOutFootage, retireLeftoverPasses } from "./services/changes.js";
import { migrateGlobalSkills } from "./services/skills.js";
import { seedSkillList } from "./services/skillSeed.js";
import { continueReadyRuns } from "./services/taskRecovery.js";
import { migrateDialogueOperations, settleClosingChecks } from "./services/tasks.js";
import { scheduleTrashPurge } from "./services/trash.js";

let directory: string;
let db: Db;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-db-test-"));
  db = new Db(join(directory, "plain.db"));
  db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, pinned INTEGER)");
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

/** How long a test waits for the drive. On GitHub's Windows computers it can stand still for more than a minute. */
const DRIVE_MS = process.platform === "win32" ? 120_000 : 30_000;

const bodies = () => (db.prepare("SELECT body FROM notes ORDER BY id").all() as { body: string | null }[]).map(row => row.body);

it("releases a damaged database on failed startup and preserves the SQLite error", () => {
  const file = join(directory, "unreadable.db");
  writeFileSync(file, Buffer.alloc(4096, 42));
  const closed = vi.spyOn(Db.prototype, "close");
  expect(() => openDb(file)).toThrow(expect.objectContaining({ code: "ERR_SQLITE_ERROR", errcode: 26 }));
  expect(closed).toHaveBeenCalledOnce();
  rmSync(file);
});

it("checkpoints a busy library off the writer thread and preserves committed edits on close", async () => {
  const file = join(directory, "library.db");
  const library = openDb(file);
  const sync = library.pragma("synchronous", { simple: true });
  const initialSize = statSync(file).size;
  library.pragma("wal_autocheckpoint = 517");
  const worker = startWalCheckpointer(library, file, () => {}, 50);
  try {
    await expect.poll(() => library.pragma("wal_autocheckpoint", { simple: true })).toBe(0);
    library.exec("CREATE TABLE edits (body TEXT)");
    const save = library.prepare("INSERT INTO edits VALUES (?)");
    library.transaction(() => { for (let i = 0; i < 300; i++) save.run("x".repeat(4000)); })();
    await expect.poll(() => statSync(file).size, { timeout: 5000 }).toBeGreaterThan(initialSize + 1_000_000);
    expect(library.pragma("synchronous", { simple: true })).toBe(sync);
  } finally {
    await worker?.stop();
    library.close();
  }
  const reopened = openDb(file);
  try {
    expect(reopened.prepare("SELECT count(*) AS n FROM edits").get()).toEqual({ n: 300 });
  } finally { reopened.close(); }
});

it("lets lone writes gather before the next checkpoint, instead of starting the file over for each", async () => {
  const file = join(directory, "library.db"), wal = file + "-wal";
  const library = openDb(file);
  const worker = startWalCheckpointer(library, file, () => {}, 20);
  try {
    await expect.poll(() => library.pragma("wal_autocheckpoint", { simple: true }), { timeout: DRIVE_MS }).toBe(0);
    library.exec("CREATE TABLE edits (body TEXT)");
    const save = library.prepare("INSERT INTO edits VALUES (?)");
    library.transaction(() => { for (let i = 0; i < 300; i++) save.run("x".repeat(4000)); })();
    // The header counts how often the file was started over.
    const startedOver = () => readFileSync(wal).readUInt32BE(12);
    await expect.poll(() => { save.run("lone"); return statSync(wal).size; }, { timeout: DRIVE_MS, interval: 50 }).toBeLessThan(64 * 1024);
    const before = startedOver();
    for (let i = 0; i < 5; i++) {
      save.run("lone");
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    expect(startedOver()).toBe(before);
  } finally {
    await worker?.stop();
    library.close();
  }
}, DRIVE_MS + 60_000);

it("lets a few ordinary saves gather too, since the one that starts the file over waits for the drive twice", async () => {
  const file = join(directory, "library.db"), wal = file + "-wal";
  const library = openDb(file);
  const worker = startWalCheckpointer(library, file, () => {}, 20);
  try {
    await expect.poll(() => library.pragma("wal_autocheckpoint", { simple: true }), { timeout: DRIVE_MS }).toBe(0);
    library.exec("CREATE TABLE versions (body TEXT)");
    const save = library.prepare("INSERT INTO versions VALUES (?)"), startedOver = () => readFileSync(wal).readUInt32BE(12);
    // A new library's tables fill the file past its limit, so it is started over once for those.
    await expect.poll(() => { save.run("first"); return statSync(wal).size; }, { timeout: DRIVE_MS, interval: 50 }).toBeLessThan(64 * 1024);
    const before = startedOver();
    // About what a version of a long edit takes.
    for (let i = 0; i < 5; i++) {
      save.run("x".repeat(130_000));
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    expect(startedOver()).toBe(before);
  } finally {
    await worker?.stop();
    library.close();
  }
}, DRIVE_MS + 60_000);

it("keeps automatic checkpoints when the background connection cannot open", async () => {
  const log = vi.fn();
  db.pragma("wal_autocheckpoint = 517");
  const worker = startWalCheckpointer(db, join(directory, "missing", "library.db"), log);
  try {
    await expect.poll(() => log.mock.calls.length).toBe(1);
  } finally { await worker?.stop(); }
  expect(db.pragma("wal_autocheckpoint", { simple: true })).toBe(517);
});

it("saves a passing note without waiting for the drive, and goes back to waiting", () => {
  const file = join(directory, "unsynced.db");
  const [here, other] = [openDb(file), openDb(file)];
  try {
    here.exec("CREATE TABLE seen(at)");
    const level = () => here.pragma("synchronous", { simple: true }), write = here.prepare("INSERT INTO seen VALUES (?)");
    expect(level()).toBe(2);
    expect(here.unsynced(() => { write.run(1); return level(); })).toBe(1);
    expect(level()).toBe(2);
    expect(() => here.unsynced(() => { throw new Error("stopped"); })).toThrow("stopped");
    expect(level()).toBe(2);
    here.transaction(() => { here.unsynced(() => write.run(2)); expect(level()).toBe(2); })();
    expect(other.prepare("SELECT at FROM seen").all()).toEqual([{ at: 1 }, { at: 2 }]);
  } finally { here.close(); other.close(); }
});

it("stores a missing value as NULL and a boolean as 0 or 1", () => {
  db.prepare("INSERT INTO notes (body, pinned) VALUES (?, ?), (?, ?)").run(undefined, true, "kept", false);
  expect(db.prepare("SELECT body, pinned FROM notes ORDER BY id").all()).toEqual([{ body: null, pinned: 1 }, { body: "kept", pinned: 0 }]);
  expect(db.prepare("SELECT body FROM notes WHERE pinned = ?").get(false)).toEqual({ body: "kept" });
  expect([...db.prepare("SELECT pinned FROM notes ORDER BY id").iterate()]).toEqual([{ pinned: 1 }, { pinned: 0 }]);
});

it("reads a pragma as a row or its one value, and sets one", () => {
  expect(db.pragma("user_version = 7")).toBeUndefined();
  expect(db.pragma("user_version")).toEqual({ user_version: 7 });
  expect(db.pragma("user_version", { simple: true })).toBe(7);
  // A pragma with nothing to report has no row.
  expect(db.pragma("table_info(nothing_by_this_name)")).toBeUndefined();
});

it("undoes a part of a transaction that throws and keeps the rest, with only the kept part's effects", () => {
  const effects: string[] = [];
  const part = (body: string, fail = false) => db.savepoint(() => {
    db.prepare("INSERT INTO notes (body) VALUES (?)").run(body);
    db.afterCommit(() => effects.push(body));
    if (fail) throw new Error(`${body} failed`);
    return body;
  });
  db.transaction(() => {
    expect(part("first")).toBe("first");
    expect(() => part("second", true)).toThrow("second failed");
    part("third");
    expect(effects).toEqual([]);
  }, "immediate")();
  expect(bodies()).toEqual(["first", "third"]);
  expect(effects).toEqual(["first", "third"]);
  // With no transaction open it is one of its own.
  expect(() => part("fourth", true)).toThrow("fourth failed");
  expect(part("fifth")).toBe("fifth");
  expect(bodies()).toEqual(["first", "third", "fifth"]);
  expect(db.inTransaction).toBe(false);
});

it("undoes a transaction that throws, and runs none of the effects it scheduled", () => {
  const effects: string[] = [];
  const write = db.transaction((body: string, fail: boolean) => {
    db.prepare("INSERT INTO notes (body) VALUES (?)").run(body);
    expect(db.inTransaction).toBe(true);
    db.afterCommit(() => effects.push(`${body} announced with ${bodies().length} saved`));
    if (fail) throw new Error("changed my mind");
    return body.length;
  }, "immediate");
  expect(() => write("lost", true)).toThrow("changed my mind");
  expect(db.inTransaction).toBe(false);
  expect(bodies()).toEqual([]);
  expect(effects).toEqual([]);
  // The effect waits for the commit: it sees the row as saved.
  expect(write("kept", false)).toBe(4);
  expect(effects).toEqual(["kept announced with 1 saved"]);
  // Outside a transaction the write is already visible, so an effect runs at once.
  db.afterCommit(() => effects.push("now"));
  expect(effects.at(-1)).toBe("now");
});

// Node before 22.16 cannot tell whether SQLite still holds the transaction, so it rolls back as before.
it.skipIf(!("isTransaction" in new DatabaseSync(":memory:")))("throws SQLite's own error when SQLite has already undone the transaction", () => {
  const write = (body: string) => db.prepare("INSERT INTO notes (body) VALUES (?)").run(body);
  db.exec("CREATE TEMP TRIGGER refuse BEFORE INSERT ON main.notes WHEN NEW.body = 'refused' BEGIN SELECT RAISE(ROLLBACK, 'refused by trigger'); END");
  expect(() => db.transaction(() => { write("first"); write("refused"); })()).toThrow("refused by trigger");
  expect(() => db.transaction(() => { write("first"); db.savepoint(() => write("refused")); })()).toThrow("refused by trigger");
  // A full disk: the file may not grow past its current size.
  db.pragma(`max_page_count = ${db.pragma("page_count", { simple: true })}`);
  expect(() => db.transaction(() => { write("first"); write("x".repeat(20_000)); })()).toThrow("database or disk is full");
  db.pragma("max_page_count = 1073741823");
  db.transaction(() => write("kept"))();
  expect(bodies()).toEqual(["kept"]);
});

it("keeps a committed write and the effects after it when one effect throws, and reports the one that threw", () => {
  const reported: unknown[] = [], ran: string[] = [];
  db.onEffectError = error => reported.push(error);
  const failure = new Error("listener broke");
  const result = db.transaction(() => {
    db.prepare("INSERT INTO notes (body) VALUES ('saved')").run();
    db.afterCommit(() => ran.push("first"));
    db.afterCommit(() => { throw failure; });
    db.afterCommit(() => ran.push("third"));
    return "returned";
  })();
  expect(result).toBe("returned");
  expect(bodies()).toEqual(["saved"]);
  expect(ran).toEqual(["first", "third"]);
  expect(reported).toEqual([failure]);
});

it("warns the process about a failed effect when nothing else is listening", () => {
  const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  db.transaction(() => { db.afterCommit(() => { throw "not even an error"; }); })();
  expect(warned).toHaveBeenCalledWith("not even an error");
});

it("writes a failed after-commit listener to the engine log with where it threw", async () => {
  const lines: string[] = [];
  const { ctx } = createApp({ dataDir: join(directory, "engine"), skillsSeedDir: join(directory, "empty-seed"), env: {}, log: line => lines.push(line) });
  try {
    lines.length = 0;
    ctx.db.transaction(() => {
      ctx.bus.on("ws", function brokenListener() { throw new Error("listener broke"); });
      ctx.bus.publish({ type: "render.settings.updated" });
    })();
    expect(lines).toEqual([expect.stringMatching(/^\[error\] after-commit listener failed: Error: listener broke\n\s+at .*brokenListener/)]);
  } finally { await ctx.close(); }
});

it("brings a new library up to date once, and leaves an up-to-date one alone", () => {
  const file = join(directory, "library.db");
  const library = openDb(file);
  const version = library.pragma("user_version", { simple: true }) as number;
  expect(version).toBeGreaterThanOrEqual(20);
  expect(library.prepare("SELECT count(*) AS runs FROM task_usage").get()).toEqual({ runs: 0 });
  expect(library.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(library.pragma("foreign_keys", { simple: true })).toBe(1);
  // 2 is MEMORY: a large sort never writes a temporary file on the engine's thread.
  expect(library.pragma("temp_store", { simple: true })).toBe(2);
  library.prepare("INSERT INTO settings (id, json) VALUES (1, '{}')").run();
  library.close();
  const again = openDb(file);
  expect(again.pragma("user_version", { simple: true })).toBe(version);
  expect(again.prepare("SELECT json FROM settings").get()).toEqual({ json: "{}" });
  again.close();
});

it("recovers first-video format decisions in a library with a newer schema version", () => {
  const file = join(directory, "formats.db");
  const library = openDb(file);
  const repos = createRepos(library);
  const fresh = repos.projects.insert(createProject("Audio first"));
  repos.projects.putMedia(fresh.id, { id: "mic", kind: "audio", name: "Voice", path: "voice.wav" }, "ready");
  const imported = repos.projects.insert(createProject("Existing video"));
  repos.projects.putMedia(imported.id, { id: "camera", kind: "video", name: "Phone", path: "phone.mov", width: 1080, height: 1920 }, "ready");
  const chosen = repos.projects.insert(createProject("Explicit landscape"));
  repos.activity.put({ id: "choice", projectId: chosen.id, type: "project.updated", actor: { type: "human", name: "Editor" },
    summary: "Set project format", data: { settings: chosen.settings }, createdAt: chosen.createdAt! });
  library.exec("ALTER TABLE projects DROP COLUMN format_set");
  const newerVersion = (library.pragma("user_version", { simple: true }) as number) + 8;
  library.pragma(`user_version = ${newerVersion}`);
  library.close();

  const reopened = openDb(file);
  try {
    expect(reopened.pragma("user_version", { simple: true })).toBe(newerVersion);
    const { projects } = createRepos(reopened);
    expect(projects.formatSet(fresh.id)).toBe(false);
    expect(projects.formatSet(imported.id)).toBe(true);
    expect(projects.formatSet(imported.id, true)).toBe(false);
    expect(projects.formatSet(chosen.id)).toBe(true);
    expect(projects.formatSet(chosen.id, true)).toBe(true);
  } finally { reopened.close(); }
});

it("adds the import marker by name without labeling an older cache request as a new import", () => {
  const library = openDb(join(directory, "cache.db"));
  try {
    const repos = createRepos(library);
    const project = repos.projects.insert(createProject("Existing footage"));
    repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mov" }, "ready");
    const version = library.pragma("user_version", { simple: true });
    library.exec("ALTER TABLE source_cache_requests DROP COLUMN initial_import");
    library.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES ('camera', ?)").run(process.pid);
    migrate(library);
    expect(library.pragma("user_version", { simple: true })).toBe(version);
    expect(library.prepare("SELECT worker_pid, initial_import FROM source_cache_requests").get()).toEqual({ worker_pid: process.pid, initial_import: 0 });
  } finally { library.close(); }
});

it("installs the telemetry revision by name, beside a library whose numbered migration already added it", () => {
  const file = join(directory, "telemetry.db");
  const library = openDb(file);
  const version = library.pragma("user_version", { simple: true }) as number;
  const revision = () => library.prepare("SELECT telemetry_revision AS n FROM settings WHERE id = 1").get() as { n: number };
  library.prepare("INSERT INTO settings (id, json) VALUES (1, '{}')").run();
  // A library that had it from the numbered migration keeps it, its trigger and its count, with no change of version.
  library.prepare("UPDATE settings SET json = '{\"telemetryEnabled\":false}'").run();
  expect(revision()).toEqual({ n: 1 });
  library.close();
  let again = openDb(file);
  expect(again.pragma("user_version", { simple: true })).toBe(version);
  expect(again.prepare("SELECT telemetry_revision AS n FROM settings").get()).toEqual({ n: 1 });
  // A library at the same number without it, as a checkout's own numbers could leave one, gets it by name.
  again.exec("DROP TRIGGER telemetry_preference_changed; ALTER TABLE settings DROP COLUMN telemetry_revision;");
  again.close();
  again = openDb(file);
  try {
    expect(again.pragma("user_version", { simple: true })).toBe(version);
    again.prepare("UPDATE settings SET json = '{\"telemetryEnabled\":true}'").run();
    expect(again.prepare("SELECT telemetry_revision AS n FROM settings").get()).toEqual({ n: 1 });
  } finally { again.close(); }
});

it("doesn't run a migration again when another engine applied it after the version was read", () => {
  const file = join(directory, "shared.db");
  const first = openDb(file);
  const version = first.pragma("user_version", { simple: true });
  // A second engine opening the same library read the version before the first finished migrating it.
  const second = new Db(file);
  const read = second.pragma.bind(second);
  let stale = true;
  vi.spyOn(second, "pragma").mockImplementation((text, opts) => {
    if (text === "user_version" && stale) { stale = false; return 0; }
    return read(text, opts);
  });
  expect(() => migrate(second)).not.toThrow();
  expect(read("user_version", { simple: true })).toBe(version);
  first.close();
  second.close();
});

it.each([false, true])("installs the ElevenLabs transcription policy by name in a library with a newer schema version (beta trigger: %s)", beta => {
  const file = join(directory, "transcription-policy.db");
  const old = new Db(file);
  migrate(old, 26);
  old.pragma("user_version = 99");
  old.prepare("INSERT INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify({
    transcription: { provider: "elevenlabs", elevenLabs: { labelSpeakers: false, inferSpeakerNames: true } },
  }));
  if (beta) old.exec(`CREATE TRIGGER elevenlabs_transcription_changed AFTER UPDATE OF json ON settings
    BEGIN UPDATE settings SET transcription_revision = transcription_revision + 1 WHERE id = NEW.id; END;`);
  const library = openDb(file);
  try {
    expect(library.pragma("user_version", { simple: true })).toBe(99);
    const { settings } = createRepos(library);
    const previous = settings.transcriptionPolicy();
    expect(previous.settings.elevenLabs).toEqual({ labelSpeakers: false, inferSpeakerNames: true });
    old.exec("UPDATE settings SET json = json_set(json, '$.transcription.elevenLabs.labelSpeakers', json('true'))");
    const current = settings.transcriptionPolicy();
    expect(current.settings.elevenLabs).toEqual({ labelSpeakers: true, inferSpeakerNames: true });
    expect(current.revision).toBe(previous.revision + 1);
    expect(previous.signal.aborted).toBe(true);
  } finally {
    library.close();
    old.close();
  }
});

it("revokes microphone consent across engines without cancelling file transcription", () => {
  const file = join(directory, "dictation-consent.db");
  const library = openDb(file);
  const other = openDb(file);
  try {
    const { settings } = createRepos(library);
    const writer = createRepos(other).settings;
    settings.update({ transcription: { provider: "elevenlabs" } });
    const batch = settings.transcriptionPolicy();
    const toggle = (liveDictation: boolean) => writer.update({ transcription: { elevenLabs: { liveDictation } } });
    toggle(true);
    const mic = settings.liveDictationPolicy();
    toggle(false);
    toggle(true);
    const resumed = settings.liveDictationPolicy();
    expect(resumed.revision).toBe(mic.revision + 2);
    expect(mic.signal.aborted).toBe(true);
    expect(settings.transcriptionPolicy().revision).toBe(batch.revision);
    expect(batch.signal.aborted).toBe(false);
    writer.update({ transcription: { elevenLabs: { modelId: "another" } } });
    settings.get();
    expect(batch.signal.aborted).toBe(true);
    expect(resumed.signal.aborted).toBe(true);
  } finally {
    other.close();
    library.close();
  }
});

it("preserves ElevenLabs preferences across older settings writes and allows an explicit clear", () => {
  const file = join(directory, "transcription-preferences.db");
  const library = openDb(file);
  const old = new Db(file);
  try {
    const { settings } = createRepos(library);
    const hasPreferences = { labelSpeakers: false, inferSpeakerNames: true, keyterms: ["Garden"] };
    settings.update({ telemetryEnabled: false, transcription: { provider: "whispercpp", elevenLabs: hasPreferences } });
    const local = settings.transcriptionPolicy();
    old.prepare("UPDATE settings SET json = ? WHERE id = 1").run(JSON.stringify({
      transcription: { provider: "whispercpp" }, render: { concurrency: 3 },
    }));
    expect(settings.get()).toMatchObject({ telemetryEnabled: false, transcription: { elevenLabs: hasPreferences }, render: { concurrency: 3 } });
    expect(settings.transcriptionPolicy().revision).toBe(local.revision);
    expect(local.signal.aborted).toBe(false);

    settings.update({ transcription: { provider: "elevenlabs" } });
    const active = settings.transcriptionPolicy();
    settings.update({ transcription: { elevenLabs: null } });
    const cleared = settings.transcriptionPolicy();
    expect(cleared.settings.elevenLabs).toBeUndefined();
    expect(cleared.revision).toBe(active.revision + 1);
    expect(active.signal.aborted).toBe(true);
  } finally {
    library.close();
    old.close();
  }
});

it("preserves a telemetry opt-out across upgrades and later settings changes from an older engine", () => {
  const file = join(directory, "telemetry.db");
  const old = new Db(file);
  migrate(old, 26); // Last public schema before the Settings switch.
  const previous = { transcription: {}, noteCleanup: {}, render: {} };
  old.prepare("INSERT INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify(previous));
  const library = openDb(file);
  try {
    const { settings } = createRepos(library);
    expect(settings.telemetryPreference()).toEqual({ enabled: true, revision: 0 });
    settings.update({ telemetryEnabled: false });
    // Older releases save the entire settings row, including only keys recognized by their schema.
    old.prepare("UPDATE settings SET json = ? WHERE id = 1").run(JSON.stringify({ ...previous, render: { concurrency: 3 } }));
    expect(settings.telemetryPreference()).toEqual({ enabled: false, revision: 1 });
    expect(settings.get()).toMatchObject({ telemetryEnabled: false, render: { concurrency: 3 } });
    settings.update({ telemetryEnabled: true });
    expect(settings.telemetryPreference()).toEqual({ enabled: true, revision: 2 });
  } finally {
    library.close();
    old.close();
  }
});

it("backfills only successful transcriptions and preserves them across old writers updating the same transcript", () => {
  const library = new Db(":memory:");
  try {
    migrate(library, 25); // Last release before media stored transcription history.
    const sourceAt = "2026-01-01T00:00:00.000Z", successAt = "2026-01-02T00:00:00.000Z", later = "2026-01-03T00:00:00.000Z";
    library.prepare("INSERT INTO projects(id,name,settings,created_at,updated_at) VALUES ('p','test','{}',?,?)").run(sourceAt, sourceAt);
    const file = (id: string, doc: Record<string, unknown>) => {
      const fields = { transcriptId: "trs_" + id, importId: "import_" + id };
      library.prepare("INSERT INTO media(id,project_id,status,json,created_at) VALUES (?,'p','ready',?,?)").run(id, JSON.stringify(fields), sourceAt);
      library.prepare("INSERT INTO transcripts(id,media_id,project_id,json,created_at) VALUES (?,?,'p',?,?)")
        .run(fields.transcriptId, id, JSON.stringify(doc), doc.createdAt);
    };
    const task = (mediaId: string, state: string, at: string, localModel?: string) => {
      const doc = { context: { mediaId, localModel }, finishedAt: at };
      library.prepare("INSERT INTO tasks(id,project_id,kind,agent,state,json,created_at) VALUES (?,'p','transcribe','api',?,?,?)")
        .run(mediaId + state, state, JSON.stringify(doc), sourceAt);
    };
    file("labelled", { speakerAnalysis: { version: 1 }, createdAt: later });
    task("labelled", "done", successAt, "crisperwhisper");
    task("labelled", "failed", later, "custom");
    file("raw", { provider: "whispercpp", createdAt: sourceAt });
    file("custom", { provider: "whispercpp", localModel: "custom", createdAt: later });
    task("custom", "done", successAt, "custom");
    file("orphan-labels", { localModel: "whispercpp", speakerAnalysis: { version: 1 }, createdAt: later });
    file("partial", { createdAt: later });
    task("partial", "failed", later);
    file("invalid-date", { createdAt: "date unknown" });
    migrate(library);
    const fields = (id: string) => JSON.parse((library.prepare("SELECT json FROM media WHERE id=?").get(id) as { json: string }).json);
    const original = { completedAt: successAt, model: "CrisperWhisper 2.0 large" };
    expect(fields("labelled").lastTranscription).toEqual(original);
    expect(fields("raw").lastTranscription).toEqual({ completedAt: sourceAt });
    expect(fields("custom").lastTranscription).toEqual({ completedAt: successAt });
    expect(fields("orphan-labels").lastTranscription).toEqual({ model: "Whisper large-v3-turbo" });
    expect(fields("partial").lastTranscription).toBeUndefined();
    expect(fields("invalid-date").lastTranscription).toBeUndefined();
    const olderSave = library.prepare("UPDATE media SET json = ? WHERE id = 'labelled'");
    olderSave.run(JSON.stringify({ transcriptId: "trs_labelled" }));
    expect(fields("labelled")).toMatchObject({ lastTranscription: original, importId: "import_labelled" });
    olderSave.run(JSON.stringify({ transcriptId: "new" }));
    expect(fields("labelled").lastTranscription).toBeUndefined();
  } finally { library.close(); }
});

it("finds what the start-up repairs and the export list look for without reading every edit, request or render", async () => {
  const { ctx } = createApp({ dataDir: join(directory, "engine"), skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  try {
    const prepare = vi.spyOn(ctx.db, "prepare");
    retireLeftoverPasses(ctx);
    foldStrandedPasses(ctx);
    recordLeftOutFootage(ctx);
    migrateDialogueOperations(ctx);
    ctx.renders.exports();
    wireHostExportCompletion(ctx);
    continueReadyRuns(ctx);
    settleClosingChecks(ctx);
    seedSkillList(ctx, [{ folder: "sample-style", content: "---\nname: sample-style\ndescription: A sample\n---\nCut on the beat." }]);
    ctx.repos.usage.taskTotals("tsk_sample");
    const queries = [...new Set(prepare.mock.calls.map(([sql]) => sql))].filter(sql =>
      /^SELECT json\b.*FROM (changes|tasks|renders|activity)\b/s.test(sql) || /FROM tasks WHERE kind = 'hand_off'/.test(sql));
    prepare.mockRestore();
    // Each begins with an index that holds only the rows of projects with a proposal waiting, or the rows it looks for.
    const plans = queries.map(sql => (ctx.db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[]).map(row => row.detail));
    expect(plans.pop()).toContain("SEARCH tasks USING INDEX tasks_handed_off (<expr>=?)");
    expect(plans.map(([first]) => first)).toEqual([
      "SEARCH changes USING INDEX changes_project_state (project_id=? AND state=?)",
      "SEARCH changes USING INDEX changes_state (state=?)",
      `SCAN changes USING INDEX changes_left_out_reread_v${LEFT_OUT_READING}`,
      "SCAN changes USING INDEX changes_left_out_unread",
      "SCAN changes USING INDEX changes_first_cut_unread",
      "SCAN tasks USING INDEX tasks_dialogue_unset",
      "SCAN renders USING INDEX renders_export",
      "SCAN renders USING INDEX renders_export",
      "SEARCH tasks USING INDEX tasks_continue_when_ready (state=?)",
      "SEARCH tasks USING INDEX tasks_state (state=?)",
      "SEARCH tasks USING INDEX tasks_closing_check_failed (state=?)",
      "SCAN activity USING INDEX activity_skill_deleted",
    ]);
  } finally { await ctx.close(); }
});

it("starts without reading every saved skill version or everything a request said", async () => {
  const { ctx } = createApp({ dataDir: join(directory, "engine"), skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  try {
    const run = [vi.spyOn(ctx.db, "prepare"), vi.spyOn(ctx.db, "exec")];
    migrateGlobalSkills(ctx);
    scheduleTrashPurge(ctx)();
    const queries = run.flatMap(spy => spy.mock.calls.map(([sql]) => sql)).filter(sql => /JOIN skill_versions|task_events/.test(sql));
    run.forEach(spy => spy.mockRestore());
    const plans = queries.map(sql => (ctx.db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[]).map(row => row.detail).join("; "));
    expect(plans).toEqual([
      expect.stringMatching(/^SCAN skills; SEARCH v USING INDEX \S+ \(skill_id=\? AND version=\?\)$/),
    ]);
  } finally { await ctx.close(); }
});

it("opens older projects without a saved model and keeps the first choice through a restart", () => {
  const file = join(directory, "project-model.db");
  const library = openDb(file);
  const project = createRepos(library).projects.insert(createProject("Interview"));
  library.exec("ALTER TABLE projects DROP COLUMN chat_model");
  library.close();

  const chatModel = { agent: "ollama", model: "qwen3:8b" } as const;
  const upgraded = openDb(file);
  try {
    const { projects } = createRepos(upgraded);
    expect(projects.get(project.id)).toEqual(project);
    projects.update(project.id, { chatModel });
  } finally { upgraded.close(); }

  const reopened = openDb(file);
  try {
    expect(createRepos(reopened).projects.get(project.id)).toEqual({ ...project, chatModel, rowRevision: project.rowRevision! + 1 });
  } finally { reopened.close(); }
});

it("opens and updates a library from a build that still had Make shorts columns", () => {
  const file = join(directory, "legacy-shorts.db");
  const library = openDb(file);
  // Simulate a library created when projects had source/source_notice columns and the trigger watching them.
  library.exec(`DROP TRIGGER project_row_changed;
    ALTER TABLE projects ADD COLUMN source TEXT;
    ALTER TABLE projects ADD COLUMN source_notice INTEGER NOT NULL DEFAULT 0;
    CREATE TRIGGER project_row_changed AFTER UPDATE OF name, settings, head, archived, media_paused, branch,
      style_guide, source, source_notice, completed_threads, updated_at, deleted_at ON projects
    BEGIN UPDATE projects SET row_revision = OLD.row_revision + 1 WHERE id = NEW.id; END;`);
  const repos = createRepos(library);
  const long = repos.projects.insert(createProject("Long video"));
  const short = repos.projects.insert(createProject("Old short"));
  library.prepare("UPDATE projects SET source = ?, source_notice = 1 WHERE id = ?")
    .run(JSON.stringify({ projectId: long.id, name: long.name }), short.id);
  library.close();

  const reopened = openDb(file);
  try {
    const next = createRepos(reopened);
    const loaded = next.projects.get(short.id)!;
    expect(loaded.name).toBe("Old short");
    const renamed = next.projects.update(short.id, { name: "Renamed short" });
    expect(renamed.name).toBe("Renamed short");
    expect(next.projects.summaries().map(p => p.id)).toEqual(expect.arrayContaining([long.id, short.id]));
  } finally { reopened.close(); }
});

it("installs a versioned left-out reread index alongside an earlier build's index", async () => {
  const dataDir = join(directory, "legacy-left-out-reading");
  const first = createApp({ dataDir, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  // Simulate an existing library from an earlier build whose partial index checks reading < 2.
  first.ctx.db.exec(`DROP INDEX IF EXISTS changes_left_out_reread_v${LEFT_OUT_READING};
    CREATE INDEX changes_left_out_reread ON changes(created_at) WHERE state = 'approved'
      AND json_array_length(json_extract(json, '$.leftOut.joins')) > 0
      AND coalesce(json_extract(json, '$.leftOut.reading'), 1) < 2;`);
  await first.ctx.close();

  const second = createApp({ dataDir, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  try {
    expect(() => recordLeftOutFootage(second.ctx)).not.toThrow();
    const current = second.ctx.db.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'changes_left_out_reread_v${LEFT_OUT_READING}'`).get() as { sql: string } | undefined;
    expect(current?.sql).toContain(`< ${LEFT_OUT_READING}`);
    const legacy = second.ctx.db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'changes_left_out_reread'").get() as { sql: string } | undefined;
    expect(legacy?.sql).toContain("< 2");
  } finally { await second.ctx.close(); }
});

it("blocks direct SQLite inserts and updates that save over-long or malformed style guides", () => {
  const file = join(directory, "style-triggers.db");
  const library = openDb(file);
  const ts = "2026-12-06T00:00:00.000Z";
  const base = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    id: "sg_test",
    name: "studio-look",
    description: "",
    instructions: "Keep captions clean.",
    isDefault: false,
    assets: [],
    transitions: [],
    graphics: [],
    sounds: [],
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  });
  const insert = (id: string, name: string, json: string) =>
    library.prepare("INSERT INTO style_guides (id, name, is_default, json, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)").run(id, name, json, ts, ts);
  const update = (id: string, json: string) =>
    library.prepare("UPDATE style_guides SET json = ?, updated_at = ? WHERE id = ?").run(json, ts, id);

  try {
    // Values right at the configured limits (including surrounding ASCII whitespace) are accepted.
    insert("sg_test", "studio-look", base({
      graphics: [{
        id: "gfx_1",
        name: "n".repeat(STYLE_GUIDE_LIMITS.itemName),
        kind: "graphic",
        html: "<div>Card</div>",
        placement: `  ${"p".repeat(STYLE_GUIDE_LIMITS.graphicPlacement)}  `,
        usageRule: `\n ${"u".repeat(STYLE_GUIDE_LIMITS.usageRule)} \t`,
      }],
      transitions: [{
        id: "tr_1",
        name: "Cut",
        type: "dissolve",
        soundId: "s".repeat(STYLE_GUIDE_LIMITS.transitionSoundId),
        usageRule: "t".repeat(STYLE_GUIDE_LIMITS.usageRule),
      }],
      sounds: [{
        id: "sfx_1",
        name: "Whoosh",
        source: "builtin",
        builtInId: "b".repeat(STYLE_GUIDE_LIMITS.soundBuiltInId),
        usageRule: "s".repeat(STYLE_GUIDE_LIMITS.usageRule),
      }],
      colorLook: {
        name: "c".repeat(STYLE_GUIDE_LIMITS.colorLookName),
        notes: "k".repeat(STYLE_GUIDE_LIMITS.colorLookNotes),
        lutName: "l".repeat(STYLE_GUIDE_LIMITS.colorLookLutName),
      },
    }));

    // Direct INSERT and UPDATE reject over-long usageRule, placement, item name, colorLook notes, and malformed JSON.
    const invalidCases: Array<[string, RegExp]> = [
      ["not json", /valid JSON object/],
      ["[]", /valid JSON object/],
      [base({ graphics: "oops" }), /graphics must be a JSON array/],
      [base({ graphics: ["oops"] }), /graphics items must be JSON objects/],
      [base({ graphics: [{ id: "g", name: "Card", html: "<div/>", usageRule: "x".repeat(STYLE_GUIDE_LIMITS.usageRule + 1) }] }), /graphic usageRule must be at most 500/],
      [base({ graphics: [{ id: "g", name: "Card", html: "<div/>", placement: "x".repeat(STYLE_GUIDE_LIMITS.graphicPlacement + 1) }] }), /graphic placement must be at most 80/],
      [base({ graphics: [{ id: "g", name: "   ", html: "<div/>" }] }), /graphic name must be 1 to 80/],
      [base({ graphics: [{ id: "g", name: "n".repeat(STYLE_GUIDE_LIMITS.itemName + 1), html: "<div/>" }] }), /graphic name must be 1 to 80/],
      [base({ transitions: [{ id: "t", name: "Push", type: "push", usageRule: "x".repeat(STYLE_GUIDE_LIMITS.usageRule + 1) }] }), /transition usageRule must be at most 500/],
      [base({ sounds: [{ id: "s", name: "Pop", source: "builtin", usageRule: "x".repeat(STYLE_GUIDE_LIMITS.usageRule + 1) }] }), /sound usageRule must be at most 500/],
      [base({ colorLook: { notes: "x".repeat(STYLE_GUIDE_LIMITS.colorLookNotes + 1) } }), /colorLook notes must be at most 500/],
      [base({ assets: [{ id: "a", name: "", size: 1 }] }), /asset name must be 1 to 255/],
      [base({ previewBackdrop: { kind: "image", name: "x".repeat(STYLE_GUIDE_LIMITS.backdropName + 1), width: 1920, height: 1080, updatedAt: ts } }), /previewBackdrop name must be 1 to 255/],
    ];
    for (const [payload, pattern] of invalidCases) {
      expect(() => insert("sg_bad", "bad-style", payload)).toThrow(pattern);
      expect(() => update("sg_test", payload)).toThrow(pattern);
    }

    // Re-running ensureGraphics replaces an outdated trigger definition and does not fail on a legacy corrupt row.
    library.exec("DROP TRIGGER style_guides_validate_update; CREATE TRIGGER style_guides_validate_update BEFORE UPDATE ON style_guides BEGIN SELECT 1; END;");
    update("sg_test", base({ graphics: [{ id: "g", name: "Card", html: "<div/>", usageRule: "x".repeat(STYLE_GUIDE_LIMITS.usageRule + 10) }] }));
    library.close();

    const reopened = openDb(file);
    try {
      expect(() =>
        reopened.prepare("UPDATE style_guides SET json = ? WHERE id = ?").run(
          base({ graphics: [{ id: "g", name: "Card", html: "<div/>", usageRule: "x".repeat(STYLE_GUIDE_LIMITS.usageRule + 1) }] }),
          "sg_test",
        ),
      ).toThrow(/graphic usageRule must be at most 500/);

      // Repairing the legacy row back within limits succeeds under the restored trigger.
      reopened.prepare("UPDATE style_guides SET json = ? WHERE id = ?").run(
        base({ graphics: [{ id: "g", name: "Card", html: "<div/>", usageRule: "x".repeat(STYLE_GUIDE_LIMITS.usageRule) }] }),
        "sg_test",
      );
      expect(createRepos(reopened).styleGuides.get("sg_test")?.graphics[0]?.usageRule).toHaveLength(STYLE_GUIDE_LIMITS.usageRule);

      // Calling ensureGraphics again when triggers already match is a clean no-op (no trigger drop/recreate).
      const execSpy = vi.spyOn(reopened, "exec");
      ensureGraphics(reopened);
      expect(execSpy).not.toHaveBeenCalledWith(expect.stringContaining("DROP TRIGGER"));
    } finally { reopened.close(); }
  } finally {
    try { library.close(); } catch { /* already closed */ }
  }
});
