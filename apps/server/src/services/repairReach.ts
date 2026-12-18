/**
 * How far an automatic repair reaches on the version it edits, and what of a save falls outside it.
 *
 * The review reports moments on one version. In the passage round each, a repair may change anything. A picture that
 * plays in the moment itself may be changed over its whole length, since swapping only the reported end of a graphic
 * shows two of them; the footage the video is made of keeps playing there, and only its look may change. Everything
 * else plays as it did on the last version saved by anything but this repair: measured from there, what the repair
 * added is its own to change or take out, however many saves or attempts ago it added it. What the editor decided by
 * hand stays as they left it, wherever it is.
 */
import {
  changedSpots, clipEnd, clipRange, mainFootage, makeTimeMap, meets, mergeRanges, rangesOverlap, sameJson, subtractRanges, unplayedRanges,
  type Clip, type Marker, type Timeline, type TimelineOp, type TimeRange, type Track,
} from "@scarlet/timeline";
import { fromLayer, layerDifferences, readLayers, sameFootage, type LayerReading, type LibraryMedia, type PlayedLayer } from "./playedLayers.js";
import { ripplesOutsideSelection } from "./selectedRemoval.js";

const epsilon = 1e-6;

export interface Reach {
  /** Passages where a repair may change anything, in order. */
  open: TimeRange[];
  /** The reported moments, where they are still open. */
  moments: TimeRange[];
  /** The stretches marked for new pictures, which a repair of those stays inside. */
  marks?: TimeRange[];
  /** What closed part of a passage: a change something else made there since the review, or what the editor decided by
   * hand. With `picture`, the change was to a reported picture itself. */
  closed: (TimeRange & { by: "later" | "editor"; picture?: true })[];
  /** Footage and pictures something else took out since the review, on the version that still had them. */
  taken: { from: Timeline; ranges: TimeRange[] }[];
}

/** A picture playing in a reported moment, with the length a repair may change it over. */
export interface ReportedPicture { clips: ReadonlySet<string>; range: TimeRange; footage: boolean }

const overlap = (a: TimeRange, b: TimeRange, least = epsilon) => Math.min(a.end, b.end) - Math.max(a.start, b.start) > least;
const intersect = (ranges: TimeRange[], others: TimeRange[]) => ranges.flatMap(r => others.filter(o => overlap(r, o))
  .map(o => ({ start: Math.max(r.start, o.start), end: Math.min(r.end, o.end) })));

/** A graphic a cut went through is still one graphic: its pieces side by side on the track. */
function piecesOf(track: Track, clip: Clip): Clip[] {
  const same = track.clips.filter(c => c.enabled !== false && c.kind === clip.kind && (c.kind !== "media" || clip.kind !== "media" || c.mediaId === clip.mediaId))
    .sort((a, b) => a.timelineIn - b.timelineIn);
  let first = same.indexOf(clip), last = first;
  while (first > 0 && meets(clipEnd(same[first - 1]!), same[first]!.timelineIn)) first--;
  while (last < same.length - 1 && meets(clipEnd(same[last]!), same[last + 1]!.timelineIn)) last++;
  return same.slice(first, last + 1);
}

const recordingOf = (clip: Clip, library: LibraryMedia) =>
  clip.kind === "media" && !/^(graphic|image)$/.test(library.get(clip.mediaId)?.kind ?? "") ? clip.mediaId : undefined;

/** B-roll plays its recording once. A recording on the main track, or used again elsewhere, is what the video is made of. */
const isFootage = (timeline: Timeline, clip: Clip, library: LibraryMedia) => {
  const recording = recordingOf(clip, library);
  return !!recording && (!!mainFootage(timeline)?.clips.includes(clip) ||
    timeline.tracks.some(t => t.clips.some(c => c !== clip && c.kind === "media" && c.enabled !== false && c.mediaId === recording)));
};

