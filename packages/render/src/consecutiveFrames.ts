/** Several pictures in a row of an edit, drawn from one read of their recording. */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { clipEnd, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import { FFMPEG_BASE_ARGS, hardwarePictureTimeout, LOCAL_MEDIA_INPUT, resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { frameOptions, JPEG_COLOR, type TimelineFrameInputs } from "./frame.js";
import { buildFilterGraph, type FilterGraph, type GraphOptions } from "./graph.js";
import { parseRate, probeMedia } from "./probe.js";
import { withTempDir } from "./segmentUtils.js";

/** Two pictures are no quicker together, and one read holds its turn for at most a page of them. */
const FEWEST = 3, MOST = 12;
/** The furthest one read goes on through a recording, as a sped-up clip's pictures lie apart. */
const LONGEST_READ = 2;
const EDGE = 0.001;
/** Tried against pictures drawn one by one. Every picture of the last is a key picture, so where a read begins doesn't matter. */
const CODECS = new Set(["h264", "hevc", "prores"]);

/** The recording a frame shows, if it shows a moving one and nothing else. */
function onlyClip(project: Project, timeline: Timeline, { start, end }: TimeRange): string | undefined {
  const shown = timeline.tracks.filter(track => track.kind !== "audio" && !track.hidden).flatMap(track =>
    track.clips.filter(clip => clip.enabled !== false && clip.timelineIn < end - EDGE && clipEnd(clip) > start + EDGE));
  const [clip] = shown;
  if (shown.length !== 1 || clip?.kind !== "media" || clip.reverse || clip.freezeFrame || clip.speedKeyframes?.length) return;
  return project.media.find(media => media.id === clip.mediaId)?.kind === "video" ? clip.id : undefined;
}

/**
 * Which of the asked frames could share a read: three or more in a row, all of one recording and nothing else. Each is
 * the first and the last of them, by index. Nothing is opened to tell, so asking costs a page that has none no time.
 */
export function consecutiveFrameRuns(project: Project, timeline: Timeline, ranges: TimeRange[]): Array<[first: number, last: number]> {
  const { fps } = project.settings, runs: Array<[number, number]> = [];
  let first = 0, clip: string | undefined;
  ranges.forEach((range, i) => {
    const shown = onlyClip(project, timeline, range);
    const follows = i > first && shown !== undefined && shown === clip && i - first < MOST &&
      Math.round(range.start * fps) === Math.round(ranges[i - 1]!.start * fps) + 1;
    if (!follows) { first = i; clip = shown; }
    else if (i - first + 1 === FEWEST) runs.push([first, i]);
    else if (i - first + 1 > FEWEST) runs.at(-1)![1] = i;
  });
  return runs;
}

/** An input's arguments without where it is read from, and that moment. */
function readFrom({ inputArgs }: FilterGraph) {
  const at = inputArgs.indexOf("-ss"), rest = [...inputArgs];
  const from = at < 0 ? 0 : Number(rest.splice(at, 2)[1]);
  const length = inputArgs[inputArgs.indexOf("-t") + 1]!;
  return { from, length, rest: rest.join("\0") };
}

/**
 * For each moment, the key picture that a seek to it begins at, as its second, or undefined where that isn't certain. A
 * recording can store a key picture ahead of some shown before it. A seek to one of those can land on either side of it,
 * and FFmpeg then draws another picture than a read from further back does, or one it can't finish (2026-12-25).
 */
async function keysBefore(file: string, moments: number[], signal?: AbortSignal): Promise<Array<number | undefined>> {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", ...LOCAL_MEDIA_INPUT, "-select_streams", "v:0", "-read_intervals",
    `${moments[0]!.toFixed(6)}%${(moments.at(-1)! + 0.5).toFixed(6)}`, "-show_entries", "packet=pts_time,dts_time,flags", "-of", "csv=p=0", file], { signal });
  const keys = stdout.toString("utf8").split("\n").filter(line => /,K/.test(line)).map(line => line.split(",").slice(0, 2).map(Number) as [shown: number, stored: number]);
  if (!keys.length || keys.flat().some(Number.isNaN)) return moments.map(() => undefined);
  return moments.map(moment => {
    const near = keys.filter(([shown, stored]) => Math.min(shown, stored) <= moment + EDGE).sort((a, b) => a[0] - b[0]);
    const last = near.at(-1);
    return last && Math.max(...last) <= moment + EDGE ? last[0] : undefined;
  });
}

interface Frame { graph: FilterGraph; from: number; length: string; index: number }

