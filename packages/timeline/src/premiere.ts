/**
 * Final Cut Pro 7 XML for Premiere. Each occurrence of a recording has its own link group.
 * Source timecode belongs to the file. Both sides of the cut use the same file-relative
 * in/out points and absolute sequence boundaries, even when the two frame rates differ.
 */
import { plays } from "./audible.js";
import { exactRate, holdsInFootage, PREMIERE_CHANNEL_LIMIT, type ExactRate, type HandoffSource } from "./handoff.js";
import { trackLayers } from "./otio.js";
import { premiereFade, premiereMotion } from "./premiereMotion.js";
import type { Project } from "./projectSchema.js";
import { wholeFrame } from "./rational.js";
import { clipDuration, clipEnd, timelineDuration } from "./time.js";
import type { ColorClip, MediaClip, Timeline } from "./timelineSchema.js";
import { levelLines, volumeCurve } from "./volume.js";

const xml = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const frames = (seconds: number, rate: ExactRate) => wholeFrame(seconds * rate.num / rate.den);
const rateXml = (rate: ExactRate) => `<rate><timebase>${Math.round(rate.num / rate.den)}</timebase><ntsc>${rate.den === 1001 ? "TRUE" : "FALSE"}</ntsc></rate>`;
const raster = (width: number, height: number, rate: ExactRate) =>
  `<samplecharacteristics>${rateXml(rate)}<width>${width}</width><height>${height}</height><anamorphic>FALSE</anamorphic><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics>`;
const sound = (sampleRate: number) => `<samplecharacteristics><depth>16</depth><samplerate>${sampleRate}</samplerate></samplecharacteristics>`;

type Cut = {
  source: HandoffSource; clip?: MediaClip; color?: ColorClip; rate: ExactRate;
  start: number; end: number; from: number; to: number;
  group: Item[];
};
/** `half`: which channel of a stereo stream this is. `mono`: the stream's only one. */
type Channel = { pair?: number; half?: number; mono?: boolean };
type Item = { cut: Cut; id: string; kind: "video" | "audio"; track: number; index: number; channel: number } & Channel;

function links(group: Item[]) {
  if (group.length < 2) return "";
  return group.map(item => `<link><linkclipref>${item.id}</linkclipref><mediatype>${item.kind}</mediatype>` +
    `<trackindex>${item.track}</trackindex><clipindex>${item.index}</clipindex>` +
    (item.pair ? `<groupindex>${item.pair}</groupindex>` : "") + "</link>").join("");
}

/** A fade or split edit can put camera sound on its own track with longer handles.
 * Only pair a unique, synchronous take. Never move a separately synced recording. */
function linkDialogue(pictures: Cut[], dialogue: Cut[], sequenceRate: ExactRate) {
  const byId = new Map<string, Cut>();
  const exact = new Map<string, Cut | null>();
  const key = (cut: Cut) => JSON.stringify([cut.clip!.mediaId, cut.start, cut.end, cut.from, cut.to]);
  for (const cut of pictures) {
    if (!cut.clip || cut.group.length !== 1 || cut.clip.volume !== 0 || cut.clip.freezeFrame) continue;
    byId.set(cut.clip.id, cut);
    const k = key(cut);
    exact.set(k, exact.has(k) ? null : cut);
  }
  for (const cut of dialogue) {
    const audio = cut.clip!;
    const parent = /^(.*)_audio_*$/.exec(audio.id)?.[1];
    const video = (parent && byId.get(parent)) || exact.get(key(cut));
    if (!video || video.group.length !== 1 || video.source !== cut.source || video.end <= cut.start || cut.end <= video.start) continue;
    const picture = video.clip!;
    if (picture.speed !== audio.speed || picture.reverse || audio.reverse || picture.speedKeyframes?.length || audio.speedKeyframes?.length) continue;
    const delta = audio.timelineIn - picture.timelineIn;
    if (Math.abs(audio.sourceIn - picture.sourceIn - delta * picture.speed) > 1e-6) continue;
    // Rounding the two ends of a short handle independently can create a spurious one-frame sync warning.
    const handle = frames((cut.start - video.start) * sequenceRate.den / sequenceRate.num, cut.rate);
    const shift = video.from + handle - cut.from;
    const limit = frames(cut.source.duration / audio.speed, cut.rate);
    if (cut.from + shift < 0 || Math.abs(shift) > 1 || (limit && cut.to + shift > limit)) continue;
    cut.from += shift;
    cut.to += shift;
    video.group.push(...cut.group);
    cut.group = video.group;
  }
}

