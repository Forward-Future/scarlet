/**
 * Reusable visual style guides: library-wide design direction, fonts/logos/assets, and rendered 16:9 previews
 * referenced automatically (as the Default style) or explicitly via @name in chat and skills.
 */
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { ChromeNotFound, findChrome, logConversionOf, lutProblem, renderGraphicStill, resolveMediaFileAsync } from "@scarlet/render";
import {
  dbToLinearGain,
  extractGraphicSlots,
  findBuiltInStyleSound,
  parseStyleGuideDefinitionJson,
  serializeStyleGuideDefinition,
  slugifyStyleGuideName,
  StyleGuidePreviewBackdrop,
  StyleGuideRecord,
  synthesizeBuiltInSfxWav,
  isAsideTask,
  isHandOff,
  styleGuideMentions,
  type ActiveStyleGuide,
  type CreateStyleGuideRequest,
  type ImportStyleGuideMediaRequest,
  type ImportStyleGuideSoundRequest,
  type SetStyleGuidePreviewBackdropRequest,
  type StyleGuideAsset,
  type StyleGuideColorLook,
  type StyleGuideGraphic,
  type StyleGuideGraphicKind,
  type StyleGuidePreviewRenderRequest,
  type StyleGuidePreviewRenderResponse,
  type StyleGuidePreviewSourceClip,
  type StyleGuidePreviewSourceProject,
  type StyleGuideShot,
  type StyleGuideSound,
  type StyleGuideTransition,
  type Task,
  type UpdateStyleGuideRequest,
  type User,
} from "@scarlet/shared";
import { clipEnd, mergeRanges, newId, type Author, type CaptionStyle, type MediaAsset, type MediaKind, type Timeline, type TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { clip, humanDuration, throttledPerCtx } from "../logText.js";
import { errorMessage } from "../util.js";
import { actorFor, authorName, logActivity, quote } from "./activity.js";
import { ingestMedia } from "./ingest.js";
import { MAX_LUT_BYTES } from "./luts.js";
import { taskSkillContext, type StyleSkill } from "./skills.js";
import { FINISHED_TASK } from "./tasks.js";
import {
  adoptLinkedFiles,
  attachmentName,
  convertUnreadablePictures,
  MAX_ATTACHMENT_BYTES,
  mimeFor,
  readFileDocument,
  renderProjectGraphic,
  swapInFolder,
  type DocumentRead,
} from "./graphics.js";
import { eachText, localText, portableText, renameFiles } from "./styleFolder.js";

const SAFE_ID = /^[a-zA-Z0-9_-]+$/;
const PREVIEW_WIDTH = 1920;
const PREVIEW_HEIGHT = 1080;
const PREVIEW_OUTPUT_WIDTH = 1280;

const chrome = (ctx: Ctx) => findChrome(undefined, ctx.options.env ?? process.env);

/** The stretches of a version laid from the editor's saved shots and still framed as they were saved: the shot's name, and the kind of moment they keep it for. */
export function savedShotStretches(ctx: Ctx, timeline: Timeline): Array<{ start: number; end: number; name: string; when?: string }> {
  const laid = timeline.tracks.flatMap(t => t.kind === "video" && !t.hidden ? t.clips.filter(c => c.enabled !== false && c.shot) : []);
  if (!laid.length) return [];
  // One the editor has since taken out of their styles isn't their choice any more.
  return listStyleGuides(ctx).flatMap(g => g.shots ?? []).flatMap(shot => {
    // Where the speaker still is as the shot has them. A shot without them is its page, which can be one drawn for the moment.
    const own = (plays: "camera" | "screen") => shot.layers.findIndex(l => l.plays === plays && !l.copy), layer = own("camera") < 0 ? own("screen") : own("camera");
    const ranges: TimeRange[] = laid.filter(c => c.shot!.id === shot.id && c.shot!.layer === layer).map(c => ({ start: c.timelineIn, end: clipEnd(c) }));
    return mergeRanges(ranges, 0.05).map(({ start, end }) => ({ start, end, name: shot.name, ...(shot.when && { when: shot.when }) }));
  }).sort((a, b) => a.start - b.start || a.end - b.end);
}

export function listStyleGuides(ctx: Ctx): StyleGuideRecord[] {
  return ctx.repos.styleGuides.select("1=1", [], "is_default DESC, name COLLATE NOCASE ASC");
}

export function findDuplicateStyleGuide(ctx: Ctx, name: string, excludeId?: string): StyleGuideRecord | undefined {
  return ctx.repos.styleGuides
    .select("LOWER(name) = LOWER(?)", [name])
    .find(guide => guide.id !== excludeId);
}

/** Clear `isDefault` on any other style guide so only one default exists at a time. */
function clearOtherDefaults(ctx: Ctx, keepId?: string) {
  const others = ctx.repos.styleGuides.select("is_default = 1", []);
  for (const other of others) {
    if (other.id === keepId) continue;
    const saved = ctx.repos.styleGuides.put({ ...other, isDefault: false, updatedAt: now() });
    ctx.bus.publish({ type: "style_guide.updated", styleGuide: saved });
  }
}

/** Fill in probed asset dimensions, length, alpha and audio on file-backed graphics when omitted. */
function backfillGraphicsFromAssets(graphics: readonly StyleGuideGraphic[], assets: readonly StyleGuideAsset[]): StyleGuideGraphic[] {
  if (!graphics.length || !assets.length) return [...graphics];
  const byId = new Map(assets.map(a => [a.id, a]));
  return graphics.map(g => {
    const asset = g.assetId ? byId.get(g.assetId) : undefined;
    if (!asset) return g;
    return {
      ...g,
      ...(g.duration === undefined && asset.duration !== undefined && { duration: asset.duration }),
      ...(g.width === undefined && asset.width !== undefined && { width: asset.width }),
      ...(g.height === undefined && asset.height !== undefined && { height: asset.height }),
      ...(g.hasAlpha === undefined && asset.hasAlpha !== undefined && { hasAlpha: asset.hasAlpha }),
      ...(g.hasAudio === undefined && asset.hasAudio !== undefined && { hasAudio: asset.hasAudio }),
    };
  });
}

function validateColorReferences(look: StyleGuideColorLook | null | undefined, assets: readonly StyleGuideAsset[]) {
  for (const { assetId } of look?.references ?? []) {
    const asset = assets.find(a => a.id === assetId);
    if (!asset || !/\.(?:png|jpe?g)$/i.test(asset.name)
      || (asset.mime && !["image/png", "image/jpeg", "application/octet-stream"].includes(asset.mime))) {
      throw badRequest("invalid_color_reference", "Choose a JPEG or PNG attached to this style as its color reference.");
    }
  }
}

export function createStyleGuide(
  ctx: Ctx,
  user: User | null,
  body: CreateStyleGuideRequest,
  extra: { id?: string; source?: string; assets?: StyleGuideAsset[] } = {},
): StyleGuideRecord {
  const dup = findDuplicateStyleGuide(ctx, body.name);
  if (dup) throw conflict("style_guide_exists", `A style named "@${body.name}" already exists.`, { styleGuideId: dup.id });
  const ts = now();
  const isDefault = Boolean(body.isDefault);
  const assets = extra.assets ?? [];
  validateColorReferences(body.colorLook, assets);
  if (isDefault) clearOtherDefaults(ctx);
  const guide = StyleGuideRecord.parse({
    id: extra.id ?? newId("sg"),
    name: body.name,
    description: body.description?.trim() ?? "",
    instructions: body.instructions ?? "",
    ...(body.captionStyle !== undefined && { captionStyle: body.captionStyle }),
    isDefault,
    assets,
    transitions: body.transitions ?? [],
    graphics: backfillGraphicsFromAssets(body.graphics ?? [], assets),
    sounds: body.sounds ?? [],
    shots: body.shots ?? [],
    ...(body.colorLook && { colorLook: body.colorLook }),
    source: extra.source,
    createdAt: ts,
    updatedAt: ts,
  });
  const saved = ctx.repos.styleGuides.put(guide);
  ctx.bus.publish({ type: "style_guide.updated", styleGuide: saved });
  if (user) {
    logActivity(ctx, {
      projectId: null,
      actor: actorFor(user),
      type: "style_guide.created",
      summary: `${user.name} created the style ${quote("@" + saved.name)}`,
      data: { styleGuideId: saved.id },
    });
  }
  return saved;
}

export function updateStyleGuide(
  ctx: Ctx,
  user: User | null,
  existing: StyleGuideRecord,
  body: UpdateStyleGuideRequest & {
    assets?: StyleGuideAsset[];
    preview?: StyleGuideRecord["preview"];
    previewBackdrop?: StyleGuideRecord["previewBackdrop"] | null;
  },
  extra: { author?: Author } = {},
): StyleGuideRecord {
  const nextName = body.name ?? existing.name;
  const dup = findDuplicateStyleGuide(ctx, nextName, existing.id);
  if (dup) throw conflict("style_guide_exists", `A style named "@${nextName}" already exists.`, { styleGuideId: dup.id });
  const nextDefault = body.isDefault ?? existing.isDefault;
  const nextColorLook = body.colorLook === null
    ? undefined
    : body.colorLook !== undefined
      ? body.colorLook
      : existing.colorLook;
  const nextCaptionStyle = body.captionStyle === null
    ? undefined
    : body.captionStyle !== undefined
      ? body.captionStyle
      : existing.captionStyle;
  const nextPreviewBackdrop = body.previewBackdrop === null
    ? undefined
    : body.previewBackdrop !== undefined
      ? body.previewBackdrop
      : existing.previewBackdrop;
  // A shot's picture goes with it: one taken out, or read again with a new picture.
  const pictured = new Set(body.shots?.map(s => s.pictureAssetId));
  const dropped = new Set(body.shots ? (existing.shots ?? []).flatMap(s => s.pictureAssetId && !pictured.has(s.pictureAssetId) ? [s.pictureAssetId] : []) : []);
  const nextAssets = (body.assets ?? existing.assets).filter(a => !dropped.has(a.id));
  validateColorReferences(nextColorLook, nextAssets);
  if (nextDefault && !existing.isDefault) clearOtherDefaults(ctx, existing.id);
  const nextGraphics = body.graphics !== undefined
    ? backfillGraphicsFromAssets(body.graphics, nextAssets)
    : existing.graphics;
  const savedAt = now();
  const next = StyleGuideRecord.parse({
    ...existing,
    name: nextName,
    description: body.description !== undefined ? body.description.trim() : existing.description,
    instructions: body.instructions !== undefined ? body.instructions : existing.instructions,
    captionStyle: nextCaptionStyle,
    isDefault: nextDefault,
    assets: nextAssets,
    preview: body.preview !== undefined ? body.preview : existing.preview,
    previewBackdrop: nextPreviewBackdrop,
    transitions: body.transitions !== undefined ? body.transitions : existing.transitions,
    graphics: nextGraphics,
    sounds: body.sounds !== undefined ? body.sounds : existing.sounds,
    shots: body.shots !== undefined ? body.shots : existing.shots,
    colorLook: nextColorLook,
    // Always later than the copy it replaces, so a save made on that one is never taken for one made on this.
    updatedAt: existing.updatedAt && existing.updatedAt >= savedAt ? new Date(Date.parse(existing.updatedAt) + 1).toISOString() : savedAt,
  });
  const saved = ctx.repos.styleGuides.put(next);
  if (dropped.size) ctx.db.afterCommit(() => { for (const id of dropped) void rm(join(ctx.paths.styleGuideAssets(existing.id), id), { recursive: true, force: true }).catch(() => undefined); });
  ctx.bus.publish({ type: "style_guide.updated", styleGuide: saved });
  if (user) {
    logActivity(ctx, {
      projectId: null,
      actor: extra.author ?? actorFor(user),
      type: "style_guide.updated",
      summary: extra.author
        ? `${authorName(extra.author)} updated the style ${quote("@" + saved.name)} as ${user.name} asked`
        : `${user.name} updated the style ${quote("@" + saved.name)}`,
      data: { styleGuideId: saved.id },
    });
  }
  return saved;
}

export function deleteStyleGuide(ctx: Ctx, guide: StyleGuideRecord, user?: User | null) {
  if (user) {
    logActivity(ctx, {
      projectId: null,
      actor: actorFor(user),
      type: "style_guide.deleted",
      summary: `${user.name} deleted the style ${quote("@" + guide.name)}`,
      data: { styleGuideId: guide.id },
    });
  }
  ctx.repos.styleGuides.remove(guide.id);
  ctx.bus.publish({ type: "style_guide.deleted", styleGuideId: guide.id });
  const folder = ctx.paths.styleGuideDir(guide.id);
  ctx.db.afterCommit(() => {
    void rm(folder, { recursive: true, force: true }).catch(() => undefined);
  });
}

// ---------------------------------------------------------------------------
// Assets (fonts, logos, screenshots, brand docs attached in chat or saved from a graphic)
// ---------------------------------------------------------------------------

const AUDIO_EXTENSION = /\.(?:wav|mp3|m4a|aac|ogg|oga|flac|aif|aiff|opus|caf|wma|weba)$/i;
const VIDEO_EXTENSION = /\.(?:mp4|mov|webm|mkv|m4v|avi|mts|mxf)$/i;
const RASTER_IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif|heic|heif|avif|bmp|tiff?)$/i;
const WEB_IMAGE_MIME = /^image\/(?:png|jpeg|webp|gif)$/;

