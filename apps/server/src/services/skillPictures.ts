import { join } from "node:path";
import { z } from "zod/v3";
import { LOCAL_MEDIA_INPUT, probeMedia, renderTimelineFrameFFmpeg, resolveFfmpeg, runCapture } from "@scarlet/render";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, Transform } from "@scarlet/timeline";

// The trial has no project id, media path or access to the working edit. Each row is a
// prepared two-second silent clip. A case names its own required areas in source coordinates.
const unit = z.number().min(0).max(1);
const Rect = z.tuple([unit, unit, unit, unit]).refine(([l,t,r,b]) => r > l && b > t);
type Rect = z.infer<typeof Rect>;
const Label = z.string().trim().min(1).max(120);
const Layer = z.object({
  file: z.string().regex(/^[a-z0-9_-]{1,80}\.mp4$/i),
  minAspect: z.object({ ratio: z.number().finite().positive(), label: Label }).strict().optional(),
  visible: z.array(z.object({
    label: Label,
    area: Rect,
    minWidth: unit.optional(),
  }).strict()).min(1).max(12),
}).strict();
export const PictureCase = z.object({
  request: z.string().trim().min(1).max(1500),
  layers: z.array(Layer).min(1).max(2),
}).strict();
type PictureCase = z.infer<typeof PictureCase>;

const Placement = z.object({ crop: Rect, box: Rect }).strict();
export const Decisions = z.array(z.array(Placement).min(1).max(2)).min(1).max(4);
type Placement = z.infer<typeof Placement>;
const width = 960, height = 540, fps = 12;
const samples = [0, 12, 23];
const rowWidth = 480, rowHeight = 270;
const raw = ["-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"];

async function pixels(args: string[], signal: AbortSignal, maxStdout: number, stdin?: Buffer) {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-threads", "2", ...args],
    { signal, maxStdout, stdin });
  if (!stdout.length) throw new Error("Empty picture");
  return stdout;
}

export async function samplePictures(folder: string, cases: PictureCase[], signal: AbortSignal) {
  const rows: Buffer[] = [];
  for (const { file } of cases.flatMap(c => c.layers)) {
    const path = join(folder, file);
    const info = await probeMedia(path, { signal });
    if (info.width !== width || info.height !== height || info.fps !== fps || info.hasAudio || Math.abs(info.duration - 2) > 0.01) {
      throw new Error("Expected a two-second silent 960×540 clip at 12 fps.");
    }
    const length = rowWidth * rowHeight * 3 * samples.length;
    const row = await pixels([...LOCAL_MEDIA_INPUT, "-i", path, "-vf",
      "select=" + samples.map(n => "eq(n\\," + n + ")").join("+") + ",scale=480:270",
      "-fps_mode", "passthrough", "-frames:v", String(samples.length), ...raw], signal, length);
    if (row.length !== length) throw new Error("Missing sample frame");
    rows.push(row);
  }
  const jpeg = await pixels(["-f", "rawvideo", "-s", "480x270", "-pix_fmt", "rgb24", "-i", "pipe:0",
    "-vf", "tile=3x" + rows.length, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1"],
    signal, 4_000_000, Buffer.concat(rows));
  return { rows, jpeg };
}

// Fit the requested source crop inside its destination, exactly as the timeline does.
function place({ crop: [l,t,r,b], box: [x,y,u,v] }: Placement) {
  const fit = Math.min((u-x)/(r-l), (v-y)/(b-t));
  const project = ([a,c,d,e]: Rect): Rect => [
    (x+u)/2 + (a-(l+r)/2)*fit, (y+v)/2 + (c-(t+b)/2)*fit,
    (x+u)/2 + (d-(l+r)/2)*fit, (y+v)/2 + (e-(t+b)/2)*fit,
  ];
  const transform = Transform.parse({ cropLeft: l, cropTop: t, cropRight: 1-r, cropBottom: 1-b,
    x: (x+u-1)/2, y: (y+v-1)/2, scale: Math.max(r-l,b-t)*fit });
  return { project, transform, shown: project([l,t,r,b]) };
}

function covers([l,t,r,b]: Rect, [x,y,u,v]: Rect) {
  return l <= x && t <= y && r >= u && b >= v;
}
function overlaps([l,t,r,b]: Rect, [x,y,u,v]: Rect) {
  return l < u && t < v && r > x && b > y;
}

// Verify the pixels too. Compare average colours in corresponding tiles, allowing
// for resampling, chroma subsampling and integer rounding in the renderer.
function patch(frame: Buffer, w: number, h: number, [l,t,r,b]: Rect) {
  const values: number[] = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 6; i++) {
    const sums = [0, 0, 0];
    for (let a = 0; a < 8; a++) for (let k = 0; k < 8; k++) {
      const x = Math.floor(w * (l + (r-l)*(i+(a+0.5)/8)/6));
      const y = Math.floor(h * (t + (b-t)*(j+(k+0.5)/8)/4));
      for (let c = 0; c < 3; c++) sums[c] = sums[c]! + frame[(y*w+x)*3+c]!;
    }
    values.push(...sums.map(sum => sum / 64));
  }
  return values;
}

