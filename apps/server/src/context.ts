import os from "node:os";
import { RecordingSpeakers } from "./services/recordingSpeakers.js";
import { elevenLabsBatchModels, liveDictationModel } from "./transcribe/elevenlabsSetup.js";
import { audioWorker } from "./transcribe/audioWorker.js";
import { editorFirst } from "./services/editorFirst.js";
import { AnalysisCache } from "./services/analysisCache.js";
import type { ServerSettings } from "@scarlet/shared";
import type { JoinFades, Transcript } from "@scarlet/timeline";
import { backUpLibrary } from "./libraryRecovery.js";
import { openDb, type Db } from "./db.js";
import { startWalCheckpointer } from "./walCheckpointer.js";
import { Bus } from "./events.js";
import { humanDuration, logId } from "./logText.js";
import { Paths, startupFileAccess } from "./paths.js";
import type { HeadlessOptions } from "./headless.js";
import { createRepos, type Repos } from "./repo/index.js";
import type { RenderAdapter, WaveformCache } from "./render/adapter.js";
import { closeCaptionBrowsers } from "@scarlet/render";
import { renderLog, scarletRenderAdapter as defaultAdapter } from "./render/scarletRender.js";
import type { RenderQueue } from "./services/renderQueue.js";
import { execFile } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { createTelemetry, type Telemetry } from "./telemetry/analytics.js";
import { telemetryConfig } from "./telemetry/config.js";
import { bundledWhisperCli, bundledWhisperGpus, devWhisperCli, dictationWhisperModel, LocalWhisperModel } from "./transcribe/localModel.js";
import { hasCrisperWhisper } from "./transcribe/localRuntime.js";
import { ModelPrices } from "./repo/modelPrices.js";
import type { PublicFetch } from "./services/publicWeb.js";

/** Permission errors mean the owner may still be working in another desktop instance. */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** When this engine's process began: what it notes beside its process id, and what the system has to say of it as well. */
const ENGINE_STARTED = performance.timeOrigin;
/** A process that began within this of an engine's note is taken for that engine: `ps` counts whole seconds, and no id is handed on so soon. */
const START_LEEWAY_MS = 60_000;
/** How long "its engine still runs" is believed before asking again: the id can go to another program at any time. */
const START_ASK_EVERY_MS = 30_000;
/** The same on Windows, where asking starts PowerShell. */
const WINDOWS_START_ASK_EVERY_MS = 60_000;

/** What was last learned of the process that has an id, for the engine start noted beside that id. */
interface StartCheck { noted: number; reused: boolean; asked: number }
const startChecks = new Map<number, StartCheck>();

/**
 * Notes when this engine began beside its process id, for other engines to hold that id against (`engineIsAlive`).
 * True when the note already there is an earlier engine's: it was killed, and this engine was then given its process
 * id. What it left claimed under that id would pass for this engine's own work and never be taken up. Its imports and
 * source caches are released here; its renders are the caller's to recover.
 */
export function noteEngineStart(ctx: Pick<Ctx, "db" | "log">): boolean {
  const inherited = ctx.db.transaction(() => {
    const noted = ctx.db.prepare("SELECT started_at FROM engines WHERE pid = ?").get(process.pid) as { started_at: number } | undefined;
    // Another engine in this process noted the same start, as in tests: what is claimed under the id is its work.
    if (noted?.started_at === ENGINE_STARTED) return false;
    ctx.db.prepare("INSERT OR REPLACE INTO engines (pid, started_at) VALUES (?, ?)").run(process.pid, ENGINE_STARTED);
    if (!noted) return false;
    ctx.db.prepare("UPDATE media SET ingest_pid = NULL WHERE ingest_pid = ?").run(process.pid);
    ctx.db.prepare("UPDATE source_cache_requests SET worker_pid = NULL WHERE worker_pid = ?").run(process.pid);
    for (const sql of [
      "UPDATE youtube_uploads SET worker_pid = NULL WHERE worker_pid = ?",
      "UPDATE url_imports SET worker_pid = NULL WHERE worker_pid = ?",
      "UPDATE linked_sends SET worker = NULL WHERE worker = ?",
      "UPDATE linked_outgoing SET worker = NULL WHERE worker = ?",
    ]) {
      try { ctx.db.prepare(sql).run(process.pid); } catch { /* Table created lazily when feature starts. */ }
    }
    return true;
  }, "immediate")();
  if (inherited) {
    if ("inheritedEnginePid" in ctx) (ctx as Partial<Ctx>).inheritedEnginePid = true;
    ctx.log(`[engine] the last engine with this process id (${process.pid}) was killed: what it left claimed is taken up`);
  }
  return inherited;
}

