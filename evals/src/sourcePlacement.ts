/** Compose only muted picture layers onto a new version of a frozen evaluation snapshot. */
import assert from "node:assert/strict";
import { clipEnd, contentHash, makeMediaClip, makeTrack, Project, Timeline, timelineDuration, Transform,
  type MediaAsset, type Track } from "../../packages/timeline/src/index.ts";
import type { Piece } from "./sourceAlignment.ts";
import type { SourcePlacement } from "./sourceLayout.ts";

export function sourcePanel(width: number, height: number) {
  return { x: width / 3 - width * 0.63 / 2, y: height * 0.04, width: width * 0.63,
    height: height * 0.92, gap: height * 21 / 1080 };
}

interface Run extends SourcePlacement { fragments: number[] }
function staticRuns(pieces: Piece[]): Run[] {
  const runs: Run[] = [];
  for (const [i, { file, parentFile, companionFile, fullFrame, start, end, mediaId, top, bottom }] of pieces.entries()) {
    const last = runs.at(-1);
    if (last && last.fullFrame === fullFrame && last.file === file && last.parentFile === parentFile && last.companionFile === companionFile && last.mediaId === mediaId &&
        Math.abs(last.end - start) < 1e-6 && JSON.stringify([last.top, last.bottom]) === JSON.stringify([top, bottom])) {
      last.end = end;
      last.fragments.push(i);
    } else runs.push({ file, parentFile, companionFile, ...(fullFrame && { fullFrame }), start, end, mediaId, top, bottom, fragments: [i] });
  }
  return runs;
}

