/** Laying the editor's saved shots: which recording is which, where the presenter sits, and the parts Scarlet draws itself. */
import { clipEnd, describeShot, drawnPageAt, faceStretches, placeShot, showsLook, usualFace, type MediaAsset, type PageAsk, type PlacedShot, type Project, type ShotBox, type ShotLayer, type ShotLook, type ShotPicture, type Timeline } from "@scarlet/timeline";
import { areaAt, extractGraphicSlots, isGraphicRenderPending, SaveShotPicture, SaveShotRequest, ScarletApiError, styleGuideDesign, styleGuideShot, type ActiveStyleGuide, type GraphicRenderPending, type GraphicRenderResponse, type ScarletClient, type StyleGuideShot } from "@scarlet/shared";
import { z } from "zod/v3";
import { pct1, round3 } from "./analysis.js";
import { boxArea, boxMeet, placeFrame, type Box } from "./framing.js";
import { percentBox } from "./mcp-schema.js";
import type { RecordingAreas } from "./show-area.js";
import type { FaceReading } from "./sync-layout.js";

/** Where a saved shot goes. Only `shot`, `from` and `to` are needed: Scarlet measures the rest. */
const ShotPlace = z.object({
  shot: z.string().trim().min(1).describe("A saved shot's name or id"),
  from: z.number().finite().nonnegative().describe("TIMELINE seconds. An edge near a cut lands on it"),
  to: z.number().finite().positive(),
  camera: z.string().optional().describe("The recording the presenter is in. Left out, Scarlet looks for them in each recording playing there"),
  screen: z.string().optional().describe("The screen recording, only when Scarlet asks"),
  show: percentBox.optional().describe("In a shot with the screen recording in it: the part of its picture viewers must see and the room you want around it, [left, top, right, bottom] in percent, as in timeline_framing. It fills the page's place, clear of a camera over it. Left out: what the recording shows there now. For several parts in turn, add `framing` to the same call, each with the page's place as its `region`"),
  moveIn: z.boolean().optional().describe("Whether it plays its move in, or cuts straight to where it settles. Left out: it moves from the framing the move was made for and cuts from another layout"),
  moveOut: z.boolean().optional(),
  fit: z.boolean().optional().describe("false keeps the saved numbers when the presenter sits elsewhere in this recording. Left out: the camera is fitted so they land where the shot had them"),
});
export const ShotCheckInput = ShotPlace;
export const ShotUseInput = ShotPlace.extend({
  pictures: z.array(z.union([z.string(), z.object({ mediaId: z.string(), from: z.number().nonnegative().optional().describe("TIMELINE seconds"), to: z.number().positive().optional(),
    part: z.string().optional().describe("Which of the shot's pictures it is, by name, when the shot has several") })])).max(20).optional()
    .describe("What its card or page shows here: mediaIds graphic_render returned. Several play in turn, each from its `from`. A shot whose page is the screen recording takes one drawn for this moment in its place. Leave out to keep the picture placed there"),
});
export type ShotUse = z.infer<typeof ShotUseInput>;

/** A style's files the model can use. The pictures of its saved shots are Scarlet's own: style_guide_get shows them. */
export function styleFiles<A extends { id: string }>(guide: { shots?: ReadonlyArray<{ pictureAssetId?: string }> }, assets: readonly A[]): A[] {
  return assets.filter(a => !guide.shots?.some(s => s.pictureAssetId === a.id));
}