/** Room for a clock set since the computer started. */
const BOOT_MARGIN_MS = 60_000;

/**
 * Whether the engine that claimed an import, a source cache or a render under a process id still runs. A process with
 * that id is not enough: once an engine is killed its id goes to another program, which would hold the claim for as
 * long as it runs. The process must also have begun when the engine noted that it did.
 *
 * Two engines on one import or render write the same files, so only a process known to have begun after the note is
 * another program. Anything less leaves the claim where it is: an engine that noted nothing (an earlier build), a
 * start that can't be read or made out, a clock that moved, a process of another account that Windows won't let Scarlet
 * ask about. The system is asked for the start off the engine's thread, and the answer is kept, so this says the engine
 * runs until that is known. macOS and Windows are asked: both go by what the clock read as a process began, as the note
 * does. Linux counts from boot, so a clock set forward since would read as a later start.
 */
export function engineIsAlive(ctx: Pick<Ctx, "db" | "track" | "log">, pid: number): boolean {
  if (pid === process.pid) return true;
  if (!processIsAlive(pid)) {
    startChecks.delete(pid);
    return false;
  }
  const note = ctx.db.prepare("SELECT started_at FROM engines WHERE pid = ?").get(pid) as { started_at: number } | undefined;
  if (!note) return true;
  // An engine that began before the computer did is gone, whatever has its id now. This is known at once and on
  // every system, so a restart or a power cut never leaves an import or an export held for a program that isn't Scarlet.
  // Shut down with Fast Startup, Windows counts on as if it had stayed up. There only the question below can tell.
  if (note.started_at < Date.now() - os.uptime() * 1000 - BOOT_MARGIN_MS) {
    startChecks.delete(pid);
    return false;
  }
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") return true;
  let check = startChecks.get(pid);
  // A later engine given the same id notes its own start. What was learned for the earlier note says nothing of it.
  if (check?.noted !== note.started_at) startChecks.set(pid, check = { noted: note.started_at, reused: false, asked: -Infinity });
  if (check.reused) return false;
  const time = performance.now();
  if (time - check.asked >= (windows ? WINDOWS_START_ASK_EVERY_MS : START_ASK_EVERY_MS)) {
    check.asked = time;
    void ctx.track(askStart(ctx, pid, check));
  }
  return true;
}

/** What a program prints. Nothing when it can't be run or takes too long. */
const printed = (program: string, args: string[]) => new Promise<string>(resolve =>
  execFile(program, args, { timeout: 10_000, windowsHide: true }, (error, stdout) => resolve(error ? "" : stdout)));

