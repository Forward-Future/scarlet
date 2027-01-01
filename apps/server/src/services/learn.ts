/**
 * Learn mode: ingest reference videos (local files or public web URLs), extract deterministic FFmpeg
 * pacing/loudness/pause measurements and multi-slice key frames, render live 16:9 Style previews,
 * store agent-authored Style + Skill drafts, and publish them atomically as a linked @style and /skill.
 */
import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { ChromeNotFound, contactSheet, findChrome, speechActivity, LOCAL_MEDIA_INPUT, logConversionOf, type PictureColor, renameWithRetrySync, renderGraphicStill, resolveFfmpeg, watchClip } from "@scarlet/render";
import {
  LearnSession,
  learnStudyName,
  mergeText,
  SkillSlug,
  StyleGuideGraphic,
  type CreateLearnSessionRequest,
  type LearnLastSave,
  type LearnPreviewRenderRequest,
  type LearnVideo,
  type LearnVideoKeyFrame,
  type LearnVideoMeasurements,
  type SaveLearnToLibraryRequest,
  type Skill,
  type StyleGuideAsset,
  type StyleGuideColorLook,
  type StyleGuideRecord,
  type Task,
  type TaskLearnDraft,
  type UpdateLearnSessionRequest,
  type User,
} from "@scarlet/shared";
import { newId, sameJson } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { clip, humanDuration } from "../logText.js";
import { extractWav, run } from "../render/ffmpeg.js";
import { errorMessage, mapPer } from "../util.js";
import { getReadBackProvider, spokenText } from "../transcribe/index.js";
import { whisperLane } from "./audioWork.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { assertDiskSpace } from "./diskSpace.js";
import { editorFirst } from "./editorFirst.js";
import { adoptLinkedFiles, attachmentName, convertUnreadablePictures, swapInFolder } from "./graphics.js";
import { checkRewrite } from "./skillChecks.js";
import { mergeLearnStyle, mergeValue, withoutLostPairings, type LearnStyleValues } from "./learnMerge.js";
import { pictureLane } from "./pictureWork.js";
import { cloneOrSteadyCopy } from "./steadyCopy.js";
import { FINISHED_TASK } from "./tasks.js";
import { createSkill, offerWording, parseFrontmatter, updateSkill } from "./skills.js";
import { createStyleGuide, findDuplicateStyleGuide, updateStyleGuide } from "./styleGuides.js";
import { aboutWebVideo, MAX_PART_SECONDS, readWebVideoPart, saveWebVideoPart } from "./webVideo.js";

const SAFE_ID = /^[a-zA-Z0-9_-]+$/;
const PREVIEW_WIDTH = 1920;
const PREVIEW_HEIGHT = 1080;
const PREVIEW_OUTPUT_WIDTH = 1280;
const GRAPHIC_THUMB_WIDTH = 480;
const MAX_VIDEOS_PER_SESSION = 12;
const MAX_ANALYSIS_SECONDS = 900;
const MAX_CLIP_SECONDS = 120;
const MIN_FREE_BYTES = 128 * 1024 * 1024;
export const MAX_LEARN_VIDEO_BYTES = 1500 * 1024 * 1024;

const chrome = (ctx: Ctx) => findChrome(undefined, ctx.options.env ?? process.env);

const prepMap = mapPer<Ctx, string, Promise<void>>();

function trackPrep(ctx: Ctx, learnId: string, videoId: string, job: Promise<void>) {
  const key = `${learnId}:${videoId}`;
  const map = prepMap(ctx);
  const wrapped = job.finally(() => {
    if (map.get(key) === wrapped) map.delete(key);
  });
  map.set(key, wrapped);
  void ctx.track(wrapped.catch(() => undefined));
}

/** Wait for any background video preparation on `learnId` to settle (used in tests). */
export async function waitForLearnPrep(ctx: Ctx, learnId: string): Promise<void> {
  const prefix = `${learnId}:`;
  const jobs = [...prepMap(ctx).entries()].filter(([k]) => k.startsWith(prefix)).map(([, p]) => p);
  await Promise.allSettled(jobs);
}

function checkSafeId(id: string, label: string) {
  if (!SAFE_ID.test(id)) throw badRequest("invalid_id", `Invalid ${label} id.`);
}

/** Strip the server-internal merge snapshot before sending a Learn session over HTTP or WebSocket. */
export function publicLearnSession(session: LearnSession): LearnSession {
  if (!("lastSave" in session)) return session;
  const { lastSave: _lastSave, ...rest } = session;
  return rest;
}

export function listLearnSessions(ctx: Ctx): LearnSession[] {
  return ctx.repos.learnSessions.select("1=1", [], "updated_at DESC, created_at DESC");
}

export function learnEdits(ctx: Ctx, learnId: string): Task[] {
  return ctx.repos.tasks.select(
    "kind = 'learn_from_video' AND json_extract(json, '$.context.learnSessionId') = ?",
    [learnId],
    "created_at ASC, rowid ASC",
  );
}

export function latestLearnEdit(ctx: Ctx, learnId: string): Task | undefined {
  return ctx.repos.tasks.select(
    "kind = 'learn_from_video' AND json_extract(json, '$.context.learnSessionId') = ?",
    [learnId],
    "created_at DESC, rowid DESC LIMIT 1",
  )[0];
}

export function createLearnSession(ctx: Ctx, user: User | null, body: CreateLearnSessionRequest = {}): LearnSession {
  const ts = now();
  const session = LearnSession.parse({
    id: newId("lrn"),
    name: body.name ?? "",
    videos: [],
    styleDraft: {},
    skillDraft: {},
    createdAt: ts,
    updatedAt: ts,
  });
  const saved = ctx.repos.learnSessions.put(session);
  ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(saved) });
  if (user) {
    logActivity(ctx, {
      projectId: null,
      actor: actorFor(user),
      type: "learn.created",
      summary: `${user.name} started a Learn study${saved.name ? ` ${quote(saved.name)}` : ""}`,
      data: { learnSessionId: saved.id },
    });
  }
  return saved;
}

/** Draft references use the study's own frame ids. Publishing copies only the chosen stills. */
function learnReferenceFrames(session: LearnSession, look?: StyleGuideColorLook, videoIds?: string[]) {
  const frames = new Map<string, string>();
  for (const { assetId } of look?.references ?? []) {
    const video = session.videos.find(v => v.keyFrames.some(frame => frame.id === assetId));
    const kept = session.styleDraft.colorLook?.references?.some(ref => ref.assetId === assetId);
    if (!video || (!kept && videoIds?.length && !videoIds.includes(video.id))) {
      throw badRequest("invalid_color_reference", "Choose a key frame from the videos in this study.");
    }
    frames.set(assetId, video.id);
  }
  return frames;
}

export function updateLearnSession(
  ctx: Ctx,
  user: User | null,
  session: LearnSession,
  body: UpdateLearnSessionRequest,
): LearnSession {
  const nextStyle = { ...session.styleDraft };
  if (body.styleDraft) {
    const s = body.styleDraft;
    if (s.description !== undefined) nextStyle.description = s.description;
    if (s.instructions !== undefined) nextStyle.instructions = s.instructions;
    if (s.transitions !== undefined) nextStyle.transitions = s.transitions;
    if (s.graphics !== undefined) nextStyle.graphics = s.graphics;
    if (s.sounds !== undefined) nextStyle.sounds = s.sounds;
    if (s.captionStyle === null) delete nextStyle.captionStyle;
    else if (s.captionStyle !== undefined) {
      if (Object.keys(s.captionStyle).length) nextStyle.captionStyle = s.captionStyle;
      else delete nextStyle.captionStyle;
    }
    if (s.colorLook === null) delete nextStyle.colorLook;
    else if (s.colorLook !== undefined) {
      learnReferenceFrames(session, s.colorLook);
      nextStyle.colorLook = s.colorLook;
    }
  }
  const nextSkill = {
    ...session.skillDraft,
    ...(body.skillDraft?.description !== undefined && { description: body.skillDraft.description }),
    ...(body.skillDraft?.instructions !== undefined && { instructions: body.skillDraft.instructions }),
  };
  const updated = ctx.repos.learnSessions.put({
    ...session,
    ...(body.name !== undefined && { name: body.name }),
    styleDraft: withoutLostPairings(nextStyle, session.styleDraft),
    skillDraft: nextSkill,
    ...((body.styleDraft || body.skillDraft) && { review: undefined }),
    updatedAt: now(),
  });
  ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(updated) });
  if (user && body.name !== undefined && body.name !== session.name) {
    logActivity(ctx, {
      projectId: null,
      actor: actorFor(user),
      type: "learn.updated",
      summary: `${user.name} renamed a Learn study to ${quote(updated.name || "Untitled")}`,
      data: { learnSessionId: updated.id },
    });
  }
  return updated;
}

