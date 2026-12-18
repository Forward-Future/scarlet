/**
 * Keeping a shot: the layout of a finished moment, read off a saved version of the video with the designs it is drawn
 * from, and kept in one of the editor's styles. A shot is saved when they ask for it, or say yes to one a request
 * finished and offers with its picture. Until that yes, what was read waits in the project's folder.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { graphicCoverage, renderTimelineFrame, resolveMediaFileAsync } from "@scarlet/render";
import { escapeGraphicHtml, extractGraphicSlots, instantiateGraphicTemplate, isHandOff, restoreGraphicTemplate, STYLE_GUIDE_LIMITS, StyleGuideShot,
  type OfferedShotResult, type SaveShotPicture, type SaveShotRequest, type SavedShotResult, type ShotOffer, type StyleGuideGraphic, type StyleGuideRecord, type Task, type User } from "@scarlet/shared";
import { clipEnd, describeShot, drawnPageAt, faceStretches, lookOf, newId, placeShot, readShot, renewShot, sameLook, SHOT_LIMITS, ShotLook, showsLook, usualFace,
  type Author, type MediaAsset, type Project, type ShotBox, type ShotLayer, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { clip } from "../logText.js";
import { errorMessage } from "../util.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { resolveBranchHeader } from "./branches.js";
import { faces } from "./faces.js";
import { graphicMedia, mimeFor, settledBox, stillMoments } from "./graphics.js";
import { pictureLane } from "./pictureWork.js";
import { previewPictures } from "./previewPictures.js";
import { createStyleGuide, listStyleGuides, resolveActiveStyleGuides, saveStyleGuideAsset, updateStyleGuide } from "./styleGuides.js";
import { FINISHED_TASK, saveTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";

type ShotDraft = Omit<StyleGuideShot, "id" | "createdAt" | "updatedAt" | "pictureAssetId">;
interface ReadDraft { shot: ShotDraft; look: ShotLook; from: number; to: number; at: number; version: string; notes: string[]; picture?: Buffer }

const PICTURE_WIDTH = 1280, PICTURE_WAIT_MS = 45_000;
/** How long a shot waits for the presenter's face to be found in the recordings. Read once, it is kept. */
const FACE_WAIT_SECONDS = 60;

/** Where the presenter usually sits in a recording, or why Scarlet can't say yet: it is still looking, or it couldn't look. */
interface Presenter { face?: ShotBox; unknown?: "looking" | "failed" }

/** `quick` looks at the middle minute alone, enough to tell a camera from a screen. */
async function presenter(ctx: Ctx, media: MediaAsset & { projectId: string }, quick: boolean, waitMs: number, signal?: AbortSignal): Promise<Presenter> {
  const minutes = faceStretches(media.duration ?? 0), stretches = quick ? [minutes[minutes.length >> 1]!] : minutes;
  const read = await Promise.all(stretches.map(async s => {
    const found = await faces(ctx, media, s, { waitMs, signal });
    return { done: found.done, error: found.error, spans: found.spans.map(p => ({ ...p, start: Math.max(p.start, s.from), end: Math.min(p.end, s.to) })).filter(p => p.end > p.start) };
  }));
  signal?.throwIfAborted();
  const unread = read.filter(r => !r.done), error = unread.find(r => r.error)?.error;
  if (error) throw new Error(error);
  if (unread.length) return { unknown: "looking" };
  return { face: usualFace(read.flatMap(r => r.spans), stretches.reduce((n, s) => n + s.to - s.from, 0)) };
}

