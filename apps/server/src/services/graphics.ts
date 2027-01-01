/**
 * Motion graphics: pages Scarlet draws into movies with alpha, the files an editor attaches to a message, and a
 * project's style guide.
 *
 * A graphic's page and every file it links to are kept in one folder of the project (`graphics/<id>/index.html`), so
 * any later request, by any model, can read and revise it.
 */
import { EventEmitter, once } from "node:events";
import { statfsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fileInDirectoryAsync,
  findChrome,
  graphicCoverage,
  graphicFileStamp,
  graphicSampleFrames,
  graphicOver,
  hashFile,
  isUnreadableTiff,
  readCaptureMeta,
  readMediaMeta,
  removeTemporary,
  renameWithRetry,
  resolveMediaFileAsync,
  renderGraphic,
  renderPdfDocument,
  renderTimelineFrame,
  screenFrameSize,
  type DrawingRoom,
  type GraphicCoverage,
  type GraphicHold,
  type GraphicImageSample,
  type GraphicLegibilitySample,
  type ScarletCaptureMeta,
  type ScarletMediaMeta,
} from "@scarlet/render";
import {
  decodeHtmlEntities,
  extractGraphicSlots,
  graphicEdgeMoves,
  instantiateGraphicTemplate,
  phoneText,
  readOnAPhone,
  readsItsLength,
  restoreGraphicTemplate,
  styleGuideDesign,
  type GraphicRenderPending,
  type GraphicRenderRequest,
  type GraphicRenderResponse,
  type SaveStyleGuideRequest,
  type StyleGuideGraphic,
  type StyleGuideRecord,
  type TaskAttachment,
  type TaskAttempt,
  type User,
} from "@scarlet/shared";
import { applyOps, newId, OpError, TimelineOp, type MediaAsset, type Project, type StyleGuide } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { openZip } from "../zip.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { clip, humanDuration, logId } from "../logText.js";
import { errorMessage, round2 } from "../util.js";
import { assertDiskSpace, isOutOfDiskError, outOfDiskError } from "./diskSpace.js";
import { editorFirst } from "./editorFirst.js";
import { ingestMedia } from "./ingest.js";
import { nameEnding, safeFileName, shortFileName } from "./fileName.js";
import { availableMemory, effectiveRenderLimits, recentCpuBusy } from "./machine.js";
import { pictureLane } from "./pictureWork.js";
import { previewPictures } from "./previewPictures.js";
import { drawsWithScarlet } from "./renderKeys.js";
import { cachedScreenTextAt, screenTextReady, type ScreenTextSpan } from "./screenText.js";
import { cutLineNotes, heldParts, lineReader } from "./cutLines.js";
import { offMarkNotes, restingMarks } from "./offMarks.js";
import { framesText, smallWords, textTall } from "./stillText.js";
import { relieveDiskSpaceIfLow } from "./storage.js";
import { prepareGraphicMovie } from "./graphicStorage.js";
import { localText, portableText } from "./styleFolder.js";
import { resolveTimeline } from "./timeline.js";

/** An attachment is a file dropped or pasted into chat: an image, sound, clip, font, or document. */
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
/** The files a page links to that come with it in one request (large enough for 8K lossless PNG web captures). */
const MAX_ASSET_BYTES = 256 * 1024 * 1024;
const MAX_ASSETS = 64;
const SAFE_ID = /^[a-zA-Z0-9_-]+$/;

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/** A file name kept as the editor gave it, minus anything that could leave its folder or hide it, or that Windows can't
 * hold: a device's name, or a dot or a space at the end. */
export function attachmentName(name: string): string {
  const given = safeFileName(basename(name.replace(/\\/g, "/")), "_").replace(/^\.+/, "").trim().replace(/[. ]+$/, "");
  // A long one is cut before its ending, and the cut can leave a dot or a space at the end too.
  const base = shortFileName(given, 200 - nameEnding(given).length).replace(/[. ]+$/, "");
  return base.replace(/^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?= *(?:\.|$))/i, "$&_") || "attachment";
}

/** Store a file the editor attached to a message under the project's folder. */
export async function saveAttachment(ctx: Ctx, projectId: string, name: string, data: AsyncIterable<Uint8Array>, mime?: string, signal?: AbortSignal): Promise<TaskAttachment> {
  const id = newId("att");
  const folder = join(ctx.paths.attachments(projectId), id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, attachmentName(name));
  let size = 0;
  try {
    async function* counted() {
      for await (const chunk of data) {
        size += chunk.byteLength;
        if (size > MAX_ATTACHMENT_BYTES) throw new HttpError(413, "attachment_too_large", `An attachment can be up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Add footage to the project as media instead.`);
        yield chunk;
      }
    }
    await writeFile(file, counted(), { flag: "wx", mode: 0o600, signal });
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  return { id, name: basename(file), size, ...(mime && mime !== "application/octet-stream" && { mime: mime.slice(0, 200) }) };
}

/** An attachment of this project and where it is, or null. */
export async function findAttachment(ctx: Ctx, projectId: string, id: string): Promise<{ attachment: TaskAttachment; path: string } | null> {
  if (!SAFE_ID.test(id)) return null;
  const folder = join(ctx.paths.attachments(projectId), id);
  const names = await readdir(folder).catch(() => [] as string[]);
  const name = names.find(n => !n.startsWith("."));
  if (!name) return null;
  const path = join(folder, name);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  return { attachment: { id, name, size: info.size, ...(mimeFor(name) && { mime: mimeFor(name) }) }, path };
}

/** The attachments a request names, as they are stored: each must be a file attached in this project. */
export async function checkAttachments(ctx: Ctx, projectId: string, attachments: TaskAttachment[] | undefined): Promise<TaskAttachment[] | undefined> {
  if (!attachments?.length) return undefined;
  const found = await Promise.all(attachments.map(a => findAttachment(ctx, projectId, a.id)));
  const missing = attachments.filter((_, i) => !found[i]);
  if (missing.length) throw badRequest("unknown_attachment", `${missing.map(a => quote(a.name)).join(", ")} ${missing.length === 1 ? "isn't a file" : "aren't files"} attached in this project. Attach ${missing.length === 1 ? "it" : "them"} again.`);
  return found.map((f, i) => ({ ...f!.attachment, ...(attachments[i]!.mime && { mime: attachments[i]!.mime }) }));
}

const WORD_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MIME: Record<string, string> = {
  ".docx": WORD_MIME,
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".json": "application/json", ".yaml": "text/yaml", ".yml": "text/yaml", ".toml": "text/plain", ".xml": "text/xml", ".csv": "text/csv",
  ".srt": "text/plain", ".vtt": "text/vtt", ".ass": "text/plain", ".ssa": "text/plain", ".lrc": "text/plain",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".heic": "image/heic", ".heif": "image/heif", ".avif": "image/avif", ".bmp": "image/bmp",
  ".tif": "image/tiff", ".tiff": "image/tiff", ".ico": "image/x-icon",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".oga": "audio/ogg",
  ".flac": "audio/flac", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".opus": "audio/opus", ".caf": "audio/x-caf", ".wma": "audio/x-ms-wma", ".weba": "audio/webm",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".m4v": "video/x-m4v",
  ".avi": "video/x-msvideo", ".mts": "video/mp2t", ".mxf": "application/mxf",
  ".cube": "text/plain", ".3dl": "text/plain",
};
export const mimeFor = (name: string): string | undefined => MIME[extname(name).toLowerCase()];

// ---------------------------------------------------------------------------
// Style guide
// ---------------------------------------------------------------------------

/** Save the project's one style guide, replacing any before it. A file is copied out of its attachment, so it outlives it. */
export async function saveStyleGuide(ctx: Ctx, projectId: string, body: SaveStyleGuideRequest, user: User | null): Promise<StyleGuide> {
  const folder = ctx.paths.styleGuides(projectId);
  let file: string | undefined;
  if (body.attachmentId) {
    const found = await findAttachment(ctx, projectId, body.attachmentId);
    if (!found) throw badRequest("unknown_attachment", "That attachment isn't in this project. Ask the editor to attach the guide again.");
    const staging = `${folder}.${randomUUID()}`;
    try {
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await cp(found.path, join(staging, found.attachment.name));
      await swapInFolder(staging, folder, line => ctx.log(`[graphics] style guide of ${logId(projectId)}: ${line}`));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    file = relative(ctx.paths.project(projectId), join(folder, found.attachment.name)).split(sep).join("/");
  } else await rm(folder, { recursive: true, force: true });
  const guide: StyleGuide = { name: body.name, ...(body.text?.trim() && { text: body.text }), ...(file && { file }), savedAt: now() };
  ctx.repos.projects.saveStyleGuide(projectId, guide);
  const project = ctx.repos.projects.get(projectId);
  if (project) ctx.bus.publish({ type: "project.updated", projectId, project });
  logActivity(ctx, { projectId, actor: actorFor(user), type: "project.style_guide", summary: `The style guide is now ${quote(guide.name)}`, data: { name: guide.name } });
  return guide;
}

export async function removeStyleGuide(ctx: Ctx, projectId: string, user: User | null) {
  await rm(ctx.paths.styleGuides(projectId), { recursive: true, force: true });
  ctx.repos.projects.saveStyleGuide(projectId, undefined);
  const project = ctx.repos.projects.get(projectId);
  if (project) ctx.bus.publish({ type: "project.updated", projectId, project });
  logActivity(ctx, { projectId, actor: actorFor(user), type: "project.style_guide", summary: "The style guide was removed" });
}

/**
 * Put a folder made beside `folder` in its place. The folder there before is moved aside first and put back if the new
 * one can't go in, so `folder` is never left missing while the database points at it. The one aside is then removed.
 */
export async function swapInFolder(staging: string, folder: string, log?: (line: string) => void) {
  const aside = `${folder}.old-${randomUUID()}`;
  const hadOld = await renameWithRetry(folder, aside).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  try {
    await renameWithRetry(staging, folder);
  } catch (error) {
    log?.(`the new ${basename(folder)} folder couldn’t go in${hadOld ? ", the old one is put back" : ""}: ${clip(errorMessage(error))}`);
    if (hadOld) {
      await renameWithRetry(aside, folder).catch((undo: unknown) => {
        // The database points at a folder that is now missing: the old one is kept aside, not removed.
        log?.(`the old ${basename(folder)} folder couldn’t be put back and is left at ${basename(aside)}: ${clip(errorMessage(undo))}`);
      });
    }
    throw error;
  }
  if (hadOld) await rm(aside, { recursive: true, force: true }).catch(() => undefined);
}

/** Where the guide's file is, when it is a file. */
export function styleGuidePath(ctx: Ctx, projectId: string, guide: StyleGuide | undefined): string | undefined {
  if (!guide?.file) return undefined;
  const path = resolve(ctx.paths.project(projectId), guide.file);
  return inside(ctx.paths.project(projectId), path) ? path : undefined;
}

// ---------------------------------------------------------------------------
// Pages and the files they link to
// ---------------------------------------------------------------------------

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

/** A relative path a page links to, checked so it stays in the page's folder. */
export function assetPath(name: string): string {
  const parts = name.replace(/\\/g, "/").split("/").filter(p => p && p !== ".");
  if (!parts.length || parts.some(p => p === ".." || p.startsWith(".") || /[\u0000-\u001f:]/.test(p)) || name.startsWith("/")) {
    throw badRequest("bad_asset", `${quote(name)} isn't a path inside the graphic's folder. Link files by a path relative to the page.`);
  }
  if (parts.join("/") === "index.html") throw badRequest("bad_asset", "index.html is the page itself.");
  return parts.join("/");
}

/** A link in a page: a quoted attribute or `url()` up to its closing quote (spaces and all), or an unquoted one. */
const LINKS = /(\b(?:src|href)\s*=\s*|url\(\s*)(?:"([^"]*)"|'([^']*)'|([^"')\s>]+))/gi;

/** The files a link can mean, when it names one by absolute path or file URL. A file URL is decoded by its parser. */
function linkedFiles(link: string): string[] {
  try {
    if (/^file:/i.test(link)) return [resolve(fileURLToPath(link))];
  } catch { return []; }
  if (!isAbsolute(link) || link.startsWith("//")) return [];
  // The page reads a plain path as a URL, so `%20` is a space. A path with a literal `%` (`100%.png`) is the file as written.
  try { return [resolve(decodeURIComponent(link)), resolve(link)]; } catch { return [resolve(link)]; }
}

/**
 * Bring the files of this library that a page links to by absolute path or file URL (an attachment, a style guide's
 * font, another graphic's picture) into its folder, and link them there. A graphic keeps working when the attachment
 * or the project it came from is gone.
 */
export async function adoptLinkedFiles(html: string, folder: string, roots: string[], copies = new Map<string, string>()): Promise<string> {
  for (const match of html.matchAll(LINKS)) {
    const link = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!link || copies.has(link)) continue;
    // The page reads a link as HTML, so `&#39;` is an apostrophe. A name with a literal `&amp;` is the file as written.
    const decoded = decodeHtmlEntities(link);
    let verified: string | undefined;
    // Only a path inside one of the folders is looked up: on Windows, asking about a file on a server signs in to it.
    for (const file of new Set([decoded, link].flatMap(linkedFiles))) for (const root of roots) {
      if (!verified && inside(root, file)) verified = await fileInDirectoryAsync(root, relative(root, file));
    }
    // A style from a linked computer, or made before the library moved, links its own files where they were then.
    const styles = roots.find(root => basename(root) === "style-guides");
    if (!verified && styles) for (const file of new Set([decoded, link].flatMap(path => linkedFiles(localText(styles)(portableText(styles)(path)))))) {
      if (!verified && inside(styles, file)) verified = await fileInDirectoryAsync(styles, relative(styles, file));
    }
    if (!verified) continue;
    const name = `${createHash("sha256").update(verified).digest("hex").slice(0, 8)}-${basename(verified)}`;
    await mkdir(join(folder, "linked"), { recursive: true });
    await cp(verified, join(folder, "linked", name));
    // An apostrophe or a bracket would end the link early in single quotes or an unquoted `url()`.
    const copy = `linked/${encodeURIComponent(name).replace(/['()]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`;
    copies.set(link, copy).set(decoded, copy);
  }
  if (!copies.size) return html;
  return html.replace(LINKS, (all, lead: string, double?: string, single?: string, bare?: string) => {
    const copy = copies.get((double ?? single ?? bare ?? "").trim());
    if (!copy) return all;
    return lead + (double !== undefined ? `"${copy}"` : single !== undefined ? `'${copy}'` : copy);
  });
}

/** Copy a folder's files, except its page, into another. */
async function copyFiles(from: string, to: string) {
  const entries = await readdir(from, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === "index.html" || entry.name.startsWith(".")) continue;
    await cp(join(from, entry.name), join(to, entry.name), { recursive: true });
  }
}

