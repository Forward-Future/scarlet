import { STYLE_GUIDE_LIMITS } from "@scarlet/shared";
import { LEFT_OUT_READING } from "@scarlet/timeline";
import type { Db } from "./db.js";
import { humanDuration } from "./logText.js";

/** Versioned migrations; `PRAGMA user_version` tracks how many have been applied. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE TABLE invites (
    code TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    created_by TEXT NOT NULL,
    used_by TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE agent_tokens (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    settings TEXT NOT NULL,
    head TEXT,
    review_state TEXT NOT NULL DEFAULT 'editing',
    reviewer_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE members (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    PRIMARY KEY (project_id, user_id)
  );
  CREATE TABLE media (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    error TEXT,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX media_project ON media(project_id);
  CREATE TABLE transcripts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    media_id TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX transcripts_media ON transcripts(media_id);
  CREATE TABLE timeline_versions (
    version TEXT NOT NULL,
    project_id TEXT NOT NULL,
    parent TEXT,
    json TEXT NOT NULL,
    author TEXT,
    change_id TEXT,
    description TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, version)
  );
  CREATE TABLE changes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    state TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX changes_project_state ON changes(project_id, state);
  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    state TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX notes_project_state ON notes(project_id, state);
  CREATE TABLE renders (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    key TEXT NOT NULL,
    version TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX renders_key ON renders(key);
  CREATE INDEX renders_project ON renders(project_id, kind, version);
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    agent TEXT NOT NULL,
    state TEXT NOT NULL,
    host_id TEXT,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX tasks_project_state ON tasks(project_id, state);
  CREATE INDEX tasks_state ON tasks(state, created_at);
  CREATE TABLE task_events (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    json TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX task_events_task ON task_events(task_id, at);
  CREATE TABLE agent_hosts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    json TEXT NOT NULL,
    last_seen_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE skills (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope TEXT NOT NULL,
    owner_id TEXT,
    project_id TEXT,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX skills_scope ON skills(scope, owner_id, project_id);
  CREATE TABLE skill_versions (
    skill_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    author TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (skill_id, version)
  );
  CREATE TABLE settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    json TEXT NOT NULL
  );
  -- No longer written: notifications are only pushed over WS. Kept because older engines share the library.
  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    json TEXT NOT NULL,
    read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX notifications_user ON notifications(user_id, read);
  `,
  `
  CREATE TABLE quick_actions (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    owner_id TEXT,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX quick_actions_scope ON quick_actions(scope, owner_id);
  `,
  `
  ALTER TABLE projects ADD COLUMN deleted_at TEXT;
  CREATE TABLE activity (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    type TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX activity_project ON activity(project_id, created_at);
  `,
  "ALTER TABLE media ADD COLUMN ingest_pid INTEGER;",
  `ALTER TABLE tasks ADD COLUMN worker_pid INTEGER;
   ALTER TABLE tasks ADD COLUMN worker_seen_at TEXT;
   UPDATE tasks SET worker_seen_at = (SELECT last_seen_at FROM agent_hosts WHERE id = tasks.host_id)
    WHERE state IN ('claimed','running');`,
  `ALTER TABLE timeline_versions ADD COLUMN timeline_name TEXT;
   ALTER TABLE timeline_versions ADD COLUMN duration REAL;
   CREATE INDEX media_first_video ON media(project_id, created_at) WHERE json_extract(json, '$.kind') = 'video';`,
  `CREATE INDEX tasks_thread_pending ON tasks(project_id, coalesce(json_extract(json, '$.context.threadId'), id), created_at)
     WHERE state IN ('claimed','running','waiting_for_user','queued');`,
  `CREATE INDEX renders_completed_preview ON renders(json_extract(json, '$.previewContentKey'), created_at)
     WHERE state = 'done';`,
  "ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;",
  `ALTER TABLE projects ADD COLUMN branch TEXT NOT NULL DEFAULT 'main';
   CREATE TABLE cut_branches (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     name TEXT NOT NULL, head TEXT, PRIMARY KEY (project_id, name)
   );
   INSERT INTO cut_branches SELECT id, branch, head FROM projects;
   CREATE TRIGGER create_main_branch AFTER INSERT ON projects BEGIN
     INSERT INTO cut_branches VALUES (NEW.id, NEW.branch, NEW.head);
   END;
   CREATE TRIGGER advance_cut_branch AFTER UPDATE OF head ON projects BEGIN
     UPDATE cut_branches SET head = NEW.head WHERE project_id = NEW.id AND name = NEW.branch;
   END;`,
  // Older recovery marked partial edits as done using this fixed message.
  `UPDATE tasks SET state = 'failed',
     json = json_set(json, '$.state', 'failed', '$.interrupted', json('true'), '$.summary', NULL,
       '$.error', 'The agent was interrupted after saving changes.')
   WHERE state = 'done' AND host_id IS NULL AND json_array_length(json, '$.changeIds') > 0
     AND json_extract(json, '$.summary') = 'The agent was interrupted after saving its proposed changes. You can review them here.';`,
  `CREATE TABLE IF NOT EXISTS storage_purges (project_id TEXT PRIMARY KEY);`,
  // Badge counts depend on task state and links between changes and feedback.
  // Invalidate across all engine processes, including restores and SQL recovery.
  ["ALTER TABLE projects ADD COLUMN review_revision INTEGER NOT NULL DEFAULT 0;",
    ...["changes", "tasks", "notes"].flatMap(table => ["INSERT", "UPDATE", "DELETE"].map(action => {
      const rows = action === "UPDATE" ? ["OLD", "NEW"] : [action === "DELETE" ? "OLD" : "NEW"];
      const operation = action === "UPDATE" ? "UPDATE OF json, project_id, state" : action;
      const relevant = table === "tasks" ? rows.map(row => `${row}.kind != 'transcribe'`) :
        table === "notes" ? rows.map(row => `json_extract(${row}.json, '$.changeId') IS NOT NULL`) : [];
      return `CREATE TRIGGER review_revision_${table}_${action} AFTER ${operation} ON ${table}
        ${relevant.length ? "WHEN " + relevant.join(" OR ") : ""}
        BEGIN UPDATE projects SET review_revision = review_revision + 1 WHERE id IN (${rows.map(row => row + ".project_id").join(",")}); END;`;
    })),
  ].join("\n"),
  "CREATE INDEX renders_pending ON renders(state) WHERE state IN ('queued','running');",
  `CREATE TABLE dialogue_scan_pages (
     media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
     fingerprint TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL, result TEXT NOT NULL,
     PRIMARY KEY (media_id, fingerprint, start, end)
   ) WITHOUT ROWID;`,
  `ALTER TABLE projects ADD COLUMN media_paused INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE source_cache_requests (media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, worker_pid INTEGER);`,
  "ALTER TABLE projects ADD COLUMN completed_threads TEXT NOT NULL DEFAULT '{}';",
  `ALTER TABLE settings ADD COLUMN transcription_revision INTEGER NOT NULL DEFAULT 0;
   CREATE TRIGGER transcription_provider_changed AFTER UPDATE OF json ON settings
   WHEN json_extract(OLD.json, '$.transcription.provider') IS NOT json_extract(NEW.json, '$.transcription.provider')
   BEGIN UPDATE settings SET transcription_revision = transcription_revision + 1 WHERE id = NEW.id; END;`,
  // One row per agent run. A resumed or retried edit adds a run; the claim's start keeps a repeated report idempotent.
  `CREATE TABLE task_usage (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL,
     project_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     agent TEXT NOT NULL,
     model TEXT,
     run_started_at TEXT,
     input_tokens INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0,
     cache_read_tokens INTEGER NOT NULL DEFAULT 0,
     cache_write_tokens INTEGER NOT NULL DEFAULT 0,
     reasoning_tokens INTEGER NOT NULL DEFAULT 0,
     at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX task_usage_run ON task_usage(task_id, run_started_at);
   CREATE INDEX task_usage_project ON task_usage(project_id, at);`,
  // Skills Scarlet comes with are ordinary skills. One the editor had edited becomes their own; nothing merges into it again.
  `UPDATE skills SET json = json_remove(json, '$.source') WHERE json_extract(json, '$.source') IN ('seed', 'bundled')
     AND json_extract(json, '$.stockBase') IS NOT json_extract(json, '$.content');
   UPDATE skills SET json = json_remove(json, '$.stockBase', '$.stockUpdate');`,
  // Rules Scarlet picked up from the editor's requests, waiting for them to approve or decline.
  `CREATE TABLE learnings (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     state TEXT NOT NULL,
     json TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX learnings_project_state ON learnings(project_id, state);`,
  // When each engine began, beside its process id, from its start until it quits. An import, a source cache and a
  // render name the engine working on them by that id alone, and an id goes to another program once its engine is gone.
  "CREATE TABLE engines (pid INTEGER PRIMARY KEY, started_at REAL NOT NULL);",
  `CREATE UNIQUE INDEX IF NOT EXISTS media_import_request ON media(project_id, json_extract(json, '$.importId'))
     WHERE json_extract(json, '$.importId') IS NOT NULL;`,
  // An older Scarlet can update this recording's transcript or status while it shares the library.
  // It serializes the media fields it knows, so preserve the request that already imported this original.
  `CREATE TRIGGER IF NOT EXISTS media_keep_import_request AFTER UPDATE OF json ON media
     WHEN json_extract(OLD.json, '$.importId') IS NOT NULL AND json_extract(NEW.json, '$.importId') IS NULL
     BEGIN
       UPDATE media SET json = json_set(NEW.json, '$.importId', json_extract(OLD.json, '$.importId')) WHERE id = NEW.id;
     END;`,
  // Imports and dialogue jobs hold this revision while queued. Switching local runtimes revokes that work too.
  `DROP TRIGGER transcription_provider_changed;
   CREATE TRIGGER transcription_provider_changed AFTER UPDATE OF json ON settings
   WHEN json_extract(OLD.json, '$.transcription.provider') IS NOT json_extract(NEW.json, '$.transcription.provider')
     OR (json_extract(NEW.json, '$.transcription.provider') = 'whispercpp' AND (
       json_extract(OLD.json, '$.transcription.localModel') IS NOT json_extract(NEW.json, '$.transcription.localModel') OR
       (COALESCE(json_extract(NEW.json, '$.transcription.localModel'), 'custom') = 'custom' AND (
         json_extract(OLD.json, '$.transcription.whisperCppPath') IS NOT json_extract(NEW.json, '$.transcription.whisperCppPath') OR
         json_extract(OLD.json, '$.transcription.whisperModelPath') IS NOT json_extract(NEW.json, '$.transcription.whisperModelPath')
       ))
     ))
   BEGIN UPDATE settings SET transcription_revision = transcription_revision + 1 WHERE id = NEW.id; END;`,
  // Older recordings have a finish time on the successful job. The earliest releases saved it on the raw
  // transcript alone. A speaker-labelled copy has its own creation date, and a failed job can leave partial words.
  // Backfill the media rows once so opening a project never has to load a transcript to show its history.
  `WITH attempts AS (
     SELECT project_id, json_extract(json, '$.context.mediaId') AS media_id, state,
       json_extract(json, '$.finishedAt') AS finished, json_extract(json, '$.context.localModel') AS preset,
       min(created_at) OVER recording AS first_attempt,
       row_number() OVER (recording ORDER BY (state = 'done') DESC, json_extract(json, '$.finishedAt') DESC, rowid DESC) AS n
     FROM tasks WHERE kind = 'transcribe' AND json_extract(json, '$.context.mediaId') IS NOT NULL
     WINDOW recording AS (PARTITION BY project_id, json_extract(json, '$.context.mediaId'))
   ), history AS MATERIALIZED (
     SELECT m.id, CASE WHEN a.state = 'done' THEN a.finished
       WHEN (a.first_attempt IS NULL OR t.created_at < a.first_attempt)
         AND json_extract(t.json, '$.speakerAnalysis') IS NULL AND json_extract(t.json, '$.aligning') IS NULL
         THEN json_extract(t.json, '$.createdAt') END AS finished,
       CASE WHEN a.state = 'done' THEN coalesce(a.preset, json_extract(t.json, '$.localModel'))
         WHEN (a.first_attempt IS NULL OR t.created_at < a.first_attempt) AND json_extract(t.json, '$.aligning') IS NULL
         THEN json_extract(t.json, '$.localModel') END AS preset
     FROM media m LEFT JOIN attempts a ON a.project_id = m.project_id AND a.media_id = m.id AND a.n = 1
     LEFT JOIN transcripts t ON (a.state IS NOT 'done' OR a.preset IS NULL) AND t.media_id = m.id AND t.project_id = m.project_id
       AND t.id = coalesce(json_extract(m.json, '$.transcriptId'),
         (SELECT id FROM transcripts WHERE project_id = m.project_id AND media_id = m.id ORDER BY created_at DESC LIMIT 1))
     WHERE json_extract(m.json, '$.lastTranscription') IS NULL
   ), summary AS (
     SELECT id, CASE WHEN finished GLOB '????-??-??[ T]??:??:??*' THEN strftime('%Y-%m-%dT%H:%M:%fZ', finished) END AS finished,
       CASE preset WHEN 'crisperwhisper' THEN 'CrisperWhisper 2.0 large'
       WHEN 'whispercpp' THEN 'Whisper large-v3-turbo' END AS model FROM history
   ) UPDATE media AS m SET json = json_set(m.json, '$.lastTranscription',
     json_patch('{}', json_object('completedAt', s.finished, 'model', s.model)))
     FROM summary s WHERE s.id = m.id AND (s.finished IS NOT NULL OR s.model IS NOT NULL);
   CREATE TRIGGER IF NOT EXISTS media_keep_transcription_history AFTER UPDATE OF json ON media
     WHEN json_extract(OLD.json, '$.lastTranscription') IS NOT NULL AND json_extract(NEW.json, '$.lastTranscription') IS NULL
       AND json_extract(OLD.json, '$.transcriptId') IS NOT NULL
       AND json_extract(OLD.json, '$.transcriptId') = json_extract(NEW.json, '$.transcriptId')
     BEGIN
       UPDATE media SET json = json_set(json, '$.lastTranscription', json_extract(OLD.json, '$.lastTranscription')) WHERE id = NEW.id;
     END;`,
  // Was the telemetry revision, now installed by name (ensureTelemetryRevision). Releases have counted this number, so
  // it stays, doing nothing: a library that ran it has the column, and one that hasn't gets it by name.
  `SELECT 1;`,
];

export function migrate(db: Db, throughVersion = MIGRATIONS.length, log: (line: string) => void = () => {}): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  const began = Date.now();
  let applied = 0;
  for (let i = current; i < throughVersion; i++) {
    const started = Date.now();
    const ran = db.transaction(() => {
      // Another engine opening this library may have applied it since the version was read. Look again with the write lock held.
      if ((db.pragma("user_version", { simple: true }) as number) > i) return false;
      db.exec(MIGRATIONS[i]!);
      db.pragma(`user_version = ${i + 1}`);
      return true;
    }, "immediate")();
    if (ran) {
      applied++;
      // A new library runs them all at once: its one line below is enough.
      if (current > 0) log(`[db] Applied migration ${i + 1} of ${MIGRATIONS.length} in ${humanDuration(Date.now() - started)}`);
    } else log(`[db] Migration ${i + 1} was already applied by another engine`);
  }
  if (applied) log(`[db] Library schema ${current ? `${current} → ${throughVersion}` : `${throughVersion} created`}: ${applied} ${applied === 1 ? "migration" : "migrations"} in ${humanDuration(Date.now() - began)}`);
  else if (current > MIGRATIONS.length) log(`[db] Library schema ${current} is newer than this build's ${MIGRATIONS.length}: a newer Scarlet has opened it`);
  if (throughVersion === MIGRATIONS.length) {
    ensureColumn(db, "source_cache_requests", "initial_import", "ALTER TABLE source_cache_requests ADD COLUMN initial_import INTEGER NOT NULL DEFAULT 0;");
    ensureProjectFormat(db);
    ensureTelemetryRevision(db);
    ensureElevenLabsTranscriptionPolicy(db);
  }
}

/**
 * Run `ddl` once to add `column` to `table`, unless it is there already: a schema change installed by name rather than
 * by a migration number, so a checkout and a release sharing a library don't take each other's numbers.
 */
