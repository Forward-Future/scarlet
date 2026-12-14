/**
 * RenderAdapter backed by @scarlet/render (the full ffmpeg filter-graph
 * renderer: transforms, keyframes, fades, captions, colour clips, effects,
 * content-addressed segment cache). The fallback in adapter.ts stays as a
 * minimal reference implementation and for tests that stub rendering.
 */
import { previewPictures, previewSound } from "../services/previewPictures.js";
import { copyFile, stat } from "node:fs/promises";
import * as R from "@scarlet/render";
import { originalPlaybackType } from "../files.js";
import { clipRange, rangesOverlap, sha256, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import type { ProbeResult, RenderAdapter, RenderOptions, WaveformCache, WaveformData } from "./adapter.js";

/** Where the renderer's own diagnostic lines go: the engine sets it to its log at startup. */
export const renderLog = R.renderLog;

function hwaccel(opts: RenderOptions): R.HwAccel {
  const h = (opts as { hwaccel?: string }).hwaccel;
  return h === "none" || h === "nvenc" || h === "qsv" || h === "amf" || h === "videotoolbox" ? h : "auto";
}

function rangeSources(timeline: Timeline, range?: TimeRange): Set<string> {
  // A transition shows its incoming and outgoing sources up to half its length outside their clips’ own spans
  // (planTransitions). Widening the range by the longest half keeps every source it can show, without planning twice.
  let reach = 0;
  if (range) for (const track of timeline.tracks) for (const clip of track.clips) {
    if (clip.kind === "media" && clip.transitionIn) reach = Math.max(reach, clip.transitionIn.duration / 2);
  }
  const window = range && { start: range.start - reach, end: range.end + reach };
  const used = new Set<string>();
  for (const track of timeline.tracks) for (const clip of track.clips) {
    if (clip.kind === "media" && clip.enabled !== false && (!window || rangesOverlap(clipRange(clip), window))) used.add(clip.mediaId);
  }
  return used;
}

/** Verify only the files this job reads. Keep the other catalog entries for segment planning and
 * identifying sources without sound. A stored hash identifies the bytes only while its stamp matches. */
export async function cacheInputs(project: Project, root: string, used: ReadonlySet<string>): Promise<Project> {
  const media = await Promise.all(project.media.map(async asset => {
    if (!used.has(asset.id)) return asset;
    const file = R.mediaFilePath(root, asset);
    const stats = await stat(file).catch(() => undefined);
    const graphic = asset.kind === "graphic" && R.packedGraphicPath(root, asset);
    const identity = graphic ? R.graphicFileStamp(file, asset, stats) : undefined;
    const info = identity ?? stats;
    const recorded = asset.fingerprintStamp;
    const verified = !identity?.localArchiveKey && info && asset.hash && recorded?.size === info.size &&
      recorded.mtimeMs === info.mtimeMs && recorded.ctimeMs === info.ctimeMs;
    const local = verified ? undefined : sha256(identity?.localArchiveKey ??
      JSON.stringify(["file-stamp", file, asset.hash, info?.size, info?.ctimeMs, info?.mtimeMs]));
    if (graphic) return R.graphicRenderInput(asset, stats?.isFile() ? file : undefined, local);
    return verified ? asset : { ...asset, hash: local };
  }));
  return { ...project, media };
}

export const scarletRenderAdapter: RenderAdapter = {
  async probeMedia(path: string, signal?: AbortSignal): Promise<ProbeResult> {
    // A failure is the caller's to log: each one that carries on without the facts says so with its media and consequence.
    const probe = await R.probeMedia(path, { signal });
    const fields = R.probeToAssetFields(probe);
    const kind = R.detectMediaKind(probe, path);
    return {
      duration: fields.duration ?? 0,
      previewClock: probe.previewClock,
      fps: fields.fps,
      width: fields.width,
      height: fields.height,
      hasAudio: probe.hasAudio,
      ...(fields.audioStreams ? { audioStreams: fields.audioStreams } : {}),
      hasAlpha: probe.hasAlpha,
      color: fields.color,
      kind,
      originalPlaybackType: originalPlaybackType(path, kind, probe.videoCodec, probe.audioCodec),
      formatName: probe.formatName,
      formatFields: R.mediaFormatFields(probe),
    };
  },

  hashFile: R.hashFile,

  extractWaveformFull(path, duration, pointsPerSecond, onProgress, signal, audio) {
    return R.extractWaveformFull(path, duration, pointsPerSecond, {
      onProgress,
      signal,
      audioTrack: audio?.audioTrack,
      audioStreamCount: audio?.audioStreamCount,
    });
  },

  waveformFromCache(cache: WaveformCache, from: number, to: number, points: number): WaveformData {
    const wf = R.waveformFromCache(cache, from, to, points);
    return { peaks: wf.peaks, rms: cache.rms ? wf.rms : undefined };
  },

  extractFrame(path, t, opts) {
    // A frame that fails altogether is logged by its route (frame_fallback, or the request's failure).
    return R.extractFrame(path, t, {
      ...opts,
      onFallback: reason => R.logRender(() => `[media] frame: ${R.logReason(reason, 300)}`, `frame-fallback:${reason.slice(0, 40)}`),
    });
  },

  async makeProxy(input, output, opts) {
    const started = Date.now();
    const result = await R.makeProxy(input, output, { ...opts, hwaccel: hwaccel(opts as RenderOptions) });
    // A scrub window is a few seconds of work, made as the editor scrubs: only what it fell back from is kept.
    for (const warning of result.warnings) R.logRender(`[media] proxy: ${R.logReason(warning, 300)}`, `proxy-warning:${warning}`);
    if (!opts.range) {
      R.logRender(`[media] proxy encoded with ${result.encoder ?? "libx264"} in ${R.logElapsed(Date.now() - started)}: ` +
        `${result.duration.toFixed(1)} s, ${result.hasVideo ? (opts.height ? `${opts.height}p` : "default height") : "sound only"}${result.warnings.length ? `, ${result.warnings.length} fallbacks` : ""}`);
    }
  },

  async hardwareProxies(accel) {
    return (await R.resolveVideoEncoder(hwaccel({ hwaccel: accel } as RenderOptions))) !== "libx264";
  },

  async renderRange(project: Project, timeline: Timeline, range: TimeRange, outputPath: string, opts: RenderOptions) {
    const resolved = opts.loudnessCacheDir && R.hasLoudnessEffects(timeline)
      ? await R.resolveLoudness(await cacheInputs(project, opts.mediaRoot, rangeSources(timeline)), timeline, opts.loudnessCacheDir, {
          temporaryLevels: opts.temporaryLevels,
          mediaRoot: opts.mediaRoot,
          lutRoots: opts.lutRoots,
          signal: opts.signal,
        })
      : timeline;
    if (opts.audioOnly) {
      try {
        const { warnings } = await R.renderRangeAudio(project, resolved, range, outputPath, {
          mediaRoot: opts.mediaRoot, signal: opts.signal, onProgress: opts.onProgress,
        });
        for (const warning of warnings) opts.onWarning?.(warning);
        return;
      } catch (error) {
        if (opts.signal?.aborted) throw error;
        opts.onWarning?.("Could not render just the sound. Trying the video preview.");
      }
    }
    const { warnings, captionFallback } = await R.renderRange(project, resolved, range, outputPath, {
      pictureSource: opts.quality === "preview" ? opts.pictureSource ?? previewPictures(opts.mediaRoot) : undefined,
      mediaRoot: opts.mediaRoot,
      lutRoots: opts.lutRoots,
      quality: opts.quality,
      height: opts.height,
      fontDirs: opts.fontDirs,
      chromePath: opts.chromePath,
      captionRenderer: opts.captionRenderer,
      hwaccel: hwaccel(opts),
      onProgress: opts.onProgress,
      signal: opts.signal,
    });
    if (captionFallback) opts.onCaptionFallback?.();
    for (const warning of warnings) opts.onWarning?.(warning);
  },

  async renderPlaybackSegment(project, timeline, range, cacheDir, output, opts) {
    // The playback window includes footage outside the range when a transition needs its handles.
    const inputs = await cacheInputs(project, opts.mediaRoot, rangeSources(timeline));
    // A renderer that reports nothing for a playback section resolves with nothing.
    const result = await R.renderPlaybackSegment(inputs, timeline, range, cacheDir, output, {
      ...opts, pictureSource: opts.pictureSource ?? previewPictures(opts.mediaRoot), previewSound: previewSound(opts.mediaRoot),
    });
    for (const warning of result?.warnings ?? []) (opts as RenderOptions).onWarning?.(warning);
    return result;
  },

  async renderFullCached(project, timeline, cacheDir, outputPath, opts) {
    // A partial export can still measure sound outside its picture range.
    const wholeMix = R.hasLoudnessEffects(timeline) || R.masterSoundEffects(timeline).length > 0;
    const used = opts.sectionSources ?? rangeSources(timeline, wholeMix ? undefined : opts.exportRange);
    const inputs = await cacheInputs(project, opts.mediaRoot, used);
    if (opts.audioOnly && opts.exportRange) {
      // On whole playback sections the preview uses this continuous program mix, including
      // effects that need samples outside the window. Give the queue its own disposable file.
      try {
        const sound = await R.renderProgramAudio(inputs, timeline, cacheDir, {
          mediaRoot: opts.mediaRoot, signal: opts.signal, quality: opts.quality, exportRange: opts.exportRange,
          concurrency: 1, onMixWarning: opts.onWarning,
        });
        await copyFile(sound, outputPath);
        return;
      } catch (error) {
        if (opts.signal?.aborted) throw error;
        opts.onWarning?.("Could not copy the mixed sound. Trying the video preview.");
      }
    }
    let nativeFrames = 0;
    const { encoder, rendered, warnings, captionFallback } = await R.renderFullCached(inputs, timeline, cacheDir, outputPath, {
      temporaryLevels: opts.temporaryLevels,
      exportHeight: opts.exportHeight,
      exportRange: opts.exportRange,
      previewSound: previewSound(opts.mediaRoot),
      shortPreviewRuns: opts.shortPreviewRuns,
      beforePictureBatch: opts.beforePictureBatch,
      stopBeforeBatch: opts.stopBeforeBatch,
      onAssembling: opts.onAssembling,
      onCachedRanges: opts.onCachedRanges,
      onReused: opts.onReused,
      onRemainingSeconds: opts.onRemainingSeconds,
      omitCaptions: opts.omitCaptions,
      hdrPreview: opts.hdrPreview,
      best: opts.best,
      accelerateHdrExports: opts.accelerateHdrExports,
      macRenderer: opts.macRenderer,
      onNativeFrames: count => { nativeFrames += count; },
      pictureSource: opts.quality === "preview" && !opts.hdrPreview && opts.exportHeight === undefined ? previewPictures(opts.mediaRoot) : undefined,
      mediaRoot: opts.mediaRoot,
      lutRoots: opts.lutRoots,
      quality: opts.quality,
      height: opts.height,
      fontDirs: opts.fontDirs,
      chromePath: opts.chromePath,
      captionRenderer: opts.captionRenderer,
      hwaccel: hwaccel(opts),
      onProgress: opts.onProgress,
      signal: opts.signal,
      concurrency: opts.concurrency,
      automaticConcurrency: opts.automaticConcurrency,
    });
    if (captionFallback) opts.onCaptionFallback?.();
    for (const warning of warnings) opts.onWarning?.(warning);
    if (opts.macRenderer) R.logRender(`[render] mac_renderer=${opts.macRenderer} native_frames=${nativeFrames} encoder=${encoder}`);
    return { encoder, rendered };
  },
};