export async function saveStyleGuideAsset(
  ctx: Ctx,
  guideId: string,
  name: string,
  data: AsyncIterable<Uint8Array>,
  mime?: string,
  signal?: AbortSignal,
): Promise<{ asset: StyleGuideAsset; styleGuide: StyleGuideRecord; duration?: number }> {
  const existing = ctx.repos.styleGuides.get(guideId);
  if (!existing) throw notFound(`style guide ${guideId}`);
  const id = newId("sga");
  const folder = join(ctx.paths.styleGuideAssets(guideId), id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, attachmentName(name));
  let size = 0;
  try {
    async function* counted() {
      for await (const chunk of data) {
        size += chunk.byteLength;
        if (size > MAX_ATTACHMENT_BYTES) {
          throw new HttpError(413, "attachment_too_large", `A file can be up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
        }
        yield chunk;
      }
    }
    await writeFile(file, counted(), { flag: "wx", mode: 0o600, signal });
    // A clip plays without a LUT that holds none, so it is said here, as for a LUT added to the library.
    if (/\.(?:cube|3dl)$/i.test(file)) {
      if (size > MAX_LUT_BYTES) throw new HttpError(413, "lut_too_large", `A LUT can be up to ${MAX_LUT_BYTES / 1024 / 1024} MB.`);
      const problem = lutProblem(await readFile(file, "utf8"), extname(file));
      if (problem) throw badRequest("bad_lut", problem);
    }
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  const detected = mime && mime !== "application/octet-stream" ? mime.slice(0, 200) : mimeFor(basename(file));
  const isAudio = Boolean(detected?.startsWith("audio/") || AUDIO_EXTENSION.test(file));
  const isVideo = Boolean(detected?.startsWith("video/") || VIDEO_EXTENSION.test(file));
  const isRasterImage = Boolean((detected?.startsWith("image/") && detected !== "image/svg+xml") || RASTER_IMAGE_EXTENSION.test(file));
  let duration: number | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let hasAlpha: boolean | undefined;
  let hasAudio: boolean | undefined;
  if ((isAudio || isVideo || isRasterImage) && size > 0) {
    const probed = await ctx.render.probeMedia(file, signal).catch((error: unknown) => {
      if (!signal?.aborted) ctx.log(`[style-guides] ${guideId}: media details for ${id} couldn’t be read, it is saved without them: ${clip(errorMessage(error).split(file).join("<file>").split(basename(file)).join("<file>"))}`);
      return null;
    });
    if (probed) {
      if (probed.duration > 0) duration = Math.round(probed.duration * 1000) / 1000;
      if (probed.width && probed.width > 0) width = probed.width;
      if (probed.height && probed.height > 0) height = probed.height;
      if (probed.kind !== "audio" && probed.hasAlpha !== undefined) hasAlpha = Boolean(probed.hasAlpha);
      if (probed.kind === "video" || probed.kind === "graphic" || probed.kind === "audio") hasAudio = Boolean(probed.hasAudio);
    }
  }
  const asset: StyleGuideAsset = {
    id,
    name: basename(file),
    size,
    ...(detected && { mime: detected }),
    ...(duration !== undefined && { duration }),
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(hasAlpha !== undefined && { hasAlpha }),
    ...(hasAudio !== undefined && { hasAudio }),
    createdAt: now(),
  };
  const saved = ctx.db.transaction(() => {
    const current = ctx.repos.styleGuides.get(guideId);
    if (!current) throw notFound(`style guide ${guideId}`);
    return updateStyleGuide(ctx, null, current, { assets: [...current.assets, asset] });
  }, "immediate")();
  return { asset, styleGuide: saved, ...(duration !== undefined && { duration }) };
}

export function deleteStyleGuideAsset(
  ctx: Ctx,
  user: User | null,
  guideId: string,
  assetId: string,
): StyleGuideRecord {
  if (!SAFE_ID.test(guideId) || !SAFE_ID.test(assetId)) throw notFound("style guide asset");
  const existing = ctx.repos.styleGuides.get(guideId);
  if (!existing) throw notFound(`style guide ${guideId}`);
  if (!existing.assets.some(a => a.id === assetId)) throw notFound("style guide asset");
  const removedSoundIds = new Set(existing.sounds.filter(s => s.source === "asset" && s.assetId === assetId).map(s => s.id));
  const removedGraphicIds = new Set(existing.graphics.filter(g => g.assetId === assetId && !g.html?.trim()).map(g => g.id));
  const nextAssets = existing.assets.filter(a => a.id !== assetId);
  const nextSounds = existing.sounds.filter(s => !(s.source === "asset" && s.assetId === assetId));
  const nextGraphics = existing.graphics
    .filter(g => !(g.assetId === assetId && !g.html?.trim()))
    .map(g => (g.assetId === assetId ? { ...g, assetId: undefined } : g));
  let lostDefault = false;
  let nextTransitions = existing.transitions
    .filter(t => {
      if (t.type === "sting" && t.graphicId && removedGraphicIds.has(t.graphicId)) {
        if (t.isDefault) lostDefault = true;
        return false;
      }
      return true;
    })
    .map(t => {
      const clearSound = Boolean(t.soundId && removedSoundIds.has(t.soundId));
      const clearGraphic = Boolean(t.graphicId && removedGraphicIds.has(t.graphicId));
      if (!clearSound && !clearGraphic) return t;
      return { ...t, ...(clearSound && { soundId: undefined }), ...(clearGraphic && { graphicId: undefined }) };
    });
  if (lostDefault && nextTransitions.length > 0 && !nextTransitions.some(t => t.isDefault)) {
    nextTransitions = nextTransitions.map((t, i) => (i === 0 ? { ...t, isDefault: true } : t));
  }
  let nextColorLook = existing.colorLook?.lutAssetId === assetId
    ? { ...existing.colorLook, lutAssetId: undefined, lutName: undefined, lutPurpose: undefined }
    : existing.colorLook;
  if (nextColorLook?.references) {
    nextColorLook = { ...nextColorLook, references: nextColorLook.references.filter(r => r.assetId !== assetId) };
  }
  const saved = updateStyleGuide(ctx, user, existing, {
    assets: nextAssets,
    graphics: nextGraphics,
    sounds: nextSounds,
    transitions: nextTransitions,
    ...(existing.shots?.some(s => s.pictureAssetId === assetId) && { shots: existing.shots.map(s => s.pictureAssetId === assetId ? { ...s, pictureAssetId: undefined } : s) }),
    colorLook: nextColorLook,
  });
  const folder = join(ctx.paths.styleGuideAssets(guideId), assetId);
  ctx.db.afterCommit(() => {
    void rm(folder, { recursive: true, force: true }).catch(() => undefined);
  });
  return saved;
}

const builtInWavCache = new Map<string, Uint8Array>();

export function builtInStyleSoundWav(id: string): Uint8Array | undefined {
  const meta = findBuiltInStyleSound(id);
  if (!meta) return undefined;
  const cached = builtInWavCache.get(meta.id);
  if (cached) return cached;
  const wav = synthesizeBuiltInSfxWav(meta.id);
  if (wav) builtInWavCache.set(meta.id, wav);
  return wav;
}

/**
 * Import a built-in starter SFX or a style guide's sound effect (built-in or attached audio asset)
 * cleanly into a project's media library, deduplicating by SHA-256 so repeated placements reuse one asset.
 */
export async function importStyleGuideSoundToProject(
  ctx: Ctx,
  projectId: string,
  user: User | null,
  body: ImportStyleGuideSoundRequest,
  opts: { signal?: AbortSignal; checkAttempt?: () => void } = {},
): Promise<{
  media: MediaAsset;
  name: string;
  volumeDb: number;
  volume: number;
  duration?: number;
  usageRule: string;
}> {
  const project = ctx.repos.projects.get(projectId);
  if (!project) throw notFound(`project ${projectId}`);

  let soundName = "";
  let fileName = "";
  let volumeDb = -14;
  let usageRule = "";
  let knownDuration: number | undefined;
  let bytes: Uint8Array | undefined;
  let sourcePath: string | undefined;

  const loadBuiltIn = (slug: string, overrides?: Partial<{ name: string; volumeDb: number; usageRule: string }>) => {
    const meta = findBuiltInStyleSound(slug);
    const wav = meta ? builtInStyleSoundWav(meta.id) : undefined;
    if (!meta || !wav) throw notFound(`built-in sound "${slug}"`);
    soundName = overrides?.name || meta.name;
    fileName = `${meta.id}.wav`;
    volumeDb = overrides?.volumeDb ?? meta.defaultVolumeDb;
    usageRule = overrides?.usageRule ?? meta.defaultUsageRule;
    knownDuration = meta.duration;
    bytes = wav;
  };

  if (body.builtInId) {
    loadBuiltIn(body.builtInId);
  } else if (body.styleGuideId) {
    const guide = ctx.repos.styleGuides.get(body.styleGuideId);
    if (!guide) throw notFound(`style guide ${body.styleGuideId}`);
    if (body.soundId) {
      if (body.soundId.startsWith("builtin:")) {
        loadBuiltIn(body.soundId.slice("builtin:".length));
      } else {
        const entry = guide.sounds.find(s => s.id === body.soundId);
        if (!entry) throw notFound(`sound "${body.soundId}" in @${guide.name}`);
        if (entry.source === "builtin") {
          if (!entry.builtInId) throw badRequest("invalid_sound", `Sound "${entry.name}" is missing its built-in id.`);
          loadBuiltIn(entry.builtInId, { name: entry.name, volumeDb: entry.volumeDb, usageRule: entry.usageRule });
        } else {
          if (!entry.assetId) throw badRequest("invalid_sound", `Sound "${entry.name}" is missing its audio file.`);
          const found = await findStyleGuideAsset(ctx, guide.id, entry.assetId);
          if (!found) throw notFound(`audio asset "${entry.assetId}" in @${guide.name}`);
          if (!found.asset.mime?.startsWith("audio/") && !AUDIO_EXTENSION.test(found.asset.name)) {
            throw badRequest("not_audio", `"${found.asset.name}" is not an audio file.`);
          }
          soundName = entry.name;
          fileName = found.asset.name;
          volumeDb = entry.volumeDb;
          usageRule = entry.usageRule;
          knownDuration = entry.duration;
          sourcePath = found.path;
        }
      }
    } else if (body.assetId) {
      const found = await findStyleGuideAsset(ctx, guide.id, body.assetId);
      if (!found) throw notFound(`audio asset "${body.assetId}" in @${guide.name}`);
      if (!found.asset.mime?.startsWith("audio/") && !AUDIO_EXTENSION.test(found.asset.name)) {
        throw badRequest("not_audio", `"${found.asset.name}" is not an audio file.`);
      }
      const linkedEntry = guide.sounds.find(s => s.source === "asset" && s.assetId === body.assetId);
      soundName = linkedEntry?.name ?? found.asset.name.replace(/\.[^.]+$/, "");
      fileName = found.asset.name;
      volumeDb = linkedEntry?.volumeDb ?? -14;
      usageRule = linkedEntry?.usageRule ?? "";
      knownDuration = linkedEntry?.duration;
      sourcePath = found.path;
    }
  } else {
    throw badRequest("missing_sound", "Provide builtInId, or styleGuideId with soundId or assetId.");
  }

  const hash = bytes
    ? createHash("sha256").update(bytes).digest("hex")
    : await ctx.render.hashFile(sourcePath!, undefined, opts.signal);

  const existingMedia = project.media.find(m => m.kind === "audio" && m.hash === hash);
  if (existingMedia) {
    ctx.log(`[style-guides] sound ${body.builtInId || body.soundId?.startsWith("builtin:") ? "built-in" : "from a style guide"} is already ${existingMedia.id} in ${projectId}: reused`);
    return {
      media: existingMedia,
      name: soundName,
      volumeDb,
      volume: dbToLinearGain(volumeDb),
      duration: existingMedia.duration ?? knownDuration,
      usageRule,
    };
  }

  await mkdir(ctx.paths.tmp, { recursive: true, mode: 0o700 });
  const staged = join(ctx.paths.tmp, `sfx-${randomUUID()}${extname(fileName) || ".wav"}`);
  try {
    if (bytes) await writeFile(staged, bytes, { mode: 0o600, signal: opts.signal });
    else await cp(sourcePath!, staged);
    const ingested = await ingestMedia(ctx, project, { type: "upload", path: staged, hash }, {
      name: soundName.endsWith(extname(fileName)) ? soundName : `${soundName}${extname(fileName) || ".wav"}`,
      kind: "audio",
      checkAttempt: opts.checkAttempt,
      transcription: { provider: undefined, revision: 0, signal: opts.signal ?? ctx.shutdown },
      by: { by: "agent", name: "style-guide-sfx", createdAt: now() },
      uploadedBy: user?.id,
    });
    return {
      media: ingested,
      name: soundName,
      volumeDb,
      volume: dbToLinearGain(volumeDb),
      duration: ingested.duration ?? knownDuration,
      usageRule,
    };
  } finally {
    await rm(staged, { force: true }).catch(() => undefined);
  }
}

/**
 * Import a reusable graphic, sting, overlay, intro/outro clip, or sound effect from a style guide
 * (or a built-in starter sound) into a project's media library, deduplicating by SHA-256 hash.
 */
export async function importStyleGuideMediaToProject(
  ctx: Ctx,
  projectId: string,
  user: User | null,
  body: ImportStyleGuideMediaRequest,
  opts: { signal?: AbortSignal; checkAttempt?: () => void } = {},
): Promise<{
  media: MediaAsset;
  name: string;
  graphicKind?: StyleGuideGraphicKind;
  duration?: number;
  width?: number;
  height?: number;
  hasAlpha?: boolean;
  hasAudio?: boolean;
  volumeDb?: number;
  volume?: number;
  placement?: string;
  usageRule: string;
}> {
  if (body.builtInId || body.soundId) {
    const res = await importStyleGuideSoundToProject(ctx, projectId, user, {
      ...(body.styleGuideId && { styleGuideId: body.styleGuideId }),
      ...(body.soundId && { soundId: body.soundId }),
      ...(body.builtInId && { builtInId: body.builtInId }),
    }, opts);
    return {
      media: res.media,
      name: res.name,
      duration: res.duration,
      hasAudio: true,
      volumeDb: res.volumeDb,
      volume: res.volume,
      usageRule: res.usageRule,
    };
  }

  const project = ctx.repos.projects.get(projectId);
  if (!project) throw notFound(`project ${projectId}`);
  if (!body.styleGuideId) {
    throw badRequest("missing_media", "Provide builtInId, or styleGuideId with graphicId, soundId, or assetId.");
  }
  const guide = ctx.repos.styleGuides.get(body.styleGuideId);
  if (!guide) throw notFound(`style guide ${body.styleGuideId}`);

  let graphic: StyleGuideGraphic | undefined;
  let assetId = body.assetId;
  if (body.graphicId) {
    graphic = guide.graphics.find(g => g.id === body.graphicId);
    if (!graphic) throw notFound(`graphic "${body.graphicId}" in @${guide.name}`);
    if (!graphic.assetId) {
      if (graphic.html?.trim()) {
        if (graphic.editableText) {
          const slots = extractGraphicSlots(graphic.html).map(s => s.name);
          const slotHint = slots.length ? ` with fields (${slots.join(", ")})` : " with replacements";
          throw badRequest(
            "html_graphic",
            `"${graphic.name}" is an editable HTML graphic template. Render it directly with graphic_render(styleGuideId="${guide.id}", graphicId="${graphic.id}"${slotHint}) instead of importing or redrawing it.`,
          );
        }
        const signal = opts.signal ?? ctx.shutdown;
        const rendered = await renderProjectGraphic(
          ctx,
          project,
          {
            options: {
              styleGuideId: guide.id,
              graphicId: graphic.id,
              duration: graphic.duration ?? 3,
              width: graphic.width,
              height: graphic.height,
              name: graphic.name,
              pictures: false,
            },
            assets: new Map(),
          },
          user,
          opts.checkAttempt ?? (() => {}),
          signal,
        );
        const media = rendered.media as MediaAsset | undefined;
        if (!media) {
          const missing = rendered.missingFonts.map(f => f.family).join(", ");
          throw badRequest("missing_fonts", `"${graphic.name}" couldn't be rendered because fonts are missing: ${missing || "unknown font"}.`);
        }
        return {
          media,
          name: graphic.name,
          graphicKind: graphic.kind,
          duration: media.duration || (graphic.duration ?? rendered.duration),
          width: media.width ?? graphic.width ?? rendered.width,
          height: media.height ?? graphic.height ?? rendered.height,
          hasAlpha: media.hasAlpha ?? graphic.hasAlpha,
          hasAudio: media.hasAudio ?? graphic.hasAudio,
          ...(graphic.volumeDb !== undefined && { volumeDb: graphic.volumeDb, volume: dbToLinearGain(graphic.volumeDb) }),
          ...(graphic.placement && { placement: graphic.placement }),
          usageRule: graphic.usageRule,
        };
      }
      throw badRequest("invalid_graphic", `Graphic "${graphic.name}" has no file attached.`);
    }
    assetId = graphic.assetId;
  } else if (assetId) {
    graphic = guide.graphics.find(g => g.assetId === assetId);
  } else {
    throw badRequest("missing_media", "Provide builtInId, or styleGuideId with graphicId, soundId, or assetId.");
  }

  const found = await findStyleGuideAsset(ctx, guide.id, assetId);
  if (!found) throw notFound(`asset "${assetId}" in @${guide.name}`);
  const storedAsset = guide.assets.find(a => a.id === assetId);
  const mime = storedAsset?.mime ?? found.asset.mime;
  const isAudio = Boolean(mime?.startsWith("audio/") || AUDIO_EXTENSION.test(found.asset.name));
  if (isAudio) {
    const res = await importStyleGuideSoundToProject(ctx, projectId, user, {
      styleGuideId: guide.id,
      assetId,
    }, opts);
    return {
      media: res.media,
      name: graphic?.name ?? res.name,
      ...(graphic && { graphicKind: graphic.kind }),
      duration: res.duration,
      hasAudio: true,
      volumeDb: graphic?.volumeDb ?? res.volumeDb,
      volume: dbToLinearGain(graphic?.volumeDb ?? res.volumeDb),
      ...(graphic?.placement && { placement: graphic.placement }),
      usageRule: graphic?.usageRule || res.usageRule,
    };
  }

  if (mime === "image/svg+xml" || /\.svg$/i.test(found.asset.name)) {
    throw badRequest("svg_graphic", `"${graphic?.name ?? found.asset.name}" is an SVG file. Draw it with graphic_render using its style guide asset path or attach a PNG.`);
  }
  const isVideo = Boolean(mime?.startsWith("video/") || VIDEO_EXTENSION.test(found.asset.name));
  const isImage = Boolean(mime?.startsWith("image/") || RASTER_IMAGE_EXTENSION.test(found.asset.name));
  if (!isVideo && !isImage) {
    throw badRequest("not_media", `"${found.asset.name}" is not a video, image, or audio file Scarlet can place on the timeline.`);
  }

  const displayName = graphic?.name ?? found.asset.name.replace(/\.[^.]+$/, "");
  const ext = extname(found.asset.name) || (isImage ? ".png" : ".mp4");
  const mediaKind: MediaKind = graphic
    ? ((graphic.kind === "intro" || graphic.kind === "outro") && isVideo ? "video" : "graphic")
    : isImage
      ? "image"
      : storedAsset?.hasAlpha
        ? "graphic"
        : "video";

  const formatResult = (media: MediaAsset) => {
    const hasAudio = media.hasAudio ?? graphic?.hasAudio ?? storedAsset?.hasAudio;
    const volumeDb = hasAudio ? (graphic?.volumeDb ?? -14) : graphic?.volumeDb;
    return {
      media,
      name: displayName,
      ...(graphic && { graphicKind: graphic.kind }),
      duration: media.duration && media.duration > 0 ? media.duration : (graphic?.duration ?? storedAsset?.duration),
      width: media.width ?? graphic?.width ?? storedAsset?.width,
      height: media.height ?? graphic?.height ?? storedAsset?.height,
      hasAlpha: media.hasAlpha ?? graphic?.hasAlpha ?? storedAsset?.hasAlpha,
      ...(hasAudio !== undefined && { hasAudio }),
      ...(volumeDb !== undefined && { volumeDb, volume: dbToLinearGain(volumeDb) }),
      ...(graphic?.placement && { placement: graphic.placement }),
      usageRule: graphic?.usageRule ?? "",
    };
  };

  const hash = await ctx.render.hashFile(found.path, undefined, opts.signal);
  const existingMedia = project.media.find(m => m.kind !== "audio" && m.hash === hash);
  if (existingMedia) {
    ctx.log(`[style-guides] media ${assetId} from ${guide.id} is already ${existingMedia.id} in ${projectId}: reused`);
    return formatResult(existingMedia);
  }

  await mkdir(ctx.paths.tmp, { recursive: true, mode: 0o700 });
  const staged = join(ctx.paths.tmp, `sgmedia-${randomUUID()}${ext}`);
  try {
    await cp(found.path, staged);
    const ingested = await ingestMedia(ctx, project, { type: "upload", path: staged, hash }, {
      name: displayName.toLowerCase().endsWith(ext.toLowerCase()) ? displayName : `${displayName}${ext}`,
      kind: mediaKind,
      deferFormat: true,
      checkAttempt: opts.checkAttempt,
      transcription: { provider: undefined, revision: 0, signal: opts.signal ?? ctx.shutdown },
      by: { by: "agent", name: "style-guide-media", createdAt: now() },
      uploadedBy: user?.id,
    });
    return formatResult(ingested);
  } finally {
    await rm(staged, { force: true }).catch(() => undefined);
  }
}

const thumbnailRenders = new Map<string, Promise<string>>();

/**
 * Return a thumbnail image on disk for a style guide's graphic row:
 * - web-safe raster images (PNG/JPEG/WebP/GIF) are served directly, preserving alpha;
 * - video / convertible image files extract and cache a `.thumb.jpg` (`.thumb-whole.jpg` for a phone's photo) inside the asset folder;
 * - HTML-backed graphics render and cache a transparent PNG via headless Chrome under `graphics/`.
 */
export async function styleGuideGraphicThumbnail(
  ctx: Ctx,
  guideId: string,
  graphicId: string,
  signal?: AbortSignal,
): Promise<{ path: string; contentType: string }> {
  if (!SAFE_ID.test(guideId) || !SAFE_ID.test(graphicId)) throw notFound("style guide graphic");
  const guide = ctx.repos.styleGuides.get(guideId);
  if (!guide) throw notFound(`style guide ${guideId}`);
  const graphic = guide.graphics.find(g => g.id === graphicId);
  if (!graphic) throw notFound("style guide graphic");

  if (graphic.assetId) {
    const found = await findStyleGuideAsset(ctx, guideId, graphic.assetId);
    if (found) {
      const stored = guide.assets.find(a => a.id === graphic.assetId);
      const mime = stored?.mime ?? found.asset.mime;
      if (mime && WEB_IMAGE_MIME.test(mime)) {
        return { path: found.path, contentType: mime };
      }
      const isVideo = Boolean(mime?.startsWith("video/") || VIDEO_EXTENSION.test(found.asset.name));
      const isRaster = Boolean((mime?.startsWith("image/") && mime !== "image/svg+xml") || RASTER_IMAGE_EXTENSION.test(found.asset.name));
      if (isVideo || isRaster) {
        // An earlier version could save one corner of a phone's photo as .thumb.jpg, so the whole one has another name.
        const thumbPath = join(dirname(found.path), /\.(?:hei[cf]|avif)$/i.test(found.path) ? ".thumb-whole.jpg" : ".thumb.jpg");
        if ((await stat(thumbPath).catch(() => null))?.isFile()) {
          return { path: thumbPath, contentType: "image/jpeg" };
        }
        const key = thumbPath;
        let pending = thumbnailRenders.get(key);
        if (!pending) {
          const duration = graphic.duration ?? stored?.duration ?? 0;
          const at = isVideo && duration > 0 ? Math.min(1, duration * 0.45) : 0;
          pending = (async () => {
            const jpeg = await ctx.render.extractFrame(found.path, at, { width: 640, signal });
            const tmp = `${thumbPath}.tmp.${randomUUID()}`;
            try {
              await writeFile(tmp, jpeg, { mode: 0o600, signal });
              await rename(tmp, thumbPath);
              return thumbPath;
            } catch (err) {
              await rm(tmp, { force: true }).catch(() => undefined);
              throw err;
            }
          })();
          thumbnailRenders.set(key, pending);
          void pending.catch(() => undefined).finally(() => {
            if (thumbnailRenders.get(key) === pending) thumbnailRenders.delete(key);
          });
        }
        try {
          const path = await pending;
          return { path, contentType: "image/jpeg" };
        } catch {
          throw notFound("style guide graphic thumbnail");
        }
      }
    }
  }

  if (graphic.html?.trim()) {
    const width = graphic.width ?? PREVIEW_WIDTH;
    const height = graphic.height ?? PREVIEW_HEIGHT;
    // An earlier version drew a page from another computer without the style's files it links. Naming the picture without
    // their folder leaves that one behind.
    const digest = createHash("sha256")
      .update(`${width}x${height}\0${portableText(ctx.paths.styleGuidesLibrary)(graphic.html)}`)
      .digest("hex")
      .slice(0, 16);
    const dir = ctx.paths.styleGuideGraphics(guideId);
    const cachePath = join(dir, `${graphicId}-${digest}.png`);
    if ((await stat(cachePath).catch(() => null))?.isFile()) {
      return { path: cachePath, contentType: "image/png" };
    }
    const key = cachePath;
    let pending = thumbnailRenders.get(key);
    if (!pending) {
      pending = (async () => {
        const staging = join(dir, `.stage-${randomUUID()}`);
        await mkdir(staging, { recursive: true, mode: 0o700 });
        try {
          const html = await adoptLinkedFiles(graphic.html!, staging, [ctx.paths.styleGuidesLibrary]);
          await convertUnreadablePictures(ctx, staging, signal);
          const page = join(staging, "index.html");
          await writeFile(page, html, "utf8");
          const at = graphic.duration ? Math.min(graphic.duration * 0.5, 1.5) : 0.5;
          const drawn = await renderGraphicStill({
            htmlFile: page,
            width,
            height,
            time: at,
            outputWidth: Math.min(width, PREVIEW_OUTPUT_WIDTH),
            chromePath: chrome(ctx),
            signal,
          });
          const tmp = `${cachePath}.tmp.${randomUUID()}`;
          try {
            await writeFile(tmp, drawn.png, { mode: 0o600, signal });
            await rename(tmp, cachePath);
            return cachePath;
          } catch (err) {
            await rm(tmp, { force: true }).catch(() => undefined);
            throw err;
          }
        } finally {
          await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
      })();
      thumbnailRenders.set(key, pending);
      void pending.catch(() => undefined).finally(() => {
        if (thumbnailRenders.get(key) === pending) thumbnailRenders.delete(key);
      });
    }
    try {
      const path = await pending;
      return { path, contentType: "image/png" };
    } catch {
      throw notFound("style guide graphic thumbnail");
    }
  }

  throw notFound("style guide graphic thumbnail");
}

export async function findStyleGuideAsset(
  ctx: Ctx,
  guideId: string,
  assetId: string,
): Promise<{ asset: StyleGuideAsset; path: string } | null> {
  if (!SAFE_ID.test(guideId) || !SAFE_ID.test(assetId)) return null;
  const folder = join(ctx.paths.styleGuideAssets(guideId), assetId);
  const names = await readdir(folder).catch(() => [] as string[]);
  const name = names.find(n => !n.startsWith("."));
  if (!name) return null;
  const path = join(folder, name);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  const mime = mimeFor(name);
  return { asset: { id: assetId, name, size: info.size, ...(mime && { mime }) }, path };
}

/** Disk paths for every asset on a style guide. */
export function styleGuideAssetPaths(ctx: Ctx, guide: StyleGuideRecord): Array<StyleGuideAsset & { path: string }> {
  return guide.assets.map(asset => ({
    ...asset,
    mime: asset.mime ?? mimeFor(asset.name),
    path: join(ctx.paths.styleGuideAssets(guide.id), asset.id, asset.name),
  }));
}

export async function readStyleGuideAssetDocument(
  ctx: Ctx,
  guideId: string,
  assetId: string,
  pages?: number[],
  signal?: AbortSignal,
): Promise<DocumentRead> {
  const found = await findStyleGuideAsset(ctx, guideId, assetId);
  if (!found) throw notFound("style guide asset");
  return readFileDocument(ctx, found.path, found.asset.name, pages, signal);
}

// ---------------------------------------------------------------------------
// Visual preview rendering (16:9 PNG style sheet)
// ---------------------------------------------------------------------------

export function styleGuidePreviewImagePath(ctx: Ctx, guideId: string): string {
  return join(ctx.paths.styleGuidePreview(guideId), "preview.png");
}

export async function renderStyleGuidePreview(
  ctx: Ctx,
  guideId: string,
  body: StyleGuidePreviewRenderRequest,
  signal?: AbortSignal,
): Promise<StyleGuidePreviewRenderResponse> {
  const existing = ctx.repos.styleGuides.get(guideId);
  if (!existing) throw notFound(`style guide ${guideId}`);

  const width = body.width ?? PREVIEW_WIDTH;
  const height = body.height ?? PREVIEW_HEIGHT;
  const at = body.at ?? 0.5;
  const started = Date.now();
  const previewDir = ctx.paths.styleGuidePreview(guideId);
  const staging = `${previewDir}.${randomUUID()}`;
  await mkdir(staging, { recursive: true, mode: 0o700 });

  let swapped = false;
  try {
    // Carry forward any previously linked files in case the updated HTML references relative `linked/...` paths.
    const prevLinked = join(previewDir, "linked");
    if ((await stat(prevLinked).catch(() => null))?.isDirectory()) {
      await cp(prevLinked, join(staging, "linked"), { recursive: true });
    }
    const html = await adoptLinkedFiles(body.html, staging, [ctx.paths.styleGuidesLibrary]);
    await convertUnreadablePictures(ctx, staging, signal);
    const page = join(staging, "index.html");
    await writeFile(page, html, "utf8");

    const drawn = await renderGraphicStill({
      htmlFile: page,
      width,
      height,
      time: at,
      outputWidth: Math.min(width, PREVIEW_OUTPUT_WIDTH),
      chromePath: chrome(ctx),
      signal,
    });
    if (drawn.missingFonts.length) {
      ctx.log(`[style-guides] ${guideId}: preview not saved, ${drawn.missingFonts.length} font${drawn.missingFonts.length === 1 ? " is" : "s are"} missing (${humanDuration(Date.now() - started)})`);
      return {
        missingFonts: drawn.missingFonts,
        ...(drawn.installedFonts.length && { installedFonts: drawn.installedFonts }),
        problems: drawn.problems,
        width,
        height,
      };
    }

    const pngPath = join(staging, "preview.png");
    await writeFile(pngPath, drawn.png, { mode: 0o600 });
    const jpeg = await ctx.render
      .extractFrame(pngPath, 0, { width: 960, signal })
      .then(buf => buf.toString("base64"))
      .catch((error: unknown) => {
        if (!signal?.aborted) ctx.log(`[style-guides] ${guideId}: the preview's small picture couldn’t be made: ${clip(errorMessage(error))}`);
        return undefined;
      });

    await mkdir(dirname(previewDir), { recursive: true, mode: 0o700 });
    await swapInFolder(staging, previewDir, line => ctx.log(`[style-guides] ${guideId} preview: ${line}`));
    swapped = true;

    const updatedAt = now();
    const saved = ctx.db.transaction(() => {
      const current = ctx.repos.styleGuides.get(guideId);
      if (!current) throw notFound(`style guide ${guideId}`);
      return updateStyleGuide(ctx, null, current, { preview: { updatedAt, width, height } });
    }, "immediate")();
    ctx.log(`[style-guides] ${guideId}: preview saved ${width}x${height} in ${humanDuration(Date.now() - started)}${drawn.problems.length ? `, ${drawn.problems.length} problem${drawn.problems.length === 1 ? "" : "s"} on the page` : ""}`);

    return {
      styleGuide: saved,
      missingFonts: [],
      problems: drawn.problems,
      width,
      height,
      ...(jpeg && { jpeg }),
    };
  } finally {
    if (!swapped) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

const previewFailures = throttledPerCtx();

export async function styleGuidePreviewSource(ctx: Ctx, guideId: string, signal?: AbortSignal) {
  const guide = ctx.repos.styleGuides.get(guideId);
  if (!guide) throw notFound(`style guide ${guideId}`);
  const previewDir = ctx.paths.styleGuidePreview(guideId);
  const page = join(previewDir, "index.html");
  const html = await readFile(page, "utf8").catch(() => {
    throw notFound("style guide preview");
  });
  const pngPath = styleGuidePreviewImagePath(ctx, guideId);
  const jpeg = await ctx.render
    .extractFrame(pngPath, 0, { width: 960, signal })
    .then(buf => buf.toString("base64"))
    .catch((error: unknown) => {
      // Asked for each time the guide's page opens, so a picture that can't be read is logged once a minute.
      if (!signal?.aborted) previewFailures(ctx)(guideId, `[style-guides] ${guideId}: the saved preview's picture couldn’t be read: ${clip(errorMessage(error))}`);
      return undefined;
    });
  return {
    html,
    width: guide.preview?.width ?? PREVIEW_WIDTH,
    height: guide.preview?.height ?? PREVIEW_HEIGHT,
    updatedAt: guide.preview?.updatedAt ?? guide.updatedAt ?? now(),
    ...(jpeg && { jpeg }),
  };
}

// ---------------------------------------------------------------------------
// Editing history & prompt resolution
// ---------------------------------------------------------------------------

/** The latest request to revise this style guide with a prompt, whatever state it is in. */
export function latestStyleGuideEdit(ctx: Ctx, styleGuideId: string) {
  return ctx.repos.tasks.select(
    "kind = 'style_guide_edit' AND json_extract(json, '$.context.styleGuideId') = ?",
    [styleGuideId],
    "created_at DESC, rowid DESC LIMIT 1",
  )[0];
}

/** Scarlet's update saves whole lists made from the style as it was when it began: another update, or a style file, would be lost under it. */
export function requireNoStyleGuideEdit(ctx: Ctx, styleGuideId: string) {
  const running = latestStyleGuideEdit(ctx, styleGuideId);
  if (running && !FINISHED_TASK.has(running.state)) {
    throw conflict("style_guide_edit_running", "Scarlet is already updating this style.");
  }
}

/** Every request to design or revise this style guide in chat, oldest first. */
export function styleGuideEdits(ctx: Ctx, styleGuideId: string) {
  return ctx.repos.tasks.select(
    "kind = 'style_guide_edit' AND json_extract(json, '$.context.styleGuideId') = ?",
    [styleGuideId],
    "created_at ASC, rowid ASC",
  );
}

export interface ResolvedPromptStyleGuide {
  id: string;
  name: string;
  description: string;
  instructions: string;
  captionStyle?: Partial<CaptionStyle>;
  reason: ActiveStyleGuide["reason"];
  forGuide?: string;
  assets: Array<StyleGuideAsset & { path: string }>;
  transitions: StyleGuideTransition[];
  graphics: Array<StyleGuideGraphic & { volumeLinear?: number }>;
  sounds: Array<StyleGuideSound & { volumeLinear: number }>;
  shots?: StyleGuideShot[];
  colorLook?: StyleGuideColorLook & { lutFile?: string; lutPath?: string };
}

/**
 * The styles a project editing request or hand-off works from:
 * 1. Those the editor named: picked in the message box (`context.styleGuideIds`) or typed as `@slug` in their own words.
 * 2. Otherwise the library's Default, after any an active skill names as `@slug`. A skill can name one for some videos
 *    only ("reviews use @reviews"), which code can't tell, so the model gets both and goes by the skill's words.
 *    Naming one once hid the Default, and a news video was given the look for reviews (2026-12-13).
 * A hand-off gets what its request has. Its brief is another model's words and picks nothing: "NOT @reviews" in one
 * gave the helper that very style (2026-12-13).
 */
export function resolvePromptStyleGuides(ctx: Ctx, task: Task, activeSkills: readonly StyleSkill[]): ResolvedPromptStyleGuide[] {
  const all = listStyleGuides(ctx);
  if (!all.length) return [];

  const byId = new Map(all.map(g => [g.id, g]));
  const byName = new Map(all.map(g => [g.name.toLowerCase(), g]));

  const parent = isHandOff(task) && task.context.checksTaskId ? ctx.repos.tasks.get(task.context.checksTaskId) : null;
  // Picked up again, a hand-off carries its brief as its message too.
  const said = (t: Task) => t.context.reviewRepair?.asked ?? (isHandOff(t) ? "" : t.context.message ?? t.instruction);
  const messageText = `${said(task)}\n${parent ? said(parent) : ""}`;

  const explicitIds = [...(task.context.styleGuideIds ?? []), ...(parent?.context.styleGuideIds ?? [])];
  const fromMessage: StyleGuideRecord[] = [];
  const seenMessage = new Set<string>();
  const addMessage = (g: StyleGuideRecord | undefined) => {
    if (!g || seenMessage.has(g.id)) return;
    seenMessage.add(g.id);
    fromMessage.push(g);
  };
  for (const id of explicitIds) addMessage(byId.get(id));
  for (const slug of styleGuideMentions(messageText)) addMessage(byName.get(slug));

  const format = (guides: StyleGuideRecord[], reason: ActiveStyleGuide["reason"]): ResolvedPromptStyleGuide[] =>
    guides.map(g => {
      const assets = styleGuideAssetPaths(ctx, g);
      const lutAsset = g.colorLook?.lutAssetId ? assets.find(a => a.id === g.colorLook!.lutAssetId) : undefined;
      return {
        id: g.id,
        name: g.name,
        description: g.description,
        instructions: g.instructions,
        ...(g.captionStyle && { captionStyle: g.captionStyle }),
        reason,
        assets,
        transitions: g.transitions,
        graphics: g.graphics.map(gr => ({ ...gr, ...(gr.volumeDb !== undefined && { volumeLinear: dbToLinearGain(gr.volumeDb) }) })),
        sounds: g.sounds.map(s => ({ ...s, volumeLinear: dbToLinearGain(s.volumeDb) })),
        ...(g.shots?.length && { shots: g.shots }),
        ...(g.colorLook && {
          colorLook: {
            ...g.colorLook,
            ...(lutAsset && {
              lutFile: `${g.id}/assets/${lutAsset.id}/${lutAsset.name}`,
              lutPath: lutAsset.path,
            }),
          },
        }),
      };
    });

  if (fromMessage.length) return format(fromMessage, "mentioned");

  /** The skills that name each style. */
  const fromSkills = new Map<StyleGuideRecord, StyleSkill[]>();
  for (const skill of activeSkills) {
    for (const slug of styleGuideMentions(skill.content)) {
      const found = byName.get(slug);
      if (found) fromSkills.set(found, [...fromSkills.get(found) ?? [], skill]);
    }
  }
  const fallback = all.find(g => g.isDefault && !fromSkills.has(g));
  // A guide the prompt only describes can't say there when its style applies.
  const named = [...fromSkills].flatMap(([guide, by]) => format([guide], "skill").map(g => ({ ...g, ...(by.every(s => s.described) && { forGuide: by[0]!.name }) })));
  return [...named, ...(fallback ? format([fallback], "default") : [])];
}

/**
 * Resolve active style guides for a running task (using the same priority as prompt injection)
 * or return the library Default when called outside a task.
 */
export function resolveActiveStyleGuides(ctx: Ctx, opts: { projectId?: string; taskId?: string } = {}): ActiveStyleGuide[] {
  if (opts.taskId) {
    const task = ctx.repos.tasks.get(opts.taskId);
    if (task && (!opts.projectId || task.projectId === opts.projectId)) {
      const aside = (isAsideTask(task) && !isHandOff(task)) || task.kind === "skill_from_change";
      const activeSkills = aside ? [] : taskSkillContext(ctx, task).styleSkills;
      return resolvePromptStyleGuides(ctx, task, activeSkills);
    }
  }
  const fallback = listStyleGuides(ctx).find(g => g.isDefault);
  if (!fallback) return [];
  const assets = styleGuideAssetPaths(ctx, fallback);
  const lutAsset = fallback.colorLook?.lutAssetId ? assets.find(a => a.id === fallback.colorLook!.lutAssetId) : undefined;
  return [{
    id: fallback.id,
    name: fallback.name,
    description: fallback.description,
    instructions: fallback.instructions,
    ...(fallback.captionStyle && { captionStyle: fallback.captionStyle }),
    reason: "default",
    assets,
    transitions: fallback.transitions,
    graphics: fallback.graphics.map(gr => ({ ...gr, ...(gr.volumeDb !== undefined && { volumeLinear: dbToLinearGain(gr.volumeDb) }) })),
    sounds: fallback.sounds.map(s => ({ ...s, volumeLinear: dbToLinearGain(s.volumeDb) })),
    ...(fallback.shots?.length && { shots: fallback.shots }),
    ...(fallback.colorLook && {
      colorLook: {
        ...fallback.colorLook,
        ...(lutAsset && {
          lutFile: `${fallback.id}/assets/${lutAsset.id}/${lutAsset.name}`,
          lutPath: lutAsset.path,
        }),
      },
    }),
  }];
}

const MAX_STYLE_GUIDE_EXPORT_BYTES = 4_500_000;
const MAX_IMPORTED_BINARY_BYTES = 4 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function decodeBase64Strict(raw: string, maxBytes: number): Buffer | null {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return null;
  const estimated = (cleaned.length / 4) * 3;
  if (estimated > maxBytes + 3) return null;
  const buf = Buffer.from(cleaned, "base64");
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null;
  return buf;
}

function isPngBuffer(buf: Buffer): boolean {
  return buf.byteLength >= PNG_SIGNATURE.byteLength && buf.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE);
}

function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.byteLength < 24 || !isPngBuffer(buf)) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 3840 || height > 2160) return null;
  return { width, height };
}