/** The recordings behind a stretch: the camera has the presenter in it, and the screen ran beside it for most of its length. */
async function recordings(ctx: Ctx, timeline: Timeline, media: readonly (MediaAsset & { projectId: string })[], body: SaveShotRequest, signal?: AbortSignal) {
  const clips = timeline.tracks.filter(t => t.kind === "video" && !t.hidden).flatMap(t => t.clips.filter(c => c.kind === "media" && c.enabled !== false));
  const played = new Map<string, number>();
  for (const c of clips) if (c.kind === "media") played.set(c.mediaId, (played.get(c.mediaId) ?? 0) + clipEnd(c) - c.timelineIn);
  const here = media.filter(m => m.kind === "video" && clips.some(c => c.kind === "media" && c.mediaId === m.id && c.timelineIn < body.to && clipEnd(c) > body.from))
    .sort((a, b) => (played.get(b.id) ?? 0) - (played.get(a.id) ?? 0));
  const looked = new Map<string, Presenter>(), until = Date.now() + (body.wait ?? FACE_WAIT_SECONDS) * 1000;
  // Which recording is the camera is read from this, so what isn't known yet is never taken for nobody there.
  const look = async (m: MediaAsset & { projectId: string }, quick = false): Promise<Presenter> => {
    const key = `${m.id} ${quick}`;
    let found = looked.get(key);
    if (!found) {
      found = await presenter(ctx, m, quick, Math.max(0, until - Date.now()), signal).catch((error: unknown): Presenter => { signal?.throwIfAborted(); ctx.log(`[shots] ${m.id}: no face read: ${clip(errorMessage(error))}`); return { unknown: "failed" }; });
      looked.set(key, found);
    }
    if (found.unknown === "looking") throw conflict("still_looking", `Scarlet is still finding where the presenter sits in “${m.name}”, so nothing was kept. It carries on looking: ask again in a minute.`);
    return found;
  };
  const named = (id: string | undefined, part: string) => {
    if (id && !media.some(m => m.id === id)) throw badRequest("unknown_recording", `${id}, given as the ${part}, isn't in this project.`);
    return id;
  };
  let camera = named(body.camera, "camera");
  const screen = named(body.screen, "screen"), unread = new Set<string>();
  // Nobody in shot at the first look at any of them: look at more.
  for (const quick of [true, false]) if (!camera) for (const m of here.filter(m => m.id !== screen)) {
    const found = await look(m, quick);
    if (found.face) { camera = m.id; break; }
    if (found.unknown) unread.add(`“${m.name}” (${m.id})`);
  }
  if (!camera && unread.size) throw badRequest("name_the_camera", `Scarlet couldn't look for the presenter in ${[...unread].join(" and ")}. Say which recording they are in with \`camera\`, and which is of the screen with \`screen\`.`);
  const length = media.find(m => m.id === camera)?.duration ?? 0, sits = camera ? await look(media.find(m => m.id === camera)!) : undefined;
  return { camera, screen: screen ?? here.find(m => m.id !== camera && (!camera || (m.duration ?? 0) >= length / 2))?.id, face: sits?.face, unread: !!sits?.unknown };
}

const visibleText = (html: string) => [...new Set(html.replace(/<(style|script|title)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ").split(/<[^>]*>/)
  .map(t => t.replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean))];

/** A page's own files, by the ways it can spell each one's place beside it. */
async function filesOf(folder: string, html: string): Promise<Array<{ path: string; name: string; spelled: RegExp }>> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isFile() && !/^(?:index|template)\.html$/.test(e.name)).map(e => {
    const path = join(e.parentPath, e.name), name = relative(folder, path).split(sep).join("/");
    const spellings = [...new Set([name, name.split("/").map(encodeURIComponent).join("/"), encodeURI(name)])].sort((a, b) => b.length - a.length)
      .map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return { path, name, spelled: new RegExp(`(?<![\\w./-])(?:\\./)?(?:${spellings.join("|")})(?![\\w-])`, "g") };
  }).filter(f => html.search(f.spelled) >= 0);
}

/** How much of a design's own markup a page still has. A page drawn from another design shares a few lines at most. */
function sharedShare(design: string, page: string): number {
  const lines = [...new Set(design.split("\n").map(l => l.trim()).filter(l => l.length > 12 && !l.includes("{{")))];
  return lines.length ? lines.filter(l => page.includes(l)).length / lines.length : 0;
}