function audioLevels(clip: MediaClip, cut: Cut) {
  if (clip.volume === 1 && !clip.audioFadeIn && !clip.audioFadeOut && !clip.volumeKeyframes?.length) return "";
  const length = clipDuration(clip);
  const db = volumeCurve(clip.volumeKeyframes ?? []);
  // A sub-frame fade must never turn into a ramp across the entire take. There is no
  // intermediate frame to hold a level on a one-frame clip.
  const span = cut.to - cut.from;
  const edge = (seconds: number) => seconds > 0 && span > 1 ? Math.max(1, frames(seconds, cut.rate)) : 0;
  const fade = premiereFade(span, edge(clip.audioFadeIn), edge(clip.audioFadeOut));
  const times = new Set(levelLines(clip.volumeKeyframes, 0, length, cut.rate.den / cut.rate.num)
    .map(k => Math.min(span, Math.max(0, frames(k.time, cut.rate)))));
  for (const frame of fade.frames) times.add(frame);
  const keys = new Map<number, number>();
  for (const frame of [...times].sort((a, b) => a - b)) {
    const gain = clip.volume * 10 ** (db(frame === span ? length : frame * cut.rate.den / cut.rate.num) / 20);
    keys.set(cut.from + frame, Number((gain * fade.at(frame)).toFixed(6)));
  }
  const level = keys.get(cut.from) ?? clip.volume;
  const values = [...keys.values()].every(v => v === level) ? `<value>${level}</value>`
    : [...keys].map(([when, value]) => `<keyframe><when>${when}</when><value>${value}</value></keyframe>`).join("");
  return "<filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><effecttype>audiolevels</effecttype>" +
    "<mediatype>audio</mediatype><parameter><parameterid>level</parameterid><name>Level</name>" +
    values + "</parameter></effect></filter>";
}