function safeLinkedFilename(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 255) return null;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..") || trimmed.startsWith(".") || /[\u0000-\u001f]/.test(trimmed)) {
    return null;
  }
  return basename(trimmed) === trimmed ? trimmed : null;
}

/**
 * Build a portable `.style.json` export of a Style Guide including its settings, saved 16:9 preview
 * (PNG + source HTML + linked preview files), and attached assets (within the portable import size budget).
 */
export async function exportStyleGuideDefinition(ctx: Ctx, guideId: string): Promise<Record<string, unknown>> {
  const guide = ctx.repos.styleGuides.get(guideId);
  if (!guide) throw notFound(`style guide ${guideId}`);

  const portable = portableText(ctx.paths.styleGuidesLibrary);
  const def = serializeStyleGuideDefinition(eachText(guide, portable));
  let remaining = Math.max(0, MAX_STYLE_GUIDE_EXPORT_BYTES - Buffer.byteLength(JSON.stringify(def, null, 2), "utf8"));
  const take = (bytes: number): boolean => {
    if (bytes > remaining) return false;
    remaining -= bytes;
    return true;
  };

  // 1. Bundle saved preview PNG, HTML, and linked preview files so re-import restores the visual preview immediately.
  const previewDir = ctx.paths.styleGuidePreview(guide.id);
  const pngBuf = await readFile(join(previewDir, "preview.png")).catch(() => null);
  let pngBase64: string | undefined;
  if (pngBuf && pngBuf.byteLength > 0) {
    const encoded = pngBuf.toString("base64");
    if (take(encoded.length + 64)) pngBase64 = encoded;
  }
  const rawHtml = await readFile(join(previewDir, "index.html"), "utf8").then(portable).catch(() => null);
  let html: string | undefined;
  if (rawHtml && rawHtml.trim().length > 0 && take(Buffer.byteLength(rawHtml, "utf8") + 64)) {
    html = rawHtml;
  }
  const linked: Array<{ path: string; dataBase64: string }> = [];
  if (html) {
    const linkedDir = join(previewDir, "linked");
    const entries = await readdir(linkedDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const safeName = safeLinkedFilename(entry.name);
      if (!safeName) continue;
      const fileBuf = await readFile(join(linkedDir, safeName)).catch(() => null);
      if (!fileBuf || fileBuf.byteLength === 0) continue;
      const encoded = fileBuf.toString("base64");
      if (!take(encoded.length + safeName.length + 64)) continue;
      linked.push({ path: safeName, dataBase64: encoded });
    }
  }
  if (pngBase64 || html) {
    const dims = pngBuf ? pngDimensions(pngBuf) : null;
    def.preview = {
      width: guide.preview?.width ?? dims?.width ?? PREVIEW_WIDTH,
      height: guide.preview?.height ?? dims?.height ?? PREVIEW_HEIGHT,
      ...(html && { html }),
      ...(pngBase64 && { pngBase64 }),
      ...(linked.length ? { linked } : {}),
    };
  }

  // 2. Bundle attached assets, prioritizing the files referenced by settings.
  if (guide.assets.length > 0 && remaining > 256) {
    const referencedIds = new Set<string>();
    if (guide.colorLook?.lutAssetId) referencedIds.add(guide.colorLook.lutAssetId);
    for (const ref of guide.colorLook?.references ?? []) {
      referencedIds.add(ref.assetId);
      remaining -= Buffer.byteLength(JSON.stringify(ref, null, 2), "utf8") + 64;
    }
    for (const g of guide.graphics) {
      if (g.assetId) referencedIds.add(g.assetId);
    }
    for (const s of guide.sounds) {
      if (s.source === "asset" && s.assetId) referencedIds.add(s.assetId);
    }
    const files = guide.assets.filter(a => !guide.shots?.some(s => s.pictureAssetId === a.id));
    const orderedAssets = [
      ...files.filter(a => referencedIds.has(a.id)),
      ...files.filter(a => !referencedIds.has(a.id)),
    ];
    const bundledAssets: Array<{ id: string; name: string; mime?: string; dataBase64: string }> = [];
    const bundledIds = new Set<string>();
    for (const asset of orderedAssets) {
      const found = await findStyleGuideAsset(ctx, guide.id, asset.id);
      if (!found) continue;
      const buf = await readFile(found.path).catch(() => null);
      if (!buf || buf.byteLength === 0) continue;
      const encoded = buf.toString("base64");
      const mime = asset.mime ?? found.asset.mime;
      if (!take(encoded.length + asset.name.length + (mime?.length ?? 0) + 128)) continue;
      bundledAssets.push({
        id: asset.id,
        name: asset.name,
        ...(mime && { mime }),
        dataBase64: encoded,
      });
      bundledIds.add(asset.id);
    }
    if (bundledAssets.length) {
      def.assets = bundledAssets;
      const references = guide.colorLook?.references?.filter(ref => bundledIds.has(ref.assetId));
      if (references?.length && def.colorLook && typeof def.colorLook === "object") {
        (def.colorLook as Record<string, unknown>).references = references;
      }
      if (
        guide.colorLook?.lutAssetId &&
        bundledIds.has(guide.colorLook.lutAssetId) &&
        def.colorLook &&
        typeof def.colorLook === "object"
      ) {
        (def.colorLook as Record<string, unknown>).lutAssetId = guide.colorLook.lutAssetId;
      }
    }
  }

  return def;
}

