/**
 * OpenTimelineIO export. DaVinci Resolve imports .otio natively
 * (File → Import → Timeline). We emit the otio_json schema v1 subset that
 * Resolve understands: Timeline → Stack → Track → Clip/Gap with
 * ExternalReference media.
 */
import { holdsInFootage, sourceStart, type HandoffSource } from "./handoff.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";
import type { Project } from "./projectSchema.js";
import { wholeFrame } from "./rational.js";
import { carriesAudio, clipDuration, clipEnd, pictureOrder } from "./time.js";
import { transitionKindLabel } from "./transitions.js";

type OtioRationalTime = { OTIO_SCHEMA: "RationalTime.1"; rate: number; value: number };
type OtioTimeRange = { OTIO_SCHEMA: "TimeRange.1"; duration: OtioRationalTime; start_time: OtioRationalTime };

function rt(seconds: number, rate: number, preserveSubframes = false): OtioRationalTime {
  return frameTime(seconds * rate, rate, preserveSubframes);
}
function frameTime(frames: number, rate: number, preserveSubframes = false): OtioRationalTime {
  const whole = wholeFrame(frames);
  return { OTIO_SCHEMA: "RationalTime.1", rate, value: preserveSubframes && Math.abs(frames - whole) > 1e-7 ? frames : whole };
}
function tr(start: number, duration: number, rate: number, preserveSubframes = false): OtioTimeRange {
  return { OTIO_SCHEMA: "TimeRange.1", start_time: rt(start, rate, preserveSubframes), duration: rt(duration, rate, preserveSubframes) };
}
/** A range from a start in seconds, with a length already counted in frames. */
function framesRange(start: number, frames: number, rate: number, preserveSubframes = false): OtioTimeRange {
  return { OTIO_SCHEMA: "TimeRange.1", start_time: rt(start, rate, preserveSubframes), duration: frameTime(frames, rate, preserveSubframes) };
}
/**
 * OTIO plays a track's children end to end, so each item's length runs from the frame nearest its start to the frame
 * nearest its end on the timeline. Rounding each length on its own would add up along the track.
 */
function timelineFrames(start: number, end: number, rate: number): number {
  return Math.max(0, wholeFrame(end * rate) - wholeFrame(start * rate));
}

export interface OtioExportOptions {
  /** Resolve media paths relative to this absolute root (file:// URLs). */
  mediaRoot?: string;
  /** Include caption tracks as markers on the timeline (Resolve has no OTIO subtitle import). */
  captionsAsMarkers?: boolean;
  /**
   * The copies a hand-off folder links to, by media id: their URLs and the footage's own timecode, which other apps
   * count source times from. Without it the timeline links to Scarlet's library and counts from zero.
   */
  sources?: Map<string, HandoffSource>;
}