/** One that runs through more than half the video, such as a logo or an uncut camera, belongs to the video and not to the moment. */
export function reportedPictures({ timeline, duration }: LayerReading, { moments, marks, closed }: Pick<Reach, "moments" | "marks" | "closed">, library: LibraryMedia, fps: number): ReportedPicture[] {
  const read = new Set<string>(), changed = closed.filter(c => c.picture);
  return timeline.tracks.flatMap(track => track.kind !== "video" || track.hidden ? [] : track.clips.flatMap(clip => {
    // A moment is reported to the millisecond, so it can run a hair into the next shot.
    if (clip.enabled === false || clip.kind === "caption" || read.has(clip.id) || !moments.some(m => overlap(m, clipRange(clip), 0.5 / fps))) return [];
    const pieces = recordingOf(clip, library) ? [clip] : piecesOf(track, clip);
    const clips = new Set(pieces.map(c => c.id));
    for (const id of clips) read.add(id);
    const range = { start: pieces[0]!.timelineIn, end: clipEnd(pieces.at(-1)!) };
    if (range.end - range.start > duration / 2) return [];
    const footage = isFootage(timeline, clip, library);
    return subtractRanges(marks ? intersect([range], marks) : [range], changed).map(range => ({ clips, range, footage }));
  }));
}

/**
 * The pictures a passage the editor marked plays, which a request about it may change over their whole length as a repair
 * may: graphics, stills and silent B-roll. B-roll that is heard says words outside the mark, so it is kept as the
 * recording is.
 */
export function markedPictures(timeline: Timeline, marked: TimeRange[], library: LibraryMedia, fps: number): ReadonlySet<string> {
  const reading = readLayers(timeline, library);
  const heard = ({ clips, range }: ReportedPicture) => reading.layers(range.start).some(l => l.as === "sound" && clips.has(l.clip.id) && recordingOf(l.clip, library));
  return new Set(reportedPictures(reading, { moments: marked, closed: [] }, library, fps).flatMap(p => p.footage || heard(p) ? [] : [...p.clips]));
}

/** What a save changes where it may not, on the clock of the version it is measured from. */
interface Outside extends TimeRange { what: "picture" | "sound" | "caption" | "length"; stretch: number }

/** The parts of the first version a repair leaves alone, each with how far later it plays on the second. */
interface Alignment { stretches: (TimeRange & { shift: number })[]; ends: number; outside: Outside[] }

const seconds = (ranges: TimeRange[]) => ranges.reduce((sum, r) => sum + r.end - r.start, 0);

/** Join what is one change to the editor, and leave out what is shorter than half a frame. */
function tidy(found: Outside[], fps: number): Outside[] {
  const out: Outside[] = [];
  for (const o of [...found].sort((a, b) => a.what.localeCompare(b.what) || a.start - b.start)) {
    const last = out.at(-1);
    if (last?.what === o.what && last.stretch === o.stretch && o.start <= last.end + 1 / fps) last.end = Math.max(last.end, o.end);
    else out.push({ ...o });
  }
  return out.filter(o => o.what === "length" || o.end - o.start > 0.5 / fps);
}

function changesIn(from: LayerReading, to: LayerReading, stretch: TimeRange, index: number, shift: number, pictures: ReportedPicture[], fps: number): Outside[] {
  const reported = (layer: PlayedLayer) => layer.as === "picture" && pictures.some(p => p.clips.has(layer.clip.id));
  // A caption that starts or ends inside a passage follows the words there.
  const shared = ({ clip }: PlayedLayer, by: number) => clip.timelineIn < stretch.start + by - epsilon || clipEnd(clip) > stretch.end + by + epsilon;
  const found: Outside[] = [];
  for (const { start, end, gone, added } of layerDifferences(from, to, stretch, shift, fps,
    { cuts: pictures.flatMap(p => [p.range.start, p.range.end]), loose: reported })) {
    const freed = new Set<PlayedLayer["as"]>();
    const lost = gone.filter(layer => {
      if (layer.as === "caption") return !shared(layer, 0);
      const picture = pictures.find(p => p.clips.has(layer.clip.id) && p.range.start <= start + epsilon && end <= p.range.end + epsilon);
      if (!picture) return true;
      if (!picture.footage) { freed.add(layer.as); return false; }
      const still = layer.as === "picture" ? added.findIndex(other => sameFootage(layer, other, { start, end }, shift, fps)) : -1;
      if (still >= 0) added.splice(still, 1);
      return still < 0;
    });
    // Something new can only take the place of what was there.
    const extra = added.filter(layer => layer.as === "caption" ? !shared(layer, shift) : !freed.has(layer.as));
    for (const what of new Set([...lost, ...extra].map(layer => layer.as))) found.push({ start, end, what, stretch: index });
  }
  return tidy(found, fps);
}

