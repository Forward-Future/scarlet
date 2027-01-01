import { stat } from "node:fs/promises";
import { fileInDirectoryAsync, masterSoundEffects, movieFaults, probeMedia, soundTargets } from "@scarlet/render";
import type { ExportFigures, ExportReport, FileStretches, Render } from "@scarlet/shared";
import { snapToFrame, stableStringify, timelineDuration, type TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { OWED_RENDER } from "../dbMigrations.js";
import { conflict, HttpError, notFound } from "../errors.js";
import { measuredLoudness } from "../render/loudness.js";
import { clip, logId } from "../logText.js";
import { AnalysisCache } from "./analysisCache.js";
import { listBranches } from "./branches.js";
import { readingDecoder } from "./pictureWork.js";
import { resolveTimeline } from "./timeline.js";

type Reading = Required<Pick<ExportReport, "file" | "black" | "frozen">> & Pick<ExportReport, "problem">;

/** How many stretches a report lists. The count and the seconds cover them all. */
const LISTED = 20;
const round = (n: number) => Math.round(n * 1000) / 1000;

function stretches(found: readonly TimeRange[]): FileStretches {
  const seconds = (range: TimeRange) => range.end - range.start;
  const longest = [...found].sort((a, b) => seconds(b) - seconds(a)).slice(0, LISTED).sort((a, b) => a.start - b.start);
  return { count: found.length, seconds: round(found.reduce((sum, range) => sum + seconds(range), 0)),
    longest: longest.map(range => [round(range.start), round(range.end)]) };
}

// A long movie takes minutes to read, so one is read at a time and a caller that comes back finds it under way.
const caches = new WeakMap<Ctx, AnalysisCache<Reading>>();

async function readExport(ctx: Ctx, render: Render): Promise<Reading> {
  const file = render.path && await fileInDirectoryAsync(ctx.paths.renders(render.projectId), render.path);
  if (!file) throw conflict("export_cleared", "Scarlet no longer keeps its copy of this export. Export it again to measure it.");
  const info = await stat(file);
  const identity = [info.size, info.ctimeMs, info.mtimeMs];
  let cache = caches.get(ctx);
  if (!cache) caches.set(ctx, cache = new AnalysisCache<Reading>(() => 2048, 512 * 1024, 1));
  return cache.get(JSON.stringify([file, ...identity]), async signal => {
    const probe = await probeMedia(file, { signal });
    const { width, height, fps, hasAudio } = probe;
    const duration = probe.videoDuration ?? probe.duration;
    const faults = await movieFaults(file, duration, { signal, decoder: await readingDecoder(ctx.settings().render.hwaccel) });
    let problem: string | undefined;
    const loudness = hasAudio ? await measuredLoudness(ctx, file, identity, { projectId: render.projectId, stop: signal }).catch(error => {
      signal.throwIfAborted();
      ctx.log(`[renders] loudness of ${logId(render.id)} unavailable: ${clip(error instanceof Error ? error.message : String(error))}`);
      problem = "The loudness of this file couldn’t be measured.";
    }) : undefined;
    // A silent file has no true peak, and EBU R128's -70 LUFS floor isn't a level it measured.
    const truePeakDbtp = loudness?.truePeakDbtp ?? null;
    return { file: { duration, frames: faults.frames, width, height, fps, sampleRate: probe.sampleRate ?? null, audioChannels: probe.channels ?? null,
      integratedLufs: truePeakDbtp === null ? null : loudness!.integratedLufs, truePeakDbtp },
      black: stretches(faults.black), frozen: stretches(faults.frozen), ...(problem && { problem }) };
  }, { signal: ctx.projectSignal(render.projectId) });
}

/** What the mix asked of this export: its settings when it was made, its length and the sound its own effects aim for. */
function asked(ctx: Ctx, render: Render): ExportFigures {
  const project = ctx.repos.projects.header(render.projectId);
  if (!project) throw notFound("project");
  const settings = render.projectSettings ?? project.settings;
  const timeline = resolveTimeline(ctx, project, render.version);
  const { fps, sampleRate, audioChannels } = settings;
  const duration = render.range ? render.range.end - render.range.start : snapToFrame(timelineDuration(timeline), fps);
  const sound = soundTargets(masterSoundEffects(timeline));
  return { duration, frames: Math.round(duration * fps), width: render.width ?? settings.width, height: render.height ?? settings.height,
    fps, sampleRate, audioChannels, integratedLufs: sound.integratedLufs ?? null, truePeakDbtp: sound.truePeakDbtp ?? null };
}

function compare(file: ExportFigures, settings: ExportFigures): ExportReport["matches"] {
  const { integratedLufs, truePeakDbtp } = settings;
  return {
    duration: Math.abs(file.duration - settings.duration) * settings.fps < 0.5,
    frames: file.frames === settings.frames,
    size: file.width === settings.width && file.height === settings.height,
    // A file says 30000/1001 where the settings say 29.97.
    fps: Math.abs(file.fps - settings.fps) < 0.005,
    sound: file.sampleRate === settings.sampleRate && file.audioChannels === settings.audioChannels,
    ...(integratedLufs !== null && file.integratedLufs !== null && { integratedLufs: Math.abs(file.integratedLufs - integratedLufs) <= 1 }),
    ...(truePeakDbtp !== null && file.truePeakDbtp !== null && { truePeakDbtp: file.truePeakDbtp <= truePeakDbtp }),
  };
}

const isFinishedExport = (render: Render) => render.state === "done" && !render.audioOnly && !render.hdrPreview &&
  (render.kind === "export" || (render.kind === "full" && render.quality === "delivery"));

/** Read one finished export, whole. Reading never starts, saves or changes an export. */
export async function exportReport(ctx: Ctx, render: Render, mix: string | null): Promise<ExportReport> {
  const head: ExportReport = { mix, version: render.version, state: "unavailable", renderId: render.id,
    ...(render.finishedAt && { finishedAt: render.finishedAt }), ...(render.range && { range: render.range }) };
  try {
    const settings = asked(ctx, render);
    const reading = await readExport(ctx, render);
    return { ...head, state: "ready", ...reading, settings, matches: compare(reading.file, settings) };
  } catch (error) {
    if (error instanceof HttpError) return { ...head, problem: error.message };
    if (!ctx.projectSignal(render.projectId).aborted) {
      ctx.log(`[renders] report of ${logId(render.id)} failed: ${clip(error instanceof Error ? error.message : String(error))}`);
    }
    return { ...head, problem: "This file couldn’t be read." };
  }
}

/** Every mix with the latest export of it as it stands now, or one export by its ID. A file still being read after `waitMs` says so. */
export async function exportReports(ctx: Ctx, projectId: string, opts: { renderId?: string; waitMs: number }): Promise<ExportReport[]> {
  const mixes = listBranches(ctx, projectId);
  const of = (render: Render, mix: { head: string | null; settings?: unknown }) => render.version === mix.head &&
    (!render.projectSettings || stableStringify(render.projectSettings) === stableStringify(mix.settings));
  let wanted: Array<{ mix: string | null; version: string | null; render?: Render }>;
  if (opts.renderId !== undefined) {
    const render = ctx.repos.renders.get(opts.renderId);
    if (!render || render.projectId !== projectId) throw notFound(`render ${opts.renderId}`);
    if (!isFinishedExport(render)) throw conflict("not_exported", "This isn’t a finished video export.");
    wanted = [{ mix: mixes.find(mix => of(render, mix))?.name ?? null, version: render.version, render }];
  } else {
    const finished = ctx.repos.renders.select(
      `project_id = ? AND state = 'done' AND (kind = 'export' OR (kind = 'full' AND json_extract(json, '$.quality') = 'delivery')) AND ${OWED_RENDER}`,
      [projectId],
      "created_at DESC",
    ).filter(isFinishedExport);
    wanted = mixes.map(mix => ({ mix: mix.name, version: mix.head, render: finished.find(render => of(render, mix)) }));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), opts.waitMs); });
  try {
    return await Promise.all(wanted.map(async ({ mix, version, render }): Promise<ExportReport> => {
      if (!render) return { mix, version, state: "not_exported" };
      return await Promise.race([ctx.track(exportReport(ctx, render, mix), projectId), timeout])
        ?? { mix, version, state: "measuring", renderId: render.id };
    }));
  } finally { clearTimeout(timer); }
}