/**
 * Convert the pictures in a page's folder that Chrome can't read, an iPhone's photos and TIFF scans, to PNG. Each keeps
 * the name the page links, since Chrome goes by the bytes. One that can't be read here either stays as it is, and
 * drawing the page reports it.
 */
export async function convertUnreadablePictures(ctx: Ctx, folder: string, signal?: AbortSignal) {
  for (const name of await listFiles(folder)) {
    if (!/\.(?:heic|heif|tiff?)$/i.test(name)) continue;
    const file = join(folder, name);
    const bytes = await readFile(file);
    // A revision's pictures come from the graphic it revises, converted already.
    if (bytes.subarray(1, 4).toString("latin1") === "PNG") continue;
    if (await isUnreadableTiff(file)) continue;
    const png = await ctx.render.extractFrame(file, 0, { native: true, format: "png", still: true, signal }).catch(() => undefined);
    signal?.throwIfAborted();
    if (!png) continue;
    // A copy of a read-only photo can be replaced, but not written over.
    await rm(file);
    await writeFile(file, png);
  }
}

async function writeAssets(folder: string, assets: Map<string, Buffer>) {
  if (assets.size > MAX_ASSETS) throw badRequest("too_many_assets", `A graphic can bring up to ${MAX_ASSETS} files.`);
  let total = 0;
  for (const [name, data] of assets) {
    total += data.length;
    if (total > MAX_ASSET_BYTES) throw new HttpError(413, "assets_too_large", "The graphic's files are too large together.");
    const path = join(folder, assetPath(name));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
}

// ---------------------------------------------------------------------------
// Rendering a graphic
// ---------------------------------------------------------------------------

const chrome = (ctx: Ctx) => findChrome(undefined, ctx.options.env ?? process.env);

/** A graphic Scarlet drew in this project, and its page. */
export function graphicMedia(ctx: Ctx, projectId: string, mediaId: string): { media: MediaAsset; page: string } {
  const media = ctx.repos.projects.getMedia(mediaId);
  if (!media || media.projectId !== projectId) throw notFound(`media ${mediaId}`);
  if (!media.graphic) throw badRequest("not_a_drawn_graphic", `${quote(media.name)} wasn't drawn by Scarlet from a page, so it has none to revise.`);
  const page = resolve(ctx.paths.project(projectId), media.graphic.source);
  if (!inside(ctx.paths.project(projectId), page)) throw notFound("graphic page");
  return { media, page };
}

function defaultCheckTimes(duration: number, fps: number, extra: number[] = []) {
  const times = [0.15, 0.5, 0.85].map(f => duration * f).concat(extra);
  const frames = new Set(times.map(t => Math.round(t * fps)));
  return [...frames].sort((a, b) => a - b).map(n => n / fps);
}

/** Compare each end with the nearby settled beat, since a different beat may fill much more of the frame. */
function overlayFadesAt(edge: GraphicCoverage | undefined, settled: GraphicCoverage | undefined, samples: GraphicCoverage[]) {
  if (!edge) return false;
  const others = samples.filter(c => Math.abs(c.time - edge.time) > 1e-3);
  if (!edge.box) return others.some(c => c.box !== null);
  const ref = settled ?? others.sort((a, b) => Math.abs(a.time - edge.time) - Math.abs(b.time - edge.time))[0];
  if (!ref) return false;
  // A translucent backdrop can fade independently while a solid card stays on screen throughout.
  const solid = ref.opaqueShare ?? 0;
  if (solid >= 0.005) return (edge.opaqueShare ?? 0) < solid * 0.45;
  const visible = (c: GraphicCoverage) =>
    c.alphaShare ?? c.opaqueShare ?? (c.box ? (c.box.right - c.box.left) * (c.box.bottom - c.box.top) : 0);
  const level = visible(ref);
  return level > 0.002 && visible(edge) < level * 0.55;
}

type Still = { start: number; end: number };
const stillAt = (t: number, holds: readonly Still[]) => holds.findIndex(h => t > h.start - 1e-3 && t < h.end - 1e-3);

/** A still stretch shorter than this passes by, and past this many of a graphic's longest the rest are left unmeasured. */
const LEAST_STILL = 0.3, MOST_STILLS = 8;

/** The middle of each still stretch of a graphic that no moment in `seen` is in, so all it shows is measured. */
export function stillMoments(holds: readonly Still[] | undefined, seen: readonly number[]): number[] {
  const known = new Set(seen.map(t => stillAt(t, holds ?? [])));
  return (holds ?? []).filter((h, i) => h.end - h.start >= LEAST_STILL && !known.has(i)).sort((a, b) => b.end - b.start - (a.end - a.start))
    .slice(0, MOST_STILLS).map(h => (h.start + h.end) / 2);
}

/**
 * Where a partial graphic sits once it is all there, its shadow and glow left out: all that it fills while it is still.
 * A card that swaps its picture for a taller one is as tall as the taller: a shot placed one by its first picture, and
 * the second ran off the top of the video (2026-12-15). One that never rests is where the most of it is solid.
 */
export function settledBox(samples: readonly GraphicCoverage[], holds: readonly Still[] = []): [number, number, number, number] | undefined {
  const solid = (c: GraphicCoverage) => c.opaqueShare ?? 0;
  const most = samples.reduce<GraphicCoverage | undefined>((best, c) => c.box && (!best || solid(c) > solid(best)) ? c : best, undefined);
  if (!most) return undefined;
  const still = samples.filter(c => c.box && stillAt(c.time, holds) >= 0 && (c.opaqueBox || !most.opaqueBox));
  // What is larger than any still picture of it is a state it never holds, not its way in.
  const boxes = [...still, ...(solid(most) > Math.max(0, ...still.map(solid)) * 1.02 || !still.length ? [most] : [])].map(c => (c.opaqueBox ?? c.box)!);
  return [Math.min(...boxes.map(b => b.left)), Math.min(...boxes.map(b => b.top)), Math.max(...boxes.map(b => b.right)), Math.max(...boxes.map(b => b.bottom))];
}

/** A long hold can put all three regular samples after the entrance and before the return.
 * Check the moving picture too, and report edges that miss the move without retiming the edit. */
function checkGraphicTiming(start: number, duration: number, fps: number, { entry, exit }: ReturnType<typeof graphicEdgeMoves>, notices: string[]) {
  const end = start + duration;
  const frame = 1 / fps;
  if (entry && start > entry.start + frame) {
    notices.push(`The graphic starts at ${start.toFixed(3)} s. The camera starts moving at ${entry.start.toFixed(3)} s and settles at ${entry.end.toFixed(3)} s. Check the entrance over the move.`);
  }
  if (exit && end < exit.end - frame) {
    notices.push(`The graphic ends at ${end.toFixed(3)} s. The camera moves from ${exit.start.toFixed(3)} to ${exit.end.toFixed(3)} s. Check the exit over the move.`);
  }
  const times: number[] = [];
  for (const move of [entry, exit]) {
    if (!move) continue;
    const from = Math.max(start, move.start), to = Math.min(end, move.end);
    if (to - from > frame) times.push((from + to) / 2 - start);
  }
  return times;
}

export interface GraphicInput {
  previewOnly?: boolean;
  /** The run that asked for it. */
  taskId?: string;
  options: GraphicRenderRequest;
  html?: string;
  assets: Map<string, Buffer>;
}

/** Minimum free space required on the library drive before launching Chrome + ProRes graphic encoding. */
const GRAPHIC_MIN_FREE_BYTES = 256 * 1024 * 1024;

/** Each job already uses parallel browsers and encoders. Admit a second
 * only on a large, idle machine. Never interrupt a render when pressure rises. */
function graphicSlots(ctx: Ctx) {
  const gb = 1024 ** 3;
  if (ctx.shutdown.aborted) return 1;
  const limits = effectiveRenderLimits(ctx.settings());
  if (limits.concurrency - ctx.renders.activeCount() < 2 || limits.lowMemory || availableParallelism() < 12 ||
      (availableMemory() ?? 0) < 12 * gb || (recentCpuBusy() ?? 100) >= 75 || editorFirst.editorActive()) return 1;
  try {
    const disk = statfsSync(ctx.paths.tmp);
    return disk.bavail * disk.bsize >= 20 * gb ? 2 : 1;
  } catch { return 1; }
}

export class GraphicLane {
  private active = 0;
  get running() { return this.active; }
  constructor(private readonly capacity: () => number = () => 1) {}

  private readonly waiting: Array<{ token?: symbol; start(): void }> = [];

  /** 1-based queue position for a waiting token, or 0 if active/not queued. */
  queuePosition(token: symbol): number {
    const idx = this.waiting.findIndex(entry => entry.token === token);
    return idx >= 0 ? idx + 1 : 0;
  }

  async run<T>(signal: AbortSignal, job: () => Promise<T>, opts?: { token?: symbol; onStart?: () => void }): Promise<T> {
    if (this.waiting.length || (this.active > 0 && this.active >= this.capacity())) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const entry = {
          token: opts?.token,
          start: () => {
            signal.removeEventListener("abort", cancel);
            resolve();
          },
        };
        const cancel = () => {
          const idx = this.waiting.indexOf(entry);
          if (idx >= 0) this.waiting.splice(idx, 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", cancel, { once: true });
        this.waiting.push(entry);
      });
    } else {
      this.active++;
    }
    try {
      signal.throwIfAborted();
      opts?.onStart?.();
      return await job();
    } finally {
      this.active--;
      const capacity = this.waiting.length ? this.capacity() : 1;
      while (this.waiting.length && this.active < capacity) {
        this.active++;
        this.waiting.shift()!.start();
      }
    }
  }
}

/** Cores a graphic may use for each render at once the editor allows: two browsers' worth. */
const GRAPHIC_CORES = 6;

/**
 * What a graphic may take of the computer beside the editor and everything else: a quarter of the memory that is usable
 * without swapping, or none when that is short, and every core, or half of them while the editor plays or scrubs.
 */
export function graphicRoom(ctx: Ctx, host: { cores?: number; memory?: number; available?: number; editorActive?: boolean } = {}): DrawingRoom {
  const { cores = availableParallelism(), memory, available = availableMemory(), editorActive = editorFirst.editorActive() } = host;
  const settings = ctx.settings(), { concurrencyChosen, concurrency } = settings.render;
  // Workers consult this again between frames, so a running graphic can
  // give up browsers when another starts or the editor starts playing.
  const sharing = Math.max(1, graphicLane(ctx).running);
  return {
    cores: Math.min(editorActive ? cores / 2 : cores, concurrencyChosen ? concurrency * GRAPHIC_CORES : Infinity) / sharing,
    ...(available !== undefined && { memory: effectiveRenderLimits(settings, { cores, memory, available }).lowMemory ? 0 : available / (4 * sharing) }),
  };
}

const graphicLanes = new WeakMap<Ctx, GraphicLane>();
function graphicLane(ctx: Ctx): GraphicLane {
  let lane = graphicLanes.get(ctx);
  if (!lane) {
    lane = new GraphicLane(() => graphicSlots(ctx));
    graphicLanes.set(ctx, lane);
  }
  return lane;
}

// The drawing lane can admit two jobs. If both ask for the same output, check the library again
// after the first finishes. Each caller keeps its own cancellation, permissions and placement checks.
const drawingNow = new Map<string, EventEmitter>();
async function claimDrawing(key: string, signal: AbortSignal) {
  while (drawingNow.has(key)) await once(drawingNow.get(key)!, "done", { signal });
  signal.throwIfAborted();
  const drawing = new EventEmitter();
  drawingNow.set(key, drawing);
  return () => {
    drawingNow.delete(key);
    drawing.emit("done");
  };
}

/** Resolve a saved library style guide and one of its HTML graphics by id or case-insensitive name. */
function resolveStyleGuideHtmlGraphic(
  ctx: Ctx,
  styleGuideRef: string,
  graphicRef: string,
): { guide: StyleGuideRecord; graphic: StyleGuideGraphic } {
  const trimmedGuide = styleGuideRef.trim();
  const slug = trimmedGuide.replace(/^@+/, "");
  const guide = ctx.repos.styleGuides.get(trimmedGuide)
    ?? ctx.repos.styleGuides.select("LOWER(name) = LOWER(?)", [slug])[0];
  if (!guide) throw notFound(`style guide ${quote(styleGuideRef)}`);
  const graphic = styleGuideDesign(guide, graphicRef);
  if (!graphic) {
    const known = guide.graphics.map(g => `${g.id} ("${g.name}")`).join(", ");
    throw notFound(`graphic ${quote(graphicRef)} in @${guide.name}${known ? ` (available: ${known})` : ""}`);
  }
  if (!graphic.html?.trim()) {
    throw badRequest(
      "asset_graphic",
      `"${graphic.name}" in @${guide.name} is a file asset, not an HTML graphic template. Import it with style_guide_media_import(styleGuideId="${guide.id}", graphicId="${graphic.id}").`,
    );
  }
  return { guide, graphic };
}