/**
 * Line up what lies outside the passages. Each stretch has to play whole, in order, at one distance from where it was:
 * a passage may get longer or shorter, and that moves everything after it by as much and changes nothing else.
 */
function align(from: LayerReading, to: LayerReading, open: TimeRange[], pictures: ReportedPicture[], fps: number): Alignment {
  const stretches = subtractRanges([{ start: 0, end: from.duration }], open);
  if (from === to) return { stretches: stretches.map(s => ({ ...s, shift: 0 })), ends: 0, outside: [] };
  const map = makeTimeMap(from.timeline, to.timeline, fps);
  const ends = to.duration - from.duration;
  const aligned: Alignment = { stretches: [], ends, outside: [] };
  let at = 0, last = 0;
  stretches.forEach((stretch, index) => {
    const first = stretch.start <= epsilon, final = stretch.end >= from.duration - epsilon;
    const middle = (stretch.start + stretch.end) / 2;
    const moves = ([[stretch.start, "right"], [middle, "right"], [stretch.end, "left"]] as const).flatMap(([t, side]) => {
      const on = map(t, side);
      return on === null ? [] : [on - t];
    });
    let best: { shift: number; found: Outside[]; seconds: number } | undefined;
    for (const shift of first ? [0] : [...final ? [ends] : [], ...moves, last, ends]) {
      if (stretch.start + shift < at - epsilon) continue;
      const found = changesIn(from, to, stretch, index, shift, pictures, fps);
      if (!best || seconds(found) < best.seconds - epsilon) best = { shift, found, seconds: seconds(found) };
      if (!found.length) break;
    }
    best ??= { shift: Math.max(last, at - stretch.start), found: [{ ...stretch, what: "picture", stretch: index }], seconds: 0 };
    aligned.stretches.push({ ...stretch, shift: best.shift });
    aligned.outside.push(...best.found);
    if (final && Math.abs(best.shift - ends) > 1e-3) aligned.outside.push({ start: from.duration, end: from.duration, what: "length", stretch: index });
    last = best.shift;
    at = stretch.end + last;
  });
  return aligned;
}

/** Where a passage went: from the end of the stretch before it to the start of the one after. */
function passage({ stretches, ends }: Alignment, { start, end }: TimeRange): TimeRange {
  const before = stretches.findLast(s => s.end <= start + epsilon), after = stretches.find(s => s.start >= end - epsilon);
  return { start: start + (before?.shift ?? 0), end: end + (after?.shift ?? ends) };
}

/** Where a range went. Inside a passage each end keeps its distance from the passage's own edge on that side. */
function moved({ stretches, ends }: Alignment, { start, end }: TimeRange): TimeRange {
  const before = stretches.findLast(s => s.start <= start + epsilon), after = stretches.find(s => s.end >= end - epsilon);
  const from = start + (before?.shift ?? 0);
  return { start: from, end: Math.max(from, end + (after?.shift ?? ends)) };
}

/** Follow the passages through this repair's own saves, which may have made them longer or shorter. */
export function throughOwnSaves(from: LayerReading, to: LayerReading, reach: Reach, library: LibraryMedia, fps: number): Reach {
  const aligned = align(from, to, reach.open, reportedPictures(from, reach, library, fps), fps);
  const move = <T extends TimeRange>(range: T): T => ({ ...range, ...moved(aligned, range) });
  return { ...reach, open: reach.open.map(r => passage(aligned, r)), moments: reach.moments.map(move), marks: reach.marks?.map(move), closed: reach.closed.map(move) };
}

/** Where each part of `ranges` plays on a version something else saved, with how far it moved. A placement that was
 * deleted cannot pass to another copy of its footage, so each piece has to lead back to where it came from. */
