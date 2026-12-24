import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { setImmediate as yieldToEditor } from "node:timers/promises";
import { packedGraphicPath, resolveMediaFileAsync } from "@scarlet/render";
import type { TaskEvent } from "@scarlet/shared";
import { z } from "zod/v3";
import { newId } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { ensureColumn, type Db } from "../db.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { warmProjectGraphics } from "../services/graphicArchive.js";
import { nameLuts } from "../services/luts.js";
import { checkedProjectDir, projectBusy } from "../services/storage.js";
import { resolveHomeDir } from "../services/videoFolders.js";
import { verifiedAssetHash } from "./fileFingerprints.js";
import { digest, FileEntry, Id, listFiles, relativeFile, type LocalFile } from "./files.js";

// The transcript each recording reads: the one it names, else its newest. The ones it had before stay behind: earlier
// builds kept one for every word corrected, and a project corrected dozens of times outgrew a backup.
const CURRENT_TRANSCRIPTS = `project_id=? AND id=coalesce(
  (SELECT t.id FROM media m JOIN transcripts t ON t.id=json_extract(m.json,'$.transcriptId') WHERE m.id=transcripts.media_id),
  (SELECT t.id FROM transcripts t WHERE t.media_id=transcripts.media_id ORDER BY t.created_at DESC LIMIT 1))`;