/** Include the animation clock and display scale used for text warnings. Timeline checks run again on reuse. */
async function computeGraphicRenderHash(folder: string, html: string, params: {
  width: number; height: number; scale: number; fps: number; duration: number; outputScale: number; sourcePictures: string[];
  design?: PreparedProjectGraphic["design"]; animationSeconds?: number; hold?: GraphicHold; shownAt?: number; name: string; canvas: number[];
}, signal: AbortSignal) {
  const hash = createHash("sha256");
  hash.update("scarlet-graphic-v10");
  hash.update(JSON.stringify(params));
  hash.update(createHash("sha256").update(html).digest());
  const files = (await listFiles(folder)).filter(f => f !== "index.html").sort();
  for (const rel of files) {
    const file = await fileInDirectoryAsync(folder, rel);
    if (!file) throw badRequest("bad_asset", `Cannot read ${quote(rel)} in the graphic's folder.`);
    hash.update(JSON.stringify([rel, await hashFile(file, undefined, signal)]));
  }
  return hash.digest("hex");
}

/** Check the actual movie, including a packed one restored since import. Only rehash if the file changed. */
async function matchesGraphic(file: string, media: MediaAsset, signal: AbortSignal) {
  const info = graphicFileStamp(file, media, await stat(file));
  if (!info?.isFile() || !info.size || !media.hash) return false;
  const stamp = media.fingerprintStamp;
  if (stamp && stamp.size === info.size && stamp.mtimeMs === info.mtimeMs && stamp.ctimeMs === info.ctimeMs) return true;
  return await hashFile(file, undefined, signal) === media.hash;
}

const CAPTURE_SLOT_RE = /^(?:image|picture|screenshot|capture|photo|still)(\d*)$/i;

/** Keep the source pictures separate from logos, icons and textures in the same design. */
function captureFields(fields: NonNullable<GraphicRenderRequest["fields"]>, applied: string[], notices: string[]) {
  const slots = new Set(applied);
  const pictures: string[] = [];
  for (const key of slots) {
    const suffix = CAPTURE_SLOT_RE.exec(key)?.[1];
    const value = fields[key];
    if (suffix === undefined || typeof value !== "string" || !value) continue;
    pictures.push(value);
    // The credit may already be in the picture. Report disabled treatments without inventing attribution.
    const source = "source" + suffix, highlight = "highlight" + suffix;
    if (slots.has(source) && slots.has(highlight) && !String(fields[source]).trim() && !String(fields[highlight]).trim()) {
      notices.push(`The ${key} field has both its source label and highlights turned off. Check attribution and any passage being read against the saved design.`);
    }
  }
  return pictures;
}

/** Capture-slot paths written directly into a custom or adapted template page (e.g. `<a hidden id="f-image" href="866.png">`). */
function htmlCaptureSlots(html: string): string[] {
  const out: string[] = [];
  for (const tag of html.matchAll(/<a\b[^>]*>/gi)) {
    const s = tag[0];
    const id = /\bid\s*=\s*(?:"f-([^"]+)"|'f-([^']+)'|f-([^\s>]+))/i.exec(s);
    const slot = id?.[1] ?? id?.[2] ?? id?.[3];
    if (!slot || !CAPTURE_SLOT_RE.test(slot)) continue;
    const href = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(s);
    const value = decodeHtmlEntities(href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim();
    if (value && !value.includes("{{")) out.push(value);
  }
  return out;
}

/** A style sheet's innermost rules, in one pass over it. */
function cssRules(css: string): Array<{ selectors: string; body: string }> {
  const rules: Array<{ selectors: string; body: string }> = [];
  let from = 0, open = -1;
  for (const { 0: brace, index } of css.matchAll(/[{}]/g)) {
    if (brace === "{") { if (open >= 0) from = open + 1; open = index; continue; }
    if (open >= 0) rules.push({ selectors: css.slice(from, open), body: css.slice(open + 1, index) });
    open = -1;
    from = index + 1;
  }
  return rules;
}

/**
 * The size a hand-written page sets out for itself: pixel width and height on its `html` or `body`, in the video's shape.
 * A page written at 1920×1080 for a 4K video, sent without `width` and `height`, was laid out on 3840×2160 and drew in
 * the top left quarter; the run saw it in the pictures and drew both of its pages again (2026-12-15). Only its style
 * sheets are read: a page can hold its pictures inside it, as hundreds of thousands of letters without a brace.
 */
export function pageOwnSize(html: string, video: { width: number; height: number }): { width: number; height: number } | undefined {
  const px = (css: string, side: "width" | "height") => Number(new RegExp(`(?<![-\\w])${side}\\s*:\\s*(\\d+(?:\\.\\d+)?)px`, "i").exec(css)?.[1]);
  const rules = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style/gi)].flatMap(sheet => cssRules(sheet[1]!.replace(/\/\*[\s\S]*?\*\//g, " ")))
    .filter(rule => rule.selectors.split(",").some(s => /^(?:html|body|:root)$/i.test(s.slice(s.lastIndexOf(">") + 1).trim())));
  const inline = [...html.matchAll(/<(?:html|body)\b[^>]*\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)];
  for (const css of [...rules.map(r => r.body), ...inline.map(m => m[1] ?? m[2]!)]) {
    const width = px(css, "width"), height = px(css, "height");
    if (width >= 640 && height > 0 && Math.abs(width / height / (video.width / video.height) - 1) < 0.01) return { width: Math.round(width), height: Math.round(height) };
  }
}

/**
 * A picture's path as one spelling, whether a page names it ("./Screenshot 1.png", a linked copy's
 * "Caf%C3%A9.png") or Chrome reports the address it loaded ("/…/Screenshot%201.png"): each part decoded, without "." parts.
 */
function picturePath(path: string): string {
  return path.split("/").filter(part => part && part !== ".")
    .map(part => { try { return decodeURIComponent(part); } catch { return part; } }).join("/").normalize("NFC");
}

/** Report the largest enlargement of each visible picture, once even for a long zoom. */
function sourcePictureWarnings(paths: string[], custom: boolean, width: number, height: number, outputScale: number) {
  // Judge softness at up to 1080p, but report the actual source and final video sizes.
  const minimum = Math.min(1, outputScale, 1080 / Math.min(width, height));
  const wanted = paths.map(picturePath);
  const short = new Map<string, { sample: GraphicImageSample; enlargement: number }>();
  return {
    observe(samples: GraphicImageSample[]) {
      for (const sample of samples) {
        const path = picturePath(sample.path);
        if (!wanted.some(p => path.endsWith("/" + p))) {
          // The saved design identifies its picture slots. A custom page can also have icons and faint textures.
          if (!custom || (sample.opacity ?? 1) < 0.2 || (sample.width < width * 0.1 && sample.height < height * 0.1)) continue;
        }
        const enlargement = minimum * Math.max(sample.width / sample.sourceWidth, sample.height / sample.sourceHeight);
        if (enlargement > (short.get(path)?.enlargement ?? 1.1)) short.set(path, { sample, enlargement });
      }
    },
    warnings() {
      return [...short].sort((a, b) => b[1].enlargement - a[1].enlargement).slice(0, 6).map(([path, { sample: s, enlargement }]) => {
        const effect = enlargement >= 1.5 ? "blurred" : "a little soft";
        return `${basename(path)} has ${Math.round(s.sourceWidth)}×${Math.round(s.sourceHeight)} source pixels in view for ${Math.round(s.width * outputScale)}×${Math.round(s.height * outputScale)} video pixels, so it looks ${effect} there. A larger original, a native frame from media_frame or a higher-resolution web_capture can supply more detail.`;
      });
    },
  };
}

/** Report how the graphic sits on the footage, leaving the look to the model and editor. */
export function checkGraphicLegibility(sample: GraphicLegibilitySample, opts: { isCustom: boolean; report: (key: string, message: string) => void }) {
  const { report } = opts;
  for (const { reason, surfaceLum, blendMode } of sample.invisibleHighlights) {
    const what = reason === "multiply-on-dark" ? "A highlight darkens an already dark surface" : "A highlight has low contrast";
    report(reason, `${what} (${blendMode} blend, background brightness ${surfaceLum}/255). It may be hard to see. A different blend mode or colour can increase contrast.`);
  }
  if (sample.unbackedText.length) {
    const labels = sample.unbackedText.slice(0, 3).map(t => quote(t.text)).join(", ");
    report("unbacked-text", `Text (${labels}) sits straight on the footage with nothing behind it.`);
  }
  if (sample.unbackedImageStrips.length) {
    const first = sample.unbackedImageStrips[0]!;
    const name = basename(picturePath(first.path)) || "the screenshot";
    report("unbacked-crops", `${first.count} cropped strips of ${name} sit apart over the footage, with the footage showing between them.`);
  }
  if (sample.skinnyImageCrops?.length) {
    const first = sample.skinnyImageCrops[0]!;
    const name = basename(picturePath(first.path)) || "the screenshot";
    report("skinny-crop", `${name} shows as a thin strip (${first.width}×${first.height} px, ${first.aspect}:1) of a much taller page.`);
  }
  if (!opts.isCustom) return;
  const plain = sample.plainTextCards?.[0];
  const arrows = sample.bareArrowTextCards?.slice(0, 3).map(t => quote(t.text)).join(", ");
  if (arrows || plain?.reason === "arrow-box") {
    report("plain-card", `${arrows || quote(plain!.text.slice(0, 80))} is text with arrow characters and no chart or picture.`);
  } else if (plain) {
    const what = plain.reason === "quote-box" ? "typed-out quoted words in a box, not a picture of the post or page" : "a box of text with no picture or drawing in it";
    report("plain-card", `${quote(plain.text.slice(0, 80))} is ${what}.`);
  }
  if (sample.flatDarkCards?.length) {
    const labels = sample.flatDarkCards.slice(0, 3).map(t => quote(t.text)).join(", ");
    report("flat-dark-card", `The dark card (${labels}) has no edge, shadow, blur or fade setting it apart from the footage, so it can merge into dark footage.`);
  }
}

/**
 * Words their own box ends early, in dots or at its edge, on every frame they are on. A card's source line went out as
 * "words.filippo.io · Dec 2, 20…" (2026-12-15). Words that fit on any frame were only opening or closing.
 */
export function shortenedText() {
  const seen = new Map<string, { room: number; shown?: string }>();
  return {
    observe(sample: GraphicLegibilitySample) {
      for (const { text, ...box } of sample.boxedText ?? []) if (box.room > (seen.get(text)?.room ?? -1)) seen.set(text, box);
    },
    /** With `sampled`, only a few frames were seen, so only those are spoken of. */
    notes(sampled = false): string[] {
      return [...seen].filter(([, { room }]) => room < 1).slice(0, 3).map(([text, { room, shown }]) =>
        `${quote(text)} ${sampled ? "doesn't show whole at the moments checked" : "never shows whole"}: ${shown !== undefined ? `its box ends it at “${shown}…”` : `its box has room for ${Math.round(room * 100)}% of it and cuts the rest`}. Fewer words or a wider box would show it all.`);
    },
  };
}

interface ScreenshotAssetMeta {
  capture?: ScarletCaptureMeta;
  media?: ScarletMediaMeta;
  ocrSpans?: ScreenTextSpan[];
}

interface ExactReadabilityFinding {
  tooSmall: boolean;
  renderedBodyPx: number;
  renderedHeadPx: number;
  drawnW: number;
  drawnH: number;
  sourceKind: "web_capture" | "screen_recording";
  cssWidth?: number;
}

interface TrackedScreenshot {
  path: string;
  peakArea: number;
  exact?: ExactReadabilityFinding;
  canvasFlag?: NonNullable<GraphicLegibilitySample["smallTextImages"]>[number];
}

function weightedMedian(items: ReadonlyArray<{ value: number; weight: number }>): number {
  if (!items.length) return 0;
  const sorted = [...items].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, x) => sum + x.weight, 0);
  let acc = 0;
  for (const x of sorted) {
    acc += x.weight;
    if (acc >= total / 2) return x.value;
  }
  return sorted[sorted.length - 1]!.value;
}

/** Pre-load embedded PNG metadata (`web_capture` typography and `media_frame` provenance + cached OCR) for assets in `folder`. */
async function loadScreenshotAssetMeta(
  ctx: Ctx,
  project: Project,
  folder: string,
): Promise<Map<string, ScreenshotAssetMeta>> {
  const out = new Map<string, ScreenshotAssetMeta>();
  const mediaById = new Map(ctx.repos.projects.listMedia(project.id).map(m => [m.id, m]));
  const ocrCache = new Map<string, ScreenTextSpan[] | undefined>();

  async function walk(dir: string, depth: number) {
    if (depth > 3) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/\.png$/i.test(entry.name)) continue;
      const bytes = await readFile(full).catch(() => null);
      if (!bytes) continue;
      const capture = readCaptureMeta(bytes);
      const media = readMediaMeta(bytes);
      if (!capture && !media) continue;
      let ocrSpans: ScreenTextSpan[] | undefined;
      if (media) {
        const key = `${media.mediaId}@${Math.round(media.t * 2)}`;
        if (ocrCache.has(key)) {
          ocrSpans = ocrCache.get(key);
        } else {
          const asset = mediaById.get(media.mediaId);
          ocrSpans = asset ? await cachedScreenTextAt(ctx, project.id, asset, media.t) : undefined;
          ocrCache.set(key, ocrSpans);
        }
      }
      const rel = picturePath(relative(folder, full).split(sep).join("/"));
      out.set(rel, { ...(capture && { capture }), ...(media && { media }), ...(ocrSpans && { ocrSpans }) });
    }
  }

  await walk(folder, 0);
  return out;
}