export function toOtio(project: Project, timeline: Timeline, opts: OtioExportOptions = {}): unknown {
  const rate = project.settings.fps;
  const media = new Map(project.media.map((m) => [m.id, m]));
  const captionsAsMarkers = opts.captionsAsMarkers ?? true;

  const tracks: unknown[] = [];
  // Resolve expects video tracks listed bottom-up (V1 first) then audio tracks.
  const inFootage = holdsInFootage(project, timeline, opts.sources).tracks;
  const video = inFootage.filter((t) => t.kind === "video");
  const audio = inFootage.filter((t) => t.kind === "audio");
  for (const t of video) tracks.push(...otioTracks(t, "Video", rate, media, opts));
  // A hold is silent, so it leaves a gap in its sound track.
  for (const t of audio) tracks.push(...otioTracks({ ...t, clips: t.clips.filter((c) => c.kind !== "media" || !c.freezeFrame) }, "Audio", rate, media, opts));
  // In Scarlet a picture clip plays its own sound. Other apps put sound on audio tracks, so each picture track that is
  // heard gets one, cut the same way. Scarlet's import drops these again as the clips' linked twins.
  const soundTracks: string[] = [];
  const hasSound = (id: string) => {
    if (opts.sources) return opts.sources.get(id)?.hasAudio === true;
    const asset = media.get(id);
    // A transparent movie is kept as a graphic, and it can have sound of its own.
    return !!asset && (carriesAudio(asset) || (asset.kind === "graphic" && !!asset.hasAudio));
  };
  for (const t of video) {
    if (t.muted) continue;
    const heard = t.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && !c.freezeFrame && c.volume > 0 &&
      hasSound(c.mediaId) && media.get(c.mediaId)?.kind !== "audio");
    if (!heard.length) continue;
    soundTracks.push(t.id);
    const sound: Track = { ...t, kind: "audio", name: `${t.name} sound`, clips: heard };
    for (const lane of otioTracks(sound, "Audio", rate, media, opts) as Array<{ metadata: { scarlet: Record<string, unknown> } }>) {
      lane.metadata = { scarlet: { soundOf: t.id } };
      tracks.push(lane);
    }
  }

  const markers: unknown[] = timeline.markers.map((m) => ({
    OTIO_SCHEMA: "Marker.2",
    name: m.text,
    color: m.kind === "todo" ? "RED" : m.kind === "chapter" ? "BLUE" : "GREEN",
    marked_range: tr(m.time, Math.max(m.end !== undefined ? m.end - m.time : 0, 1 / rate), rate),
    metadata: { scarlet: { id: m.id, kind: m.kind, author: m.author ?? null, noteId: m.noteId ?? null } },
  }));
  if (captionsAsMarkers) {
    // Only the captions the editor sees, as in the captions file: none from a hidden track or a disabled caption.
    for (const t of timeline.tracks.filter((t) => t.kind === "caption" && !t.hidden)) {
      for (const c of t.clips) {
        if (c.kind !== "caption" || c.enabled === false) continue;
        markers.push({
          OTIO_SCHEMA: "Marker.2",
          name: c.text,
          color: "YELLOW",
          marked_range: tr(c.timelineIn, clipDuration(c), rate),
          metadata: { scarlet: { caption: true, clipId: c.id } },
        });
      }
    }
  }

  return {
    OTIO_SCHEMA: "Timeline.1",
    name: `${project.name} — ${timeline.name}`,
    global_start_time: rt(0, rate),
    metadata: {
      scarlet: {
        projectId: project.id,
        soundTracks,
        version: timeline.version,
        width: project.settings.width,
        height: project.settings.height,
        fps: rate,
      },
    },
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      children: tracks,
      markers,
      metadata: {},
      source_range: null,
      effects: [],
    },
  };
}

/**
 * A track's clips can overlap, where one track of another app can't. Give overlapping clips parallel layers.
 * A picture is drawn over the clips before it in picture order, so on a picture track each clip goes above every earlier clip it
 * overlaps. Sound has no order, so on a sound track each clip takes the lowest layer free for its whole length: a
 * run of crossfades alternates between two layers instead of climbing one a join.
 */
export function trackLayers(clips: Clip[], includeDisabled = false, sound = false): Clip[][] {
  const lanes: Array<{ clips: Clip[]; end: number }> = [{ clips: [], end: 0 }];
  // After ripples, neighbours can overlap in the thirteenth decimal. That is a join, not a second layer.
  const overlaps = (lane: { clips: Clip[]; end: number }, clip: Clip, end: number) =>
    lane.end > clip.timelineIn + 1e-6 && lane.clips.some((c) => c.timelineIn < end - 1e-6 && clip.timelineIn < clipEnd(c) - 1e-6);
  const order = (sound ? clips : pictureOrder(clips)).filter((c) => c.enabled !== false || includeDisabled);
  if (sound) order.sort((a, b) => a.timelineIn - b.timelineIn);
  for (const clip of order) {
    const end = clipEnd(clip);
    let target: number;
    if (sound) {
      target = lanes.findIndex((lane) => !overlaps(lane, clip, end));
      if (target < 0) target = lanes.length;
    } else {
      let lane = lanes.length - 1;
      while (lane >= 0 && !overlaps(lanes[lane]!, clip, end)) lane--;
      target = lane + 1;
    }
    const into = lanes[target] ?? (lanes[target] = { clips: [], end: 0 });
    into.clips.push(clip);
    into.end = Math.max(into.end, end);
  }
  return lanes.map(lane => lane.clips);
}

