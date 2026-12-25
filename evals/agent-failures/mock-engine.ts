import type { ServerResponse } from "node:http";
import type { Change, Timeline, TimelineOp, Transcript, TranscriptWord } from "../../packages/timeline/src/index.ts";
import { applyOps, timelineDuration } from "../../packages/timeline/src/index.ts";
import { makeState, startMockServer, type MockState, type RecordedRequest } from "../../packages/mcp/src/mock-server.ts";
import type {
  EditingWordSpec,
  MockDialogueCutSubmission,
  MockEngineHandle,
  MockFlagRecord,
  SoundIntervalSpec,
} from "./types.js";

/** Valid 64x64 solid JPEG (328 bytes base64) so Claude accepts returned image blocks. */
export const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACBQUFxQXGxsbGxsbIB4gISEhICAgICEhISQkJCoqKiQkJCEhJCQoKCoqLi8uKysqKy8vMjIyPDw5OUZGSFZWZ//EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAABBABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAEAAQAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJeArSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP//Z";

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function parseMultipartFields(raw: string, contentType?: string): Record<string, string> {
  const out: Record<string, string> = {};
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? "");
  if (boundaryMatch) {
    const boundary = boundaryMatch[1] ?? boundaryMatch[2]!;
    const parts = raw.split(`--${boundary}`);
    for (const part of parts) {
      const sep = part.indexOf("\r\n\r\n");
      if (sep < 0) continue;
      const headers = part.slice(0, sep);
      const nameMatch = /\bname="([^"]+)"/i.exec(headers);
      if (!nameMatch) continue;
      let val = part.slice(sep + 4);
      if (val.endsWith("\r\n")) val = val.slice(0, -2);
      out[nameMatch[1]!] = Buffer.from(val, "latin1").toString("utf8");
    }
    if (Object.keys(out).length) return out;
  }
  for (const m of raw.matchAll(/name="([^"]+)"[^\r\n]*\r\n(?:[^\r\n]+\r\n)*\r\n([\s\S]*?)\r\n--/g)) {
    out[m[1]!] = Buffer.from(m[2]!, "latin1").toString("utf8");
  }
  return out;
}

export interface StartMockEngineOptions {
  task?: Record<string, unknown>;
  skills?: Array<Record<string, unknown>>;
  listener?: { agent: string; model: string; label?: string };
  watcher?: { agent: string; model: string; label?: string };
  taskModels?: Array<Record<string, unknown>>;
}

interface MediaAudioModel {
  floorDb: number;
  words: EditingWordSpec[];
  sounds: SoundIntervalSpec[];
  speechActivity: Array<{ start: number; end: number }>;
}