const filters = {
  projects: "id=?", members: "project_id=?", media: "project_id=?", transcripts: CURRENT_TRANSCRIPTS,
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

// Libraries opened by a build that had Make shorts keep these columns, which nothing reads now. A project fits a library
// that has them and one that doesn't alike.
const retired: Partial<Record<string, readonly string[]>> = { projects: ["source", "source_notice"] };

// What a request's history calls the library's folder once it leaves this computer. An earlier build takes words that start
// with "scarlet-library/" for a path, and refuses one outside the project, so these start otherwise.
const LIBRARY_IN_HISTORY = "{scarlet-library}";

// The words of a request. Like its history, they can name any file, and nothing opens one by them.
const requestWords = new Set(["instruction", "message", "asked", "question", "summary", "reply", "error"]);

// What the editor and the model said to each other. The chat shows these words, and finds the question still waiting and
// the closing reply by the same ones on the request. The rest of a history is calls and what came of them.
function wasSaid({ type, data }: TaskEvent) {
  return type === "question" || type === "answer" || type === "plan" || (type === "log" && (!data?.kind || data.kind === "editor_progress"));
}

function columns(ctx: Ctx, table: string) {
  return (ctx.db.prepare("PRAGMA table_info(" + table + ")").all() as {name:string}[]).map(c => c.name);
}
export function projectRows(ctx: Ctx, id: string, purpose: "move" | "backup" = "move", everyTranscript = false) {
  if (!ctx.repos.projects.header(id)) throw notFound("Project");
  // The destination cannot resume a download using the source computer's private sign-in.
  if (ctx.db.prepare("SELECT 1 FROM connector_imports WHERE project_id=?").get(id))
    throw conflict("project_busy", "Finish or cancel the Google Drive imports in Media before moving this project.");
  // A resumable URL job and its credentials stay on the source. Check again
  // in the move's final transaction, including jobs waiting for a restart.
  if (ctx.db.prepare("SELECT 1 FROM url_imports WHERE project_id=?").get(id))
    throw conflict("project_busy", "Finish or cancel the downloads in Media before moving this project.");
  // Another of the editor's computers sends these here, and gives up on them once the project has left.
  if (purpose === "move" && ctx.db.prepare("SELECT 1 FROM files_on_the_way WHERE project_id=?").get(id))
    throw conflict("project_busy", "Wait for the files on their way to this project from another computer, or cancel them, before moving it.");
  if (projectBusy(ctx, id, purpose) ||
      ctx.db.prepare("SELECT 1 FROM renders WHERE project_id=? AND json_extract(json, '$.export.owner') IS NOT NULL").get(id))
    throw conflict("project_busy", "Wait for the current edit, import, export or backup to finish.");
  const rows: Record<string, Row[]> = {};
  for (const [table, where] of Object.entries(everyTranscript ? { ...filters, transcripts: "project_id=?" } : filters))
    rows[table] = ctx.db.prepare("SELECT " + columns(ctx, table).join(",") + " FROM " + table + " WHERE " + where).all(id) as Row[];
  // What is still in line here holds nothing (projectBusy), and no copy takes a request in line: it stays behind. An
  // earlier run of a read for a rule, cut short when Scarlet closed, then has no next one to name.
  const waiting = new Set(rows.tasks!.filter(row => row.state === "queued").map(row => row.id));
  leaveOut(rows, "tasks", waiting);
  if (waiting.size) for (const row of rows.tasks!) {
    if (row.kind !== "learning_check") continue;
    const task = JSON.parse(String(row.json));
    if (waiting.has(task.retryTaskId)) row.json = JSON.stringify({ ...task, retryTaskId: undefined });
  }
  // Keep the history of the export, but leave private video links and channel details on this computer.
  for (const row of rows.activity!) {
    if (row.type !== "youtube.published") continue;
    const entry = ctx.repos.activity.parse(String(row.json));
    row.json = JSON.stringify({ ...entry, summary: "Uploaded to YouTube", data: {} });
  }
  return rows;
}

/** Takes requests or clips out of a copy, with every record that belongs to one of them. */
function leaveOut(rows: Record<string, Row[]>, table: "tasks" | "media", ids: Pick<ReadonlySet<unknown>, "has" | "size">) {
  const owner = table === "tasks" ? "task_id" : "media_id";
  if (ids.size) for (const [name, all] of Object.entries(rows)) rows[name] = all.filter(row => !ids.has(row[name === table ? "id" : owner]));
}

export type SnapshotFile = LocalFile & {
  /** Original human filename (basename) for matching against existing files on the destination computer. */
  mediaName?: string;
  /** What Media calls it. The editor may have located it in a file with another name. */
  listedAs?: string;
  /** Already-verified SHA-256 hex digest when the asset's fingerprintStamp matches disk. */
  knownHash?: string;
  isMedia?: boolean;
};

const missingFootage = (name: string) => conflict("missing_media", "Locate the missing footage before moving this project: " + name);
/** A file of the project isn't what it was when its move began. */
export const fileChanged = (file: SnapshotFile) => new Error(`The ${file.isMedia ? "footage" : "project"} changed during the move. Try again.`);
/**
 * Why a move can't read a file of the project. What the system says about it holds the whole path. The computer that asked
 * for the move can be another one than this, so the reason names neither.
 */
export function unreadable(file: SnapshotFile, error: unknown) {
  const { code, syscall } = error as NodeJS.ErrnoException;
  if (!syscall) return error;
  const name = file.listedAs || file.mediaName;
  if (code === "ENOENT" || code === "ENOTDIR") return name ? missingFootage(name) : fileChanged(file);
  return badRequest("file_path", `“${name || basename(file.file)}” can’t be read. Check that the file opens, then move the project again.`);
}

/** What a copy must find unchanged when it ends. Scarlet reads the project's recordings ahead meanwhile, and saves each
 * page once it is whole: the copy holds the pages there were when it began. */
export const projectRevision = (rows: Record<string, Row[]>) => digest(JSON.stringify({ ...rows, dialogue_scan_pages: undefined }));

export async function snapshot(ctx: Ctx, project: string, purpose: "move" | "backup" = "move") {
  Id.parse(project);
  const rows = ctx.db.transaction(() => projectRows(ctx, project, purpose))();
  // Compare the original records at commit, before assigning destinations to repeated links.
  const revision = projectRevision(rows);
  // Edits saved by earlier builds can name a look by its full path here, or another way that isn't the plain one.
  for (const row of [...rows.timeline_versions!, ...rows.changes!]) {
    if (!/"(?:file|path)":"(?:[a-z]:|(?:[^"]*\/)?\.{0,2}\/|[^"]*\\)/i.test(String(row.json))) continue;
    row.json = JSON.stringify(nameLuts(ctx, project, JSON.parse(String(row.json))));
    await yieldToEditor();
  }
  if (purpose === "backup") {
    // The backup should contain the conversation, not a runnable session or duplicate token charges.
    const tasks = new Set(rows.tasks!.map(row => Id.parse(row.id)));
    for (const row of rows.tasks!) transferredTask(ctx, row, tasks);
    rows.task_usage = [];
  }
  // Every revision travels, including graphics used only in old edits. Older peers need ordinary movie files.
  const root = checkedProjectDir(ctx, project);
  await warmProjectGraphics(ctx, project, rows.media!.map(row => JSON.parse(String(row.json))));
  const files: SnapshotFile[] = (await listFiles(root, new Set(["proxies","segments","renders","waveforms"])))
    // A cancelled download can still be closing or awaiting cleanup. Its private bytes never travel.
    .filter(f => !/^media\/\.[^/]+\.part$/i.test(f.name))
    .map(f => ({ ...f, ...(f.name.startsWith("media/") && { isMedia: true }) }));
  joinAccents(rows, files);
  const byName = new Map(files.map(f => [f.name, f]));
  const external: Record<string,string> = {};
  const archives = new Set<string>();
  const gone = new Map<unknown, string>();
  for (const row of rows.media!) {
    const asset = JSON.parse(String(row.json));
    const source = await resolveMediaFileAsync(ctx.paths.media(project), asset);
    if (!source && row.removed_at) {
      gone.set(row.id, asset.path ?? "");
      continue;
    }
    if (!source) {
      if (purpose === "backup") throw conflict("missing_media", `Locate “${asset.name}” in Media before backing up this project.`);
      throw missingFootage(asset.name);
    }
    const info = await stat(source);
    const knownHash = verifiedAssetHash(asset, info);
    if (asset.storage !== "linked") {
      // A crash or a failed unlink can leave a second copy beside the restored movie.
      const archive = packedGraphicPath(ctx.paths.media(project), asset);
      if (archive) archives.add("media/" + basename(archive));
      const existing = byName.get("media/" + relativeFile(asset.path));
      if (!existing) throw new Error("A file changed while preparing the move. Try again.");
      existing.isMedia = true;
      existing.mediaName = basename(asset.name || source);
      existing.listedAs = asset.name;
      if (knownHash) existing.knownHash = knownHash;
      continue;
    }
    const name = Id.parse(asset.id) + extname(basename(source));
    relativeFile(name);
    // The same recording can be linked more than once. Each row travels with a separate copy,
    // so give later links their own alias instead of redirecting every row to the last copy.
    if (Object.hasOwn(external, asset.path)) {
      asset.path = `linked/${name}`;
      row.json = JSON.stringify(asset);
    }
    external[asset.path] = name;
    if (files.some(f => f.name === "media/" + name)) throw new Error("Two media files have the same destination.");
    files.push({
      name: "media/" + name,
      file: source,
      size: info.size,
      stamp: info.mtimeMs,
      isMedia: true,
      mediaName: basename(source),
      listedAs: asset.name,
      ...(knownHash && { knownHash }),
    });
  }
  // A clip the editor removed can't be brought back without its file, so the copy does without it.
  leaveOut(rows, "media", gone);
  // A request's calls name this computer's folders anywhere in their words, and nothing opens a path from its history.
  // Those folders stay here.
  const history = withoutPaths([...Object.entries(external).map(([path, name]): [string, string] => [path, `linked/${name}`]),
    ...[...gone].map(([id, path]): [string, string] => [path, `linked/${id}${extname(path)}`]),
    [ctx.paths.root, LIBRARY_IN_HISTORY], [resolveHomeDir(ctx), "~"]]);
  for (const [i, row] of rows.task_events!.entries()) {
    // A long project has tens of thousands of these, and the editor's clicks wait for this thread.
    if (i % 200 === 0) await yieldToEditor();
    const event = JSON.parse(String(row.json));
    if (!wasSaid(event)) row.json = JSON.stringify(event, (_key, value: unknown) => typeof value === "string" ? history(value) : value);
  }
  const transfer = files.filter(f => !archives.has(f.name) || f.mediaName !== undefined);
  const manifest: Manifest = { version:1, project, sourceRoot:ctx.paths.root, rows,
    files: transfer.map(({name,size}) => ({name,size})), external };
  return { manifest, files: transfer, revision };
}

/** On some drives, such as an exFAT one, a Mac lists the accents in a name apart from their letters, however it was
 * written. A backup, Windows and Linux find a file only by the very same characters, so the names of attachments and of
 * the style guide travel with both in one piece, in the records and in the list of files. */
function joinAccents(rows: Manifest["rows"], files: SnapshotFile[]) {
  const named = (a: { name: string }) => ({ ...a, name: a.name.normalize("NFC") });
  for (const file of files) if (/^(?:attachments|style-guide)\//.test(file.name)) file.name = file.name.normalize("NFC");
  const project = rows.projects![0]!;
  if (project.reference_files) project.reference_files = JSON.stringify(JSON.parse(String(project.reference_files)).map(named));
  if (project.style_guide) {
    const guide = JSON.parse(String(project.style_guide));
    project.style_guide = JSON.stringify({ ...guide, file: guide.file?.normalize("NFC") });
  }
  for (const row of rows.tasks!) {
    const task = String(row.json).includes('"attachments"') ? JSON.parse(String(row.json)) : undefined;
    if (!task?.context?.attachments) continue;
    row.json = JSON.stringify({ ...task, context: { ...task.context, attachments: task.context.attachments.map(named) } });
  }
}

/** Names folders and files of this computer another way wherever words mention them, the longest path first. A call spells
 * a path with either slash, and JSON and shells put a backslash before its slashes and spaces. */
export function withoutPaths(places: [path: string, name: string][]) {
  const found = places.filter(([path]) => /[\\/][^\\/]/.test(path)).sort(([a], [b]) => b.length - a.length).map(([path, name]) => {
    // Git Bash writes C:\Users as /c/Users, and Linux on Windows as /mnt/c/Users.
    const drive = /^[a-z](?=:)/i.exec(path)?.[0];
    const parts = path.slice(drive ? 2 : 0).split(/[\\/]+/);
    const folders = parts.map(part => part.replace(/[^\p{L}\p{N}]/gu, sign => `\\\\*\\u{${sign.codePointAt(0)!.toString(16)}}`)).join("[\\\\/]+");
    // Part of a longer path or name isn't this one: /Users/jane says nothing of /Users/jane2, nor /data of src/data or
    // ~/data. In JSON, the n of a line break can come right before a path, and in a file URL a slash before its drive.
    const spelled = `(?<=^|[^\\p{L}\\p{N}\\p{M}_.~})*\\\\/-]|\\\\[nrt]${drive ? `|[\\\\/](?=${drive}:)` : ""})` +
      (drive ? `(?:${drive}:|(?:[\\\\/]mnt)?[\\\\/]${drive})?` : "") + folders + "(?![\\p{L}\\p{N}\\p{M}_-]|\\.[\\p{L}\\p{N}])";
    // A project can link hundreds of recordings. A word of the file's own name rules out most of them at once.
    const word = parts.at(-1)!.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.sort((a, b) => b.length - a.length)[0] ?? "";
    return { word, spelled: new RegExp(spelled, drive ? "giu" : "gu"), name };
  });
  return (text: string) => {
    if (!/[\\/]/.test(text)) return text;
    const lower = text.toLowerCase();
    return found.reduce((words, { word, spelled, name }) => lower.includes(word) ? words.replace(spelled, () => name) : words, text);
  };
}

// The receiver needs stable names to rebase file references. Give it placeholders, never
// the library location or the source paths. Leave the local snapshot intact for retries.
export function manifestForPeer(m: Manifest): string {
  const root = "scarlet-library";
  const aliases = new Map(Object.entries(m.external).map(([path, name]) => [path, `linked/${name}`]));
  const external = Object.fromEntries(Object.values(m.external).map(name => [`linked/${name}`, name]));
  function portable(value: string) {
    const alias = aliases.get(value);
    if (alias) return alias;
    if (value === m.sourceRoot) return root;
    if (value.startsWith(m.sourceRoot + "/") || value.startsWith(m.sourceRoot + "\\")) return root + value.slice(m.sourceRoot.length);
    return value;
  }
  const documents = new Set(["json", "settings", "completed_threads", "style_guide", "result", "alignment"]);
  return JSON.stringify({ ...m, sourceRoot: root, external }, (key, value: unknown) => {
    if (typeof value !== "string") return value;
    if (!documents.has(key)) return portable(value);
    if (!value.includes("/") && !value.includes("\\")) return value;
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return portable(value); }
    return JSON.stringify(parsed, (_key, field: unknown) => typeof field === "string" ? portable(field) : field);
  });
}

// Earlier moves recorded the receiving project but not the requests it arrived with. Pause
// outstanding automatic resumes in those projects once, before startup can act on them.
export function secureEarlierMoves(db: Db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='linked_incoming'").get()) return;
  ensureColumn(db, "linked_incoming", "origin_checked", `
    ALTER TABLE linked_incoming ADD COLUMN origin_checked INTEGER NOT NULL DEFAULT 1;
    UPDATE tasks SET json=json_remove(json_set(json, '$.context.fromLinkedComputer', json('true')), '$.continueWhenReady')
      WHERE project_id IN (SELECT target FROM linked_incoming WHERE state='done')
        AND state='done' AND json_extract(json, '$.continueWhenReady')=1 AND json_extract(json, '$.retryTaskId') IS NULL;`);
}

export async function checkFiles(files: SnapshotFile[]) {
  for (const file of files) {
    const s = await stat(file.file).catch(error => { throw unreadable(file, error); });
    if (s.size !== file.size || s.mtimeMs !== file.stamp) throw fileChanged(file);
  }
}

// A project returning to a device can find its previous copy still in Trash. Preserve that copy,
// giving only the returning records with colliding identities fresh IDs throughout the snapshot.
// Opening a backup always creates an independent project, even in a new library.
export function importNames(ctx: Ctx, m: Manifest, mode: "move" | "copy" = "move") {
  if (Object.keys(m.rows).some(t => !Object.hasOwn(filters,t))) throw new Error("Unknown project records. Update Scarlet on both devices.");
  const ids: Record<string,string> = Object.create(null);
  const old = ctx.db.prepare("SELECT deleted_at FROM projects WHERE id=?").get(m.project) as {deleted_at:string|null} | undefined;
  if (mode === "move" && old && !old.deleted_at) throw conflict("project_exists", "This device already has an active copy of this project.");
  if (old || mode === "copy") {
    for (const [table, rows] of Object.entries(m.rows)) {
      if (!Object.hasOwn(filters, table)) throw new Error("Unknown project record.");
      for (const row of rows) {
        if (typeof row.id !== "string" || (mode === "move" && !ctx.db.prepare("SELECT 1 FROM " + table + " WHERE id=?").get(row.id))) continue;
        Id.parse(row.id);
        if (mode === "copy" && Object.hasOwn(ids, row.id)) throw new Error("Duplicate project record.");
        const prefix = row.id.split("_")[0];
        ids[row.id] = newId(mode === "move" ? prefix : table === "projects" ? "prj" : prefix?.slice(0, 32));
      }
    }
  }
  // Each version of a cut has its own identity too. The copy in Trash keeps its own; the returning one gets a new one.
  for (const row of m.rows.cut_branches ?? []) {
    const branch = row.branch_id;
    if (typeof branch === "string" && /^[a-f0-9]{32}$/.test(branch) && (mode === "copy" || ctx.db.prepare("SELECT 1 FROM cut_branches WHERE branch_id=?").get(branch)))
      ids[branch] = randomBytes(16).toString("hex");
  }
  return ids;
}

export function mappedTokens(value: string, ids: Record<string,string>) {
  return value.replace(/[a-zA-Z0-9_-]+/g, word => Object.hasOwn(ids, word) ? ids[word]! : word);
}

const IDLE_TASK_STATES = new Set(["waiting_for_user", "done", "failed", "cancelled"]);

// Validate the final document, after both returning-project IDs and linked file names have been replaced.
// Recovery reads the indexed columns to find work, then acts on the JSON (including the IDs it names).
function transferredTask(ctx: Ctx, row: Row, tasks: ReadonlySet<string>) {
  let task;
  try { task = ctx.repos.tasks.parse(String(row.json)); } catch { throw new Error("Invalid task record."); }
  if (!IDLE_TASK_STATES.has(task.state)) throw new Error("Cannot move a project with active or queued tasks.");
  if (task.id !== row.id || task.projectId !== row.project_id || task.state !== row.state || task.kind !== row.kind || task.agent !== row.agent ||
    (task.resumeRootId && !tasks.has(task.resumeRootId)) || (task.retryTaskId && !tasks.has(task.retryTaskId))) {
    throw new Error("Invalid task record.");
  }
  for (const a of task.context.attachments ?? []) {
    Id.parse(a.id);
    if (basename(relativeFile(a.name)) !== a.name) throw new Error("Invalid attachment in a transferred request.");
  }
  // History can be answered or retried explicitly. Neither a local CLI session nor an instruction to
  // restart a job unattended travels with it, even if the sender says the request was local.
  row.json = JSON.stringify({
    ...task, context: { ...task.context, fromLinkedComputer: true, transcriptionWorkspace: undefined }, hostId: null,
    session: undefined, sessionHostId: undefined, sessionHoldUntil: undefined, sessionCarriesOn: undefined, sessionWarmUntil: undefined, sessionWorkspaceId: undefined, sessionRevokedFor: undefined,
    continueWhenReady: undefined, retryAfter: undefined, interrupted: task.kind === "transcribe" ? undefined : task.interrupted,
  });
}

function transferredLearning(ctx: Ctx, row: Row, tasks: ReadonlySet<string>) {
  let learning;
  try { learning = ctx.repos.learnings.parse(String(row.json)); } catch { throw new Error("Invalid learning record."); }
  if (learning.id !== row.id || learning.projectId !== row.project_id || learning.state !== row.state || !tasks.has(learning.taskId)) {
    throw new Error("Invalid learning record.");
  }
  // Startup would turn an unfinished approval into a new skill edit on this computer.
  if (learning.state === "saving") {
    row.state = "suggested";
    row.json = JSON.stringify({ ...learning, state: row.state, approvedBy: undefined, runWith: undefined, editTaskId: undefined });
  }
}

export function installRows(ctx: Ctx, m: Manifest, ids: Record<string,string>) {
  const id = ids[m.project] ?? m.project;
  if (!m.rows.projects || m.rows.projects.length !== 1 || m.rows.projects[0]!.id !== m.project || m.rows.projects[0]!.deleted_at)
    throw new Error("Invalid project record.");
  const tasks = new Set(m.rows.tasks?.map(r => r.id));
  const media = new Set(m.rows.media?.map(r => r.id));
  const mapped = (v: string) => mappedTokens(v, ids);
  const receivedTasks = new Set([...tasks].map(t => mapped(Id.parse(t))));
  const projectDir = `projects/${m.project}`;
  /** `words`: what a request's history or the request says, which is only read back. Nothing opens a path from it. */
  function portable(value: unknown, words: boolean): unknown {
    if (Array.isArray(value)) return value.map(v => portable(v, words));
    if (value && typeof value === "object") {
      const obj = value as Record<string,unknown>;
      const result = Object.fromEntries(Object.entries(obj).map(([k,v]) => [mapped(k), portable(v, words || (typeof v === "string" && requestWords.has(k)))]));
      if (!words && obj.storage === "linked" && typeof obj.path === "string") {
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
      try {
        const rel = relativeFile(value.slice(m.sourceRoot.length + 1).split(slash).join("/"));
        if (rel !== projectDir && !rel.startsWith(projectDir + "/")) throw new Error("A project record points outside its own folder.");
        return join(ctx.paths.root, mapped(rel));
      } catch (error) {
        if (words) return mapped(LIBRARY_IN_HISTORY + value.slice(m.sourceRoot.length));
        throw error;
      }
    }
    return mapped(value);
  }
  for (const table of Object.keys(filters)) {
    const rows = m.rows[table];
    if (!rows) throw new Error("Missing project records. Update Scarlet on both devices.");
    const unused = retired[table] ?? [];
    const cols = columns(ctx, table).filter(c => !unused.includes(c));
    const insert = ctx.db.prepare("INSERT INTO " + table + "(" + cols.join(",") + ") VALUES(" + cols.map(()=>"?").join(",") + ")");
    if (table === "cut_branches") ctx.db.prepare("DELETE FROM cut_branches WHERE project_id=?").run(id);
    for (const row of rows) {
      for (const column of unused) delete row[column];
      if (Object.keys(row).length !== cols.length || !cols.every(c => Object.hasOwn(row,c))) throw new Error("The devices use different project formats. Update Scarlet on both.");
      if ("project_id" in row && row.project_id !== m.project || "task_id" in row && !tasks.has(row.task_id) ||
        "media_id" in row && !media.has(row.media_id)) throw new Error("This record belongs to a different project.");
      // Files and folders on disk are named by these ids.
      if (typeof row.id === "string") Id.parse(row.id);
      if (table === "tasks" && (typeof row.state !== "string" || !IDLE_TASK_STATES.has(row.state))) {
        throw new Error("Cannot move a project with active or queued tasks.");
      }
      const cell = (c: string) => {
        const v = row[c] ?? null;
        if (["ingest_pid","worker_pid","worker_seen_at","host_id"].includes(c)) return null;
        if (typeof v !== "string") return v;
        if (["json","settings","completed_threads","style_guide","result","alignment"].includes(c)) {
          let parsed: unknown;
          try { parsed = JSON.parse(v); } catch { return mapped(v); }
          return JSON.stringify(portable(parsed, table === "task_events"));
        }
        return mapped(v);
      };
      if (table === "media") {
        // A paused project can legitimately contain a half-prepared file without a worker (projectBusy).
        const status = cell("status");
        const paused = m.rows.projects[0]!.media_paused === 1 && row.ingest_pid === null;
        if (status !== "ready" && status !== "failed" && !(paused && status === "ingesting")) {
          throw new Error("Cannot move a project while media is being prepared.");
        }
      }
      if (table === "tasks" || table === "learnings") {
        const target: Row = Object.fromEntries(cols.map(c => [c, cell(c)]));
        if (table === "tasks") transferredTask(ctx, target, receivedTasks);
        else transferredLearning(ctx, target, receivedTasks);
        insert.run(...cols.map(c => target[c]));
      } else insert.run(...cols.map(cell));
    }
  }
  // The provider choice and consent revision only authorize automatic transcription on the sending computer.
  const clearConsent = ctx.db.prepare("UPDATE media SET json = json_remove(json, '$.transcriptionOnImport', '$.transcriptionRevisionOnImport', '$.transcriptionWorkspaceOnImport') WHERE id=?");
  for (const row of ctx.db.prepare("SELECT id, json FROM media WHERE project_id=?").all(id) as {id:string; json:string}[]) {
    const asset = JSON.parse(row.json);
    if (asset.id !== row.id) throw new Error("A transferred media record has two different ids.");
    if (asset.storage === "linked" || !m.files.some(f => mapped(f.name) === "media/" + relativeFile(asset.path)))
      throw new Error("The transferred project is missing a media file.");
    if ("transcriptionOnImport" in asset || "transcriptionRevisionOnImport" in asset || "transcriptionWorkspaceOnImport" in asset) clearConsent.run(row.id);
  }
  return id;
}