export function ensureColumn(db: Db, table: string, column: string, ddl: string): void {
  const installed = () => db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);
  if (installed()) return;
  db.transaction(() => {
    // Another engine opening this library may have added it since. Look again with the write lock held.
    if (!installed()) db.exec(ddl);
  }, "immediate")();
}

/** An engine can miss a brief opt-out in another engine. Its buffered events still belong to the old preference. */
function ensureTelemetryRevision(db: Db): void {
  ensureColumn(db, "settings", "telemetry_revision", `ALTER TABLE settings ADD COLUMN telemetry_revision INTEGER NOT NULL DEFAULT 0;
   CREATE TRIGGER IF NOT EXISTS telemetry_preference_changed AFTER UPDATE OF json ON settings
   WHEN coalesce(json_extract(OLD.json, '$.telemetryEnabled'), 1) != coalesce(json_extract(NEW.json, '$.telemetryEnabled'), 1)
   BEGIN
     -- Older engines write only the settings they understand. Preserve an opt-out across such a save.
     UPDATE settings SET json = json_set(NEW.json, '$.telemetryEnabled', json('false'))
       WHERE id = NEW.id AND json_type(NEW.json, '$.telemetryEnabled') IS NULL;
     UPDATE settings SET telemetry_revision = telemetry_revision + 1
       WHERE id = NEW.id AND json_type(NEW.json, '$.telemetryEnabled') IS NOT NULL;
   END;`);
}