export function toPremiereXml(project: Project, timeline: Timeline, sources: Map<string, HandoffSource>,
  colorStills = new Map<string, HandoffSource>(), freezes = new Map<string, HandoffSource>(), processed?: HandoffSource): string {
  const { width, height, fps, sampleRate } = project.settings;
  const rate = exactRate(fps).rate;
  const assets = new Map(project.media.map(asset => [asset.id, asset]));
  const files = new Map<HandoffSource, string>();
  const video: Item[][] = [], audio: Item[][] = [];
  const pictures: Cut[] = [], dialogue: Cut[] = [];
  let next = 1;
  const channels = (source: HandoffSource) => source.audioStreamChannels ?? [source.audioChannels ?? 2];
  const hasSound = (source: HandoffSource) => !source.still && source.audioStreams !== 0 && (source.hasAudio || !!source.audioStreams);
  const fileXml = (cut: Cut) => {
    const source = cut.source;
    const previous = files.get(source);
    if (previous) return `<file id="${previous}"/>`;
    const id = `file-${files.size + 1}`;
    files.set(source, id);
    const tc = source.timecode;
    const total = frames(source.duration, cut.rate);
    const picture = source.hasVideo ? `<video>${raster(source.width ?? width, source.height ?? height, cut.rate)}${source.still ? "<stillframe>TRUE</stillframe>" : ""}</video>` : "";
    const audio = hasSound(source) ? channels(source).map(count =>
      `<audio>${sound(source.audioRate ?? 48000)}<channelcount>${count}</channelcount></audio>`).join("") : "";
    return `<file id="${id}"><name>${xml(source.fileName)}</name><pathurl>${xml(source.url)}</pathurl>` +
      `${rateXml(cut.rate)}<duration>${total}</duration><timecode>${rateXml(tc?.rate ?? cut.rate)}` +
      `<frame>${tc?.frames ?? 0}</frame><displayformat>${tc?.dropFrame ? "DF" : "NDF"}</displayformat></timecode>` +
      `<media>${picture}${audio}</media></file>`;
  };

  for (const track of holdsInFootage(project, timeline, sources, freezes).tracks) {
    if (track.kind === "caption") continue;
    for (const lane of trackLayers(track.clips, false, track.kind === "audio")) {
      const visual = video.length, audible = audio.length;
      for (const clip of lane.sort((a, b) => a.timelineIn - b.timelineIn)) {
        if (clip.kind === "caption") continue;
        const source = clip.kind === "media" ? freezes.get(clip.id) ?? sources.get(clip.mediaId) : colorStills.get(clip.color);
        if (!source) continue;
        const media = clip.kind === "media" ? clip : undefined;
        const start = frames(clip.timelineIn, rate), end = frames(clipEnd(clip), rate);
        if (end <= start) continue;
        const sourceRate = source.rate ?? rate;
        const speed = media?.speed ?? 1;
        // A cut ending on the last available frame can round one past the end of the file.
        const length = source.still ? 0 : frames(source.duration / speed, sourceRate);
        const span = Math.min(length || Infinity, Math.max(1, frames((end - start) * rate.den / rate.num, sourceRate)));
        const requested = media && !source.still ? frames(media.sourceIn / speed, sourceRate) : 0;
        const from = length ? Math.min(requested, length - span) : requested;
        const cut: Cut = { source, clip: media, color: clip.kind === "color" ? clip : undefined,
          rate: sourceRate, start, end, from, to: from + span, group: [] };
        const add = (kind: Item["kind"], row: number, channel: number, stream?: Channel) => {
          const items = ((kind === "video" ? video : audio)[row] ??= []);
          const item = { cut, id: `clipitem-${next++}`, kind, track: row + 1, index: items.length + 1, channel, ...stream };
          items.push(item);
          cut.group.push(item);
        };
        if (track.kind === "video" && !track.hidden && source.hasVideo) {
          add("video", visual, 1);
          pictures.push(cut);
        }
        if (processed || !media || !plays(track, media) || !hasSound(source)) continue;
        const selected = media.audioTrack ?? assets.get(media.mediaId)?.audioTrack ?? 0;
        let channel = 1, row = audible, pair = 0;
        const counts = channels(source);
        for (const [index, count] of counts.entries()) {
          if (selected === "all" || index === Math.min(selected, counts.length - 1)) {
            const stereo = count === 2 ? ++pair : undefined;
            for (let c = 0; c < count && row - audible < PREMIERE_CHANNEL_LIMIT; c++) {
              add("audio", row++, channel + c, { pair: stereo, half: stereo && c, mono: count === 1 });
            }
          }
          channel += count;
        }
        if (track.kind === "audio") dialogue.push(cut);
      }
    }
  }
  if (processed) {
    // Keep the finished mix continuous, with edit points at the boundaries of the main picture.
    const main = video[0] ?? [];
    const byStart = new Map(main.map(item => [item.cut.start, item.cut]));
    const edges = [...new Set([0, frames(timelineDuration(timeline), rate),
      ...main.flatMap(item => [item.cut.start, item.cut.end])])].sort((a, b) => a - b);
    for (let i = 1; i < edges.length; i++) {
      const start = edges[i - 1]!, end = edges[i]!;
      const picture = byStart.get(start);
      const cut: Cut = { start, end, from: start, to: end, rate, source: processed,
        group: picture?.end === end ? picture.group : [] };
      const stereo = processed.audioChannels === 2;
      for (let c = 0; c < processed.audioChannels!; c++) {
        const row = audio[c] ??= [];
        const item: Item = { id: `clipitem-${next++}`, cut, kind: "audio", track: c + 1,
          channel: c + 1, index: row.length + 1, pair: stereo ? 1 : undefined, half: stereo ? c : undefined, mono: !stereo };
        row.push(item);
        cut.group.push(item);
      }
    }
  } else linkDialogue(pictures, dialogue, rate);

  function clipXml(item: Item, stereoTrack: boolean) {
    const cut = item.cut;
    const { clip, source, start, end, from, to } = cut;
    const duration = Math.max(to, frames(source.duration / (clip?.speed ?? 1), cut.rate));
    const speed = clip && !source.still && clip.speed !== 1 ? "<filter><effect><name>Time Remap</name><effectid>timeremap</effectid>" +
      `<effecttype>motion</effecttype><mediatype>${item.kind}</mediatype><parameter><parameterid>speed</parameterid>` +
      `<name>speed</name><value>${clip.speed * 100}</value></parameter></effect></filter>` : "";
    const fx = item.kind === "video" ? premiereMotion(clip ?? cut.color!, source, project.settings, from, cut.rate, to)
      : clip ? audioLevels(clip, cut) : "";
    const type = item.mono ? "mono" : stereoTrack ? "stereo" : undefined;
    return `<clipitem id="${item.id}"${type ? ` premiereChannelType="${type}"` : ""}><name>${xml(clip?.label || source.fileName)}</name><enabled>TRUE</enabled>` +
      `<duration>${duration}</duration>${rateXml(cut.rate)}<start>${start}</start><end>${end}</end><in>${from}</in><out>${to}</out>` +
      (source.still ? "<stillframe>TRUE</stillframe>" : "") + fileXml(cut) +
      (item.kind === "audio" ? `<sourcetrack><mediatype>audio</mediatype><trackindex>${item.channel}</trackindex></sourcetrack>` : "") +
      speed + fx + links(cut.group) + "</clipitem>";
  }
  // Premiere writes a stereo track as two, a channel each, marks both and the sequence, and reads the two as one. A mono
  // clip can sit on the first. Two tracks that hold halves of different pairs can't be one, so they stay as they are.
  const left = (row?: Item[]) => !!row?.some(item => item.half === 0) && !row.some(item => item.half === 1);
  const right = (row?: Item[]) => !!row?.length && row.every(item => item.half === 1);
  const stereoAt = (rows: Item[][], i: number) => left(rows[i]) && right(rows[i + 1]);
  const tracks = (rows: Item[][]) => rows.map((row, i) => {
    const half = stereoAt(rows, i) ? 0 : stereoAt(rows, i - 1) ? 1 : undefined;
    const clips = row.map(item => clipXml(item, half !== undefined)).join("\n");
    return half === undefined ? `<track>${clips}</track>` :
      `<track currentExplodedTrackIndex="${half}" totalExplodedTrackCount="2" premiereTrackType="Stereo">${clips}<outputchannelindex>${half + 1}</outputchannelindex></track>`;
  }).join("\n");
  const markers = timeline.markers.map(mark => `<marker><name>${xml(mark.text || "Marker")}</name>` +
    `<in>${frames(mark.time, rate)}</in><out>${mark.end === undefined ? -1 : frames(mark.end, rate)}</out></marker>`).join("");
  const exploded = audio.some((_, i) => stereoAt(audio, i));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="5"><sequence id="sequence-1"${exploded ? ' explodedTracks="true"' : ""}>` +
    `<name>${xml(project.name)} — ${xml(timeline.name)}</name><duration>${Math.max(1, frames(timelineDuration(timeline), rate))}</duration>${rateXml(rate)}` +
    `<media><video><format>${raster(width, height, rate)}</format>${tracks(video)}</video>` +
    `<audio><numOutputChannels>2</numOutputChannels><format>${sound(sampleRate)}</format>${tracks(audio)}</audio></media>${markers}</sequence></xmeml>\n`;
}