const ONE_WORD = /^(?:-?\d+(?:\.\d+)?(?:px|%|s)?|[a-z][a-z0-9-]*|#[0-9a-f]{3,8})$/i;

interface PictureDesign { design?: StyleGuideGraphic; name: string; fields?: Record<string, string>; fixed?: boolean; note?: string }

/** The design one of a shot's pictures is drawn from, its words and pictures taken out so new ones go in. */
async function designOf(ctx: Ctx, project: Project, media: MediaAsset, label: string | undefined, asked: SaveShotPicture | undefined, guides: readonly StyleGuideRecord[]): Promise<PictureDesign> {
  if (!media.graphic) return { name: asked?.name ?? "Picture" };
  const { page: file } = graphicMedia(ctx, project.id, media.id);
  const page = await readFile(file, "utf8").catch(() => undefined);
  if (page === undefined) return { name: asked?.name ?? "Picture", note: `The page “${media.name}” was drawn from is gone, so any picture goes in its place.` };
  const files = await filesOf(dirname(file), page);
  const pictures = files.filter(f => /^(?:image|video)\//.test(mimeFor(f.name) ?? ""));
  const { styleGuideId, graphicId } = media.graphic;
  const designs = (g: StyleGuideRecord) => [...g.graphics, ...(g.shots ?? []).flatMap(s => s.designs ?? [])].filter(d => d.html?.trim());
  const known = guides.flatMap(designs), own = guides.find(g => g.id === styleGuideId);
  const from = graphicId ? (own ? designs(own) : known).find(d => d.id === graphicId) : undefined;
  let html = page, name = asked?.name ?? from?.name, fields: Record<string, string> | undefined, fixed = asked?.same, note: string | undefined;

  // A page filled from a design, and perhaps changed by hand since, gets the design's blanks back where its words were.
  const restored = (from ? [from] : known).filter(d => d.html!.includes("{{") && (from || sharedShare(d.html!, page) > 0.6))
    .map(d => ({ d, ...restoreGraphicTemplate(d.html!, page) })).filter(r => Object.keys(r.values).length > r.lost.length).sort((a, b) => a.lost.length - b.lost.length)[0];
  if (asked?.changes) {
    for (const [blank, was] of Object.entries(asked.changes)) {
      const picture = files.find(f => f.name === was || basename(f.name) === was || was.endsWith(`/${f.name}`));
      const before = html;
      html = picture ? html.replace(picture.spelled, `{{${blank}}}`) : [was, escapeGraphicHtml(was)].reduce((h, text) => h.split(text).join(`{{${blank}}}`), html);
      if (html === before) throw badRequest("not_on_page", `“${clip(was, 80)}” isn't on “${media.name}” word for word. Its words: ${visibleText(page).slice(0, 12).map(t => `“${clip(t, 80)}”`).join(", ") || "none"}. Its pictures: ${pictures.map(f => f.name).join(", ") || "none"}.`);
    }
  } else if (restored && !fixed) {
    html = restored.html;
    name ??= restored.d.name;
    if (restored.lost.length) note = `${restored.lost.join(", ")} couldn't be told from the rest of its page, so ${restored.lost.length === 1 ? "it stays" : "they stay"} as here.`;
    fields = Object.fromEntries(Object.entries(restored.values).filter(([k, v]) => !v.trim() || (asked?.settings ? asked.settings.includes(k) : ONE_WORD.test(v.trim()))));
  } else if (!fixed) {
    const slots = extractGraphicSlots(page).filter(s => /data-slot/.test(page));
    if (slots.length) fields = Object.fromEntries(slots.filter(s => asked?.settings ? asked.settings.includes(s.name) : s.kind === "number" || s.kind === "boolean").map(s => [s.name, String(s.sample)]));
    // Nothing to read and nothing pictured: a shade, a frame, a line.
    else if (!visibleText(page).length && !pictures.length) fixed = true;
    else throw badRequest("name_what_changes", `“${media.name}” (${media.id}) is a page of its own. Say in \`pictures\` what changes on it from one use to the next, with \`changes\` (a name for each, and its exact text or file), or \`same: true\` if nothing does. Its words: ${visibleText(page).slice(0, 12).map(t => `“${clip(t, 80)}”`).join(", ") || "none"}. Its pictures: ${pictures.map(f => f.name).join(", ") || "none"}.`);
  }

  // What the page still links to is part of its look: it goes in the page, so the design stands on its own.
  for (const f of files) if (html.search(f.spelled) >= 0) {
    const data = await readFile(f.path);
    if (html.length + data.length * 4 / 3 > STYLE_GUIDE_LIMITS.graphicHtml) throw badRequest("design_too_large",
      `${f.name} is too large to keep with “${media.name}”. If it changes from one use to the next, name it in \`pictures[].changes\`.`);
    html = html.replace(f.spelled, `data:${mimeFor(f.name) ?? "application/octet-stream"};base64,${data.toString("base64")}`);
  }
  if (html.length > STYLE_GUIDE_LIMITS.graphicHtml) throw badRequest("design_too_large", `The page of “${media.name}” is too large to keep in a style.`);
  const still = media.graphic.holds?.reduce<{ start: number; end: number } | undefined>((best, h) => !best || h.end - h.start > best.end - best.start ? h : best, undefined);
  const duration = media.duration || media.graphic.duration;
  name = (name ?? label ?? media.name.replace(/\.[a-z0-9]{2,4}$/i, "")).slice(0, SHOT_LIMITS.layerName);
  const width = media.graphic.page?.width ?? media.width, height = media.graphic.page?.height ?? media.height;
  return {
    name, ...(fixed && { fixed: true }), ...(fields && Object.keys(fields).length && { fields }), note,
    design: { id: newId("gfx"), name, kind: "graphic", html, editableText: !fixed, usageRule: (from ?? restored?.d)?.usageRule ?? "", ...(duration && { duration }), ...(still && { hold: still }),
      ...(width && height && { width, height }), ...(media.hasAlpha !== undefined && { hasAlpha: media.hasAlpha }) },
  };
}

/** Where each drawn picture over the stretch has its solid part, read from the file for one drawn before Scarlet kept it. */
async function measureCards(ctx: Ctx, project: Project, timeline: Timeline, media: MediaAsset[], { from, to }: { from: number; to: number }, signal?: AbortSignal): Promise<void> {
  const over = new Set(timeline.tracks.filter(t => t.kind === "video" && !t.hidden).flatMap(t => t.clips.flatMap(c => c.kind === "media" && c.enabled !== false && c.timelineIn < to && clipEnd(c) > from ? [c.mediaId] : [])));
  await Promise.all(media.map(async (m, i) => {
    if (!over.has(m.id) || !m.graphic || m.graphic.fullFrame || m.graphic.box) return;
    const length = m.duration || m.graphic.duration || 0, { holds } = m.graphic, usual = [length / 2, length * 0.7];
    // One the video hasn't used for a while is stored packed: finding its file unpacks it.
    const box = await resolveMediaFileAsync(ctx.paths.media(project.id), m, signal).then(file => {
      if (!file) throw new Error("its file is missing");
      return graphicCoverage(file, [...usual, ...stillMoments(holds, usual)], project.settings, { signal });
    }).then(samples => settledBox(samples, holds)).catch((error: unknown) => { ctx.log(`[shots] ${m.id}: its edges couldn't be read: ${clip(errorMessage(error))}`); return undefined; });
    signal?.throwIfAborted();
    if (box) media[i] = { ...m, graphic: { ...m.graphic, box } };
  }));
}

/** Read a stretch of a saved version as a shot, with a picture of it. */
export async function readProjectShot(ctx: Ctx, project: Project, body: SaveShotRequest, guides: readonly StyleGuideRecord[], old?: Pick<StyleGuideShot, "layers">, signal?: AbortSignal): Promise<ReadDraft> {
  if (!project.head) throw badRequest("no_timeline", "There is no saved video to read a shot from yet.");
  const version = body.version ?? project.head, timeline = resolveTimeline(ctx, project, version);
  const media = ctx.repos.projects.listMedia(project.id).map(m => ({ ...m, projectId: project.id }));
  const { width, height, fps } = project.settings, canvas = { width, height, fps };
  const { camera, screen, face, unread } = await recordings(ctx, timeline, media, body, signal);
  await measureCards(ctx, project, timeline, media, body, signal);
  const asking = <T>(read: () => T): T => { try { return read(); } catch (error) { throw badRequest("bad_shot", errorMessage(error)); } };
  const kept = new Map(guides.flatMap(g => (g.shots ?? []).map(s => [s.id, s] as const)));
  const standsFor = ({ id, layer }: { id: string; layer: number }) => { const shot = kept.get(id); return shot && drawnPageAt(shot) === layer ? shot.layers[layer] : undefined; };
  const reading = asking(() => readShot(timeline, media, { from: body.from, to: body.to, at: body.at, canvas, camera, screen, standsFor })), page = reading.played.find(p => p.page);
  if (!reading.layers.some(l => l.plays === "camera" || l.plays === "screen")) throw badRequest("no_recording", "Neither the camera nor the screen shows there, so there is no layout to keep. Name the recording with `camera` or `screen` if it does.");
  const notes: string[] = [], designs: StyleGuideGraphic[] = [], layers: ShotLayer[] = [];
  const named = (id: string | undefined) => `${id} (${media.find(m => m.id === id)?.name})`;
  if (camera) notes.push(`The camera is ${named(camera)}${face ? "" : `, ${unread ? "where Scarlet couldn't look for a face" : "with no one face found in it"}, so another recording isn't fitted to sit the same`}.`);
  if (page) notes.push(`${named(page.mediaId)} is this moment's page: its place is the shot's, for the screen recording or for any page drawn for a moment.`);
  else if (reading.layers.some(l => l.plays === "screen")) notes.push(`The screen is ${named(screen)}.`);
  const drawn = new Map<string, PictureDesign>();
  for (const [i, layer] of reading.layers.entries()) {
    if (layer.plays === "camera" && layer.source && face) { layers.push({ ...layer, source: { ...layer.source, face } }); continue; }
    const asset = layer.plays === "picture" ? media.find(m => m.id === reading.played[i]!.mediaId) : undefined;
    if (!asset) { layers.push(layer); continue; }
    let made = drawn.get(asset.id);
    if (!made) {
      made = await designOf(ctx, project, asset, layer.name, body.pictures?.find(p => p.mediaId === asset.id), guides);
      drawn.set(asset.id, made);
      if (made.design) designs.push(made.design);
      const open = old?.layers[i]?.fields, settings = Object.entries(made.fields ?? {}).filter(([k, v]) => v && open?.[k] !== ""), takes = made.design?.html && !made.fixed ? extractGraphicSlots(made.design.html).map(s => s.name).filter(n => !(n in (made!.fields ?? {}))) : [];
      notes.push(made.fixed ? `“${made.name}” looks the same every time, so Scarlet draws it.`
        : `“${made.name}” is this moment's: each use ${takes.length ? `fills in ${takes.join(", ")}` : "brings its own picture"}${settings.length ? `, and keeps ${settings.map(([k, v]) => `${k} ${v}`).join(", ")}` : ""}.`, ...(made.note ? [made.note] : []));
    }
    layers.push({ ...layer, name: made.name, ...(made.design && { graphicId: made.design.id }), ...(made.fixed && { fixed: true }), ...(made.fields && { fields: made.fields }) });
  }
  const shot = asking(() => StyleGuideShot.omit({ id: true }).parse({ name: body.name, when: body.when, layers: old ? renewShot(old, { layers }).layers : layers, duration: Math.round((reading.to - reading.from) * 1000) / 1000, canvas: { width, height },
    from: { projectId: project.id, projectName: project.name.slice(0, 255), time: reading.from }, ...(designs.length && { designs }) }));
  // What was read must lay back down where it came from.
  asking(() => placeShot(timeline, media, { id: "shot", ...shot }, { from: reading.from, to: reading.to, canvas, camera, screen, withoutPictures: true, ...(page && { drawsPage: true }) }));
  return { shot, look: lookOf({ ...reading, layers }), from: reading.from, to: reading.to, at: reading.at, version, notes, picture: await still(ctx, project, timeline, reading.at, signal) };
}

/**
 * A frame of the video at a moment. It is the picture the editor is asked by, so it goes ahead with their own: a Mac low
 * on memory holds a run's pictures for as long as it is. A shot is kept without one when it can't be drawn in time.
 */
async function still(ctx: Ctx, project: Project, timeline: Timeline, at: number, signal?: AbortSignal): Promise<Buffer | undefined> {
  const { fps } = project.settings, frame = Math.floor(at * fps + 1e-6), root = ctx.paths.media(project.id);
  const range = { start: frame / fps, end: (frame + 1) / fps };
  const inputs = { lutRoots: ctx.paths.lutRoots, fontDirs: [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)], chromePath: ctx.options.env?.SCARLET_CHROME || undefined };
  try {
    return await pictureLane(ctx).run(lane => renderTimelineFrame(project, timeline, range, root, lane, PICTURE_WIDTH, { ...inputs, pictureSource: previewPictures(root, { signal: lane }) })
      .catch((error: unknown) => { lane.throwIfAborted(); ctx.log(`[shots] drawing ${at.toFixed(2)} s from the originals: ${clip(errorMessage(error))}`);
        return renderTimelineFrame(project, timeline, range, root, lane, PICTURE_WIDTH, inputs); }), { signal: AbortSignal.any([AbortSignal.timeout(PICTURE_WAIT_MS), ...(signal ? [signal] : [])]), priority: true, composite: project.settings });
  } catch (error) {
    signal?.throwIfAborted();
    ctx.log(`[shots] no picture of ${project.id} at ${at.toFixed(2)} s: ${clip(errorMessage(error))}`);
    return undefined;
  }
}

/** The style a shot goes in: the one named, the one whose shot it is a new look of, or the one the request works in. */
function styleFor(ctx: Ctx, body: Pick<SaveShotRequest, "styleGuideId" | "replaces" | "name">, projectId: string, taskId?: string): StyleGuideRecord | undefined {
  const all = listStyleGuides(ctx), slug = body.styleGuideId?.replace(/^@+/, "").toLowerCase();
  if (slug) {
    const guide = all.find(g => g.id === body.styleGuideId || g.name.toLowerCase() === slug);
    if (!guide) throw notFound(`a style called “${body.styleGuideId}”`);
    return guide;
  }
  // The style of the editor's own words, or their Default, comes before one a skill names for some of their videos.
  const rank = (a: { reason?: string; isDefault?: boolean }) => a.reason === "mentioned" ? 0 : a.isDefault ? 1 : 2;
  const active = resolveActiveStyleGuides(ctx, { projectId, taskId }).flatMap(a => { const guide = all.find(g => g.id === a.id); return guide ? [{ guide, rank: rank({ reason: a.reason, isDefault: guide.isDefault }) }] : []; })
    .sort((a, b) => a.rank - b.rank).map(a => a.guide);
  const holds = (g: StyleGuideRecord, ref: string) => !!g.shots?.some(s => s.id === ref || s.name.toLowerCase() === ref.trim().toLowerCase());
  if (body.replaces) {
    const guide = [...active, ...all].find(g => holds(g, body.replaces!));
    if (!guide) throw notFound(`a saved shot called “${body.replaces}”`);
    return guide;
  }
  return active[0] ?? all.find(g => g.isDefault) ?? (all.length === 1 ? all[0] : undefined);
}

/** The shot in a style that a save by this name takes the place of. */
const taken = (guide: StyleGuideRecord | undefined, body: Pick<SaveShotRequest, "name" | "replaces">) =>
  guide?.shots?.find(s => s.id === body.replaces) ?? guide?.shots?.find(s => s.name.toLowerCase() === (body.replaces ?? body.name).trim().toLowerCase());

/** This name, or the first after it no shot in the style has: “Me beside a card 2”. */
function freeName(guide: StyleGuideRecord | undefined, name: string): string {
  const used = new Set(guide?.shots?.map(s => s.name.toLowerCase()));
  for (let n = 1, free = name; ; free = `${name.slice(0, SHOT_LIMITS.name - 4).trimEnd()} ${++n}`) if (!used.has(free.toLowerCase())) return free;
}

/** Put a shot in a style, in the place of the one it is a new look of. */
async function putShot(ctx: Ctx, user: User | null, guide: StyleGuideRecord | undefined, draft: Pick<ReadDraft, "shot" | "picture">, replaces: string | undefined, author?: Author): Promise<{ guide: StyleGuideRecord; shot: StyleGuideShot; replaced: boolean }> {
  if (!guide) {
    let name = "my-style";
    for (let n = 2; listStyleGuides(ctx).some(g => g.name === name); n++) name = `my-style-${n}`;
    guide = createStyleGuide(ctx, user, { name, description: "The shots you saved.", isDefault: !listStyleGuides(ctx).some(g => g.isDefault) });
  }
  if (!taken(guide, { name: draft.shot.name, replaces }) && (guide.shots?.length ?? 0) >= SHOT_LIMITS.perStyle) throw conflict("too_many_shots", `@${guide.name} has ${SHOT_LIMITS.perStyle} saved shots, the most a style keeps. Remove one first.`);
  const picture = draft.picture && await saveStyleGuideAsset(ctx, guide.id, `${draft.shot.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "shot"}.jpg`, (async function* () { yield draft.picture!; })(), "image/jpeg");
  const id = guide.id;
  return ctx.db.transaction(() => {
    const current = ctx.repos.styleGuides.get(id);
    if (!current) throw notFound(`style ${id}`);
    const old = taken(current, { name: draft.shot.name, replaces }), at = now();
    const shot: StyleGuideShot = { ...draft.shot, id: old?.id ?? newId("shot"), ...(picture && { pictureAssetId: picture.asset.id }), createdAt: old?.createdAt ?? at, updatedAt: at };
    const saved = updateStyleGuide(ctx, user, current, { shots: old ? (current.shots ?? []).map(s => s.id === old.id ? shot : s) : [...current.shots ?? [], shot] }, { author });
    return { guide: saved, shot, replaced: !!old };
  }, "immediate")();
}

const summed = (shot: Pick<StyleGuideShot, "id" | "name" | "when" | "layers" | "duration" | "canvas">) => ({ id: shot.id, name: shot.name, when: shot.when, layers: describeShot(shot) });

/** Keep a shot the editor asked for. */
export async function saveShot(ctx: Ctx, user: User | null, project: Project, body: SaveShotRequest, opts: { taskId?: string; author?: Author; signal?: AbortSignal; check?: () => void } = {}): Promise<SavedShotResult> {
  const guide = styleFor(ctx, body, project.id, opts.taskId);
  const draft = await readProjectShot(ctx, project, body, listStyleGuides(ctx), taken(guide, body), opts.signal);
  opts.check?.();
  const saved = await putShot(ctx, user, guide, draft, body.replaces, opts.author);
  ctx.log(`[shots] ${saved.shot.id} ${saved.replaced ? "updated" : "saved"} in ${saved.guide.id} from ${project.id}`);
  return { shot: summed(saved.shot), styleGuide: { id: saved.guide.id, name: saved.guide.name }, ...(saved.replaced && { replaced: true }), notes: draft.notes };
}

// ---------------------------------------------------------------------------
// Offering one
// ---------------------------------------------------------------------------

/** The most offers one request holds (`Task.shotOffers`). */
const OFFERS_HELD = 8;

const offerFolder = (ctx: Ctx, projectId: string, offerId: string) => join(ctx.paths.project(projectId), "shot-offers", offerId);

const dropFolders = async (ctx: Ctx, projectId: string, offers: Iterable<string>) => { for (const id of offers) await rm(offerFolder(ctx, projectId, id), { recursive: true, force: true }).catch(() => undefined); };

/** The request the editor sees a run under: a hand-off works for another. */
const requestOf = (ctx: Ctx, task: Task): Task => (isHandOff(task) && task.context.checksTaskId ? ctx.repos.tasks.get(task.context.checksTaskId) : null) ?? task;

/** Drawing a design writes the clip's name and length into its page. Two pages apart only in those are the same design. */
const plainPages = (shot: Pick<ShotDraft, "layers" | "designs">) => ({ layers: shot.layers,
  designs: shot.designs?.map(d => ({ id: d.id, html: d.html && instantiateGraphicTemplate(d.html, { duration: 1, title: "design" }).html })) });
const looksLike = (a: Pick<ShotDraft, "layers" | "designs">, b: Pick<ShotDraft, "layers" | "designs">) => sameLook(plainPages(a), plainPages(b));

/**
 * Read a finished shot and put it to the editor at the end of the request. One of the same moment, or by the same name,
 * that still waits on them anywhere in the project is replaced: the last look is the one they are asked about. With
 * Learnings off, Scarlet asks for nothing to keep: a look is saved only when their own words ask for it.
 */
export async function offerShot(ctx: Ctx, project: Project, task: Task, body: SaveShotRequest, opts: { signal?: AbortSignal; check?: () => void } = {}): Promise<OfferedShotResult> {
  if (!ctx.settings().learningChecks) throw conflict("learnings_off", "The editor turned Learnings off, so Scarlet doesn't ask them what to keep. Save this look only if their own words ask for it.");
  const guide = styleFor(ctx, body, project.id, task.id), old = taken(guide, body);
  const draft = await readProjectShot(ctx, project, body, listStyleGuides(ctx), old, opts.signal);
  // Asked once: not about a look they have, or one they turned down.
  const kept = listStyleGuides(ctx).flatMap(g => g.shots ?? []).find(s => looksLike(s, draft.shot));
  if (kept) throw conflict("shot_saved", `This is “${kept.name}” as it is already saved, so there is nothing to ask the editor.`);
  for (const other of offersIn(ctx, project.id)) for (const o of other.shotOffers!) {
    if (o.state !== "declined") continue;
    const no = await readOffer(ctx, project.id, o.id);
    if (no && looksLike(no, draft.shot)) throw conflict("shot_declined", `The editor was asked about this look as “${o.name}” and said no. Save it only if they ask for it.`);
  }
  const id = newId("shot"), folder = offerFolder(ctx, project.id, id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(join(folder, "shot.json"), JSON.stringify(draft.shot), { mode: 0o600 });
  await writeFile(join(folder, "look.json"), JSON.stringify(draft.look), { mode: 0o600 });
  if (draft.picture) await writeFile(join(folder, "picture.jpg"), draft.picture, { mode: 0o600 });
  const offer: ShotOffer = { id, name: draft.shot.name, when: draft.shot.when, ...(old && { replaces: { id: old.id, name: old.name } }), ...(guide && { styleGuide: { id: guide.id, name: guide.name } }),
    version: draft.version, from: draft.from, to: draft.to, at: draft.at, state: "offered", createdAt: now() };
  const replaced: string[] = [], dropped: string[] = [];
  try {
    ctx.db.transaction(() => {
      opts.check?.();
      const target = requestOf(ctx, ctx.repos.tasks.get(task.id) ?? task);
      const same = (o: ShotOffer) => o.state === "offered" && (o.name.toLowerCase() === offer.name.toLowerCase() || !!o.replaces && o.replaces.id === offer.replaces?.id
        || Math.min(o.to, offer.to) - Math.max(o.from, offer.from) > Math.min(o.to - o.from, offer.to - offer.from) / 2);
      const without = (offers: readonly ShotOffer[] = []) => offers.filter(o => !same(o) || (replaced.push(o.id), false));
      for (const other of waitingOffers(ctx, project.id)) if (other.id !== target.id && other.shotOffers!.some(same)) saveTask(ctx, { ...other, shotOffers: without(other.shotOffers) });
      // A request holds so many. The oldest makes room, and the run is told of any the editor hadn't answered.
      const all = [...without(target.shotOffers), offer], over = all.slice(0, -OFFERS_HELD);
      dropped.push(...over.filter(o => o.state === "offered").map(o => o.name));
      replaced.push(...over.map(o => o.id));
      saveTask(ctx, { ...target, shotOffers: all.slice(-OFFERS_HELD) });
    }, "immediate")();
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  await dropFolders(ctx, project.id, replaced);
  ctx.log(`[shots] ${id} offered by ${task.id}${old ? `, a new look for ${old.id}` : ""}`);
  return { offer, look: draft.look, layers: describeShot(draft.shot), notes: draft.notes, ...(dropped.length && { dropped }) };
}

const offersIn = (ctx: Ctx, projectId: string): Task[] => ctx.repos.tasks.select("project_id = ? AND json_extract(json, '$.shotOffers') IS NOT NULL", [projectId]);
const waitingOffers = (ctx: Ctx, projectId: string): Task[] => offersIn(ctx, projectId).filter(t => t.shotOffers?.some(o => o.state === "offered"));

/** What was read of an offered shot. Undefined once its files are gone. */
const readOffer = (ctx: Ctx, projectId: string, offerId: string): Promise<ShotDraft | undefined> =>
  readFile(join(offerFolder(ctx, projectId, offerId), "shot.json"), "utf8").then(text => StyleGuideShot.omit({ id: true }).parse(JSON.parse(text))).catch(() => undefined);

/**
 * Take back an offer whose look the video no longer has: the editor undid it, or it was changed again since. While the
 * request that made it is still at work it stays, for that request to offer the look it ends on.
 */
export async function dropChangedOffers(ctx: Ctx, projectId: string): Promise<void> {
  const gone = new Set<string>();
  for (const { shotOffers, context } of waitingOffers(ctx, projectId).filter(t => FINISHED_TASK.has(t.state))) {
    // Each is looked for in the mix its request works on: another one open now says nothing about it.
    let timeline: Timeline | undefined;
    try { timeline = resolveTimeline(ctx, resolveBranchHeader(ctx, projectId, context.branch, context.branchId)); }
    catch (error) { if (!(error instanceof HttpError)) throw error; }
    for (const o of shotOffers!) if (o.state === "offered") {
      const look = await readFile(join(offerFolder(ctx, projectId, o.id), "look.json"), "utf8").then(text => ShotLook.parse(JSON.parse(text))).catch(() => undefined);
      if (!look || !timeline || !showsLook(timeline, look)) gone.add(o.id);
    }
  }
  if (!gone.size) return;
  ctx.db.transaction(() => {
    for (const task of waitingOffers(ctx, projectId)) if (task.shotOffers!.some(o => gone.has(o.id) && o.state === "offered"))
      saveTask(ctx, { ...task, shotOffers: task.shotOffers!.filter(o => !gone.has(o.id) || o.state !== "offered") });
  }, "immediate")();
  await dropFolders(ctx, projectId, gone);
  ctx.log(`[shots] ${projectId}: took back ${[...gone].join(", ")}: the video no longer has the look`);
}

/** Look at the waiting offers again whenever the video or a request changes, once it has settled. */
export function wireShotOffers(ctx: Ctx) {
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();
  ctx.bus.on("ws", event => {
    if (event.type !== "change.updated" && event.type !== "project.updated" && event.type !== "branch.historyMoved" && !(event.type === "task.updated" && FINISHED_TASK.has(event.task.state))) return;
    const { projectId } = event;
    if (!projectId) return;
    clearTimeout(waiting.get(projectId));
    const timer = setTimeout(() => {
      waiting.delete(projectId);
      dropChangedOffers(ctx, projectId).catch((error: unknown) => ctx.log(`[shots] couldn't check what ${projectId} still offers: ${clip(errorMessage(error))}`));
    }, 400);
    timer.unref?.();
    waiting.set(projectId, timer);
  });
}

/** The editor's yes keeps the shot as its picture shows it, at once. Their no drops it. */
export async function answerShotOffer(ctx: Ctx, user: User, project: Project, taskId: string, offerId: string, save: boolean): Promise<Task> {
  const waiting = () => {
    const task = ctx.repos.tasks.get(taskId), offer = task?.shotOffers?.find(o => o.id === offerId);
    if (!task || task.projectId !== project.id || !offer) throw notFound("that shot");
    if (offer.state !== "offered") throw conflict("already_answered", offer.state === "saved" ? "This shot is already saved." : "You already said no to this shot.");
    return { task, offer };
  };
  const settle = (change: Partial<ShotOffer>) => ctx.db.transaction(() => {
    const { task } = waiting();
    return saveTask(ctx, { ...task, shotOffers: task.shotOffers!.map(o => o.id === offerId ? { ...o, ...change } : o) });
  }, "immediate")();
  const { offer } = waiting(), folder = offerFolder(ctx, project.id, offerId);
  if (!save) {
    const task = settle({ state: "declined" });
    logActivity(ctx, { projectId: project.id, actor: actorFor(user), type: "shot.declined", summary: `${user.name} left the shot ${quote(offer.name)} out of their style`, data: { offerId } });
    return task;
  }
  const shot = await readOffer(ctx, project.id, offerId);
  if (!shot) throw conflict("shot_gone", "Its files are no longer on this computer.");
  const picture = await readFile(join(folder, "picture.jpg")).catch(() => undefined);
  // The style may have changed since: a shot it was a new look for may be gone, and then it is a new one, and so may the
  // style. One of its name kept since, such as another video's, is another shot: a yes to this one never writes over it.
  const all = listStyleGuides(ctx), replaces = all.some(g => g.shots?.some(s => s.id === offer.replaces?.id)) ? offer.replaces!.id : undefined;
  const guide = styleFor(ctx, { name: offer.name, replaces, ...(!replaces && all.some(g => g.id === offer.styleGuide?.id) && { styleGuideId: offer.styleGuide!.id }) }, project.id, taskId);
  if (!replaces) shot.name = freeName(guide, shot.name);
  waiting();
  const put = await putShot(ctx, user, guide, { shot, picture }, replaces);
  ctx.log(`[shots] ${offerId} kept as ${put.shot.id} in ${put.guide.id}`);
  const task = settle({ state: "saved", name: put.shot.name, saved: { styleGuideId: put.guide.id, styleGuideName: put.guide.name, shotId: put.shot.id } });
  await dropFolders(ctx, project.id, [offerId]);
  return task;
}

/** The picture of a shot the editor is asked about. */
export const shotOfferPicture = (ctx: Ctx, projectId: string, offerId: string) => {
  if (!/^[a-zA-Z0-9_-]+$/.test(offerId)) throw notFound("that shot");
  return join(offerFolder(ctx, projectId, offerId), "picture.jpg");
};