/** The earliest these processes can have begun, by the age `ps` gives each. */
async function startsFromPs(pids: number[]): Promise<Map<number, number>> {
  const asked = Date.now();
  // `ps` gives each process's age in whole seconds, as [[days-]hours:]minutes:seconds. Counted back from before it was
  // asked, with a second for the rounding, a process began no earlier than this.
  const earliest = new Map<number, number>();
  for (const line of (await printed("/bin/ps", ["-o", "pid=,etime=", "-p", pids.join()])).split("\n")) {
    const age = /^\s*(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(line);
    if (!age) continue;
    const [id, days, hours, minutes, seconds] = age.slice(1).map(part => Number(part ?? 0)) as [number, number, number, number, number];
    earliest.set(id, asked - 1000 * (((days * 24 + hours) * 60 + minutes) * 60 + seconds + 1));
  }
  return earliest;
}

/** When these processes began, by the start Windows noted for each. One Scarlet may not ask about is left out. */
async function startsFromWindows(pids: number[]): Promise<Map<number, number>> {
  const said = await printed("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `foreach ($id in ${pids.join()}) { try { "$id $([System.Diagnostics.Process]::GetProcessById($id).StartTime.ToFileTimeUtc())" } catch {} }`]);
  // A file time counts tenths of a microsecond since 1601.
  return new Map(Array.from(said.matchAll(/^(\d+) (\d+)\r?$/gm), ([, id, start]) => [Number(id), Number(start) / 10_000 - 11_644_473_600_000]));
}

/** Asks the system when the process that has an id began, and marks the id as another program's when that was after its engine's note. */
async function askStart(ctx: Pick<Ctx, "log">, pid: number, check: StartCheck): Promise<void> {
  // This engine is asked about too: what the system says of it shows how far to believe what it says of the other.
  const earliest = await (process.platform === "win32" ? startsFromWindows : startsFromPs)([pid, process.pid]);
  const own = earliest.get(process.pid), other = earliest.get(pid);
  // Counted this way no process began after it really did. If this engine seems to have, the clock moved while `ps`
  // was asked, and the other count is off by as much.
  if (own === undefined || other === undefined || own > ENGINE_STARTED) return;
  if (other <= check.noted + START_LEEWAY_MS) return;
  check.reused = true;
  ctx.log(`[engine] process ${pid} began at least ${humanDuration(other - check.noted)} after the engine that noted that id, so it is another program: what that engine left claimed is free`);
}

export interface ServerOptions {
  dataDir: string;
  /** Override for Scarlet's default video folder (defaults to ~/Movies/Scarlet on macOS, ~/Videos/Scarlet elsewhere). */
  videoDir?: string;
  /** The in-process agent host that launched this solo engine. */
  desktopPid?: number;
  /** Run with no desktop app: clients import only from the operator's folder (`scarlet-engine serve --headless`). */
  headless?: HeadlessOptions;
  /** Directory of `<name>/SKILL.md` folders to seed on first run. */
  skillsSeedDir?: string;
  /** The folder holding the sample project's sample.json and video, shipped with the desktop app. */
  sampleDir?: string;
  managedServer?: boolean;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  render?: RenderAdapter;
  /** Make complete GPU proxies for footage in the background (the desktop engine). */
  prepareSourceProxies?: boolean;
  /** Read new footage's pictures before a request asks (the desktop engine). It fetches the models it needs. */
  readPicturesAhead?: boolean;
  /** Scan spoken recordings' dialogue pages ahead of any pass (defaults to enabled; set false to skip speculative scans). */
  scanDialogueAhead?: boolean;
  /** Run desktop database maintenance, including startup backups and background checkpoints. */
  backgroundCheckpoints?: boolean;
  /** Look up prices for models the shipped price list doesn't have. */
  modelPrices?: { fetch?: typeof fetch };
  telemetry?: {
    /** Default project token for the packaged engine. SCARLET_POSTHOG_KEY takes precedence. */
    posthogKey?: string;
    fetch?: typeof fetch;
    now?: () => number;
    random?: () => number;
  };
  /** Overrides for YouTube OAuth and upload endpoints (used by tests). */
  youtube?: {
    authBaseUrl?: string;
    tokenUrl?: string;
    revokeUrl?: string;
    apiBaseUrl?: string;
    uploadBaseUrl?: string;
    oauthTimeoutMs?: number;
    uploadChunkBytes?: number;
    fetch?: typeof fetch;
  };
  /** Override for public-web image/thumbnail fetches (used by tests). */
  webSearch?: {
    fetchPublic?: PublicFetch;
  };
}

export interface Ctx {
  db: Db;
  repos: Repos;
  paths: Paths;
  bus: Bus;
  render: RenderAdapter;
  renders: RenderQueue;
  settings(): ServerSettings;
  env: { openaiKey?: string; elevenLabsKey?: string; elevenLabsLiveModel?: string; youtubeClientId?: string; youtubeClientSecret?: string };
  elevenLabsModels: ReturnType<typeof elevenLabsBatchModels>;
  options: ServerOptions;
  log(message: string): void;
  /** Anonymous usage reports. See docs/telemetry.md. */
  telemetry: Telemetry;
  /** Background promises to await on shutdown/in tests. */
  pending: Set<Promise<unknown>>;
  /** True when this engine inherited the PID of a previously killed engine process. */
  inheritedEnginePid?: boolean;
  shutdown: AbortSignal;
  /** Stops when the project goes to Trash or the engine quits. For work the editor or a running edit asked for. */
  projectSignal(projectId: string): AbortSignal;
  /**
   * Stops with those and when the project's media work is paused. For the work Scarlet does unasked, such as caching
   * and reading new files. A read a running edit asks for is not that work, and uses `projectSignal`. A transcription
   * does too: the pause holds it only while no request is under way (`holdTranscriptions`).
   */
  mediaSignal(projectId: string): AbortSignal;
  stopMedia(projectId: string, deleted?: boolean): void;
  waveforms: Map<string, Promise<WaveformCache | null>>;
  /** Of the waveforms being built, those someone asked to have prepared now, by media id: a pause doesn't stop these. */
  waveformsAsked: Set<string>;
  waveformReads: AnalysisCache<WaveformCache>;
  transcriptions: Map<string, { controller: AbortController; done: Promise<Transcript | null> }>;
  /** The adapter shipped with this desktop release, used with an existing CrisperWhisper installation. */
  crisperAdapter?: string;
  whisperCli?: string;
  /** False when `whisperCli` came from a dev fallback outside Scarlet's own bundle. */
  whisperCliBundled?: boolean;
  /** The bundled GPU build, tried before `whisperCli` when the bundled runtime is in use. */
  whisperGpu?: string;
  whisperGpuFallback?: string;
  whisperModel: LocalWhisperModel;
  /** The smaller model that reads the editor's own words where Whisper runs on the CPU (`dictationWhisperModel`). */
  dictationModel: LocalWhisperModel;
  speakers: RecordingSpeakers;
  spotChecks: AnalysisCache<Array<number | null> | null>;
  /** A review selection's saved draft, and the crossfade Scarlet put on its joins. */
  reviewDrafts: Map<string, { version: string; joinFades?: JoinFades }>;
  /** Whether a project has work of these kinds under way: of any kind, when none is named. */
  projectWorkPending(projectId: string, kinds?: readonly ProjectWork[]): boolean;
  /**
   * Track work for shutdown and, when it belongs to a project, for storage cleanup. Work that nobody has asked for yet can
   * be asked for while it is under way: its kind is then a function, which says what it is by now.
   */
  track<T>(p: Promise<T>, projectId?: string, kind?: ProjectWork | (() => ProjectWork)): Promise<T>;
  close(): Promise<void>;
}

/**
 * Work under way for a project, by what it holds back (`projectBusy`). `unasked` is a reading nobody waits for. Its end
 * changes nothing a move or a backup compares: the only records it saves are dialogue pages, which `projectRevision` leaves
 * out. `backup` is a backup copying it. `work` is everything else.
 */
export type ProjectWork = "work" | "unasked" | "backup";

export function createContext(options: ServerOptions): Omit<Ctx, "renders"> {
  const paths = new Paths(options.dataDir);
  startupFileAccess("library", () => paths.ensureRoot(), options.log ?? console.log);
  const snapshot = options.backgroundCheckpoints ? backUpLibrary(paths.db, options.log ?? console.log) : undefined;
  // The library's schema changes go to this engine's log too.
  const db = openDb(paths.db, options.log ?? (m => console.log(m)));
  const env = options.env ?? process.env;
  const bundledWhisper = bundledWhisperCli(env);
  const [whisperGpu, whisperGpuFallback] = bundledWhisper ? bundledWhisperGpus(env) : [];
  const whisperCli = bundledWhisper ?? devWhisperCli(env);
  const whisperCliBundled = whisperCli ? !!bundledWhisper : undefined;
  // The audio helper is one per engine process. Its notes on where each model runs go to this engine's log.
  audioWorker.log = options.log ?? (m => console.log(m));
  editorFirst.log = audioWorker.log;
  renderLog.log = audioWorker.log;
  // An agent at work asks for the helper's models again within a turn or two.
  const agentAtWork = db.prepare("SELECT 1 FROM tasks WHERE state IN ('claimed','running') AND kind != 'transcribe' LIMIT 1");
  audioWorker.wanted = () => { try { return !!agentAtWork.get(); } catch { return false; } };
  // Prices for models the shipped list doesn't have are fetched only by an engine that asks for it, never by tests or tools.
  const prices = new ModelPrices({ file: join(paths.root, "model-prices.json"), fetch: options.modelPrices?.fetch, log: options.log ?? (m => console.log(m)) });
  const repos = createRepos(db, () => whisperCli || hasCrisperWhisper(paths.root) ? "whispercpp" : "none", prices);
  const pending = new Set<Promise<unknown>>();
  const projectWork = new Map<string, Set<{ kind: ProjectWork | (() => ProjectWork) }>>();
  const shutdown = new AbortController();
  const log = options.log ?? ((m: string) => console.log(m));
  if (bundledWhisper && process.platform === "linux") {
    const optimized = process.arch === "arm64" ? "ARM dot product + FP16" : "AVX2";
    log(`[whisper] Bundled CPU runtime: ${basename(dirname(bundledWhisper)) === "whisper-cpu" ? optimized : "baseline"}`);
  } else if (!bundledWhisper && whisperCli) {
    log(`[whisper] Using development runtime: ${whisperCli}`);
  }
  const checkpointer = options.backgroundCheckpoints ? startWalCheckpointer(db, paths.db, log) : undefined;
  // Keep the combined signal alive as long as its controller. On Node 22,
  // collecting an intermediate AbortSignal.any can detach later listeners
  // when a queued worker combines the page signal again after an await.
  type WorkerScope = { controller: AbortController; signal: AbortSignal };
  const projectWorkScopes = new Map<string, WorkerScope>();
  const mediaWorkScopes = new Map<string, WorkerScope>();
  function workerSignal(scopes: Map<string, WorkerScope>, id: string) {
    const existing = scopes.get(id);
    if (existing) return existing.signal;
    const controller = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, controller.signal]);
    scopes.set(id, { controller, signal });
    return signal;
  }
  const ctx: Omit<Ctx, "renders"> = {
    db,
    repos,
    paths,
    bus: new Bus(db),
    render: options.render ?? defaultAdapter,
    settings: () => repos.settings.get(),
    env: {
      openaiKey: env.OPENAI_API_KEY || undefined,
      elevenLabsKey: env.ELEVENLABS_API_KEY?.trim() || undefined,
      elevenLabsLiveModel: liveDictationModel(env),
      youtubeClientId: env.SCARLET_YOUTUBE_CLIENT_ID || undefined,
      youtubeClientSecret: env.SCARLET_YOUTUBE_CLIENT_SECRET || undefined,
    },
    elevenLabsModels: elevenLabsBatchModels(env),
    options,
    log,
    telemetry: createTelemetry({
      config: telemetryConfig(env, options.telemetry?.posthogKey),
      idFile: paths.telemetryId,
      exportedFile: paths.telemetryExported,
      preference: () => repos.settings.telemetryPreference(),
      retireIdentity: () => repos.settings.retireTelemetryIdentity(),
      log,
      fetch: options.telemetry?.fetch,
      now: options.telemetry?.now,
      random: options.telemetry?.random,
    }),
    pending,
    shutdown: shutdown.signal,
    projectSignal(id) {
      if (!repos.projects.header(id)) return AbortSignal.abort(new Error("Project is in Trash."));
      return workerSignal(projectWorkScopes, id);
    },
    mediaSignal(id) {
      const project = repos.projects.header(id);
      if (!project || project.mediaPaused) return AbortSignal.abort(new Error("Project media processing stopped."));
      return workerSignal(mediaWorkScopes, id);
    },
    stopMedia(id, deleted) {
      if (deleted) {
        projectWorkScopes.get(id)?.controller.abort();
        projectWorkScopes.delete(id);
      }
      mediaWorkScopes.get(id)?.controller.abort();
      mediaWorkScopes.delete(id);
    },
    transcriptions: new Map(),
    waveforms: new Map(),
    waveformsAsked: new Set(),
    waveformReads: new AnalysisCache(w => (w.peaks.length + (w.rms?.length ?? 0)) * (w.peaks instanceof Float32Array ? 4 : 8)),
    crisperAdapter: env.SCARLET_CRISPER_ADAPTER,
    whisperCli,
    whisperCliBundled,
    whisperGpu, whisperGpuFallback,
    speakers: new RecordingSpeakers(paths.root),
    spotChecks: new AnalysisCache(owners => (owners?.length ?? 0) * 8, 1024 * 1024, 1),
    reviewDrafts: new Map(),
    whisperModel: new LocalWhisperModel(join(paths.root, "models"), undefined, undefined, { shutdown: shutdown.signal }),
    dictationModel: new LocalWhisperModel(join(paths.root, "models"), dictationWhisperModel, undefined, { shutdown: shutdown.signal }),
    projectWorkPending(projectId, kinds) {
      return [...projectWork.get(projectId) ?? []].some(({ kind }) => !kinds || kinds.includes(typeof kind === "function" ? kind() : kind));
    },
    track<T>(p: Promise<T>, projectId?: string, kind: ProjectWork | (() => ProjectWork) = "work") {
      pending.add(p);
      const work = { kind }, all = projectId === undefined ? undefined : projectWork.get(projectId) ?? new Set();
      if (all) projectWork.set(projectId!, all.add(work));
      p.finally(() => {
        pending.delete(p);
        if (all?.delete(work) && !all.size) projectWork.delete(projectId!);
      }).catch(() => {});
      return p;
    },
    async close() {
      shutdown.abort();
      // A quit that hangs is waiting on one of these: say how many there were and how long they took to stop.
      const waiting = pending.size, stopping = Date.now();
      while (pending.size) await Promise.allSettled([...pending]);
      if (waiting) log(`[lifecycle] ${waiting} ${waiting === 1 ? "piece" : "pieces"} of work stopped in ${humanDuration(Date.now() - stopping)}`);
      // The note of when this engine began is for the engine that finds its claims after it was killed. A clean quit
      // takes the note away. Left behind, it would stay beside an id that may next go to an earlier build's engine,
      // which notes nothing and would then be taken for another program.
      try {
        db.prepare("DELETE FROM engines WHERE pid = ? AND started_at = ?").run(process.pid, ENGINE_STARTED);
      } catch {
        // It stays, as after a kill.
      }
      await snapshot;
      await checkpointer?.stop();
      await closeCaptionBrowsers();
      // Shutdown work can still record an event. Read the final privacy preference before closing the library.
      try {
        await ctx.telemetry.close();
      } finally {
        db.close();
      }
    },
  };
  // Runs Scarlet couldn't price show their cost once a fetched list has it.
  prices.onUpdate = () => {
    const recent = db.prepare(`SELECT task_id, project_id FROM task_usage GROUP BY task_id ORDER BY max(at) DESC LIMIT 200`)
      .all() as { task_id: string; project_id: string }[];
    for (const r of recent) {
      const usage = repos.usage.taskTotals(r.task_id, { projectId: r.project_id });
      if (usage.estimatedApiCostUsd != null) ctx.bus.publish({ type: "task.usage", projectId: r.project_id, taskId: r.task_id, usage });
    }
  };
  // One line for each request added and each step it takes (queued, claimed, running, waiting, done, failed, cancelled),
  // written once the step is committed: ids, kind and state only, never what was asked.
  repos.tasks.onStateChange = (task, from) => {
    const ids = `id=${logId(task.id)} kind=${task.kind} project=${logId(task.projectId)}`;
    const line = from === null
      ? `[task] created ${ids} thread=${logId(task.context.threadId ?? task.id)} state=${task.state}`
      : `[task] state ${ids} from=${from} to=${task.state}${task.hostId ? ` host=${logId(task.hostId)}` : ""}`;
    db.afterCommit(() => ctx.log(line));
  };
  // Reads ctx.log when it happens, so a log set after startup still gets it.
  db.onEffectError = error => ctx.log(`[error] after-commit listener failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  return ctx;
}
