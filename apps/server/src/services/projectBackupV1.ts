import type { Db } from "../db.js";
import type { Manifest } from "../devices/projectSnapshot.js";

// The original archive format, independent of the current computer's database.
// Keep these names fixed. A schema change needs an archive migration and a saved v1 round trip.
export const v1Columns = {
  projects: "archived branch chat_model completed_threads created_at deleted_at editing_paused format_set head id media_folders media_paused name reference_files review_revision review_state reviewer_id row_revision settings style_guide updated_at",
  members: "project_id role user_id",
  media: "created_at error id ingest_pid json project_id removed_at status",
  transcripts: "created_at id json media_id project_id",
  timeline_versions: "author change_id created_at description duration json parent project_id timeline_name version",
  changes: "created_at id json project_id state",
  notes: "created_at id json project_id state",
  tasks: "agent created_at host_id id json kind project_id state worker_pid worker_seen_at",
  task_events: "at id json task_id",
  task_usage: "agent at cache_read_tokens cache_write_tokens id input_tokens model output_tokens project_id reasoning_tokens run_started_at task_id thread_id",
  activity: "created_at id json project_id type",
  cut_branches: "branch_id head name project_id settings",
  learnings: "created_at id json project_id state",
  batch_summaries: "batch_key created_at project_id title",
  show_areas: "at created_at json media_id",
  dialogue_scan_pages: "end fingerprint media_id result start",
  transcription_work: "alignment identity media_id result said_pages task_id transcript_id",
  transcription_chunks: "fraction media_id result through",
} as const;

type Column = { name: string; pk: number; notnull: number; dflt_value: string | null };

/** Only the archive reader can fill a later, nullable column whose default is null.
 * Keep the normal project and linked-computer validation strict for all original fields. */
export function migrateBackupV1(db: Db, manifest: Manifest) {
  for (const [table, fields] of Object.entries(v1Columns)) {
    const rows = manifest.rows[table];
    if (!rows?.length) continue;
    const original = fields.split(" ");
    const current = db.prepare("PRAGMA table_info(" + table + ")").all() as Column[];
    const optional = current.filter(c => !c.pk && !c.notnull && c.dflt_value === null && !original.includes(c.name));
    for (const row of rows) {
      if (!original.every(key => Object.hasOwn(row, key))) throw new Error("Missing column in a version 1 backup.");
      for (const { name } of optional) if (!Object.hasOwn(row, name)) row[name] = null;
    }
  }
}