export function deleteLearnSession(ctx: Ctx, session: LearnSession, user: User | null): void {
  ctx.repos.learnSessions.remove(session.id);
  ctx.db.afterCommit(() => {
    try { rmSync(ctx.paths.learnDir(session.id), { recursive: true, force: true }); } catch { /* best-effort */ }
    ctx.bus.publish({ type: "learn_session.deleted", learnSessionId: session.id });
  });
  if (user) {
    logActivity(ctx, {
      projectId: null,
      actor: actorFor(user),
      type: "learn.deleted",
      summary: `${user.name} deleted Learn study ${quote(session.name || session.id)}`,
      data: { learnSessionId: session.id },
    });
  }
}

// ---------------------------------------------------------------------------
// Video storage paths
// ---------------------------------------------------------------------------

export function learnVideoDir(ctx: Ctx, learnId: string, videoId: string): string {
  checkSafeId(videoId, "video");
  return join(ctx.paths.learnVideos(learnId), videoId);
}

export function learnVideoPosterPath(ctx: Ctx, learnId: string, videoId: string): string {
  return join(learnVideoDir(ctx, learnId, videoId), "poster.jpg");
}

export function learnVideoKeyFramePath(ctx: Ctx, learnId: string, videoId: string, frameId: string): string {
  checkSafeId(videoId, "video");
  checkSafeId(frameId, "frame");
  return join(ctx.paths.learnFrames(learnId), videoId, `${frameId}.jpg`);
}

export function learnPreviewImagePath(ctx: Ctx, learnId: string): string {
  return join(ctx.paths.learnPreview(learnId), "preview.png");
}

async function resolveLearnVideoSource(ctx: Ctx, learnId: string, videoId: string): Promise<string> {
  const dir = learnVideoDir(ctx, learnId, videoId);
  for (const ext of [".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mpg", ".mpeg"]) {
    const candidate = join(dir, `source${ext}`);
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile()) return candidate;
  }
  throw notFound("reference video file");
}

// ---------------------------------------------------------------------------
// Deterministic FFmpeg measurements & smart key-frame extraction
// ---------------------------------------------------------------------------

function median(values: number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

type Span = { start: number; end: number };

/** Longest internal gaps, merging overlapping cues and spans split at decode boundaries. */
function gapsBetween(spans: Span[]) {
  const gaps: Span[] = [];
  let end = 0;
  for (const span of spans) {
    if (end > 0 && round2(span.start) > round2(end)) gaps.push({ start: round2(end), end: round2(span.start) });
    end = Math.max(end, span.end);
  }
  return gaps.sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, 5);
}

type SpeechLine = Span & { text: string };

async function embeddedSpeech(file: string, through: number, signal: AbortSignal) {
  const cues = await run(resolveFfmpeg(), [
    "-nostdin", "-v", "error", ...LOCAL_MEDIA_INPUT, "-t", String(through), "-i", file,
    "-map", "0:s:0", "-f", "srt", "pipe:1",
  ], { signal, maxStdout: 1024 * 1024 });
  const seconds = (stamp: string) => stamp.replace(",", ".").split(":").reduce((sum, part) => 60 * sum + Number(part), 0);
  const lines: SpeechLine[] = [];
  for (const cue of cues.toString().split(/\r?\n\r?\n/)) {
    const m = /^(\d+:\d\d:\d\d,\d{3}) --> (\d+:\d\d:\d\d,\d{3}).*\r?\n([\s\S]+)/m.exec(cue);
    if (!m) continue;
    const start = seconds(m[1]!), end = Math.min(through, seconds(m[2]!));
    const text = spokenText([{ text: m[3]!.replace(/<[^>]+>/g, "") }]);
    if (text && end > start) lines.push({ start, end, text });
  }
  return lines;
}

