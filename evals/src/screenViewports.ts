/** Replay already verified moving crops over retained screen footage. Never replace the original layers. */
import assert from "node:assert/strict";
import {
  ClipMask,
  clipEnd,
  contentHash,
  makeMediaClip,
  makeTrack,
  mediaSourceAt,
  pictureOrder,
  Project,
  sourceToTimeline,
  Timeline,
  timelineDuration,
  Transform,
  type MediaClip,
  type MediaAsset,
  type Track,
  type Clip,
} from "../../packages/timeline/src/index.ts";
export type Rect = [number, number, number, number];
type Layout = "fit" | "portrait" | "panel";
export type Viewport = { start: number; end: number; area: Rect; layout: Layout; file: string; why: string };
export type ViewportPass = { screen: string; viewports: Viewport[] };
type Request = Viewport & { id: string; screen: string; sourceRect: Rect };
type Entry = {
  req: Request;
  ti: number;
  c: MediaClip;
  t: Track;
  start: number;
  end: number;
  sourceIn: number;
  sourceOut: number;
  rect: Rect;
  w: number;
  h: number;
};
type Placement = Omit<Request, "start" | "end"> & {
  track: string;
  clip: string;
  overlay: string;
  start: number;
  end: number;
  sourceIn: number;
  sourceOut: number;
  box: Rect;
  blurRect?: Rect;
};
interface Drop {
  id: string;
  clip?: string;
  start?: number;
  end?: number;
  reason: string;
}