/** A finished look put to the editor, with the save that settles it. */
export const OfferShotInput = SaveShotRequest.pick({ name: true, when: true, replaces: true, styleGuideId: true, camera: true, screen: true }).extend({
  name: SaveShotRequest.shape.name.describe("What the editor would call it: “Me beside a card”"),
  when: SaveShotRequest.shape.when.describe("The kind of moment it is for, in a few plain words the editor reads under its picture: “a post or a page beside me while I talk about it”"),
  from: z.number().finite().nonnegative().describe("TIMELINE seconds of the finished shot, its moves in and out included"),
  to: z.number().finite().positive(),
  replaces: SaveShotRequest.shape.replaces.describe("The saved shot this is the better version of, when the editor corrected one of theirs"),
  styleGuideId: SaveShotRequest.shape.styleGuideId.describe("The style to keep it in, by name or id. Left out: the one `replaces` is in, else the one the editor named for this request, their default, or one a skill names. The answer says which"),
  save: z.boolean().optional().describe("true when the editor's own words ask to keep or reuse this look: it is saved now, without asking them again"),
  camera: SaveShotRequest.shape.camera.describe("Only when Scarlet asks, as are screen and pictures"),
  pictures: z.array(SaveShotPicture.extend({ changes: z.record(z.string()).optional().describe("A name for each thing on it that changes from one use to the next, with its exact text or file on the page") })).max(8).optional(),
});
export type OfferShotInput = z.infer<typeof OfferShotInput>;

/** The looks a run has put to the editor. A later save of its own can change one, and then it has to offer the new one. */
export function createShotOffers({ client, projectId, taskId, waitLeft }: Pick<ShotsDeps, "client" | "projectId" | "taskId" | "waitLeft">) {
  let open: Array<{ name: string; look: ShotLook }> = [];
  return {
    /** Ask about a look, or save one the editor asked to keep. Not being able to never costs the edit it came with. */
    async put({ save, ...asked }: OfferShotInput, version?: string): Promise<Record<string, unknown>> {
      const body = { ...asked, version, ...(waitLeft && { wait: waitLeft(40, 120) }) };
      try {
        if (save || !taskId) {
          const { shot, styleGuide, replaced, notes } = await client.saveShot(projectId, body);
          return { shotSaved: shot.name, in: `@${styleGuide.name}`, ...(replaced && { replaced }), notes };
        }
        const { offer, look, notes, dropped } = await client.offerShot(projectId, taskId, body);
        open = [...open.filter(o => o.name !== offer.name && !dropped?.includes(o.name)), { name: offer.name, look }];
        return { shotOffered: offer.name, in: offer.styleGuide ? `@${offer.styleGuide.name}` : "a new style", ...(offer.replaces && { newLookFor: offer.replaces.name }),
          ...(dropped?.length && { noLongerOffered: dropped }), next: "The editor sees its picture and answers once this request is done. Don't ask them about it in your reply.", notes };
      } catch (error) {
        return { shotNotOffered: error instanceof Error ? error.message : String(error), ...(error instanceof ScarletApiError && error.code === "still_looking" && { next: "Call timeline_propose again with `offerShot` alone." }) };
      }
    },
    /** The offered looks a save took out of the video. Each is said once. */
    changedBy(timeline: Timeline): string[] {
      const gone = open.filter(o => !showsLook(timeline, o.look));
      open = open.filter(o => !gone.includes(o));
      return gone.map(o => o.name);
    },
  };
}
export type ShotOffers = ReturnType<typeof createShotOffers>;

type Guide = Pick<ActiveStyleGuide, "id" | "name" | "graphics" | "shots">;
export interface FoundShot { guide: Guide; shot: StyleGuideShot }

export interface ShotsDeps {
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  author?: { name?: string; model?: string };
  /** Seconds left for this call, less a margin. */
  waitLeft?(margin: number, most?: number): number;
  /** The areas of a recording viewers may see. */
  recordingAreas?(mediaId: string, waitSeconds?: number): Promise<RecordingAreas | undefined>;
  unavailableOnce?(what: string, error?: unknown): void;
}

/** What fills a page's place over a stretch, and how much of what it was to show doesn't fit there. */
type LaidPage = Pick<PageAsk, "mediaId" | "from" | "to" | "place"> & { frame: Box; hidden: number; asked: boolean };

