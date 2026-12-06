import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { resolveMediaFileAsync } from "@scarlet/render";
import { z } from "zod/v3";
import { newId } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { conflict, notFound } from "../errors.js";
import { checkedProjectDir, projectBusy } from "../services/storage.js";
import { digest, FileEntry, Id, listFiles, relativeFile, type LocalFile } from "./files.js";

const filters = {
  projects: "id=?", members: "project_id=?", media: "project_id=?", transcripts: "project_id=?",
  timeline_versions: "project_id=?", changes: "project_id=?", notes: "project_id=?", tasks: "project_id=?",
  task_events: "task_id IN (SELECT id FROM tasks WHERE project_id=?)", task_usage: "project_id=?",
  activity: "project_id=?", cut_branches: "project_id=?", learnings: "project_id=?", batch_summaries: "project_id=?",
  show_areas: "media_id IN (SELECT id FROM media WHERE project_id=?)",
  dialogue_scan_pages: "media_id IN (SELECT id FROM media WHERE project_id=?)",
  transcription_work: "media_id IN (SELECT id FROM media WHERE project_id=?)",
  transcription_chunks: "media_id IN (SELECT id FROM media WHERE project_id=?)",
};
type Cell = string | number | null;
type Row = Record<string, Cell>;
const Tables = z.record(z.array(z.record(z.union([z.string(), z.number(), z.null()]))));
export const Manifest = z.object({ version: z.literal(1), project: Id, sourceRoot: z.string().min(1),
  rows: Tables, files: z.array(FileEntry), external: z.record(z.string()) });
export type Manifest = z.infer<typeof Manifest>;

function columns(ctx: Ctx, table: string) {
  return (ctx.db.prepare("PRAGMA table_info(" + table + ")").all() as {name:string}[]).map(c => c.name);
}
export function projectRows(ctx: Ctx, id: string) {
  if (!ctx.repos.projects.header(id)) throw notFound("Project");
  if (projectBusy(ctx, id) || ctx.db.prepare("SELECT 1 FROM renders WHERE project_id=? AND json_extract(json,'$.export') IS NOT NULL").get(id))
    throw conflict("project_busy", "Wait for the current edit, import or export to finish.");
  const rows: Record<string, Row[]> = {};
  for (const [table, where] of Object.entries(filters))
    rows[table] = ctx.db.prepare("SELECT " + columns(ctx, table).join(",") + " FROM " + table + " WHERE " + where).all(id) as Row[];
  return rows;
}
export type SnapshotFile = LocalFile & {
  /** Original human filename (basename) for matching against existing files on the destination computer. */
  mediaName?: string;
  /** Already-verified SHA-256 hex digest when the asset's fingerprintStamp matches disk. */
  knownHash?: string;
  isMedia?: boolean;
};

function verifiedAssetHash(
  asset: { hash?: unknown; fingerprintStamp?: { size: number; mtimeMs: number; ctimeMs: number } },
  info: { size: number; mtimeMs: number; ctimeMs: number },
): string | undefined {
  if (typeof asset.hash !== "string" || !/^[a-f0-9]{64}$/.test(asset.hash) || !asset.fingerprintStamp) return undefined;
  const s = asset.fingerprintStamp;
  if (s.size === info.size && Math.abs(s.mtimeMs - info.mtimeMs) <= 1 && Math.abs(s.ctimeMs - info.ctimeMs) <= 1) {
    return asset.hash;
  }
  return undefined;
}