function survivors(from: Timeline, to: LayerReading, ranges: TimeRange[], fps: number): (TimeRange & { shift: number })[] {
  const map = makeTimeMap(from, to.timeline, fps), back = makeTimeMap(to.timeline, from, fps);
  const edges = (tl: Timeline) => tl.tracks.flatMap(t => t.clips.flatMap(c => [c.timelineIn, clipEnd(c)]));
  const wanted = mergeRanges(ranges, epsilon);
  const points = new Set([0, to.duration, ...edges(to.timeline)]);
  for (const t of [...edges(from), ...wanted.flatMap(r => [r.start, r.end])]) for (const side of ["left", "right"] as const) {
    const on = map(t, side);
    if (on !== null && on >= 0 && on <= to.duration) points.add(on);
  }
  const out: (TimeRange & { shift: number })[] = [];
  let start = 0;
  for (const end of [...points].sort((a, b) => a - b)) {
    if (end - start <= epsilon) continue;
    const a = back(start, "right"), b = back(end, "left");
    const left = a === null ? null : map(a, "right"), right = b === null ? null : map(b, "left");
    if (a !== null && b !== null && Math.abs(b - a - (end - start)) <= epsilon && wanted.some(r => r.start <= a + epsilon && b <= r.end + epsilon) &&
        left !== null && right !== null && Math.abs(left - start) <= epsilon && Math.abs(right - end) <= epsilon) {
      const last = out.at(-1);
      if (last?.end === start && Math.abs(last.shift - (start - a)) <= epsilon) last.end = end;
      else out.push({ start, end, shift: start - a });
    }
    start = end;
  }
  return out;
}

const uncaptioned = (tl: Timeline): Timeline => ({ ...tl, captionStyle: undefined, tracks: tl.tracks.filter(t => t.kind !== "caption") });

/**
 * Follow the passages through changes something else made since the review. What it put in, took out or changed there
 * was decided after the review, so it is no longer the repair's to change. A change to the whole video, such as its
 * music or its colour, says nothing about one passage, and captions follow the words.
 */
export function throughLaterChanges(from: LayerReading, to: LayerReading, reach: Reach, library: LibraryMedia, fps: number): Reach {
  const carry = (ranges: TimeRange[]) => mergeRanges(survivors(from.timeline, to, ranges, fps).map(({ start, end }) => ({ start, end })), epsilon);
  const local = changedSpots(uncaptioned(from.timeline), uncaptioned(to.timeline), { gap: 0, fps }).map(s => s.after)
    .filter(r => r.end - r.start <= to.duration / 2);
  const pieces = survivors(from.timeline, to, reach.open, fps);
  const changes = (where: typeof pieces, counts: (gone: PlayedLayer[], added: PlayedLayer[]) => boolean) => where.flatMap(({ start, end, shift }) =>
    [...layerDifferences(from, to, { start: start - shift, end: end - shift }, shift, fps)].filter(d => counts(d.gone, d.added))
      .map(d => ({ start: d.start + shift, end: d.end + shift })).filter(r => local.some(l => rangesOverlap(l, r))));
  const changed = changes(pieces, (gone, added) => [...gone, ...added].some(layer => layer.as !== "caption"));
  const pictures = reportedPictures(from, reach, library, fps).flatMap(p => changes(survivors(from.timeline, to, [p.range], fps),
    gone => gone.some(layer => layer.as === "picture" && p.clips.has(layer.clip.id))));
  const open = subtractRanges(mergeRanges(pieces.map(({ start, end }) => ({ start, end })), epsilon), changed);
  const decided = subtractRanges(local.filter(l => pieces.some(p => l.start <= p.end + epsilon && p.start <= l.end + epsilon)), open);
  const taken = unplayedRanges(from.timeline, to.timeline, fps);
  return {
    open, moments: intersect(carry(reach.moments), open), marks: reach.marks && carry(reach.marks),
    closed: [...reach.closed.flatMap(c => carry([c]).map(r => ({ ...c, ...r }))), ...decided.map(r => ({ ...r, by: "later" as const })),
      ...pictures.map(r => ({ ...r, by: "later" as const, picture: true as const }))],
    taken: taken.length ? [...reach.taken, { from: from.timeline, ranges: taken }] : reach.taken,
  };
}

/** What one edit did where it was made: the pictures and sounds it put in or changed there, which of those are graphics
 * and B-roll over the footage, what it took out and where that left fewer pictures, the footage it put in or back, and
 * the joins its cuts left. */