function findAssetMeta(metaMap: Map<string, ScreenshotAssetMeta>, normalizedPath: string): ScreenshotAssetMeta | undefined {
  const direct = metaMap.get(normalizedPath);
  if (direct) return direct;
  for (const [key, value] of metaMap) {
    if (normalizedPath.endsWith("/" + key)) return value;
  }
  return undefined;
}

function screenshotCropKey(normalizedPath: string, l = 0, t = 0, r = 1, b = 1): string {
  const q = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 20);
  return `${normalizedPath}|${q(l)},${q(t)},${q(r)},${q(b)}`;
}

function evaluateWebCaptureSample(
  meta: ScarletCaptureMeta,
  s: GraphicImageSample,
  pageHeight: number,
): ExactReadabilityFinding | undefined {
  const scaleTo1080 = 1080 / Math.max(1, pageHeight);
  const srcCssW = s.sourceWidth / meta.scale;
  if (!(srcCssW > 0)) return undefined;
  const drawnW = Math.round(s.width * scaleTo1080);
  const drawnH = Math.round(s.height * scaleTo1080);
  const cssTo1080 = (s.width * scaleTo1080) / srcCssW;
  const l = s.sourceLeft ?? 0, t = s.sourceTop ?? 0, r = s.sourceRight ?? 1, b = s.sourceBottom ?? 1;

  let bodyCssPx: number | undefined;
  let headCssPx: number | undefined;
  if (meta.blocks?.length) {
    const visible = meta.blocks.filter(blk => {
      const cx = (blk.l + blk.r) / 2, cy = (blk.t + blk.b) / 2;
      if (cx >= l && cx <= r && cy >= t && cy <= b) return true;
      const ow = Math.min(blk.r, r) - Math.max(blk.l, l);
      const oh = Math.min(blk.b, b) - Math.max(blk.t, t);
      const area = (blk.r - blk.l) * (blk.b - blk.t);
      return ow > 0 && oh > 0 && area > 0 && (ow * oh) / area >= 0.35;
    });
    const totalChars = visible.reduce((sum, blk) => sum + blk.chars, 0);
    if (totalChars < 50) return undefined;
    const bodyBlocks = visible.filter(blk => !blk.heading);
    const bodyPool = bodyBlocks.length ? bodyBlocks : visible;
    bodyCssPx = weightedMedian(bodyPool.map(blk => ({ value: blk.fs, weight: blk.chars })));
    headCssPx = Math.max(...visible.map(blk => blk.fs));
  } else {
    bodyCssPx = meta.bodyFontPx ?? meta.headingFontPx;
    headCssPx = meta.headingFontPx ?? meta.bodyFontPx;
    if (!bodyCssPx) return undefined;
  }

  const renderedBodyPx = Math.round(bodyCssPx * cssTo1080 * 10) / 10;
  const renderedHeadPx = Math.round((headCssPx ?? bodyCssPx) * cssTo1080 * 10) / 10;
  const tooSmall = renderedBodyPx < 16 || (renderedBodyPx < 18 && renderedHeadPx < 30);
  return { tooSmall, renderedBodyPx, renderedHeadPx, drawnW, drawnH, sourceKind: "web_capture", cssWidth: meta.cssWidth };
}

function evaluateMediaOcrSample(
  media: ScarletMediaMeta,
  ocrSpans: ScreenTextSpan[],
  s: GraphicImageSample,
  pageHeight: number,
): ExactReadabilityFinding | undefined {
  const [ax0, ay0, ax1, ay1] = media.area ?? [0, 0, 1, 1];
  const fx0 = ax0 + (s.sourceLeft ?? 0) * (ax1 - ax0);
  const fy0 = ay0 + (s.sourceTop ?? 0) * (ay1 - ay0);
  const fx1 = ax0 + (s.sourceRight ?? 1) * (ax1 - ax0);
  const fy1 = ay0 + (s.sourceBottom ?? 1) * (ay1 - ay0);
  const spanY = fy1 - fy0;
  if (!(spanY > 0.01)) return undefined;

  const visible = ocrSpans.filter(sp => {
    const cx = (sp.box[0] + sp.box[2]) / 2;
    const cy = (sp.box[1] + sp.box[3]) / 2;
    return cx >= fx0 && cx <= fx1 && cy >= fy0 && cy <= fy1;
  });
  const totalChars = visible.reduce((sum, sp) => sum + sp.text.trim().length, 0);
  if (visible.length < 3 || totalChars < 60) return undefined;

  const scaleTo1080 = 1080 / Math.max(1, pageHeight);
  const drawnW = Math.round(s.width * scaleTo1080);
  const drawnH = Math.round(s.height * scaleTo1080);
  const heights = visible.map(sp => ({
    value: ((sp.box[3] - sp.box[1]) / spanY) * s.height * scaleTo1080,
    weight: Math.max(1, sp.text.trim().length),
  }));
  const medianOcrPx = weightedMedian(heights);
  const maxOcrPx = Math.max(...heights.map(h => h.value));
  // PaddleOCR unclipped line boxes are ~1.4× the underlying CSS font size; 19.5px box ≈ 14px body text.
  const tooSmall = medianOcrPx < 16.5 || (medianOcrPx < 19.5 && maxOcrPx < 32);
  return {
    tooSmall,
    renderedBodyPx: Math.round(medianOcrPx * 0.7),
    renderedHeadPx: Math.round(maxOcrPx * 0.7),
    drawnW,
    drawnH,
    sourceKind: "screen_recording",
  };
}

/**
 * Track rendered screenshot text sizes across a graphic's settled frames so brief entrance animations
 * (e.g. scaling up from 0.7 to 1.0) never false-positive, and report non-blocking readability warnings
 * when screenshot text measures small at 1080p so the active skill or model can decide how to frame it.
 */
function createScreenshotReadabilityTracker(
  metaMap: Map<string, ScreenshotAssetMeta>,
  pageWidth: number,
  pageHeight: number,
) {
  const entries = new Map<string, TrackedScreenshot>();

  const getOrCreate = (key: string, normalizedPath: string): TrackedScreenshot => {
    let entry = entries.get(key);
    if (!entry) {
      entry = { path: normalizedPath, peakArea: 0 };
      entries.set(key, entry);
    }
    return entry;
  };

  return {
    observeImages(samples: GraphicImageSample[]) {
      for (const s of samples) {
        if ((s.opacity ?? 1) < 0.85) continue;
        if (s.width < pageWidth * 0.18 || s.height < pageHeight * 0.10) continue;
        const normalized = picturePath(s.path);
        const key = screenshotCropKey(normalized, s.sourceLeft, s.sourceTop, s.sourceRight, s.sourceBottom);
        const entry = getOrCreate(key, normalized);
        const area = s.width * s.height;
        if (area > entry.peakArea * 1.05) {
          entry.peakArea = area;
          entry.canvasFlag = undefined;
        } else if (area > entry.peakArea) {
          entry.peakArea = area;
        }
        const meta = findAssetMeta(metaMap, normalized);
        if (!meta) continue;
        const exact = meta.capture
          ? evaluateWebCaptureSample(meta.capture, s, pageHeight)
          : (meta.media && meta.ocrSpans?.length ? evaluateMediaOcrSample(meta.media, meta.ocrSpans, s, pageHeight) : undefined);
        if (exact && (!entry.exact || exact.renderedBodyPx > entry.exact.renderedBodyPx)) {
          entry.exact = exact;
        }
      }
    },
    observeLegibility(sample: GraphicLegibilitySample) {
      for (const st of sample.smallTextImages ?? []) {
        const normalized = picturePath(st.path);
        const key = screenshotCropKey(normalized, st.sourceLeft, st.sourceTop, st.sourceRight, st.sourceBottom);
        const entry = getOrCreate(key, normalized);
        const area = st.width * st.height;
        if (entry.peakArea === 0 || area >= entry.peakArea * 0.92) {
          entry.peakArea = Math.max(entry.peakArea, area);
          entry.canvasFlag = st;
        }
      }
    },
    warnings(): string[] {
      const out: string[] = [];
      const scaleTo1080 = 1080 / Math.max(1, pageHeight);
      for (const entry of entries.values()) {
        const name = basename(entry.path) || "the screenshot";
        if (entry.exact?.tooSmall) {
          const { renderedBodyPx, renderedHeadPx, drawnW, drawnH, sourceKind, cssWidth } = entry.exact;
          const headPart = renderedHeadPx > renderedBodyPx + 2 ? ` / ~${Math.round(renderedHeadPx)}px headline` : "";
          const origin = sourceKind === "web_capture"
            ? (cssWidth ? ` (captured at ${cssWidth}px CSS width)` : "")
            : " from the screen recording";
          out.push(
            `${name}${origin} renders with small text (~${Math.round(renderedBodyPx)}px body${headPart} at 1080p) inside a ${drawnW}×${drawnH} px box. This is likely too small to read during playback.`,
          );
          continue;
        }
        if (entry.canvasFlag) {
          const cf = entry.canvasFlag;
          const drawnW = Math.round(cf.width * scaleTo1080);
          const drawnH = Math.round(cf.height * scaleTo1080);
          // Font metadata measures type size, but the rendered lines also reveal tight spacing.
          if (cf.lineSpacingPx !== undefined) {
            out.push(
              `${name} has closely spaced text (~${cf.medianLinePx}px tall, ~${cf.lineSpacingPx}px between line centers at 1080p) inside a ${drawnW}×${drawnH} px box.`,
            );
            continue;
          }
          if (entry.exact) continue;
          const headPart = cf.maxLinePx > cf.medianLinePx + 3 ? ` / ~${cf.maxLinePx}px tallest line` : "";
          out.push(
            `${name} renders with small text (~${cf.medianLinePx}px body lines${headPart} at 1080p across ${cf.lineCount} lines) inside a ${drawnW}×${drawnH} px box. This is likely too small to read during playback.`,
          );
        }
      }
      return out;
    },
  };
}

const noMotion = (duration: number) => `Every rendered frame was identical over ${duration} s. If motion was intended, check the animation selectors and cue times.`;

/**
 * Resolve the timeline used as background for graphic check pictures, applying any unsaved `checkOps`
 * (such as planned camera framing) strictly in memory without saving to the project.
 */
function resolveCheckTimeline(ctx: Ctx, project: Project, o: GraphicRenderRequest) {
  const checked = TimelineOp.array().safeParse(o.checkOps ?? []);
  if (!checked.success) {
    throw badRequest("bad_check_ops", checked.error.issues.slice(0, 5).map(i => `checkOps[${i.path.join(".")}]: ${i.message}`).join("; "));
  }
  const at = o.checkAt;
  if (!project.head || at === undefined) return { base: null, preview: null };
  const base = resolveTimeline(ctx, project, o.checkVersion ?? "head");
  try {
    let preview = checked.data.length ? applyOps(base, checked.data) : base;
    // A revision at the same cue replaces the old graphic in the preview. Keep other
    // uses of the design and all unrelated layers in place, even if they overlap it.
    if (o.basedOn) {
      const matches = preview.tracks.filter(t => t.kind === "video" && !t.hidden).flatMap(t => t.clips)
        .filter(c => c.kind === "media" && c.enabled !== false && c.mediaId === o.basedOn &&
          Math.abs(c.timelineIn - at) <= 0.5 / project.settings.fps);
      if (matches.length === 1) {
        preview = applyOps(preview, [{ op: "updateClip", clipId: matches[0]!.id, patch: { enabled: false } }]);
      }
    }
    return { base, preview };
  } catch (error) {
    if (error instanceof OpError) throw badRequest("bad_check_ops", error.message);
    throw badRequest("bad_check_ops", errorMessage(error));
  }
}

/** The encoder rounds duration to a whole number of frames. A seek past the last one
 * can return the empty background even though the graphic is still visible: 6 of the 33
 * cards one edit was told fade out were still up at full strength (2026-12-15). */
function lastGraphicFrame(duration: number, fps: number) {
  return Math.max(0, Math.round(duration * fps) - 1) / fps;
}

/** Plan both the graphic samples and the edit behind them against the same timeline version. */
function planGraphicChecks(ctx: Ctx, project: Project, o: GraphicRenderRequest, dims: { fps: number; duration: number }) {
  const { base: baseTimeline, preview: timeline } = resolveCheckTimeline(ctx, project, o);
  const checkAt = timeline ? o.checkAt : undefined;
  const checkVersion = baseTimeline?.version;
  const timingNotices: string[] = [];
  const extra = timeline && checkAt !== undefined
    ? checkGraphicTiming(checkAt, dims.duration, project.settings.fps,
      graphicEdgeMoves(timeline, project.media, checkAt, checkAt + dims.duration, project.settings.fps), timingNotices)
    : [];
  const checkTimes = (o.checkTimes?.length ? o.checkTimes : defaultCheckTimes(dims.duration, dims.fps, extra))
    .map(t => Math.min(t, lastGraphicFrame(dims.duration, dims.fps)));
  return { timeline, checkAt, checkVersion, timingNotices, checkTimes };
}

/** The longest a drawn graphic waits for the size of its text. */
const TEXT_WAIT_MS = 20_000;

/**
 * The text at each check with how tall it is, read off the drawn frames as the video shows them. A page looks fine to a
 * model at any size, and all three test edits laid pages with text too small for a phone (2026-12-15). A graphic waits
 * for no download, so it is read only where the reader already is.
 */