export async function startMockEngine(opts: StartMockEngineOptions = {}): Promise<MockEngineHandle> {
  const state: MockState = makeState();
  state.frame = Buffer.from(TINY_JPEG_B64, "base64");
  state.skills = (opts.skills ?? []) as unknown as MockState["skills"];
  const versions = new Map<string, Timeline>();
  const audioModels = new Map<string, MediaAudioModel>();
  const showAreas = new Map<string, Array<{ start: number; end: number; area: [number, number, number, number] }>>();
  const screenTexts = new Map<string, Array<{ start: number; end: number; text: string; box: [number, number, number, number] }>>();
  let graphicError: { status: number; code: string; message: string } | null = null;
  let listenReply: string | ((req: { from: number; to: number; question: string }) => string) =
    "Audio is clear speech matching the transcript.";
  let watchReply: string | ((req: { from: number; to: number; question: string }) => string) =
    "Video shows the speaker clearly centered with no visual artifacts.";
  let styleGuides: Array<Record<string, unknown>> = [];
  let unreadGuides: Array<{ id: string; name: string; before: string[] }> = [];
  const renderedGraphics = new Map<string, { media: Record<string, unknown>; html?: string; options: Record<string, unknown> }>();
  const customHandlers: Array<(method: string, path: string, query: URLSearchParams, body: unknown, send: (status: number, data: unknown) => void) => boolean | Promise<boolean>> = [];

  const dialogueCuts: MockDialogueCutSubmission[] = [];
  const flags: MockFlagRecord[] = [];
  const questions: Array<{ text: string; choices?: unknown }> = [];
  const handOffs: Array<{ type?: string; brief?: string; handoffId?: string }> = [];
  const graphicsRequests: Array<{ options: Record<string, unknown>; html?: string; previewOnly: boolean }> = [];
  const listens: Array<{ from: number; to: number; question: string; mediaId?: string; version?: string }> = [];
  const watches: Array<{ from: number; to: number; question: string; mediaId?: string; version?: string }> = [];
  const unhandledRoutes: Array<{ method: string; path: string }> = [];

  let versionSeq = 10;
  let changeSeq = 10;
  let graphicSeq = 1;
  let handOffSeq = 1;

  state.waveform = (mediaId, from, to, points) => {
    const n = Math.max(1, points);
    const model = audioModels.get(mediaId);
    const floorDb = model?.floorDb ?? -62;
    const span = Math.max(1e-6, to - from);
    const step = span / n;
    const peaks = new Array<number>(n);
    const rms = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const t0 = from + i * step;
      const t1 = t0 + step;
      let db = floorDb;
      if (model) {
        for (const w of model.words) {
          if (w.end > t0 && w.start < t1) db = Math.max(db, w.levelDb ?? -18);
        }
        for (const s of model.sounds) {
          if (s.end > t0 && s.start < t1) db = Math.max(db, s.levelDb);
        }
      }
      const lin = dbToLinear(db);
      rms[i] = Math.min(1, lin);
      peaks[i] = Math.min(1, lin * 1.4);
    }
    const speechActivity = model
      ? model.speechActivity.filter((r) => r.end > from && r.start < to)
      : [];
    return { mediaId, from, to, peaks, rms, speechActivity };
  };

  const taskObj = opts.task ?? {
    id: "tsk_eval",
    projectId: state.project.id,
    kind: "edit",
    agent: "claude",
    model: "claude-sonnet",
    state: "running",
    instruction: "",
    changeIds: [],
    startedAt: "2026-12-25T12:00:00.000Z",
    createdAt: "2026-12-25T12:00:00.000Z",
    updatedAt: "2026-12-25T12:00:00.000Z",
    context: { branch: "main" },
  };

  const recordTimeline = (tl: Timeline) => {
    versions.set(tl.version, structuredClone(tl));
    state.timeline = tl;
    state.project.head = tl.version;
  };

  state.extra = async (req: RecordedRequest, res: ServerResponse) => {
    const { method, path, query, body } = req;
    const send = (status: number, data: unknown) => sendJson(res, status, data);

    for (const h of customHandlers) {
      if (await h(method, path, query, body, send)) return true;
    }

    if (method === "GET" && path === "/skills") {
      send(200, { skills: state.skills });
      return true;
    }
    if (method === "GET" && /^\/skills\/[^/]+$/.test(path)) {
      const id = decodeURIComponent(path.split("/").pop()!);
      const s = state.skills.find((x) => (x as { id?: string; name?: string }).id === id || (x as { name?: string }).name === id);
      if (!s) send(404, { error: { code: "not_found", message: `Skill ${id} not found` } });
      else send(200, { skill: s });
      return true;
    }
    if (method === "GET" && path === "/settings") {
      send(200, { settings: { checkIn: "normal" }, transcriptionAvailable: true, scarletEngineAvailable: true });
      return true;
    }
    if (method === "GET" && path === "/settings/local-model") {
      send(200, { localModel: null });
      return true;
    }
    if (method === "GET" && path === "/hosts") {
      send(200, { hosts: [] });
      return true;
    }
    if (method === "GET" && path === "/style-guides") {
      send(200, { styleGuides });
      return true;
    }
    if (method === "GET" && path === "/style-guides/active") {
      send(200, { styleGuides });
      return true;
    }
    if (method === "GET" && /^\/style-guides\/[^/]+$/.test(path)) {
      const id = decodeURIComponent(path.split("/").pop()!);
      const g = styleGuides.find((x) => x.id === id || x.name === id);
      if (!g) send(404, { error: { code: "not_found", message: `Style guide ${id} not found` } });
      else send(200, { styleGuide: g });
      return true;
    }

    // Task assignment endpoint used by scarlet-mcp --task
    if (method === "GET" && /^\/(?:projects\/[^/]+\/)?tasks\/[^/]+$/.test(path)) {
      send(200, {
        task: taskObj,
        events: state.events,
        checksTaskAttempts: true,
        ...(opts.listener && { listener: opts.listener }),
        ...(opts.watcher && { watcher: opts.watcher }),
        ...(opts.taskModels?.length && { taskModels: opts.taskModels }),
      });
      return true;
    }

    if (method === "POST" && /^\/(?:projects\/[^/]+\/)?tasks\/[^/]+\/question$/.test(path)) {
      const b = (body ?? {}) as { text?: string; choices?: unknown };
      questions.push({ text: b.text ?? "", ...(b.choices !== undefined && { choices: b.choices }) });
      send(200, { waiting: true });
      return true;
    }

    if (method === "GET" && /^\/projects\/[^/]+\/kept-edits$/.test(path)) {
      send(200, { edits: [] });
      return true;
    }

    if (method === "GET" && /^\/(?:projects\/[^/]+\/)?tasks\/[^/]+\/unread-guides$/.test(path)) {
      send(200, { guides: unreadGuides });
      return true;
    }

    if (method === "POST" && /^\/projects\/[^/]+\/media\/([^/]+)\/prepare$/.test(path)) {
      send(200, { state: "ready" });
      return true;
    }

    // Timeline version lookup
    if (method === "GET" && /^\/projects\/[^/]+\/timeline$/.test(path)) {
      const v = query.get("version");
      if (v && v !== "head" && versions.has(v)) {
        send(200, { timeline: versions.get(v) });
        return true;
      }
      if (!state.timeline) {
        send(404, { error: { code: "not_found", message: "no timeline" } });
        return true;
      }
      versions.set(state.timeline.version, structuredClone(state.timeline));
      send(200, { timeline: state.timeline });
      return true;
    }

    if (method === "GET" && /^\/projects\/[^/]+\/branches$/.test(path)) {
      send(200, { branches: [{ name: "main", head: state.project.head, active: true }] });
      return true;
    }

    if (method === "GET" && /^\/projects\/[^/]+\/workspace-state$/.test(path)) {
      const counts = {
        needsReview: state.changes.filter((c) => c.state === "proposed" || c.state === "ready").length,
        safeEdits: state.changes.filter((c) => c.state === "approved").length,
        working: 1,
        done: state.changes.filter((c) => c.state === "approved").length,
      };
      const head = state.project.head ?? null;
      const dur = state.timeline ? timelineDuration(state.timeline) : 0;
      const items = state.changes
        .filter((c) => c.state === "proposed" || c.state === "ready" || c.state === "approved")
        .map((c) => ({
          section: c.state === "approved" ? "done" : "needs_review",
          itemType: c.state === "proposed" ? "cut_call" : "edit",
          branch: "main",
          threadId: "tsk_eval",
          changeId: c.id,
          spot: 0,
          label: c.description || c.id,
          kind: "cut",
          range: c.ranges[0] ?? { start: 0, end: 0 },
          status: c.state,
        }));
      send(200, {
        projectId: state.project.id,
        projectName: state.project.name,
        branch: "main",
        head,
        summary: {
          currentBranch: "main",
          activeBranchInUi: "main",
          editingPaused: false,
          mediaPaused: false,
          archived: false,
          counts,
          tasks: { running: 1, queued: 0, waitingForAnswer: 0, handOffs: 0, transcribing: 0, failed: 0 },
          mixes: [{
            name: "main",
            head,
            isCurrent: true,
            isActiveInUi: true,
            duration: dur,
            settings: state.project.settings,
            taskState: "running",
            counts: { ...counts, queuedTasks: 0, runningTasks: 1, waitingQuestions: 0 },
          }],
          openNotes: state.notes.filter((n) => n.state === "open").length,
          fileNotes: 0,
          pendingLearnings: 0,
          activeExports: 0,
          activeYoutubeUploads: 0,
          mediaProcessing: {
            total: state.project.media.length,
            ready: state.project.media.length,
            ingesting: 0,
            failed: 0,
            missing: 0,
            transcribing: 0,
          },
        },
        edits: { total: items.length, offset: 0, limit: 50, counts, items },
        tasks: [],
        handOffs: [],
      });
      return true;
    }

    if (method === "GET" && /^\/projects\/[^/]+\/versions$/.test(path)) {
      if (state.timeline) versions.set(state.timeline.version, structuredClone(state.timeline));
      send(200, {
        versions: [...versions.keys()].map((id) => ({
          id,
          branch: "main",
          createdAt: "2026-12-25T12:00:00.000Z",
          parent: versions.get(id)?.parent ?? null,
        })),
      });
      return true;
    }

    if (method === "POST" && /^\/(?:projects\/[^/]+\/)?changes\/([^/]+)\/cut-review$/.test(path)) {
      send(200, { review: null });
      return true;
    }

    // Propose changes (?summary=true or full)
    if (method === "POST" && /^\/projects\/[^/]+\/changes$/.test(path)) {
      const b = (body ?? {}) as {
        ops?: TimelineOp[];
        timeline?: Timeline;
        description?: string;
        reason?: string;
        noteIds?: string[];
        reviewGroup?: string;
        intent?: Change["intent"];
        timelineEdits?: Change["timelineEdits"];
        author?: Change["author"];
        taskId?: string;
      };
      const before = state.timeline ? structuredClone(state.timeline) : null;
      if (before) versions.set(before.version, before);
      let after: Timeline;
      try {
        if (b.timeline) {
          after = structuredClone(b.timeline);
        } else if (b.ops) {
          if (!before) {
            send(400, { error: { code: "no_timeline", message: "no timeline to apply ops to" } });
            return true;
          }
          after = applyOps(before, b.ops);
        } else {
          send(400, { error: { code: "bad_request", message: "ops or timeline required" } });
          return true;
        }
      } catch (err) {
        send(400, { error: { code: "bad_ops", message: err instanceof Error ? err.message : String(err) } });
        return true;
      }
      const toVersion = `v${++versionSeq}`;
      after = { ...after, version: toVersion, parent: before?.version ?? null };
      const change: Change = {
        id: `chg_${++changeSeq}`,
        projectId: state.project.id,
        fromVersion: before?.version ?? "none",
        toVersion,
        description: b.description ?? "",
        ...(b.reason && { reason: b.reason }),
        intent: b.intent ?? "requested",
        author: { type: "agent", name: "claude", ...(b.author ?? {}) } as Change["author"],
        noteIds: b.noteIds ?? [],
        ...(b.reviewGroup && { reviewGroup: b.reviewGroup }),
        ...(b.timelineEdits && { timelineEdits: b.timelineEdits }),
        ranges: [{ start: 0, end: timelineDuration(after) }],
        state: "approved",
        renders: [],
        taskId: b.taskId,
      };
      state.changes.push(change);
      recordTimeline(after);
      send(200, { change, timeline: after, duration: timelineDuration(after), diffDescription: [] });
      return true;
    }

    // Dialogue cuts submission
    if (method === "POST" && /^\/projects\/[^/]+\/dialogue-cuts$/.test(path)) {
      const b = (body ?? {}) as MockDialogueCutSubmission;
      dialogueCuts.push(b);
      const before = state.timeline ? structuredClone(state.timeline) : null;
      const toApply = (b.cuts ?? []).filter((c) => !c.review).sort((a, c) => c.start - a.start);
      let after = before;
      if (before && toApply.length) {
        try {
          const ops: TimelineOp[] = toApply.map((c) => ({ op: "rippleDelete", start: c.start, end: c.end }));
          after = applyOps(before, ops);
        } catch {
          after = before;
        }
      }
      const toVersion = `v${++versionSeq}`;
      if (after) {
        after = { ...after, version: toVersion, parent: before?.version ?? null };
        recordTimeline(after);
      }
      const changes: Array<Pick<Change, "id" | "state" | "fromVersion" | "toVersion" | "description" | "intent">> = [];
      if (toApply.length) {
        const chg: Change = {
          id: `chg_${++changeSeq}`,
          projectId: state.project.id,
          fromVersion: b.fromVersion,
          toVersion,
          description: b.description || `Applied ${toApply.length} dialogue cut(s)`,
          intent: "requested",
          author: { type: "agent", name: "claude" } as Change["author"],
          noteIds: [],
          ranges: toApply.map((c) => ({ start: c.start, end: c.end })),
          state: "approved",
          renders: [],
        };
        state.changes.push(chg);
        changes.push(chg);
      }
      const staged = (b.cuts ?? []).filter((c) => c.review);
      if (staged.length) {
        const chg: Change = {
          id: `chg_${++changeSeq}`,
          projectId: state.project.id,
          fromVersion: b.fromVersion,
          toVersion,
          description: `Staged ${staged.length} cut(s) for review`,
          intent: "requested",
          author: { type: "agent", name: "claude" } as Change["author"],
          noteIds: [],
          ranges: staged.map((c) => ({ start: c.start, end: c.end })),
          state: "proposed",
          renders: [],
        };
        state.changes.push(chg);
        changes.push(chg);
      }
      send(200, { changes, head: state.project.head ?? toVersion });
      return true;
    }

    // Dialogue scan / detections / checkpoints / verbatim / acoustic words / retakes
    if (method === "POST" && /^\/projects\/[^/]+\/dialogue-scan$/.test(path)) {
      send(200, []);
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/dialogue-checkpoints$/.test(path)) {
      const b = (body ?? {}) as { from?: number; to?: number };
      send(200, b.from !== undefined && b.to !== undefined ? [{ start: b.from, end: b.to }] : []);
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/dialogue-detections$/.test(path)) {
      const b = (body ?? {}) as { mediaId: string; from: number; to: number };
      const t = state.transcripts[b.mediaId];
      const model = audioModels.get(b.mediaId);
      const segments = (t?.segments ?? []).filter((s) => s.end >= b.from && s.start <= b.to);
      // Include any unexplained sound intervals with optional heardText as extra transcript hint if inside window.
      const extraSegments = (model?.sounds ?? [])
        .filter((s) => s.heardText && s.end > b.from && s.start < b.to)
        .map((s, idx) => ({
          id: `seg_extra_${idx}`,
          start: s.start,
          end: s.end,
          text: s.heardText!,
          words: [{ text: s.heardText!, start: s.start, end: s.end, confidence: 0.7 }],
        }));
      send(200, {
        segments: [...segments, ...extraSegments].sort((a, c) => a.start - c.start),
        acoustic: [],
        speechActivity: (model?.speechActivity ?? []).filter((r) => r.end > b.from && r.start < b.to),
      });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/dialogue-verbatim$/.test(path)) {
      const b = (body ?? {}) as { mediaId: string; from: number; to: number };
      const t = state.transcripts[b.mediaId];
      const words = (t?.segments ?? [])
        .flatMap((s) => s.words ?? [])
        .filter((w) => w.end > b.from && w.start < b.to);
      send(200, { words, covered: [{ start: b.from, end: b.to }] });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/dialogue-acoustic-words$/.test(path)) {
      send(200, []);
      return true;
    }
    if (method === "GET" && /^\/projects\/[^/]+\/media\/([^/]+)\/retakes$/.test(path)) {
      const mediaId = decodeURIComponent(path.split("/")[4]!);
      send(200, { mediaId, groups: [] });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/tasks\/[^/]+\/repeat-audit$/.test(path)) {
      send(200, { version: state.project.head ?? "v1", heard: 0, remaining: 0, repeats: [] });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/dialogue-reread$/.test(path)) {
      const b = (body ?? {}) as { mediaId?: string; from?: number; to?: number };
      const model = b.mediaId ? audioModels.get(b.mediaId) : undefined;
      const hit = (model?.sounds ?? []).find((s) => s.heardText && b.from !== undefined && b.to !== undefined && s.end > b.from && s.start < b.to);
      send(200, { text: hit?.heardText ?? "" });
      return true;
    }

    // Timeline pictures & contact sheets
    if (method === "POST" && /^\/projects\/[^/]+\/timeline-pictures$/.test(path)) {
      const b = (body ?? {}) as { times?: number[] };
      const times = b.times ?? [0];
      send(200, { pictures: times.map((time) => ({ time, jpeg: TINY_JPEG_B64 })) });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/contact-sheet$/.test(path)) {
      const b = (body ?? {}) as { mediaId?: string; version?: string; from: number; to: number; count?: number; focus?: number };
      const count = Math.min(12, Math.max(1, b.count ?? 4));
      const timestamps = Array.from({ length: count }, (_, i) =>
        +(b.from + ((b.to - b.from) * i) / Math.max(1, count - 1)).toFixed(3));
      send(200, {
        state: "ready",
        windows: [{
          label: `${b.mediaId ?? b.version ?? "head"} ${b.from}-${b.to}s`,
          clock: b.mediaId ? "source" : "timeline",
          id: b.mediaId ?? b.version ?? state.project.head ?? "v1",
          range: { start: b.from, end: b.to },
          ...(b.focus !== undefined && { focus: b.focus }),
          timestamps,
          changedFrames: 2,
          columns: Math.min(4, count),
          jpeg: TINY_JPEG_B64,
        }],
      });
      return true;
    }

    // Edit flags
    if (method === "POST" && /^\/projects\/[^/]+\/edit-flags$/.test(path)) {
      const b = (body ?? {}) as MockFlagRecord;
      flags.push(b);
      if (b.withdraw) {
        send(200, { withdrawn: 1, changeId: b.changeId ?? "", spot: b.spot ?? 0 });
      } else {
        send(200, {
          flagged: {
            changeId: b.changeId ?? "chg_1",
            spot: b.spot ?? 0,
            label: "Flagged edit",
            request: "Edit request",
            range: b.range ?? { start: 0, end: 1 },
          },
          version: state.project.head ?? "v1",
        });
      }
      return true;
    }

    // Graphics render
    if (method === "POST" && /^\/projects\/[^/]+\/graphics(?:\/preview)?$/.test(path)) {
      const previewOnly = path.endsWith("/preview");
      let options: Record<string, unknown> = {};
      let html: string | undefined;
      if (body && typeof body === "object" && "multipart" in body && typeof (body as { raw?: string }).raw === "string") {
        const raw = (body as { raw?: string }).raw!;
        const ct = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;
        const fields = parseMultipartFields(raw, ct);
        if (fields.options) {
          try { options = JSON.parse(fields.options) as Record<string, unknown>; } catch { options = {}; }
        }
        html = fields.html;
      } else if (body && typeof body === "object") {
        options = body as Record<string, unknown>;
      }
      graphicsRequests.push({ options, html, previewOnly });
      if (graphicError) {
        send(graphicError.status, { error: { code: graphicError.code, message: graphicError.message } });
        return true;
      }
      const id = `m_gfx_${graphicSeq++}`;
      const duration = Number(options.duration ?? 4);
      const width = Number(options.width ?? state.project.settings.width);
      const height = Number(options.height ?? state.project.settings.height);
      const fps = Number(options.fps ?? state.project.settings.fps);
      const media = {
        id,
        kind: "video",
        name: String(options.name ?? `graphic-${graphicSeq - 1}.mov`),
        path: `${id}.mov`,
        duration,
        fps,
        width,
        height,
        hasAudio: false,
        hasAlpha: true,
      };
      if (!previewOnly) {
        state.project.media.push(media as MockState["project"]["media"][number]);
        renderedGraphics.set(id, { media, html, options });
      }
      send(200, {
        ...(previewOnly ? { previewOnly: true } : { media }),
        missingFonts: [],
        width,
        height,
        fps,
        duration,
        renderMs: 42,
        problems: [],
        checks: [{ time: Math.min(1, duration / 2), box: { left: 0.05, top: 0.78, right: 0.45, bottom: 0.92 }, jpeg: TINY_JPEG_B64 }],
        ...(options.checkAt !== undefined && { checkAt: Number(options.checkAt) }),
        checkVersion: state.project.head ?? "v1",
      });
      return true;
    }

    if (method === "GET" && /^\/projects\/[^/]+\/graphics\/([^/]+)$/.test(path)) {
      const id = decodeURIComponent(path.split("/").pop()!);
      const g = renderedGraphics.get(id);
      if (g) {
        send(200, { media: g.media, html: g.html ?? "", options: g.options, files: g.html ? ["index.html"] : [] });
      } else {
        const asset = state.project.media.find((m) => m.id === id && m.kind === "graphic");
        if (!asset) send(404, { error: { code: "not_found", message: `Graphic ${id} not found` } });
        else send(200, { media: asset, html: "<!doctype html><html><body><div>Card</div></body></html>", options: { duration: asset.duration ?? 3 }, files: ["index.html"] });
      }
      return true;
    }

    // Showable screen area
    const serializeShowAreas = (mediaId: string) =>
      (showAreas.get(mediaId) ?? []).map((item) => ({
        at: item.start,
        area: item.area.map((n) => (n > 1 ? n / 100 : n)),
        source: "editor",
        holds: [[item.start, item.end]],
        noLine: [] as string[],
      }));
    if (method === "GET" && /^\/projects\/[^/]+\/media\/([^/]+)\/show-area$/.test(path)) {
      const mediaId = decodeURIComponent(path.split("/")[4]!);
      send(200, { done: true, areas: serializeShowAreas(mediaId), unset: [] });
      return true;
    }
    if ((method === "PUT" || method === "POST") && /^\/projects\/[^/]+\/media\/([^/]+)\/show-area$/.test(path)) {
      const mediaId = decodeURIComponent(path.split("/")[4]!);
      send(200, { ok: true, done: true, areas: serializeShowAreas(mediaId), unset: [] });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/media\/([^/]+)\/show-area\/ask$/.test(path)) {
      const mediaId = decodeURIComponent(path.split("/")[4]!);
      send(200, { done: true, areas: serializeShowAreas(mediaId), unset: [], asked: 0, waiting: 0 });
      return true;
    }

    // Screen text / motion / faces / listen / watch / hand-off / sound-picture / source-audio
    if (method === "GET" && /^\/projects\/[^/]+\/media\/([^/]+)\/screen-text$/.test(path)) {
      const mediaId = decodeURIComponent(path.split("/")[4]!);
      const from = Number(query.get("from") ?? 0);
      const to = Number(query.get("to") ?? 60);
      send(200, { from, to, readSeconds: to - from, done: true, spans: screenTexts.get(mediaId) ?? [] });
      return true;
    }
    if (method === "GET" && /^\/projects\/[^/]+\/media\/([^/]+)\/screen-motion$/.test(path)) {
      const from = Number(query.get("from") ?? 0);
      const to = Number(query.get("to") ?? 60);
      send(200, { from, to, readSeconds: to - from, done: true, seconds: [] });
      return true;
    }
    if (method === "GET" && /^\/projects\/[^/]+\/media\/([^/]+)\/faces$/.test(path)) {
      const mediaId = decodeURIComponent(path.split("/")[4]!);
      const asset = state.project.media.find((m) => m.id === mediaId);
      const dur = asset?.duration ?? 60;
      const from = Number(query.get("from") ?? 0);
      const to = Math.min(dur, Number(query.get("to") ?? dur));
      const box = [0.40, 0.16, 0.60, 0.56];
      const spans: Array<Record<string, unknown>> = [];
      for (let t = Math.floor(from); t < Math.ceil(to); t += 1) {
        spans.push({ track: 1, start: t, end: Math.min(to, t + 1), box, eyes: [0.50, 0.30], yaw: 0, confidence: 0.94 });
      }
      send(200, {
        mediaId,
        from,
        to,
        width: asset?.width ?? 1920,
        height: asset?.height ?? 1080,
        tracks: [{ track: 1, start: from, end: to, seconds: Math.max(0, to - from), box, confidence: 0.94 }],
        spans,
        readSeconds: Math.max(0, to - from),
        done: true,
      });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/picture-activity$/.test(path)) {
      const b = (body ?? {}) as { windows?: Array<{ mediaId: string; from: number; to: number }> };
      send(200, {
        windows: (b.windows ?? []).map((w) => ({
          mediaId: w.mediaId,
          from: w.from,
          to: w.to,
          changedFrames: 0,
          frames: Math.max(1, Math.round((w.to - w.from) * 2)),
        })),
      });
      return true;
    }
    if (method === "GET" && /^\/projects\/[^/]+\/media\/([^/]+)\/loudness$/.test(path)) {
      const mediaId = decodeURIComponent(path.split("/")[4]!);
      send(200, { mediaId, integratedLufs: -24.0, truePeakDbtp: -3.2, lra: 6.5, roomToneDbfs: -58.0 });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/mix-loudness$/.test(path)) {
      const b = (body ?? {}) as { version?: string };
      send(200, { version: b.version ?? state.project.head ?? "v1", integratedLufs: -15.2, truePeakDbtp: -1.4, lra: 5.8 });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/listen$/.test(path)) {
      const b = (body ?? {}) as { from: number; to: number; question: string; mediaId?: string; version?: string };
      listens.push(b);
      const answer = typeof listenReply === "function" ? listenReply(b) : listenReply;
      send(200, { state: "heard", answer, by: { agent: "claude", model: "sample-listener", label: "Sample Listener" } });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/watch$/.test(path)) {
      const b = (body ?? {}) as { from: number; to: number; question: string; mediaId?: string; version?: string };
      watches.push(b);
      const answer = typeof watchReply === "function" ? watchReply(b) : watchReply;
      send(200, { state: "seen", answer, by: { agent: "claude", model: "sample-watcher", label: "Sample Watcher" } });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/hand-off$/.test(path)) {
      const b = (body ?? {}) as { type?: string; brief?: string; handoffId?: string };
      handOffs.push(b);
      send(200, { state: "done", handoffId: `ho_${handOffSeq++}`, summary: "Completed delegated work." });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/sound-picture$/.test(path)) {
      send(200, { jpeg: TINY_JPEG_B64, layout: {} });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/source-audio$/.test(path)) {
      send(200, { wav: Buffer.alloc(64).toString("base64") });
      return true;
    }
    if (method === "GET" && /^\/projects\/[^/]+\/versions\/[^/]+\/diff\/[^/]+$/.test(path)) {
      send(200, { diff: { clips: [], tracks: [], markersChanged: false, timelineFieldsChanged: [], ranges: [], beforeRanges: [], durationBefore: 0, durationAfter: 0 }, description: [] });
      return true;
    }
    if (method === "POST" && /^\/projects\/[^/]+\/versions\/[^/]+\/prepare-playback$/.test(path)) {
      res.writeHead(204).end();
      return true;
    }

    // Track truly unhandled routes (still let base mock-server handle standard routes).
    const knownByBase =
      (method === "GET" && /^\/projects\/[^/]+$/.test(path)) ||
      ((method === "GET" || method === "POST") && /^\/projects\/[^/]+\/media$/.test(path)) ||
      (method === "POST" && /^\/projects\/[^/]+\/timeline-edges$/.test(path)) ||
      (method === "GET" && /^\/media\/[^/]+\/(?:transcript|waveform|frame)$/.test(path)) ||
      (method === "GET" && /^\/projects\/[^/]+\/media\/[^/]+\/(?:transcript|waveform|frame|picture-cuts)$/.test(path)) ||
      (method === "POST" && /^\/projects\/[^/]+\/media\/[^/]+\/other-input$/.test(path)) ||
      (method === "GET" && /^\/(?:projects\/[^/]+\/)?changes(?:\/[^/]+)?$/.test(path)) ||
      (method === "GET" && /^\/(?:projects\/[^/]+\/)?notes$/.test(path)) ||
      (method === "POST" && /^\/(?:projects\/[^/]+\/)?tasks\/[^/]+\/(?:events|usage)$/.test(path)) ||
      (method === "GET" && path === "/skills");
    if (!knownByBase) {
      unhandledRoutes.push({ method, path });
    }
    return false;
  };

  const server = await startMockServer(state);

  const handle: MockEngineHandle = {
    url: server.url,
    get project() {
      return state.project as unknown as MockEngineHandle["project"];
    },
    get timeline() {
      return state.timeline as unknown as MockEngineHandle["timeline"];
    },
    set timeline(tl) {
      state.timeline = tl as unknown as Timeline | null;
      if (tl) {
        versions.set(tl.version, structuredClone(tl as unknown as Timeline));
        state.project.head = tl.version;
      }
    },
    get changes() {
      return state.changes as unknown as Array<Record<string, unknown>>;
    },
    dialogueCuts,
    flags,
    questions,
    handOffs,
    graphicsRequests,
    listens,
    watches,
    get events() {
      return state.events as unknown as Array<Record<string, unknown>>;
    },
    get requests() {
      return server.requests.map((r) => ({ method: r.method, path: r.path, body: r.body }));
    },
    unhandledRoutes,
    setTranscript(mediaId, words, trOpts) {
      const floorDb = trOpts?.floorDb ?? -62;
      const sounds = trOpts?.sounds ?? [];
      const speechActivity = trOpts?.speechActivity ?? [
        ...words.map((w) => ({ start: w.start, end: w.end })),
        ...sounds.filter((s) => s.levelDb > -38).map((s) => ({ start: s.start, end: s.end })),
      ];
      audioModels.set(mediaId, { floorDb, words, sounds, speechActivity });
      const transcriptWords: TranscriptWord[] = words.map((w) => ({
        text: w.word,
        start: w.start,
        end: w.end,
        confidence: 0.96,
      }));
      const transcript: Transcript = {
        id: `t_${mediaId}`,
        mediaId,
        language: "en",
        segments: transcriptWords.length
          ? [{
              id: "seg_1",
              start: transcriptWords[0]!.start,
              end: transcriptWords.at(-1)!.end,
              text: transcriptWords.map((w) => w.text).join(" "),
              words: transcriptWords,
            }]
          : [],
      };
      state.transcripts[mediaId] = transcript;
      const asset = state.project.media.find((m) => m.id === mediaId);
      if (asset) asset.transcriptId = transcript.id;
    },
    setShowAreas(mediaId, areas) {
      showAreas.set(mediaId, areas);
    },
    setGraphicError(err) {
      graphicError = err;
    },
    setScreenText(mediaId, lines) {
      screenTexts.set(
        mediaId,
        lines.map((l) => ({ ...l, box: l.box ?? [0.1, 0.2, 0.9, 0.35] })),
      );
    },
    setListenReply(reply) {
      listenReply = reply;
    },
    setWatchReply(reply) {
      watchReply = reply;
    },
    setUnreadGuides(guides) {
      unreadGuides = guides;
    },
    setStyleGuides(guides) {
      styleGuides = guides;
    },
    onRoute(handler) {
      customHandlers.push(handler);
    },
    rawState: state as unknown as Record<string, unknown>,
    close: () => server.close(),
  };

  return handle;
}