export interface EditMade {
  on: LayerReading;
  range: TimeRange;
  layers: ReadonlySet<PlayedLayer>;
  laidOver: ReadonlySet<PlayedLayer>;
  gone: (TimeRange & { layer: PlayedLayer; shift: number })[];
  bare: TimeRange[];
  footage: TimeRange[];
  joins: number[];
}

/** Footage a cut would have taken out and the editor left in. */
export const leftIn = (on: LayerReading, range: TimeRange): EditMade =>
  ({ on, range, layers: new Set(), laidOver: new Set(), gone: [], bare: [], footage: [range], joins: [] });

const pictures = (layers: PlayedLayer[]) => layers.filter(l => l.as === "picture").length;

/** What `to` still plays of a version, with its start and end as footage of their own: a cut can also join those. */
function stretches(from: LayerReading, to: LayerReading, ranges: TimeRange[], fps: number) {
  const out = [{ start: -1, end: 0, shift: 0 }];
  for (const next of [...survivors(from.timeline, to, ranges, fps), { start: to.duration, end: to.duration + 1, shift: to.duration - from.duration }]) {
    const last = out.at(-1)!;
    if (meets(last.end, next.start) && Math.abs(last.shift - next.shift) <= epsilon) last.end = next.end;
    else out.push(next);
  }
  return out;
}

/** Read what an edit did from the versions before and after it. One that built the video from pieces of a recording
 * joined them where it left something out of `uncut`, which plays all of it. A `cut` is only its joins, wherever in the
 * range they are. With `byHand`, footage it put back is only footage: how that looks was not what the editor decided. */
export function editMade(from: LayerReading, on: LayerReading, range: TimeRange, library: LibraryMedia, fps: number,
  { uncut, cut = false, byHand = false }: { uncut?: LayerReading; cut?: boolean; byHand?: boolean } = {}): EditMade {
  const made = { ...leftIn(on, range), layers: new Set<PlayedLayer>(), laidOver: new Set<PlayedLayer>(), footage: [] as TimeRange[] };
  const put = (layers: PlayedLayer[]) => {
    for (const layer of layers) if (layer.as !== "caption") made.layers.add(layer);
    for (const layer of layers) if (layer.as === "picture" && !isFootage(on.timeline, layer.clip, library)) made.laidOver.add(layer);
  };
  const read = (before: LayerReading) => {
    const pieces = stretches(before, on, [{ start: 0, end: before.duration }], fps);
    for (const [i, { start }] of pieces.entries())
      if (i && meets(pieces[i - 1]!.end, start) && range.start - 1 / fps <= start && start <= range.end + 1 / fps) made.joins.push(start);
    return pieces;
  };
  if (uncut) read(uncut);
  const pieces = read(from);
  if (cut) return made.joins.length ? { ...made, range: { start: Math.min(...made.joins), end: Math.max(...made.joins) } } : made;
  for (const { shift, ...piece } of pieces) for (const { start, end } of intersect([piece], [range]))
    for (const d of layerDifferences(from, on, { start: start - shift, end: end - shift }, shift, fps)) {
      put(d.added);
      if (pictures(d.gone) > pictures(d.added)) made.bare.push({ start: d.start + shift, end: d.end + shift });
      const middle = (d.start + d.end) / 2;
      for (const layer of d.gone) if (layer.as !== "caption" && !fromLayer(layer, middle, on, shift, fps).length) made.gone.push({ start: d.start + shift, end: d.end + shift, layer, shift });
    }
  // Footage the version before it did not play is all the edit's own. An empty one says nothing about which edit put it in.
  for (const { start, end } of subtractRanges([range], pieces)) if (end - start > 0.5 / fps) {
    put(on.layers((start + end) / 2).filter(({ clip }) => !byHand || !isFootage(on.timeline, clip, library)));
    if (from.duration) made.footage.push({ start, end });
  }
  return made;
}

/** Whether a version still plays what an edit did. A graphic may be shorter where words under it were cut, but footage it
 * put in plays whole. Something new may lie over footage it reframed, but not over a graphic or where it took one out. */