export async function snapshot(ctx: Ctx, project: string) {
  Id.parse(project);
  const rows = ctx.db.transaction(() => projectRows(ctx, project))();
  const files: SnapshotFile[] = (await listFiles(checkedProjectDir(ctx, project), new Set(["proxies","segments","renders","waveforms"])))
    .map(f => ({ ...f, ...(f.name.startsWith("media/") && { isMedia: true }) }));
  const byName = new Map(files.map(f => [f.name, f]));
  const external: Record<string,string> = {};
  for (const row of rows.media!) {
    const asset = JSON.parse(String(row.json));
    const source = await resolveMediaFileAsync(ctx.paths.media(project), asset);
    if (!source) throw new Error("Locate the missing footage before moving this project: " + asset.name);
    const info = await stat(source);
    const knownHash = verifiedAssetHash(asset, info);
    if (asset.storage !== "linked") {
      const existing = byName.get("media/" + relativeFile(asset.path));
      if (existing) {
        existing.isMedia = true;
        existing.mediaName = basename(asset.name || source);
        if (knownHash) existing.knownHash = knownHash;
      }
      continue;
    }
    const name = Id.parse(asset.id) + extname(basename(source));
    relativeFile(name);
    external[asset.path] = name;
    if (files.some(f => f.name === "media/" + name)) throw new Error("Two media files have the same destination.");
    files.push({
      name: "media/" + name,
      file: source,
      size: info.size,
      stamp: info.mtimeMs,
      isMedia: true,
      mediaName: basename(source),
      ...(knownHash && { knownHash }),
    });
  }
  const manifest: Manifest = { version:1, project, sourceRoot:ctx.paths.root, rows,
    files: files.map(({name,size}) => ({name,size})), external };
  return { manifest, files, revision:digest(JSON.stringify(rows)) };
}

export async function checkFiles(files: LocalFile[]) {
  for (const file of files) {
    const s = await stat(file.file);
    if (s.size !== file.size || s.mtimeMs !== file.stamp) throw new Error("The footage changed during the move. Try again.");
  }
}

// A project returning to a device can find its previous copy still in Trash. Preserve that copy,
// giving only the returning records with colliding identities fresh IDs throughout the snapshot.
export function importNames(ctx: Ctx, m: Manifest) {
  if (Object.keys(m.rows).some(t => !Object.hasOwn(filters,t))) throw new Error("Unknown project records. Update Scarlet on both devices.");
  const ids: Record<string,string> = {};
  const old = ctx.db.prepare("SELECT deleted_at FROM projects WHERE id=?").get(m.project) as {deleted_at:string|null} | undefined;
  if (old && !old.deleted_at) throw conflict("project_exists", "This device already has an active copy of this project.");
  if (old) {
    for (const [table, rows] of Object.entries(m.rows)) {
      if (!Object.hasOwn(filters, table)) throw new Error("Unknown project record.");
      for (const row of rows) {
        if (typeof row.id !== "string" || !ctx.db.prepare("SELECT 1 FROM " + table + " WHERE id=?").get(row.id)) continue;
        Id.parse(row.id);
        ids[row.id] = newId(row.id.split("_")[0]);
      }
    }
  }
  // Each version of a cut has its own identity too. The copy in Trash keeps its own; the returning one gets a new one.
  for (const row of m.rows.cut_branches ?? []) {
    const branch = row.branch_id;
    if (typeof branch === "string" && /^[a-f0-9]{32}$/.test(branch) && ctx.db.prepare("SELECT 1 FROM cut_branches WHERE branch_id=?").get(branch))
      ids[branch] = randomBytes(16).toString("hex");
  }
  return ids;
}

export function mappedTokens(value: string, ids: Record<string,string>) {
  return value.replace(/[a-zA-Z0-9_-]+/g, word => Object.hasOwn(ids, word) ? ids[word]! : word);
}

const IDLE_TASK_STATES = new Set(["waiting_for_user", "done", "failed", "cancelled"]);