/** Keep preferences through older settings writers and cancel queued audio when the active preferences change. */
function ensureElevenLabsTranscriptionPolicy(db: Db): void {
  ensureColumn(db, "settings", "live_dictation_revision", `
      ALTER TABLE settings ADD COLUMN live_dictation_revision INTEGER NOT NULL DEFAULT 0;
      DROP TRIGGER IF EXISTS elevenlabs_transcription_changed;
      DROP TRIGGER IF EXISTS elevenlabs_transcription_policy;
      CREATE TRIGGER elevenlabs_transcription_policy AFTER UPDATE OF json ON settings
      BEGIN
        UPDATE settings SET json = json_set(json, '$.transcription.elevenLabs', json_extract(OLD.json, '$.transcription.elevenLabs'))
          WHERE id = NEW.id AND json_type(OLD.json, '$.transcription.elevenLabs') = 'object'
            AND json_type(NEW.json, '$.transcription.elevenLabs') IS NULL;
        UPDATE settings SET transcription_revision = transcription_revision + 1
          WHERE id = NEW.id AND json_extract(OLD.json, '$.transcription.provider') = 'elevenlabs'
            AND json_extract(NEW.json, '$.transcription.provider') = 'elevenlabs'
            AND (json_extract(OLD.json, '$.transcription.language') IS NOT json_extract(NEW.json, '$.transcription.language')
              OR (json_type(NEW.json, '$.transcription.elevenLabs') IS NOT NULL
                AND coalesce(json_remove(json_extract(OLD.json, '$.transcription.elevenLabs'), '$.liveDictation'), '{}')
                  IS NOT coalesce(json_remove(json_extract(NEW.json, '$.transcription.elevenLabs'), '$.liveDictation'), '{}')));
        -- A microphone opt-out revokes live sessions and their fallback recordings, never a paid file upload.
        UPDATE settings SET live_dictation_revision = live_dictation_revision + 1
          WHERE id = NEW.id AND json_type(NEW.json, '$.transcription.elevenLabs') IS NOT NULL
            AND coalesce(json_extract(OLD.json, '$.transcription.elevenLabs.liveDictation'), 0)
              != coalesce(json_extract(NEW.json, '$.transcription.elevenLabs.liveDictation'), 0);
      END;`);
}