export function stillPlays({ on, range, layers, laidOver, gone: out, bare, footage, joins }: EditMade, to: LayerReading, fps: number): boolean {
  const met = joins.map(at => ({ start: at - 1 / fps, end: at + 1 / fps }));
  const whole = [...met, ...footage.map(f => ({ start: f.start + 0.5 / fps, end: f.end - 0.5 / fps }))];
  const pieces = stretches(on, to, [range, ...met], fps).map(({ start, end, shift }) => ({ start: start - shift, end: end - shift, shift }));
  if (!whole.every(w => pieces.some(p => p.start <= w.start + epsilon && w.end <= p.end + epsilon))) return false;
  if (![...layers].every(({ clip }) => pieces.some(p => overlap(p, clipRange(clip))))) return false;
  for (const { shift, ...piece } of pieces) for (const part of intersect([piece], [range])) {
    for (const { start, end, gone, added } of layerDifferences(on, to, part, shift, fps)) {
      const hidden = (layer: PlayedLayer) => fromLayer(layer, (start + end) / 2, to, shift, fps).some(over => over.as === "picture" && added.includes(over));
      if (gone.some(layer => layers.has(layer)) || [...laidOver].some(hidden)) return false;
      if (pictures(added) > pictures(gone) && bare.some(b => overlap(b, { start, end }))) return false;
    }
    // What it took out has to stay out.
    for (const { layer, shift: by, ...where } of out) for (const { start, end } of intersect([part], [where]))
      if (fromLayer(layer, (start + end) / 2 - by, to, by + shift, fps).length) return false;
  }
  return true;
}

/** What the editor decided by hand about one edit, as a refusal names it, and where that is on the version the repair is
 * measured from and the one it writes on. */
export interface Decided { what: string; made: EditMade; onBase?: TimeRange; range?: TimeRange }

/** The place of what the editor decided is closed, unless the problem is right there: then only what they decided is. */
export function withoutDecided(reach: Reach, decided: Decided[]): Reach {
  const closed = intersect(decided.flatMap(({ onBase: d }) => d && !reach.moments.some(m => overlap(m, d)) ? [d] : []), reach.open);
  return closed.length ? { ...reach, open: subtractRanges(reach.open, closed), closed: [...reach.closed, ...closed.map(r => ({ ...r, by: "editor" as const }))] } : reach;
}

const range = (r: TimeRange) => r.end - r.start < 0.005 ? `${r.start.toFixed(2)} s` : `${r.start.toFixed(2)}–${r.end.toFixed(2)} s`;
function list(items: string[], most = 8): string {
  const shown = items.length > most ? [...items.slice(0, most - 1), `${items.length - most + 1} more`] : items;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}
const NAMED: Record<Outside["what"], string> = { picture: "the picture at", sound: "the sound at", caption: "the captions at", length: "how long the video runs on after" };

const wholeVideo = ({ background, captionStyle, audioEffects }: Timeline) => ({ background, captionStyle: captionStyle ?? {}, audioEffects: audioEffects ?? [] });

export interface RepairSave {
  /** The last version saved by anything but this repair, with the repair's reach on it. */
  base: LayerReading;
  reach: Reach;
  /** The version the save was written on, and the one it makes. */
  before: LayerReading;
  after: LayerReading;
  /** What the editor decided by hand that still plays where the save was written. */
  decided: Decided[];
  ops?: readonly TimelineOp[];
}