export function composeSources(base: Project, original: Timeline, pieces: Piece[],
  images: ReadonlyMap<string, MediaAsset>, crops: ReadonlyMap<Piece, Transform>,
  mattes: ReadonlyMap<string, string> = new Map()) {
  const project = structuredClone(base), timeline = structuredClone(original);
  const { width, height } = project.settings;
  const beforeSeconds = timelineDuration(original);
  assert(project.id === original.projectId && beforeSeconds > 0 && (!project.head || project.head === original.version),
    "Expected the matching frozen edit");
  const layers = ["Background", "Post", "Reply", "Presenter"].map((name, i) => ({
    ...makeTrack("video", "Source | " + name, "trk_sources_" + i), muted: true,
  })) as [Track, Track, Track, Track];
  const [bed, card, reply, presenter] = layers;
  const used = new Set<string>();
  function imageClip(track: Track, i: number, file: string, box: SourcePlacement["top"], start: number, end: number, fullFrame = false) {
    const image = images.get(file);
    assert(image?.kind === "image" && image.width && image.height && image.hasAudio === false, "Missing still " + file);
    const [x, y, right, bottom] = box, w = right - x, h = bottom - y;
    assert(x >= 0 && y >= 0 && right <= (fullFrame ? width : width * 2 / 3) && bottom <= height &&
      Math.abs(w / h - image.width / image.height) < 1e-6, "Source outside panel or distorted");
    used.add(file);
    const scale = (w / image.width) / Math.min(width / image.width, height / image.height);
    track.clips.push(makeMediaClip(image.id, 0, end - start, start, { id: "sourced_" + track.id + "_" + i, volume: 0,
      transform: Transform.parse({ x: (x + w / 2) / width - 0.5, y: (y + h / 2) / height - 0.5, scale }) }));
  }
  for (const [i, piece] of pieces.entries()) {
    const { clip, track, start, end, sourceStart, sourceEnd } = piece;
    if (piece.fullFrame) continue;
    const crop = crops.get(piece);
    assert(crop && start >= 0 && end <= beforeSeconds + 1e-6, "Invalid presenter range");
    const camera = makeMediaClip(clip.mediaId, sourceStart, sourceEnd, start, {
      id: "sourced_presenter_" + i, volume: 0, speed: clip.speed,
      speedKeyframes: clip.speedKeyframes?.map(k => ({ ...k, time: k.time + clip.timelineIn - start })),
      transform: { ...crop, flipX: clip.transform?.flipX, flipY: clip.transform?.flipY },
      effects: structuredClone([...(clip.effects ?? []), ...(track.effects ?? [])]),
    });
    assert(Math.abs(clipEnd(camera) - end) < 1e-5, "Presenter speed changed");
    presenter.clips.push(camera);
  }
  const runs = staticRuns(pieces);
  for (const [i, { start, end, file, parentFile, companionFile, fullFrame, top, bottom }] of runs.entries()) {
    bed.clips.push({ id: "sourced_bed_" + i, kind: "color", timelineIn: start, timelineOut: end,
      color: mattes.get(file) ?? "#101012", enabled: true, opacity: 1 });
    assert(!fullFrame || (!parentFile && !companionFile), "A thread needs its presenter panel");
    imageClip(card, i, parentFile ?? file, top, start, end, fullFrame);
    if (parentFile || companionFile) {
      assert(!(parentFile && companionFile) && bottom && top[3] < bottom[1], "Invalid second post panel");
      imageClip(reply, i, companionFile ?? file, bottom, start, end);
    }
  }
  if (runs.length) {
    project.media.push(...Array.from(used, file => images.get(file)!));
    timeline.tracks.push(...layers.filter(t => t.clips.length));
    timeline.parent = original.version;
    timeline.version = contentHash(timeline, ["version", "parent", "createdAt"]).slice(0, 16);
    project.head = timeline.version;
  }
  const checked = Timeline.parse(timeline);
  Project.parse(project);
  const afterSeconds = timelineDuration(checked);
  assert(Math.abs(beforeSeconds - afterSeconds) < 1e-6, "Duration changed");
  assert.deepEqual(timeline.tracks.slice(0, original.tracks.length), original.tracks);
  assert.deepEqual(timeline.markers, original.markers);
  assert.deepEqual(timeline.audioEffects, original.audioEffects);
  assert(checked.tracks.slice(original.tracks.length).every(t =>
    t.kind === "video" && t.muted && t.clips.every(c => c.kind !== "media" || c.volume === 0)), "Overlay added audio");
  const unique = (ids: string[]) => new Set(ids).size === ids.length;
  assert(unique(checked.tracks.map(t => t.id)) && unique(checked.tracks.flatMap(t => t.clips.map(c => c.id))) &&
    unique(project.media.map(m => m.id)), "Conflicting source IDs");
  const placements = runs.map(({ mediaId, ...run }) => {
    const sourcePieces = run.fragments.map(i => {
      const { start, end, sourceStart, sourceEnd, speechSourceStart, speechSourceEnd, dialogueClipId, sync, clip } = pieces[i]!;
      return { start, end, sourceStart, sourceEnd, speechSourceStart, speechSourceEnd, dialogueClipId, sync, cameraClipId: clip.id };
    });
    return { ...run, cameraMediaId: mediaId, mediaId: images.get(run.file)!.id,
      parentMediaId: run.parentFile && images.get(run.parentFile)!.id,
      companionMediaId: run.companionFile && images.get(run.companionFile)!.id, sourcePieces };
  });
  return { project, timeline, used, placements, beforeSeconds, afterSeconds };
}

/** Median of each channel on the actual one-pixel perimeter, counting corners once. */
export function edgeMatte(rgb: Uint8Array, width: number, height: number) {
  assert(width > 0 && height > 0 && rgb.length === width * height * 3);
  const edge: number[] = [];
  for (let x = 0; x < width; x++) {
    edge.push(x * 3);
    if (height > 1) edge.push(((height - 1) * width + x) * 3);
  }
  for (let y = 1; y < height - 1; y++) {
    edge.push(y * width * 3);
    if (width > 1) edge.push(((y + 1) * width - 1) * 3);
  }
  return "#" + [0, 1, 2].map(channel => {
    const values = edge.map(i => rgb[i + channel]!).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    const value = Math.round((values[mid]! + values[Math.floor((values.length - 1) / 2)]!) / 2);
    return value.toString(16).padStart(2, "0");
  }).join("");
}