/**
 * Remove the old default Cutting row once from saved settings when left untouched on "same" (main model).
 * Any Cutting task given a model of its own — or added manually afterward — stays intact.
 */
export function retireDefaultCuttingTask(db: Db): void {
  const installed = () => db.prepare("SELECT 1 FROM pragma_table_info('settings') WHERE name = 'cutting_default_retired'").get();
  if (installed()) return;
  db.transaction(() => {
    if (installed()) return;
    db.exec("ALTER TABLE settings ADD COLUMN cutting_default_retired INTEGER NOT NULL DEFAULT 1;");
    const row = db.prepare("SELECT json FROM settings WHERE id = 1").get() as { json: string } | undefined;
    if (!row) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.json) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!Array.isArray(parsed.taskModels)) return;
    const filtered = parsed.taskModels.filter(t => {
      if (!t || typeof t !== "object") return true;
      const item = t as Record<string, unknown>;
      // Both descriptions shipped. The editor can customize the words alone and keep the main model.
      const stock = item.description === "Taking out words, pauses, retakes and mistakes, and tightening the edit."
        || item.description === "Cutting words, pauses, retakes and mistakes, and tightening the video.";
      return !(stock && item.id === "cutting" && item.name === "Cutting" && (item.model === "same" || item.model === undefined));
    });
    if (filtered.length !== parsed.taskModels.length) {
      db.prepare("UPDATE settings SET json = ? WHERE id = 1").run(JSON.stringify({ ...parsed, taskModels: filtered }));
    }
  }, "immediate")();
}