async function drawnText(ctx: Ctx, project: Project, artifact: string | readonly string[], times: readonly number[], signal: AbortSignal): Promise<Awaited<ReturnType<typeof framesText>> | undefined> {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(TEXT_WAIT_MS)]);
  try {
    if (!await screenTextReady(ctx)) return undefined;
    const size = screenFrameSize(project.settings.width, project.settings.height);
    const frames = await Promise.all(times.map((t, i) => graphicOver(typeof artifact === "string" ? artifact : artifact[i]!, t, null, size, { signal: stop })));
    return await framesText(ctx, frames, size, stop);
  } catch (error) {
    if (!signal.aborted) ctx.log(`[graphics] text-height-failed project=${logId(project.id)} ${errorMessage(error).slice(0, 200)}`);
    return undefined;
  }
}

/**
 * The text of a graphic a phone can't show readable, in words. A figure beside the limit was read past: told 2.1 where
 * 2.1 could not be read, a pass kept two explainers whose words were 15 to 19 px (2026-12-15). `size` is the share of the
 * video the graphic fills where it is going.
 */
export function smallTextNotes(text: Awaited<ReturnType<typeof framesText>>, own: Iterable<string>, canvas: { width: number; height: number }, size = 1): string[] {
  const { couldNot } = phoneText(canvas), small = smallWords(text, own, couldNot, size);
  if (small.length) {
    return [`Too small to read on a phone, each with its height in percent of the video's: ${small.slice(0, 6).map(line => `${quote(line.text)} ${line.tall}`).join(", ")}${small.length > 6 ? `, and ${small.length - 6} more` : ""}. ${readOnAPhone(canvas)}`];
  }
  const most = Math.max(0, ...text.map(lines => Math.round((textTall(lines) ?? 0) * size * 10) / 10));
  return most > 0 && most <= couldNot ? [`Most of its text is ${most} percent of the video's height. ${readOnAPhone(canvas)}`] : [];
}

/** The lines of text a graphic's crops go through and the words its marks miss, read where the reader already is, as the heights are. */
async function slicedText(ctx: Ctx, project: Project, folder: string, parts: ReturnType<ReturnType<typeof heldParts>["held"]>, resting: ReturnType<typeof restingMarks>, duration: number, sampled: boolean, signal: AbortSignal): Promise<Awaited<ReturnType<typeof offMarkNotes>>> {
  const told: Awaited<ReturnType<typeof offMarkNotes>> = { notes: [] }, marks = resting.list(duration, sampled);
  if (!parts.length && !marks.length) return told;
  try {
    if (!await screenTextReady(ctx)) return { ...told, unread: "the reader isn't here" };
    const stop = AbortSignal.any([signal, AbortSignal.timeout(TEXT_WAIT_MS)]), lines = lineReader(ctx, stop);
    // A few frames say where a highlight is, not when it comes on.
    for (const look of [() => cutLineNotes(folder, parts, sampled, stop, lines), () => offMarkNotes(folder, marks, stop, lines, sampled ? undefined : resting.timed)]) {
      const { notes, highlights, unread }: typeof told = await look();
      told.notes.push(...notes);
      told.highlights ??= highlights;
      told.unread ??= unread;
    }
  } catch (error) {
    told.unread = errorMessage(error);
  }
  if (told.unread && !signal.aborted) ctx.log(`[graphics] crop-text-failed project=${logId(project.id)} ${told.unread.slice(0, 200)}`);
  return told;
}

/** Measure the finished graphic or a still for each planned time, over the same edit in either case. */
async function collectGraphicChecks(
  ctx: Ctx,
  project: Project,
  artifact: string | readonly string[],
  o: GraphicRenderRequest,
  dims: { fps: number; duration: number },
  taskId: string | undefined,
  signal: AbortSignal,
  plan = planGraphicChecks(ctx, project, o, dims),
  /** Work that needs only the coverage starts while the text and pictures are still being read. */
  measured?: (coverage: GraphicCoverage[]) => void,
) {
  const { timeline, checkAt, checkVersion, timingNotices, checkTimes } = plan;
  const { width, height } = project.settings;
  const measure = (file: string, times: number[]) => graphicCoverage(file, times, { width, height }, { signal, keepClear: o.keepClear });
  // Seek the graphic to the same frame the still sampler draws. Keep the requested time for
  // the edit behind it and for the caller, independent of the movie container's time base.
  const total = Math.max(1, Math.round(dims.duration * dims.fps));
  const graphicTimes = graphicSampleFrames(checkTimes, total, dims.fps).map(frame => frame / dims.fps);
  // Coverage, text and pictures each read the drawn graphic for themselves, so they are read together.
  const measuring = (async (): Promise<GraphicCoverage[]> => {
    const coverage = typeof artifact === "string"
      ? (await measure(artifact, graphicTimes)).map((row, i) => ({ ...row, time: checkTimes[i]! }))
      : await Promise.all(checkTimes.map(async (t, i) => (await measure(artifact[i]!, [t]))[0]!));
    measured?.(coverage);
    return coverage;
  })();
  const failed = new AbortController();
  const beside = AbortSignal.any([signal, failed.signal]);
  measuring.catch(error => failed.abort(error));
  const reading = drawnText(ctx, project, artifact, graphicTimes, beside);
  let pictures: Array<{ jpeg?: string; backgroundJpeg?: string } | undefined> = [];
  if (o.pictures) {
    // Match renderTimelineFrame's longest side so the same camera area is visible in both pictures.
    const scale = Math.min(1, 960 / Math.max(width, height));
    const size = { width: width * scale, height: height * scale };
    // The check goes on without the picture; the log says why it came back without one.
    const checkPictureFailed = (stage: "background" | "overlay" | "memory", at: number, error: unknown) =>
      ctx.log(`[graphics] check-picture-failed stage=${stage} task=${taskId ? logId(taskId) : "none"} project=${logId(project.id)} at=${at.toFixed(2)} ${errorMessage(error).slice(0, 200)}`);
    const lane = pictureLane(ctx);
    const drawPicture = async (t: number, i: number, signal: AbortSignal) => {
      let background: Buffer | null = null;
      if (timeline && checkAt !== undefined) {
        const at = checkAt + t;
        const range = { start: at, end: at + 1 / project.settings.fps };
        const root = ctx.paths.media(project.id);
        const lutRoots = ctx.paths.lutRoots;
        const fontDirs = [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)];
        const nativeFrames = drawsWithScarlet(ctx.settings().render) && "check";
        background = await renderTimelineFrame(project, timeline, range, root, signal, 960, { nativeFrames, pictureSource: previewPictures(root, { signal }), lutRoots, fontDirs })
          .catch((error: unknown) => {
            if (signal.aborted) return null;
            ctx.log(`[graphics] check-picture-fallback stage=background task=${taskId ? logId(taskId) : "none"} project=${logId(project.id)} at=${t.toFixed(2)} preview pictures failed, drawn from the originals: ${clip(errorMessage(error))}`);
            return renderTimelineFrame(project, timeline, range, root, signal, 960, { lutRoots, fontDirs });
          }).catch((error: unknown) => {
            if (!signal.aborted) checkPictureFailed("background", t, error);
            return null;
          });
      }
      const composite = await graphicOver(typeof artifact === "string" ? artifact : artifact[i]!, graphicTimes[i]!, background, size, { signal }).catch((error: unknown) => {
        if (!signal.aborted) checkPictureFailed("overlay", t, error);
        return undefined;
      });
      if (!composite) return undefined;
      // Reuse the very frame we just composited, including the planned camera move.
      const sample = (await measuring)[i];
      const compare = sample?.box && sample.opaqueShare !== 1;
      return { jpeg: composite.toString("base64"), ...(compare && background && { backgroundJpeg: background.toString("base64") }) };
    };
    const missed: number[] = [];
    // All background samples share the same budget as timeline inspections, across requests. The graphic itself is drawn:
    // after a moment without memory it goes on without the picture, so it's added and the graphics in line get their turn.
    const drawing = checkTimes.map((t, i) => lane.run(async active => {
      const picture = await drawPicture(t, i, active);
      // A missing picture is optional. Retry a check that paused for memory while its caller is still waiting.
      if (!beside.aborted) active.throwIfAborted();
      return picture;
    }, { signal: beside, composite: timeline ? project.settings : undefined, thumbnail: true }).catch((error: unknown) => {
      if (!(error instanceof HttpError) || error.code !== "low_memory") throw error;
      checkPictureFailed("memory", t, error);
      missed.push(t);
      return undefined;
    }));
    try {
      pictures = await Promise.all(drawing);
    } catch (error) {
      // A graphic that couldn't be measured says so, as it did when that was read first.
      await measuring.catch(async (cause: unknown) => {
        await Promise.allSettled([reading, ...drawing]);
        throw cause;
      });
      throw error;
    }
    if (missed.length) {
      const times = missed.sort((a, b) => a - b).map(t => `+${t.toFixed(3)} s`).join(", ");
      timingNotices.push(`This computer is low on memory, so the check pictures at ${times} weren't drawn.`);
    }
  }
  const coverage = await measuring.catch(async (error: unknown) => {
    await reading;
    throw error;
  });
  const text = await reading, heights = text?.map(textTall) ?? [];
  const checks = coverage.map(({ time, box, opaqueBox, coveredPercent }, i) => ({
    time, box, ...(opaqueBox && { opaqueBox }), ...(coveredPercent && { coveredPercent }), ...(heights[i] && { textTall: heights[i] }), ...pictures[i],
  }));
  return { checkTimes, coverage, checkAt, checkVersion, checks, timingNotices, text };
}

/** Where a finished graphic sits once settled and how it comes and goes, from its checks and a few more frames. */
async function settledGraphic(artifact: string, format: string, coverage: GraphicCoverage[], checkTimes: number[],
  { duration, fps, holds, askedTimes, resolvedHtml, size }: { duration: number; fps: number; holds?: Still[]; askedTimes?: number[]; resolvedHtml: string; size: { width: number; height: number } },
  signal: AbortSignal) {
  // Measure whether the rendered graphic covers the full frame once settled, and whether either edge fades.
  const lastFrame = lastGraphicFrame(duration, fps);
  // Even a completely opaque asset can leave the camera visible beside it when fitted.
  let fullFrame = coverage.some(c => (c.opaqueShare ?? 0) >= 0.85);
  const sampled = [...coverage];
  const findSample = (t: number) => sampled.find(c => Math.abs(c.time - t) <= 1e-3);
  if (!fullFrame && format === "mov" && askedTimes?.length && !checkTimes.some(t => t >= duration * 0.2 && t <= duration * 0.8)) {
    const mid = await graphicCoverage(artifact, [Math.min(duration / 2, lastFrame)], size, { signal }).catch(() => []);
    sampled.push(...mid);
    fullFrame = mid.some(c => (c.opaqueShare ?? 0) >= 0.85);
  }
  const exitSlot = extractGraphicSlots(resolvedHtml).find(s => s.name === "exitDuration");
  const hasScriptExit = format !== "png" && typeof exitSlot?.sample === "number" && exitSlot.sample > 0;
  let fadesIn = false, fadesOut = hasScriptExit;
  if (format === "mov") {
    const inset = Math.min(0.85, duration * 0.25);
    const afterStart = Math.max(1 / fps, inset);
    const beforeEnd = Math.min(lastFrame - 1 / fps, duration - inset);
    const compareEdges = !fullFrame && duration > 2 / fps;
    const needed = compareEdges ? [0, afterStart, beforeEnd, lastFrame] : [0, lastFrame];
    const missingEnds = needed.filter((t, i, arr) => !findSample(t) && arr.findIndex(x => Math.abs(x - t) <= 1e-3) === i);
    if (missingEnds.length) {
      const ends = await graphicCoverage(artifact, missingEnds, size, { signal }).catch(() => []);
      sampled.push(...ends);
    }
    const atStart = findSample(0), atEnd = findSample(lastFrame);
    if (fullFrame) {
      fadesIn = atStart !== undefined && (atStart.opaqueShare ?? 0) < 0.5;
      fadesOut = fadesOut || (atEnd !== undefined && (atEnd.opaqueShare ?? 0) < 0.5);
    } else {
      fadesIn = overlayFadesAt(atStart, compareEdges ? findSample(afterStart) : undefined, sampled);
      fadesOut = fadesOut || overlayFadesAt(atEnd, compareEdges ? findSample(beforeEnd) : undefined, sampled);
    }
  }

  const more = fullFrame || format === "png" ? [] : stillMoments(holds, sampled.map(c => c.time));
  if (more.length) sampled.push(...await graphicCoverage(artifact, more, size, { signal }).catch(() => []));
  const box = fullFrame ? undefined : settledBox(sampled, holds);
  const opaqueShares = sampled.flatMap(c => c.opaqueShare === undefined ? [] : [c.opaqueShare]);
  return { fullFrame, box, opaqueShares, fadesIn, fadesOut };
}

interface PreparedProjectGraphic {
  input: GraphicInput;
  based: ReturnType<typeof graphicMedia> | undefined;
  fromStyle: ReturnType<typeof resolveStyleGuideHtmlGraphic> | undefined;
  previous: MediaAsset["graphic"];
  design: { styleGuideId: string; graphicId: string } | undefined;
  fps: number;
  notices: string[];
  width: number;
  height: number;
  outputScale: number;
  scale: number;
  duration: number;
  /** A design whose timing is fixed, at another length than it was made for: the part it sits still in stretches. */
  hold?: GraphicHold;
  /** What the response says of that. */
  stillFitted?: GraphicRenderResponse["stillFitted"];
  animationSeconds?: number;
  resolvedHtml: string;
  captures: string[];
}