/** Draw frames that begin at the same key picture from one read, each with its own graph and encoder. */
async function drawTogether(frames: Frame[], signal?: AbortSignal): Promise<Buffer[] | undefined> {
  const { graph: { inputArgs }, from: start, length } = frames[0]!;
  const input = [...inputArgs];
  input[input.indexOf("-t") + 1] = (frames.at(-1)!.from - start + Number(length)).toFixed(6);
  const paths = frames.map(({ graph }) => join(dirname(graph.scriptPath), "picture.jpg"));
  await Promise.all(frames.map(({ graph, from }) => writeFile(graph.scriptPath, graph.graph.replace("[0:v]",
    () => `[0:v]trim=start=${(from - start).toFixed(6)}:duration=${length},`))));
  const { stderr } = await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...input, ...frames.flatMap(({ graph }) => graph.filterArgs),
    ...frames.flatMap(({ graph }, i) => ["-map", graph.videoLabel, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "4", "-f", "image2", "-update", "1", paths[i]!]),
  ], { signal, hardwareTimeoutMs: hardwarePictureTimeout() });
  if (stderr.trim()) return;
  const pictures = await Promise.all(paths.map(path => readFile(path, { signal })));
  return pictures.every(picture => picture.length) ? pictures : undefined;
}

/**
 * The frames that `renderTimelineFrameFFmpeg` draws for `ranges`, byte for byte, each with nothing in its place where that
 * isn't certain. Each keeps the whole graph it is drawn with by itself, its encoder too. Only the read is shared, by
 * those whose own would begin at the same key picture: the graph's input is cut to the moment that its own seek asks for.
 * What can't be shown to be that simple (more than one input, a recording in another codec or without a steady clock, a
 * file that decodes with a complaint) is left to the caller, who draws each picture by itself.
 */
export async function renderConsecutiveFramesFFmpeg(project: Project, timeline: Timeline, ranges: TimeRange[], mediaRoot: string,
  signal?: AbortSignal, maxDimension = 160, inputs?: Omit<TimelineFrameInputs, "format">): Promise<Array<Buffer | undefined>> {
  signal?.throwIfAborted();
  if (ranges.length < FEWEST || ranges.length > MOST) return ranges.map(() => undefined);
  // One folder holds all of theirs and is removed once: among the 22,000 in a Mac's temporary folder, making one took 0.1 s (2026-12-25).
  return withTempDir(undefined, "scarlet-frames-", tempDir =>
    drawFrames(project, timeline, ranges, { ...frameOptions(project, mediaRoot, signal, maxDimension, inputs), tempDir }));
}

async function drawFrames(project: Project, timeline: Timeline, ranges: TimeRange[], options: GraphOptions): Promise<Array<Buffer | undefined>> {
  const { signal } = options, drawn = ranges.map((): Buffer | undefined => undefined);
  const graphs: FilterGraph[] = [], frames: Frame[] = [];
  try {
    let same: string | undefined, tick = 0;
    for (const [index, range] of ranges.entries()) {
      const graph = await buildFilterGraph(project, timeline, range, { ...options, pictureFilter: JPEG_COLOR, singleFrameIndex: index });
      graphs.push(graph);
      signal?.throwIfAborted();
      // The one read is the layer's, which counts from the first picture it is given, and nothing else reads it.
      if (graph.inputs.length !== 1 || graph.graph.split("[0:").length !== 2 ||
        !/\[0:v\]trim=duration=[\d.]+,setpts=\(PTS-STARTPTS\)/.test(graph.graph)) return drawn;
      const { from, length, rest } = readFrom(graph);
      if (rest !== (same ??= rest) || from < (frames.at(-1)?.from ?? 0) || from - (frames[0]?.from ?? from) > LONGEST_READ) return drawn;
      if (!tick) {
        const probe = await probeMedia(graph.inputs[0]!, { signal });
        if (!CODECS.has(probe.videoCodec ?? "") || !probe.previewClock || probe.videoStartPts !== 0 || probe.videoStart !== 0) return drawn;
        tick = parseRate(probe.videoTimeBase);
      }
      // A moment between two ticks of the file's clock is rounded once by a seek and otherwise by a cut after another seek.
      if (!tick || Math.abs(from / tick - Math.round(from / tick)) > 0.1) return drawn;
      frames.push({ graph, from, length, index });
    }
    const file = graphs[0]!.inputs[0]!, everyKey = (await probeMedia(file, { signal })).videoCodec === "prores";
    const keys = everyKey ? frames.map(() => 0) : await keysBefore(file, frames.map(frame => frame.from), signal);
    for (const key of new Set(keys)) {
      const together = key === undefined ? [] : frames.filter((_, i) => keys[i] === key);
      if (together.length < FEWEST) continue;
      const pictures = await drawTogether(together, signal);
      pictures?.forEach((picture, i) => { drawn[together[i]!.index] = picture; });
    }
  } catch {
    // Those that are drawn by now are whole.
    signal?.throwIfAborted();
  }
  return drawn;
}