/** A release with later numbered migrations can share this library. Install the format flag once on either schema. */
function ensureProjectFormat(db: Db): void {
  // Older engines can still create a project here. Their first-video handshake can finish for a NULL flag.
  ensureColumn(db, "projects", "format_set", `ALTER TABLE projects ADD COLUMN format_set INTEGER;
    UPDATE projects SET format_set = 0 WHERE NOT EXISTS (SELECT 1 FROM media WHERE project_id = projects.id
      AND json_extract(json, '$.kind') = 'video' AND json_extract(json, '$.width') > 0 AND json_extract(json, '$.height') > 0);
    UPDATE projects SET format_set = 1 WHERE EXISTS (SELECT 1 FROM activity
      WHERE project_id = projects.id AND type = 'project.updated' AND json_type(json, '$.data.settings') = 'object');`);
}

/** Per-version format settings (aspect, width, height, fps) stored on cut_branches, installed by name so checkouts and releases sharing a library don't collide on migration numbers. */
export function ensureBranchSettings(db: Db): void {
  ensureColumn(db, "cut_branches", "settings", `ALTER TABLE cut_branches ADD COLUMN settings TEXT;
    UPDATE cut_branches SET settings = (SELECT settings FROM projects WHERE id = cut_branches.project_id) WHERE settings IS NULL;
    DROP TRIGGER IF EXISTS create_main_branch;
    CREATE TRIGGER create_main_branch AFTER INSERT ON projects BEGIN
      INSERT INTO cut_branches (project_id, name, head, settings) VALUES (NEW.id, NEW.branch, NEW.head, NEW.settings);
    END;
    CREATE TRIGGER IF NOT EXISTS sync_cut_branch_settings AFTER UPDATE OF settings ON projects
    WHEN NEW.branch = OLD.branch BEGIN
      UPDATE cut_branches SET settings = NEW.settings WHERE project_id = NEW.id AND name = NEW.branch;
    END;`);
  // Older engines also insert mix rows. The trigger assigns their identities before any reader can observe them.
  ensureColumn(db, "cut_branches", "branch_id", `ALTER TABLE cut_branches ADD COLUMN branch_id TEXT;
    UPDATE cut_branches SET branch_id = lower(hex(randomblob(16))) WHERE branch_id IS NULL;
    CREATE UNIQUE INDEX cut_branch_identity ON cut_branches(branch_id);
    CREATE TRIGGER identify_cut_branch AFTER INSERT ON cut_branches WHEN NEW.branch_id IS NULL BEGIN
      UPDATE cut_branches SET branch_id = lower(hex(randomblob(16))) WHERE project_id = NEW.project_id AND name = NEW.name;
    END;`);
}

// Order snapshots independently of Last edited. The trigger also sees writes by older engines sharing the library.
// Libraries from builds that had Make shorts keep their `source` and `source_notice` columns (and existing trigger),
// which nothing reads or writes now.
export function ensureProjectRowRevision(db: Db): void {
  ensureColumn(db, "projects", "row_revision", `ALTER TABLE projects ADD COLUMN row_revision INTEGER NOT NULL DEFAULT 0;
    CREATE TRIGGER project_row_changed AFTER UPDATE OF name, settings, head, archived, media_paused, branch,
      style_guide, completed_threads, updated_at, deleted_at ON projects
    BEGIN UPDATE projects SET row_revision = OLD.row_revision + 1 WHERE id = NEW.id; END;`);
}

const STYLE_TRIM_WS = "' ' || char(9, 10, 13)";