function otioTracks(track: Track, kind: "Video" | "Audio", rate: number, media: Map<string, MediaAsset>, opts: OtioExportOptions): unknown[] {
  return trackLayers(track.clips, false, kind === "Audio").map((clips, layer) => otioTrack(track, clips, layer, kind, rate, media, opts));
}

function otioTrack(
  track: Track, clips: Clip[], layer: number, kind: "Video" | "Audio", rate: number,
  media: Map<string, MediaAsset>, opts: OtioExportOptions,
): unknown {
  const children: unknown[] = [];
  let cursor = 0;
  let prevWasClip = false;
  clips.sort((a, b) => a.timelineIn - b.timelineIn);
  for (const clip of clips) {
    const length = timelineFrames(clip.timelineIn, clipEnd(clip), rate);
    if (clip.timelineIn > cursor + 1e-6) {
      children.push({
        OTIO_SCHEMA: "Gap.1",
        name: "",
        source_range: framesRange(0, timelineFrames(cursor, clip.timelineIn, rate), rate),
        effects: [],
        markers: [],
        metadata: {},
      });
      prevWasClip = false;
    } else if (kind === "Video" && prevWasClip && clip.kind === "media" && clip.transitionIn && clip.enabled !== false) {
      const txFrames = Math.max(2, Math.round(clip.transitionIn.duration * rate));
      const inFrames = Math.floor(txFrames / 2);
      // A hold that stops where its footage ends can be shorter than its half of the transition.
      const outFrames = Math.min(txFrames - inFrames, length);
      children.push({
        OTIO_SCHEMA: "Transition.1",
        name: transitionKindLabel(clip.transitionIn) ?? "Dissolve",
        transition_type: "SMPTE_Dissolve",
        in_offset: frameTime(inFrames, rate),
        out_offset: frameTime(outFrames, rate),
        metadata: { scarlet: { transition: clip.transitionIn } },
      });
    }
    children.push(otioClip(clip, length, rate, media, opts));
    cursor = clipEnd(clip);
    prevWasClip = true;
  }
  return {
    OTIO_SCHEMA: "Track.1",
    name: layer ? `${track.name} (layer ${layer + 1})` : track.name,
    kind,
    // A hidden picture track shows nothing and a muted sound track plays nothing. A picture track's sound has a track
    // of its own, so hiding the picture leaves its sound on.
    enabled: kind === "Video" ? !track.hidden : !track.muted,
    children,
    source_range: null,
    effects: [],
    markers: [],
    metadata: { scarlet: { id: track.id, muted: track.muted, hidden: track.hidden, ...(layer ? { layer } : {}) } },
  };
}

