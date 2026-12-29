import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { TaskEvent } from "@scarlet/shared";
import { handoffFileNames, MediaAsset, ProjectSettings, sameJson, Timeline } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { digest, Id, inside, relativeFile, type LocalFile } from "../devices/files.js";
import { checkFiles, importNames, installRows, Manifest, manifestForPeer, mappedTokens, projectRevision, projectRows, snapshot } from "../devices/projectSnapshot.js";
import { badRequest, conflict, HttpError } from "../errors.js";
import { addBackupAssets, validateBackupAssets } from "./backupAssets.js";
import { assertDiskSpace, IMPORT_RESERVE_BYTES, isOutOfDiskError, outOfDiskError } from "./diskSpace.js";
import { safeFileName } from "./fileName.js";
import { OPENING } from "./leftovers.js";
import { migrateBackupV1 } from "./projectBackupV1.js";
import { localPath } from "./requestedMedia.js";
import { steadyCopy } from "./steadyCopy.js";
import { checkedProjectDir } from "./storage.js";
import { isInsideDir, samePathKey } from "./videoFolderScan.js";

export interface BackupProgress { copied: number; total: number }
const indexName = "project.scarlet";
const indexBody = (hashes: string[], manifest: string) =>
  `{"version":1,"hashes":${JSON.stringify(hashes)},"manifest":${manifest}}`;
const maxIndex = 128 * 1024 * 1024;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const Index = z.object({ version: z.literal(1), hashes: z.array(hash), manifest: Manifest }).strict();
const unreadable = () => badRequest("invalid_backup", "This backup is incomplete, damaged or from a different version of Scarlet. Choose a complete backup folder.");
const changed = () => conflict("backup_changed", "The project or one of its files changed during the backup. Try again.");
const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const dataFolders = new Set(["media", "attachments", "graphics", "sources", "generated-images", "style-guide", "notes"]);

export function backupError(error: unknown) {
  if (error instanceof HttpError) return error;
  if (isOutOfDiskError(error)) return outOfDiskError("copy this project");
  return conflict("backup_failed", "Scarlet couldn’t copy this project. Check that the drive is connected and the folder is accessible.");
}

async function chosenFolder(ctx: Ctx, input: string) {
  const path = localPath(input);
  if (!(await lstat(path).catch(() => undefined))?.isDirectory())
    throw badRequest("backup_folder", "Choose a folder on a connected drive.");
  const folder = await realpath(path);
  if (isInsideDir(samePathKey(await realpath(ctx.paths.root)), samePathKey(folder)))
    throw badRequest("backup_folder", "Choose a folder outside Scarlet’s library.");
  return folder;
}

function title(name: string) {
  const short = Array.from(safeFileName(name).replace(/^\.+/, "").trim()).slice(0, 48).join("");
  return handoffFileNames([short || "Project"])[0]!;
}

// Only a completed video of the current cut. Never follow a past export ticket to a user file.
async function finalVideo(ctx: Ctx, projectId: string, name: string, head: string | null, settings: ProjectSettings): Promise<LocalFile | undefined> {
  if (!head) return;
  // Two mixes may still share a timeline after one has changed format. Older renders didn't record their settings.
  const rows = ctx.db.prepare(`SELECT json_extract(json, '$.path') AS path, json_extract(json, '$.projectSettings') AS settings FROM renders
    WHERE project_id=? AND version=? AND state='done' AND kind IN ('full','export')
      AND json_extract(json, '$.quality')='delivery' AND json_extract(json, '$.range') IS NULL
      AND json_extract(json, '$.audioOnly') IS NOT 1 AND json_extract(json, '$.path') IS NOT NULL
    ORDER BY COALESCE(json_extract(json, '$.finishedAt'), created_at) DESC`).all(projectId, head) as { path: string; settings: string | null }[];
  const row = rows.find(r => !r.settings || sameJson(JSON.parse(r.settings), settings));
  if (!row || !/^[a-zA-Z0-9_-]+\.mp4$/i.test(row.path)) return;
  const file = inside(checkedProjectDir(ctx, projectId), "renders/" + row.path);
  const info = await lstat(file).catch(() => undefined);
  if (info?.isFile() && info.size) return { file, name: title(name) + ".mp4", size: info.size, stamp: info.mtimeMs };
}