/**
 * Import a portable JSON file defining a Style Guide's settings (graphics rules, caption style,
 * transitions, sound effects, camera color look, and optional bundled preview/assets).
 * Returns `{ imported: false }` if the file isn't a structured Style Guide definition, so callers
 * can pass it to Scarlet in chat instead.
 */
export async function importStyleGuideDefinition(
  ctx: Ctx,
  user: User | null,
  rawText: string,
  fileName: string,
  opts: { styleGuideId?: string; signal?: AbortSignal } = {},
): Promise<{ imported: true; styleGuide: StyleGuideRecord } | { imported: false }> {
  const existing = opts.styleGuideId ? ctx.repos.styleGuides.get(opts.styleGuideId) : undefined;
  if (opts.styleGuideId && !existing) throw notFound(`style guide ${opts.styleGuideId}`);

  const baseName = fileName.replace(/\.(?:style\.)?json$/i, "");
  const existingAssetIds = new Set(existing?.assets.map(a => a.id) ?? []);
  const parsed = parseStyleGuideDefinitionJson(rawText, { fallbackName: baseName, existingAssetIds });
  if (!parsed) {
    ctx.log(`[style-guides] the file isn't a style guide definition${existing ? ` for ${existing.id}` : ""}: it goes to Scarlet in chat`);
    return { imported: false };
  }
  if (existing) requireNoStyleGuideEdit(ctx, existing.id);

  // Decode any bundled assets and remap old asset IDs to fresh local IDs.
  const decodedAssets: Array<{ oldId?: string; newId: string; name: string; mime?: string; data: Buffer }> = [];
  const assetIdMap = new Map<string, string>();
  if (parsed.assets?.length) {
    for (const item of parsed.assets) {
      // On an in-place re-import into the same guide, keep its existing asset instead of duplicating it.
      if (item.id && existingAssetIds.has(item.id)) continue;
      const data = decodeBase64Strict(item.dataBase64, MAX_IMPORTED_BINARY_BYTES);
      if (!data) continue;
      const safeName = attachmentName(item.name);
      const id = newId("sga");
      const mime = item.mime && item.mime !== "application/octet-stream" ? item.mime.slice(0, 200) : mimeFor(safeName);
      decodedAssets.push({ oldId: item.id, newId: id, name: safeName, ...(mime && { mime }), data });
      if (item.id && !assetIdMap.has(item.id)) assetIdMap.set(item.id, id);
    }
  }

  // A graphic links the style's logo and the captions name its font where the maker has them. Point both at the files here.
  const library = ctx.paths.styleGuidesLibrary, styleId = existing?.id ?? newId("sg");
  const here = (text: string) => localText(library)(renameFiles(portableText(library)(text), styleId,
    id => assetIdMap.get(id) ?? (existingAssetIds.has(id) ? id : undefined)));
  Object.assign(parsed, eachText(parsed, here));

  // Remap graphic, sound and LUT asset references to the newly minted local asset IDs; drop refs whose bundled asset was invalid.
  let graphics = parsed.graphics;
  let sounds = parsed.sounds;
  let transitions = parsed.transitions;
  if (graphics) {
    const keptGraphicIds = new Set<string>();
    const remapped: StyleGuideGraphic[] = [];
    for (const graphic of graphics) {
      if (graphic.assetId) {
        const mapped = assetIdMap.get(graphic.assetId);
        if (mapped) {
          remapped.push({ ...graphic, assetId: mapped });
          keptGraphicIds.add(graphic.id);
        } else if (existingAssetIds.has(graphic.assetId)) {
          remapped.push(graphic);
          keptGraphicIds.add(graphic.id);
        } else if (graphic.html?.trim()) {
          remapped.push({ ...graphic, assetId: undefined });
          keptGraphicIds.add(graphic.id);
        }
      } else if (graphic.html?.trim()) {
        remapped.push(graphic);
        keptGraphicIds.add(graphic.id);
      }
    }
    graphics = remapped;
    if (transitions) {
      let lostDefault = false;
      transitions = transitions
        .filter(t => {
          if (t.type === "sting" && (!t.graphicId || !keptGraphicIds.has(t.graphicId))) {
            if (t.isDefault) lostDefault = true;
            return false;
          }
          return true;
        })
        .map(t => (t.graphicId && !keptGraphicIds.has(t.graphicId) ? { ...t, graphicId: undefined } : t));
      if (lostDefault && transitions.length > 0 && !transitions.some(t => t.isDefault)) {
        transitions = transitions.map((t, i) => (i === 0 ? { ...t, isDefault: true } : t));
      }
    }
  }
  if (sounds) {
    const keptSoundIds = new Set<string>();
    const remapped: StyleGuideSound[] = [];
    for (const sound of sounds) {
      if (sound.source === "asset") {
        if (!sound.assetId) continue;
        const mapped = assetIdMap.get(sound.assetId);
        if (mapped) {
          remapped.push({ ...sound, assetId: mapped });
          keptSoundIds.add(sound.id);
        } else if (existingAssetIds.has(sound.assetId)) {
          remapped.push(sound);
          keptSoundIds.add(sound.id);
        }
      } else {
        remapped.push(sound);
        keptSoundIds.add(sound.id);
      }
    }
    sounds = remapped;
    if (transitions) {
      transitions = transitions.map(t =>
        t.soundId && !t.soundId.startsWith("builtin:") && !keptSoundIds.has(t.soundId)
          ? { ...t, soundId: undefined }
          : t,
      );
    }
  }

  let colorLook = parsed.colorLook;
  if (colorLook && colorLook.lutAssetId) {
    const mapped = assetIdMap.get(colorLook.lutAssetId);
    if (mapped) {
      colorLook = { ...colorLook, lutAssetId: mapped };
    } else if (!existingAssetIds.has(colorLook.lutAssetId)) {
      colorLook = { ...colorLook, lutAssetId: undefined, lutName: undefined, lutPurpose: undefined };
    }
  }

  if (colorLook?.references) {
    colorLook = { ...colorLook, references: colorLook.references.flatMap(ref => {
      const assetId = assetIdMap.get(ref.assetId) ?? (existingAssetIds.has(ref.assetId) ? ref.assetId : undefined);
      return assetId ? [{ ...ref, assetId }] : [];
    }) };
  }

  // Validate any bundled preview PNG + HTML + linked files.
  const rawPreviewPng = parsed.preview?.pngBase64
    ? decodeBase64Strict(parsed.preview.pngBase64, MAX_IMPORTED_BINARY_BYTES)
    : null;
  const previewPng = rawPreviewPng && isPngBuffer(rawPreviewPng) ? rawPreviewPng : null;
  const pngDims = previewPng ? pngDimensions(previewPng) : null;
  const previewHtml = parsed.preview?.html?.trim() ? parsed.preview.html : undefined;
  const previewWidth = parsed.preview?.width ?? pngDims?.width ?? PREVIEW_WIDTH;
  const previewHeight = parsed.preview?.height ?? pngDims?.height ?? PREVIEW_HEIGHT;
  const previewLinked: Array<{ path: string; data: Buffer }> = [];
  if (parsed.preview?.linked?.length) {
    for (const entry of parsed.preview.linked) {
      const safeName = safeLinkedFilename(entry.path);
      if (!safeName) continue;
      const data = decodeBase64Strict(entry.dataBase64, MAX_IMPORTED_BINARY_BYTES);
      if (!data) continue;
      previewLinked.push({ path: safeName, data });
    }
  }

  const writeBundledAssets = async (guideId: string): Promise<{ records: StyleGuideAsset[]; folders: string[] }> => {
    const records: StyleGuideAsset[] = [];
    const folders: string[] = [];
    const ts = now();
    for (const item of decodedAssets) {
      const folder = join(ctx.paths.styleGuideAssets(guideId), item.newId);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      folders.push(folder);
      await writeFile(join(folder, item.name), item.data, { flag: "wx", mode: 0o600, signal: opts.signal });
      records.push({
        id: item.newId,
        name: item.name,
        size: item.data.byteLength,
        ...(item.mime && { mime: item.mime }),
        createdAt: ts,
      });
    }
    return { records, folders };
  };

  const writeBundledPreview = async (guideId: string): Promise<StyleGuideRecord["preview"] | undefined> => {
    if (!previewPng) return undefined;
    const previewDir = ctx.paths.styleGuidePreview(guideId);
    const staging = `${previewDir}.${randomUUID()}`;
    await mkdir(staging, { recursive: true, mode: 0o700 });
    let swapped = false;
    try {
      await writeFile(join(staging, "preview.png"), previewPng, { mode: 0o600, signal: opts.signal });
      if (previewHtml) {
        await writeFile(join(staging, "index.html"), previewHtml, "utf8");
      }
      if (previewLinked.length) {
        await mkdir(join(staging, "linked"), { recursive: true, mode: 0o700 });
        for (const item of previewLinked) {
          await writeFile(join(staging, "linked", item.path), item.data, { mode: 0o600, signal: opts.signal });
        }
      }
      await mkdir(dirname(previewDir), { recursive: true, mode: 0o700 });
      // An update may have begun while the files were being written: the style keeps its picture then, too.
      if (existing) requireNoStyleGuideEdit(ctx, existing.id);
      await swapInFolder(staging, previewDir, line => ctx.log(`[style-guides] ${guideId} preview: ${line}`));
      swapped = true;
      return { updatedAt: now(), width: previewWidth, height: previewHeight };
    } finally {
      if (!swapped) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const renderPreviewHtmlFallback = async (guideId: string): Promise<StyleGuideRecord | undefined> => {
    if (!previewHtml) return undefined;
    try {
      if (previewLinked.length) {
        const linkedDir = join(ctx.paths.styleGuidePreview(guideId), "linked");
        await mkdir(linkedDir, { recursive: true, mode: 0o700 });
        for (const item of previewLinked) {
          await writeFile(join(linkedDir, item.path), item.data, { mode: 0o600, signal: opts.signal });
        }
      }
      const rendered = await renderStyleGuidePreview(ctx, guideId, { html: previewHtml, width: previewWidth, height: previewHeight }, opts.signal);
      return rendered.styleGuide;
    } catch (error) {
      if (!(error instanceof ChromeNotFound)) {
        ctx.log(`[style-guides] imported preview render skipped for ${guideId}: ${clip(errorMessage(error))}`);
      }
      return undefined;
    }
  };

  if (existing) {
    const writtenFolders: string[] = [];
    try {
      const { records: addedAssets, folders } = await writeBundledAssets(existing.id);
      writtenFolders.push(...folders);
      const previewMeta = await writeBundledPreview(existing.id);
      let styleGuide = ctx.db.transaction(() => {
        const current = ctx.repos.styleGuides.get(existing.id);
        if (!current) throw notFound(`style guide ${existing.id}`);
        requireNoStyleGuideEdit(ctx, existing.id);
        return updateStyleGuide(ctx, user, current, {
          ...(parsed.description !== undefined && { description: parsed.description }),
          ...(parsed.instructions !== undefined && { instructions: parsed.instructions }),
          ...(parsed.captionStyle !== undefined && { captionStyle: parsed.captionStyle }),
          ...(parsed.isDefault !== undefined && { isDefault: parsed.isDefault }),
          ...(transitions !== undefined && { transitions }),
          ...(graphics !== undefined && { graphics }),
          ...(sounds !== undefined && { sounds }),
          // A style file carries no picture of a shot. One already here keeps its own.
          ...(parsed.shots && { shots: parsed.shots.map(s => ({ ...s, pictureAssetId: s.pictureAssetId ?? current.shots?.find(c => c.id === s.id)?.pictureAssetId })) }),
          ...(colorLook !== undefined && { colorLook }),
          ...(addedAssets.length > 0 && { assets: [...current.assets, ...addedAssets] }),
          ...(previewMeta && { preview: previewMeta }),
        });
      }, "immediate")();

      if (!previewMeta && previewHtml) {
        styleGuide = (await renderPreviewHtmlFallback(styleGuide.id)) ?? styleGuide;
      }
      ctx.log(`[style-guides] definition imported into ${styleGuide.id}`);
      return { imported: true, styleGuide };
    } catch (error) {
      for (const folder of writtenFolders) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  const created = ctx.db.transaction(() => {
    const baseSlug = parsed.name || slugifyStyleGuideName(baseName) || "imported-style";
    let uniqueName = baseSlug;
    let suffix = 2;
    while (findDuplicateStyleGuide(ctx, uniqueName)) {
      uniqueName = `${baseSlug}-${suffix++}`;
    }
    return createStyleGuide(
      ctx,
      user,
      {
        name: uniqueName,
        description: parsed.description,
        instructions: parsed.instructions,
        ...(parsed.captionStyle ? { captionStyle: parsed.captionStyle } : {}),
        isDefault: parsed.isDefault,
        ...(decodedAssets.length === 0 && transitions !== undefined ? { transitions } : {}),
        ...(decodedAssets.length === 0 && graphics !== undefined ? { graphics } : {}),
        ...(decodedAssets.length === 0 && sounds !== undefined ? { sounds } : {}),
        ...(decodedAssets.length === 0 && parsed.shots ? { shots: parsed.shots } : {}),
        ...(decodedAssets.length === 0 && colorLook ? { colorLook } : {}),
      },
      { id: styleId, source: "import" },
    );
  }, "immediate")();

  let styleGuide = created;
  if (decodedAssets.length > 0 || previewPng || previewHtml) {
    try {
      const { records: addedAssets } = await writeBundledAssets(created.id);
      const previewMeta = await writeBundledPreview(created.id);
      if (addedAssets.length > 0 || previewMeta) {
        styleGuide = ctx.db.transaction(() => {
          const current = ctx.repos.styleGuides.get(created.id);
          if (!current) throw notFound(`style guide ${created.id}`);
          return updateStyleGuide(ctx, null, current, {
            ...(addedAssets.length > 0 && { assets: addedAssets }),
            ...(decodedAssets.length > 0 && transitions !== undefined && { transitions }),
            ...(decodedAssets.length > 0 && graphics !== undefined && { graphics }),
            ...(decodedAssets.length > 0 && sounds !== undefined && { sounds }),
            ...(decodedAssets.length > 0 && parsed.shots && { shots: parsed.shots }),
            ...(decodedAssets.length > 0 && colorLook !== undefined && { colorLook }),
            ...(previewMeta && { preview: previewMeta }),
          });
        }, "immediate")();
      }
      if (!previewMeta && previewHtml) {
        styleGuide = (await renderPreviewHtmlFallback(created.id)) ?? styleGuide;
      }
    } catch (error) {
      ctx.db.transaction(() => {
        const current = ctx.repos.styleGuides.get(created.id);
        if (current) deleteStyleGuide(ctx, current, null);
      }, "immediate")();
      throw error;
    }
  }

  ctx.log(`[style-guides] definition imported as a new guide, ${styleGuide.id}`);
  return { imported: true, styleGuide };
}

// ---------------------------------------------------------------------------
// Design preview background (uploaded photo/video or clip from an existing project)
// ---------------------------------------------------------------------------

export const MAX_PREVIEW_BACKDROP_UPLOAD_BYTES = 500 * 1024 * 1024;
const PREVIEW_BACKDROP_POSTER_WIDTH = 1280;
const PREVIEW_BACKDROP_VIDEO_HEIGHT = 720;
const PREVIEW_BACKDROP_CLIP_SECONDS = 10;

function suggestedPreviewTime(duration?: number): number {
  if (!duration || !Number.isFinite(duration) || duration <= 0.5) return 0;
  if (duration >= 12) return Math.round(Math.min(8, duration * 0.2) * 10) / 10;
  return Math.round(Math.min(2, duration * 0.25) * 10) / 10;
}

export function styleGuidePreviewBackdropPath(ctx: Ctx, guideId: string, variant: "video" | "poster"): string {
  return join(ctx.paths.styleGuideBackdrop(guideId), variant === "video" ? "clip.mp4" : "poster.jpg");
}

/**
 * List non-deleted projects and their available video/image clips so the editor (or Scarlet in Style chat)
 * can pick an existing video to use behind the design preview.
 */
export async function listStyleGuidePreviewSources(ctx: Ctx): Promise<StyleGuidePreviewSourceProject[]> {
  const rows = ctx.db
    .prepare("SELECT id, name, updated_at FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC")
    .all() as Array<{ id: string; name: string; updated_at: string | null }>;

  const projects: StyleGuidePreviewSourceProject[] = [];
  for (const row of rows) {
    const mediaList = ctx.repos.projects.listMedia(row.id);
    const candidates = mediaList.filter(m => m.kind === "video" || m.kind === "image");
    if (!candidates.length) continue;

    const clips: StyleGuidePreviewSourceClip[] = [];
    for (const m of candidates) {
      const resolved = await resolveMediaFileAsync(ctx.paths.media(row.id), m);
      if (!resolved) continue;
      const info = await stat(resolved).catch(() => null);
      if (!info?.isFile()) continue;
      clips.push({
        mediaId: m.id,
        name: m.name,
        kind: m.kind === "video" ? "video" : "image",
        ...(m.duration !== undefined && m.duration > 0 ? { duration: m.duration } : {}),
        ...(m.width && m.width > 0 ? { width: m.width } : {}),
        ...(m.height && m.height > 0 ? { height: m.height } : {}),
        suggestedTime: m.kind === "video" ? suggestedPreviewTime(m.duration) : 0,
      });
    }
    if (!clips.length) continue;
    clips.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "video" ? -1 : 1;
      return (b.duration ?? 0) - (a.duration ?? 0);
    });
    projects.push({
      projectId: row.id,
      projectName: row.name,
      ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
      clips,
    });
  }
  return projects;
}

export type PreviewBackdropInput =
  | { kind: "upload"; name: string; data: AsyncIterable<Uint8Array>; mime?: string; time?: number; mode?: "video" | "image" }
  | { kind: "request"; body: SetStyleGuidePreviewBackdropRequest };

export async function setStyleGuidePreviewBackdrop(
  ctx: Ctx,
  user: User | null,
  guideId: string,
  input: PreviewBackdropInput,
  opts: { signal?: AbortSignal; author?: Author } = {},
): Promise<StyleGuideRecord> {
  const signal = opts.signal;
  const existing = ctx.repos.styleGuides.get(guideId);
  if (!existing) throw notFound(`style guide ${guideId}`);

  const started = Date.now();
  let tempUploadPath: string | undefined;
  let sourcePath = "";
  let displayName = "Preview footage";
  let sourceProjectId: string | undefined;
  let sourceProjectName: string | undefined;
  let sourceMediaId: string | undefined;
  let requestedTime: number | undefined;
  let requestedMode: "video" | "image" | undefined;
  let knownColor: MediaAsset["color"] | undefined;
  let knownWidth: number | undefined;
  let knownHeight: number | undefined;
  let knownDuration: number | undefined;

  try {
    if (input.kind === "upload") {
      requestedTime = input.time;
      requestedMode = input.mode;
      const safeName = attachmentName(input.name || "preview");
      displayName = safeName;
      await mkdir(ctx.paths.tmp, { recursive: true, mode: 0o700 });
      tempUploadPath = join(ctx.paths.tmp, `sg-backdrop-${randomUUID()}${extname(safeName) || ".bin"}`);
      const uploadData = input.data;
      let size = 0;
      async function* counted() {
        for await (const chunk of uploadData) {
          size += chunk.byteLength;
          if (size > MAX_PREVIEW_BACKDROP_UPLOAD_BYTES) {
            throw new HttpError(
              413,
              "attachment_too_large",
              `A preview file can be up to ${MAX_PREVIEW_BACKDROP_UPLOAD_BYTES / 1024 / 1024} MB.`,
            );
          }
          yield chunk;
        }
      }
      await writeFile(tempUploadPath, counted(), { flag: "wx", mode: 0o600, signal });
      if (size === 0) throw badRequest("empty_file", "The uploaded preview file is empty.");
      sourcePath = tempUploadPath;
    } else {
      const body = input.body;
      requestedTime = body.time;
      requestedMode = body.mode;
      if (body.path) {
        const info = isAbsolute(body.path) ? await stat(body.path).catch(() => null) : null;
        if (!info?.isFile()) throw notFound("preview file");
        sourcePath = body.path;
        displayName = basename(body.path);
      } else if (body.assetId) {
        const found = await findStyleGuideAsset(ctx, guideId, body.assetId);
        if (!found) throw notFound("style guide asset");
        sourcePath = found.path;
        displayName = found.asset.name;
      } else if (body.mediaId) {
        const media = ctx.repos.projects.getMedia(body.mediaId);
        if (!media || (body.projectId && media.projectId !== body.projectId)) {
          throw notFound("project media");
        }
        if (media.kind === "audio") {
          throw badRequest("not_visual_media", "Choose a video or image clip for the design preview.");
        }
        const resolved = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media);
        const info = resolved ? await stat(resolved).catch(() => null) : null;
        if (!resolved || !info?.isFile()) {
          throw notFound("source media file");
        }
        const project = ctx.repos.projects.get(media.projectId);
        sourcePath = resolved;
        displayName = media.name;
        sourceProjectId = media.projectId;
        sourceProjectName = project?.name;
        sourceMediaId = media.id;
        knownColor = media.color;
        knownWidth = media.width;
        knownHeight = media.height;
        knownDuration = media.duration;
      } else {
        const sources = await listStyleGuidePreviewSources(ctx);
        const chosenProject = body.projectId
          ? sources.find(p => p.projectId === body.projectId)
          : sources.find(p => p.clips.some(c => c.kind === "video")) ?? sources[0];
        const chosenClip = chosenProject?.clips[0];
        if (!chosenProject || !chosenClip) {
          throw badRequest(
            "no_existing_video",
            body.projectId
              ? "That project has no available video or image footage to use in the preview."
              : "No existing project videos were found yet. Upload an image or video, or add footage to a project first.",
          );
        }
        const media = ctx.repos.projects.getMedia(chosenClip.mediaId);
        const resolved = media ? await resolveMediaFileAsync(ctx.paths.media(chosenProject.projectId), media) : undefined;
        if (!media || !resolved) throw notFound("source media file");
        sourcePath = resolved;
        displayName = media.name;
        sourceProjectId = chosenProject.projectId;
        sourceProjectName = chosenProject.projectName;
        sourceMediaId = media.id;
        knownColor = media.color;
        knownWidth = media.width;
        knownHeight = media.height;
        knownDuration = media.duration;
      }
    }

    const probed = await ctx.render.probeMedia(sourcePath, signal).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      throw badRequest("unreadable_preview_media", "Choose a valid image or video file for the design preview.");
    });
    if (probed.kind === "audio") {
      throw badRequest("not_visual_media", "Choose an image or video file for the design preview.");
    }

    const duration = probed.duration > 0 ? probed.duration : (knownDuration ?? 0);
    const width = probed.width && probed.width > 0 ? probed.width : (knownWidth && knownWidth > 0 ? knownWidth : PREVIEW_BACKDROP_POSTER_WIDTH);
    const height = probed.height && probed.height > 0 ? probed.height : (knownHeight && knownHeight > 0 ? knownHeight : PREVIEW_BACKDROP_VIDEO_HEIGHT);
    const isVideoSource = probed.kind === "video" && duration > 0.25;
    const still = !isVideoSource;
    const startTime = still
      ? 0
      : requestedTime !== undefined
        ? Math.min(Math.max(0, requestedTime), Math.max(0, duration - 0.1))
        : suggestedPreviewTime(duration);
    const color = probed.color ?? knownColor;
    const hdr = color?.hdr;
    const sdrLook = color?.sdrLook;
    const log = still ? undefined : logConversionOf(color);

    const backdropDir = ctx.paths.styleGuideBackdrop(guideId);
    const staging = `${backdropDir}.${randomUUID()}`;
    await mkdir(staging, { recursive: true, mode: 0o700 });
    let swapped = false;

    try {
      const posterWidth = Math.min(PREVIEW_BACKDROP_POSTER_WIDTH, Math.max(16, width));
      const posterJpeg = await ctx.render.extractFrame(sourcePath, startTime, {
        width: posterWidth,
        hdr,
        sdrLook,
        log,
        still,
        signal,
      }).catch((error: unknown) => {
        if (signal?.aborted) throw error;
        throw badRequest("unreadable_preview_media", "Couldn't read a picture from that file. Try another image or video.");
      });
      await writeFile(join(staging, "poster.jpg"), posterJpeg, { mode: 0o600, signal });

      let finalKind: "image" | "video" = "image";
      let clipDuration: number | undefined;
      const wantVideo = isVideoSource && requestedMode !== "image";
      if (wantVideo) {
        const clipLen = Math.min(duration, PREVIEW_BACKDROP_CLIP_SECONDS);
        let clipStart = startTime;
        let clipEnd = Math.min(duration, clipStart + clipLen);
        if (clipEnd - clipStart < Math.min(1.5, clipLen)) {
          clipEnd = duration;
          clipStart = Math.max(0, clipEnd - clipLen);
        }
        const clipPath = join(staging, "clip.mp4");
        try {
          await ctx.render.makeProxy(sourcePath, clipPath, {
            height: Math.min(PREVIEW_BACKDROP_VIDEO_HEIGHT, Math.max(2, height)),
            range: { start: clipStart, end: clipEnd },
            log,
            hwaccel: ctx.settings().render.hwaccel,
            signal,
          });
          const clipInfo = await stat(clipPath).catch(() => null);
          if (clipInfo?.isFile() && clipInfo.size > 0) {
            finalKind = "video";
            clipDuration = Math.max(0.1, Math.round((clipEnd - clipStart) * 1000) / 1000);
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          ctx.log(`[style-guides] ${guideId}: preview video loop couldn't be encoded, using still frame instead: ${clip(errorMessage(error))}`);
          await rm(clipPath, { force: true }).catch(() => undefined);
        }
      }

      await mkdir(dirname(backdropDir), { recursive: true, mode: 0o700 });
      await swapInFolder(staging, backdropDir, line => ctx.log(`[style-guides] ${guideId} backdrop: ${line}`));
      swapped = true;

      const meta = StyleGuidePreviewBackdrop.parse({
        kind: finalKind,
        name: displayName.slice(0, 255),
        width,
        height,
        ...(clipDuration !== undefined ? { duration: clipDuration } : {}),
        ...(sourceProjectId ? { sourceProjectId } : {}),
        ...(sourceProjectName ? { sourceProjectName: sourceProjectName.slice(0, 255) } : {}),
        ...(sourceMediaId ? { sourceMediaId } : {}),
        ...(!still ? { sourceTime: Math.round(startTime * 100) / 100 } : {}),
        updatedAt: now(),
      });

      const saved = ctx.db.transaction(() => {
        const current = ctx.repos.styleGuides.get(guideId);
        if (!current) throw notFound(`style guide ${guideId}`);
        return updateStyleGuide(ctx, user, current, { previewBackdrop: meta }, { author: opts.author });
      }, "immediate")();

      ctx.log(`[style-guides] ${guideId}: preview backdrop saved (${meta.kind}, ${meta.width}x${meta.height}) in ${humanDuration(Date.now() - started)}`);
      return saved;
    } finally {
      if (!swapped) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    if (tempUploadPath) await rm(tempUploadPath, { force: true }).catch(() => undefined);
  }
}

export function clearStyleGuidePreviewBackdrop(
  ctx: Ctx,
  user: User | null,
  guideId: string,
  extra: { author?: Author } = {},
): StyleGuideRecord {
  const existing = ctx.repos.styleGuides.get(guideId);
  if (!existing) throw notFound(`style guide ${guideId}`);
  const saved = updateStyleGuide(ctx, user, existing, { previewBackdrop: null }, extra);
  const folder = ctx.paths.styleGuideBackdrop(guideId);
  ctx.db.afterCommit(() => {
    void rm(folder, { recursive: true, force: true }).catch(() => undefined);
  });
  return saved;
}