/** `frames` is the clip's length on the timeline in project frames. */
function otioClip(clip: Clip, frames: number, rate: number, media: Map<string, MediaAsset>, opts: OtioExportOptions): unknown {
  const effects: unknown[] = [];
  let mediaReference: unknown;
  let sourceRange: OtioTimeRange;

  if (clip.kind === "media") {
    const asset = media.get(clip.mediaId);
    const copy = opts.sources?.get(clip.mediaId);
    const url = copy ? copy.url : asset ? toFileUrl(asset.path, opts.mediaRoot) : "";
    const availableDuration = asset?.duration ?? clip.sourceOut;
    const footageRate = asset?.fps ?? rate;
    // Another app counts a file's times from its timecode, such as 01:00:00:00. A camera's file starts on one of its own
    // frames, but a recorder's sound can start between two. The file and its shots then count from the same one, or
    // rounding could put a shot a frame out.
    const start = sourceStart(copy);
    const origin = asset?.fps ? start : wholeFrame(start * rate) / rate;
    mediaReference = {
      OTIO_SCHEMA: "ExternalReference.1",
      name: copy?.fileName ?? asset?.name ?? clip.mediaId,
      target_url: url,
      available_range: tr(origin, availableDuration, footageRate),
      metadata: { scarlet: { mediaId: clip.mediaId, hash: asset?.hash ?? null } },
    };
    // OTIO plays children end to end. Counting each cut in camera frames lets rounding drift accumulate
    // against the audio. Keep genuine subframes when the footage clock or playback speed differs.
    const preserveSubframes = footageRate !== rate || (clip.speed ?? 1) !== 1;
    // A cut ending on the last available frame can round one past the end of the file, so it starts that much sooner. One
    // that really outlasts the file keeps its start: only its end has nothing to play.
    const latest = asset?.duration && (clip.speed ?? 1) === 1 && !clip.speedKeyframes?.length &&
      clip.sourceOut <= asset.duration + 1 / rate + 1e-6
      ? Math.max(0, wholeFrame(asset.duration * footageRate) / footageRate - frames / rate) : Infinity;
    // An OTIO item's length on its track is its range's duration, before any time warp: the timeline length. A
    // LinearTimeWarp then plays that length times its scalar of footage from the range's start.
    sourceRange = framesRange(origin + Math.min(clip.sourceIn, latest), frames, rate, preserveSubframes);
    if ((clip.speed ?? 1) !== 1) {
      effects.push({
        OTIO_SCHEMA: "LinearTimeWarp.1",
        name: "speed",
        effect_name: "LinearTimeWarp",
        time_scalar: clip.speed,
        metadata: {},
      });
    }
  } else {
    // Colour and caption clips: emit a generator reference so Resolve creates a
    // solid; the colour and text ride along in metadata.
    mediaReference = {
      OTIO_SCHEMA: "GeneratorReference.1",
      name: clip.kind === "color" ? "Solid Color" : "Text",
      generator_kind: clip.kind === "color" ? "SolidColor" : "Text",
      parameters:
        clip.kind === "color" ? { color: clip.color } : { text: clip.text, style: clip.style ?? {} },
      available_range: framesRange(0, frames, rate),
      metadata: {},
    };
    sourceRange = framesRange(0, frames, rate);
  }

  const transform = clip.kind !== "caption" ? clip.transform : undefined;
  return {
    OTIO_SCHEMA: "Clip.2",
    name: clip.label ?? clip.id,
    source_range: sourceRange,
    media_references: { DEFAULT_MEDIA: mediaReference },
    active_media_reference_key: "DEFAULT_MEDIA",
    effects,
    markers: [],
    metadata: {
      scarlet: {
        clipId: clip.id,
        kind: clip.kind,
        transform: transform ?? null,
        ...(clip.kind !== "caption" && clip.mask ? { mask: clip.mask } : {}),
        opacity: clip.kind !== "caption" ? clip.opacity : 1,
        volume: clip.kind === "media" ? clip.volume : null,
        ...(clip.kind === "media" && clip.volumeKeyframes?.length ? { volumeKeyframes: clip.volumeKeyframes } : {}),
        audioFadeIn: clip.kind === "media" ? clip.audioFadeIn : 0,
        audioFadeOut: clip.kind === "media" ? clip.audioFadeOut : 0,
        // A split edit's sound is already where it plays, on its own track; this only names what moved it.
        ...(clip.kind === "media" && clip.splitEdit ? { splitEdit: clip.splitEdit } : {}),
        // Files from before this was written gave a retimed clip's range the footage's length instead.
        ...(clip.kind === "media" && (clip.speed ?? 1) !== 1 ? { retimedLength: "timeline" } : {}),
      },
    },
  };
}

function toFileUrl(path: string, root?: string): string {
  const absolute = /^([a-zA-Z]:[\\/]|\/|\\\\)/.test(path);
  const joined = root && !absolute ? `${root.replace(/[\\/]+$/, "")}/${path}` : path;
  const normalized = joined.replace(/\\/g, "/");
  const encoded = encodeURI(normalized).replace(/[#?]/g, encodeURIComponent);
  if (/^[a-zA-Z]:\//.test(normalized)) return `file:///${encoded}`;
  if (normalized.startsWith("//")) return `file:${encoded}`;
  if (normalized.startsWith("/")) return `file://${encoded}`;
  return encoded;
}