// Only paths a project can own. A relative name is checked before and after remapping IDs.
function projectFile(name: string) {
  const parts = relativeFile(name).split("/");
  if (parts.length < 2 || !dataFolders.has(parts[0]!) || parts.length > 64 ||
    // Windows can't hold these names. Elsewhere a project can have one, and it backs up like any other.
    (process.platform === "win32" && parts.some(p => /[. ]$|[?*"<>|]/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p)))) throw unreadable();
  return name;
}

function validateProjectFiles(m: Manifest) {
  const files = new Map(m.files.map(f => [projectFile(f.name), f.size]));
  if (files.size !== m.files.length) throw unreadable();
  const references = m.rows.projects?.[0]?.reference_files;
  const required = (path: string) => {
    if (!files.has(projectFile(path))) throw conflict("missing_source", "A file used by this project is missing. Restore it and try again.");
  };
  const style = m.rows.projects?.[0]?.style_guide;
  if (style) {
    const guide = JSON.parse(String(style));
    if (guide.file) required(guide.file);
  }
  for (const row of m.rows.media ?? []) {
    const asset = JSON.parse(String(row.json));
    if (asset.graphic) required(asset.graphic.source);
    if (asset.source?.capture !== undefined) {
      if (!asset.source.capture.startsWith("sources/")) throw unreadable();
      required(asset.source.capture);
    }
  }
  for (const row of m.rows.notes ?? []) {
    // Older voice notes store a filename, unlike the project-relative paths of graphics and page captures.
    const { audioPath } = JSON.parse(String(row.json));
    if (audioPath === undefined) continue;
    if (basename(relativeFile(audioPath)) !== audioPath) throw unreadable();
    required("notes/" + audioPath);
  }
  const check = (a: { id: string; name: string; size: number }) => {
    if (basename(relativeFile(a.name)) !== a.name || files.get(`attachments/${Id.parse(a.id)}/${a.name}`) !== a.size)
      throw conflict("missing_attachment", "A project attachment is missing or has changed. Check the original files and try again.");
  };
  if (references) for (const reference of JSON.parse(String(references))) check(reference);
  for (const row of m.rows.tasks ?? []) {
    const task = JSON.parse(String(row.json));
    // A change to a style borrows the project used last. Its files are the style's.
    if (task.kind !== "style_guide_edit") for (const attachment of task.context?.attachments ?? []) check(attachment);
  }
  return files;
}

async function plan(ctx: Ctx, projectId: string) {
  const { manifest, files, revision } = await snapshot(ctx, projectId, "backup");
  const project = manifest.rows.projects![0]!;
  const name = String(project.name);
  const settings = ProjectSettings.parse(JSON.parse(String(project.settings)));
  const video = await finalVideo(ctx, projectId, name, project.head as string | null, settings);
  // Leave stray OS metadata and unrelated files outside the backup.
  const contents = files.filter(f => dataFolders.has(f.name.split("/")[0]!));
  await addBackupAssets(ctx, manifest, contents);
  manifest.files = contents.map(({ name, size }) => ({ name, size }));
  validateProjectFiles(manifest);
  const serialized = manifestForPeer(manifest);
  // Digest and newline, then the JSON envelope with one quoted SHA-256 per file.
  const metadataBytes = 65 + Buffer.byteLength(indexBody([], serialized)) + Math.max(0, contents.length * 67 - 1);
  if (metadataBytes > maxIndex) throw conflict("backup_too_large", "This project has more edit history than a backup can currently hold.");
  const mediaBytes = contents.reduce((n, f) => n + (f.isMedia ? f.size : 0), 0);
  const projectBytes = contents.reduce((n, f) => n + (f.isMedia ? 0 : f.size), metadataBytes);
  const details = { mediaCount: manifest.rows.media!.length, mediaBytes, projectBytes, exportBytes: video?.size ?? 0, exportName: video?.name };
  return { name, contents, serialized, revision, video, details };
}

export async function backupDetails(ctx: Ctx, projectId: string) {
  return (await plan(ctx, projectId)).details;
}

// Work in bounded chunks, hashing the same bytes as they are written. No buffering a recording in memory.
async function copy(inputPath: string, outputRoot: string, name: string, size: number, progress: BackupProgress, signal: AbortSignal) {
  signal.throwIfAborted();
  const target = inside(outputRoot, name);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const input = await open(inputPath, openFlags);
  try {
    const before = await input.stat();
    if (!before.isFile() || before.size !== size) throw unreadable();
    const output = await open(inside(outputRoot, name), "wx", 0o600);
    try {
      const sum = createHash("sha256");
      let bytes = 0;
      await steadyCopy(input, output, signal, {
        chunk: Math.min(4 * 1024 ** 2, Math.max(4096, size)),
        onChunk(chunk) {
          bytes += chunk.length;
          if (bytes > size) throw changed();
          sum.update(chunk);
          progress.copied += chunk.length;
        },
      });
      const after = await input.stat();
      if (bytes !== size || after.size !== size || after.mtimeMs !== before.mtimeMs || (await output.stat()).size !== size) throw changed();
      return sum.digest("hex");
    } finally { await output.close(); }
  } finally { await input.close(); }
}

// The caller exclusively created this folder. A replacement at the same path never belongs to this operation.
async function withPrivateFolder<T>(folder: string, work: () => Promise<T>) {
  const initial = await lstat(folder, { bigint: true });
  try {
    return await work();
  } catch (error) {
    const current = await lstat(folder, { bigint: true }).catch(() => undefined);
    if (current?.isDirectory() && current.dev === initial.dev && current.ino === initial.ino)
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Copies a project to a folder the editor chose. Until it ends, the project's files stay as they are (`projectBusy`). */
export function backUpProject(ctx: Ctx, id: string, selected: string, includeExport: boolean, progress: BackupProgress, signal: AbortSignal) {
  return ctx.track(copyProject(ctx, id, selected, includeExport, progress, signal), id, "backup");
}

async function copyProject(ctx: Ctx, id: string, selected: string, includeExport: boolean, progress: BackupProgress, signal: AbortSignal) {
  const parent = await chosenFolder(ctx, selected);
  const { name, contents, serialized, revision, video, details } = await plan(ctx, id);
  if (includeExport && !video) throw conflict("missing_export", "The final export is unavailable. Export the current cut or leave the video out of this backup.");
  progress.total = details.projectBytes + details.mediaBytes + (includeExport ? details.exportBytes : 0);
  await assertDiskSpace(parent, progress.total, "back up this project", ctx.options.env);
  signal.throwIfAborted();
  const folder = await mkdtemp(join(parent, title(name) + " — Backup "));
  return withPrivateFolder(folder, async () => {
    const hashes: string[] = [];
    for (const file of contents) {
      hashes.push(await copy(file.file, folder, "Files/" + file.name, file.size, progress, signal));
    }
    if (includeExport && video) await copy(video.file, folder, "Export/" + video.name, video.size, progress, signal);
    await checkFiles(includeExport && video ? [...contents, video] : contents).catch(() => { throw changed(); });
    if (ctx.db.transaction(() => projectRevision(projectRows(ctx, id, "backup")))() !== revision) throw changed();
    signal.throwIfAborted();
    // A backup becomes readable only after every file has arrived. A torn or truncated index fails its checksum.
    const body = indexBody(hashes, serialized);
    const index = digest(body) + "\n" + body;
    await writeFile(inside(folder, indexName), index, { flag: "wx", mode: 0o600, flush: true, signal });
    progress.copied += Buffer.byteLength(index);
    progress.total = progress.copied;
    return { folder, bytes: progress.copied };
  });
}

// A Mac writes the accents in a name its own way on some drives, such as an exFAT one, whatever the index says. Windows
// and Linux find a file only by the letters written.
async function savedFile(folder: string, name: string) {
  for (const spelled of [name, name.normalize("NFC"), name.normalize("NFD")]) {
    const path = inside(folder, "Files/" + spelled);
    if (await lstat(path).catch(() => undefined)) return path;
  }
  return inside(folder, "Files/" + name);
}

async function readIndex(folder: string) {
  const file = await open(inside(folder, indexName), openFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 66 || info.size > maxIndex) throw unreadable();
    // Bound the read even if the file grows after stat.
    const bytes = Buffer.allocUnsafe(info.size);
    for (let at = 0; at < bytes.length;) {
      const { bytesRead } = await file.read(bytes, at, bytes.length - at, at);
      if (!bytesRead) throw unreadable();
      at += bytesRead;
    }
    const json = bytes.subarray(65);
    if (bytes[64] !== 10 || digest(json) !== bytes.toString("ascii", 0, 64)) throw unreadable();
    const { hashes, manifest } = Index.parse(JSON.parse(json.toString("utf8")));
    if (manifest.sourceRoot !== "scarlet-library" || hashes.length !== manifest.files.length) throw unreadable();
    return { manifest, hashes, size: info.size };
  } finally { await file.close(); }
}

// Checksums detect damage, not trust. Validate documents and ownership independently of the index.
function validateRecords(ctx: Ctx, m: Manifest) {
  const files = validateProjectFiles(m);
  const project = m.rows.projects?.[0];
  if (!project || project.id !== m.project || typeof project.name !== "string") throw unreadable();
  for (const [key, name] of Object.entries(m.external)) {
    if (basename(relativeFile(name)) !== name || key !== "linked/" + name) throw unreadable();
  }
  const versions = new Set(m.rows.timeline_versions?.map(row => row.version));
  if (project.head !== null && !versions.has(project.head)) throw unreadable();
  const branches = m.rows.cut_branches ?? [];
  if (!branches.some(row => row.name === project.branch && row.head === project.head) ||
      branches.some(row => row.head !== null && !versions.has(row.head))) throw unreadable();
  for (const row of m.rows.timeline_versions ?? []) {
    const timeline = Timeline.parse(JSON.parse(String(row.json)));
    validateBackupAssets(timeline, files);
    if (timeline.projectId !== m.project || timeline.version !== row.version || timeline.parent !== row.parent) throw unreadable();
  }
  for (const row of m.rows.media ?? []) {
    const asset = MediaAsset.parse(JSON.parse(String(row.json)));
    if (asset.id !== row.id) throw unreadable();
    if (asset.storage === "linked" && !Object.hasOwn(m.external, asset.path)) throw unreadable();
    relativeFile(asset.path);
  }
  for (const row of m.rows.task_events ?? []) {
    const event = TaskEvent.parse(JSON.parse(String(row.json)));
    if (event.id !== row.id || event.taskId !== row.task_id || event.at !== row.at) throw unreadable();
  }
  for (const table of ["transcripts", "notes", "changes", "activity"] as const) {
    for (const row of m.rows[table] ?? []) {
      const item = ctx.repos[table].parse(String(row.json));
      if (item.id !== row.id || item.projectId !== m.project || ("state" in item && item.state !== row.state)) throw unreadable();
      if (table === "transcripts" && (!("mediaId" in item) || item.mediaId !== row.media_id)) throw unreadable();
    }
  }
}

export async function restoreProjectBackup(ctx: Ctx, selected: string, progress: BackupProgress, signal: AbortSignal) {
  const folder = await chosenFolder(ctx, selected);
  try {
    const { manifest, hashes, size } = await readIndex(folder);
    signal.throwIfAborted();
    migrateBackupV1(ctx.db, manifest);
    validateRecords(ctx, manifest);
    const names = importNames(ctx, manifest, "copy");
    const id = Id.parse(names[manifest.project]);
    const project = manifest.rows.projects![0]!;
    project.name = String(project.name) + " (restored)";
    project.archived = 0;
    // Historical token charges stay with the original. A second copy must never inflate Usage.
    manifest.rows.task_usage = [];
    const root = checkedProjectDir(ctx, id);
    progress.total = manifest.files.reduce((n, f) => n + f.size, size);
    if (!Number.isSafeInteger(progress.total)) throw unreadable();
    await assertDiskSpace(ctx.paths.root, progress.total + 2 * size + IMPORT_RESERVE_BYTES, "open this backup", ctx.options.env);
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    checkedProjectDir(ctx, id);
    await mkdir(root, { mode: 0o700 });
    const restored = await withPrivateFolder(root, async () => {
      await writeFile(join(root, OPENING), String(process.pid), { flag: "wx", mode: 0o600, flush: true });
      for (const [index, file] of manifest.files.entries()) {
        const path = await savedFile(folder, file.name);
        const target = projectFile(mappedTokens(file.name, names));
        if (await copy(path, root, target, file.size, progress, signal) !== hashes[index]) throw unreadable();
      }
      signal.throwIfAborted();
      // The cleanup never takes a folder without it. On Windows a scanner can hold it for a moment.
      await rm(join(root, OPENING), { recursive: true, maxRetries: 5, retryDelay: 50 });
      // The private folder is invisible to the library until all checks and inserts commit together.
      return ctx.db.transaction(() => {
        if (installRows(ctx, manifest, names) !== id) throw unreadable();
        ctx.paths.ensureProject(id);
        const installed = ctx.repos.projects.get(id);
        if (!installed) throw unreadable();
        if (installed.styleGuide?.file) projectFile(installed.styleGuide.file);
        return installed;
      }, "immediate")();
    });
    progress.copied = progress.total;
    ctx.bus.publish({ type: "project.updated", projectId: id, project: restored });
    return { projectId: id, name: restored.name };
  } catch (error) {
    if (isOutOfDiskError(error) || signal.aborted) throw error;
    throw unreadable();
  }
}
