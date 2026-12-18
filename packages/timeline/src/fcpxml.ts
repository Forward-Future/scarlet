/**
 * Final Cut Pro XML (FCPXML 1.10), which Final Cut Pro and DaVinci Resolve import. The lowest video track is the
 * primary storyline; every other track is a lane of connected clips (video above, sound below, captions on top).
 * Every time is a whole number of frames, as Final Cut requires, counted the way `toOtio` counts them so cuts don't
 * drift against the sound. A recorder's sound can start between two frames, so times inside its file can fall there too:
 * where it sits and how long it lasts are still whole frames.
 */
import { exactRate, holdsInFootage, isDropFrameRate, sourceStartQ, type ExactRate, type HandoffSource } from "./handoff.js";
import { firstIndexBy } from "./intervals.js";
import { trackLayers } from "./otio.js";
import { poseAt, poseKeys, poseOf, type PoseKey } from "./premiereMotion.js";
import { add, div, fraction, frames, q, seconds, secondsQ, snapQ, sub, wholeFrame, type Q } from "./rational.js";
import type { CaptionClip, Clip, ColorClip, Marker, MediaClip, Timeline, Transition } from "./timelineSchema.js";
import type { Project } from "./projectSchema.js";
import { clipEnd } from "./time.js";
import { transitionKindLabel } from "./transitions.js";
import { levelLines } from "./volume.js";

// ---------------------------------------------------------------------------
// Rational seconds
// ---------------------------------------------------------------------------

const fmt = (t: Q) => (t.n === 0 ? "0s" : t.d === 1 ? `${t.n}s` : `${t.n}/${t.d}s`);

// ---------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
  // XML 1.0 has no place for most control characters.
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");

class Node {
  children: Node[] = [];
  text?: string;
  constructor(public name: string, public attrs: Record<string, string | number | undefined> = {}) {}
  add(child: Node) { this.children.push(child); return child; }
  render(indent = ""): string {
    const attrs = Object.entries(this.attrs).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${esc(String(v))}"`).join("");
    if (this.text !== undefined) return `${indent}<${this.name}${attrs}>${esc(this.text)}</${this.name}>`;
    if (!this.children.length) return `${indent}<${this.name}${attrs}/>`;
    return `${indent}<${this.name}${attrs}>\n${this.children.map(c => c.render(indent + "    ")).join("\n")}\n${indent}</${this.name}>`;
  }
}
const el = (name: string, attrs: Record<string, string | number | undefined> = {}, children: Node[] = []) => {
  const node = new Node(name, attrs);
  node.children.push(...children);
  return node;
};

const num = (v: number) => String(Number(v.toFixed(4)));
const decibels = (gain: number) => (gain <= 0.0000158 ? "-96dB" : `${num(20 * Math.log10(gain))}dB`);
const AUDIO_RATES: Record<number, string> = { 32000: "32k", 44100: "44.1k", 48000: "48k", 88200: "88.2k", 96000: "96k", 176400: "176.4k", 192000: "192k" };

/** Progressive frame-rate tokens Final Cut Pro uses in predefined `FFVideoFormat…` names. */
const FCP_RATE_SUFFIX: Record<string, string> = {
  "24000/1001": "2398", "24/1": "24", "25/1": "25",
  "30000/1001": "2997", "30/1": "30", "50/1": "50",
  "60000/1001": "5994", "60/1": "60",
};

/** Standard raster prefixes for predefined progressive Final Cut Pro video formats. */
const FCP_RESOLUTION_PREFIX: Record<string, string> = {
  "1280x720": "720p", "1920x1080": "1080p",
  "2048x1080": "2048x1080p", "3840x2160": "3840x2160p", "4096x2160": "4096x2160p",
  "5120x2880": "5120x2880p", "7680x4320": "7680x4320p", "8192x4320": "8192x4320p",
};

/**
 * Final Cut Pro's format `name` attribute. Standard progressive resolutions and rates carry their predefined
 * `FFVideoFormat…` name (omitting `name` lets FCP's DTD default it to `FFVideoFormatRateUndefined`, which FCP
 * rejects on a standard sequence). Stills and custom dimensions/rates use `FFVideoFormatRateUndefined` alongside
 * explicit `width`, `height`, and (for video) `frameDuration`.
 */