export interface LaidShot extends PlacedShot {
  name: string;
  pages: LaidPage[];
  /** Parts Scarlet draws whose design the style no longer has. */
  missing: string[];
}

/** One changing picture of a shot as this stretch needs it: what draws it, its saved settings, and how long it plays. */
export interface ShotCard {
  found: FoundShot;
  part: string;
  /** Absent where the shot showed a picture no design draws: any image or clip goes there. */
  graphicId?: string;
  fields?: Record<string, string>;
  /** Timeline seconds. */
  start: number;
  seconds: number;
  /** The shot's framing over this stretch, laid without its pictures. */
  ops: PlacedShot["ops"];
  /** How large the shot plays the picture: 1 fills the frame with its page. */
  scale: number;
  /** The size of the place a page fills, in the video's pixels, when that isn't the whole video. */
  place?: { width: number; height: number };
  /** The ends where the camera cuts to or from the shot here instead of moving, in timeline seconds. */
  cuts: Partial<Record<"in" | "out", number>>;
}

/** Work a call ran out of time for. It carries on, and the same call again picks it up. */
class StillWorking extends Error {}

/** Faces and roles hold for a run: every use of a shot in a video is fitted from the same reading. */
export function createShots(deps: ShotsDeps) {
  const { client, projectId, taskId } = deps;
  const left = (margin: number, most: number) => deps.waitLeft ? deps.waitLeft(margin, most) : most;
  const faces = new Map<string, Promise<ShotBox | undefined>>();
  let active: Promise<Guide[]> | undefined;

  const guides = async (): Promise<Guide[]> => {
    active ??= client.activeStyleGuides({ projectId, ...(taskId && { taskId }) }).then(r => r.styleGuides);
    return active.catch(error => { active = undefined; throw error; });
  };

  const find = async (ref: string): Promise<FoundShot> => {
    const own = await guides();
    for (const guide of own) {
      const shot = styleGuideShot(guide, ref);
      if (shot) return { guide, shot };
    }
    // A shot can be saved while a request runs, or be named from another of the editor's styles.
    const { styleGuides } = await client.styleGuides();
    active = undefined;
    for (const guide of styleGuides) {
      const shot = styleGuideShot(guide, ref);
      if (shot) return { guide, shot };
    }
    const known = styleGuides.flatMap(g => (g.shots ?? []).map(s => `“${s.name}”`));
    throw new Error(`There is no saved shot called “${ref}”. ${known.length ? `Saved: ${known.join(", ")}.` : "None are saved yet."}`);
  };

  /**
   * Where the presenter usually sits in a recording, from the same few minutes of it every time. Undefined with no one face
   * in it, or when it couldn't be read. `quick` looks at the middle one alone, enough to tell a camera from a screen.
   */
  const face = (media: MediaAsset, quick = false): Promise<ShotBox | undefined> => {
    const minutes = faceStretches(media.duration ?? 0), stretches = quick ? [minutes[minutes.length >> 1]!] : minutes, key = `${media.id} ${stretches.length}`;
    let known = faces.get(key);
    if (!known) {
      const wait = left(30, 90);
      known = Promise.all(stretches.map(s => client.get<FaceReading>(
        `/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(media.id)}/faces?from=${s.from.toFixed(3)}&to=${s.to.toFixed(3)}&wait=${wait}`)
        .then(r => ({ ...r, spans: r.spans.map(p => ({ ...p, start: Math.max(p.start, s.from), end: Math.min(p.end, s.to) })).filter(p => p.end > p.start) }))))
        .then(read => {
          const unread = read.filter(r => r.done === false), failed = unread.find(r => r.error);
          if (failed) throw new Error(failed.error);
          // Laid on half a reading, this use would be framed differently from the next.
          if (unread.length) throw new StillWorking(`Scarlet is still finding where the presenter sits in “${media.name}”. Nothing was saved. Call again with the same arguments: it carries on looking.`);
          return usualFace(read.flatMap(r => r.spans), stretches.reduce((n, s) => n + s.to - s.from, 0));
        })
        .catch(error => {
          faces.delete(key);
          if (error instanceof StillWorking) throw error;
          deps.unavailableOnce?.(`the presenter's place in ${media.id}`, error);
          return undefined;
        });
      faces.set(key, known);
    }
    return known;
  };

  /** The recordings playing over a stretch, told apart by the presenter's face where the shot needs both or several play. */
  const roles = async (timeline: Timeline, project: Project, shot: StyleGuideShot, use: ShotUse): Promise<{ camera?: string; screen?: string }> => {
    const media = new Map(project.media.map(m => [m.id, m]));
    const here = [...new Set(timeline.tracks.filter(t => t.kind === "video" && !t.hidden).flatMap(t => t.clips.flatMap(c =>
      c.kind === "media" && c.enabled !== false && c.timelineIn < use.to && clipEnd(c) > use.from && media.get(c.mediaId)?.kind === "video" ? [c.mediaId] : [])))];
    let { camera, screen } = use;
    const needs = (role: "camera" | "screen") => shot.layers.some(l => l.plays === role);
    const open = here.filter(id => id !== camera && id !== screen);
    if (needs("camera") && !camera) {
      if (open.length === 1) camera = open[0];
      else if (open.length > 1) {
        const showing = async (quick: boolean) => (await Promise.all(open.map(async id => await face(media.get(id)!, quick) ? id : undefined))).filter((id): id is string => !!id);
        let found = await showing(true);
        // Nobody in shot at that minute of any of them: look at more.
        if (!found.length) found = await showing(false);
        if (found.length === 1) camera = found[0];
      }
    }
    if (needs("screen") && !screen) {
      const others = here.filter(id => id !== camera);
      if (others.length === 1) screen = others[0];
      // Named for the page where it doesn't play, a recording as long as the camera's is still the screen recording, not a
      // clip to play from its first second (2026-12-15).
      const ran = (id: string) => camera && id !== camera && media.get(id)?.kind === "video" && (media.get(id)!.duration ?? 0) >= (media.get(camera)?.duration ?? 0) / 2;
      screen ??= use.pictures?.map(p => typeof p === "string" ? p : p.mediaId).find(ran);
    }
    return { ...(camera && { camera }), ...(screen && { screen }) };
  };

  /** Drawings under way, so asking for the same one again joins it. A finished one is the engine's to find again. */
  const drawing = new Map<string, Promise<GraphicRenderPending | (GraphicRenderResponse & { media?: MediaAsset })>>();
  const begin = (guide: Guide, layer: ShotLayer, seconds: number) => {
    const options = { styleGuideId: guide.id, graphicId: layer.graphicId, ...(layer.fields && { fields: layer.fields }), duration: seconds, name: layer.name, pictures: false,
      ...(deps.author && { provenance: { name: deps.author.name, model: deps.author.model } }) };
    const key = JSON.stringify(options);
    let begun = drawing.get(key);
    if (!begun) {
      const form = new FormData();
      form.append("options", key);
      begun = client.startGraphicRender(projectId, form, 0);
      drawing.set(key, begun);
      // A refusal is for the call that waits on it to report.
      begun.catch(() => drawing.delete(key));
    }
    return { begun, finished: () => drawing.delete(key) };
  };

  /** Draw a part nothing in changes, such as a shade, for the length it plays. The same one at the same length is drawn once. */
  const draw = async (guide: Guide, layer: ShotLayer, seconds: number, shotName: string): Promise<string> => {
    const what = `“${layer.name ?? "a part"}” of “${shotName}”`, { begun, finished } = begin(guide, layer, seconds);
    let outcome = await begun;
    try {
      while (isGraphicRenderPending(outcome)) {
        const wait = left(20, 200);
        if (wait <= 1) throw new StillWorking(`Scarlet is still drawing ${what}. Nothing was saved. Call again with the same arguments: it carries on drawing.`);
        outcome = await client.waitGraphicRender(projectId, outcome.jobId, wait);
      }
    } catch (error) {
      if (!(error instanceof StillWorking)) finished();
      throw error;
    }
    finished();
    if (!outcome.media) throw new Error(`Scarlet couldn't draw ${what}: ${[...outcome.missingFonts.map(f => `the font ${f.family} isn't installed`), ...outcome.problems].join("; ") || "no picture came back"}.`);
    return outcome.media.id;
  };

  /** The parts of a shot Scarlet draws itself over a stretch: how long each is drawn, and the second of it the stretch begins on. */
  const drawnParts = (guide: Guide, shot: StyleGuideShot, plan: Pick<PlacedShot, "from" | "to" | "cuts">, fps: number) => shot.layers.flatMap((layer, index): Array<{ index: number; layer: ShotLayer; missing: boolean; seconds: number; from: number }> => {
    if (layer.plays !== "picture" || !layer.fixed) return [];
    const design = layer.graphicId ? styleGuideDesign(guide, layer.graphicId) : undefined;
    const seconds = wholeFrames(plan.to - plan.from - (layer.begins ?? 0) - (layer.ends ?? 0), fps);
    if (!design) return [{ index, layer, missing: true, seconds, from: 0 }];
    if (seconds <= 2 / fps) return [];
    // Where the camera cuts in or out, the part is there already: its own way in or out is drawn, and left outside the clip.
    const from = plan.cuts.includes("in") && !layer.begins && design.hold ? Math.ceil(design.hold.start * fps) / fps : 0;
    const after = plan.cuts.includes("out") && !layer.ends && design.hold && design.duration ? Math.ceil((design.duration - design.hold.end) * fps) / fps : 0;
    return [{ index, layer, missing: false, seconds: wholeFrames(seconds + from + after, fps), from }];
  });

  /**
   * Which part of the screen recording, or of a picture given for it, fills a page's place: the part asked for, clear of
   * the camera over it, or what already shows there. A page is another one every day, so a shot keeps its place and
   * never its crop.
   */
  const pages = async (shot: StyleGuideShot, screen: string | undefined, use: ShotUse): Promise<{ laid: LaidPage[]; page?: (ask: PageAsk) => ShotBox }> => {
    const laid: LaidPage[] = [];
    const recorded = shot.layers.some(l => l.plays === "screen" && l.fills), pictures = shot.layers.filter(l => l.plays === "picture" && l.fills).length;
    if (!recorded && !pictures) return { laid };
    const areas = recorded && screen ? await deps.recordingAreas?.(screen, left(20, 5)).catch(error => { deps.unavailableOnce?.(`the areas viewers may see in ${screen}`, error); return undefined; }) : undefined;
    return { laid, page: ask => {
      // `show` is a part of the page viewers see: the recording, what was drawn in its place, or the one picture that fills a place.
      const seen = ask.of === "picture" ? !recorded && pictures === 1 : !ask.covered;
      const within = areas?.done && ask.mediaId === screen ? areaAt(areas.areas, ask.source)?.area as Box | undefined : undefined;
      const inside = within && boxMeet(ask.shows, within), asked = seen ? use.show?.map(n => n / 100) as Box | undefined : undefined;
      const placed = placeFrame(asked ?? (inside && boxArea(inside) > 0 ? inside : within) ?? ask.shows, within, asked ? ask.covers : [], 1 / ask.across);
      // Never more than viewers may see, which no save takes: what it leaves out of the part asked for is said instead.
      const { frame, hidden } = placed.insideWithin ?? placed, last = laid.at(-1);
      if (!seen) return frame;
      if (last && last.mediaId === ask.mediaId && last.to >= ask.from - 0.05 && last.frame.every((n, i) => Math.abs(n - frame[i]!) < 1e-3)) last.to = Math.max(last.to, ask.to);
      else laid.push({ mediaId: ask.mediaId, from: ask.from, to: ask.to, place: ask.place, frame, hidden, asked: !!asked });
      return frame;
    } };
  };

  const canvasOf = ({ settings: { fps, width, height } }: Project) => ({ width, height, fps });
  const wholeFrames = (seconds: number, fps: number) => Math.round(seconds * fps) / fps;

  /** What to draw for one of a shot's changing pictures: the only one, or the one asked for by name or design. With `otherDesign`, a name that is none of the shot's own is a design to draw in the first one's place. */
  const card = async (timeline: Timeline, project: Project, use: ShotUse, part?: string, otherDesign = false): Promise<ShotCard> => {
    const found = await find(use.shot), { shot } = found, wanted = part?.trim().toLowerCase(), page = drawnPageAt(shot);
    const open = page === undefined ? shot.layers.filter(l => l.plays === "picture" && !l.fixed) : [{ ...shot.layers[page]!, name: "Page" }];
    const own = wanted ? open.find(l => l.graphicId === part!.trim() || l.name?.toLowerCase() === wanted) : undefined, layer = own ?? (wanted && !otherDesign ? undefined : open[0]);
    if (!layer) throw new Error(!open.length ? `“${shot.name}” has no picture to draw: lay it with timeline_propose \`shots\`.`
      : `“${shot.name}” has no picture called “${part}”. It has ${open.map(l => `“${l.name ?? "Picture"}”`).join(", ")}.`);
    const placed = placeShot(timeline, project.media, shot, { from: use.from, to: use.to, canvas: canvasOf(project), ...await roles(timeline, project, shot, use), moveIn: use.moveIn, moveOut: use.moveOut, withoutPictures: true, ...(page !== undefined && { drawsPage: true }) });
    const start = placed.from + (layer.begins ?? 0), { settings } = project;
    const [wide, tall] = layer.fills && layer.landed ? [layer.landed[2] - layer.landed[0], layer.landed[3] - layer.landed[1]] : [1, 1], even = (n: number) => Math.round(n / 2) * 2;
    // The pictures of the whole shot need these parts: draw them beside its card, not after it.
    for (const p of drawnParts(found.guide, shot, placed, project.settings.fps)) if (!p.missing) void begin(found.guide, p.layer, p.seconds);
    return { found, part: layer.name ?? "Picture", ...(layer.graphicId && { graphicId: layer.graphicId }), ...(layer.fields && { fields: layer.fields }),
      start: round3(start), seconds: wholeFrames(placed.to - (layer.ends ?? 0) - start, project.settings.fps), ops: placed.ops, scale: layer.transform?.scale ?? 1,
      ...((wide < 0.99 || tall < 0.99) && { place: { width: even(wide * settings.width), height: even(tall * settings.height) } }),
      cuts: { ...(placed.cuts.includes("in") && !layer.begins && { in: round3(placed.from) }), ...(placed.cuts.includes("out") && !layer.ends && { out: round3(placed.to) }) } };
  };

  /** Lay one shot over a timeline, its measured and drawn parts included. */
  const lay = async (timeline: Timeline, project: Project, use: ShotUse, opts: { found?: FoundShot; withoutPictures?: boolean; emptyPlaces?: boolean; added?: ReadonlySet<string> } = {}): Promise<LaidShot> => {
    const { guide, shot } = opts.found ?? await find(use.shot), { fps } = project.settings;
    const pictures = use.pictures?.map((p): ShotPicture => typeof p === "string" ? { mediaId: p } : p) ?? [];
    const { camera, screen } = await roles(timeline, project, shot, use);
    const recording = camera ? project.media.find(m => m.id === camera) : undefined;
    const sits = use.fit !== false && recording && shot.layers.some(l => l.plays === "camera" && l.source?.face) ? await face(recording) : undefined;
    const { laid, page } = await pages(shot, screen, use);
    const base = { from: use.from, to: use.to, canvas: canvasOf(project), camera, screen, ...(sits && { face: sits }), moveIn: use.moveIn, moveOut: use.moveOut, ...(page && { page }) };
    // The stretch is settled on the cuts and frames there first: what Scarlet draws lasts exactly that long.
    const plan = placeShot(timeline, project.media, shot, { ...base, withoutPictures: true, ...(pictures.some(p => p.mediaId !== screen) && drawnPageAt(shot) !== undefined && { drawsPage: true }) });
    const drawn: Record<number, { mediaId: string; from?: number }> = {}, missing: string[] = [];
    for (const { index, layer, missing: gone, seconds, from } of drawnParts(guide, shot, plan, fps)) {
      if (gone) missing.push(layer.name ?? "a part Scarlet draws");
      else drawn[index] = { mediaId: await draw(guide, layer, seconds, shot.name), ...(from && { from }) };
    }
    // What was just drawn isn't in the project as this call read it.
    const known = new Set(project.media.map(m => m.id));
    const media = [...Object.values(drawn), ...pictures].map(p => p.mediaId).every(id => known.has(id)) ? project.media : (await client.project(projectId)).project.media;
    laid.length = 0;
    const placed = placeShot(timeline, media, shot, { ...base, drawn, ...(pictures.length && { pictures }), ...(opts.withoutPictures && { withoutPictures: true }), ...(opts.emptyPlaces && { emptyPlaces: true }), ...(opts.added && { added: opts.added }) });
    return { ...placed, name: shot.name, missing, pages: laid };
  };

  return { guides, find, face, card, lay };
}
export type Shots = ReturnType<typeof createShots>;

const EDGES = [["starts", "started", "across"], ["starts", "started", "down"], ["ends", "ended", "across"], ["reaches", "reached", "down"]] as const;
/** How a picture came out bigger than the saved one, by the edges it has on the video: the shot's framing leaves room for the saved one. */
export function biggerThanSaved({ box, saved }: PlacedShot["landed"][number]): string | undefined {
  const past = saved && EDGES.flatMap(([is, was, way], i) => (i < 2 ? saved[i]! - box[i]! : box[i]! - saved[i]!) < 0.03 ? []
    : [`${is} ${Math.round(box[i]! * 100)}% ${way}, where the saved one ${was} ${Math.round(saved[i]! * 100)}%`]);
  return past?.length ? past.join(", and ") : undefined;
}

/** What laying a shot came to, for the save's result: the clips to revise it by, and anything that isn't as it was saved. */
export function shotReport(laid: LaidShot) {
  const content = laid.layers.filter(l => l.plays === "picture"), percent = (box: readonly number[]) => box.map(pct1), cut = laid.pages.filter(p => p.hidden >= 0.01), several = new Set(laid.pages.map(p => p.mediaId)).size > 1;
  return {
    shot: laid.name, from: round3(laid.from), to: round3(laid.to),
    ...(content.length && { pictures: content.map(l => ({ trackId: l.trackId, clips: l.clipIds })) }),
    ...(laid.pages.length && { page: { region: percent(laid.pages[0]!.place), shows: laid.pages.map(p => ({ ...(several && { mediaId: p.mediaId }), from: round3(p.from), to: round3(p.to), frame: percent(p.frame), ...(p.hidden >= 0.01 && { hidden: Math.round(p.hidden * 100) }) })) } }),
    ...(cut.length && { pageCut: cut.some(p => !p.asked) ? "The page's place is another shape than what showed there, and `hidden` is the percent of it that no longer shows. Give `show`, the part viewers must see." : "`hidden` is the percent of `show` that doesn't show: past the place's edge, under the camera or outside what viewers may see." }),
    ...(laid.cuts.length && { cuts: laid.cuts.map(c => `${c}: the video shows another layout there, so the move was left out`) }),
    ...(laid.fitted && { fitted: `the presenter sits elsewhere in this recording: ${laid.fitted.cropped ? "the camera's crop was moved" : `x ${laid.fitted.here.x}, y ${laid.fitted.here.y}, scale ${laid.fitted.here.scale} instead of ${laid.fitted.saved.x}, ${laid.fitted.saved.y}, ${laid.fitted.saved.scale}`} so they land where the shot had them` }),
    ...(laid.shared.length && { sharedTime: laid.shared.map(s => `${s.mediaId} starts at ${s.from} s: give each picture its own \`from\` to set it`) }),
    ...(laid.lengths.length && { lengths: laid.lengths.map(l => `${l.mediaId} lasts ${l.lasts} s and its place ${l.place} s`) }),
    ...(laid.replaced.length && { replaced: laid.replaced }),
    ...(laid.faster && { faster: `its moves play ${laid.faster} times as fast, to fit this stretch` }),
    ...(laid.empty.length && { empty: laid.empty }),
    ...((laid.noPlace.length || laid.noTime.length) && { leftOut: [...laid.noPlace.map(id => `${id}: the shot has no more places for a picture`), ...laid.noTime.map(part => `“${part}”: this stretch is too short to show it`)] }),
    ...(laid.landed.some(biggerThanSaved) && { bigger: laid.landed.flatMap(l => biggerThanSaved(l) ? [`${l.mediaId} ${biggerThanSaved(l)}`] : []) }),
    ...(laid.landed.some(l => l.past.length) && { past: laid.landed.filter(l => l.past.length).map(({ mediaId, past }) => `${mediaId} runs past the ${past.join(" and the ")} of the video`) }),
    ...(laid.alsoOver.length && { alsoOver: laid.alsoOver }),
    ...(laid.missing.length && { missing: `the style no longer has the design of ${laid.missing.map(m => `“${m}”`).join(", ")}, so it was left out` }),
  };
}

/** The style's saved shots as a run reads them. */
export function savedShotsSection(guide: Pick<ActiveStyleGuide, "graphics" | "shots">): string[] {
  if (!guide.shots?.length) return [];
  return [
    "", "### Saved shots",
    `Whole layouts the editor finished and kept, exactly: framing, moves, timing and the look of what is beside or over them. When a moment calls for one, lay it with timeline_propose \`shots\` instead of building it again. For a graphic in it, graphic_render with the same \`shot\`, \`from\` and \`to\` has the design, size and length, so give only what this moment shows.${guide.shots.some(s => s.layers.some(l => l.fills && l.plays === "screen")) ? " For the screen recording in it, give \`show\`, the part viewers must see. A page you draw can play in its place: draw it with the same call, and give it in \`pictures\`." : ""} style_guide_get with \`shot\` shows its picture. Which moments take one is yours to judge, and so is departing from one.`,
    ...guide.shots.map(s => {
      // What the model fills in each time. The rest of a design is the look, already set.
      const takes = s.layers.flatMap(l => {
        const design = l.plays === "picture" && !l.fixed && l.graphicId ? styleGuideDesign(guide, l.graphicId) : undefined;
        const names = design?.html ? extractGraphicSlots(design.html).map(f => f.name).filter(n => !(n in (l.fields ?? {}))) : [];
        // The design's own note is said once, with the style's graphics, while the style still has it.
        const listed = design && guide.graphics?.some(g => g.name === design.name);
        return names.length ? [`“${l.name ?? "Its picture"}” takes ${names.join(", ")}${!listed && design!.usageRule ? ` (${design!.usageRule})` : ""}`] : [];
      });
      const shown = describeShot({ ...s, layers: s.layers.filter(l => !l.copy && !l.fixed) });
      return `- “${s.name}”${s.when ? `: ${s.when}` : ""} (${shown.join("; ")})${takes.length ? `. ${takes.join("; ")}` : ""}`;
    }),
  ];
}