interface GraphicExecutionHooks {
  token?: symbol;
  onStart?: () => void;
  onProgress?: (fraction: number) => void;
}

/** Validate graphic options and instantiate any saved style template before entering the render queue. */
async function prepareProjectGraphic(ctx: Ctx, project: Project, input: GraphicInput): Promise<PreparedProjectGraphic> {
  const o = input.options;
  if (o.checkOps?.length) {
    const pinned = !o.checkVersion && project.head ? { ...o, checkVersion: project.head } : o;
    resolveCheckTimeline(ctx, project, pinned);
    input = pinned === o ? input : { ...input, options: pinned };
  }
  const hasStyleRef = Boolean(o.styleGuideId || o.graphicId);
  if (hasStyleRef && (!o.styleGuideId || !o.graphicId)) {
    throw badRequest("incomplete_style_graphic", "Provide both styleGuideId and graphicId to render a saved style graphic.");
  }
  if (hasStyleRef && input.html !== undefined) {
    throw badRequest("conflicting_source", "Provide either html or styleGuideId + graphicId, not both.");
  }
  if (hasStyleRef && o.basedOn) {
    throw badRequest("conflicting_source", "Provide either basedOn or styleGuideId + graphicId, not both.");
  }

  const based = o.basedOn ? graphicMedia(ctx, project.id, o.basedOn) : undefined;
  const fromStyle = hasStyleRef ? resolveStyleGuideHtmlGraphic(ctx, o.styleGuideId!, o.graphicId!) : undefined;

  const previous = based?.media.graphic;
  const design = fromStyle ? { styleGuideId: fromStyle.guide.id, graphicId: fromStyle.graphic.id }
    : previous?.styleGuideId && previous.graphicId ? { styleGuideId: previous.styleGuideId, graphicId: previous.graphicId } : undefined;
  if (design && input.html !== undefined) {
    throw badRequest("saved_graphic_design", "This graphic uses a saved design. Revise its fields or text. Supply a new custom page separately without basedOn.");
  }
  // The design a revision was drawn from, as long as the style still has it.
  const guide = design && !fromStyle ? ctx.repos.styleGuides.get(design.styleGuideId) : undefined;
  const saved = fromStyle?.graphic ?? (guide && styleGuideDesign(guide, design!.graphicId));
  /** How long the design runs by its own clock, where one drawn at another length keeps its way in and out. */
  const made = saved?.hold && saved.html && !readsItsLength(saved.html) ? saved.duration : undefined;
  // A still picture lasts no time itself, so how long it was drawn for is kept with the graphic.
  const drawnSeconds = based?.media.duration || previous?.duration;
  const originalSeconds = previous?.animationSeconds ?? made ?? drawnSeconds;
  if (o.retime === "stretch" && (!based || !originalSeconds || !o.duration || input.html !== undefined)) {
    throw badRequest("graphic_retime", "Stretch needs basedOn and duration without a replacement page.");
  }
  const fps = o.retime === "stretch" || design ? project.settings.fps : o.fps ?? project.settings.fps;
  const notices = design && o.fps !== undefined && o.fps !== fps
    ? [`Kept the saved design's motion at the project's ${fps} fps instead of ${o.fps} fps.`]
    // Raised to the project's rate until 2026-12-17, which overruled a look somebody could want.
    : fps < Math.min(24, project.settings.fps) - 1e-6
      ? [`Drawn at ${fps} fps, as asked: its motion moves in ${fps} steps a second, in a video of ${project.settings.fps} fps.`]
      : [];
  // A revision or style template is laid out at its own page size unless asked otherwise: the page was written for it.
  const basedPage = based && (based.media.graphic?.page ?? (based.media.width && based.media.height ? { width: based.media.width, height: based.media.height } : undefined));
  const templatePage = fromStyle?.graphic.width && fromStyle?.graphic.height
    ? { width: fromStyle.graphic.width, height: fromStyle.graphic.height }
    : undefined;
  const frame = o.place ?? project.settings;
  const own = input.html !== undefined && !o.width && !o.height ? pageOwnSize(input.html, frame) ?? (o.place && pageOwnSize(input.html, project.settings)) : undefined;
  const width = o.width ?? own?.width ?? templatePage?.width ?? basedPage?.width ?? frame.width;
  const height = o.height ?? own?.height ?? templatePage?.height ?? basedPage?.height ?? frame.height;
  if (own && (own.width !== frame.width || own.height !== frame.height)) notices.push(`Drew the page at the ${own.width}×${own.height} it sets out for itself${o.place ? "" : ", filling the video"}.`);
  // The page is drawn at the video's resolution, however many pixels it is laid out in: a page laid out at 1920×1080
  // in a 4K project is drawn at 3840×2160, as a browser draws it on a sharper screen, rather than enlarged after.
  const outputScale = Math.min(project.settings.width / width, project.settings.height / height);
  const scale = Math.max(1, outputScale);
  const duration = o.duration ?? fromStyle?.graphic.duration ?? drawnSeconds;
  if (!duration) throw badRequest("missing_duration", "Say how many seconds the graphic lasts.");
  // How much of the page's own time plays in `duration`. A stretched graphic keeps its pace when its words or length
  // change, unless it is asked to play by its own clock; a new page has one of its own.
  const animationSeconds = o.retime === "stretch" ? originalSeconds
    : !o.retime && previous?.animationSeconds && drawnSeconds && input.html === undefined ? previous.animationSeconds * (duration / drawnSeconds)
    : undefined;

  let resolvedHtml: string;
  let captures: string[] = [];
  if (input.html !== undefined) {
    resolvedHtml = input.html;
    captures = htmlCaptureSlots(resolvedHtml);
  } else if (based && !o.fields && !o.replacements && (o.retime === "stretch" || (!o.name && o.duration === undefined))) {
    // Keep the original clock and literal page content when only replaying or stretching it.
    resolvedHtml = await readFile(based.page, "utf8").catch(() => { throw notFound("graphic page"); });
    captures = htmlCaptureSlots(resolvedHtml);
  } else if (fromStyle || based) {
    // Asked for again with only a new length, size or name, it is the same page (five such calls refused, 2026-12-15).
    if (!fromStyle && !o.fields && !o.replacements && [o.duration, o.width, o.height].every(asked => asked === undefined)) {
      notices.push("Drew the same page again, with nothing on it changed. Send `fields`, `replacements` or a page to change what it shows.");
    }
    const page = fromStyle ? fromStyle.graphic.html! : await readFile(based!.page, "utf8").catch(() => { throw notFound("graphic page"); });
    const name = fromStyle ? fromStyle.graphic.name : based!.media.name;
    const fill = (html: string, values: typeof o.fields) => instantiateGraphicTemplate(html, {
      fields: values,
      replacements: o.replacements,
      textOnlyReplacements: !!design,
      duration: animationSeconds ?? duration,
      title: o.name,
    });
    let fields = o.fields, instantiated = fill(page, fields);
    // A picture drawn from a saved design has its `{{blanks}}` filled in. Each is put back with what it holds, so the
    // fields named here change and the rest of the picture stays as it was drawn.
    if (instantiated.unknownFields.length && !fromStyle && saved?.html?.includes("{{")) {
      const { html, values } = restoreGraphicTemplate(saved.html, page);
      fields = { ...values, ...o.fields };
      instantiated = fill(html, fields);
    }
    if (instantiated.unknownFields.length) {
      const valid = instantiated.slots.map(s => s.name).join(", ");
      throw badRequest(
        "unknown_graphic_fields",
        `Unknown field(s) ${instantiated.unknownFields.map(f => quote(f)).join(", ")} for "${name}". ${valid ? `Available slots: ${valid}.` : "This template has no named slots; use replacements instead."}`,
      );
    }
    if (instantiated.unmatchedReplacements.length) {
      throw badRequest(
        "unmatched_replacements",
        `Replacement text not found in "${name}": ${instantiated.unmatchedReplacements.map(r => quote(r)).join(", ")}.` +
        (design ? " A saved design's layout and motion are protected. Remove those replacements and fill its fields or replace visible text only." : ""),
      );
    }
    if (design && fields) captures = captureFields(fields, instantiated.appliedFields, notices);
    // A page of the model's own can show braces on purpose, as code does.
    if (design && instantiated.unfilled.length) {
      notices.push(`The graphic still shows ${instantiated.unfilled.map(name => `{{${name}}}`).join(", ")}. Give each placeholder a value in fields, or an empty one to leave it out.`);
    }
    resolvedHtml = instantiated.html;
  } else {
    throw badRequest("missing_page", "Send the graphic's page as html, or pass styleGuideId and graphicId to instantiate a saved style graphic.");
  }
  // A revision keeps the timing of the design it was drawn from, unless it is asked to play another way or was stretched before.
  const hold = !o.retime && !animationSeconds && made && Math.abs(made - duration) > 1 / fps ? { ...saved!.hold!, made } : undefined;
  const moves = hold && hold.start + hold.made - hold.end;
  const stillFitted = hold && { made: hold.made, ...(moves! > duration && { pace: round2(moves! / duration) }) };
  return { input, based, fromStyle, previous, design, fps, notices, width, height, outputScale, scale, duration, animationSeconds, ...(hold && { hold, stillFitted }), resolvedHtml, captures };
}