export async function checkPictures(folder: string, cases: PictureCase[], rows: Buffer[], choices: z.infer<typeof Decisions>,
  signal: AbortSignal, onFrame?: (caseIndex: number, sample: number, jpeg: Buffer) => void) {
  if (choices.length !== cases.length) throw new Error("Missing trial");
  const failures = new Set<string>();
  let row = 0;
  for (const [i, trial] of cases.entries()) {
    const layers = choices[i]!;
    if (layers.length !== trial.layers.length) throw new Error("Missing layer");
    const project = createProject("Picture check", { width, height, fps });
    const timeline = emptyTimeline(project.id);
    const placed = layers.map(place);
    timeline.tracks = trial.layers.map(({ file }, j) => {
      // The picture fits inside the requested box. Measure the actual visible
      // layer in canvas pixels, since a wide box can still hold a tall crop.
      const limit = trial.layers[j]!.minAspect;
      const [left, top, right, bottom] = placed[j]!.shown;
      if (limit && (right - left) * width + 1e-8 < limit.ratio * (bottom - top) * height) {
        failures.add(limit.label);
      }
      const id = "source" + j;
      project.media.push({ id, kind: "video", path: file, name: id, width, height, fps, duration: 2, hasAudio: false });
      const track = makeTrack("video", id);
      track.clips.push(makeMediaClip(id, 0, 2, 0, { transform: placed[j]!.transform }));
      return track;
    });
    for (const [index, sample] of samples.entries()) {
      const range = { start: sample/fps, end: (sample+1)/fps };
      const jpeg = await renderTimelineFrameFFmpeg(project, timeline, range, folder, signal, width);
      onFrame?.(i, sample, jpeg);
      const output = await pixels(["-f", "mjpeg", "-i", "pipe:0", "-frames:v", "1", ...raw], signal, width*height*3, jpeg);
      if (output.length !== width*height*3) throw new Error("Incomplete rendered frame");
      for (const [j, layer] of trial.layers.entries()) {
        const source = rows[row+j]!.subarray(index*rowWidth*rowHeight*3);
        for (const { area, label, minWidth } of layer.visible) {
          const target = placed[j]!.project(area);
          if (!covers(layers[j]!.crop, area) || target[2]-target[0] < (minWidth ?? 0) ||
              placed.slice(j+1).some(p => overlaps(p.shown, target))) {
            failures.add(label);
            continue;
          }
          const expected = patch(source, rowWidth, rowHeight, area);
          const actual = patch(output, width, height, target);
          const error = actual.reduce((sum, v, k) => sum + Math.abs(v - expected[k]!), 0) / actual.length;
          if (!(error <= 18)) failures.add(label);
        }
      }
    }
    row += layers.length;
  }
  return [...failures];
}