function styleGuideValidationBody(): string {
  const L = STYLE_GUIDE_LIMITS;
  const trim = (expr: string) => `trim(${expr}, ${STYLE_TRIM_WS})`;
  const itemCheck = (field: "graphics" | "transitions" | "sounds" | "assets", condition: string, message: string) =>
    `  SELECT RAISE(ABORT, '${message}') WHERE json_type(NEW.json, '$.${field}') = 'array' AND EXISTS (SELECT 1 FROM json_each(NEW.json, '$.${field}') WHERE ${condition});`;

  return [
    "  SELECT RAISE(ABORT, 'style_guides.json must be a valid JSON object') WHERE CASE WHEN NOT json_valid(NEW.json) THEN 1 ELSE json_type(NEW.json) != 'object' END;",
    ...(["graphics", "transitions", "sounds", "assets"] as const).flatMap(field => [
      `  SELECT RAISE(ABORT, 'style_guides.${field} must be a JSON array') WHERE json_type(NEW.json, '$.${field}') IS NOT NULL AND json_type(NEW.json, '$.${field}') != 'array';`,
      `  SELECT RAISE(ABORT, 'style_guides.${field} items must be JSON objects') WHERE json_type(NEW.json, '$.${field}') = 'array' AND EXISTS (SELECT 1 FROM json_each(NEW.json, '$.${field}') WHERE type != 'object');`,
    ]),
    itemCheck("graphics", `coalesce(json_type(value, '$.name'), '') != 'text' OR length(${trim("json_extract(value, '$.name')")}) NOT BETWEEN 1 AND ${L.itemName}`, `style_guides graphic name must be 1 to ${L.itemName} characters`),
    itemCheck("graphics", `json_type(value, '$.usageRule') IS NOT NULL AND (json_type(value, '$.usageRule') != 'text' OR length(${trim("json_extract(value, '$.usageRule')")}) > ${L.usageRule})`, `style_guides graphic usageRule must be at most ${L.usageRule} characters`),
    itemCheck("graphics", `json_type(value, '$.placement') IS NOT NULL AND (json_type(value, '$.placement') != 'text' OR length(${trim("json_extract(value, '$.placement')")}) > ${L.graphicPlacement})`, `style_guides graphic placement must be at most ${L.graphicPlacement} characters`),
    itemCheck("graphics", `json_type(value, '$.html') IS NOT NULL AND (json_type(value, '$.html') != 'text' OR length(json_extract(value, '$.html')) > ${L.graphicHtml})`, `style_guides graphic html must be at most ${L.graphicHtml} characters`),
    itemCheck("transitions", `coalesce(json_type(value, '$.name'), '') != 'text' OR length(${trim("json_extract(value, '$.name')")}) NOT BETWEEN 1 AND ${L.itemName}`, `style_guides transition name must be 1 to ${L.itemName} characters`),
    itemCheck("transitions", `json_type(value, '$.usageRule') IS NOT NULL AND (json_type(value, '$.usageRule') != 'text' OR length(${trim("json_extract(value, '$.usageRule')")}) > ${L.usageRule})`, `style_guides transition usageRule must be at most ${L.usageRule} characters`),
    itemCheck("transitions", `json_type(value, '$.soundId') IS NOT NULL AND (json_type(value, '$.soundId') != 'text' OR length(${trim("json_extract(value, '$.soundId')")}) NOT BETWEEN 1 AND ${L.transitionSoundId})`, `style_guides transition soundId must be 1 to ${L.transitionSoundId} characters`),
    itemCheck("transitions", `json_type(value, '$.packId') IS NOT NULL AND (json_type(value, '$.packId') != 'text' OR length(json_extract(value, '$.packId')) > ${L.transitionPackId})`, `style_guides transition packId must be at most ${L.transitionPackId} characters`),
    itemCheck("transitions", `json_type(value, '$.packName') IS NOT NULL AND (json_type(value, '$.packName') != 'text' OR length(json_extract(value, '$.packName')) > ${L.transitionPackName})`, `style_guides transition packName must be at most ${L.transitionPackName} characters`),
    itemCheck("sounds", `coalesce(json_type(value, '$.name'), '') != 'text' OR length(${trim("json_extract(value, '$.name')")}) NOT BETWEEN 1 AND ${L.itemName}`, `style_guides sound name must be 1 to ${L.itemName} characters`),
    itemCheck("sounds", `json_type(value, '$.usageRule') IS NOT NULL AND (json_type(value, '$.usageRule') != 'text' OR length(${trim("json_extract(value, '$.usageRule')")}) > ${L.usageRule})`, `style_guides sound usageRule must be at most ${L.usageRule} characters`),
    itemCheck("sounds", `json_type(value, '$.builtInId') IS NOT NULL AND (json_type(value, '$.builtInId') != 'text' OR length(${trim("json_extract(value, '$.builtInId')")}) NOT BETWEEN 1 AND ${L.soundBuiltInId})`, `style_guides sound builtInId must be 1 to ${L.soundBuiltInId} characters`),
    itemCheck("assets", `coalesce(json_type(value, '$.name'), '') != 'text' OR length(json_extract(value, '$.name')) NOT BETWEEN 1 AND ${L.assetName}`, `style_guides asset name must be 1 to ${L.assetName} characters`),
    itemCheck("assets", `json_type(value, '$.mime') IS NOT NULL AND (json_type(value, '$.mime') != 'text' OR length(json_extract(value, '$.mime')) > ${L.assetMime})`, `style_guides asset mime must be at most ${L.assetMime} characters`),
    "  SELECT RAISE(ABORT, 'style_guides.colorLook must be a JSON object') WHERE json_type(NEW.json, '$.colorLook') IS NOT NULL AND json_type(NEW.json, '$.colorLook') != 'object';",
    `  SELECT RAISE(ABORT, 'style_guides colorLook name must be at most ${L.colorLookName} characters') WHERE json_type(NEW.json, '$.colorLook') = 'object' AND json_type(NEW.json, '$.colorLook.name') IS NOT NULL AND (json_type(NEW.json, '$.colorLook.name') != 'text' OR length(${trim("json_extract(NEW.json, '$.colorLook.name')")}) > ${L.colorLookName});`,
    `  SELECT RAISE(ABORT, 'style_guides colorLook notes must be at most ${L.colorLookNotes} characters') WHERE json_type(NEW.json, '$.colorLook') = 'object' AND json_type(NEW.json, '$.colorLook.notes') IS NOT NULL AND (json_type(NEW.json, '$.colorLook.notes') != 'text' OR length(${trim("json_extract(NEW.json, '$.colorLook.notes')")}) > ${L.colorLookNotes});`,
    `  SELECT RAISE(ABORT, 'style_guides colorLook lutName must be at most ${L.colorLookLutName} characters') WHERE json_type(NEW.json, '$.colorLook') = 'object' AND json_type(NEW.json, '$.colorLook.lutName') IS NOT NULL AND (json_type(NEW.json, '$.colorLook.lutName') != 'text' OR length(${trim("json_extract(NEW.json, '$.colorLook.lutName')")}) > ${L.colorLookLutName});`,
    "  SELECT RAISE(ABORT, 'style_guides.previewBackdrop must be a JSON object') WHERE json_type(NEW.json, '$.previewBackdrop') IS NOT NULL AND json_type(NEW.json, '$.previewBackdrop') != 'object';",
    `  SELECT RAISE(ABORT, 'style_guides previewBackdrop name must be 1 to ${L.backdropName} characters') WHERE json_type(NEW.json, '$.previewBackdrop') = 'object' AND (coalesce(json_type(NEW.json, '$.previewBackdrop.name'), '') != 'text' OR length(${trim("json_extract(NEW.json, '$.previewBackdrop.name')")}) NOT BETWEEN 1 AND ${L.backdropName});`,
    `  SELECT RAISE(ABORT, 'style_guides previewBackdrop sourceProjectName must be at most ${L.backdropProjectName} characters') WHERE json_type(NEW.json, '$.previewBackdrop') = 'object' AND json_type(NEW.json, '$.previewBackdrop.sourceProjectName') IS NOT NULL AND (json_type(NEW.json, '$.previewBackdrop.sourceProjectName') != 'text' OR length(${trim("json_extract(NEW.json, '$.previewBackdrop.sourceProjectName')")}) > ${L.backdropProjectName});`,
  ].join("\n");
}