function executePreparedGraphic(
  ctx: Ctx,
  project: Project,
  prepared: PreparedProjectGraphic,
  user: User | null,
  checkAttempt: () => void,
  signal: AbortSignal,
  hooks?: GraphicExecutionHooks,
): Promise<GraphicRenderResponse> {
  const { input, based, fromStyle, previous, design, fps, notices, width, height, outputScale, scale, duration, hold, stillFitted, resolvedHtml, captures } = prepared;
  const o = input.options;
  return graphicLane(ctx).run(signal, async () => {
    checkAttempt();
    ctx.paths.ensureProject(project.id);
    await mkdir(ctx.paths.tmp, { recursive: true, mode: 0o700 });
    if (!input.previewOnly) await relieveDiskSpaceIfLow(ctx, project.id).catch(() => undefined);
    await assertDiskSpace(ctx.paths.tmp, GRAPHIC_MIN_FREE_BYTES, "render this graphic", ctx.options.env);
    const sourceId = newId("gfx");
    const work = join(ctx.paths.tmp, `graphic-${randomUUID()}`);
    const folder = input.previewOnly ? join(work, "page") : join(ctx.paths.graphics(project.id), sourceId);
    await mkdir(work, { recursive: true, mode: 0o700 });
    let kept = false;
    let releaseDrawing: (() => void) | undefined;
    const besideChecks = new AbortController();
    const besideWork: Promise<unknown>[] = [];
    const early = AbortSignal.any([signal, besideChecks.signal]);
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if (based) await copyFiles(dirname(based.page), folder);
      await writeAssets(folder, input.assets);
      const copies = new Map<string, string>();
      const html = await adoptLinkedFiles(resolvedHtml, folder, [ctx.paths.project(project.id), ctx.paths.styleGuidesLibrary], copies);
      await convertUnreadablePictures(ctx, folder, signal);
      const sources = new Set(previous?.sourcePictures);
      for (const value of captures) {
        const copy = copies.get(value);
        if (copy) { sources.add(copy); continue; }
        // A file sent with the page is kept by its path inside the folder, which the page may spell with "./".
        try {
          const sent = assetPath(value);
          if (input.assets.has(sent) || (based && (await stat(join(folder, sent)).catch(() => null))?.isFile())) sources.add(sent);
        } catch { /* not a path inside the folder */ }
      }
      const sourcePictures = [...sources].sort();
      const name = (o.name ?? fromStyle?.graphic.name ?? based?.media.name ?? "Graphic").replace(/\.(?:mov|mp4|png)$/i, "");
      const params = { width, height, scale, fps, duration, outputScale, sourcePictures, design, name, hold,
        ...(o.shownAt && { shownAt: Math.round(o.shownAt * 100) / 100 }),
        animationSeconds: prepared.animationSeconds, canvas: [project.settings.width, project.settings.height] };
      const renderHash = await computeGraphicRenderHash(folder, html, params, signal);
      if (!input.previewOnly) {
        releaseDrawing = await claimDrawing(join(ctx.paths.graphics(project.id), renderHash), signal);
        checkAttempt();
      }
      // A revision needs its editable page and files as well as its finished picture. Damaged copies are cache misses.
      for (const existing of ctx.repos.projects.listMedia(project.id)) {
        if (existing.kind !== "graphic" || existing.storage === "linked" || existing.status === "ingesting" || existing.status === "failed" ||
            !existing.graphic?.source || existing.graphic.renderHash !== renderHash) continue;
        const existingPage = await fileInDirectoryAsync(ctx.paths.project(project.id), existing.graphic.source);
        if (!existingPage) continue;
        let artifact: string | undefined;
        try {
          if (await readFile(existingPage, "utf8") !== html ||
              await computeGraphicRenderHash(dirname(existingPage), html, params, signal) !== renderHash) continue;
          artifact = await resolveMediaFileAsync(ctx.paths.media(project.id), existing, signal);
          if (!artifact || !await matchesGraphic(artifact, existing, signal)) continue;
        } catch (error) {
          signal.throwIfAborted();
          if (isOutOfDiskError(error)) throw error;
          ctx.log(`[graphics] graphic-unreadable project=${logId(project.id)} media=${logId(existing.id)}: ${clip(errorMessage(error))}`);
          continue;
        }
        const { checkAt, checkVersion, checks, timingNotices, text } = await collectGraphicChecks(ctx, project, artifact, o, { fps, duration }, input.taskId, signal);
        ctx.log(`[graphics] graphic-reused task=${input.taskId ? logId(input.taskId) : "none"} project=${logId(project.id)} media=${logId(existing.id)}${fromStyle ? ` style=${logId(fromStyle.guide.id)}/${logId(fromStyle.graphic.id)}` : ""}`);
        return {
          missingFonts: [],
          problems: [
            ...notices, ...(existing.graphic.readabilityWarnings ?? []),
            ...(existing.graphic.identicalFrames ? [noMotion(duration)] : []), ...timingNotices,
          ],
          checks, ...(!text && { textUnread: ["height" as const] }),
          ...(existing.graphic.highlights && { highlights: existing.graphic.highlights }), ...(o.keepClear && { keepClear: o.keepClear }),
          ...(checkAt !== undefined && { checkAt, checkVersion }),
          width, height, fps, duration, ...(stillFitted && { stillFitted }),
          renderMs: 0,
          reused: true,
          ...(input.previewOnly ? { previewOnly: true as const } : { media: existing, source: existingPage }),
        };
      }

      const page = join(folder, "index.html");
      await writeFile(page, html);

      const pictureCheck = sourcePictureWarnings(sourcePictures, !design, width, height, outputScale);
      const assetMeta = await loadScreenshotAssetMeta(ctx, project, folder);
      const readability = createScreenshotReadabilityTracker(assetMeta, width, height);
      const parts = heldParts({ width, height }), marks = restingMarks();
      const shortened = shortenedText(), own = new Set<string>();
      let pictured = false;

      const textIssues = new Map<string, string>();
      const noticed = new Map<string, string>();
      const notice = (key: string, message: string) => { if (!noticed.has(key)) noticed.set(key, message); };
      let samplePlan: ReturnType<typeof planGraphicChecks> | undefined;
      let largest: GraphicImageSample | undefined;
      const drawn = await renderGraphic({
        htmlFile: page, width, height, scale, fps, duration, ...(hold && { hold }), ...(prepared.animationSeconds && { clockScale: prepared.animationSeconds / duration }), output: join(work, "graphic.mov"), autoFormat: true, chromePath: chrome(ctx), signal, room: () => graphicRoom(ctx),
        checkImages: (samples: GraphicImageSample[], at: number) => {
          pictureCheck.observe(samples);
          if (input.previewOnly) {
            for (const image of samples) {
              if (!largest || image.width * image.height > largest.width * largest.height) largest = image;
            }
          }
          readability.observeImages(samples);
          parts.observe(samples, at);
          marks.shown(samples, at);
          pictured ||= samples.length > 0;
        },
        reportText: (issue, time) => {
          if (textIssues.size < 12 && !textIssues.has(issue)) textIssues.set(issue, `${time.toFixed(2)} s · ${issue}`);
        },
        checkLegibility: (sample: GraphicLegibilitySample, at: number) => {
          checkGraphicLegibility(sample, { isCustom: !design, report: notice });
          marks.observe(sample.marks, at);
          readability.observeLegibility(sample);
          shortened.observe(sample);
          if (sample.ownText) own.add(sample.ownText);
        },
        onProgress: hooks?.onProgress,
      }, () => {
        samplePlan ??= planGraphicChecks(ctx, project, o, { fps, duration });
        return samplePlan.checkTimes;
      }, input.previewOnly ? "preview" : undefined);
      const fewFrames = input.previewOnly === true;
      const slicing: ReturnType<typeof slicedText> = drawn.missingFonts.length ? Promise.resolve({ notes: [] }) : slicedText(ctx, project, folder, parts.held(duration, fewFrames), marks, duration, fewFrames, signal);
      const identicalFrames = Boolean(drawn.identicalFrames && (design || drawn.hasAnimationHook) && drawn.frames > 1);
      const format = drawn.format ?? "mov";
      samplePlan ??= planGraphicChecks(ctx, project, o, { fps, duration });
      const planned = samplePlan.checkTimes;
      // What adding the graphic needs doesn't wait for its text or check pictures.
      let settling: ReturnType<typeof settledGraphic> | undefined;
      let movieReady: ReturnType<typeof prepareGraphicMovie> | undefined;
      const adding = !input.previewOnly && drawn.format !== "checks" && !drawn.missingFonts.length ? drawn.output : undefined;
      if (adding !== undefined && format === "mov") {
        movieReady = prepareGraphicMovie(adding, work, early);
        besideWork.push(movieReady.catch(() => undefined));
      }
      const { checkAt, checkVersion, checks, timingNotices, text } =
        await collectGraphicChecks(ctx, project, drawn.output, o, { fps, duration }, input.taskId, signal, samplePlan, adding === undefined ? undefined : coverage => {
          settling = settledGraphic(adding, format, coverage, planned,
            { duration, fps, holds: drawn.holds, askedTimes: o.checkTimes, resolvedHtml, size: project.settings }, early);
          besideWork.push(settling.catch(() => undefined));
        });
      const sliced = await slicing;
      const readabilityWarnings = drawn.missingFonts.length ? [] : [
        ...pictureCheck.warnings(), ...noticed.values(), ...(text ? smallTextNotes(text, own, project.settings, o.shownAt) : []),
        ...readability.warnings(), ...textIssues.values(), ...shortened.notes(fewFrames), ...sliced.notes,
      ];
      notices.push(...readabilityWarnings);
      if (identicalFrames) notices.push(fewFrames ? "The sampled frames were identical. Motion between checks is unverified." : noMotion(duration));
      const textUnread = drawn.missingFonts.length ? [] : [...(!text && (own.size > 0 || pictured) ? ["height" as const] : []), ...(sliced.unread ? ["pictures" as const] : [])];
      const base = { missingFonts: drawn.missingFonts, ...(drawn.installedFonts.length && { installedFonts: drawn.installedFonts }), problems: [...notices, ...timingNotices, ...drawn.problems], checks, ...(textUnread.length && { textUnread }), ...(sliced.highlights && { highlights: sliced.highlights }), ...(o.keepClear && { keepClear: o.keepClear }), ...(checkAt !== undefined && { checkAt, checkVersion }),
        width, height, fps, duration, ...(stillFitted && { stillFitted }), renderMs: drawn.elapsedMs };
      const drawnLine = `task=${input.taskId ? logId(input.taskId) : "none"} project=${logId(project.id)} ${duration}s ${width}x${height}${scale !== 1 ? ` drawn-at=${Math.round(width * scale)}x${Math.round(height * scale)}` : ""}@${fps} format=${format} drawn in ${humanDuration(drawn.elapsedMs)}${fromStyle ? ` style=${logId(fromStyle.guide.id)}/${logId(fromStyle.graphic.id)}` : ""}${drawn.problems.length ? ` problems=${drawn.problems.length}` : ""}`;
      if (input.previewOnly) {
        const layout = drawn.format === "checks" ? drawn.layout : undefined;
        if (layout && (layout.rootWidth !== width || (layout.rootHeight ?? height) !== height)) {
          base.problems.push(`The template root is ${layout.rootWidth}${layout.rootHeight === undefined ? " CSS pixels wide" : `×${layout.rootHeight} CSS pixels`} in a ${width}×${height} viewport. Check the scale before reusing this layout. The width and height inputs set the viewport without reducing output resolution.`);
        }
        return { ...base, previewOnly: true, layout: {
          ...layout,
          pixelWidth: Math.round(width * scale), pixelHeight: Math.round(height * scale),
          ...(largest && {
            largestImageWidthPercent: Math.round(100 * largest.width / width),
            largestImageHeightPercent: Math.round(100 * largest.height / height),
          }),
        } };
      }
      if (drawn.format === "checks" || drawn.missingFonts.length) {
        ctx.log(`[graphics] graphic-not-added ${drawnLine} missing-fonts=${drawn.missingFonts.length}: the editor chooses a font`);
        return base;
      }

      const artifact = drawn.output;
      const { fullFrame, box, opaqueShares, fadesIn, fadesOut } = await settling!;
      const source = relative(ctx.paths.project(project.id), page).split(sep).join("/");
      const mediaName = `${name}.${format}`;
      const movie = await movieReady;
      const hash = movie?.hash ?? await ctx.render.hashFile(artifact, undefined, signal);
      const media = await ingestMedia(ctx, project, { type: "upload", path: movie?.path ?? artifact, hash }, {
        name: mediaName, kind: "graphic", checkAttempt,
        transcription: { provider: undefined, revision: 0, signal },
        by: { by: "agent", name: o.provenance?.name ?? user?.name, model: o.provenance?.model, prompt: o.provenance?.prompt, taskId: input.taskId, createdAt: now() },
        uploadedBy: user?.id,
      });
      const graphic = {
        source,
        ...(prepared.animationSeconds && { animationSeconds: prepared.animationSeconds }),
        // Page errors and failed resources can be transient. An incomplete drawing must never mask a retry.
        ...(!drawn.problems.length && { renderHash }),
        ...design,
        ...(sourcePictures.length && { sourcePictures }),
        ...(identicalFrames && { identicalFrames: true }),
        ...(readabilityWarnings.length && { readabilityWarnings }),
        ...(sliced.highlights && { highlights: sliced.highlights }),
        ...(drawn.holds?.length && format !== "png" && { holds: drawn.holds }),
        ...(scale !== 1 && { page: { width, height } }),
        ...(format === "png" && { duration }),
        ...(fullFrame && { fullFrame: true }),
        ...(!fullFrame && opaqueShares.length > 0 && { opaqueShare: Math.max(...opaqueShares) }),
        ...(box && { box }),
        ...(fadesIn && { fadesIn: true }),
        ...(fadesOut && { fadesOut: true }),
      };
      const { size, mtimeMs, ctimeMs } = await stat(join(ctx.paths.media(project.id), media.path));
      const saved = ctx.db.transaction(() => {
        const current = ctx.repos.projects.getMedia(media.id);
        if (!current) throw conflict("graphic_removed", "The graphic was removed while it was being added.");
        const { projectId: _p, status, error, ...asset } = current;
        const stored = ctx.repos.projects.putMedia(project.id, { ...asset, fingerprintStamp: { size, mtimeMs, ctimeMs }, graphic }, status, error);
        ctx.bus.publish({ type: "media.updated", projectId: project.id, media: stored });
        return stored;
      }, "immediate")();
      kept = true;
      ctx.log(`[graphics] graphic-added ${drawnLine} media=${logId(saved.id)}${based ? ` based-on=${logId(based.media.id)}` : ""}`);
      return { ...base, media: await ready(ctx, saved.id) ?? saved, source: page };
    } catch (error) {
      if (isOutOfDiskError(error)) throw outOfDiskError("render this graphic");
      throw error;
    } finally {
      // Nothing may still be reading or writing in `work` when it goes.
      if (besideWork.length) {
        besideChecks.abort();
        await Promise.all(besideWork);
      }
      releaseDrawing?.();
      if (!kept && !input.previewOnly) await removeTemporary(folder);
      await removeTemporary(work);
    }
  }, { token: hooks?.token, onStart: hooks?.onStart });
}

/**
 * Draw a graphic and add it to the project's media as a graphic with alpha. A graphic whose page asks for a font that
 * isn't there is drawn for the checks and not added: the editor decides between adding the font and a fallback.
 * When `styleGuideId` + `graphicId` are provided, the saved HTML template is instantiated server-side with `fields`
 * and/or `replacements` so the caller never has to resend or redraw the template HTML from scratch.
 */
export async function renderProjectGraphic(ctx: Ctx, project: Project, input: GraphicInput, user: User | null, checkAttempt: () => void, signal: AbortSignal): Promise<GraphicRenderResponse> {
  const prepared = await prepareProjectGraphic(ctx, project, input);
  return executePreparedGraphic(ctx, project, prepared, user, checkAttempt, signal);
}

/** Maximum seconds an HTTP request may wait for a graphic render job before returning HTTP 202 (under Node's 300 s headers timeout). */
const MAX_GRAPHIC_WAIT_SECONDS = 240;
/** How long completed graphic render jobs remain collectible by `jobId`. */
const FINISHED_GRAPHIC_JOB_TTL_MS = 15 * 60_000;
const MAX_FINISHED_GRAPHIC_JOBS = 32;

export type GraphicRenderJobOutcome =
  | { done: true; result: GraphicRenderResponse }
  | { done: false; pending: GraphicRenderPending };

interface GraphicRenderJob {
  id: string;
  projectId: string;
  token: symbol;
  createdAt: number;
  state: "queued" | "rendering" | "done" | "failed";
  progress?: number;
  result?: GraphicRenderResponse;
  error?: unknown;
  finishedAt?: number;
  done: Promise<void>;
}

const graphicRenderJobs = new WeakMap<Ctx, Map<string, GraphicRenderJob>>();
function jobStore(ctx: Ctx): Map<string, GraphicRenderJob> {
  let jobs = graphicRenderJobs.get(ctx);
  if (!jobs) {
    jobs = new Map();
    graphicRenderJobs.set(ctx, jobs);
  }
  return jobs;
}

function pruneFinishedGraphicJobs(jobs: Map<string, GraphicRenderJob>) {
  const cutoff = Date.now() - FINISHED_GRAPHIC_JOB_TTL_MS;
  const finished: GraphicRenderJob[] = [];
  for (const job of jobs.values()) {
    if (job.finishedAt === undefined) continue;
    if (job.finishedAt < cutoff) jobs.delete(job.id);
    else finished.push(job);
  }
  if (finished.length > MAX_FINISHED_GRAPHIC_JOBS) {
    finished.sort((a, b) => a.finishedAt! - b.finishedAt!);
    for (const old of finished.slice(0, finished.length - MAX_FINISHED_GRAPHIC_JOBS)) jobs.delete(old.id);
  }
}

