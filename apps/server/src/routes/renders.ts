import { resolve } from "node:path";
import { stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { TRANSITION_RENDER_REVISION, effectKind, extractFrame, extractFilmstrip, fileInDirectory, fileInDirectoryAsync, graphicFileStamp, isStillAsset, lutFileStamps, mediaFilePath, nativePictureKey, packFiles, parseRate, probeMedia, readsRangeInRgb, renderTimelineFrame, timelinePreviewDecoder, transitionPackStamps, webmAlpha, webmAlphaPacks, type CaptionFonts } from "@scarlet/render";
import { clipEnd, intervalCandidates, isPlaybackWindow, previewPixelHeight, FILMSTRIP_SEEK_BATCH, MAX_CUT_PLAYBACK_SECONDS, planTransitions, snapToFrame, timelineDuration, type MediaAsset, type Project, type Timeline, type TimeRange, type TransitionMotion } from "@scarlet/timeline";
import { Hono } from "hono";
import { z } from "zod/v3";
import { fullRenderContext, RenderKind, RenderRequest, type Render, type WsEvent } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { requestAttempt, requireProjectEditAttempt } from "../services/taskAttempt.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { waitForRender, requestCutPlaybackFile, waitForPlayback } from "../services/playback.js";
import { notePlayed } from "../services/playedFiles.js";
import { serveFile } from "../files.js";
import { ProgressivePlayback } from "../services/progressivePlayback.js";
import { parseFmp4Start, serveFmp4Stream } from "../fmp4Stream.js";
import { PreviewStreams } from "../previewStreams.js";
import { clip, logId, throttledLog } from "../logText.js";
import { branchForAttempt, ensureBranchHead, resolveBranchHeader } from "../services/branches.js";
import { FrameCache, framePriority, machineBusy, pictureDecoder, type PicturePriority } from "../services/pictureWork.js";
import { wantSourceProxy } from "../services/sourcePreviews.js";
import { previewPictures } from "../services/previewPictures.js";
import { jsonBody, numberParam, optionalNumberParam, requireProject, requireProjectHeader, requireScoped } from "./util.js";
import { captionInputs, drawsWithScarlet, projectCaptionFonts, statSourceFiles } from "../services/renderKeys.js";
import { measuredLoudness, measuredSoundLevels, type Loudness, type SoundLevels } from "../render/loudness.js";
import { editorFirst } from "../services/editorFirst.js";

/** How long a still's caption font lookups are reused before the font folders are searched again. */
const FRAME_FONT_RECHECK_MS = 2000;

// Progress alone cannot change a picture. Use the same metadata for a plain shot and for the full composition.
function frameInputs(project: Project, media = project.media) {
  return frameKey([project.settings, media.map(({ preparation: _p, ...asset }) => asset)], false);
}

type AlignedSource = { asset: MediaAsset; inputs?: string };

// A ripple trim changes the clip id, its ends and its position. A single untreated
// shot on the recording's own frame grid still shows exactly the same source frame.
// Keep the full layer key for partial frames, unknown clocks or time-dependent pictures.
function plainSourceFrame(visible: Timeline["tracks"], range: TimeRange, project: Project, aligned: ReadonlyMap<string, AlignedSource>) {
  const track = visible[0], clip = track?.clips[0];
  if (visible.length !== 1 || track?.kind !== "video" || track.effects?.length || track.clips.length !== 1 ||
      clip?.kind !== "media" || clip.speed !== 1 || clip.reverse || clip.freezeFrame ||
      clip.speedKeyframes?.length || clip.keyframes?.length || clip.sphericalCamera || clip.effects.length || clip.transform || clip.mask ||
      clip.opacity !== 1 || (clip.blendMode && clip.blendMode !== "normal") || clip.videoFadeIn || clip.videoFadeOut ||
      clip.timelineIn > range.start || clipEnd(clip) < range.end) return;
  const source = aligned.get(clip.mediaId);
  if (!source) return;
  const { fps } = project.settings;
  const onGrid = (tick: number) => Math.abs(tick - Math.round(tick)) < 1e-8;
  const tick = (clip.sourceIn + (range.start - clip.timelineIn)) * fps;
  if (onGrid(clip.timelineIn * fps) && onGrid(clip.sourceIn * fps) && onGrid(tick)) {
    // Hash only recordings we actually visit, once per source index. Importing an unrelated file
    // rebuilds the index but leaves this recording's thumbnail and monitor keys unchanged.
    source.inputs ??= frameInputs(project, [source.asset]);
    return { mediaId: clip.mediaId, frame: Math.round(tick), inputs: source.inputs };
  }
}

/** Index the visible layers once. Only files used at this frame can change its picture. */
function frameSources(ctx: Ctx, project: Project, timeline: Timeline, paths: Map<string, string>) {
  const { fps } = project.settings;
  const graphics = new Map(project.media.filter(asset => asset.kind === "graphic").map(asset => [paths.get(asset.id)!, asset]));
  // The window can still hold a still with one of these drawn solid. An import can call one a video.
  const seeThrough = new Set(project.media.filter(asset => webmAlpha(asset)).map(asset => paths.get(asset.id)!));
  const assets = new Map(project.media.map(asset => [asset.id, asset]));
  const rangeInRgb = (visible: Timeline["tracks"]) => visible.some(track => track.kind === "video" && track.clips.some(clip =>
    clip.kind === "media" && readsRangeInRgb([...clip.effects, ...track.effects ?? []], assets.get(clip.mediaId))));
  const stills = new Set(project.media.filter(asset => isStillAsset(asset)).map(asset => asset.id));
  const iphoneHdr = new Set(project.media.filter(asset => asset.color?.hdr === "hlg" && asset.color?.sdrLook === "iphone").map(asset => asset.id));
  const aligned = new Map<string, AlignedSource>(project.media.filter(asset => asset.kind === "video" && asset.hasAlpha === false && asset.fps === fps &&
    asset.previewClock?.videoStart === 0 && asset.previewClock.startPts === 0 && parseRate(asset.previewClock.frameRate) === fps).map(asset => [asset.id, { asset }]));
  const tracks = timeline.tracks.filter(track => !track.hidden && (track.kind === "video" || track.kind === "caption"))
    .map(track => ({ track, clipsIn: intervalCandidates(track.clips.filter(clip => clip.enabled), clip => clip.timelineIn, clipEnd) }));
  // Searching the font folders reads the disk while everything else waits: scrubbing through captions shares one search.
  let fonts: { at: number; lookup: CaptionFonts } | undefined;
  const fontsNow = () => {
    const at = Date.now();
    if (!fonts || at - fonts.at > FRAME_FONT_RECHECK_MS) fonts = { at, lookup: projectCaptionFonts(ctx, project) };
    return fonts.lookup;
  };
  const visibleIn = (range: TimeRange) => tracks.flatMap(({ track, clipsIn }) => {
    const clips = clipsIn(range.start, range.end).filter(clip => clip.timelineIn < range.end && clipEnd(clip) > range.start);
    return clips.length ? [{ ...track, clips }] : [];
  });
  /**
   * Whether the picture is iPhone HDR footage and nothing else, so a small one taken from the finished video can be
   * converted whole, as a still converts the footage alone. Captions, and black around it, come out the same.
   */
  const iphoneOnly = (range: TimeRange) => {
    const clips = iphoneHdr.size ? visibleIn(range).flatMap(track => track.kind === "video" ? track.clips : []) : [];
    return clips.length > 0 && clips.every(clip => clip.kind === "media" && iphoneHdr.has(clip.mediaId));
  };
  const read = async (range: TimeRange) => {
    const files = new Set<string>();
    const visible = visibleIn(range);
    for (const { clips } of visible) for (const clip of clips) {
      const file = clip.kind === "media" && paths.get(clip.mediaId);
      if (file) files.add(file);
    }
    const frame = { ...timeline, tracks: visible };
    const luts = lutFileStamps(frame, ctx.paths.media(project.id), ctx.paths.lutRoots);
    const captions = captionInputs(ctx, project, frame, range, fontsNow());
    const stats = await statSourceFiles(files);
    const stamps = Array.from(stats, ([file, info]) => {
      const asset = graphics.get(file);
      const s = asset ? graphicFileStamp(file, asset, info) : info;
      return s ? [file, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, ...(seeThrough.has(file) ? ["see-through"] : [])] : [file, null];
    });
    const layers = visible.map(({ kind, captionStyle, effects, clips }) => ({
      kind, captionStyle, effects: effects?.filter(e => effectKind(e.type) !== "audio"),
      clips: clips.map(clip => {
        if (clip.kind !== "media") return clip;
        // A clip with effects uses the original for stills. Don't serve a resized copy
        // from a plain shot in its place, even if the effect only changes the sound.
        const { audioFadeIn, audioFadeOut, audioTrack, volume, volumeKeyframes, splitEdit, effects, ...picture } = clip;
        // The window can still hold a frame drawn without the photo or the held frame that ends in its first half.
        const ranShort = (clip.freezeFrame || stills.has(clip.mediaId)) && clip.timelineIn <= range.start && clipEnd(clip) - range.start < 0.5 / fps;
        return { ...picture, original: effects.length > 0, effects: effects.filter(e => effectKind(e.type) !== "audio"), ...(ranShort && { ranShort }) };
      }),
    }));
    let hasIphone = false, onlyIphone = visible.length > 0;
    for (const track of visible) {
      if (track.kind !== "video") { onlyIphone = false; continue; }
      for (const clip of track.clips) {
        if (clip.kind === "media" && iphoneHdr.has(clip.mediaId)) {
          hasIphone = true;
          if (clip.transform || clip.mask || clip.opacity !== 1 || clip.videoFadeIn || clip.videoFadeOut ||
              (clip.blendMode && clip.blendMode !== "normal") || clip.keyframes?.length) onlyIphone = false;
        } else onlyIphone = false;
      }
    }
    return {
      layers,
      source: plainSourceFrame(visible, range, project, aligned),
      dependencies: [...stamps, ...luts, ...(captions ? [captions] : []), ...(hasIphone ? ["iphone-srgb"] : []),
        // The window can still hold a still with thin lines in it.
        ...(rangeInRgb(visible) ? ["range-rows"] : [])],
      hasIphone,
      onlyIphone,
    };
  };
  return { read, iphoneOnly };
}

/** Raised when every still comes out different, so the window asks again for the ones it holds. 2: in the colours a JPEG is read in. */
const FRAME_REVISION = 2;

/**
 * A still's cache key. A cut with transitions can keep its source files across a fix to how they are drawn, so its
 * key names that revision too, as a section's does. A cut without them keeps the key it had, and its cached stills.
 */
export function frameKey(parts: unknown[], transitions: boolean) {
  return createHash("sha256").update(JSON.stringify([...parts, FRAME_REVISION, ...(transitions ? [TRANSITION_RENDER_REVISION] : [])])).digest("hex");
}

export function renderRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  const previews = new PreviewStreams(ctx);

  const frames = new FrameCache();
  // A GPU or a preview copy that fails does so for every frame of a scrub, so the retry is logged once a minute.
  const retried = throttledLog(line => ctx.log(line));
  async function requestFrame(request: Request, projectId: string, key: string, priority: PicturePriority, cacheControl: string, decode: (signal: AbortSignal) => Promise<Buffer>, etag?: string) {
    try {
      const headers = { "Cache-Control": cacheControl, ...(etag ? { ETag: etag } : {}) };
      // Only the editor's window asks for a cut's pictures: background work yields while they look (editorFirst.ts).
      editorFirst.touch();
      if (etag && request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });
      // Frames share the engine's picture lane with the agent's contact sheets. The editor's own requests go first.
      const job = frames.get(ctx, projectId, key, priority, request.signal, signal => editorFirst.making(() => decode(signal)));
      const jpeg = await ctx.track(job, projectId);
      return new Response(new Uint8Array(jpeg), { headers: { ...headers, "Content-Type": "image/jpeg" } });
    } catch (error) {
      if (ctx.shutdown.aborted || request.signal.aborted) return new Response(null, { status: ctx.shutdown.aborted ? 503 : 499 });
      throw error;
    }
  }
  // The strip requests several samples from the same immutable cut. Parse it once.
  let sampledTimeline: Timeline | undefined;
  let sourcesAt: ReturnType<typeof frameSources> & { projectInputs: string; transitionsAt: (start: number, end: number) => TransitionMotion[] } | undefined;
  let sampledDuration = 0;
  let sampledProject: { revision: string; project: Project; inputs: string; paths: Map<string, string> } | undefined;
  function frameProject(id: string) {
    // total_changes covers this connection, data_version catches commits by another engine.
    const { revision } = ctx.db.prepare("SELECT total_changes() || ':' || data_version AS revision FROM pragma_data_version").get() as { revision: string };
    if (sampledProject?.project.id === id && sampledProject.revision === revision) return sampledProject;
    const project = requireProject(ctx, id);
    const inputs = frameInputs(project);
    const paths = new Map(project.media.map(asset => [asset.id, resolve(mediaFilePath(ctx.paths.media(id), asset))]));
    return sampledProject = { revision, project, inputs, paths };
  }
  function sampleVersion({ project, inputs, paths }: ReturnType<typeof frameProject>, version: string) {
    if (sampledTimeline?.projectId !== project.id || sampledTimeline.version !== version) {
      sampledTimeline = ctx.repos.versions.get(project.id, version)?.timeline;
      sampledDuration = sampledTimeline ? timelineDuration(sampledTimeline) : 0;
      sourcesAt = undefined;
    }
    const timeline = sampledTimeline;
    if (!timeline) return;
    if (sourcesAt?.projectInputs !== inputs) {
      const { timeline: picture, motions } = planTransitions(timeline, new Map(project.media.map(asset => [asset.id, asset])), project.settings.fps);
      // Join overlays can be active even when their owning clip hasn't started yet.
      const transitionsAt = intervalCandidates([...motions.values()].flat(), m => m.start, m => m.end);
      sourcesAt = { projectInputs: inputs, ...frameSources(ctx, project, picture, paths), transitionsAt };
    }
    return { timeline, ...sourcesAt };
  }
  r.get("/projects/:id/versions/:version/frame", async c => {
    const sampled = frameProject(c.req.param("id")), { project, inputs } = sampled;
    const version = c.req.param("version");
    const cut = sampleVersion(sampled, version);
    if (!cut) throw notFound("timeline version");
    const { timeline, read, transitionsAt } = cut;
    const frame = numberParam(c.req.query("frame"), "frame");
    const { fps, width, height } = project.settings;
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= Math.ceil(sampledDuration * fps - 1e-6))
      throw badRequest("outside_timeline", "Choose a frame within the timeline.");
    const range = { start: frame / fps, end: (frame + 1) / fps };
    const monitor = c.req.query("view") === "monitor";
    const size = monitor ? 960 : c.req.query("w") === "640" ? 640 : 160;
    const moves = transitionsAt(range.start, range.end).filter(m => m.start < range.end && m.end > range.start);
    const transitions = moves.length > 0;
    const { layers, dependencies, source, hasIphone, onlyIphone } = await read(range);
    // The frame number fixes every animation's clock. Keep the ordered layers and
    // their full placement, style, transforms and effects, but ignore edits elsewhere
    // and sound-only changes. Transitions can depend on a neighbouring shot outside
    // this interval, so retain the complete version identity during the transition.
    const captionStyle = layers.some(layer => layer.kind === "caption") ? timeline.captionStyle : undefined;
    const composition = transitions ? version : [timeline.background, captionStyle, layers];
    const { hwaccel: accel, engine } = ctx.settings().render;
    const plain = transitions ? undefined : source;
    const frameMedia = plain?.inputs ?? inputs;
    const pictureInputs = nativePictureKey(frameMedia, { engine, hwaccel: accel });
    const root = ctx.paths.media(project.id);
    const packs = transitionPackStamps(moves, root);
    const key = plain
      ? frameKey([project.id, [timeline.background, plain.mediaId], plain.frame, size, pictureInputs, dependencies], false)
      : frameKey([project.id, composition, frame, size, pictureInputs, [...dependencies, ...webmAlphaPacks(moves, root), ...packs]], transitions);
    const sameFormat = c.req.query("format") === `${width}x${height}@${fps}`;
    return requestFrame(c.req.raw, project.id, key, monitor ? "monitor" : framePriority(c.req.query("priority")), sameFormat ? "private, no-cache" : "no-store", async signal => {
      const time = frame / fps;
      const targetHeight = Math.min(previewPixelHeight({ width, height }, ctx.settings().render.previewHeight), Math.ceil(size * height / Math.max(width, height)));
      const preview = await ctx.renders.coveringPreview(project, version, range, targetHeight);
      const file = preview?.path && await fileInDirectoryAsync(ctx.paths.renders(project.id), preview.path);
      // Mixed layers with an iPhone HLG clip render directly so only the iPhone clip is lifted to sRGB, leaving graphics and SDR layers untouched.
      const reuseIphonePreview = !transitions && onlyIphone && !preview?.hdrPreview;
      if (preview && file && (!hasIphone || reuseIphonePreview)) {
        try {
          const local = time - (preview.range?.start ?? 0);
          // The middle of the frame: its start can round either side of `local` in the preview's clock.
          return await extractFrame(file, Math.max(0, local + 0.5 / fps), {
            width: Math.round(width * Math.min(1, size / Math.max(width, height))), signal, fps,
            ...(reuseIphonePreview && { sdrLook: "iphone" as const }),
          });
        } catch (error) {
          signal.throwIfAborted();
          retried(`cached-frame/${preview.id}`, `[render] frame_fallback render=${logId(preview.id)} project=${logId(project.id)} version=${version} reason=cached_preview frame=${frame}: ${clip((error as Error)?.message ?? String(error))}`);
        }
      }
      const lutRoots = ctx.paths.lutRoots;
      const fontDirs = [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)];
      const chromePath = ctx.options.env?.SCARLET_CHROME || undefined;
      const transitionPacks = packFiles(packs);
      const pictures = previewPictures(root, { signal });
      let usedProxy = false;
      // The editor waits on this picture: the CPU decodes it while the machine has room (`timelinePreviewDecoder`).
      const decoder = timelinePreviewDecoder(accel, await pictureDecoder(accel), !machineBusy());
      try {
        return await renderTimelineFrame(project, timeline, range, root, signal, size, {
          decoder,
          nativeFrames: drawsWithScarlet({ engine, hwaccel: accel }) && (monitor || "check"),
          lutRoots,
          fontDirs,
          chromePath,
          transitionPacks,
          pictureSource: async (asset, ...args) => {
            const picture = await pictures(asset, ...args);
            if (picture) usedProxy = true;
            else if (monitor) wantSourceProxy(ctx, asset.id, "monitor", args[0]);
            return picture;
          },
        });
      } catch (error) {
        if ((!usedProxy && !decoder) || signal.aborted) throw error;
        retried(`frame/${project.id}`, `[render] frame_fallback project=${logId(project.id)} version=${version} reason=decode_retry frame=${frame}`);
        return renderTimelineFrame(project, timeline, range, root, signal, size, { lutRoots, fontDirs, chromePath, transitionPacks });
      }
    }, sameFormat ? `"${key}"` : undefined);
  });

  const requireRender = (renderId: string, projectId?: string) => requireScoped(ctx.repos.renders, "render", renderId, projectId);
  async function playbackFile(request: Request, render: Render,
    pending = waitForPlayback(ctx, render, AbortSignal.any([request.signal, ctx.shutdown]))) {
    const file = await pending;
    if (!file) return new Response(null, { status: ctx.shutdown.aborted ? 503 : 499 });
    notePlayed(ctx, file);
    return serveFile(request, file, {
      cacheControl: request.method === "GET" ? "private, max-age=31536000, immutable" : "private, no-store", renderId: render.id,
    });
  }

  // The window only has a few connections. Once a new working cut is saved, let its timeline through
  // even while a guess on the previous cut is looking up a linked file or waiting for an encoder.
  // Open cards, the player and explicitly requested older versions keep their own tickets.
  const superseded = Symbol("working cut changed");
  async function prepareWhileNeeded<T>(projectId: string, current: string | undefined, lifetime: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>): Promise<T | typeof superseded | undefined> {
    if (lifetime.aborted) return;
    const moved = new AbortController();
    const changed = (event: WsEvent) => {
      if (event.type === "project.updated" && event.projectId === projectId && event.project.head !== current) moved.abort();
    };
    if (current) ctx.bus.on("ws", changed);
    const signal = AbortSignal.any([lifetime, moved.signal]);
    let stop!: () => void;
    const stopped = new Promise<undefined>(resolve => { stop = () => resolve(undefined); });
    signal.addEventListener("abort", stop, { once: true });
    try {
      const result = await Promise.race([ctx.track(work(signal), projectId), stopped]);
      return moved.signal.aborted ? superseded : result;
    } finally {
      signal.removeEventListener("abort", stop);
      if (current) ctx.bus.off("ws", changed);
    }
  }

  r.post("/projects/:id/versions/:version/prepare-playback", async c => {
    const { times, urgent } = await jsonBody(c, z.object({ times: z.array(z.number().finite().nonnegative()).min(1).max(3), urgent: z.boolean().optional() }));
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const version = c.req.param("version");
    if (!ctx.repos.versions.exists(project.id, version)) throw notFound(`version ${version}`);
    if (project.mediaPaused) return c.body(null, 204);
    const ranges = new Set(times.map(time => {
      const range = ctx.renders.playbackRangeAt(project, version, time);
      if (!range) throw badRequest("outside_timeline", "Choose a position within the timeline.");
      return range;
    }));
    // Warming is optional. A resource stop releases this request and its tickets
    // without cancelling another reader already playing the same section.
    const pressure = urgent ? ctx.renders.pressureSignal : ctx.renders.preparationSignal;
    const lifetime = AbortSignal.any([c.req.raw.signal, ctx.mediaSignal(project.id), pressure]);
    const owner = randomUUID();
    const result = await prepareWhileNeeded(project.id, !urgent && project.head === version ? version : undefined, lifetime, async signal => {
      const temporaryLevels = await ctx.renders.playbackLevels(project, version);
      if (signal.aborted) return;
      const renders = await ctx.renders.withSources(project.id, version, () => {
        const current = ctx.repos.projects.header(project.id);
        if (signal.aborted || !current || current.mediaPaused || current.settings.fps !== project.settings.fps || ctx.renders.fullPreview(current, version)) return [];
        // Queue every range at once: the render queue runs them side by side instead of one after another. The open
        // card's sections come next after what's playing, at normal priority; any other card's are a guess.
        return [...ranges].map(range => ctx.renders.request({ projectId: project.id, version, range, kind: "playback", quality: "preview",
          ...(urgent ? { playbackPriority: "ahead" as const } : { speculative: true }), temporaryLevels }, owner));
      }, { ranges: [...ranges], settings: project.settings, checkFullPreview: true });
      if (!renders.length) return;
      try { await Promise.all(renders.map(render => waitForPlayback(ctx, render, signal))); }
      finally { for (const render of renders) ctx.renders.release(render.id, owner); }
    });
    if (ctx.shutdown.aborted || c.req.raw.signal.aborted) return new Response(null, { status: ctx.shutdown.aborted ? 503 : 499 });
    if (pressure.aborted || result === superseded) c.header("X-Scarlet-Playback-Deferred", "1");
    return c.body(null, 204);
  });

  // A self-contained review movie lets the player decode both sides of the join before the editor opens it.
  r.post("/projects/:id/versions/:version/cut-playback-file", async c => {
    const seconds = z.number().finite().nonnegative();
    const desired = await jsonBody(c, z.object({ start: seconds, end: seconds, urgent: z.boolean().optional() }));
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const version = c.req.param("version");
    const savedDuration = ctx.repos.versions.duration(project.id, version);
    if (savedDuration === undefined) throw notFound(`version ${version}`);
    const fps = project.settings.fps;
    const duration = snapToFrame(savedDuration, fps);
    if (desired.end <= desired.start || desired.end - desired.start > MAX_CUT_PLAYBACK_SECONDS + 1e-6 || desired.start >= duration || desired.end > duration + 1 / fps)
      throw badRequest("invalid_review_window", "Choose up to 12 seconds within the cut.");
    if (project.mediaPaused) throw conflict("media_paused", "Media preparation is paused.");
    const range = { start: Math.floor(desired.start * fps + 1e-6) / fps,
      end: Math.min(duration, Math.ceil(desired.end * fps - 1e-6) / fps) };
    // An open card needs its movie. A guess can relinquish its own ticket even when both share an encoder.
    const pressure = desired.urgent ? undefined : ctx.renders.preparationSignal;
    const lifetime = AbortSignal.any([c.req.raw.signal, ctx.mediaSignal(project.id), ...(pressure ? [pressure] : [])]);
    const render = await prepareWhileNeeded(project.id, !desired.urgent && project.head === version ? version : undefined, lifetime, async signal => {
      const owner = randomUUID();
      const temporaryLevels = await ctx.renders.playbackLevels(project, version);
      if (signal.aborted) return;
      const movie = await ctx.renders.withSources(project.id, version, () => signal.aborted ? undefined :
        requestCutPlaybackFile(ctx, project, version, range, owner, temporaryLevels, desired.urgent),
        { ranges: [ctx.renders.sectionWindow(project, version, range)], settings: project.settings, checkFullPreview: true });
      if (!movie) return;
      try { if (await waitForPlayback(ctx, movie, signal)) return movie; }
      finally { ctx.renders.release(movie.id, owner); }
    });
    if (render === superseded) {
      c.header("X-Scarlet-Playback-Deferred", "1");
      throw conflict("playback_unavailable", "The video changed during preparation.");
    }
    if (!render) {
      if (pressure?.aborted && !ctx.shutdown.aborted && !c.req.raw.signal.aborted) {
        c.header("X-Scarlet-Playback-Deferred", "1");
        throw conflict("playback_unavailable", "This preview can be prepared when more memory or disk space is available.");
      }
      return new Response(null, { status: ctx.shutdown.aborted ? 503 : 499 });
    }
    return c.json({ renderId: render.id, temporaryLevels: render.temporaryLevels, ...(render.range ?? { start: 0, end: duration, full: true }) });
  });

  // A parked decoder can become the playhead and go back to standby before its bytes arrive.
  // Only the newest update for that reader counts. A hint arriving before the request is kept
  // briefly, but can never start a render by itself.
  const priority = z.enum(["standby", "ahead", "playback"]);
  const ticket = z.string().uuid();
  const waitOptions = z.object({ priority: priority.optional(), ticket: ticket.optional() });
  const update = z.object({ ticket, priority: priority.or(z.literal("next")), revision: z.number().int().positive().safe() });
  type Demand = Pick<z.infer<typeof update>, "priority" | "revision">;
  type Reader = Demand & { owner: string; id?: string };
  const waiting = new Map<string, Reader>();
  const early = new Map<string, Demand & { expires: number }>();
  const ticketKey = (project: string, ticket: string) => JSON.stringify([project, ticket]);
  r.post("/projects/:id/renders/priority", async c => {
    const { ticket, priority, revision } = await jsonBody(c, update);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    requireProjectEditAttempt(ctx, requestAttempt(c.req.raw), project.id);
    const key = ticketKey(project.id, ticket);
    const pending = waiting.get(key);
    if (pending) {
      if (revision > pending.revision) {
        pending.revision = revision;
        pending.priority = priority;
        if (pending.id) ctx.renders.setPlaybackPriority(pending.id, pending.owner, priority);
      }
    } else {
      const now = Date.now(), prior = early.get(key);
      if (!prior || prior.expires <= now || revision > prior.revision) early.set(key, { priority, revision, expires: now + 30_000 });
      if (early.size > 256) early.delete(early.keys().next().value!);
    }
    return c.body(null, 204);
  });

  r.post("/projects/:id/renders", async (c) => {
    const body = await jsonBody(c, RenderRequest);
    const id = c.req.param("id");
    const attempt = requestAttempt(c.req.raw);
    const branch = branchForAttempt(ctx, id, attempt);
    const project = resolveBranchHeader(ctx, id, branch);
    const head = project.head && ctx.repos.versions.exists(project.id, project.head) ? project.head : ctx.db.transaction(() => {
      requireProjectEditAttempt(ctx, attempt, project.id);
      return ensureBranchHead(ctx, project.id, branch).head;
    }, "immediate")();
    const version = body.version && body.version !== "head" ? body.version : head;
    if (version !== head && !ctx.repos.versions.exists(project.id, version)) throw notFound(`version ${version}`);
    if ((body.kind === "segment" || body.kind === "playback") && !body.range) throw badRequest("range_required", "segment renders need a range");
    if (body.range && body.range.end <= body.range.start) throw badRequest("empty_range", "a render range must have a positive duration");
    const wait = c.req.query("wait") === "1";
    if (wait && body.kind !== "playback") throw badRequest("invalid_wait", "Only playback fragments support an inline response.");
    const window = c.req.query("window") === "1";
    if (window && !wait) throw badRequest("invalid_wait", "Playback windows need an inline response.");
    let playbackSection: TimeRange | undefined;
    if (body.kind === "playback") {
      const requested = body.range!;
      const section = ctx.renders.playbackRangeAt(project, version, requested.start);
      const matches = (range?: TimeRange) => range?.start === requested.start && range.end === requested.end;
      // Only the current plan can be subdivided. Older desktops can still ask for a complete ten-second section.
      const valid = window ? section && isPlaybackWindow(section, requested, project.settings.fps)
        : matches(section) || matches(ctx.renders.playbackRangeAt(project, version, requested.start, true));
      if (body.quality !== "preview" || !valid) throw badRequest("invalid_playback_range", "Choose a playback segment from this edit");
      if (window) playbackSection = section;
    }
    if (body.hdrPreview && (body.kind !== "full" || body.range || body.quality !== "preview" || body.export))
      throw badRequest("invalid_hdr_preview", "HDR playback needs a full preview.");
    if (body.exportOptions && body.kind !== "export") throw badRequest("invalid_export_options", "Use an export render for custom output settings.");
    if (body.kind === "export" && body.range) {
      const timeline = ctx.repos.versions.get(project.id, version)?.timeline;
      if (!timeline) throw notFound("timeline version");
      const fps = project.settings.fps;
      const start = snapToFrame(body.range.start, fps);
      const end = snapToFrame(body.range.end, fps);
      if (start < 0 || end <= start || end > snapToFrame(timelineDuration(timeline), fps))
        throw badRequest("invalid_export_range", "Choose at least one frame within the video.");
      body.range = { start, end };
    }
    const ownedPreview = body.kind === "segment" && body.quality === "preview";
    if (body.owner && !ownedPreview && body.kind !== "export" && (body.kind !== "full" || body.range))
      throw badRequest("invalid_owner", "Only exports, full-cut renders and preview segments accept an owner.");
    if (body.export && (!body.owner || (body.kind !== "export" && body.kind !== "full")))
      throw badRequest("invalid_export", "Only an owned export can be kept across a restart.");
    if (wait && c.req.raw.signal.aborted) return new Response(null, { status: 499 });
    const options = waitOptions.safeParse(wait ? c.req.query() : {});
    if (!options.success) throw badRequest("invalid_playback_priority", "Use a playback priority and a valid request ticket.");
    const key = options.data.ticket && ticketKey(project.id, options.data.ticket);
    if (wait) requireProjectEditAttempt(ctx, attempt, project.id);
    if (key && waiting.has(key)) throw conflict("duplicate_playback_ticket", "This playback ticket is already in use.");
    const hint = key ? early.get(key) : undefined;
    const demand = hint && hint.expires > Date.now() ? hint : { priority: options.data.priority ?? "playback", revision: 0 };
    const reader: Reader | undefined = wait ? { ...demand, owner: randomUUID() } : undefined;
    if (key && reader) {
      early.delete(key);
      waiting.set(key, reader);
    }
    const request = c.req.raw;
    const progressive = wait && c.req.query("progressive") === "1" && !request.headers.has("range");
    let live: ProgressivePlayback | undefined, detach: (() => void) | undefined;
    let streaming = false;
    const release = () => {
      detach?.();
      if (key) waiting.delete(key);
      if (reader?.id) ctx.renders.release(reader.id, reader.owner);
    };
    try {
      const temporaryLevels = wait ? await ctx.renders.playbackLevels(project, version, c.req.query("stream")?.slice(0, 64)) : undefined;
      const render = await ctx.renders.withSources(project.id, version, () => ctx.db.transaction(() => {
        requireProjectEditAttempt(ctx, attempt, project.id);
        if (wait && c.req.raw.signal.aborted) return;
        const queued = ctx.renders.request({
          projectId: project.id,
          version,
          playbackPriority: reader?.priority,
          kind: body.range && body.kind === "full" ? "segment" : body.kind,
          range: body.range ?? null,
          ...(playbackSection && { playbackSection }),
          quality: body.quality,
          temporaryLevels,
          hdrPreview: body.hdrPreview,
          exportOptions: body.exportOptions,
          projectSettings: project.settings,
        }, reader?.owner ?? body.owner, body.export);
        if (progressive && reader?.priority === "playback" && queued.state === "queued") {
          const feed = new ProgressivePlayback(request, ctx.shutdown);
          detach = ctx.renders.listenForPlayback(queued, feed.accept);
          if (detach) live = feed;
        }
        return queued;
      }, "immediate")(), body.range && body.kind !== "export" ? { ranges: [playbackSection ?? body.range], settings: project.settings } : undefined);
      if (!render) return new Response(null, { status: 499 });
      if (!reader) return c.json({ render }, 201);
      reader.id = render.id;
      const respond = (response: Response) => {
        if (response.ok && !playbackSection && nativePictureKey("", { engine: render.engine, hwaccel: render.hwaccel })) {
          response.headers.set("X-Scarlet-Playback-Windows", "1");
        }
        return response;
      };
      if (!live) return respond(await playbackFile(request, render));
      const published = waitForPlayback(ctx, render, live.signal);
      const early = await Promise.race([live.started.then(() => true), published.then(() => false)]);
      if (!early) return respond(await playbackFile(request, render, published));
      const response = live.response();
      // Returning the headers must not release the playback ticket or cancel
      // the only job still producing the response body.
      streaming = true;
      void ctx.track(live.finish(published).finally(release), project.id);
      return respond(response);
    } finally {
      if (!streaming) release();
    }
  });
  r.get("/exports", c => c.json({ renders: ctx.renders.exports().filter(render => !render.export?.deviceId) }));
  r.delete("/renders/:renderId/owners/:owner", c => {
    // Only release client-owned renders. Uploads have an internal owner managed by the YouTube pipeline.
    const owner = RenderRequest.shape.owner.unwrap().safeParse(c.req.param("owner"));
    if (!owner.success) throw badRequest("invalid_owner", "Invalid render owner.");
    ctx.renders.release(c.req.param("renderId"), owner.data);
    return c.body(null, 204);
  });

  r.on("GET", ["/renders/:renderId", "/projects/:projectId/renders/:renderId"], async (c) => {
    const render = requireRender(c.req.param("renderId"), c.req.param("projectId"));
    // For a tool that can go on only once the render is over: answered then, or after `wait` seconds with how far it is.
    const wait = optionalNumberParam(c.req.query("wait"), "wait");
    if (wait !== undefined) {
      const timeout = AbortSignal.timeout(Math.round(Math.max(0, Math.min(120, wait)) * 1000));
      // A wait that ends because Scarlet is quitting wasn't one: the tool pauses before it asks again.
      return c.json({ render: await waitForRender(ctx, render, AbortSignal.any([ctx.shutdown, c.req.raw.signal, timeout])), waited: !ctx.shutdown.aborted });
    }
    if (c.req.query("inspectFile") !== "true" || render.state !== "done") return c.json({ render });
    const file = render.path && await fileInDirectoryAsync(ctx.paths.renders(render.projectId), render.path);
    if (!file) throw notFound("render file");
    const { duration, width, height, fps, bitrate, videoCodec, audioCodec, hasAudio, sampleRate, channels } = await probeMedia(file);
    // The rendered sound's loudness and noise floor, with every gain and effect applied: what processing did, beside the source's figures.
    // Measured once per file. A measurement that fails leaves the probe's figures standing and says why it's missing.
    let loudness: Loudness | undefined, loudnessUnavailable: string | undefined;
    let soundLevels: SoundLevels | undefined;
    if (hasAudio) {
      const info = await stat(file);
      const identity = [info.size, info.ctimeMs, info.mtimeMs];
      const opts = { projectId: render.projectId, stop: ctx.shutdown, signal: c.req.raw.signal };
      const [loudnessResult, levelsResult] = await Promise.allSettled([
        measuredLoudness(ctx, file, identity, opts),
        measuredSoundLevels(ctx, file, identity, opts),
      ]);
      if (loudnessResult.status === "fulfilled") loudness = loudnessResult.value;
      else {
        if (c.req.raw.signal.aborted || ctx.shutdown.aborted) throw loudnessResult.reason;
        loudnessUnavailable = loudnessResult.reason instanceof Error ? loudnessResult.reason.message : String(loudnessResult.reason);
        ctx.log(`[renders] loudness of ${render.id} unavailable: ${loudnessUnavailable}`);
      }
      if (levelsResult.status === "fulfilled") soundLevels = levelsResult.value;
      else {
        if (c.req.raw.signal.aborted || ctx.shutdown.aborted) throw levelsResult.reason;
        ctx.log(`[renders] sound levels of ${render.id} unavailable: ${levelsResult.reason instanceof Error ? levelsResult.reason.message : String(levelsResult.reason)}`);
      }
    }
    return c.json({ render, fileInfo: { duration, width, height, fps, bitrate, videoCodec, audioCodec, hasAudio, sampleRate, channels,
      ...(loudness && { loudness }), ...(loudnessUnavailable !== undefined && { loudnessUnavailable }), ...(soundLevels && { soundLevels }) } });
  });

  r.get("/renders/:renderId/filmstrip", async c => {
    const render = requireRender(c.req.param("renderId"));
    if (render.kind !== "full" || render.quality !== "preview" || render.state !== "done" || !render.path ||
        render.version !== c.req.query("version") || !render.projectSettings || !render.durationSeconds) throw notFound("version preview");
    const { fps } = render.projectSettings;
    const list = c.req.query("frames") ?? "";
    if (!/^\d{1,12}(,\d{1,12}){0,19}$/.test(list)) throw badRequest("bad_frames", "Choose 1 to 20 preview frames.");
    const samples = list.split(",").map(Number);
    const last = samples[samples.length - 1]!;
    if (last >= Math.ceil(render.durationSeconds * fps - 1e-6) || (samples.length > FILMSTRIP_SEEK_BATCH && last - samples[0]! > fps * 60) ||
        samples.some((sample, i) => i > 0 && sample <= samples[i - 1]!)) {
      throw badRequest("bad_frames", `Choose increasing frames within the preview. Beyond a 60-second window, choose up to ${FILMSTRIP_SEEK_BATCH} at once.`);
    }
    const layout = c.req.query("layout") === "source-aspect" ? "source-aspect" : "16:9";
    const file = await fileInDirectoryAsync(ctx.paths.renders(render.projectId), render.path);
    if (!file) throw notFound("version preview");
    // The strip takes the place of single stills, so iPhone HDR footage has to be as bright on both.
    const cut = render.hdrPreview ? undefined : sampleVersion(frameProject(render.projectId), render.version);
    const iphone = new Set(samples.filter(frame => cut?.iphoneOnly({ start: frame / fps, end: (frame + 1) / fps })));
    const key = JSON.stringify(["filmstrip", render.projectId, render.version, render.id, samples, layout, ...(iphone.size ? ["iphone-srgb", [...iphone]] : [])]);
    return requestFrame(c.req.raw, render.projectId, key, "timeline", "private, max-age=31536000, immutable",
      signal => extractFilmstrip(file, samples, fps, signal, layout, iphone));
  });

  r.get("/renders/:renderId/file", async (c) => {
    const id = c.req.param("renderId");
    const render = requireRender(id);
    const indexed = c.req.query("fmp4") === "preview";
    if (indexed && (render.kind !== "full" || render.quality !== "preview" || render.hdrPreview || render.state !== "done"))
      return new Response(null, { status: 415 });
    if (render.kind === "playback" && c.req.query("wait") === "1") {
      return playbackFile(c.req.raw, render);
    }
    if (render.state !== "done" || !render.path) throw notFound("render file (not finished)");
    const file = await fileInDirectoryAsync(ctx.paths.renders(render.projectId), render.path);
    if (!file) throw notFound("render file (not finished)");
    notePlayed(ctx, file);
    if (indexed) return previews.serve(c.req.raw, file);
    if (c.req.query("fmp4") === "1") {
      return serveFmp4Stream(c.req.raw, file, {
        start: parseFmp4Start(c.req.query("start")),
        videoCodec: render.hdrPreview ? "hevc" : undefined,
        audioCodec: "aac",
        signal: ctx.shutdown,
        log: ctx.log,
      });
    }
    return serveFile(c.req.raw, file, { cacheControl: "private, max-age=31536000, immutable" });
  });

  r.get("/projects/:id/renders", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const version = c.req.query("version");
    const target = c.req.query("currentDelivery") !== "true" && version && version !== "head" ? version : project.head;
    const full = target && { projectId: project.id, version: target, kind: "full" as const, range: null };
    const fullRenderKeys = full ? {
      context: fullRenderContext({ ...project, head: target }),
      delivery: ctx.renders.keyFor(project, { ...full, quality: "delivery" }),
      hdrPreview: ctx.renders.keyFor(project, { ...full, quality: "preview", hdrPreview: true }),
      preview: ctx.renders.keyFor(project, { ...full, quality: "preview" }),
    } : undefined;
    const currentRows = async (rows: Render[]) => {
      const checked = (row: Render) => row.state === "done" && (row.key === fullRenderKeys?.hdrPreview || row.key === fullRenderKeys?.preview || row.key === fullRenderKeys?.delivery);
      if (!target || !rows.some(checked)) return rows;
      let inputs: Project | undefined;
      return ctx.renders.withSources(project.id, target, () => rows.filter(row => {
        if (!checked(row)) return true;
        if (!row.path || !fileInDirectory(ctx.paths.renders(project.id), row.path)) return false;
        inputs ??= frameProject(project.id).project;
        return ctx.renders.isCurrent(row, inputs);
      }));
    };
    if (c.req.query("currentDelivery") === "true") {
      const key = fullRenderKeys?.delivery ?? null;
      const renders = key ? ctx.repos.renders.select("project_id = ? AND key = ?", [project.id, key], "created_at DESC") : [];
      return c.json({ currentDeliveryKey: key, renders: await currentRows(renders) });
    }
    const where = ["project_id = ?"];
    const params: unknown[] = [project.id];
    const kind = c.req.query("kind");
    if (kind) {
      where.push("kind = ?");
      params.push(RenderKind.parse(kind));
    }
    if (version) {
      where.push("version = ?");
      params.push(version === "head" ? project.head : version);
    }
    const rows = ctx.repos.renders.select(where.join(" AND "), params, "created_at DESC");
    return c.json({ fullRenderKeys, renders: version && kind === "full" ? await currentRows(rows) : rows });
  });

  return r;
}