function styleGuideValidationTriggers(): Array<{ name: string; sql: string }> {
  const body = styleGuideValidationBody();
  return [
    { name: "style_guides_validate_insert", sql: `CREATE TRIGGER style_guides_validate_insert BEFORE INSERT ON style_guides\nBEGIN\n${body}\nEND` },
    { name: "style_guides_validate_update", sql: `CREATE TRIGGER style_guides_validate_update BEFORE UPDATE OF json ON style_guides\nBEGIN\n${body}\nEND` },
  ];
}

/**
 * A project's style guide. Like the read indexes, it is installed by name rather than by a migration number, so a
 * checkout and a release sharing a library don't take each other's numbers. A library from a build that had saved
 * templates keeps its `graphic_templates` table, which nothing reads now.
 */
export function ensureGraphics(db: Db): void {
  ensureColumn(db, "projects", "style_guide", "ALTER TABLE projects ADD COLUMN style_guide TEXT;");
  db.exec(`CREATE TABLE IF NOT EXISTS style_guides (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS style_guides_name ON style_guides(name COLLATE NOCASE);`);
  // Enforce the style guide record's field-length and JSON-shape limits inside SQLite itself so even direct
  // database writes cannot persist an over-long usageRule or placement that would fail when Scarlet reads styles.
  const triggers = styleGuideValidationTriggers();
  const stale = () => triggers.filter(({ name, sql }) => {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name) as { sql: string | null } | undefined;
    return row?.sql !== sql;
  });
  if (!stale().length) return;
  db.transaction(() => {
    for (const { name, sql } of stale()) {
      db.exec(`DROP TRIGGER IF EXISTS ${name}; ${sql};`);
    }
  }, "immediate")();
}