/** Why a repair's save can't go in: every part of it that falls outside, and what it could change instead. */
export function outsideRepair({ base, reach, before, after, decided, ops }: RepairSave, library: LibraryMedia, fps: number): string | undefined {
  const pictures = reportedPictures(base, reach, library, fps);
  // Its own saves so far, and with this one. What this one changed is what lies between the two.
  const own = align(base, before, reach.open, pictures, fps), now = align(base, after, reach.open, pictures, fps);
  const save: Alignment = { ends: now.ends - own.ends, outside: [],
    stretches: own.stretches.map((s, i) => ({ start: s.start + s.shift, end: s.end + s.shift, shift: now.stretches[i]!.shift - s.shift })) };
  const open = reach.open.map(r => passage(own, r));
  const here = (r: TimeRange) => moved(own, r);

  let parts = ops ? [...ripplesOutsideSelection(before.timeline, ops, open)].map(op => `the cut at ${range(op)}`) : [];
  if (!parts.length) {
    parts = now.outside.flatMap(({ start, end, what, stretch }) => {
      const was = own.stretches[stretch]!.shift, { shift } = save.stretches[stretch]!;
      const at = { start: start + was, end: end + was };
      const changed = what === "length" ? Math.abs(save.ends - shift) > 1e-3 : !layerDifferences(before, after, at, shift, fps).next().done;
      return changed ? [`${NAMED[what]} ${range(at)}`] : [];
    });

    const outside = (markers: Marker[], passages: TimeRange[]) => markers.filter(m => !passages.some(r =>
      r.start <= m.time + epsilon && m.time < r.end && (m.end ?? m.time) <= r.end + epsilon));
    const openNow = reach.open.map(r => passage(now, r));
    // A start or end in a passage follows the footage there, as a caption's does. Any other moves with its stretch.
    const lands = (was: number | undefined, is: number | undefined, inside: (r: TimeRange, t: number) => boolean) => {
      if (was === undefined || is === undefined) return was === is;
      const at = open.findIndex(r => inside(r, was));
      const { start, end } = at < 0 ? moved(save, { start: was, end: was }) : openNow[at]!;
      return start - 1e-4 < is && is < end + 1e-4;
    };
    const placed = (was: Marker, is: Marker) => lands(was.time, is.time, (r, t) => r.start <= t + epsilon && t < r.end - epsilon)
      && lands(was.end, is.end, (r, t) => r.start + epsilon < t && t <= r.end + epsilon);
    const same = (was: Marker, is: Marker) => placed(was, is) && sameJson({ ...was, time: 0, end: 0 }, { ...is, time: 0, end: 0 });
    const were = outside(before.timeline.markers, open), are = outside(after.timeline.markers, openNow);
    const changed = [...were.filter(m => !are.some(o => same(m, o))),
      ...are.filter(o => !before.timeline.markers.some(m => m.id === o.id && (were.includes(m) || placed(m, o))))];
    parts.push(...changed.map(m => `the marker “${m.text.slice(0, 60)}”`));

    if (!sameJson(wholeVideo(after.timeline), wholeVideo(before.timeline)) && !sameJson(wholeVideo(after.timeline), wholeVideo(base.timeline)))
      parts.push("the background, caption style or sound of the whole video");
    const putBack = (tl: Timeline) => reach.taken.map(t => seconds(subtractRanges(t.ranges, unplayedRanges(t.from, tl, fps))));
    const held = putBack(before.timeline);
    if (putBack(after.timeline).some((s, i) => s > held[i]! + 0.5 / fps)) parts.push("something taken out after the review, which it puts back");
    parts.push(...decided.filter(d => !stillPlays(d.made, after, fps)).map(d => `${d.what}${d.range ? ` at ${range(d.range)}` : ""}`));
  }
  if (!parts.length) return;

  const longer = pictures.filter(p => !reach.open.some(o => o.start <= p.range.start + epsilon && p.range.end <= o.end + epsilon));
  const at = (footage: boolean) => mergeRanges(longer.filter(p => p.footage === footage).map(p => here(p.range)), epsilon).map(range);
  const replace = at(false), look = at(true);
  const allowed = [
    ...open.length ? [`change anything at ${list(open.map(range), 12)}`] : [],
    ...replace.length ? [`change or replace the picture at ${list(replace)}`] : [],
    ...look.length ? [`change the framing and look of the shot at ${list(look)}, not its footage`] : [],
  ];
  const closed = (by: "later" | "editor", more: TimeRange[] = []) => list(mergeRanges([...reach.closed.filter(c => c.by === by).map(here), ...more], epsilon).map(range));
  const later = closed("later"), editors = closed("editor", decided.flatMap(d => d.range ?? []));
  return `A final review repair stays in the reported passages and leaves what the editor decided. This save goes past that: it changes ${list(parts)}. ` +
    (allowed.length ? `It can ${allowed.join("; ")}. ` : "Nothing reported is left for it to change, so finish without it. ") +
    (later && `What changed after the review stays: ${later}. `) + (editors && `What the editor decided stays: ${editors}. `) +
    "Times are on the version this save was written on. To change part of a clip, split it at the edge of the passage first.";
}