async function localSpeech(ctx: Ctx, videoId: string, file: string, through: number, signal: AbortSignal) {
  // Reuse Scarlet's local reader and its scheduler. Studying a reference never starts a cloud transcription.
  const { provider } = await getReadBackProvider(ctx);
  if (provider?.name !== "whispercpp") return;
  const lane = whisperLane(ctx, provider.separateWhisperLane);
  return lane.run({ mediaId: videoId, kind: "transcript" }, signal, async () => {
    const dir = join(ctx.paths.tmp, `learn-audio-${randomUUID()}`);
    await mkdir(dir, { mode: 0o700 });
    try {
      const path = join(dir, "speech.wav");
      await extractWav(file, path, { duration: through, signal });
      const { segments } = await provider.transcribe({ path, duration: through, tmpDir: dir, signal });
      const lines: SpeechLine[] = [], spans: Span[] = [];
      for (const segment of segments) {
        const text = spokenText([segment]);
        const start = Math.max(0, segment.start), end = Math.min(segment.end, through);
        if (!text || end <= start) continue;
        lines.push({ start, end, text });
        // Local word clocks may round the last word past the sampled audio.
        const before = spans.length;
        for (const word of segment.words) {
          const from = Math.max(0, word.start), to = Math.min(through, word.end);
          if (to > from && spokenText([word])) spans.push({ start: from, end: to });
        }
        if (spans.length === before) spans.push({ start, end });
      }
      return { lines, spans };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

export function learnTranscriptPath(ctx: Ctx, learnId: string, videoId: string) {
  return join(learnVideoDir(ctx, learnId, videoId), "speech.txt");
}

async function speechGapSamples(ctx: Ctx, learnId: string, videoId: string, file: string, through: number,
  signal: AbortSignal): Promise<LearnVideoMeasurements["speechGaps"]> {
  const captions = await embeddedSpeech(file, through, signal).catch(() => {
    signal.throwIfAborted(); // No readable subtitle track is common.
    return [];
  });
  const transcript = captions.length ? undefined : await localSpeech(ctx, videoId, file, through, signal).catch(error => {
    signal.throwIfAborted();
    ctx.log(`[learn] local transcription unavailable for ${videoId}: ${clip(errorMessage(error))}`);
  });
  const lines = transcript?.lines ?? captions;
  if (lines.length) {
    // Keep words with this reference only, out of the study list, the initial prompt and the saved Style and Skill.
    const speech = lines.map(line => `[${round2(line.start)}–${round2(line.end)}] ${line.text}`).join("\n");
    const hasTranscript = await writeFile(learnTranscriptPath(ctx, learnId, videoId), speech, { mode: 0o600, signal })
      .then(() => true, () => false);
    signal.throwIfAborted();
    const spans = transcript?.spans ?? captions;
    return { source: transcript ? "local transcript" : "captions", through, hasTranscript,
      windows: gapsBetween(spans.sort((a, b) => a.start - b.start)) };
  }
  const spans: Span[] = [];
  for (let start = 0; start < through; start += 60) {
    spans.push(...await speechActivity(file, start, Math.min(through, start + 60), signal));
  }
  return { source: "voice activity", through, windows: gapsBetween(spans) };
}

async function measureLoudness(filePath: string, analyzedSeconds: number, signal?: AbortSignal) {
  const measurements: Partial<LearnVideoMeasurements> = {};
  // Integrated loudness / LRA / true peak via ebur128 (parse strictly from Summary: block).
  let inSummary = false;
  let integratedLufs: number | undefined;
  let loudnessRangeLu: number | undefined;
  let truePeakDbfs: number | undefined;
  try {
    await run(
      resolveFfmpeg(),
      [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "info",
        ...LOCAL_MEDIA_INPUT,
        "-t",
        String(analyzedSeconds),
        "-i",
        filePath,
        "-vn",
        "-af",
        "ebur128=peak=true",
        "-f",
        "null",
        "-",
      ],
      {
        signal,
        onStderrLine(line) {
          if (/\bSummary:\s*$/.test(line)) {
            inSummary = true;
            return;
          }
          if (!inSummary) return;
          const iMatch = /\bI:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*LUFS/.exec(line);
          if (iMatch) integratedLufs = Number(iMatch[1]);
          const lraMatch = /\bLRA:\s*([0-9]+(?:\.[0-9]+)?)\s*LU\b/.exec(line);
          if (lraMatch) loudnessRangeLu = Number(lraMatch[1]);
          const peakMatch = /\bPeak:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*dBFS/.exec(line);
          if (peakMatch) truePeakDbfs = Number(peakMatch[1]);
        },
      },
    );
    if (integratedLufs !== undefined && Number.isFinite(integratedLufs)) measurements.integratedLufs = round1(integratedLufs);
    if (loudnessRangeLu !== undefined && Number.isFinite(loudnessRangeLu)) measurements.loudnessRangeLu = round1(loudnessRangeLu);
    if (truePeakDbfs !== undefined && Number.isFinite(truePeakDbfs)) measurements.truePeakDbfs = round1(truePeakDbfs);
  } catch {
    // Best-effort loudness measurement.
  }
  return measurements;
}

async function measureReferenceVideo(
  filePath: string,
  analyzedSeconds: number,
  hasAudio: boolean,
  signal?: AbortSignal,
): Promise<{ measurements: LearnVideoMeasurements; sceneTimes: number[] }> {
  const sceneTimes: number[] = [];
  // The sound is one light pass beside the pictures, which take far longer to decode.
  const loudness = hasAudio ? measureLoudness(filePath, analyzedSeconds, signal) : undefined;

  // 1. Scene cuts via downscaled select + showinfo (reads stderr line by line).
  try {
    await run(
      resolveFfmpeg(),
      [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "info",
        ...LOCAL_MEDIA_INPUT,
        "-t",
        String(analyzedSeconds),
        "-i",
        filePath,
        "-an",
        "-vf",
        "scale=320:-2,select='gt(scene,0.32)',showinfo",
        "-f",
        "null",
        "-",
      ],
      {
        signal,
        onStderrLine(line) {
          const m = /pts_time:([0-9]+(?:\.[0-9]+)?)/.exec(line);
          if (m) {
            const t = Number(m[1]);
            if (Number.isFinite(t) && t > 0.2) sceneTimes.push(t);
          }
        },
      },
    );
  } catch {
    // Scene measurement is best-effort: keep video ready even if a weird codec skips scene detection.
  }

  // Filter closely clustered cuts (< 0.4s apart) caused by flash transitions.
  const dedupedScenes: number[] = [];
  for (const t of sceneTimes) {
    if (!dedupedScenes.length || t - dedupedScenes.at(-1)! >= 0.4) dedupedScenes.push(t);
  }
  const shotLengths: number[] = [];
  let prev = 0;
  for (const t of dedupedScenes) {
    if (t > prev) shotLengths.push(t - prev);
    prev = t;
  }
  if (analyzedSeconds > prev) shotLengths.push(analyzedSeconds - prev);

  const measurements: LearnVideoMeasurements = {
    sceneCount: dedupedScenes.length,
    cutsPerMinute: round1((dedupedScenes.length / analyzedSeconds) * 60),
    ...(shotLengths.length && { medianShotSeconds: round2(median(shotLengths)!) }),
  };

  Object.assign(measurements, await loudness);

  return { measurements, sceneTimes: dedupedScenes };
}

function chooseKeyFrameTargets(duration: number, sceneTimes: number[]): Array<{ time: number; label: string }> {
  if (!duration || duration <= 0.4) return [{ time: 0, label: "Frame 1" }];
  const picked: Array<{ time: number; label: string }> = [];
  const add = (t: number, label: string, minGap = 1.5) => {
    const clamped = Math.max(0, Math.min(Math.max(0, duration - 0.15), round2(t)));
    if (picked.some(p => Math.abs(p.time - clamped) < minGap)) return;
    picked.push({ time: clamped, label });
  };

  // Opening hook / title area
  add(Math.min(2, duration * 0.12), "Opening", 0.4);
  if (duration >= 12) add(Math.min(10, duration * 0.16), "Early frame");

  // Middle visual changes (prefer scene transitions offset slightly into the new shot so graphics/titles have settled)
  const midStart = duration * 0.18;
  const midEnd = duration * 0.86;
  const midScenes = sceneTimes
    .filter(t => t >= midStart && t <= midEnd)
    .map(t => Math.min(duration - 0.2, t + 0.6));
  const wantMid = duration >= 30 ? 4 : duration >= 8 ? 2 : 1;
  const minGap = Math.max(1.5, (midEnd - midStart) / (wantMid + 1.5));
  let midCount = 0;
  if (midScenes.length) {
    const step = Math.max(1, Math.floor(midScenes.length / wantMid));
    for (let i = 0; i < midScenes.length && midCount < wantMid; i += step) {
      const before = picked.length;
      add(midScenes[i]!, `Scene ${midCount + 1}`, minGap);
      if (picked.length > before) midCount++;
    }
  }
  // Fill remaining middle slots evenly if few scene changes occurred
  for (let i = 1; midCount < wantMid && i <= wantMid; i++) {
    const t = midStart + ((midEnd - midStart) * i) / (wantMid + 1);
    const before = picked.length;
    add(t, `Moment ${midCount + 1}`, Math.max(0.8, minGap * 0.6));
    if (picked.length > before) midCount++;
  }

  // Closing / outro area
  if (duration >= 15) add(duration - Math.min(12, duration * 0.1), "Closing");
  if (duration >= 4) add(duration - Math.min(3, duration * 0.05), "Outro", 0.8);

  return picked.sort((a, b) => a.time - b.time).slice(0, 8);
}

function updateVideoInSession(
  ctx: Ctx,
  learnId: string,
  videoId: string,
  updater: (video: LearnVideo) => LearnVideo,
): LearnSession | null {
  return ctx.db.transaction(() => {
    const current = ctx.repos.learnSessions.get(learnId);
    if (!current) return null;
    if (!current.videos.some(v => v.id === videoId)) return null;
    const updated = ctx.repos.learnSessions.put({
      ...current,
      videos: current.videos.map(v => (v.id === videoId ? updater(v) : v)),
      updatedAt: now(),
    });
    ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(updated) });
    return updated;
  }, "immediate")();
}

function frameColor(color?: PictureColor) {
  return { log: logConversionOf(color), hdr: color?.hdr, sdrLook: color?.sdrLook };
}

/** Read two frames at a time, leaving the shared queue's reserved slot for the editor.
 * Keep target order even when a later frame finishes first or a decode fails. */
async function extractLearnKeyFrames(ctx: Ctx, filePath: string, frameDir: string, targets: ReturnType<typeof chooseKeyFrameTargets>, color?: PictureColor) {
  const signal = ctx.shutdown;
  const lane = pictureLane(ctx);
  const pending = targets.entries();
  const frames: LearnVideoKeyFrame[] = [];
  const worker = async () => {
    for (const [index, target] of pending) {
      if (signal.aborted) return;
      try {
        const buf = await lane.run(signal => ctx.render.extractFrame(filePath, target.time, { width: 1280, signal, ...frameColor(color) }),
          { priority: "background", signal });
        if (signal.aborted) return;
        const id = newId("lf");
        await writeFile(join(frameDir, `${id}.jpg`), buf, { mode: 0o600, signal });
        frames[index] = { id, ...target };
      } catch {
        if (signal.aborted) return;
        // One unreadable frame doesn't prevent the others from being saved.
      }
    }
  };
  await editorFirst.run(() => true, () => Promise.all([worker(), worker()]));
  return frames.filter(Boolean);
}

async function prepareLearnVideo(ctx: Ctx, learnId: string, videoId: string, filePath: string): Promise<void> {
  const signal = ctx.shutdown;
  const started = Date.now();
  const stopSpeech = new AbortController();
  let speech: Promise<LearnVideoMeasurements["speechGaps"]> | undefined;
  try {
    const lane = pictureLane(ctx);
    const probed = await lane.run(signal => ctx.render.probeMedia(filePath, signal), { priority: "background", signal });
    const duration = probed.duration ?? 0;
    const info = await stat(filePath).catch(() => null);
    const hasAudio = probed.hasAudio;

    // 1. Poster frame (reuse if a previous interrupted run already extracted it)
    const posterPath = learnVideoPosterPath(ctx, learnId, videoId);
    const posterTime = duration > 1.5 ? Math.min(duration * 0.15, 3) : Math.max(0, duration * 0.5);
    let posterUpdatedAt: string | undefined;
    const existingPoster = await stat(posterPath).catch(() => null);
    if (existingPoster?.isFile() && existingPoster.size > 0) {
      posterUpdatedAt = existingPoster.mtime.toISOString();
    } else {
      try {
        const posterBuf = await lane.run(signal => ctx.render.extractFrame(filePath, posterTime, { width: 640, signal, ...frameColor(probed.color) }),
          { priority: "background", signal });
        await writeFile(posterPath, posterBuf, { mode: 0o600 });
        posterUpdatedAt = now();
      } catch {
        // Video still works even if poster extraction fails.
      }
    }
    if (signal.aborted) return;

    // 2. Measurements share the same bounded sample.
    const through = Math.max(0.1, Math.min(duration || MAX_ANALYSIS_SECONDS, MAX_ANALYSIS_SECONDS));
    const { measurements, sceneTimes } = await lane.run(async turn => {
      // Speech needs nothing the pictures say, so it is heard while they are read. It starts with this video's turn,
      // which keeps a study's other videos from all being heard at once.
      if (hasAudio) speech ??= speechGapSamples(ctx, learnId, videoId, filePath, through, AbortSignal.any([signal, stopSpeech.signal]))
        .catch(() => undefined);
      const measured = await measureReferenceVideo(filePath, through, hasAudio, turn);
      turn.throwIfAborted();
      return measured;
    }, { priority: "background", signal });
    if (signal.aborted) return;

    // 3. Smart key frames (for agent & Compare view)
    const frameDir = join(ctx.paths.learnFrames(learnId), videoId);
    await mkdir(frameDir, { recursive: true, mode: 0o700 });
    const keyFrames = await extractLearnKeyFrames(ctx, filePath, frameDir, chooseKeyFrameTargets(duration, sceneTimes), probed.color);
    if (signal.aborted) return;

    // Two stills on either side of a moving transition look just like a cut. Keep the samples between them.
    let closingSheet: LearnVideo["closingSheet"];
    if (duration > 0) {
      try {
        const start = Math.max(0, duration - 12);
        const sheet = await lane.run(signal => contactSheet(filePath, { start, end: duration }, {
          origin: 0, fps: probed.fps || 30, count: 36, mode: "uniform", signal, ...frameColor(probed.color),
        }), { priority: "background", signal });
        if (sheet.timestamps.length > 1) {
          const frameId = newId("lf");
          await writeFile(join(frameDir, frameId + ".jpg"), Buffer.from(sheet.jpeg, "base64"), { mode: 0o600, signal });
          closingSheet = { frameId, timestamps: sheet.timestamps.map(round2) };
        }
      } catch {
        if (signal.aborted) return;
        // Stills and direct clip inspection remain available for unsupported media.
      }
    }
    // The picture lane is free while local recognition finishes.
    const speechGaps = await speech;
    if (signal.aborted) return;
    if (speechGaps) measurements.speechGaps = speechGaps;
    updateVideoInSession(ctx, learnId, videoId, v => ({
      ...v,
      closingSheet,
      duration,
      fps: probed.fps || undefined,
      width: probed.width,
      height: probed.height,
      hasAudio,
      size: info?.size ?? v.size,
      status: "ready",
      error: undefined,
      posterUpdatedAt,
      measurements,
      keyFrames,
    }));
    ctx.log(`[learn] ${learnId}/${videoId} ready (${Math.round(duration)}s, ${keyFrames.length} frames) in ${humanDuration(Date.now() - started)}`);
  } catch (error) {
    stopSpeech.abort();
    await speech;
    if (signal.aborted) return;
    const msg = clip(errorMessage(error), 260) || "Couldn't read that video.";
    ctx.log(`[learn] ${learnId}/${videoId} failed: ${msg}`);
    updateVideoInSession(ctx, learnId, videoId, v => ({
      ...v,
      status: "failed",
      error: msg,
    }));
  } finally {
    stopSpeech.abort();
    await speech;
  }
}

/** Keep the set of examples fixed while a study is reading them, including during a question. */
function checkVideoChange(ctx: Ctx, learnId: string) {
  const running = latestLearnEdit(ctx, learnId);
  if (running && !FINISHED_TASK.has(running.state)) throw conflict("learn_running", "Wait for Scarlet to finish studying.");
}

async function saveLearnVideo(
  ctx: Ctx,
  learnId: string,
  fileName: string,
  writeSource: (dest: string) => Promise<number>,
  originalFor?: string,
): Promise<{ video: LearnVideo; learnSession: LearnSession }> {
  const safeName = attachmentName(fileName || "reference.mp4");
  const rawExt = extname(safeName).toLowerCase();
  const ext = [".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mpg", ".mpeg"].includes(rawExt) ? rawExt : ".mp4";
  const videoId = newId("lv");
  const dir = learnVideoDir(ctx, learnId, videoId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dest = join(dir, `source${ext}`);

  try {
    const size = await writeSource(dest);
    const video: LearnVideo = {
      id: videoId,
      name: safeName,
      originalFor,
      source: "upload",
      size,
      status: "preparing",
      keyFrames: [],
      createdAt: now(),
    };
    const learnSession = ctx.db.transaction(() => {
      const current = ctx.repos.learnSessions.get(learnId);
      if (!current) throw notFound(`learn session ${learnId}`);
      checkVideoChange(ctx, learnId);
      if (current.videos.length >= MAX_VIDEOS_PER_SESSION) {
        throw badRequest("too_many_videos", `Add up to ${MAX_VIDEOS_PER_SESSION} videos per study.`);
      }
      if (originalFor && (!current.videos.some(v => v.id === originalFor && !v.originalFor)
          || current.videos.some(v => v.originalFor === originalFor))) {
        throw conflict("invalid_original", "Choose a finished video without an original recording.");
      }
      const updated = ctx.repos.learnSessions.put({
        ...current,
        review: undefined,
        needsStudy: true,
        videos: [...current.videos, video],
        updatedAt: now(),
      });
      ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(updated) });
      return updated;
    }, "immediate")();

    trackPrep(ctx, learnId, videoId, prepareLearnVideo(ctx, learnId, videoId, dest));
    return { video, learnSession };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function addLearnVideoFromStream(
  ctx: Ctx,
  learnId: string,
  fileName: string,
  stream: ReadableStream<Uint8Array> | Buffer,
  signal?: AbortSignal,
): Promise<{ video: LearnVideo; learnSession: LearnSession }> {
  const existing = ctx.repos.learnSessions.get(learnId);
  if (!existing) throw notFound(`learn session ${learnId}`);
  if (existing.videos.length >= MAX_VIDEOS_PER_SESSION) {
    throw badRequest("too_many_videos", `Add up to ${MAX_VIDEOS_PER_SESSION} reference videos per study.`);
  }
  await assertDiskSpace(ctx.paths.learnLibrary, MIN_FREE_BYTES, "add this reference video", ctx.options.env);

  return saveLearnVideo(ctx, learnId, fileName, async dest => {
    if (Buffer.isBuffer(stream)) {
      if (stream.byteLength > MAX_LEARN_VIDEO_BYTES) throw new HttpError(413, "video_too_large", "Reference videos can be up to 1.5 GB.");
      await writeFile(dest, stream, { mode: 0o600, signal });
    } else {
      let bytes = 0;
      const reader = stream.getReader();
      const nodeReadable = new Readable({
        async read() {
          try {
            const { done, value } = await reader.read();
            if (done) {
              this.push(null);
              return;
            }
            bytes += value.byteLength;
            if (bytes > MAX_LEARN_VIDEO_BYTES) {
              this.destroy(new HttpError(413, "video_too_large", "Reference videos can be up to 1.5 GB."));
              return;
            }
            this.push(value);
          } catch (err) {
            this.destroy(err as Error);
          }
        },
      });
      await pipeline(nodeReadable, createWriteStream(dest, { mode: 0o600 }), { signal });
    }
    return (await stat(dest)).size;
  });
}

export async function addLearnVideoFromPath(
  ctx: Ctx,
  learnId: string,
  localPath: string,
  signal?: AbortSignal,
  originalFor?: string,
): Promise<{ video: LearnVideo; learnSession: LearnSession }> {
  const existing = ctx.repos.learnSessions.get(learnId);
  if (!existing) throw notFound(`learn session ${learnId}`);
  if (existing.videos.length >= MAX_VIDEOS_PER_SESSION) {
    throw badRequest("too_many_videos", `Add up to ${MAX_VIDEOS_PER_SESSION} reference videos per study.`);
  }
  const info = await stat(localPath).catch(() => null);
  if (!info?.isFile()) throw notFound("video file");
  // Local recordings can exceed the web upload limit. Reserve room as we copy if the disk can't clone them.
  const checkSpace = (remaining: number) => assertDiskSpace(ctx.paths.learnLibrary, MIN_FREE_BYTES + remaining, "add this reference video", ctx.options.env);
  await checkSpace(0);

  return saveLearnVideo(ctx, learnId, basename(localPath), async dest => {
    await cloneOrSteadyCopy(localPath, dest, signal, { checkSpace });
    signal?.throwIfAborted();
    return info.size;
  }, originalFor);
}

function downloadAndPrepareLearnUrl(ctx: Ctx, learnId: string, videoId: string, url: string, durationHint?: number): Promise<void> {
  return (async () => {
    const dir = learnVideoDir(ctx, learnId, videoId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const dest = join(dir, "source.mp4");
    try {
      const to = Math.min(durationHint && durationHint > 0 ? durationHint : MAX_PART_SECONDS, MAX_PART_SECONDS);
      const { part } = await saveWebVideoPart(ctx, `learn_${learnId}`, url, { from: 0, to, height: 720 }, ctx.shutdown);
      const bytes = await readWebVideoPart(`learn_${learnId}`, part.id);
      if (ctx.shutdown.aborted) return;
      await writeFile(dest, bytes, { mode: 0o600 });
      await prepareLearnVideo(ctx, learnId, videoId, dest);
    } catch (error) {
      if (ctx.shutdown.aborted) return;
      const msg = clip(errorMessage(error), 260) || "Couldn't download that video.";
      ctx.log(`[learn] ${learnId}/${videoId} download failed: ${msg}`);
      updateVideoInSession(ctx, learnId, videoId, v => ({ ...v, status: "failed", error: msg }));
    }
  })();
}

/** Resume reference videos left in `preparing` after a Scarlet restart or crash. */
export function recoverLearnVideos(ctx: Ctx): void {
  if (ctx.shutdown.aborted) return;
  const map = prepMap(ctx);
  for (const session of ctx.repos.learnSessions.select()) {
    for (const video of session.videos) {
      if (video.status !== "preparing") continue;
      const key = `${session.id}:${video.id}`;
      if (map.has(key)) continue;
      trackPrep(ctx, session.id, video.id, (async () => {
        try {
          const source = await resolveLearnVideoSource(ctx, session.id, video.id).catch(() => null);
          if (source) {
            ctx.log(`[learn] resuming interrupted video preparation ${session.id}/${video.id}`);
            await prepareLearnVideo(ctx, session.id, video.id, source);
          } else if (video.source === "url" && video.sourceUrl) {
            ctx.log(`[learn] resuming interrupted reference video download ${session.id}/${video.id}`);
            await downloadAndPrepareLearnUrl(ctx, session.id, video.id, video.sourceUrl, video.duration);
          } else {
            updateVideoInSession(ctx, session.id, video.id, v => ({
              ...v,
              status: "failed",
              error: "The video upload didn’t finish before Scarlet closed. Add it again.",
            }));
          }
        } catch (err) {
          if (ctx.shutdown.aborted) return;
          ctx.log(`[learn] couldn’t recover ${session.id}/${video.id}: ${errorMessage(err)}`);
        }
      })());
    }
  }
}

export async function addLearnVideoFromUrl(
  ctx: Ctx,
  learnId: string,
  rawUrl: string,
  signal: AbortSignal,
): Promise<{ video: LearnVideo; learnSession: LearnSession }> {
  if (!ctx.repos.learnSessions.get(learnId)) throw notFound(`learn session ${learnId}`);
  const about = await aboutWebVideo(ctx, rawUrl, signal);
  const videoId = newId("lv");
  const video: LearnVideo = {
    id: videoId,
    name: about.title.slice(0, 200) || "Reference video",
    source: "url",
    sourceUrl: about.url,
    duration: about.duration,
    width: about.width,
    height: about.height,
    status: "preparing",
    keyFrames: [],
    createdAt: now(),
  };

  const added = ctx.db.transaction(() => {
    const current = ctx.repos.learnSessions.get(learnId);
    if (!current) throw notFound(`learn session ${learnId}`);
    checkVideoChange(ctx, learnId);
    // After one of its links fails, a message is sent again with all of them, and the study has the others already.
    const same = current.videos.find(v => v.sourceUrl === about.url && v.status !== "failed");
    if (same) return { video: same, learnSession: current };
    if (current.videos.length >= MAX_VIDEOS_PER_SESSION) {
      throw badRequest("too_many_videos", `Add up to ${MAX_VIDEOS_PER_SESSION} reference videos per study.`);
    }
    const updated = ctx.repos.learnSessions.put({
      ...current,
      videos: [...current.videos, video],
      review: undefined,
      needsStudy: true,
      updatedAt: now(),
    });
    ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(updated) });
    return { video, learnSession: updated };
  }, "immediate")();

  if (added.video === video) trackPrep(ctx, learnId, videoId, downloadAndPrepareLearnUrl(ctx, learnId, videoId, about.url, about.duration));
  return added;
}

export function deleteLearnVideo(ctx: Ctx, learnId: string, videoId: string): LearnSession {
  checkSafeId(videoId, "video");
  const updated = ctx.db.transaction(() => {
    const current = ctx.repos.learnSessions.get(learnId);
    if (!current) throw notFound(`learn session ${learnId}`);
    checkVideoChange(ctx, learnId);
    const video = current.videos.find(v => v.id === videoId);
    if (!video) throw notFound(`video ${videoId}`);
    const look = current.styleDraft.colorLook;
    const discarded = current.videos.filter(v => v.id === videoId || v.originalFor === videoId);
    const removed = new Set(discarded.flatMap(v => v.keyFrames.map(frame => frame.id)));
    const next = ctx.repos.learnSessions.put({
      ...current,
      videos: current.videos.filter(v => !discarded.includes(v)),
      review: undefined,
      needsStudy: current.videos.length > discarded.length,
      ...(look?.references && { styleDraft: { ...current.styleDraft,
        colorLook: { ...look, references: look.references.filter(ref => !removed.has(ref.assetId)) },
      } }),
      updatedAt: now(),
    });
    ctx.db.afterCommit(() => {
      for (const { id } of discarded) {
        void rm(learnVideoDir(ctx, learnId, id), { recursive: true, force: true }).catch(() => undefined);
        void rm(join(ctx.paths.learnFrames(learnId), id), { recursive: true, force: true }).catch(() => undefined);
      }
      ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(next) });
    });
    return next;
  }, "immediate")();
  return updated;
}

