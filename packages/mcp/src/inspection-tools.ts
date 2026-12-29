import { imageDimensions } from "./image-dimensions.js";
import { sampleFrames, sampleOptions, sampleSpeed, samplesDescription, visionSamples } from "./vision-samples.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z, ZodError } from "zod/v3";
import {
  ATTEMPT_HEADER,
  CutReviewOptions,
  DEFAULT_RESULT_CHARS,
  isHandOff,
  isProjectEditTask,
  SCENE_SHEET_SECONDS,
  ScarletApiError,
  SheetOptions,
  SheetRequest,
  SOUND_PICTURE_SECONDS,
  SoundPictureOptions,
  SOURCE_AUDIO_IN_RESULT,
  SOURCE_AUDIO_MOST,
  SourceAudioOptions,
  TASK_HEADER,
  TimelinePicturesRequest,
  toolWait,
  WATCH_SECONDS,
  WATCH_SLOWEST,
  WATCH_TOKENS_A_SECOND,
  WatchOptions,
  watchPlays,
  type AgentCapabilities,
  type InspectionResult,
  type Listener,
  type InspectionWindow,
  type ScarletClient,
  type Task,
  type TaskEvent,
  modelDisplayName,
} from "@scarlet/shared";
import { SphericalCameraPose, timelineDuration, type MediaClip, type TimeRange } from "@scarlet/timeline";
import { addedAfterRequest, colorEvidence, drawnMedia, pct1, round2, round3 as r3 } from "./analysis.js";
import { createAudioOption, percentBox } from "./mcp-schema.js";
import type { MediaSession } from "./media-session.js";
import { eachRecording, RecordingList, recordingsAsked, requireMediaAsset, type SessionErrorHelpers } from "./media-state.js";
import { PictureBatches, type PictureRequest, type PreparedPictures } from "./picture-batches.js";
import type { RecordingAreas } from "./show-area.js";
import { json, notePreparing, text, type ToolRegistrar, type ToolResult } from "./tool-result.js";

/** Frames one contact sheet holds (`SheetOptions.count`). */
const SHEET_MOST = 12;
/** The most frames one call draws, of the edit or of a recording: a longer list is shown in part, with the rest to ask for. */
const FRAMES_AT_ONCE = 6;

const AFTER_WATCH = "Fix real problems within the request and verify the result. Use edit_flag for a decision about an existing edit. Reserve a todo for a decision, file or permission only the editor can supply.";

export type HelperDelivery = {
  mediaId?: string; version?: string; learnSessionId?: string; learnVideoId?: string;
  from: number; to: number; audio: boolean; video: boolean; frames?: boolean; slow?: number; voice?: "me" | "other voices";
};

export interface InspectionToolsDeps {
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  task?: Task;
  caps: AgentCapabilities;
  fetchImpl: typeof fetch;
  session: MediaSession;
  errors: SessionErrorHelpers;
  scanScopes: ReadonlyMap<string, number>;
  waitLeft(margin: number, most?: number): number;
  readPassage(version: string, range: TimeRange, edges?: boolean): void;
  postEvent(ev: Omit<TaskEvent, "taskId">): Promise<{ posted: boolean; error?: string }>;
  /** Writes a file into the task folder and returns its path, for a model that hears a file it opens there. */
  writeArtifact?(path: string, data: Uint8Array): Promise<string>;
  /** The most a clip that plays for so long may weigh, where the harness holds only so much (`mediaRoom`). */
  clipRoom?(plays: number, whole?: number): Promise<number | undefined>;
  /** The model that listens for this request when its own model can't hear (`listen`). */
  listener?: Listener;
  /** The model that watches video for this request when its own model can't (`watch`). */
  watcher?: Listener;
}

/**
 * How the model hears a recording, if it can: as audio in a tool's result, or as a WAV file Scarlet writes to its task
 * folder for it to open with its harness's own file viewer (`audioFiles`), which can be longer.
 */
export function listening(caps: AgentCapabilities, canWrite: boolean): { by: "result" | "file"; most: number } | undefined {
  if (caps.audio) return { by: "result", most: SOURCE_AUDIO_IN_RESULT };
  if (caps.audioFiles && caps.files && canWrite) return { by: "file", most: SOURCE_AUDIO_MOST };
  return undefined;
}

/** Whether the model watches video: as an MP4 Scarlet writes to its task folder for its harness's file viewer (`videoFiles`). */
export function watching(caps: AgentCapabilities, canWrite: boolean): boolean {
  return !!caps.videoFiles && caps.files && canWrite;
}

/**
 * Deliver a base64 WAV to a hearing model: inline for a harness that forwards MCP audio blocks, or written as a WAV
 * file to the task folder for a harness whose file viewer hears audio (`audioFiles`).
 */
export async function deliverWav(
  listen: { by: "result" | "file" },
  wav: string,
  name: string,
  meta: Record<string, unknown>,
  how: string,
  writeArtifact?: (path: string, data: Uint8Array) => Promise<string>,
): Promise<ToolResult["content"]> {
  if (listen.by !== "file") return [{ type: "audio", mimeType: "audio/wav", data: wav }];
  const file = await writeArtifact!(name, Buffer.from(wav, "base64"));
  return [{ type: "text", text: JSON.stringify({ listen: file, ...meta, how }) }];
}