const eps = 1e-7;
const finite = (n: unknown) => typeof n === "number" && Number.isFinite(n);
export function safeRect(area: Rect, w: number, h: number): Rect {
  assert(Array.isArray(area) && area.length === 4 && area.every(finite), "Expected four finite percentage edges");
  const [l, t, r, b] = area;
  assert(l >= 0 && t >= 0 && l < r && t < b && r <= 100 && b <= 100, "Invalid source crop");
  // Use complete chroma cells inside the inspected rectangle; never round outward.
  const rect: Rect = [
    2 * Math.ceil((l * w) / 200 - 1e-10),
    2 * Math.ceil((t * h) / 200 - 1e-10),
    2 * Math.floor((r * w) / 200 + 1e-10),
    2 * Math.floor((b * h) / 200 + 1e-10),
  ];
  assert(
    rect[2] - rect[0] >= Math.max(2, w * 0.01) && rect[3] - rect[1] >= Math.max(2, h * 0.01),
    "Crop smaller than the renderer supports",
  );
  return rect;
}
function cover(rect: Rect, ratio: number): Rect {
  const [l, t, r, b] = rect,
    ww = r - l,
    hh = b - t;
  const rw = 2 * Math.floor(Math.min(ww, hh * ratio) / 2 + 1e-9),
    rh = 2 * Math.floor(Math.min(hh, ww / ratio) / 2 + 1e-9);
  const x = l + 2 * Math.floor((ww - rw) / 4),
    y = t + 2 * Math.floor((hh - rh) / 4);
  assert(rw >= 2 && rh >= 2 && x >= l && y >= t && x + rw <= r && y + rh <= b);
  return [x, y, x + rw, y + rh];
}
function fit(rect: Rect, w: number, h: number, W: number, H: number, panel: number, fill = false) {
  const [l, t, r, b] = rect,
    sw = r - l,
    sh = b - t;
  assert(sw >= 0.01 * w && sh >= 0.01 * h, "Crop below minimum renderable size");
  const factor = (fill ? Math.max : Math.min)(panel / sw, H / sh);
  const x = panel / (2 * W) - 0.5;
  // Static crops are applied before the renderer's ordinary contain fit.
  const tf = Transform.parse({
    x,
    y: 0,
    scale: factor / Math.min(W / sw, H / sh),
    cropLeft: l / w,
    cropTop: t / h,
    cropRight: 1 - r / w,
    cropBottom: 1 - b / h,
  });
  const box: Rect = [(panel - sw * factor) / 2, (H - sh * factor) / 2, (panel + sw * factor) / 2, (H + sh * factor) / 2];
  if (!fill) assert(box[0] >= -eps && box[1] >= -eps && box[2] <= panel + eps && box[3] <= H + eps);
  return { transform: tf, box };
}
function opaque(clip: Clip, assets: Map<string, MediaAsset>, W: number, H: number) {
  if (
    clip.kind === "caption" ||
    clip.opacity !== 1 ||
    clip.mask ||
    (clip.blendMode && clip.blendMode !== "normal") ||
    (clip.kind === "media" && (clip.transitionIn || clip.videoFadeIn || clip.videoFadeOut || clip.keyframes?.length))
  )
    return false;
  const a = clip.kind === "color" ? { kind: "color", width: W, height: H } : assets.get(clip.mediaId);
  // A full-size still can hide a screen just like footage. When its alpha is unknown, keep the cover intact.
  if (!a?.width || !a.height || !["video", "color", "image"].includes(a.kind)) return false;
  const f = Transform.parse(clip.transform ?? {});
  if (f.rotation || f.cornerRadius || f.borderWidth || f.shadow) return false;
  const w = a.width * (1 - f.cropLeft - f.cropRight),
    h = a.height * (1 - f.cropTop - f.cropBottom);
  const s = Math.min(W / w, H / h) * f.scale;
  return w > 0 && h > 0 && w * s >= W * (1 + 2 * Math.abs(f.x)) - eps && h * s >= H * (1 + 2 * Math.abs(f.y)) - eps;
}
// A rectangular layout mask already wide enough for every output pixel is safe to retain.
// Do not paint over a narrower, inverted, feathered or moving concealment.
function screenMaskFits(c: MediaClip, layout: Layout) {
  const masks = c.keyframes?.filter((k) => k.mask).map((k) => k.mask) ?? [];
  if (!c.mask) return !masks.length;
  const right = layout === "fit" ? 1 : 2 / 3;
  return [c.mask, ...masks.map((k) => ({ ...c.mask, ...k }))].every((mask) => {
    const { shape, x = 0.5, y = 0.5, width = 1, height = 1, feather, invert, cornerRadius } = mask;
    return (
      shape === "rect" &&
      !feather &&
      !invert &&
      !cornerRadius &&
      x - width / 2 <= eps &&
      x + width / 2 >= right - eps &&
      y - height / 2 <= eps &&
      y + height / 2 >= 1 - eps
    );
  });
}
// The replay replaces the framing. Never bring a layer back from outside its visible panel
// or flatten an animated transform into a newly visible static picture.
function visibleScreen(c: MediaClip, layout: Layout, w: number, h: number, W: number, H: number) {
  const f = Transform.parse(c.transform ?? {});
  if (f.rotation || f.flipX || f.flipY) return false;
  if (
    c.keyframes?.some((key) => Object.entries(key.transform).some(([name, value]) => value !== f[name as keyof Transform]))
  )
    return false;
  const sw = w * (1 - f.cropLeft - f.cropRight),
    sh = h * (1 - f.cropTop - f.cropBottom);
  if (sw <= eps || sh <= eps) return false;
  const scale = Math.min(W / sw, H / sh) * f.scale;
  const cx = (0.5 + f.x) * W,
    cy = (0.5 + f.y) * H;
  const right = layout === "fit" ? W : (W * 2) / 3;
  return (
    cx + (sw * scale) / 2 > eps &&
    cx - (sw * scale) / 2 < right - eps &&
    cy + (sh * scale) / 2 > eps &&
    cy - (sh * scale) / 2 < H - eps
  );
}

// A cut between two layouts often survives as hold keys on a longer screen clip.
// Check each held layout independently. Retain the underlying edit during a concealment.
function visibleIntervals(c: MediaClip, layout: Layout, w: number, h: number, W: number, H: number,
  start: number, end: number): [number, number][] {
  const keys = [...(c.keyframes ?? [])].sort((a, b) => a.time - b.time);
  const poses = keys.filter((k) => !k.mask || Object.keys(k.transform).length);
  const masks = keys.filter((k) => k.mask);
  const usable = (shot: MediaClip) => screenMaskFits(shot, layout) && visibleScreen(shot, layout, w, h, W, H);
  // Animated crops are applied after sizing. Do not infer the visible rectangle between keys.
  if (keys.some((k) => Object.keys(k.transform).some((name) => name.startsWith("crop")))) return [];
  if (!keys.length || [poses, masks].some((lane) => lane.slice(0, -1).some((k) => k.ease !== "hold")))
    return usable(c) ? [[start, end]] : [];
  if (masks.length && !c.mask) return [];
  const cuts = [...new Set(keys.map((k) => c.timelineIn + k.time).filter((at) => at > start && at < end)), end];
  const ranges: [number, number][] = [];
  let from = start;
  for (const to of cuts) {
    const at = (from + to) / 2 - c.timelineIn;
    const held = (lane: typeof keys) => lane.filter((k) => k.time <= at).at(-1) ?? lane[0];
    const pose = held(poses), mask = held(masks);
    const shot = { ...c, keyframes: undefined,
      transform: Transform.parse({ ...c.transform, ...pose?.transform }),
      mask: c.mask && ClipMask.parse({ ...c.mask, ...mask?.mask }) };
    if (usable(shot)) {
      const last = ranges.at(-1);
      if (last && last[1] === from) last[1] = to;
      else ranges.push([from, to]);
    }
    from = to;
  }
  return ranges;
}