/** Learn mode sessions: reference videos studied into linked styles and skills. */
export function ensureLearnSessions(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS learn_sessions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`);
}

/** These derived lookups can coexist with any library that has task events and transcripts.
 * A checkout and a newer release can share them without taking each other's migration numbers. */
export function ensureReadIndexes(db: Db): void {
  const installed = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'transcript_revisions'");
  if (installed.get()) return;
  db.transaction(() => {
    if (installed.get()) return;
    db.exec(`
      ALTER TABLE task_events ADD COLUMN event_kind TEXT GENERATED ALWAYS AS (
        CASE WHEN json_extract(json, '$.type') IN ('question','answer','plan') THEN json_extract(json, '$.type')
          WHEN json_extract(json, '$.type') = 'log' AND json_extract(json, '$.data.kind') IN ('editor_progress','media_wait')
            THEN 'log:' || json_extract(json, '$.data.kind') END
      ) VIRTUAL;
      CREATE INDEX task_events_kind ON task_events(task_id, event_kind, at) WHERE event_kind IS NOT NULL;
      CREATE TABLE transcript_revisions (
        transcript_id TEXT PRIMARY KEY REFERENCES transcripts(id) ON DELETE CASCADE ON UPDATE CASCADE,
        revision TEXT NOT NULL DEFAULT (hex(randomblob(16)))
      ) WITHOUT ROWID;
    `);
    // Updating the stamp in a separate table avoids rewriting the large transcript document twice.
    // Existing transcripts keep a null stamp until their first write.
    for (const [name, operation] of Object.entries({ insert: "INSERT", update: "UPDATE OF json" })) {
      db.exec(`CREATE TRIGGER transcript_revision_${name} AFTER ${operation} ON transcripts
        BEGIN INSERT INTO transcript_revisions(transcript_id) VALUES (NEW.id)
          ON CONFLICT(transcript_id) DO UPDATE SET revision = excluded.revision; END;`);
    }
  }, "immediate")();
}

/**
 * A render someone still waits for, or a video that may have been saved: under way, an export, or in full quality. The
 * rest are finished previews, which a day of editing leaves by the thousands. A read that repeats these words, or one of
 * its alternatives, finds its few rows through `renders_owed`.
 */
export const OWED_RENDER = `(state IN ('queued','running') OR kind = 'export' OR json_extract(json, '$.quality') = 'delivery'
  OR json_extract(json, '$.export.owner') IS NOT NULL OR json_extract(json, '$.youtubeUploadId') IS NOT NULL)`;

/**
 * Lookups the engine makes as it starts and while it runs that would otherwise read every row of a growing table.
 * Installed by name, as the read indexes are. A partial index holds only the rows its query looks for: the repairs
 * that run as Scarlet starts find nothing to do without reading the edits and requests that were done with long ago.
 */
const LOOKUP_INDEXES: Record<string, string> = {
  changes_by_task: "ON changes(project_id, json_extract(json, '$.taskId'))",
  tasks_by_revised_cut: "ON tasks(project_id, json_extract(json, '$.context.changeId')) WHERE json_extract(json, '$.context.cutIndex') IS NOT NULL",
  tasks_by_resume_root: "ON tasks(json_extract(json, '$.resumeRootId')) WHERE json_extract(json, '$.resumeRootId') IS NOT NULL",
  changes_state: "ON changes(state)",
  renders_export: "ON renders(created_at) WHERE json_extract(json, '$.export.owner') IS NOT NULL",
  renders_owed: `ON renders(project_id) WHERE ${OWED_RENDER}`,
  // The files finished renders were saved to. Cleanup matches a whole folder of them, so it needs no record's text.
  renders_files: "ON renders(project_id, json_extract(json, '$.path'), kind, json_extract(json, '$.quality')) WHERE state = 'done'",
  // A scrub checks which finished preview covers this frame. Keep the bounds in the
  // index so each seek only reads the full records of matching sections.
  renders_covering_preview: `ON renders(project_id, version, json_extract(json, '$.height'), kind,
    json_extract(json, '$.range.start'), json_extract(json, '$.range.end'))
    WHERE state = 'done' AND kind IN ('full', 'playback', 'segment')
      AND json_extract(json, '$.quality') = 'preview' AND json_extract(json, '$.hdrPreview') IS NULL`,
  changes_left_out_unread: `ON changes(created_at) WHERE state = 'approved' AND json_extract(json, '$.leftOut') IS NULL
    AND json_array_length(coalesce(json_extract(json, '$.ops'), '[]')) > 0
    AND json_array_length(coalesce(json_extract(json, '$.cutReasons'), '[]')) = 0`,
  // A first cut saved whole, which has no steps: what it left out of the recording is read once (2026-11-23).
  changes_first_cut_unread: `ON changes(created_at) WHERE state = 'approved' AND json_extract(json, '$.leftOut') IS NULL
    AND json_extract(json, '$.firstCut') = 1
    AND json_array_length(coalesce(json_extract(json, '$.cutReasons'), '[]')) = 0`,
  // Joins an earlier reading of the footage left out found, read again with the current one (LEFT_OUT_READING).
  // Named with LEFT_OUT_READING so an older release opening the same library keeps its own partial index intact.
  [`changes_left_out_reread_v${LEFT_OUT_READING}`]: `ON changes(created_at) WHERE state = 'approved' AND json_array_length(json_extract(json, '$.leftOut.joins')) > 0
    AND coalesce(json_extract(json, '$.leftOut.reading'), 1) < ${LEFT_OUT_READING}`,
  tasks_dialogue_unset: "ON tasks(created_at) WHERE kind IN ('edit','revise','note') AND json_type(json, '$.context.dialogueOperation') IS NULL",
  // A run asked to finish once its transcripts are ready is looked for at every start and every half minute. These lead
  // with the state so SQLite prefers them to `tasks_state`, which holds every finished request.
  tasks_continue_when_ready: "ON tasks(state, created_at) WHERE json_extract(json, '$.continueWhenReady') = 1",
  tasks_closing_check_failed: "ON tasks(state, created_at) WHERE json_extract(json, '$.repeatAudit.failed') IS NOT NULL",
  // The work a request handed to other models, counted with its tokens each time it reports them.
  tasks_handed_off: "ON tasks(json_extract(json, '$.context.checksTaskId')) WHERE kind = 'hand_off'",
  // The stock skills the editor deleted, read before a missing one is added.
  activity_skill_deleted: "ON activity(created_at) WHERE type = 'skill.deleted'",
  // A saved version's small fields, read without its timeline: the timeline is stored before them in the row, so a
  // read of the row walks every page of it. The library's lengths, a project's history and its links read this.
  timeline_versions_meta: "ON timeline_versions(project_id, version, parent, change_id, created_at, duration, timeline_name, author, description)",
  // The same recording in another project, whose readings are used there (services/sameRecording.ts).
  media_by_hash: "ON media(json_extract(json, '$.hash')) WHERE json_extract(json, '$.hash') IS NOT NULL",
  // The few edits that undo a version, so a project's history parses only those edits to find what they undid.
  changes_reverts: "ON changes(id) WHERE json_extract(json, '$.revertsVersion') IS NOT NULL",
  // The edits the editor kept something in, which the runs hear of on most of their calls.
  changes_kept: "ON changes(project_id, created_at) WHERE json_extract(json, '$.kept') IS NOT NULL",
};

export function ensureLookupIndexes(db: Db, log: (line: string) => void = () => {}): void {
  const names = Object.keys(LOOKUP_INDEXES);
  const definition = (name: string) => `CREATE INDEX ${name} ${LOOKUP_INDEXES[name]}`;
  const stale = () => names.filter(name => {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name) as { sql: string | null } | undefined;
    return row?.sql !== definition(name);
  });
  if (!stale().length) return;
  const started = Date.now();
  const rebuilt = db.transaction(() => {
    // Another engine opening this library may have updated them since. Look again with the write lock held.
    const names = stale();
    for (const name of names) {
      db.exec(`DROP INDEX IF EXISTS ${name}; ${definition(name)};`);
    }
    return names.length;
  }, "immediate")();
  if (rebuilt) log(`[db] Rebuilt ${rebuilt} lookup ${rebuilt === 1 ? "index" : "indexes"} in ${humanDuration(Date.now() - started)}`);
}