export function registerInspectionTools(deps: InspectionToolsDeps) {
  const { tool, client, projectId, taskId, task, caps, fetchImpl, session, errors, scanScopes, waitLeft, readPassage, postEvent, writeArtifact, clipRoom, listener, watcher } = deps;
  const { getProject, getHeader, nextBaseAsk, moveBase, baseTimeline, transcriptWords } = session;
  const { withoutOnce } = errors;
  const listen = listening(caps, !!writeArtifact);
  const defaultAudio = listen?.by === "file";
  const audioOption = createAudioOption(!!listen, defaultAudio);

  /**
   * Raw bytes of one frame of a source recording, or of `area` of it in percent. With `native`, keeps exact source
   * resolution (never downscaled, always reading the original); with `format: "png"`, returns lossless PNG.
   */
  async function sourceFrameBytes(
    mediaId: string,
    t: number,
    opts: { width?: number; native?: boolean; format?: "jpeg" | "png"; area?: readonly number[]; grid?: boolean; lut?: string; signal?: AbortSignal; sphericalCamera?: SphericalCameraPose } = {},
  ): Promise<{ bytes: Buffer<ArrayBuffer>; mimeType: string }> {
    const { width = 640, native = false, format = "jpeg", area, grid, lut, sphericalCamera } = opts;
    const res = await client.withResource("media", mediaId, async path => {
      const wParam = native ? "source" : String(width);
      const usePreview = !native && format === "jpeg" && !area && !grid && !sphericalCamera;
      const view = sphericalCamera && [sphericalCamera.yaw, sphericalCamera.pitch, sphericalCamera.roll, sphericalCamera.fov].join(",");
      const url = client.url(
        `${path}/frame?t=${t}&w=${wParam}${format === "png" ? "&format=png" : ""}${area ? `&area=${area.join(",")}` : ""}${grid ? "&grid=1" : ""}${usePreview ? "&preview=1" : ""}${lut ? `&lut=${encodeURIComponent(lut)}` : ""}${view ? `&sphericalCamera=${view}` : ""}`,
      );
      const headers: Record<string, string> = {};
      if (client.token) headers.Authorization = `Bearer ${client.token}`;
      if (sphericalCamera && taskId) {
        headers[TASK_HEADER] = taskId;
        if (task?.startedAt) headers[ATTEMPT_HEADER] = task.startedAt;
      }
      const response = await fetchImpl(url, { headers, signal: opts.signal });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        throw new ScarletApiError(response.status, body?.error?.code ?? "frame_failed", body?.error?.message ?? response.statusText);
      }
      return response;
    });
    return {
      bytes: Buffer.from(await res.arrayBuffer()),
      mimeType: res.headers.get("content-type")?.split(";")[0] || (format === "png" ? "image/png" : "image/jpeg"),
    };
  }

  /**
   * One frame of a source recording, or of `area` of it in percent, `width` pixels wide. A whole frame comes from the
   * recording's preview copy when the copy is at least that size, as the editor's own frames do, and from the original
   * otherwise; a closer look at an area, or a grid, is always drawn from the original. On 2026-11-29 an editor's
   * 4K 10-bit camera files took over a minute and a half a frame from the original, 133 of 173 frames slow.
   */
  async function sourceFrame(mediaId: string, t: number, width: number, area?: readonly number[], grid?: boolean, lut?: string) {
    const { bytes, mimeType } = await sourceFrameBytes(mediaId, t, { width, area, grid, lut });
    return { data: bytes.toString("base64"), mimeType };
  }

  // -- project & media ------------------------------------------------------

  tool(
    "project_get",
    "Get project settings, files (id, name, kind, duration s, fps, size, hasAudio, hasTranscript, origin, status if unready, 360° projection, HDR/Log/colour tags), graphics in use (graphic_get reads one), head version, duration, tracks, workspace counts and otherVersions for multiple mixes. Scarlet tone-maps HDR to SDR and converts known camera Log. A mix with editing: true is still being edited, never finished. editContext holds the task's selection, change/cut index, and note IDs. Use timeline_get for clips, and edits_list, mix_list, tasks_list or scarlet_status for full detail.",
    { drafts: z.boolean().optional().describe("Also list drawn graphics no clip plays") },
    async ({ drafts }) => {
      const asked = nextBaseAsk();
      const [detail, branchList, ws] = await Promise.all([
        client.workspace(projectId),
        client.branches(projectId, { duration: true, status: true }).catch(() => null),
        client.workspaceState(projectId, { summary: true }).catch(() => null),
      ]);
      const drawn = drawnMedia(detail.project.media, detail.timeline), brief = (used: boolean) => detail.project.media.filter(m => drawn.get(m.id) === used)
        .map(m => ({ id: m.id, name: m.name, ...(m.duration !== undefined && { duration: round2(m.duration) }), ...(m.graphic?.graphicId && { design: m.graphic.graphicId }) }));
      const inUse = brief(true), notInUse = brief(false);
      const media = detail.project.media.filter(m => !drawn.has(m.id)).map((m) => ({
        id: m.id, name: m.name, kind: m.kind, duration: m.duration, fps: m.fps, width: m.width, height: m.height,
        ...(m.projection && { projection: m.projection }),
        hasAudio: m.hasAudio, hasTranscript: Boolean(m.transcriptId),
        ...(m.status && m.status !== "ready" && { status: m.status }),
        ...(m.error && { error: m.error }),
        ...(m.missing && { missing: true }),
        ...(m.audioStreams?.length && { audioStreams: m.audioStreams }),
        ...(m.audioTrack !== undefined && { audioTrack: m.audioTrack }),
        ...(m.voiceRoles && { voiceRoles: m.voiceRoles }),
        ...(m.source && { source: m.source }),
        ...(m.provenance && { provenance: m.provenance }), ...(m.graphic && { graphic: m.graphic }),
        ...(colorEvidence(m.color) && { color: colorEvidence(m.color) }),
        ...(addedAfterRequest(m, task?.createdAt, task?.id) && { addedAfterThisRequest: true }),
      }));
      const tl = detail.timeline;
      moveBase(tl, asked);
      const currentBranch = detail.project.branch ?? "main";
      const otherVersions = (branchList?.branches ?? [])
        .filter((b): b is typeof b & { head: string } => b.name !== currentBranch && Boolean(b.head))
        .map(b => ({
          name: b.name,
          version: b.head,
          aspect: b.settings?.aspect ?? detail.project.settings.aspect,
          width: b.settings?.width ?? detail.project.settings.width,
          height: b.settings?.height ?? detail.project.settings.height,
          ...(b.duration !== undefined && { duration: b.duration }),
          ...(b.taskState && { editing: true, taskState: b.taskState }),
        }));
      return json({
        id: detail.project.id,
        name: detail.project.name,
        branch: currentBranch,
        settings: detail.project.settings,
        head: detail.project.head,
        ...(otherVersions.length > 0 && { otherVersions }),
        ...(ws?.summary && { workspace: ws.summary }),
        editContext: task && { ...task.context, dialogueRange: session.localRange },
        duration: tl ? timelineDuration(tl) : 0,
        media,
        ...(inUse.length && { graphics: inUse }),
        ...(notInUse.length && { graphicsNotInVideo: drafts ? notInUse : notInUse.length }),
        ...(media.some(m => m.addedAfterThisRequest) && { addedLater: "The editor added the files marked addedAfterThisRequest after sending this request. They aren't part of it unless the editor's words name them." }),
        tracks: tl ? tl.tracks.map((t) => ({ id: t.id, kind: t.kind, name: t.name, clips: t.clips.length, muted: t.muted, hidden: t.hidden })) : [],
      });
    },
  );

  /**
   * Whether the preview renders an inspection waits on are all done within `seconds`, said the moment they are. One that
   * failed or was cancelled throws. These were looked at every 300 or 500 ms until 2026-12-14: in five days of real edits
   * most calls to hear a passage ended just past one of those steps, not when the sound was ready.
   */
  async function rendersDone(ids: string[], seconds: number, signal?: AbortSignal) {
    const deadline = Date.now() + seconds * 1000;
    const done = await Promise.all(ids.map(async id => {
      for (;;) {
        const { render, waited } = await client.waitForRender(id, Math.max(0, deadline - Date.now()) / 1000, signal);
        if (render.state === "failed" || render.state === "cancelled") throw new Error(render.errorDetail || render.error || "Inspection preview was cancelled.");
        if (render.state === "done") return true;
        if (Date.now() >= deadline) return false;
        // An older engine answers at once.
        if (!waited) await delay(300, undefined, { signal });
      }
    }));
    return done.every(Boolean);
  }

  async function inspect(request: () => Promise<InspectionResult>, onReady?: (windows: InspectionWindow[]) => void, batchSignal?: AbortSignal): Promise<ToolResult> {
    let result = await request();
    if (result.state === "preparing" && await rendersDone(result.renderIds, batchSignal ? 120 : 10, batchSignal)) result = await request();
    if (result.state === "preparing" && batchSignal) throw new Error("The preview is still preparing. Retry this window.");
    if (result.state === "preparing") {
      notePreparing();
      return text("Scarlet is preparing the inspection windows. Repeat this call to collect them. Render IDs: " + result.renderIds.join(", "));
    }
    onReady?.(result.windows);
    const content: ToolResult["content"] = [];
    if (result.total !== undefined) content.push({ type: "text", text: JSON.stringify({
      index: result.index, total: result.total, newEvents: result.newEvents,
      comparison: result.newEvents
        ? "Potential new events on the proposed timeline." + (caps.images ? " Check the images before acting." : "")
        : "Only one side has playable footage.",
    }) });
    for (const { jpeg, wav, ...window } of result.windows) {
      content.push({ type: "text", text: JSON.stringify(window) });
      if (caps.images) content.push({ type: "image", mimeType: "image/jpeg", data: jpeg });
      if (listen && wav) {
        const tag = `${window.id}-${window.label.toLowerCase().replace(/\W+/g, "-")}-${window.range.start.toFixed(2)}-${window.range.end.toFixed(2)}`;
        const how = window.label === "After"
          ? "Open this WAV file with your own file viewer to hear the rendered join as the viewer will hear it."
          : "Open this WAV file with your own file viewer to hear the original passage around this edge.";
        content.push(...await deliverWav(listen, wav, `listen/review-${tag}.wav`,
          { label: window.label, version: window.id, range: window.range }, how, writeArtifact));
      }
    }
    return { content };
  }

  const reviewPassages = new Set<string>();
  // A sheet can arrive pages later. Replaying its cursor mustn't replace a more recent look.
  const sheetOrder = new WeakMap<PictureRequest, number>();
  async function pinPictures(requests: PictureRequest[]) {
    const asked = nextBaseAsk();
    const needsHead = (r: PictureRequest) => !r.mediaId && (!r.version || r.version === "head");
    if (requests.some(needsHead)) {
      const { project } = await getHeader();
      if (!project.head) throw new Error("The timeline has no footage yet.");
      requests = requests.map(r => needsHead(r) ? { ...r, version: project.head! } : r);
    }
    for (const r of requests) sheetOrder.set(r, asked);
    return requests;
  }
  async function preparePictures(request: PictureRequest, signal?: AbortSignal): Promise<PreparedPictures> {
    let windows: InspectionWindow[] = [];
    const result = await inspect(() => client.contactSheet(projectId, request, signal), ready => { windows = ready; }, signal);
    if (request.overview) {
      const [w] = windows;
      if (windows.length !== 1 || !w?.jpeg || !w.timestamps.length) throw new Error("No pictures returned for this row. Retry the overview page.");
      if (w.clock !== "timeline" || w.id !== request.version) throw new Error("Pictures belong to a different version. Retry the overview page.");
    }
    return { request, result, windows };
  }
  async function deliverPictures({ request, result, windows }: PreparedPictures) {
    for (const w of windows) {
      if (!w.jpeg || !w.timestamps.length) continue;
      if (w.clock === "timeline" && caps.images) {
        if (!request.overview) readPassage(w.id, w.range);
        session.sawPictures(w.id, w.timestamps, sheetOrder.get(request)!);
      }
      const key = JSON.stringify([w.clock, w.id, w.range]);
      if (taskId && scanScopes.size && !reviewPassages.has(key)) {
        reviewPassages.add(key);
        const n = reviewPassages.size;
        if (n === 1 || n % 10 === 0) await postEvent({ type: "log", data: { kind: "editor_progress", reviewCounter: "pictures", count: n },
          text: n === 1 ? "The first passage is ready for picture review." : `Prepared frames for ${n} passages in the edit.` });
      }
    }
    return result;
  }

  // A sheet holds 12 frames. A call asking for more gets 12 and is told so: refused, 44 calls in the editor's runs each
  // cost a turn that re-read the whole run to ask again (2026-11-24). Scene mode reads every frame of its window, so a
  // longer one is answered with evenly spaced frames across all of it, and told so: six surveys of 102–320 s were
  // refused at two minutes (2026-11-30).
  const sheetOptions = { ...SheetOptions, count: z.number().int().min(1).default(9).describe(`Frames in the sheet, up to ${SHEET_MOST}; more are answered with ${SHEET_MOST}. One is the frame at \`from\``) };
  const SheetInput = z.object({ ...sheetOptions, mediaId: z.string().min(1).optional(), version: z.string().min(1).optional() });
  const longScene = (args: z.infer<typeof SheetInput>) => args.mode === "scene" && args.to - args.from > SCENE_SHEET_SECONDS + 1e-6;
  const sheetRequest = (args: z.infer<typeof SheetInput>) =>
    SheetRequest.parse({ ...args, count: Math.min(args.count, SHEET_MOST), ...(longScene(args) && { mode: "uniform" }) });
  const answeredWith = (asked: z.infer<typeof SheetInput>[]): ToolResult["content"] => [
    ...asked.some(a => a.count > SHEET_MOST) ? [`A sheet holds ${SHEET_MOST} frames, so each asked for more has ${SHEET_MOST}. For more, split the window.`] : [],
    ...asked.some(longScene) ? [`Scene mode reads every frame to find the shot changes, so it covers up to ${SCENE_SHEET_SECONDS} s: each longer window asked in scene mode has evenly spaced frames across all of it. For its shot changes, split it into windows of up to ${SCENE_SHEET_SECONDS} s.`] : [],
  ].map(text => ({ type: "text", text }));

  tool("frame_contact_sheet",
    `See timestamped frames from one source or timeline window, evenly spaced across it however long it is. Use activity mode (up to 12 s) for pause checks, scene mode (up to ${SCENE_SHEET_SECONDS} s) for shots, or focus for a cut boundary. For two or more windows use frame_contact_sheet_batch, which returns all of them in one result.`,
    { ...sheetOptions, mediaId: z.string().optional(), version: z.string().optional() },
    async args => {
      const [request] = await pinPictures([sheetRequest(args)]);
      const result = await deliverPictures(await preparePictures(request!));
      return { ...result, content: [...answeredWith([args]), ...result.content] };
    });

  // One call waits for the whole batch, a margin under the harness's tool deadline (toolWaitSeconds): 25 s for a
  // client Scarlet didn't launch, as before.
  const reviewer = caps.images && task?.kind === "watch_review_check" && task.context.finalReview && task.context.pictureReview ? task : undefined;
  const batches = new PictureBatches(preparePictures, { waitMs: toolWait(caps, 20) * 1000 });
  // On short-result hosts, leave room for the per-image labels and the next page cursor.
  const budget = caps.resultChars ?? DEFAULT_RESULT_CHARS;
  const pageSize = Math.max(1, Math.min(8, Math.floor(budget / 4000)));
  const overviewPages = new Map<string, number>();
  let review: ReturnType<typeof client.pictureReview> | undefined;
  function overview() {
    const version = reviewer?.context.version;
    if (!reviewer || !version || version === "head") throw new Error("The overview needs a saved version to review.");
    return review ??= client.pictureReview(reviewer.id).then(plan => {
      if (plan.version !== version) throw new Error("The overview belongs to a different version. Retry the overview page.");
      const limit = Math.floor(budget / 500);
      if (plan.moves.length > limit) {
        plan.moves = plan.moves.slice(0, limit);
        plan.movesTruncated = true;
      }
      return plan;
    }).catch(error => { review = undefined; throw error; });
  }
  tool("frame_contact_sheet_batch",
    "Inspect 1–8 independent picture windows together, each as frame_contact_sheet takes one. One call returns every window's sheet, labeled by the index of its original window. If any took longer, nextCursor is set: collect the rest with batchId and that cursor until null. Activity sheets check every frame for pause decisions." +
      (reviewer ? " For the saved edit, overviewPage 1 returns camera moves and up to eight visual rows with pictures. Row indices count from zero across pages. Finish each batch before requesting nextOverviewPage. Stills leave motion between samples unverified." : ""),
    { windows: z.array(SheetInput).min(1).max(8).optional(), batchId: z.string().min(1).optional(), cursor: z.number().int().nonnegative().default(0),
      ...(reviewer && { overviewPage: z.number().int().min(1).optional().describe("Page of visual rows, starting at 1. Give this alone.") }) },
    async ({ windows, batchId, cursor, overviewPage: requestedPage }) => {
      const overviewPage = reviewer && typeof requestedPage === "number" ? requestedPage : undefined;
      if (overviewPage && (windows || batchId || cursor)) throw new Error("Give overviewPage alone.");
      if (!overviewPage && (!!windows === !!batchId || (windows && cursor))) throw new Error("Submit windows or collect a batchId with its cursor.");
      const pageNumber = overviewPage ?? (batchId ? overviewPages.get(batchId) : undefined);
      const plan = pageNumber ? await overview() : undefined;
      const offset = pageNumber ? (pageNumber - 1) * pageSize : 0;
      if (plan && offset && offset >= plan.rows.length) throw new Error("No more overview pages. Start at 1 and follow nextOverviewPage.");
      const rows = plan?.rows.slice(offset, offset + pageSize) ?? [];
      const id = batchId ?? batches.start(await pinPictures(plan ? rows.map<PictureRequest>(({ start, end }) => ({
        version: plan.version, from: start, to: end, mode: "uniform", count: 4, overview: true,
      })) : windows!.map((w, i) => {
        try { return sheetRequest(w); }
        catch (err) {
          if (err instanceof ZodError) {
            throw new ZodError(err.issues.map(issue => ({ ...issue, path: ["windows", i, ...issue.path] })));
          }
          throw err;
        }
      })));
      if (overviewPage) overviewPages.set(id, overviewPage);
      const page = await batches.collect(id, cursor);
      const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify({
        batchId: id, total: page.total, nextCursor: page.nextCursor,
        ...(plan && pageNumber && { version: plan.version, overviewPage: pageNumber, totalRows: plan.rows.length,
          nextOverviewPage: offset + page.total < plan.rows.length ? pageNumber + 1 : null,
          ...(pageNumber === 1 && !cursor && { moves: plan.moves, ...(plan.movesTruncated && { movesTruncated: true }) }),
          ...(!cursor && { rows: rows.map((row, index) => ({ ...row, index: offset + index })) }) }),
      }) }, ...answeredWith(windows ?? [])];
      for (const item of page.items) {
        content.push({ type: "text", text: JSON.stringify({ index: offset + item.index, ...("error" in item && { error: item.error }) }) });
        if ("pictures" in item) content.push(...(await deliverPictures(item.pictures)).content);
      }
      return { content };
    });

  // A delivery is not a listen. The server also requires the helper's explicit acknowledgement.
  async function helperDelivery(clip: HelperDelivery) {
    if (task?.kind === "listen_check") await postEvent({ type: "log", text: "", data: { kind: "helper_delivery", ...clip } });
  }

  /**
   * A passage of a recording for the model to hear: the audio itself, or the WAV file written to the task folder and
   * where it is. One call's files keep apart by the passage's place, so a second listen to it reads the same file.
   */
  async function heard(mediaId: string, from: number, to: number, voice: z.infer<typeof SourceAudioOptions.voice>): Promise<ToolResult["content"]> {
    const { wav } = await client.sourceAudio(projectId, { mediaId, from, to, ...(voice && { voice }) });
    const name = `listen/${mediaId}-${from.toFixed(2)}-${to.toFixed(2)}${voice ? `-${voice.replace(/\W+/g, "-")}` : ""}.wav`;
    const file = listen?.by === "file" ? await writeArtifact!(name, Buffer.from(wav, "base64")) : undefined;
    if (wav) await helperDelivery({ mediaId, from, to, voice, audio: true, video: false });
    if (!file) return [{ type: "audio", mimeType: "audio/wav", data: wav }];
    return [{ type: "text", text: JSON.stringify({ listen: file, mediaId, from, to, seconds: +(to - from).toFixed(2),
      how: "Open this WAV file with your own file viewer to hear the passage. Its start is the recording's second `from`." }) }];
  }

  // The helper can finish minutes after the request. Its results still describe the pinned cut.
  async function reviewVersion(version?: string) {
    if (!version) return {};
    const current = await getHeader().then(h => h.project.head).catch(() => undefined);
    return current && current !== version ? {
      currentVersion: current,
      earlierVersion: "This review covers a different cut. Its times and findings belong to the version reviewed. Check changed passages on the current version before relying on them.",
    } : {};
  }

  const watches = watching(caps, !!writeArtifact);
  const canWatchTool = watches && listen ? "watch_video"
    : watcher && taskId && task && (isProjectEditTask(task) || isHandOff(task)) ? "watch" : undefined;
  const overAudioLimit = (limit: number, what: string, from: number, to: number) =>
    `Choose a passage of up to ${limit} s: ${what} ${from}–${to} is ${(to - from).toFixed(2)} s. ` +
    `Split a longer passage into consecutive windows of up to ${limit} s${canWatchTool ? `, or use ${canWatchTool} for a longer stretch` : ""}.`;

  /** A stretch of the edit this run heard as the viewer will: the closing check sets the joins it held beside the pass's. */
  const noteHeard = (version: string | undefined, from: number, to: number) => version
    ? postEvent({ type: "log", text: "", data: { kind: "edit_heard", confirmed: true, version, from, to } }).catch(() => undefined)
    : undefined;

  // Delivery only gives the model a chance to inspect the clip. A single-use receipt binds its later
  // observation to the precise version, clock and channels we delivered, even if the head has moved.
  type Playback = { version: string; from: number; to: number; audio: boolean; video: boolean };
  const pending = new Map<string, Playback>();
  function delivered(clip: Playback) {
    if (!taskId || task?.kind === "listen_check") return {};
    const receipt = randomUUID();
    pending.set(receipt, clip);
    return { receipt, confirm: "After playback call playback_confirm with this receipt and what you heard or saw. Omit any channel you could not inspect. Never confirm a failed playback." };
  }
  tool("playback_confirm", "Record what you heard or saw after opening a passage of the edit. Use its receipt once. Only describe channels you actually inspected.",
    { receipt: z.string().min(1).describe("The receipt returned with this passage of the edit"), heard: z.string().trim().min(1).max(2000).optional(), saw: z.string().trim().min(1).max(2000).optional() },
    async ({ receipt, heard, saw }) => {
      const clip = pending.get(receipt);
      if (!clip) return text("Unknown or already confirmed playback receipt.");
      if ((!heard && !saw) || (heard && !clip.audio) || (saw && !clip.video)) return text("Describe only what you heard or saw in this clip.");
      if ([heard, saw].some(s => s && /^(?:NOT HEARD|NOT SEEN)\b|^Done\.?$/i.test(s))) return text("Leave failed playback unconfirmed.");
      pending.delete(receipt);
      const { version, from, to } = clip;
      const result = await postEvent({ type: "log", text: "", data: { kind: heard ? "edit_heard" : "edit_watched",
        confirmed: true, watched: !!saw, version, from, to, heard, saw } });
      if (!result.posted) {
        pending.set(receipt, clip);
        return text("Playback was not recorded. Retry with the same receipt.");
      }
      if (heard && task?.kind === "instruction_check") await postEvent({ type: "log", text: "", data: { kind: "instruction_evidence", clock: "edit", version, from, to } });
      if (saw && task?.kind === "instruction_check") await postEvent({ type: "log", text: "", data: { kind: "instruction_evidence", clock: "edit", version, from, to, watched: true } });
      return json({ confirmed: true, version, from, to });
    });

  /** The edit's own sound over a stretch of timeline seconds, as the viewer will hear it, or why it isn't ready yet. */
  async function editSound(version: string | undefined, from: number, to: number) {
    const ask = { version: version && version !== "head" ? version : (await getHeader()).project.head ?? undefined, from, to };
    const mixed = () => client.editAudio(projectId, ask, Math.min(20, waitLeft(15)));
    let res = await mixed();
    while (res.state === "preparing" && waitLeft(15) > 0) {
      if (await rendersDone(res.renderIds, waitLeft(15))) res = await mixed();
    }
    return res;
  }
  async function editHeard(version: string | undefined, from: number, to: number): Promise<ToolResult["content"] | string> {
    const res = await editSound(version, from, to);
    if (res.state === "preparing") {
      notePreparing();
      return `Scarlet is preparing the edit's sound for ${from}–${to} s (version ${res.version}). Call again with the same stretch and version ${res.version} to hear it.`;
    }
    const stale = await reviewVersion(res.version);
    const meta = { clock: "edit", version: res.version, ...stale, from: res.from, to: res.to };
    const file = listen?.by === "file"
      ? await writeArtifact!(`listen/edit-${res.version}-${res.from.toFixed(2)}-${res.to.toFixed(2)}.wav`, Buffer.from(res.wav, "base64")) : undefined;
    const clip = { version: res.version, from: res.from, to: res.to, audio: true, video: false };
    if (res.wav) await helperDelivery(clip);
    const receipt = res.wav ? delivered(clip) : {};
    if (!file) return [{ type: "text", text: JSON.stringify({ ...meta, ...receipt }) }, { type: "audio", mimeType: "audio/wav", data: res.wav }];
    return [{ type: "text", text: JSON.stringify({ listen: file, ...meta, ...receipt, seconds: +(res.to - res.from).toFixed(2),
      how: "Open this WAV file with your own file viewer to hear the edit as the viewer will: every cut, crossfade, level, effect and music bed. Its start is the edit's timeline second `from`." }) }];
  }

  // Either clock: a recording in its own seconds (mediaId), or the edit as the viewer hears it (version, default head).
  const HearOptions = {
    ...SourceAudioOptions,
    mediaId: z.string().min(1).optional().describe("A recording to hear, in its own seconds. Omit to hear the edit"),
    version: z.string().min(1).optional().describe("The edit's version to hear, in timeline seconds; default head. Only without mediaId"),
  };

  // Offered only to a model that can hear (see agentCapabilities).
  tool("source_audio",
    `Listen to up to ${listen?.most ?? SOURCE_AUDIO_IN_RESULT} seconds of an original microphone or video, in source seconds (mediaId), or of the edit itself as the viewer will hear it, in timeline seconds (leave out mediaId; version, default head). ` +
      "A recording: hear where a restart's abandoned attempt starts and ends, compare takes, or hear an edge before deciding a cut. The edit: hear a join after you cut it, an audio effect or cleanup, a music bed under speech, levels across a cut." +
      (listen?.by === "file" ? " Scarlet writes the passage as a WAV file to your task folder and says where: open it with your own file viewer to hear it." : ""),
    HearOptions, async ({ mediaId, version, from, to, voice }) => {
      const most = listen?.most ?? SOURCE_AUDIO_IN_RESULT;
      if (mediaId && version) return text("Give a recording (mediaId) or a version of the edit, not both.");
      if (to - from > most + 1e-6) return text(overAudioLimit(most, mediaId ?? "the edit", from, to));
      if (!mediaId) {
        const got = await editHeard(version, from, to);
        return typeof got === "string" ? text(got) : { content: got };
      }
      return { content: await heard(mediaId, from, to, voice) };
    });

  const toldHelpers = new Set<string>();
  const noteHelper = async (role: "Hearing" | "Vision", by: string) => {
    const line = `${role} · ${by}`;
    if (toldHelpers.has(line)) return;
    toldHelpers.add(line);
    await postEvent?.({ type: "log", text: line, data: { kind: "editor_progress", activity: line } }).catch(() => {});
  };

  /** Among several asked at once, one that starts past the end says so in its place, and the others are answered. */
  const pastTheEnd = ({ from, to }: { from: number; to: number }) => (err: unknown) => {
    if (err instanceof ScarletApiError && err.code === "outside") return { from, to, error: err.message };
    throw err;
  };

  // A request whose model can't hear has another model listen for it, when one that can is signed in.
  // Keep the tool description static (never interpolate the live model name) so tool schemas stay prompt-cached.
  if (!listen && listener && taskId && task && (isProjectEditTask(task) || isHandOff(task))) tool("listen",
    `Have Scarlet's listening model (a model that can hear) listen to up to ${SOURCE_AUDIO_MOST} seconds for you and answer your question about it in words: an original microphone or video in its own seconds (mediaId), or the edit itself as the viewer will hear it, in timeline seconds (leave out mediaId; version, default head). You can't hear, and a transcript misses what an editor hears: a false start that reads as a finished line, a word cut off or slurred, a repeated word the transcript tidied away, an off-camera aside, crew chatter, muttered editor note or trailing-off abandoned take that looks like narration on paper, a hum or a click. ` +
      "Use it proactively during dialogue cutting whenever text alone can't settle delivery: decide where a restart's abandoned attempt ends and the kept line begins (for a restart, give it the stretch from before the first try to the line said through, since the join alone sounds fine), distinguish full-voice viewer address from muttered notes, crew chatter or brainstorming, and compare competing takes on energy and clarity. Hear the edit to check what you did: a join after a cut, an audio effect or cleanup, a music bed under speech. " +
      "Ask an open question, such as what is said there, how it is delivered, and whether any point sounds like a rough edit, and don't name the flaw you expect: a listener told what to find tends to find it. It answers from the sound, with times on the clock you gave, and says what it is unsure of. " +
      "A listen takes a minute or so, and several can run in parallel: call listen for independent passages in parallel in the same turn, or pass `passages` (up to 4) to check multiple spots on the same recording/version in one call; asked again with the same passage and question, it returns the answer already given. When that answer doesn't hold up (it contradicts what you measured, or misses what you asked), ask with `again` for a fresh listen.",
    { mediaId: HearOptions.mediaId, version: HearOptions.version,
      from: HearOptions.from.optional(), to: HearOptions.to.optional(), voice: HearOptions.voice,
      question: z.string().trim().min(1).max(2000).optional().describe("What to listen for, in plain words (for a single passage)"),
      passages: z.array(z.object({
        from: HearOptions.from, to: HearOptions.to, voice: HearOptions.voice,
        question: z.string().trim().min(1).max(2000).describe("What to listen for in this passage, in plain words"),
      })).min(1).max(4).optional().describe("Check up to 4 passages on the same recording or edit version in parallel in one call, instead of from/to/question"),
      again: z.literal(true).optional().describe("Listen afresh instead of returning the answer already given") },
    async ({ mediaId, version, from, to, voice, question, passages, again }) => {
      if (mediaId && version) return text("Give a recording (mediaId) or a version of the edit, not both.");
      const what = mediaId ?? "the edit";
      const runOne = async (p: { from: number; to: number; voice?: z.infer<typeof SourceAudioOptions.voice>; question: string }, pinned: string | undefined) => {
        if (!(p.to > p.from)) return { from: p.from, to: p.to, error: `Choose a passage that ends after it starts: ${p.from}–${p.to}.` };
        if (p.to - p.from > SOURCE_AUDIO_MOST + 1e-6) return { from: p.from, to: p.to, error: overAudioLimit(SOURCE_AUDIO_MOST, what, p.from, p.to) };
        const heard = await client.listen(projectId, { taskId, ...(mediaId ? { mediaId } : pinned ? { version: pinned } : {}), from: p.from, to: p.to, ...(p.voice && { voice: p.voice }), question: p.question, ...(again && { again }) }, waitLeft(10));
        const by = heard.state === "unavailable" ? undefined : modelDisplayName(heard.by);
        if (by && (heard.state === "heard" || heard.state === "listening")) await noteHelper("Hearing", by);
        const where = mediaId ? `${mediaId} ${p.from}–${p.to} s` : `the edit${pinned ? ` (version ${pinned})` : ""} ${p.from}–${p.to} s`;
        if (heard.state === "heard" && !mediaId) await noteHeard(pinned, p.from, p.to);
        if (heard.state === "heard") return { from: p.from, to: p.to, heardBy: by, heard: heard.answer };
        if (heard.state === "listening") return { from: p.from, to: p.to, listening: `${by} is still listening to ${where}. Call listen again with the same passage and question for its answer.` };
        if (heard.state === "failed") return { from: p.from, to: p.to, error: `${by} couldn't listen to ${where}: ${heard.error} Ask again to have it listen afresh.` };
        return { from: p.from, to: p.to, unavailable: `Hearing is unavailable: ${heard.reason} Do not pretend you heard this passage — tell the editor clearly why hearing couldn't run.` };
      };
      if (passages?.length) {
        const pinned = mediaId ? undefined : version && version !== "head" ? version : (await getHeader()).project.head ?? undefined;
        const results = await Promise.all(passages.map(p => runOne(p, pinned).catch(pastTheEnd(p))));
        const payload = json({ ...(mediaId ? { mediaId } : { version: pinned, ...await reviewVersion(pinned) }), results });
        return results.every(r => "unavailable" in r) ? { ...payload, isError: true } : payload;
      }
      if (from === undefined || to === undefined || !question) return text("Give from, to, and question for one passage, or passages (1 to 4) for several.");
      if (!(to > from)) return text(`Choose a passage that ends after it starts: ${from}–${to}.`);
      if (to - from > SOURCE_AUDIO_MOST + 1e-6) return text(overAudioLimit(SOURCE_AUDIO_MOST, what, from, to));
      const pinned = mediaId ? undefined : version && version !== "head" ? version : (await getHeader()).project.head ?? undefined;
      const single = await runOne({ from, to, voice, question }, pinned);
      if ("heard" in single) return json({ ...(mediaId ? { mediaId } : { version: pinned, ...await reviewVersion(pinned) }), ...single });
      if ("unavailable" in single && single.unavailable) return { content: [{ type: "text" as const, text: single.unavailable }], isError: true };
      return text(single.listening ?? single.error ?? "Couldn't listen to that passage.");
    });

  /** Where a stretch is: a recording's own seconds, or the edit's, as the tools take them. */
  const watchTarget = (mediaId: string | undefined, version: string | undefined, from: number, to: number) =>
    `${mediaId ? `${mediaId} ${from}–${to} s` : `the edit${version ? ` (version ${version})` : ""} ${from}–${to} s`}`;
  const WATCH_MINUTES = WATCH_SECONDS / 60;
  /** Why a stretch can't be watched as asked, or nothing. */
  const watchRefusal = ({ mediaId, version, from, to, slow }: { mediaId?: string; version?: string; from: number; to: number; slow?: number }) =>
    mediaId && version ? "Give a recording (mediaId) or a version of the edit, not both."
    : !(to > from) ? `Choose a stretch that ends after it starts: ${from}–${to}.`
    : watchPlays({ from, to, slow }) > WATCH_SECONDS + 1e-6
      ? `Choose a stretch that plays for up to ${WATCH_MINUTES} minutes: ${from}–${to}${slow && slow > 1 ? ` slowed ${slow} times` : ""} plays for ${(watchPlays({ from, to, slow }) / 60).toFixed(1)}.`
    : undefined;
  const watchCost = `about ${WATCH_TOKENS_A_SECOND} tokens for each second it plays (a minute is about ${Math.round(WATCH_TOKENS_A_SECOND * 60 / 1000)},000, ten minutes about ${Math.round(WATCH_TOKENS_A_SECOND * 600 / 1000)},000)`;

  const samples = caps.sampledVision && task?.context.watchCheck;
  // A sampled check uses the same pinned recording or timeline and the same time range for both inputs.
  tool("watch_video",
    samples ? samplesDescription : (listen ? "Watch video with sound. " : "Watch video without sound. ") +
      `Up to ${WATCH_MINUTES} minutes. Give a recording in its own seconds (mediaId), or leave it out for the edit in timeline seconds (version, default head). ` +
      "Watch a short stretch, 30 seconds to 2 minutes round what you changed or want to judge: it comes back fastest and costs least, and several can be watched in turn. Play the whole edit through only when the editor asks to see all of it. " +
      "Scarlet writes a small MP4 to your task folder and says where: open it with your own file viewer. Watch to judge what stills and a transcript can't: how a moment plays, whether a graphic lands with the words, what happens on screen in a demo, which take reads better. " +
      `Each picture shows its own time in its top-left corner, on the clock you asked for: give times from there. Your viewer gives you the clip as one picture a second, ${watchCost}, and what you watch stays in your context. ` +
      `Something on screen for under a second can fall between two pictures: \`slow\` (up to ${WATCH_SLOWEST}×) plays a short stretch that many times slower, without sound, for that many pictures of each second (e.g. slow ${WATCH_SLOWEST} over ~0.5–1 s shows every frame of a 30 fps cut). For one exact frame, or small text, use media_frame or frame_contact_sheet.`,
    { ...WatchOptions, ...(samples && { ...sampleOptions, slow: sampleSpeed }) },
    async ({ mediaId, version, from, to, slow, fps: rate }) => {
      const refusal = watchRefusal({ mediaId, version, from, to, slow });
      if (refusal) return text(refusal);
      const ask = { ...(mediaId && { mediaId }), ...(!mediaId && { version: version && version !== "head" ? version : (await getHeader()).project.head ?? undefined }), from, to, ...(slow && slow > 1 && { slow }) };
      if (samples) {
        const fps = sampleOptions.fps.parse(rate);
        const target = mediaId ? { mediaId } : { version: ask.version };
        const checkDuration = samples.to - samples.from;
        const overview = fps === undefined && checkDuration > 2 && (slow ?? 1) === 1;
        const sourceFps = overview ? undefined : mediaId
          ? (await getProject()).project.media.find(m => m.id === mediaId)?.fps
          : (await getHeader()).project.settings.fps;
        return visionSamples(target, { from, to, slow, fps, sourceFps, checkDuration }, async (times, until) => {
          if (!overview) {
            if (mediaId) return sampleFrames(times, async t => (await sourceFrame(mediaId, t, 640)).data);
            if (!ask.version) throw new Error("The timeline has no footage yet.");
            const { pictures } = await client.timelinePictures(projectId, { version: ask.version, times, width: 640 });
            return sampleFrames(times, async (t, i) => {
              const picture = pictures[i];
              if (!picture || picture.time !== t) throw new Error("Missing or misplaced edit frame.");
              return picture.jpeg;
            });
          }
          // Keep the inexpensive single-decode sheet for long overviews.
          const { windows, result } = await preparePictures({ ...target, from, to: until, count: times.length, mode: "uniform" });
          if (!windows.length) return result;
          const [w] = windows;
          if (!w?.jpeg || !w.timestamps.length || w.id !== (mediaId ?? ask.version) || w.clock !== (mediaId ? "source" : "timeline")) {
            throw new Error("No frames for the requested stretch.");
          }
          return result;
        }, async until => {
          if (mediaId) {
            try { return (await client.sourceAudio(projectId, { mediaId, from, to: until })).wav; }
            catch (err) {
              if (err instanceof ScarletApiError && err.code === "no_audio") return undefined;
              throw err;
            }
          }
          const res = await editSound(ask.version, from, until);
          if (res.state !== "ready") throw new Error("The edit’s sound is preparing. Repeat this call.");
          if (res.version !== ask.version || res.from > from || res.to < until) throw new Error("The edit’s sound did not cover this stretch.");
          return res.wav;
        }, helperDelivery);
      }
      const whole = clipRoom && ask.version ? await session.peekTimeline(ask.version).then(timelineDuration).catch(() => undefined) : undefined;
      const mostBytes = await clipRoom?.(watchPlays({ from, to, slow }), whole);
      const request = { ...ask, ...(mostBytes && { mostBytes }) };
      // A long clip takes minutes to make, and the edit's is drawn from its preview render: wait while this call has time.
      const waits = () => Math.max(0, Math.min(20, waitLeft(15)));
      let clip = await client.watchClip(projectId, request, waits());
      while (clip.state === "preparing" && waitLeft(15) > 0) {
        if (await rendersDone(clip.renderIds, waitLeft(15))) clip = await client.watchClip(projectId, request, waits());
      }
      if (clip.state === "preparing") {
        notePreparing();
        return text(`Scarlet is preparing the clip of ${watchTarget(mediaId, version, from, to)}. Call watch_video again with the same stretch to watch it.`);
      }
      // The stretch as made: one asked to run past the end stops there.
      const ends = Math.min(to, clip.to);
      const name = `watch/${clip.clock}-${clip.id}-${from.toFixed(2)}-${ends.toFixed(2)}${clip.slow > 1 ? `-slow${clip.slow}` : ""}.mp4`.replace(/[^\w./-]+/g, "-");
      const file = await writeArtifact!(name, Buffer.from(clip.mp4, "base64"));
      const plays = +watchPlays({ from, to: ends, slow: clip.slow }).toFixed(2);
      const passage = { from: clip.from, to: ends, audio: !!listen && clip.sound && clip.slow <= 1, video: true, slow: clip.slow };
      if (clip.mp4) await helperDelivery({ ...passage, ...(clip.clock === "edit" ? { version: clip.id } : { mediaId: clip.id }) });
      const receipt = clip.mp4 && clip.clock === "edit" ? delivered({ version: clip.id, ...passage }) : {};
      return json({ watch: file, ...receipt, clock: clip.clock, ...(clip.clock === "source" ? { mediaId: clip.id } : { version: clip.id, ...await reviewVersion(clip.id) }), from, to: +ends.toFixed(3), seconds: +(ends - from).toFixed(2),
        ...(ends < to - 0.05 && { ends: `${clip.clock === "edit" ? "The edit" : "The recording"} ends at ${+ends.toFixed(2)} s.` }),
        ...(clip.slow > 1 && { slow: clip.slow, plays }),
        ...(mostBytes && { quality: "Made smaller than usual, to fit what is left of the sound and video this conversation can hold: its fine detail is softer than the video's own." }),
        ...(!passage.audio && { sound: !listen ? "Audio playback is unavailable." : clip.slow > 1 ? "A slowed clip has no sound." : "This recording has no sound." }),
        ...(clip.clock === "edit" && task?.kind !== "watch_review_check" && task?.kind !== "listen_check" && { next: AFTER_WATCH }),
        how: "Open this MP4 with your own file viewer to watch it" + (passage.audio ? ", picture and sound." : ".") + (clip.labelled
          ? ` Each picture shows its time on the ${clip.clock === "edit" ? "edit's timeline" : "recording's own clock"} in its top-left corner.`
          : ` The clip starts at ${clip.clock === "edit" ? "timeline" : "source"} second ${from}${clip.slow > 1 ? ` and plays ${clip.slow} times slower: divide the clip's own times by ${clip.slow}, then add that` : ": add that to the clip's own times"}.`) });
    });

  // A request whose model can't watch has another model watch for it, when one that can is signed in.
  // Keep the tool description static (never interpolate the live model name) so tool schemas stay prompt-cached.
  const watchSpeed = watcher?.sampledVision ? sampleSpeed : WatchOptions.slow;
  if (!watches && watcher && taskId && task && (isProjectEditTask(task) || isHandOff(task))) tool("watch",
    `Have Scarlet's vision model (a model that watches video) watch up to ${WATCH_MINUTES} minutes for you and answer your question about it in words: a recording in its own seconds (mediaId), or the edit as the viewer will see and hear it, in timeline seconds (version, default head). ` +
      "Ask about a short stretch, 30 seconds to 2 minutes round what you changed or want to judge: it comes back fastest. Have the whole edit watched only when the editor asks for all of it. " +
      (caps.images
        ? "You see stills and read a transcript, which miss how a moment plays: whether a graphic lands with the words, what happens on screen in a demo, whether a cut feels abrupt, whether visuals keep moving with varied layouts instead of repeating static slides, and which take reads better. Ask what you need to decide. "
        : "You can't see pictures or watch video, so ask it proactively whenever you need to see what's on screen, how a frame looks, or how a moment plays: whether a graphic lands with the words, what happens in a demo, whether layouts vary and keep the speaker visible, whether a cut feels abrupt, and which take reads better. Ask what you need to decide. ") +
      `Ask an open question, such as what happens and whether anything plays wrong, and don't name the flaw you expect: a watcher told what to find tends to find it. It answers from what it watched, with times on the clock you asked for, and says what it is unsure of.` +
      (watcher.sampledVision ? " Ask for up to two seconds at a time to inspect motion at the source frame rate with sound. Longer stretches start with a sparse overview." :
        ` It takes in one picture a second, so something on screen for under a second can fall between two: \`slow\` (up to ${WATCH_SLOWEST}×) has it watch a short stretch that many times slower, without sound (e.g. slow ${WATCH_SLOWEST} over ~0.5–1 s shows every frame of a 30 fps cut).`) +
      (caps.images ? " For one exact frame, or small text, use media_frame or frame_contact_sheet. " : " ") +
      "A watch takes a minute or two, longer for a long stretch, and several can run in parallel: call watch for independent stretches in parallel in the same turn, or pass `stretches` (up to 4) to check multiple stretches on the same recording/version in one call; asked again with the same stretch and question, it returns the answer already given. When that answer doesn't hold up, ask with `again` for a fresh watch. " +
      AFTER_WATCH,
    { mediaId: WatchOptions.mediaId, version: WatchOptions.version,
      from: WatchOptions.from.optional(), to: WatchOptions.to.optional(), slow: watchSpeed,
      question: z.string().trim().min(1).max(2000).optional().describe("What to watch for, in plain words (for a single stretch)"),
      stretches: z.array(z.object({
        from: WatchOptions.from, to: WatchOptions.to, slow: watchSpeed,
        question: z.string().trim().min(1).max(2000).describe("What to watch for in this stretch, in plain words"),
      })).min(1).max(4).optional().describe("Watch up to 4 stretches on the same recording or edit version in parallel in one call, instead of from/to/question"),
      again: z.literal(true).optional().describe("Watch afresh instead of returning the answer already given") },
    async ({ mediaId, version, from, to, slow, question, stretches, again }) => {
      if (mediaId && version) return text("Give a recording (mediaId) or a version of the edit, not both.");
      const runOne = async (s: { from: number; to: number; slow?: number; question: string }, pinned: string | undefined) => {
        const refusal = watchRefusal({ mediaId, version, from: s.from, to: s.to, slow: s.slow });
        if (refusal) return { from: s.from, to: s.to, error: refusal };
        const seen = await client.watch(projectId, { taskId, ...(mediaId ? { mediaId } : pinned ? { version: pinned } : {}), from: s.from, to: s.to, ...(s.slow && s.slow > 1 && { slow: s.slow }), question: s.question, ...(again && { again }) }, waitLeft(10));
        const by = seen.state === "unavailable" ? undefined : modelDisplayName(seen.by);
        if (by && (seen.state === "seen" || seen.state === "watching")) await noteHelper("Vision", by);
        const where = watchTarget(mediaId, pinned, s.from, s.to);
        if (seen.state === "seen" && seen.heard && !mediaId && (watcher.sampledVision || !(s.slow && s.slow > 1))) await noteHeard(pinned, s.from, s.to);
        if (seen.state === "seen") return { from: s.from, to: s.to, ...(s.slow && s.slow > 1 && { slow: s.slow }), seenBy: by, seen: seen.answer };
        if (seen.state === "watching") return { from: s.from, to: s.to, watching: `${by} is still watching ${where}. Call watch again with the same stretch and question for its answer.` };
        if (seen.state === "failed") return { from: s.from, to: s.to, error: `${by} couldn't watch ${where}: ${seen.error} Ask again to have it watch afresh.` };
        return { from: s.from, to: s.to, unavailable: `Vision is unavailable: ${seen.reason} Do not pretend you watched the video — tell the editor clearly why vision couldn't run.` };
      };
      if (stretches?.length) {
        const pinned = mediaId ? undefined : version && version !== "head" ? version : (await getHeader()).project.head ?? undefined;
        const results = await Promise.all(stretches.map(s => runOne(s, pinned).catch(pastTheEnd(s))));
        const payload = json({
          ...(mediaId ? { mediaId } : { version: pinned, ...await reviewVersion(pinned) }),
          results,
          ...(!mediaId && results.some(r => "seen" in r) && { next: AFTER_WATCH }),
        });
        return results.every(r => "unavailable" in r) ? { ...payload, isError: true } : payload;
      }
      if (from === undefined || to === undefined || !question) return text("Give from, to, and question for one stretch, or stretches (1 to 4) for several.");
      const refusal = watchRefusal({ mediaId, version, from, to, slow });
      if (refusal) return text(refusal);
      const pinned = mediaId ? undefined : version && version !== "head" ? version : (await getHeader()).project.head ?? undefined;
      const single = await runOne({ from, to, slow, question }, pinned);
      if ("seen" in single) return json({
        ...(mediaId ? { mediaId } : { version: pinned, ...await reviewVersion(pinned) }),
        ...single,
        ...(!mediaId && { next: AFTER_WATCH }),
      });
      if ("unavailable" in single && single.unavailable) return { content: [{ type: "text" as const, text: single.unavailable }], isError: true };
      return text(single.watching ?? single.error ?? "Couldn't watch that stretch.");
    });

  /** One recording's sound picture over a passage: its layout, the picture, and the audio for a model that can hear. */
  async function soundPicture(mediaId: string, from: number, asked: number, remove: Array<{ start: number; end: number }> | undefined, voice: z.infer<typeof SourceAudioOptions.voice>): Promise<ToolResult["content"]> {
    // A longer passage is answered with as much as one picture holds, and told so: two passes asked for 15.5 and 18 s and were refused (2026-12-15).
    const to = asked - from > SOUND_PICTURE_SECONDS + 1e-6 ? Math.floor((from + SOUND_PICTURE_SECONDS) * 1000) / 1000 : asked;
    if (to < asked) remove = remove?.filter(r => r.start < to).map(r => ({ start: r.start, end: Math.min(r.end, to) }));
    const words = (await transcriptWords(mediaId).catch(withoutOnce(`failed to read the words of ${mediaId} for a sound picture`, null)))
      ?.filter(w => w.end > from && w.start < to && w.text.trim()).map(w => ({ text: w.text.trim(), start: w.start, end: w.end }));
    const { jpeg, layout } = await client.soundPicture(projectId, { mediaId, from, to, ...(remove?.length && { remove }), ...(voice && { voice }), ...(words && { words }) });
    const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify({ mediaId, from, to, ...(to < asked && { rest: `One picture holds ${SOUND_PICTURE_SECONDS} s: ask from ${to} for the rest.` }), ...layout }) }, { type: "image", mimeType: "image/jpeg", data: jpeg }];
    // A model that can hear gets the passage itself with the picture, without asking twice.
    if (listen && to - from <= listen.most) {
      const passage = await heard(mediaId, from, to, voice).catch(withoutOnce(`failed to read the audio of ${mediaId} for a sound picture`, null));
      if (passage) content.push(...passage);
    }
    return content;
  }

  tool("sound_picture",
    `Look at up to 15 s of a recording the way an editor does: its waveform over its spectrogram (0 to 8 kHz bottom to top, brighter is louder), with the transcript's words at their times and a tick where each starts. It shows what words and level figures cannot: a word cut short, the hiss of an “s”, a breath, a click, speech the transcript left out. With \`remove\`, those source ranges are shaded and a second row shows the passage as it would play with them out, at the same scale, each join a red line: look at a join before you make it. The text beside the picture gives each row's place in it and the pixels per second.${listen ? (listen.by === "file" ? " Scarlet also writes the passage as a WAV file to your task folder, to open with your own file viewer and hear." : ` A passage of up to ${listen.most} seconds also comes as audio.`) + " Hearing the clip is usually enough for routine joins; save sound_picture for the few tight or ambiguous edges where listening and levels still leave you unsure, since each call adds an image to the session." : ""} To see the same passage on several recordings, such as two microphones, list up to four as mediaIds instead of mediaId: each comes back in that order, its text first, and one that couldn't be drawn has an \`error\` (or \`preparing\`) in its place.`,
    { ...SoundPictureOptions, mediaId: SoundPictureOptions.mediaId.optional(),
      mediaIds: RecordingList.max(4).optional().describe("Several recordings to draw over the same passage in one call, instead of mediaId") },
    async ({ mediaId, mediaIds, from, to, remove, voice }) => {
      const several = recordingsAsked(mediaId, mediaIds);
      if (!several) return { content: await soundPicture(mediaId!, from, to, remove, voice) };
      const drawn = await eachRecording(several, id => soundPicture(id, from, to, remove, voice));
      return { content: drawn.flatMap(d => "read" in d ? d.read : [{ type: "text" as const, text: JSON.stringify(d) }]) };
    });

  const { includeAudio: _reviewAudio, ...cutReviewShape } = CutReviewOptions;
  tool("change_review_cut",
    "Compare one chronological cut or changed spot on the original and proposed versions. Reports new black frames, freezes and abrupt mix-level changes (dB)." + (caps.images ? " Includes labeled composite frames." : "") + " Read total to review the next index. For how a dialogue join sounds, use timeline_join_audit.",
    { ...cutReviewShape, ...audioOption(listen?.by === "file" ? "Write a short WAV file of each side to your task folder to open with your file viewer and hear" : "Attach a short WAV of each side") },
    args => inspect(() => client.reviewCut(projectId, { ...args, includeAudio: !!listen && (args.includeAudio ?? defaultAudio) })));

  /**
   * The frames of each recording this run has seen, whole or in part (media_frame, screen_area's pictures), for the
   * evidence an area given here comes with: which frame it was read on.
   */
  const framesSeen = new Map<string, Array<{ at: number; width: number; area?: number[] }>>();
  const sawFrame = (mediaId: string, at: number, width: number, area?: readonly number[]) =>
    framesSeen.set(mediaId, [...framesSeen.get(mediaId) ?? [], { at, width, ...(area && { area: [...area] }) }]);

  // Any run may give or correct an area; a request run can also have frames looked at for it (`ask`). Until 2026-11-30
  // only the run that looks at one frame could give one: a pass given the power answered for a whole recording at once,
  // from scripts and small frames, 230 areas in ten calls, one inside the editor's box of eleven (2026-11-16). Who gives
  // an area is not safety under rule 5, so what such an answer looks like is reported with it instead (`given`): the
  // frame it was read on, if any, sides with no line under them, and how many came at once. Keeping a framing inside the
  // area on record stays a check on every save.
  const asksAreas = !!taskId && task?.kind !== "area_check";
  /** Pictures of unset stretches by default: a look at one frame sees them; a request run reads the areas, and asks for them. */
  const picturesByDefault = asksAreas ? 0 : 4;
  tool(
    "screen_area",
    "What of a recording's picture viewers may see. A screen recording usually holds more than the window being presented: the desktop, a taskbar, a recording app, a call beside it. An area is a box given on the frame at a SOURCE second, as [left, top, right, bottom] in percent of the picture: everything outside it stays out of the video. Scarlet finds the straight edges under the box on that frame and holds the area for every stretch of the recording where those edges are still in place, so one area serves a window for as long as it stays where it is, and comes back when the window does. A box with only one edge inside the picture, such as the whole screen but its menu bar, holds for as long as that line is there and the picture doesn't change at once, as it does at a switch to another app. The result lists each area with the source seconds it holds for (`holds`) and any side with no line under it on its frame (`noLine`: that side is not needed for the area to hold), and `unset`: the stretches no area holds for, with the seconds of each the current edit plays (`onPicture`) and a second to look at (`look`)." +
      " `set` gives an area for the frame at `at`; one given again at the same second replaces the one there, and `remove` takes areas out by their `at`. A side given within a percent of a line in the picture is put on that line. The whole picture, [0, 0, 100, 100], is an area like any other, for a recording where all of it may show. " +
      "The result of a `set` lists what it gave (`given`): each area with the seconds it holds for, any `noLine` side, and the frame of the recording this run saw nearest to its `at` (`seen`: its source second and width in pixels), or `unseen` when this run saw none." +
      (asksAreas
        ? " `ask` instead has the frames at those source seconds looked at, one full-size frame each, by a short run of their own, and waits for the answers; a frame is given to the area looked at nearest to it in time. Scarlet asks this itself where an edit frames part of a picture that has no area yet, before it checks the save, so a save can take longer the first time a recording is framed. A recording whose area is the whole picture, as a camera's is, needs neither: all of it may show."
        : "") +
      (caps.images ? ` \`pictures\` adds pictures of the first few unset stretches the edit plays, at \`look\`, with percent lines drawn over them (${picturesByDefault} when omitted).` : "") +
      " Every save is checked against these: an edit that frames footage past its area is not saved, and its refusal names each place. timeline_framing keeps extra padding inside the area on record when no `within` is given, but a `show` box that reaches past it is still refused; never widen or replace an existing area without confirming with the editor. A recording is read once for its edges; until that is done the result says so and `holds` are empty: call again.",
    {
      mediaId: z.string().describe("Media asset id"),
      set: z.array(z.object({ at: z.number().min(0).describe("Source second of the frame the area was read on"), area: percentBox })).max(60).optional(),
      remove: z.array(z.number().min(0)).max(60).optional().describe("The `at` of each area to take out"),
      ...(caps.images && { pictures: z.number().int().min(0).max(6).optional() }),
      ...(asksAreas && { ask: z.array(z.number().min(0)).max(12).optional().describe("Source seconds of frames to have looked at") }),
    },
    async ({ mediaId, set, remove, ...rest }) => {
      const { ask } = rest as { ask?: number[] };
      const pictures = caps.images ? (rest as { pictures?: number }).pictures ?? picturesByDefault : 0;
      const { project } = await getProject();
      const asset = requireMediaAsset(project, mediaId);
      if (asset.kind !== "video") throw new Error(`Media ${mediaId} is ${asset.kind}: only a video has a picture to show.`);
      const bad = (set ?? []).flatMap((a, i) => a.area[2]! - a.area[0]! >= 5 && a.area[3]! - a.area[1]! >= 5 ? [] : [`set[${i}].area`]);
      if (bad.length) throw new Error(`${bad.length > 1 ? `${bad.slice(0, -1).join(", ")} and ${bad.at(-1)} are each` : `${bad[0]} is`} [left, top, right, bottom] in percent, at least 5 percent each way.`);
      const wait = waitLeft(20);
      const path = `/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/show-area?wait=${wait}`;
      const state = set?.length || remove?.length
        ? await client.post<RecordingAreas & { error?: string }>(path, { set: set?.map(a => ({ at: a.at, area: a.area.map(n => n / 100) })), remove })
        : ask?.length && taskId
        ? await client.post<RecordingAreas & { error?: string; asked: number; waiting: number }>(path.replace("/show-area?", "/show-area/ask?"), { seconds: ask, taskId, again: true })
        : await client.get<RecordingAreas & { error?: string }>(path);
      const stillLooking = (state as { waiting?: number }).waiting;
      const r1 = (n: number) => Math.round(n * 10) / 10;
      const areas = state.areas.map(a => ({ at: a.at, area: a.area.map(pct1), holds: a.holds.map(([from, to]) => [r1(from), r1(to)]),
        heldSeconds: Math.round(a.holds.reduce((n, [from, to]) => n + to - from, 0)), ...(a.noLine.length && { noLine: a.noLine }) }));
      // What this call gave, each with the frame of the recording this run saw nearest to it: the evidence of how it was read.
      const looked = framesSeen.get(mediaId) ?? [];
      const given = (set ?? []).map(({ at }) => {
        const placed = areas.find(a => Math.abs(a.at - at) < 6e-4);
        const near = [...looked].sort((x, y) => Math.abs(x.at - at) - Math.abs(y.at - at))[0];
        return { at, ...(placed ? { area: placed.area, heldSeconds: placed.heldSeconds, ...(placed.noLine && { noLine: placed.noLine }) } : {}),
          ...(near ? { seen: { at: r3(near.at), width: near.width, ...(near.area && { area: near.area }) } } : { unseen: true as const }) };
      });
      if (!state.done) {
        return json({ mediaId, reading: state.error ? `The recording's edges could not be read: ${state.error}` : "The recording's edges are still being read: call again for where each area holds and what is unset.", areas,
          ...(given.length && { given }) });
      }
      // What the edit as it stands plays of each unset stretch: those are the ones a save will ask about.
      const timeline = await baseTimeline().catch(withoutOnce("failed to read the timeline for the unset areas it plays", null));
      const plays = (timeline?.tracks ?? []).filter(t => t.kind === "video" && !t.hidden).flatMap(t => t.clips)
        .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId);
      const unset = state.unset.map(([from, to]) => {
        const parts = plays.map(c => [Math.max(from, c.sourceIn), Math.min(to, c.sourceOut), c.speed ?? 1] as const).filter(([a, b]) => b > a);
        const onPicture = parts.reduce((n, [a, b, speed]) => n + (b - a) / speed, 0);
        const first = parts.sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]))[0];
        return { from: r1(from), to: r1(to), onPicture: r1(onPicture), look: r1(first ? (first[0] + first[1]) / 2 : (from + to) / 2) };
      });
      const shown = [...unset].sort((a, b) => b.onPicture - a.onPicture || (b.to - b.from) - (a.to - a.from)).slice(0, pictures);
      const images = await Promise.all(shown.map(async u => {
        try {
          const frame = await sourceFrame(mediaId, u.look, 1280, undefined, true);
          sawFrame(mediaId, u.look, 1280);
          return { look: u.look, ...frame };
        } catch (err) { return withoutOnce(`failed to read a picture of ${mediaId} where its areas are unset`, undefined)(err); }
      }));
      const seen = images.filter((i): i is NonNullable<typeof i> => !!i);
      const body = { mediaId, ...(stillLooking && { stillLooking: `${stillLooking} frame${stillLooking === 1 ? " is" : "s are"} still being looked at: call again for their areas` }),
        ...(given.length && { given }), areas, unset: unset.slice(0, 60), ...(unset.length > 60 && { moreUnset: unset.length - 60 }),
        ...(seen.length && { pictures: seen.map(i => `source ${i.look} s`) }) };
      if (!seen.length) return json(body);
      return { content: [{ type: "text" as const, text: JSON.stringify(body) }, ...seen.map(i => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }))] };
    },
  );

  // The edit itself, sharp: what frame_contact_sheet draws 320 wide and watch_video 360 high, up to the video's own
  // size, or one part of it closer (`area`), drawn from the edit at the video's size.
  // Review checks need evidence of what the saved version actually shows.
  const canPreviewOps = !task || (!task.context.evidenceOnly && (isProjectEditTask(task) || isHandOff(task)));
  if (caps.images) tool(
    "timeline_frame",
    (canPreviewOps ? "Look at the edit or preview unsaved ops, such as moving a graphic and reframing the camera together. " : "Look at the saved edit. ") +
      "See frames of a version (default head) at TIMELINE seconds, every layer drawn together (graphics, captions, B-roll, insets, framing, blur, colour, transitions), up to the video's own size. `area` looks closer at one part of the picture, drawn from the edit at the video's size, in percent of the video's frame. " +
      "Read a caption's or a graphic's text, check an overlay's edges and what shows round it, a crop, a blur's place or the colour. frame_contact_sheet shows more moments, smaller; watch_video or watch shows motion; media_frame shows a recording's own frame.",
    {
      version: z.string().min(1).optional().describe("The edit's version; default head"),
      ...(canPreviewOps && { ops: TimelinePicturesRequest.shape.ops.describe("Raw timeline operations such as addClip or updateClip with transforms and keyframes. Draw them together on this version without saving. Times refer to the resulting preview.") }),
      times: z.array(z.number().finite().nonnegative()).min(1).describe(`Timeline seconds, up to ${FRAMES_AT_ONCE} at once`),
      width: z.number().int().positive().max(7680).optional().describe("Width in pixels, 320 or more, default 1280, never past the video's own"),
      area: percentBox.optional().describe("Only this part of the picture: [left, top, right, bottom] in percent of the video's frame"),
    },
    async ({ version, ops, times: wanted, width: wide = 1280, area }) => {
      const times = wanted.slice(0, FRAMES_AT_ONCE), rest = wanted.slice(FRAMES_AT_ONCE), width = Math.max(320, wide);
      if (area && !(area[2]! > area[0]! && area[3]! > area[1]!)) throw new Error("Give an area that ends right of and below where it starts: [left, top, right, bottom] in percent.");
      const asked = nextBaseAsk();
      const pinned = version && version !== "head" ? version : (await getHeader()).project.head;
      if (!pinned) throw new Error("The timeline has no footage yet.");
      const preview = canPreviewOps && Array.isArray(ops) && ops.length > 0;
      const { pictures } = await client.timelinePictures(projectId, { version: pinned, branch: session.targetMix()?.name, times, width, ...(preview && { ops }),
        ...(area && { area: area.map(n => n / 100) }) });
      if (!preview) session.sawPictures(pinned, pictures.map(p => p.time), asked);
      if (!preview && task?.kind === "instruction_check") await postEvent({ type: "log", text: "",
        data: { kind: "instruction_evidence", version: pinned, times: pictures.map(p => p.time) } });
      const label = preview ? `Unsaved preview based on version ${pinned}` : `The edit (version ${pinned})`;
      return { content: [{ type: "text" as const, text: `${label} at ${pictures.map(p => `${p.time.toFixed(3)} s${p.ends === undefined ? "" : ` (past the end at ${p.ends.toFixed(3)} s, so its last frame)`}`).join(", ")}, ${area ? `area [${area.join(", ")}] % of the frame, up to ` : "up to "}${width}px wide, in that order.${rest.length ? ` Not shown, to ask for next: ${rest.join(", ")} s.` : ""}` },
        ...pictures.map(p => ({ type: "image" as const, data: p.jpeg, mimeType: "image/jpeg" }))] };
    },
  );

  const canSaveFrames = Boolean(caps.files && writeArtifact);
  tool(
    "media_frame",
    "View a source frame, using `sphericalCamera` for angles on tagged 360° video. `t` shows the frame on screen then, starting at or before that time. `times` shows several in one call, such as where a page stops scrolling. Both are seconds into the SOURCE media (not the timeline; use timeline_at to map a timeline time to a source time). `width` is the picture's width in pixels: 640 by default when inspecting, up to 8192 for full-resolution screen recordings (1280 to 1920 for reading panes, controls and text). `area` looks closer at one part of the picture. `grid` draws lines at round percents of the source picture, each labelled at the top and left edges, so an area can be named as [left, top, right, bottom] in percent: the units of screen_text's boxes and of timeline_framing." +
      (canSaveFrames
        ? " Pass `path` (e.g. `shots/post.png`) to save the frame directly to your task artifact directory at full native source resolution as a lossless PNG (cropped to `area` if given, never downscaled — `width` only sizes the inline preview image returned here), ready for `graphic_render`, `asset_add`, or local editing — never copy or base64-encode a frame through the shell."
        : ""),
    {
      mediaId: z.string().describe("Media asset id"),
      t: z.number().min(0).optional().describe("Source time in seconds"),
      times: z.array(z.number().min(0)).min(1).optional().describe(`Instead of t: several source times, up to ${FRAMES_AT_ONCE} at once, each its own picture at the same width and area`),
      width: z.number().int().min(64).max(8192).optional().describe("Preview width in pixels (default 640 when inspecting, capped at 1280 when paired with `path`; saved files with `path` always keep full native resolution)"),
      area: percentBox.optional()
        .describe("Only this part of the picture: [left, top, right, bottom] in percent of it"),
      grid: z.boolean().optional().describe("Draw labelled percent lines over the picture"),
      sphericalCamera: SphericalCameraPose.optional().describe("Inspect a rectilinear view of a tagged equirectangular recording. In degrees: yaw 0 looks at the panorama center, positive looks right; positive pitch looks up; roll defaults to 0; fov is the horizontal field of view. Use different poses at the same source time to see different directions. Omit area, grid and path for this view."),
      ...(canSaveFrames ? { path: z.string().trim().min(1).optional().describe("Save the full-resolution frame to this path in the task artifact directory (lossless PNG by default)") } : {}),
    },
    async (args) => {
      const { mediaId, width, area, grid, sphericalCamera } = args;
      const savePath = canSaveFrames ? (args as { path?: string }).path : undefined;
      const times = [...new Set([...(args.t === undefined ? [] : [args.t]), ...args.times ?? []])];
      if (!times.length) throw new Error("Give t for one frame, or times for several.");
      if (savePath && times.length > 1) throw new Error("path saves one frame: give its t, and look at the others in a call without path.");
      const moments = times.slice(0, FRAMES_AT_ONCE), rest = times.slice(FRAMES_AT_ONCE), t = moments[0]!;
      if (sphericalCamera) {
        if (area || grid || savePath) throw new Error("Inspect a spherical view without area, grid or path.");
        const frames = await Promise.all(moments.map(at => sourceFrameBytes(mediaId, at, { width, sphericalCamera })));
        const { yaw, pitch, roll, fov } = sphericalCamera;
        return { content: [
          { type: "text", text: `Rectilinear view of ${mediaId} at source ${moments.map(at => at.toFixed(3)).join(", ")} s. Yaw ${yaw}°, pitch ${pitch}°, roll ${roll}°, horizontal field of view ${fov}°.${rest.length ? ` Not shown, to ask for next: ${rest.join(", ")} s.` : ""}` },
          ...frames.map(({ bytes, mimeType }) => ({ type: "image" as const, data: bytes.toString("base64"), mimeType })),
        ] };
      }
      if (area && !(area[2]! - area[0]! >= 1 && area[3]! - area[1]! >= 1)) throw new Error("area is [left, top, right, bottom] in percent, at least 1 percent each way.");
      if (savePath) {
        const format = /\.jpe?g$/i.test(savePath) ? "jpeg" as const : "png" as const;
        // Saved files always keep full native source resolution (except with `grid`, which draws labels at a pixel width).
        // `width` only controls the inline preview returned here, so asking for a small preview never writes a blurry file.
        const native = !grid;
        const { bytes, mimeType } = await sourceFrameBytes(mediaId, t, { width: width ?? 1920, native, format, area, grid });
        const saved = await writeArtifact!(savePath, bytes);
        const dims = imageDimensions(bytes);
        const previewWidth = Math.min(width ?? 1280, 1280);
        const meta = {
          path: saved,
          mediaId,
          t,
          ...(dims && { width: dims.width, height: dims.height }),
          format,
          native,
          ...(area && { area }),
        };
        const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify(meta) }];
        let seenWidth = dims?.width ?? width ?? 1920;
        if (caps.images) {
          if (format === "jpeg" && dims && dims.width <= previewWidth && (width === undefined || dims.width === previewWidth)) {
            content.push({ type: "image", data: bytes.toString("base64"), mimeType });
            seenWidth = dims.width;
          } else {
            const preview = await sourceFrame(mediaId, t, previewWidth, area, grid).catch(() => null);
            if (preview) {
              content.push({ type: "image", data: preview.data, mimeType: preview.mimeType });
              seenWidth = previewWidth;
            }
          }
        }
        sawFrame(mediaId, t, seenWidth, area);
        return { content };
      }
      const w = width ?? 640;
      const frames = await Promise.all(moments.map(at => sourceFrame(mediaId, at, w, area, grid)));
      for (const at of moments) sawFrame(mediaId, at, w, area);
      return {
        content: [
          { type: "text", text: `${moments.length > 1 ? "Frames" : "Frame"} of ${mediaId} on screen at ${moments.map(at => `${at.toFixed(3)} s`).join(", ")} (${w}px wide${area ? `, ${area[0]}–${area[2]}% across and ${area[1]}–${area[3]}% down` : ""}${grid ? ", lines in percent of the whole picture" : ""})${moments.length > 1 ? ", in that order" : ""}.${rest.length ? ` Not shown, to ask for next: ${rest.join(", ")} s.` : ""}` },
          ...frames.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })),
        ],
      };
    },
  );

  return {
    inspect,
    helperDelivery,
    rendersDone,
    sourceFrame,
    sourceFrameBytes,
    close: () => batches.close(),
  };
}