export function installRows(ctx: Ctx, m: Manifest, ids: Record<string,string>) {
  const id = ids[m.project] ?? m.project;
  if (!m.rows.projects || m.rows.projects.length !== 1 || m.rows.projects[0]!.id !== m.project || m.rows.projects[0]!.deleted_at)
    throw new Error("Invalid project record.");
  const tasks = new Set(m.rows.tasks?.map(r => r.id));
  const media = new Set(m.rows.media?.map(r => r.id));
  const mapped = (v: string) => mappedTokens(v, ids);
  const projectDir = `projects/${m.project}`;
  function portable(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(portable);
    if (value && typeof value === "object") {
      const obj = value as Record<string,unknown>;
      const result = Object.fromEntries(Object.entries(obj).map(([k,v]) => [mapped(k), portable(v)]));
      if (obj.storage === "linked" && typeof obj.path === "string") {
        const name = m.external[obj.path];
        if (!name || basename(name) !== name) throw new Error("Linked footage was not included.");
        relativeFile(name);
        result.path = mapped(name); delete result.storage;
      }
      return result;
    }
    if (typeof value !== "string") return value;
    if (Object.hasOwn(m.external, value)) {
      const name = m.external[value]!;
      if (basename(name) !== name) throw new Error("Invalid linked footage filename.");
      relativeFile(name);
      return mapped(name);
    }
    for (const slash of ["/","\\"]) if (value.startsWith(m.sourceRoot + slash)) {
      const rel = relativeFile(value.slice(m.sourceRoot.length + 1).split(slash).join("/"));
      if (rel !== projectDir && !rel.startsWith(projectDir + "/")) throw new Error("A project record points outside its own folder.");
      return join(ctx.paths.root, mapped(rel));
    }
    return mapped(value);
  }
  for (const table of Object.keys(filters)) {
    const rows = m.rows[table];
    if (!rows) throw new Error("Missing project records. Update Scarlet on both devices.");
    const cols = columns(ctx, table);
    const insert = ctx.db.prepare("INSERT INTO " + table + "(" + cols.join(",") + ") VALUES(" + cols.map(()=>"?").join(",") + ")");
    if (table === "cut_branches") ctx.db.prepare("DELETE FROM cut_branches WHERE project_id=?").run(id);
    for (const row of rows) {
      if (Object.keys(row).length !== cols.length || !cols.every(c => Object.hasOwn(row,c))) throw new Error("The devices use different project formats. Update Scarlet on both.");
      if ("project_id" in row && row.project_id !== m.project || "task_id" in row && !tasks.has(row.task_id) ||
        "media_id" in row && !media.has(row.media_id)) throw new Error("This record belongs to a different project.");
      // Files and folders on disk are named by these ids.
      if (typeof row.id === "string") Id.parse(row.id);
      if (table === "tasks") {
        if (typeof row.state !== "string" || !IDLE_TASK_STATES.has(row.state)) {
          throw new Error("Cannot move a project with active or queued tasks.");
        }
        if (typeof row.json === "string") {
          let parsed: { state?: unknown; context?: { attachments?: { id: string; name: string }[] } };
          try { parsed = JSON.parse(row.json) as typeof parsed; } catch { throw new Error("Invalid task record."); }
          if (typeof parsed?.state === "string" && !IDLE_TASK_STATES.has(parsed.state)) {
            throw new Error("Cannot move a project with active or queued tasks.");
          }
          // A request picked up again is given its files by these names.
          for (const a of parsed?.context?.attachments ?? []) {
            Id.parse(a.id);
            if (basename(relativeFile(a.name)) !== a.name) throw new Error("Invalid attachment in a transferred request.");
          }
        }
      }
      insert.run(...cols.map(c => {
        const v = row[c];
        if (["ingest_pid","worker_pid","worker_seen_at","host_id"].includes(c)) return null;
        if (typeof v !== "string") return v;
        if (["json","settings","completed_threads","style_guide","result","alignment"].includes(c)) {
          let parsed: unknown;
          try { parsed = JSON.parse(v); } catch { return mapped(v); }
          return JSON.stringify(portable(parsed));
        }
        return mapped(v);
      }));
    }
  }
  for (const row of ctx.db.prepare("SELECT id, json FROM media WHERE project_id=?").all(id) as {id:string; json:string}[]) {
    const asset = JSON.parse(row.json);
    if (asset.id !== row.id) throw new Error("A transferred media record has two different ids.");
    if (asset.storage === "linked" || !m.files.some(f => mapped(f.name) === "media/" + relativeFile(asset.path)))
      throw new Error("The transferred project is missing a media file.");
  }
  return id;
}

