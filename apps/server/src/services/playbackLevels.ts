import { hasLoudnessEffects, isAudibleClip, isLoudnessEffect, loudnessReady, resolveLoudness } from "@scarlet/render";
import { stableStringify, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { cacheInputs } from "../render/scarletRender.js";
import { errorMessage, rememberLast } from "../util.js";
import { editorFirst } from "./editorFirst.js";

const mixKey = (id: string, version: string, settings: Project["settings"]) => stableStringify([id, version, settings]);

/** Readiness spans the whole stream, but only recordings feeding a loudness measurement
 * need their file stamps checked. A silent picture on another drive can stay asleep. */
function measuredSources(project: Project, timeline: Timeline) {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const master = timeline.audioEffects?.some(isLoudnessEffect);
  const used = new Set<string>();
  for (const track of timeline.tracks) {
    if (track.kind === "caption" || track.muted) continue;
    const wholeTrack = master || track.effects?.some(isLoudnessEffect);
    for (const clip of track.clips) {
      if (isAudibleClip(clip, media) && (wholeTrack || clip.effects.some(isLoudnessEffect))) used.add(clip.mediaId);
    }
  }
  return used;
}

/** A stream appends independently rendered fragments. Keep one gain until it closes, even if
 * the measurement finishes between fragments. A new stream checks the shared disk cache again. */
export class PlaybackLevels {
  private readonly streams = new Map<string, Promise<boolean>>();
  private readonly waiting = new Map<string, { ready: boolean; signal: AbortSignal; run(): Promise<void> }>();
  private active?: string;

  constructor(private readonly ctx: Ctx) {}

  temporary(header: Pick<Project, "id" | "settings">, timeline: Timeline, stream?: string): Promise<boolean> {
    if (!hasLoudnessEffects(timeline)) return Promise.resolve(false);
    const key = mixKey(header.id, timeline.version, header.settings);
    if (!stream) return this.check(header, timeline, key);
    const id = JSON.stringify([key, stream]);
    const previous = this.streams.get(id);
    if (previous) return rememberLast(this.streams, id, previous, 128);
    const choice = this.check(header, timeline, key).catch(error => {
      this.streams.delete(id);
      throw error;
    });
    return rememberLast(this.streams, id, choice, 128);
  }

  private async check(header: Pick<Project, "id" | "settings">, timeline: Timeline, key: string) {
    const { ctx } = this;
    const current = ctx.repos.projects.get(header.id);
    if (!current) return false;
    const mediaRoot = ctx.paths.media(header.id);
    const dir = ctx.paths.segments(header.id);
    const project = await cacheInputs({ ...current, settings: header.settings }, mediaRoot, measuredSources(current, timeline));
    if (await loudnessReady(project, timeline, dir)) return false;

    // Only one background mix at a time. Keep recent review versions, independent of the
    // lifetime of a single seek, and stop on pause, trash or shutdown.
    const signal = AbortSignal.any([ctx.shutdown, ctx.mediaSignal(header.id)]);
    const pending = this.waiting.get(key);
    if (!signal.aborted && this.active !== key && (!pending || pending.signal.aborted)) {
      const run = async () => {
        if (signal.aborted) return;
        try {
          await ctx.track(editorFirst.run(() => true, () =>
            resolveLoudness(project, timeline, dir, { mediaRoot, lutRoots: ctx.paths.lutRoots, signal })), header.id);
        } catch (error) {
          if (!signal.aborted) ctx.log(`[render] background loudness failed: ${errorMessage(error)}`);
        }
      };
      rememberLast(this.waiting, key, { ready: false, signal, run }, 8);
    }
    return true;
  }

  /** Give the first playable file the disk and decoders to itself. A seek abandoned
   * before even one section arrived needn't start a whole-program mix. */
  playable(projectId: string, version: string, settings: Project["settings"]) {
    const pending = this.waiting.get(mixKey(projectId, version, settings));
    if (!pending) return;
    pending.ready = true;
    this.start();
  }

  private start() {
    if (this.active) return;
    const next = [...this.waiting].find(([, job]) => job.ready);
    if (!next) return;
    const [key, job] = next;
    this.waiting.delete(key);
    this.active = key;
    void job.run().finally(() => {
      this.active = undefined;
      this.start();
    });
  }
}