/** Parse optional `?wait=<seconds>` query parameter; returns undefined when omitted, else clamped ms. */
export function parseGraphicWaitMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw badRequest("bad_wait", "wait must be a finite number of seconds.");
  return Math.max(0, Math.min(MAX_GRAPHIC_WAIT_SECONDS, parsed)) * 1000;
}

function describePendingGraphicJob(ctx: Ctx, job: GraphicRenderJob): GraphicRenderPending {
  const status = job.state === "rendering" ? "rendering" : "queued";
  const queuePosition = status === "queued" ? Math.max(1, graphicLane(ctx).queuePosition(job.token)) : 0;
  return {
    status,
    jobId: job.id,
    queuePosition,
    elapsedSeconds: Math.round(((Date.now() - job.createdAt) / 1000) * 10) / 10,
    ...(status === "rendering" && job.progress !== undefined && { progress: job.progress }),
  };
}

function settledGraphicJob(job: GraphicRenderJob): { done: true; result: GraphicRenderResponse } | undefined {
  if (job.state === "done") return { done: true, result: job.result! };
  if (job.state === "failed") throw job.error;
  return undefined;
}

async function waitForGraphicJob(ctx: Ctx, job: GraphicRenderJob, waitMs: number, reqSignal: AbortSignal): Promise<GraphicRenderJobOutcome> {
  const before = settledGraphicJob(job);
  if (before) return before;
  if (waitMs > 0) {
    reqSignal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        job.done,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(reqSignal.reason);
          reqSignal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) reqSignal.removeEventListener("abort", onAbort);
    }
  }
  return settledGraphicJob(job) ?? { done: false, pending: describePendingGraphicJob(ctx, job) };
}

/**
 * Start a graphic render job decoupled from the caller's HTTP timeout, and wait up to `waitMs` for it to finish.
 * Queue wait time or a bounded wait expiry never aborts the underlying render — the caller collects it via `jobId`.
 */
export async function startGraphicRenderJob(
  ctx: Ctx,
  project: Project,
  input: GraphicInput,
  user: User | null,
  checkAttempt: () => void,
  waitMs: number,
  reqSignal: AbortSignal,
  attempt?: TaskAttempt,
): Promise<GraphicRenderJobOutcome> {
  const prepared = await prepareProjectGraphic(ctx, project, input);
  const jobs = jobStore(ctx);
  pruneFinishedGraphicJobs(jobs);

  const id = newId("grj");
  const token = Symbol(id);
  const controller = new AbortController();
  const projectSignal = ctx.projectSignal(project.id);
  const abortJob = (reason?: unknown) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const onProjectAbort = () => abortJob(projectSignal.reason);
  if (projectSignal.aborted) abortJob(projectSignal.reason);
  else projectSignal.addEventListener("abort", onProjectAbort, { once: true });

  const taskId = attempt?.taskId;
  const startedAt = attempt?.startedAt;
  const onTaskEvent = taskId
    ? (event: { type: string; task?: { id: string; state: string; startedAt?: string } }) => {
        if (event.type !== "task.updated" || !event.task || event.task.id !== taskId) return;
        const superseded = Boolean(startedAt && event.task.startedAt && event.task.startedAt !== startedAt);
        if (superseded || event.task.state === "cancelled" || event.task.state === "failed" || event.task.state === "done") {
          abortJob(new Error(`Task ${taskId} ended while rendering graphic.`));
        }
      }
    : undefined;
  if (onTaskEvent) {
    ctx.bus.on("ws", onTaskEvent);
    const current = ctx.repos.tasks.get(taskId!);
    if (current) onTaskEvent({ type: "task.updated", task: current });
  }

  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const job: GraphicRenderJob = {
    id,
    projectId: project.id,
    token,
    createdAt: Date.now(),
    state: "queued",
    done,
  };
  jobs.set(id, job);

  const runPromise = executePreparedGraphic(ctx, project, prepared, user, checkAttempt, controller.signal, {
    token,
    onStart: () => {
      if (job.state === "queued") job.state = "rendering";
    },
    onProgress: fraction => {
      job.progress = Math.max(0, Math.min(1, Math.round(fraction * 1000) / 1000));
    },
  }).then(
    result => {
      job.state = "done";
      job.result = result;
      job.finishedAt = Date.now();
    },
    error => {
      job.state = "failed";
      job.error = error;
      job.finishedAt = Date.now();
    },
  ).finally(() => {
    projectSignal.removeEventListener("abort", onProjectAbort);
    if (onTaskEvent) ctx.bus.off("ws", onTaskEvent);
    pruneFinishedGraphicJobs(jobs);
    resolveDone();
  });
  void ctx.track(runPromise, project.id);

  return waitForGraphicJob(ctx, job, waitMs, reqSignal);
}

/** Wait up to `waitMs` for a previously started graphic render job in `projectId`. */
export async function waitGraphicRenderJob(
  ctx: Ctx,
  projectId: string,
  jobId: string,
  waitMs: number,
  reqSignal: AbortSignal,
): Promise<GraphicRenderJobOutcome> {
  const jobs = jobStore(ctx);
  pruneFinishedGraphicJobs(jobs);
  const job = jobs.get(jobId);
  if (!job || job.projectId !== projectId) throw notFound("graphic render job");
  return waitForGraphicJob(ctx, job, waitMs, reqSignal);
}

/** The media once its import has finished, which for a graphic takes a moment. */
async function ready(ctx: Ctx, mediaId: string) {
  for (let i = 0; i < 100; i++) {
    const media = ctx.repos.projects.getMedia(mediaId);
    if (!media || media.status !== "ingesting") return media ?? undefined;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return ctx.repos.projects.getMedia(mediaId) ?? undefined;
}

/** A graphic's page, to read or revise. */
export async function graphicSource(ctx: Ctx, projectId: string, mediaId: string) {
  const { media, page } = graphicMedia(ctx, projectId, mediaId);
  const html = await readFile(page, "utf8").catch(() => { throw notFound("graphic page"); });
  const files = (await listFiles(dirname(page))).filter(f => f !== "index.html");
  return {
    mediaId, name: media.name, html, source: page, files, duration: media.duration || media.graphic?.duration,
    width: media.graphic?.page?.width ?? media.width, height: media.graphic?.page?.height ?? media.height, fps: media.fps,
  };
}

async function listFiles(folder: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (e.isDirectory()) out.push(...await listFiles(join(folder, e.name), `${prefix}${e.name}/`));
    else out.push(prefix + e.name);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading an attachment or the style guide
// ---------------------------------------------------------------------------

const WORD_XML_LIMIT = 8 * 1024 * 1024;
const DOCUMENT_TEXT_LIMIT = 200_000;

function wordText(xml: string) {
  // Read only the main document. Never follow links or resolve external entities, macros or embedded files.
  if (xml.includes("<!DOCTYPE") || xml.includes("<!ENTITY") || !/<w:document[\s>]/.test(xml) || !xml.includes("</w:document>"))
    throw new Error("Invalid Word document");
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", apos: "'", quot: '"' };
  function decodeText(text: string) {
    return text.replace(/&(amp|lt|gt|apos|quot|#\d+|#x[0-9a-fA-F]+);/g, (_, entity: string) => {
      if (!entity.startsWith("#")) return entities[entity]!;
      const value = entity[1] === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : "\uFFFD";
    });
  }
  // Formatting often splits one word across several runs. Separate only explicit breaks, tabs and paragraphs.
  let text = "", inRun = false;
  const tokens = /<!--|<w:t(?:\s[^<>]*)?>([^<]*)<\/w:t>|<(\/?w:[\w-]+)(?:\s[^<>]*)?\/?>/g;
  for (let token; (token = tokens.exec(xml));) {
    if (token[0] === "<!--") {
      const end = xml.indexOf("-->", tokens.lastIndex);
      if (end < 0) throw new Error("Unclosed comment");
      tokens.lastIndex = end + 3;
    } else if (token[1] !== undefined) text += decodeText(token[1]);
    else if (token[2] === "w:t" && !token[0].endsWith("/>")) throw new Error("Unclosed text run");
    else if (token[2] === "w:r") inRun = true;
    else if (token[2] === "/w:r") inRun = false;
    else if (token[2] === "/w:p" || token[2] === "w:br" || token[2] === "w:cr") text += "\n";
    else if (inRun && token[2] === "w:tab") text += "\t";
    if (text.length >= DOCUMENT_TEXT_LIMIT) break;
  }
  return text.slice(0, DOCUMENT_TEXT_LIMIT).trim();
}

async function readWordScript(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const archive = await openZip(path);
    try {
      const bytes = await archive.read("word/document.xml", WORD_XML_LIMIT);
      signal?.throwIfAborted();
      return wordText(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } finally { await archive.close(); }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof HttpError && (error.code === "kit_file_too_large" || error.code === "kit_too_large"))
      throw new HttpError(413, "docx_too_large", "This Word document is too large to read. Try a shorter script or a plain text file.");
    throw badRequest("docx_unreadable", "Scarlet couldn’t read this Word document. Save it as an unprotected .docx file and try again.");
  }
}

const TEXT_TYPES = /^text\/|json|svg|xml|yaml/;
const IMAGE_TYPES = /^image\/(png|jpeg|webp|gif)$/;
const CONVERTIBLE_IMAGE_TYPES = /^image\/(heic|heif|avif|bmp|tiff)$/;
const MEDIA_TYPES = /^(audio|video)\/|application\/mxf/;
/** Pages drawn in one read. */
export const MAX_DOCUMENT_PAGES = 8;

export interface DocumentRead {
  name: string;
  /** Where it is on disk, for a harness that reads files. */
  path: string;
  size: number;
  mime?: string;
  text?: string;
  /** For a PDF: how many pages it has, when that can be read, and pictures of the pages asked for. */
  pageCount?: number;
  pages?: Array<{ page: number; jpeg: string }>;
  image?: { mime: string; data: string };
  /** Probed details for an attached audio or video file. */
  media?: { kind: string; duration?: number; width?: number; height?: number; fps?: number; hasAudio?: boolean };
}

/** Read a file on disk as something a model can inspect: text, image, PDF pages, probed audio/video, or metadata + path. */
export async function readFileDocument(ctx: Ctx, path: string, name: string, pages?: number[], signal?: AbortSignal): Promise<DocumentRead> {
  const info = await stat(path);
  const mime = mimeFor(name);
  const base: DocumentRead = { name, path, size: info.size, ...(mime && { mime }) };
  if (mime === WORD_MIME) return { ...base, text: await readWordScript(path, signal) };
  if (mime && TEXT_TYPES.test(mime)) return { ...base, text: (await readFile(path, "utf8")).slice(0, DOCUMENT_TEXT_LIMIT) };
  if (mime && IMAGE_TYPES.test(mime)) {
    if (info.size <= 4 * 1024 * 1024) return { ...base, image: { mime, data: (await readFile(path)).toString("base64") } };
    const jpeg = await ctx.render.extractFrame(path, 0, { width: 1600, signal });
    return { ...base, image: { mime: "image/jpeg", data: jpeg.toString("base64") } };
  }
  if (mime && CONVERTIBLE_IMAGE_TYPES.test(mime)) {
    if (await isUnreadableTiff(path)) return base;
    const jpeg = await ctx.render.extractFrame(path, 0, { width: 1600, signal }).catch(() => null);
    return jpeg ? { ...base, image: { mime: "image/jpeg", data: jpeg.toString("base64") } } : base;
  }
  if (mime === "application/pdf") {
    const wanted = pages?.length ? pages.filter(n => Number.isInteger(n) && n >= 1).slice(0, MAX_DOCUMENT_PAGES) : [1, 2, 3, 4, 5, 6];
    const { pageCount, pages: rendered } = await renderPdfDocument(path, wanted, { signal });
    return { ...base, pageCount, pages: rendered.map(({ page, jpeg }) => ({ page, jpeg: jpeg.toString("base64") })) };
  }
  if (mime && MEDIA_TYPES.test(mime)) {
    const probed = await ctx.render.probeMedia(path, signal).catch(() => null);
    if (!probed) return base;
    const media = {
      kind: probed.kind,
      ...(probed.duration !== undefined && { duration: probed.duration }),
      ...(probed.width !== undefined && { width: probed.width }),
      ...(probed.height !== undefined && { height: probed.height }),
      ...(probed.fps !== undefined && { fps: probed.fps }),
      hasAudio: probed.hasAudio,
    };
    const previewAt = probed.duration > 0 ? Math.min(1, probed.duration * 0.25) : 0;
    const frame = probed.kind === "video" ? await ctx.render.extractFrame(path, previewAt, { width: 960, signal }).catch(() => null) : null;
    return { ...base, media, ...(frame && { image: { mime: "image/jpeg", data: frame.toString("base64") } }) };
  }
  return base;
}

/** An attachment, or the project's style guide, as something a model can read: its text, its pages or its picture. */
export async function readDocument(ctx: Ctx, projectId: string, ref: { attachmentId?: string; styleGuide?: boolean; pages?: number[] }, signal?: AbortSignal): Promise<DocumentRead> {
  let path: string, name: string;
  if (ref.styleGuide) {
    const guide = ctx.repos.projects.header(projectId)?.styleGuide;
    if (!guide) throw notFound("style guide");
    const file = styleGuidePath(ctx, projectId, guide);
    if (!file) return { name: guide.name, path: "", size: guide.text?.length ?? 0, mime: "text/plain", text: guide.text ?? "" };
    path = file; name = basename(file);
  } else {
    const found = ref.attachmentId ? await findAttachment(ctx, projectId, ref.attachmentId) : null;
    if (!found) throw notFound("attachment");
    path = found.path; name = found.attachment.name;
  }
  return readFileDocument(ctx, path, name, ref.pages, signal);
}