function hasUnderlay(tracks: Track[], index: number, screen: MediaClip, start: number, end: number) {
  return tracks.slice(0, index + 1).some((track, i) => {
    if (track.hidden || track.kind !== "video") return false;
    const order = pictureOrder(track.clips);
    const lower = i === index ? order.slice(0, order.indexOf(screen)) : order;
    return lower.some((c) => c.enabled && c.kind !== "caption" && c.opacity > 0 && c.timelineIn < end && clipEnd(c) > start);
  });
}

function segments(
  all: Track[],
  ix: number,
  c: MediaClip,
  start: number,
  end: number,
  assets: Map<string, MediaAsset>,
  W: number,
  H: number,
) {
  const blockers: [number, number][] = [];
  for (let i = ix; i < all.length; i++) {
    const track = all[i]!;
    if (track.hidden || track.kind !== "video") continue;
    const order = pictureOrder(track.clips);
    for (const x of i === ix ? order.slice(order.indexOf(c) + 1) : order) {
      if (!x.enabled || x.kind === "caption" || x.opacity <= 0 || x.timelineIn >= end || clipEnd(x) <= start) continue;
      if (i === ix || opaque(x, assets, W, H)) blockers.push([x.timelineIn, clipEnd(x)]);
    }
  }
  let ranges: [number, number][] = [[start, end]];
  for (const [in0, out0] of blockers) {
    const remaining: [number, number][] = [];
    for (const [a, b] of ranges) {
      if (out0 <= a || in0 >= b) {
        remaining.push([a, b]);
        continue;
      }
      if (a < in0) remaining.push([a, in0]);
      if (out0 < b) remaining.push([out0, b]);
    }
    ranges = remaining;
  }
  return ranges;
}
export function composeViewports(project0: Project, original: Timeline, passes: ViewportPass[]) {
  const project = structuredClone(project0),
    timeline = structuredClone(original);
  const p = Project.parse(project),
    tl = Timeline.parse(original),
    before = timelineDuration(tl),
    { width: W, height: H, fps } = p.settings;
  assert(p.id === tl.projectId && (!p.head || p.head === tl.version) && before > 0, "Project and timeline do not match");
  const assets = new Map(p.media.map((a) => [a.id, a]));
  const plans = new Map<number, { bed: Track; blur: Track; picture: Track }>();
  const placements: Placement[] = [],
    dropped: Drop[] = [],
    requests: Request[] = [];
  const entries: Entry[] = [];
  for (const [passIndex, pass] of passes.entries()) {
    assert(
      typeof pass.screen === "string" && pass.screen.trim() && Array.isArray(pass.viewports),
      "Expected screen and viewports",
    );
    const matches = p.media.filter((a) => a.id === pass.screen);
    assert(matches.length === 1 && matches[0]!.kind === "video", "Unknown or ambiguous screen asset");
    const asset = matches[0]!,
      w = asset.width!,
      h = asset.height!;
    assert(
      w > 0 && h > 0 && asset.duration !== undefined && finite(asset.duration) && asset.duration > 0,
      "Screen dimensions and duration are required",
    );
    for (const [viewIndex, q] of pass.viewports.entries()) {
      assert(
        q && finite(q.start) && finite(q.end) && q.start >= 0 && q.end > q.start && q.end <= asset.duration + 1e-5,
        "Invalid source window",
      );
      assert(
        ["fit", "portrait", "panel"].includes(q.layout) &&
          typeof q.file === "string" &&
          q.file.trim() &&
          typeof q.why === "string" &&
          q.why.trim(),
        "Expected inspected source, layout and reason",
      );
      const rect = safeRect(q.area, w, h);
      const id = "vp_" + passIndex + "_" + viewIndex;
      const req = {
        id,
        screen: asset.id,
        start: q.start,
        end: q.end,
        layout: q.layout,
        file: q.file,
        why: q.why,
        area: q.area,
        sourceRect: rect,
      };
      requests.push(req);
      let retained = false,
        placed = false;
      for (const [ti, t] of tl.tracks.entries()) {
        if (t.kind !== "video" || t.hidden) continue;
        const order = pictureOrder(t.clips);
        for (const c of order) {
          if (c.kind !== "media" || !c.enabled || c.opacity <= 0 || c.mediaId !== asset.id) continue;
          const lo = Math.max(c.sourceIn, q.start),
            hi = Math.min(c.sourceOut, q.end);
          if (hi - lo <= eps) continue;
          retained = true;
          if (
            c.transitionIn ||
            c.opacity < 1 ||
            c.videoFadeIn ||
            c.videoFadeOut ||
            (c.blendMode && c.blendMode !== "normal")
          ) {
            dropped.push({ id, clip: c.id, reason: "Masked, faded or blended screen" });
            continue;
          }
          if (c.freezeFrame) {
            dropped.push({ id, clip: c.id, reason: "Frozen screen is not moving footage" });
            continue;
          }
          const a = sourceToTimeline(c, c.reverse ? hi : lo),
            b = sourceToTimeline(c, c.reverse ? lo : hi);
          assert(a >= c.timelineIn - eps && b <= clipEnd(c) + eps && b > a, "Invalid source mapping");
          const safe = visibleIntervals(c, q.layout, w, h, W, H, a, b);
          let cursor = a;
          for (const [lo, hi] of safe) {
            if (cursor < lo) dropped.push({ id, clip: c.id, start: cursor, end: lo, reason: "Hidden or unsupported layout" });
            cursor = hi;
          }
          if (cursor < b) dropped.push({ id, clip: c.id, start: cursor, end: b, reason: "Hidden or unsupported layout" });
          const visible = safe.flatMap(([lo, hi]) => segments(tl.tracks, ti, c, lo, hi, assets, W, H));
          for (const [start, end] of visible) {
            if (end - start < 1 / fps - eps) {
              dropped.push({ id, start, end, reason: "No complete source frame" });
              continue;
            }
            const s0 = mediaSourceAt(c, start),
              s1 = mediaSourceAt(c, end),
              sourceIn = Math.max(lo, Math.min(s0, s1)),
              sourceOut = Math.min(hi, Math.max(s0, s1));
            assert(sourceIn >= lo && sourceOut <= hi && sourceOut > sourceIn);
            entries.push({ req, ti, c, t, start, end, sourceIn, sourceOut, rect, w, h });
            placed = true;
          }
        }
      }
      if (!placed)
        dropped.push({ id, reason: retained ? "No visible moving screen interval" : "No retained matching screen footage" });
    }
  }
  entries.sort((a, b) => a.start - b.start || a.ti - b.ti || a.req.id.localeCompare(b.req.id));
  for (const [i, entry] of entries.entries()) {
    const { req, ti, c, t, start, end, sourceIn, sourceOut, rect, w, h } = entry;
    const layer = (name: string, suffix: string) => ({
      ...makeTrack("video", "Viewport | " + name, "trk_viewport_" + ti + "_" + suffix),
      muted: true,
    });
    if (!plans.has(ti))
      plans.set(ti, {
        bed: layer("Background", "bed"),
        blur: layer("Soft copy", "blur"),
        picture: layer("Moving picture", "screen"),
      });
    const { bed, blur, picture } = plans.get(ti)!;
    const prev = bed.clips.at(-1);
    assert(!prev || clipEnd(prev) <= start + eps, "Conflicting viewport windows on the same visible screen");
    // A lower presenter can be visible through the original split. Leave that side of the canvas alone.
    const protectRight = req.layout !== "fit" && hasUnderlay(tl.tracks, ti, c, start, end);
    bed.clips.push({
      id: "vpb_" + i,
      kind: "color",
      enabled: true,
      opacity: 1,
      color: "#101012",
      ...(protectRight && { mask: ClipMask.parse({ shape: "rect", x: 1 / 3, y: 0.5, width: 2 / 3, height: 1 }) }),
      timelineIn: start,
      timelineOut: end,
    });
    const panel = req.layout === "fit" ? W : (W * 2) / 3;
    const fg = fit(rect, w, h, W, H, panel);
    const blurSigma = Math.min(40, (rect[2] - rect[0]) / 22, (rect[3] - rect[1]) / 22);
    const piece = (name: string, g: ReturnType<typeof fit>, soft = false) => {
      const effects = structuredClone([...(c.effects ?? []), ...(t.effects ?? [])]);
      if (soft) effects.push({ type: "blur", enabled: true, params: { sigma: blurSigma } });
      const clip = makeMediaClip(c.mediaId, sourceIn, sourceOut, start, {
        id: "vp_" + name + "_" + i,
        volume: 0,
        speed: c.speed,
        transform: g.transform,
        effects,
        ...(c.reverse ? { reverse: true } : {}),
        ...(c.speedKeyframes?.length
          ? { speedKeyframes: c.speedKeyframes.map((k) => ({ ...k, time: k.time + c.timelineIn - start })) }
          : {}),
      });
      assert(Math.abs(clipEnd(clip) - end) < 1e-5);
      for (const t of [start, (start + end) / 2, end])
        assert(Math.abs(mediaSourceAt(c, t) - mediaSourceAt(clip, t)) < 1e-5, "Motion changed");
      return clip;
    };
    let blurRect: Rect | undefined;
    if (req.layout === "portrait") {
      // Clip effects run before the renderer crops. Keep the blur kernel well inside verified pixels.
      const pad = 2 * Math.ceil(blurSigma * 2);
      blurRect = cover([rect[0] + pad, rect[1] + pad, rect[2] - pad, rect[3] - pad], panel / H);
      const bg = fit(blurRect, w, h, W, H, panel, true);
      const copy = piece("blur", bg, true);
      if (bg.box[2] > panel + eps)
        copy.mask = ClipMask.parse({ shape: "rect", x: 1 / 3, y: 1 / 2, width: 2 / 3, height: 1, cornerRadius: 0 });
      blur.clips.push(copy);
    }
    const clean = piece("sharp", fg);
    picture.clips.push(clean);
    placements.push({
      id: req.id,
      screen: c.mediaId,
      track: t.id,
      clip: c.id,
      overlay: clean.id,
      file: req.file,
      layout: req.layout,
      start,
      end,
      sourceIn,
      sourceOut,
      area: req.area,
      sourceRect: rect,
      box: fg.box,
      blurRect,
      why: req.why,
    });
  }
  const fresh = new Set<string>(),
    tracks: Track[] = [];
  for (const [i, t] of original.tracks.entries()) {
    tracks.push(t);
    if (!plans.has(i)) continue;
    for (const lay of Object.values(plans.get(i)!))
      if (lay.clips.length) {
        tracks.push(lay);
        fresh.add(lay.id);
      }
  }
  if (placements.length) {
    timeline.tracks = tracks;
    timeline.parent = original.version;
    timeline.version = contentHash(timeline, ["version", "parent", "createdAt"]).slice(0, 16);
    project.head = timeline.version;
  }
  const checked = Timeline.parse(timeline);
  Project.parse(project);
  const after = timelineDuration(checked);
  assert(Math.abs(before - after) < 1e-6);
  assert.deepEqual(
    timeline.tracks.filter((t) => !fresh.has(t.id)),
    original.tracks,
  );
  assert.deepEqual(timeline.markers, original.markers);
  assert.deepEqual(timeline.audioEffects, original.audioEffects);
  assert.deepEqual(project.media, project0.media);
  const added = checked.tracks.filter((t) => fresh.has(t.id));
  assert(added.every((t) => t.muted && t.kind === "video" && t.clips.every((c) => c.kind !== "media" || c.volume === 0)));
  const ids = checked.tracks.flatMap((t) => [t.id, ...t.clips.map((c) => c.id)]);
  assert(new Set(ids).size === ids.length, "Duplicate layer identity");
  return {
    project,
    timeline,
    audit: {
      version: 1,
      base: original.version,
      composed: timeline.version,
      beforeSeconds: before,
      afterSeconds: after,
      baseTracksUnchanged: true,
      overlaysSilent: true,
      addedTracks: [...fresh],
      requests,
      placements,
      dropped,
    },
  };
}