// ---------------------------------------------------------------------------
// Agent inspection helpers (frame, clip, audio)
// ---------------------------------------------------------------------------

export async function extractLearnVideoFrame(
  ctx: Ctx,
  learnId: string,
  videoId: string,
  time: number,
  width = 1280,
  signal?: AbortSignal,
): Promise<Buffer> {
  const file = await resolveLearnVideoSource(ctx, learnId, videoId);
  const clampedWidth = Math.max(160, Math.min(1920, Math.round(width)));
  return pictureLane(ctx).run(async signal => {
    const { color, duration } = await ctx.render.probeMedia(file, signal);
    // A time past the end shows the last picture, as a recording's own frames do.
    const at = Math.max(0, duration > 0 ? Math.min(time, duration) : time);
    return ctx.render.extractFrame(file, at, { width: clampedWidth, signal, ...frameColor(color) });
  }, { signal, thumbnail: true });
}

export async function extractLearnVideoClip(
  ctx: Ctx,
  learnId: string,
  videoId: string,
  from: number,
  to: number,
  opts: { slow?: number } = {},
  signal?: AbortSignal,
): Promise<Buffer> {
  const file = await resolveLearnVideoSource(ctx, learnId, videoId);
  const start = Math.max(0, from);
  const len = Math.min(MAX_CLIP_SECONDS, Math.max(0.25, to - start));
  const slow = Math.max(1, Math.min(4, Math.round(opts.slow ?? 1)));
  const dir = join(ctx.paths.tmp, `learn-clip-${randomUUID()}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    // As a recording's clip is made: at the video's own frame rate, with full sound, two minutes took about a third of
    // all the sound and video one Google conversation opens.
    return await pictureLane(ctx).run(async signal => {
      const { color, duration, hasAudio } = await ctx.render.probeMedia(file, signal);
      // Asked for more than is left, the clip ends with the video.
      const end = duration > start ? Math.min(start + len, duration) : start + len;
      const { mp4 } = await watchClip(file, { start, end }, { origin: start, clock: "source", slow, tempDir: dir, signal,
        ...(!hasAudio && { audio: false }), ...frameColor(color) });
      return mp4;
    }, { signal });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function extractLearnVideoAudio(
  ctx: Ctx,
  learnId: string,
  videoId: string,
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const file = await resolveLearnVideoSource(ctx, learnId, videoId);
  const start = Math.max(0, from);
  // At 60 fps a page is only 200 ms. Extending its sound would overlap the next page.
  const len = Math.min(MAX_CLIP_SECONDS, to - start);
  if (!(len > 0)) throw badRequest("bad_range", "Choose a positive audio window.");
  const dir = join(ctx.paths.tmp, `learn-audio-${randomUUID()}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const out = join(dir, "audio.wav");
  try {
    await extractWav(file, out, { start, duration: len, signal });
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Style preview & graphic thumbnails for Learn drafts
// ---------------------------------------------------------------------------

export async function renderLearnPreview(
  ctx: Ctx,
  learnId: string,
  body: LearnPreviewRenderRequest,
  signal?: AbortSignal,
): Promise<{
  learnSession?: LearnSession;
  preview?: StyleGuideRecord["preview"];
  missingFonts: Array<{ family: string; weight?: string; style?: string }>;
  jpeg?: string;
}> {
  const existing = ctx.repos.learnSessions.get(learnId);
  if (!existing) throw notFound(`learn session ${learnId}`);

  const width = body.width ?? PREVIEW_WIDTH;
  const height = body.height ?? PREVIEW_HEIGHT;
  const at = body.at ?? 0.5;
  const previewDir = ctx.paths.learnPreview(learnId);
  const staging = `${previewDir}.${randomUUID()}`;
  await mkdir(staging, { recursive: true, mode: 0o700 });
  let swapped = false;

  try {
    const html = await adoptLinkedFiles(body.html, staging, [ctx.paths.learnLibrary, ctx.paths.styleGuidesLibrary]);
    await convertUnreadablePictures(ctx, staging, signal);
    const page = join(staging, "index.html");
    await writeFile(page, html, "utf8");

    const drawn = await renderGraphicStill({
      htmlFile: page,
      width,
      height,
      time: at,
      outputWidth: Math.min(width, PREVIEW_OUTPUT_WIDTH),
      chromePath: chrome(ctx),
      signal,
    });
    if (drawn.missingFonts.length) {
      return { missingFonts: drawn.missingFonts };
    }

    const pngPath = join(staging, "preview.png");
    await writeFile(pngPath, drawn.png, { mode: 0o600 });
    const jpeg = await ctx.render
      .extractFrame(pngPath, 0, { width: 960, signal })
      .then(buf => buf.toString("base64"))
      .catch(() => undefined);

    await mkdir(dirname(previewDir), { recursive: true, mode: 0o700 });
    await swapInFolder(staging, previewDir, line => ctx.log(`[learn] ${learnId} preview: ${line}`));
    swapped = true;

    const preview = { updatedAt: now(), width, height };
    const saved = ctx.db.transaction(() => {
      const current = ctx.repos.learnSessions.get(learnId);
      if (!current) throw notFound(`learn session ${learnId}`);
      const next = ctx.repos.learnSessions.put({
        ...current,
        styleDraft: { ...current.styleDraft, preview },
        updatedAt: now(),
      });
      ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(next) });
      return next;
    }, "immediate")();

    return { learnSession: saved, preview, missingFonts: [], ...(jpeg && { jpeg }) };
  } finally {
    if (!swapped) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function learnGraphicThumbnail(
  ctx: Ctx,
  learnId: string,
  graphicId: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  checkSafeId(graphicId, "graphic");
  const session = ctx.repos.learnSessions.get(learnId);
  if (!session) throw notFound(`learn session ${learnId}`);
  const graphic = session.styleDraft.graphics.find(g => g.id === graphicId);
  if (!graphic?.html?.trim()) throw notFound(`graphic ${graphicId}`);

  const dir = ctx.paths.learnGraphics(learnId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const cachePath = join(dir, `${graphicId}.png`);
  const htmlHashPath = join(dir, `${graphicId}.hash`);
  const width = graphic.width ?? PREVIEW_WIDTH;
  const height = graphic.height ?? PREVIEW_HEIGHT;
  const time = graphic.duration ? Math.min(graphic.duration * 0.5, 1.5) : 0.6;
  // The picture is of this page, at this size and this moment: a change to any of them draws it again.
  const stamp = createHash("sha256").update(`${width}x${height}@${time}\0${graphic.html}`).digest("hex");
  const prevStamp = await readFile(htmlHashPath, "utf8").catch(() => "");
  if (prevStamp === stamp) {
    const cached = await readFile(cachePath).catch(() => null);
    if (cached) return cached;
  }

  const staging = join(ctx.paths.tmp, `learn-thumb-${randomUUID()}`);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    const html = await adoptLinkedFiles(graphic.html, staging, [ctx.paths.learnLibrary, ctx.paths.styleGuidesLibrary]);
    await convertUnreadablePictures(ctx, staging, signal);
    const page = join(staging, "index.html");
    await writeFile(page, html, "utf8");
    const drawn = await renderGraphicStill({
      htmlFile: page,
      width,
      height,
      time,
      outputWidth: GRAPHIC_THUMB_WIDTH,
      chromePath: chrome(ctx),
      signal,
    });
    await writeFile(cachePath, drawn.png, { mode: 0o600 });
    await writeFile(htmlHashPath, stamp, "utf8");
    return drawn.png;
  } catch (err) {
    if (err instanceof ChromeNotFound) throw notFound("graphic preview");
    throw err;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Agent draft saving & atomic Publish to Library (@style + /skill)
// ---------------------------------------------------------------------------

export function applyLearnTaskDraft(ctx: Ctx, learnId: string, draft: TaskLearnDraft, videoIds?: string[]): LearnSession {
  const current = ctx.repos.learnSessions.get(learnId);
  if (!current) throw notFound(`learn session ${learnId}`);

  let review: LearnSession["review"];
  if (draft.review) {
    const ready = current.videos.filter(v => v.status === "ready" && (!videoIds?.length || videoIds.includes(v.id)));
    const finished = new Set(ready.filter(v => !v.originalFor).map(v => v.id));
    const paired = new Set(ready.map(v => v.originalFor));
    review = { ...draft.review, finishedCount: finished.size };
    for (const choice of draft.review.choices) {
      if (new Set(choice.videoIds).size !== choice.videoIds.length ||
          choice.videoIds.some(id => !finished.has(id) || (choice.fromOriginal && !paired.has(id)))) {
        throw badRequest("invalid_learn_evidence", "Cite each studied finished video once per rule. For comparisons, cite only those with a studied original.");
      }
    }
  }
  const nextStyle = { ...current.styleDraft };
  if (draft.style) {
    const s = draft.style;
    if (s.description !== undefined) nextStyle.description = s.description.trim();
    if (s.instructions !== undefined) nextStyle.instructions = s.instructions;
    if (s.transitions !== undefined) nextStyle.transitions = s.transitions;
    if (s.sounds !== undefined) nextStyle.sounds = s.sounds;
    if (s.graphics !== undefined) {
      const prevHtml = new Map(current.styleDraft.graphics.map(g => [g.id, g.html]));
      nextStyle.graphics = s.graphics.map(g =>
        StyleGuideGraphic.parse({
          ...g,
          html: g.html ?? prevHtml.get(g.id),
        }),
      );
    }
    if (s.captionStyle === null) delete nextStyle.captionStyle;
    else if (s.captionStyle !== undefined) {
      if (Object.keys(s.captionStyle).length) nextStyle.captionStyle = s.captionStyle;
      else delete nextStyle.captionStyle;
    }
    if (s.colorLook === null) delete nextStyle.colorLook;
    else if (s.colorLook !== undefined) {
      learnReferenceFrames(current, s.colorLook, videoIds);
      nextStyle.colorLook = s.colorLook;
    }
  }

  const nextSkill = {
    ...current.skillDraft,
    ...(draft.skill?.description !== undefined && { description: draft.skill.description.trim() }),
    ...(draft.skill?.instructions !== undefined && { instructions: draft.skill.instructions }),
  };

  // Scarlet's suggested name only names an untitled study: one the editor named, or saved under a name, keeps it.
  const nextName = current.name || (draft.name ?? "");

  const updated = ctx.repos.learnSessions.put({
    ...current,
    name: nextName,
    styleDraft: nextStyle,
    skillDraft: nextSkill,
    ...((draft.style || draft.skill) && { needsStudy: false, review: undefined }),
    ...(review && { review }),
    updatedAt: now(),
  });
  ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(updated) });
  return updated;
}

/** Where a text calls the style of this name. */
const styleMention = (name: string) => new RegExp(`(^|[^a-zA-Z0-9_-])@${name}(?![a-zA-Z0-9_-])`, "gi");

function skillMarkdown(name: string, style: string, description: string, instructions: string): string {
  const cleanDesc = (description.trim() || `Editing workflow learned from reference videos using @${style}.`).replace(/[\r\n]+/g, " ");
  const cleanBody = instructions.trim();
  const hasStyleMention = styleMention(style).test(cleanBody);
  const bodyWithStyle = hasStyleMention
    ? cleanBody
    : `${cleanBody ? `${cleanBody}\n\n` : ""}Apply the linked @${style} style for graphics, captions, transitions, sounds, and color.`;
  return [
    "---",
    `name: ${name}`,
    `description: ${JSON.stringify(cleanDesc)}`,
    'category: "Learned styles"',
    "---",
    "",
    bodyWithStyle,
    "",
  ].join("\n");
}

function uniqueSkillName(ctx: Ctx, base: string): string {
  const taken = new Set(ctx.repos.skills.select("1=1", []).map(s => s.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/** How long after a save its own preview copy may still touch the saved style. */
const SAVE_SETTLES_MS = 15_000;

/**
 * What the study last wrote to its saved style and skill. One saved before Scarlet kept that has the skill's in the
 * skill's history, and the style's in the style itself when nothing has changed it since. A style changed since has
 * nothing to tell Learn's changes from the editor's by, so the editor's stand.
 */
function lastSaveOf(ctx: Ctx, session: LearnSession, style: StyleGuideRecord | undefined, skill: Skill | undefined, learnStyle: LearnStyleValues): LearnLastSave {
  if (session.lastSave) return session.lastSave;
  const savedAt = session.savedAt ?? "";
  const untouched = style && Date.parse(style.updatedAt ?? "") - Date.parse(savedAt) <= SAVE_SETTLES_MS;
  const styleBase = untouched
    ? {
        description: style.description,
        instructions: style.instructions,
        ...(style.captionStyle && { captionStyle: style.captionStyle }),
        transitions: style.transitions,
        graphics: style.graphics,
        sounds: style.sounds,
        ...(style.colorLook && { colorLook: style.colorLook }),
        ...(style.preview && { preview: style.preview }),
      }
    : { ...learnStyle, ...(session.styleDraft.preview && { preview: session.styleDraft.preview }) };
  const written = skill && ctx.repos.skillVersions.list(skill.id).findLast(v => v.createdAt && v.createdAt <= savedAt)?.content;
  return {
    style: styleBase,
    skill: written !== undefined
      ? { description: parseFrontmatter(written).description ?? skill!.description, content: written }
      : { description: skill?.description ?? "", content: skill?.content ?? "" },
  };
}

type PreparedStill = { asset: StyleGuideAsset; folder: string; installed?: string };

/** Copy outside SQLite. Only atomic directory moves happen inside the save transaction. */
async function withLearnStills<T>(ctx: Ctx, session: LearnSession, publish: (stills: Map<string, PreparedStill>) => T): Promise<T> {
  const frames = learnReferenceFrames(session, session.styleDraft.colorLook);
  const prepared = new Map<string, PreparedStill>();
  if (session.styleGuideId && frames.size) {
    const existing = ctx.repos.styleGuides.get(session.styleGuideId);
    for (const asset of existing?.assets ?? []) frames.delete(asset.id);
  }
  if (!frames.size) return publish(prepared);
  const staging = join(ctx.paths.styleGuidesLibrary, `.learn-${randomUUID()}`);
  try {
    for (const [id, videoId] of frames) {
      const source = learnVideoKeyFramePath(ctx, session.id, videoId, id);
      const folder = join(staging, id);
      const name = `color-${id}.jpg`;
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await copyFile(source, join(folder, name));
      const { size } = await stat(join(folder, name));
      prepared.set(id, { folder, asset: { id, name, size, mime: "image/jpeg", createdAt: now() } });
    }
    return publish(prepared);
  } catch (error) {
    for (const { installed } of prepared.values()) {
      if (installed) rmSync(installed, { recursive: true, force: true });
    }
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function saveLearnSessionToLibrary(
  ctx: Ctx,
  user: User,
  learnId: string,
  body: SaveLearnToLibraryRequest = {},
): Promise<{ learnSession: LearnSession; styleGuide: StyleGuideRecord; skill: Skill }> {
  const initial = ctx.repos.learnSessions.get(learnId);
  if (!initial) throw notFound(`learn session ${learnId}`);

  const rawSlug = body.name ?? (initial.name || learnStudyName(initial.videos[0]?.name.replace(/\.[^.]+$/, "") || "learned-style"));
  const parsedSlug = SkillSlug.safeParse(rawSlug);
  if (!parsedSlug.success) {
    throw badRequest("invalid_name", "Give this style a short name using lowercase letters, numbers, and hyphens.");
  }
  const slug = parsedSlug.data;

  const prepare = () => {
    const current = ctx.repos.learnSessions.get(learnId);
    if (!current) throw notFound(`learn session ${learnId}`);

    const existingStyle = (current.styleGuideId && ctx.repos.styleGuides.get(current.styleGuideId)) || undefined;
    const existingSkill = (current.skillId && ctx.repos.skills.get(current.skillId)) || undefined;

    const s = current.styleDraft;
    // What the study writes to its style and skill: Learn's draft, as it lands in the library.
    const count = current.videos.filter(v => !v.originalFor).length || 1;
    const learnStyle: LearnStyleValues = {
      description: s.description.trim() || `Learned from ${count} reference ${count === 1 ? "video" : "videos"}`,
      instructions: s.instructions,
      ...(s.captionStyle && Object.keys(s.captionStyle).length ? { captionStyle: s.captionStyle } : {}),
      transitions: s.transitions,
      graphics: s.graphics,
      sounds: s.sounds,
      ...(s.colorLook ? { colorLook: s.colorLook } : {}),
    };

    // Saved before: what Learn changed since comes over, and what the editor changed there since stays.
    const before = lastSaveOf(ctx, current, existingStyle, existingSkill, learnStyle);
    // So does a name the editor gave the style or the skill, until they rename the study.
    const lastName = parseFrontmatter(before.skill.content).name;
    const styleName = (lastName === slug && existingStyle?.name) || slug;
    const skillName = (lastName === slug && existingSkill?.name) || slug;
    if (findDuplicateStyleGuide(ctx, styleName, existingStyle?.id)) {
      throw conflict("style_guide_exists", `A style named "@${styleName}" already exists. Choose another name.`);
    }
    if (ctx.repos.skills.select("LOWER(name) = LOWER(?)", [skillName]).some(s => s.id !== existingSkill?.id)) {
      throw conflict("skill_exists", `A skill named "/${skillName}" already exists. Choose another name.`);
    }
    // The skill calls the style by the name it has now. Where another style has an earlier one, that style may be meant
    // by the draft and by what the editor wrote. What Learn adds of its own always means the study's.
    const earlierNames = [slug, lastName, existingStyle?.name].filter((name): name is string =>
      SkillSlug.safeParse(name).success && name !== styleName && !findDuplicateStyleGuide(ctx, name!, existingStyle?.id));
    const callingStyle = (text: string) => earlierNames.reduce((t, name) => t.replace(styleMention(name), (_, lead: string) => `${lead}@${styleName}`), text);
    const k = current.skillDraft;
    const skillDesc = callingStyle(k.description.trim()) || `Match the editing pace, structure, and @${styleName} look learned from reference videos.`;
    const learned = { description: skillDesc, content: skillMarkdown(slug, styleName, skillDesc, callingStyle(k.instructions)) };

    // The header has the skill's own name on every side, so a rename is never one of the lines to choose between.
    const named = (text: string) => parseFrontmatter(text).name ? text.replace(/^name:.*$/m, `name: ${skillName}`) : text;
    const merged = existingSkill ? mergeText(named(callingStyle(before.skill.content)), named(callingStyle(existingSkill.content)), named(learned.content)) : undefined;
    return { current, existingStyle, existingSkill, s, learnStyle, before, styleName, skillName, callingStyle, learned, merged };
  };

  const draft = prepare();
  const verify = draft.existingSkill && draft.merged
    ? await checkRewrite(ctx, { skill: draft.existingSkill, content: draft.merged.text }) : undefined;
  const publish = ctx.db.transaction((stills: Map<string, PreparedStill>) => {
    const { current, existingStyle, existingSkill, s, learnStyle, before, styleName, skillName, callingStyle, learned, merged } = prepare();
    if (existingSkill?.id !== draft.existingSkill?.id) throw conflict("skill_changed", "The skill changed. Save the study again.");
    if (existingSkill && merged) verify!(existingSkill, merged.text);
    const first = withoutLostPairings(learnStyle);
    const { style, lastSave } = existingStyle ? mergeLearnStyle(before.style, existingStyle, learnStyle) : { style: first, lastSave: first };
    // A style keeps only the stills its look names now: one an earlier save copied (they keep the frame's id) goes once nothing in the style uses it.
    const used = JSON.stringify([style.colorLook, style.graphics, style.sounds, style.instructions]);
    const dropped = (existingStyle?.assets ?? []).filter(a => a.id.startsWith("lf_") && !used.includes(a.id));
    const assets = (existingStyle?.assets ?? []).filter(a => !dropped.includes(a));
    const additions: PreparedStill[] = [];
    for (const { assetId } of style.colorLook?.references ?? []) {
      if (assets.some(a => a.id === assetId)) continue;
      const still = stills.get(assetId);
      if (!still) throw conflict("learn_draft_changed", "The color references changed while saving. Save the study again.");
      assets.push(still.asset);
      additions.push(still);
    }
    const savedStyle = existingStyle
      ? updateStyleGuide(ctx, user, existingStyle, {
          assets,
          name: styleName,
          description: style.description,
          instructions: style.instructions,
          transitions: style.transitions,
          graphics: style.graphics,
          sounds: style.sounds,
          captionStyle: style.captionStyle ?? null,
          colorLook: style.colorLook ?? null,
        })
      : createStyleGuide(ctx, user, { name: slug, ...style }, { source: `learn:${current.id}`, assets });

    let savedSkill: Skill;
    if (existingSkill && merged) {
      savedSkill = updateSkill(ctx, user, existingSkill, {
        name: skillName,
        description: mergeValue(callingStyle(before.skill.description), callingStyle(existingSkill.description), learned.description),
        content: merged.text,
      });
      // Where the editor and Learn changed the same lines the editor's words stay, and Learn's wait beside them in Skills.
      if (merged.text.replace(/\s+/g, "") !== merged.other.replace(/\s+/g, "")) {
        const changedAt = savedSkill.version !== existingSkill.version ? savedSkill.updatedAt : undefined;
        savedSkill = offerWording(ctx, user, savedSkill, { computer: "Learn", learnSessionId: current.id, content: merged.other }, changedAt);
      }
    } else {
      savedSkill = createSkill(ctx, user, { name: uniqueSkillName(ctx, slug), ...learned, scope: "team" }, { source: `learn:${current.id}` });
    }

    // The preview goes over when Learn drew a new one and the style still has the one Learn gave it.
    const copyPreview = Boolean(s.preview) && (!existingStyle
      || (!sameJson(s.preview, before.style.preview) && sameJson(existingStyle.preview, before.style.preview)));
    const savedAt = now();
    const updatedSession = ctx.repos.learnSessions.put({
      ...current,
      name: slug,
      styleGuideId: savedStyle.id,
      skillId: savedSkill.id,
      savedAt,
      // Until it is copied, the preview Learn last gave the style is still the one before.
      lastSave: { style: { ...lastSave, preview: copyPreview ? before.style.preview : s.preview }, skill: learned },
      updatedAt: savedAt,
    });
    ctx.db.afterCommit(() => {
      for (const { id } of dropped) rmSync(join(ctx.paths.styleGuideAssets(savedStyle.id), id), { recursive: true, force: true });
    });
    for (const still of additions) {
      const directory = ctx.paths.styleGuideAssets(savedStyle.id);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const target = join(directory, still.asset.id);
      // One dropped earlier leaves its folder here when it couldn't be deleted.
      rmSync(target, { recursive: true, force: true });
      renameWithRetrySync(still.folder, target);
      still.installed = target;
    }
    ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(updatedSession) });
    return { learnSession: updatedSession, styleGuide: savedStyle, skill: savedSkill, copyPreview };
  }, "immediate");
  const { learnSession, styleGuide, skill, copyPreview } = await withLearnStills(ctx, initial, publish);

  // Copy rendered 16:9 preview from the Learn session to the saved Style guide so it appears immediately on the Style card.
  const learnPreviewDir = ctx.paths.learnPreview(learnId);
  const learnPreviewPng = join(learnPreviewDir, "preview.png");
  const preview = learnSession.styleDraft.preview;
  if (copyPreview && preview && (await stat(learnPreviewPng).catch(() => null))?.isFile()) {
    const destPreviewDir = ctx.paths.styleGuidePreview(styleGuide.id);
    const staging = `${destPreviewDir}.${randomUUID()}`;
    try {
      await mkdir(dirname(destPreviewDir), { recursive: true, mode: 0o700 });
      await cp(learnPreviewDir, staging, { recursive: true });
      await swapInFolder(staging, destPreviewDir, line => ctx.log(`[learn] copy preview to ${styleGuide.id}: ${line}`));
      return ctx.db.transaction(() => {
        const g = ctx.repos.styleGuides.get(styleGuide.id);
        const refreshed = g ? updateStyleGuide(ctx, null, g, { preview }) : styleGuide;
        const latest = ctx.repos.learnSessions.get(learnId);
        if (!latest?.lastSave) return { learnSession, styleGuide: refreshed, skill };
        const copied = ctx.repos.learnSessions.put({ ...latest, lastSave: { ...latest.lastSave, style: { ...latest.lastSave.style, preview } } });
        ctx.bus.publish({ type: "learn_session.updated", learnSession: publicLearnSession(copied) });
        return { learnSession: copied, styleGuide: refreshed, skill };
      }, "immediate")();
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      ctx.log(`[learn] preview copy to ${styleGuide.id} skipped: ${clip(errorMessage(error))}`);
    }
  }

  return { learnSession, styleGuide, skill };
}