function formatName(r: ExactRate | undefined, width?: number, height?: number): string {
  if (!r) return "FFVideoFormatRateUndefined";
  const rateSuffix = FCP_RATE_SUFFIX[`${r.num}/${r.den}`];
  const resPrefix = width && height ? FCP_RESOLUTION_PREFIX[`${width}x${height}`] : undefined;
  return rateSuffix && resPrefix ? `FFVideoFormat${resPrefix}${rateSuffix}` : "FFVideoFormatRateUndefined";
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export interface FcpxmlOptions {
  /** A still for each solid colour the timeline uses, keyed by the colour as written in the cut list. */
  colorStills?: Map<string, HandoffSource>;
}

type Layer = { clips: Clip[]; kind: "video" | "audio"; muted: boolean; hidden: boolean; name: string };

export function toFcpxml(project: Project, timeline: Timeline, sources: Map<string, HandoffSource>, opts: FcpxmlOptions = {}): string {
  const fps = project.settings.fps;
  const rate = exactRate(fps).rate;
  const frameOf = (seconds: number) => wholeFrame(seconds * rate.num / rate.den);
  const sec = (seconds: number) => secondsQ(seconds, rate);
  const W = project.settings.width, H = project.settings.height;

  // Resources: the sequence's format, one format per kind of footage, one asset per file.
  const resources = el("resources");
  let nextId = 1;
  const formats = new Map<string, string>();
  const formatFor = (r: ExactRate | undefined, width?: number, height?: number) => {
    const key = `${r ? `${r.den}/${r.num}` : "still"}:${width ?? ""}x${height ?? ""}`;
    let id = formats.get(key);
    if (!id) {
      id = `r${nextId++}`;
      formats.set(key, id);
      resources.add(el("format", { id, name: formatName(r, width, height), frameDuration: r ? fmt(q(r.den, r.num)) : undefined, width, height }));
    }
    return id;
  };
  const sequenceFormat = formatFor(rate, W, H);

  const assets = new Map<HandoffSource, string>();
  const assetFor = (source: HandoffSource, name: string) => {
    let id = assets.get(source);
    if (id) return id;
    const format = source.hasVideo ? formatFor(source.still ? undefined : source.rate ?? rate, source.width, source.height) : undefined;
    id = `r${nextId++}`;
    assets.set(source, id);
    const start = sourceStartQ(source);
    resources.add(el("asset", {
      id, name, start: fmt(start), duration: source.still ? "0s" : fmt(secondsQ(source.duration, source.rate ?? rate)),
      hasVideo: source.hasVideo ? 1 : undefined, format,
      hasAudio: source.hasAudio ? 1 : undefined,
      audioSources: source.hasAudio ? Math.max(1, source.audioStreams ?? 1) : undefined,
      audioChannels: source.hasAudio ? source.audioChannels ?? 2 : undefined,
      audioRate: source.hasAudio ? source.audioRate ?? 48000 : undefined,
    }, [el("media-rep", { kind: "original-media", src: source.url })]));
    return id;
  };
  const effects = new Map<string, string>();
  const effectFor = (name: string, uid: string) => {
    const key = `${name}:${uid}`;
    let id = effects.get(key);
    if (!id) {
      id = `r${nextId++}`;
      effects.set(key, id);
      resources.add(el("effect", { id, name, uid }));
    }
    return id;
  };
  const fcpxmlTransitionEffect = (t: Transition): { name: string; uid: string; color?: string } => {
    switch (t.type) {
      case "dip":
        return { name: "Fade to Color", uid: ".../Transitions.localized/Dissolves.localized/Fade to Color.localized/Fade to Color.motn", color: t.color };
      case "push":
      case "slide":
      case "whip":
      case "spin":
        return { name: "Slide", uid: ".../Transitions.localized/Movements.localized/Slide.localized/Slide.motn" };
      case "wipe":
        return { name: "Edge Wipe", uid: ".../Transitions.localized/Wipes.localized/Edge Wipe.localized/Edge Wipe.motn" };
      default:
        return { name: "Cross Dissolve", uid: "FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265" };
    }
  };
  const media = new Map(project.media.map(m => [m.id, m]));

  // Tracks, bottom first, each split where its clips overlap.
  const videoLayers: Layer[] = [], audioLayers: Layer[] = [], captionLayers: Layer[] = [];
  for (const track of holdsInFootage(project, timeline, sources).tracks) {
    const target = track.kind === "video" ? videoLayers : track.kind === "audio" ? audioLayers : captionLayers;
    for (const clips of trackLayers(track.clips, true, track.kind === "audio")) {
      target.push({ clips, kind: track.kind === "audio" ? "audio" : "video", muted: track.muted, hidden: track.hidden, name: track.name });
    }
  }
  const primary = videoLayers.shift() ?? { clips: [], kind: "video" as const, muted: false, hidden: false, name: "V1" };

  const ends = timeline.tracks.flatMap(t => t.clips.map(clipEnd));
  const totalFrames = Math.max(1, frameOf(Math.max(0, ...ends, ...timeline.markers.map(m => m.end ?? m.time))));

  // The primary storyline: its clips, transitions between touching clips, and gaps so every lane has something to hang on.
  type SpineItem = { node: Node; from: number; to: number; localStart: Q };
  const spine: SpineItem[] = [];
  const spineNodes: Node[] = [];
  let cursor = 0;
  let prevPrimaryClip: { from: number; to: number } | undefined;
  const gap = (from: number, to: number) => {
    const localStart = frames(from, rate);
    const node = el("gap", { name: "Gap", offset: fmt(frames(from, rate)), start: fmt(localStart), duration: fmt(frames(to - from, rate)) });
    spine.push({ node, from, to, localStart });
    spineNodes.push(node);
    prevPrimaryClip = undefined;
  };
  for (const clip of [...primary.clips].sort((a, b) => a.timelineIn - b.timelineIn)) {
    const from = Math.max(cursor, frameOf(clip.timelineIn)), to = frameOf(clipEnd(clip));
    if (to <= from) continue;
    if (from > cursor) gap(cursor, from);
    const built = clipNode(clip, primary, 0, frames(from, rate), from, to);
    if (built) {
      if (clip.kind === "media" && clip.transitionIn && clip.enabled !== false && !primary.hidden && prevPrimaryClip && prevPrimaryClip.to === from) {
        const maxDur = Math.min((prevPrimaryClip.to - prevPrimaryClip.from) * 2 - 2, (to - from) * 2 - 2);
        const txFrames = Math.min(Math.max(2, frameOf(clip.transitionIn.duration)), Math.max(0, maxDur));
        if (txFrames >= 2) {
          const half = Math.floor(txFrames / 2);
          const fx = fcpxmlTransitionEffect(clip.transitionIn);
          const ref = effectFor(fx.name, fx.uid);
          const label = transitionKindLabel(clip.transitionIn) ?? fx.name;
          spineNodes.push(el("transition", {
            name: label,
            offset: fmt(frames(Math.max(0, from - half), rate)),
            duration: fmt(frames(txFrames, rate)),
          }, [el("filter-video", { ref, name: fx.name })]));
        }
      }
      spine.push({ node: built.node, from, to, localStart: built.localStart });
      spineNodes.push(built.node);
      prevPrimaryClip = { from, to };
    } else {
      gap(from, to);
    }
    cursor = to;
  }
  if (cursor < totalFrames) gap(cursor, totalFrames);

  /** The storyline item a connected clip at this frame hangs on, and where that frame is on the item's own clock. */
  function anchor(frame: number): { item: SpineItem; offset: Q } {
    // Gaps are explicit, so the first item ending after the frame owns it.
    const item = spine[firstIndexBy(spine, s => s.to > frame)] ?? spine[spine.length - 1]!;
    return { item, offset: add(item.localStart, frames(frame - item.from, rate)) };
  }
  const connect = (layer: Layer, lane: number) => {
    for (const clip of layer.clips) {
      const from = frameOf(clip.timelineIn), to = frameOf(clipEnd(clip));
      if (to <= from) continue;
      const { item, offset } = anchor(from);
      const built = clipNode(clip, layer, lane, offset, from, to);
      if (built) item.node.add(built.node);
    }
  };
  videoLayers.forEach((layer, i) => connect(layer, i + 1));
  audioLayers.forEach((layer, i) => connect(layer, -(i + 1)));
  captionLayers.forEach((layer, i) => connect(layer, videoLayers.length + i + 1));

  // Markers sit on the storyline item at their time, on its clock.
  // Append them after all connected clips, in the order the DTD requires.
  for (const marker of timeline.markers) {
    const from = Math.min(frameOf(marker.time), totalFrames - 1);
    const length = Math.max(1, marker.end !== undefined ? frameOf(marker.end) - from : 1);
    const { item, offset } = anchor(from);
    item.node.add(markerNode(marker, offset, frames(length, rate)));
  }

  /** A clip as an `asset-clip` (a still as a `video`, a caption as a `caption`), placed at `offset` on its parent's clock. */
  function clipNode(clip: Clip, layer: Layer, lane: number, offset: Q, from: number, to: number): { node: Node; localStart: Q } | undefined {
    const duration = frames(to - from, rate);
    const laneAttr = lane || undefined;
    if (clip.kind === "caption") {
      const node = captionNode(clip, laneAttr, offset, duration);
      if (layer.hidden) node.attrs.enabled = 0;
      return { node, localStart: q(0) };
    }
    const source = clip.kind === "color" ? opts.colorStills?.get(clip.color) : sources.get(clip.mediaId);
    if (!source) return;
    const name = clip.kind === "color" ? `Solid ${clip.color}` : clip.label || media.get(clip.mediaId)?.name || source.fileName;
    const ref = assetFor(source, clip.kind === "color" ? name : source.fileName);
    const speed = clip.kind === "media" ? clip.speed ?? 1 : 1;
    const sourceRate = source.rate ?? rate;
    // A cut ending on the last available frame can round one past the end of the file, so it starts that much sooner. One
    // that really outlasts the file keeps its start: only its end has nothing to play.
    const sourceFps = sourceRate.num / sourceRate.den;
    const latest = clip.kind === "media" && source.duration && speed === 1 && !clip.speedKeyframes?.length &&
      clip.sourceOut <= source.duration + rate.den / rate.num + 1e-6
      ? Math.max(0, Math.floor(seconds(sub(secondsQ(source.duration, sourceRate), duration)) * sourceFps + 1e-6)) / sourceFps : Infinity;
    // Where the clip starts reading: the footage's own clock (its timecode) plus the clip's start, on the footage's frames.
    let localStart = clip.kind === "media" && !source.still ? add(sourceStartQ(source), secondsQ(Math.min(clip.sourceIn, latest), sourceRate)) : q(0);
    // Final Cut places a still image as a `video`, an asset with no length of its own.
    const node = el(source.still ? "video" : "asset-clip", { ref, lane: laneAttr, offset: fmt(offset), name, start: undefined, duration: fmt(duration) });
    if (speed !== 1 && clip.kind === "media" && !source.still) {
      // A retimed clip's own clock runs at its speed: the time map turns that clock back into the footage's. Its start
      // is on the sequence's frames like every other time, and the map uses the same speed the duration was counted at.
      // A speed that corrects two clocks' drift is millionths from 1, and Final Cut's denominators hold 32 bits.
      const rateQ = fraction(speed, 1_000_000);
      // From the clip's exact start: rounding `localStart` a second time could put it a whole frame out.
      localStart = snapQ(div(add(sourceStartQ(source), fraction(clip.sourceIn, 1_000_000)), rateQ), rate);
      const footageEnd = snapQ(div(add(sourceStartQ(source), q(Math.ceil(source.duration * 1000), 1000)), rateQ), rate);
      const clipStop = add(localStart, duration);
      const last = sub(footageEnd, clipStop).n >= 0 ? footageEnd : clipStop;
      node.add(el("timeMap", {}, [
        el("timept", { time: "0s", value: "0s", interp: "linear" }),
        el("timept", { time: fmt(last), value: fmt(fraction(seconds(last) * speed, 1_000_000)), interp: "linear" }),
      ]));
    }
    node.attrs.start = localStart.n ? fmt(localStart) : undefined;

    // A hidden picture track that is heard keeps only its sound; one that isn't heard either is off. A hold is silent.
    const held = clip.kind === "media" && !!clip.freezeFrame;
    const heard = clip.kind === "media" && source.hasAudio && !layer.muted && !held && clip.volume > 0;
    const shown = source.hasVideo && layer.kind === "video" && !layer.hidden;
    if (layer.kind === "audio" && source.hasVideo && source.hasAudio) node.attrs.srcEnable = "audio";
    else if (layer.kind === "video" && source.hasVideo && source.hasAudio && shown !== heard) node.attrs.srcEnable = heard ? "audio" : "video";
    const enabled = clip.enabled !== false && (layer.kind === "audio" ? !layer.muted && !held : shown || heard);
    if (!enabled) node.attrs.enabled = 0;

    if (source.hasVideo && layer.kind === "video" && node.attrs.srcEnable !== "audio") {
      for (const adjustment of pictureAdjustments(clip, localStart, duration, source)) node.add(adjustment);
    }
    if (clip.kind === "media" && source.hasAudio && !layer.muted && node.attrs.srcEnable !== "video") {
      const volume = soundAdjustment(clip, rate, localStart, duration);
      if (volume) node.add(volume);
    }
    return { node, localStart };
  }

  function pictureAdjustments(clip: MediaClip | ColorClip, localStart: Q, duration: Q, source: HandoffSource): Node[] {
    const out: Node[] = [];
    const tf = clip.transform;
    const srcW = source.width ?? W, srcH = source.height ?? H;
    if (tf && (tf.cropLeft || tf.cropRight || tf.cropTop || tf.cropBottom)) {
      // Crop is measured in percent of the footage's height, on every side.
      out.push(el("adjust-crop", { mode: "crop" }, [el("crop-rect", {
        left: num(tf.cropLeft * srcW / srcH * 100), right: num(tf.cropRight * srcW / srcH * 100),
        top: num(tf.cropTop * 100), bottom: num(tf.cropBottom * 100),
      })]));
    }
    // Position is in percent of the frame's height, up and to the right; rotation turns anticlockwise.
    const position = (x: number, y: number) => `${num(x * W / H * 100)} ${num(-y * 100)}`;
    const move = poseKeys(clip);
    if (tf || move.length) {
      // A cut leaves keys outside the clip, so the move starts and ends at the pose it had got to there.
      const end = seconds(duration);
      const inside = move.filter(k => k.time > 0 && k.time < end);
      const before = move.filter(k => k.time <= 0).at(-1), after = move.find(k => k.time >= end);
      if (before) inside.unshift({ ...before, ...poseAt(move, 0), time: 0 });
      if (after) inside.push({ ...after, ...poseAt(move, end), time: end });
      // Two keys that land on one frame are one: the later, as Scarlet plays it from that frame.
      const keys = [...new Map(inside.map(k => [fmt(add(localStart, sec(k.time))), k]))];
      const first = keys[0]?.[1] ?? poseOf(clip);
      const scale = (k: { scale: number }) => `${num(k.scale)} ${num(k.scale)}`;
      const transform = el("adjust-transform", {
        position: position(first.x, first.y), scale: scale(first), rotation: first.rotation ? num(-first.rotation) : undefined,
      });
      const animate = (name: string, value: (k: PoseKey) => string) => {
        if (new Set(keys.map(([, k]) => value(k))).size < 2) return;
        transform.add(el("param", { name }, [el("keyframeAnimation", {}, keys.map(([time, k]) => el("keyframe", { time, value: value(k), ...ease(k) })))]));
      };
      animate("position", k => position(k.x, k.y));
      animate("scale", scale);
      animate("rotation", k => num(-k.rotation));
      out.push(transform);
    }
    const opacity = clip.opacity ?? 1;
    const fadeIn = clip.kind === "media" ? clip.videoFadeIn : 0, fadeOut = clip.kind === "media" ? clip.videoFadeOut : 0;
    if (opacity < 1 || fadeIn > 0 || fadeOut > 0) {
      const blend = el("adjust-blend", { amount: num(opacity) });
      if (fadeIn > 0 || fadeOut > 0) {
        const end = add(localStart, duration);
        const keys: Node[] = [];
        if (fadeIn > 0) {
          keys.push(el("keyframe", { time: fmt(localStart), value: "0" }));
          keys.push(el("keyframe", { time: fmt(add(localStart, sec(fadeIn))), value: num(opacity) }));
        }
        if (fadeOut > 0) {
          keys.push(el("keyframe", { time: fmt(sub(end, sec(fadeOut))), value: num(opacity) }));
          keys.push(el("keyframe", { time: fmt(end), value: "0" }));
        }
        blend.add(el("param", { name: "amount" }, [el("keyframeAnimation", {}, keys)]));
      }
      out.push(blend);
    }
    return out;
  }

  const dropFrame = isDropFrameRate(rate);
  const sequence = el("sequence", {
    format: sequenceFormat, duration: fmt(frames(totalFrames, rate)), tcStart: "0s", tcFormat: dropFrame ? "DF" : "NDF",
    audioLayout: project.settings.audioChannels === 1 ? "mono" : "stereo", audioRate: AUDIO_RATES[project.settings.sampleRate] ?? "48k",
  }, [el("spine", {}, spineNodes)]);
  const doc = el("fcpxml", { version: "1.10" }, [
    resources,
    el("library", {}, [el("event", { name: project.name }, [el("project", { name: `${project.name} — ${timeline.name}` }, [sequence])])]),
  ]);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n\n${doc.render()}\n`;
}

/**
 * The clip's level: its volume, its fades, and where its volume keyframes move it, as keyframes in the clip's own time
 * from `localStart`. Final Cut draws a level between keys in straight lines, so an eased move goes as a few of them.
 */
function soundAdjustment(clip: MediaClip, rate: ExactRate, localStart: Q, duration: Q): Node | undefined {
  const lines = levelLines(clip.volumeKeyframes, 0, seconds(duration), 1 / (rate.num / rate.den));
  if (clip.volume === 1 && !clip.audioFadeIn && !clip.audioFadeOut && !lines.length) return;
  const volume = el("adjust-volume", { amount: decibels(clip.volume * Math.pow(10, (lines[0]?.db ?? 0) / 20)) });
  if (clip.audioFadeIn || clip.audioFadeOut || lines.length) {
    const param = volume.add(el("param", { name: "amount" }));
    if (clip.audioFadeIn) param.add(el("fadeIn", { type: "linear", duration: fmt(secondsQ(clip.audioFadeIn, rate)) }));
    if (clip.audioFadeOut) param.add(el("fadeOut", { type: "linear", duration: fmt(secondsQ(clip.audioFadeOut, rate)) }));
    if (lines.length) {
      // Two points that land on one frame are one key: the later, as Scarlet plays it from that frame.
      const keys = new Map<string, number>();
      for (const point of lines) keys.set(fmt(add(localStart, secondsQ(point.time, rate))), point.db);
      param.add(el("keyframeAnimation", {}, [...keys].map(([time, db]) => el("keyframe", {
        time, value: decibels(clip.volume * Math.pow(10, db / 20)) }))));
    }
  }
  return volume;
}

function captionNode(clip: CaptionClip, lane: number | undefined, offset: Q, duration: Q): Node {
  const node = el("caption", { lane, offset: fmt(offset), name: clip.text.slice(0, 60), duration: fmt(duration),
    enabled: clip.enabled === false ? 0 : undefined, role: "SRT?captionFormat=SRT.en" });
  const text = el("text");
  text.text = clip.text;
  node.add(text);
  return node;
}

function markerNode(marker: Marker, start: Q, duration: Q): Node {
  if (marker.kind === "chapter") return el("chapter-marker", { start: fmt(start), duration: fmt(duration), value: marker.text || "Chapter" });
  return el("marker", { start: fmt(start), duration: fmt(duration), value: marker.text || "Marker",
    completed: marker.kind === "todo" ? (marker.resolved ? 1 : 0) : undefined });
}

/** Scarlet's easing as Final Cut's keyframe interpolation. A hold has no equivalent and moves evenly. */
function ease(k: PoseKey): { interp?: string; curve?: string } {
  if (Array.isArray(k.ease)) return { interp: "ease", curve: "smooth" };
  switch (k.ease) {
    case "easeIn":
    case "cubicIn":
    case "expoIn":
      return { interp: "easeIn", curve: "smooth" };
    case "easeOut":
    case "cubicOut":
    case "expoOut":
      return { interp: "easeOut", curve: "smooth" };
    case "easeInOut":
    case "cubicInOut":
    case "expoInOut":
      return { interp: "ease", curve: "smooth" };
    default:
      return { interp: "linear", curve: "linear" };
  }
}

