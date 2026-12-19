/** Captions as picture layers for the GPU helper: the PNGs FFmpeg's graph lays over a section, in the same places and on the same frames. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project, Timeline, TimeRange } from "@scarlet/timeline";
import { captionCues } from "./captionCues.js";
import { renderChromeCaptions, resolveCaptionRenderer, type CaptionRendererMode, type PixelBox } from "./chromeCaptions.js";
import { fnum } from "./exec.js";
import type { FontOptions } from "./fonts.js";
import { FRAME_SLACK } from "./graphTransform.js";
import { overlayPixel, type NativeLayer } from "./nativePlan.js";

export interface CaptionDrawing extends FontOptions {
  chromePath?: string;
  captionRenderer?: CaptionRendererMode;
  tempDir?: string;
}

// FFmpeg's graph asks Chrome again after a failure here and has its own text after that. Leave a stalled Chrome to it sooner.
const CALL_MS = 20_000;

const layerAt = (file: string, box: PixelBox): NativeLayer => ({ path: file, time: 0, x: overlayPixel(box.x), y: overlayPixel(box.y),
  w: box.width, h: box.height, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false });

/** The helper reads each picture as its frame comes up. Close this once the last one is drawn. */
export class CaptionPictures {
  readonly warnings: string[] = [];
  private readonly folders: string[] = [];

  constructor(private readonly drawing: CaptionDrawing = {}) {}

  /** Why FFmpeg has to draw these: it blurs the video behind them, or writes them in its own text. */
  unsupported(timeline: Timeline, range: TimeRange, fps: number, sampleRate: number): string | undefined {
    for (const { style } of captionCues({ timeline, range, fps, sampleRate })) if ((style.backdropBlur ?? 0) > 0) return "caption blur";
    try { return resolveCaptionRenderer(this.drawing).renderer === "chrome" ? undefined : "caption text"; }
    catch { return "caption text"; }
  }

  /** The layers over each of `count` frames, in drawing order. */
  async layers(project: Project, timeline: Timeline, range: TimeRange,
    { width, height, count, singleFrame, signal }: { width: number; height: number; count: number; singleFrame: boolean; signal?: AbortSignal }) {
    const { settings } = project, { fps, sampleRate } = settings;
    const folder = await mkdtemp(join(this.drawing.tempDir ?? tmpdir(), "scarlet-captions-"));
    this.folders.push(folder);
    const drawn = await renderChromeCaptions({
      timeline, range, settings, width, height, fps, sampleRate, tmp: folder, fontOpts: this.drawing,
      chromePath: resolveCaptionRenderer(this.drawing).chromePath!, singleFrame, signal, callTimeoutMs: CALL_MS,
      warn: message => { if (!this.warnings.includes(message)) this.warnings.push(message); },
    });
    if (drawn.blurs.length) return;
    const frames = Array.from({ length: count }, (): NativeLayer[] => []);
    for (const { file, box, start, end } of drawn.overlays) {
      const layer = layerAt(file, box), from = Number(fnum(start - FRAME_SLACK)), to = Number(fnum(end - FRAME_SLACK));
      for (let i = Math.max(0, Math.ceil(from * fps)); i < count && i / fps <= to; i++) frames[i]!.push(layer);
    }
    for (const { box, pictures } of drawn.concatTracks) {
      let i = 0;
      for (const { file, frames: held } of pictures) {
        const layer = file && layerAt(file, box);
        for (const end = Math.min(count, i + held); i < end; i++) if (layer) frames[i]!.push(layer);
      }
    }
    return frames;
  }

  async close() {
    await Promise.all(this.folders.splice(0).map(folder => rm(folder, { recursive: true, force: true }).catch(() => undefined)));
  }
}
