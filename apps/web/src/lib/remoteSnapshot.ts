import { requestText, threadEditList, type ProjectSummary } from "@scarlet/shared";
import { timelineDuration, type MediaAsset, type MediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { clock as clockLabel } from "./format";
import { threadRuns } from "./requestRuns";
import type { Thread } from "./threads";

const PREFIX = "scarlet.remoteSnapshot.v1:";
const MAX_SNAPSHOTS = 6;
const MAX_TURNS = 10;
const MAX_ROWS = 12;
const MAX_ROW_THUMBS = 8;
const MAX_CLIPS = 40;
const MAX_MARKS = 32;
const MAX_TEXT = 320;
const MAX_POSTER_BYTES = 90_000;
export const MAX_THUMB_BYTES = 14_000;

export interface RememberedTurn {
  id: string;
  prompt: string;
  reply?: string;
  replyPill?: string;
}

export interface RememberedEditRow {
  key: string;
  time: string;
  label: string;
  needs?: boolean;
  value?: string;
  version?: number;
  decided?: boolean;
  thumbDataUrl?: string;
}

export interface RememberedConversationRow {
  id: string;
  title: string;
  status?: string;
  answerTime?: string;
  question?: boolean;
  needs?: boolean;
}

export interface RememberedClip {
  start: number;
  end: number;
}

export interface RememberedMark {
  time: number;
  need?: boolean;
}

export interface RemoteProjectSnapshot {
  version: 1;
  savedAt: number;
  deviceId: string;
  deviceName: string;
  projectId: string;
  projectName: string;
  branch?: string;
  aspect?: string;
  width: number;
  height: number;
  duration: number;
  playhead: number;
  hasMedia: boolean;
  /** True when captured from an open workspace; false when seeded as a lightweight hint from Projects. */
  full: boolean;
  turns: RememberedTurn[];
  needsCount: number;
  conversationRows?: RememberedConversationRow[];
  needsRows: RememberedEditRow[];
  safeCount: number;
  workingCount: number;
  doneCount: number;
  clips: RememberedClip[];
  marks: RememberedMark[];
  posterDataUrl?: string;
}

export interface SnapshotRailInput {
  need: number;
  optional: number;
  working: number;
  done: number;
  youRows: ReadonlyArray<{
    key: string;
    displayAt: number;
    placeLabel?: string;
    label: string;
    needs: boolean;
    asks: boolean;
    value?: string;
    word?: string;
    version: number;
    decided: boolean;
  }>;
  conversationRows?: ReadonlyArray<RememberedConversationRow>;
  rowThumbs?: ReadonlyMap<string, string>;
  marks?: ReadonlyArray<{ time: number; need?: boolean }>;
}

const clipText = (text: string | undefined, max = MAX_TEXT) => {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1).trimEnd()}…` : trimmed;
};

export function remoteSnapshotKey(deviceId: string, projectId: string): string {
  return `${PREFIX}${deviceId}:${projectId}`;
}

function isSnapshot(value: unknown): value is RemoteProjectSnapshot {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<RemoteProjectSnapshot>;
  return s.version === 1
    && typeof s.savedAt === "number"
    && typeof s.deviceId === "string"
    && typeof s.deviceName === "string"
    && typeof s.projectId === "string"
    && typeof s.projectName === "string"
    && typeof s.width === "number"
    && typeof s.height === "number"
    && typeof s.duration === "number"
    && typeof s.playhead === "number"
    && typeof s.full === "boolean"
    && Array.isArray(s.turns)
    && Array.isArray(s.needsRows)
    && Array.isArray(s.clips)
    && Array.isArray(s.marks);
}

export function loadRemoteSnapshot(deviceId: string, projectId: string): RemoteProjectSnapshot | null {
  if (!deviceId || !projectId) return null;
  try {
    const raw = localStorage.getItem(remoteSnapshotKey(deviceId, projectId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function listStoredSnapshots(): Array<{ key: string; savedAt: number }> {
  const entries: Array<{ key: string; savedAt: number }> = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || !key.startsWith(PREFIX)) continue;
    let savedAt = 0;
    try {
      const parsed = JSON.parse(localStorage.getItem(key) ?? "null") as { savedAt?: unknown } | null;
      if (typeof parsed?.savedAt === "number") savedAt = parsed.savedAt;
    } catch { /* Corrupt entry sorts oldest so it gets cleaned up first. */ }
    entries.push({ key, savedAt });
  }
  return entries.sort((a, b) => b.savedAt - a.savedAt);
}

export function saveRemoteSnapshot(snapshot: RemoteProjectSnapshot): void {
  const key = remoteSnapshotKey(snapshot.deviceId, snapshot.projectId);
  try {
    const existing = listStoredSnapshots().filter(entry => entry.key !== key);
    for (const stale of existing.slice(MAX_SNAPSHOTS - 1)) {
      localStorage.removeItem(stale.key);
    }
    const serialized = JSON.stringify(snapshot);
    try {
      localStorage.setItem(key, serialized);
      return;
    } catch {
      // Storage quota hit: drop older snapshots first, then row thumbnails, then the poster frame if still tight.
      for (const other of existing) localStorage.removeItem(other.key);
      try {
        localStorage.setItem(key, serialized);
        return;
      } catch {
        const hasThumbs = snapshot.needsRows.some(r => !!r.thumbDataUrl);
        const withoutThumbs: RemoteProjectSnapshot = hasThumbs
          ? { ...snapshot, needsRows: snapshot.needsRows.map(({ thumbDataUrl: _t, ...row }) => row) }
          : snapshot;
        if (hasThumbs) {
          try {
            localStorage.setItem(key, JSON.stringify(withoutThumbs));
            return;
          } catch { /* Fall through and drop poster frame too. */ }
        }
        if (withoutThumbs.posterDataUrl) {
          const { posterDataUrl: _drop, ...withoutPoster } = withoutThumbs;
          localStorage.setItem(key, JSON.stringify(withoutPoster));
        }
      }
    }
  } catch { /* Storage is optional. */ }
}

/**
 * Record lightweight metadata when opening a remote project from the Projects list, so even a first-time open shows
 * the project's name and aspect ratio while connecting. Never overwrites a richer workspace snapshot already kept.
 */
export function seedRemoteProjectHint(
  deviceId: string,
  deviceName: string,
  project: Pick<ProjectSummary, "id" | "name" | "settings" | "duration" | "mediaCount" | "pendingChanges">,
): void {
  if (!deviceId || !project.id) return;
  const existing = loadRemoteSnapshot(deviceId, project.id);
  if (existing?.full) {
    if (existing.projectName !== project.name || existing.deviceName !== deviceName) {
      saveRemoteSnapshot({ ...existing, projectName: project.name, deviceName, savedAt: Date.now() });
    }
    return;
  }
  saveRemoteSnapshot({
    version: 1,
    savedAt: Date.now(),
    deviceId,
    deviceName,
    projectId: project.id,
    projectName: project.name,
    aspect: project.settings.aspect,
    width: project.settings.width || 1920,
    height: project.settings.height || 1080,
    duration: project.duration ?? 0,
    playhead: 0,
    hasMedia: project.mediaCount > 0,
    full: false,
    turns: [],
    needsCount: project.pendingChanges ?? 0,
    needsRows: [],
    safeCount: 0,
    workingCount: 0,
    doneCount: 0,
    clips: [],
    marks: [],
  });
}

function summarizeTurns(threads: readonly Thread[]): RememberedTurn[] {
  const out: RememberedTurn[] = [];
  for (const thread of threads) {
    const runs = threadRuns(thread);
    const firstTask = runs[0]?.task ?? thread.tasks[0];
    const prompt = clipText(firstTask ? requestText(firstTask) : thread.title, 220);
    if (!prompt) continue;
    const latestRun = runs.at(-1)?.task ?? thread.tasks.at(-1);
    const reply = clipText(
      latestRun?.summary
        ?? thread.changes.findLast(c => c.description)?.description,
      260,
    );
    const edits = threadEditList(thread);
    let replyPill: string | undefined;
    if (edits.length === 1) {
      const start = edits[0]?.range?.start;
      if (typeof start === "number" && Number.isFinite(start)) replyPill = clockLabel(start);
    } else if (edits.length > 1) {
      replyPill = `${edits.length} edits`;
    }
    out.push({ id: thread.id, prompt, ...(reply && { reply }), ...(replyPill && { replyPill }) });
  }
  return out.slice(-MAX_TURNS);
}

function extractClips(timeline: Timeline | null): RememberedClip[] {
  if (!timeline) return [];
  const videoTrack = timeline.tracks.find(t => t.kind === "video" && t.clips.length > 0)
    ?? timeline.tracks.find(t => t.clips.length > 0);
  if (!videoTrack) return [];
  const clips: RememberedClip[] = [];
  for (const clip of videoTrack.clips) {
    if (clip.kind !== "media" || clip.enabled === false) continue;
    const len = Math.max(0, (clip.sourceOut - clip.sourceIn) / (clip.speed || 1));
    if (len <= 0) continue;
    clips.push({ start: clip.timelineIn, end: clip.timelineIn + len });
    if (clips.length >= MAX_CLIPS) break;
  }
  return clips;
}

/** Find the source video asset and timestamp corresponding to the current playhead for capturing a poster frame. */
export function frameSourceAtPlayhead(
  timeline: Timeline | null,
  media: readonly MediaAsset[],
  playhead: number,
): { mediaId: string; time: number } | null {
  const videos = new Map(media.filter(m => m.kind === "video").map(m => [m.id, m]));
  if (!videos.size) return null;
  if (timeline) {
    const videoTrack = timeline.tracks.find(t => t.kind === "video" && t.clips.length > 0);
    if (videoTrack) {
      const mediaClips = videoTrack.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && videos.has(c.mediaId));
      const atPlayhead = mediaClips.find(c => {
        const len = (c.sourceOut - c.sourceIn) / (c.speed || 1);
        return playhead >= c.timelineIn - 0.05 && playhead <= c.timelineIn + len + 0.05;
      }) ?? mediaClips[0];
      if (atPlayhead) {
        const len = Math.max(0, (atPlayhead.sourceOut - atPlayhead.sourceIn) / (atPlayhead.speed || 1));
        const at = playhead < 0.25 && len > 1 ? Math.min(2, len / 2) : Math.max(0, playhead - atPlayhead.timelineIn);
        const offset = at * (atPlayhead.speed || 1);
        const time = Math.min(atPlayhead.sourceOut, atPlayhead.sourceIn + offset);
        return { mediaId: atPlayhead.mediaId, time: Math.max(0, Math.round(time * 2) / 2) };
      }
    }
  }
  const first = videos.values().next().value;
  if (!first) return null;
  const fallback = Math.min(2, (first.duration ?? 4) / 2);
  return { mediaId: first.id, time: Math.max(0, Math.round(fallback * 2) / 2) };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Fetch a compact preview frame from the engine and encode it as a small inline data URL for offline display. */
export async function captureFrameDataUrl(url: string, signal?: AbortSignal, maxBytes = MAX_POSTER_BYTES): Promise<string | undefined> {
  try {
    const res = await fetch(url, { signal, credentials: "omit" });
    if (!res.ok) return undefined;
    const type = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
    if (!type.startsWith("image/")) return undefined;
    const buf = await res.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > maxBytes) return undefined;
    return `data:${type};base64,${bytesToBase64(new Uint8Array(buf))}`;
  } catch {
    return undefined;
  }
}

export function buildWorkspaceSnapshot(args: {
  deviceId: string;
  deviceName: string;
  project: Project;
  timeline: Timeline | null;
  media: readonly MediaAsset[];
  threads: readonly Thread[];
  rail: SnapshotRailInput;
  playhead: number;
  posterDataUrl?: string;
}): RemoteProjectSnapshot {
  const { deviceId, deviceName, project, timeline, media, threads, rail, playhead, posterDataUrl } = args;
  const duration = timeline ? timelineDuration(timeline) : 0;
  const safePlayhead = duration > 0 ? Math.max(0, Math.min(duration, playhead)) : Math.max(0, playhead);
  let thumbsKept = 0;
  const needsRows: RememberedEditRow[] = rail.youRows.slice(0, MAX_ROWS).map(row => {
    const detail = row.word || row.value;
    const thumb = thumbsKept < MAX_ROW_THUMBS ? rail.rowThumbs?.get(row.key) : undefined;
    if (thumb) thumbsKept++;
    return {
      key: row.key,
      time: row.placeLabel ?? clockLabel(row.displayAt),
      label: clipText(row.label, 90) ?? "Edit",
      ...(row.needs || row.asks ? { needs: true } : {}),
      ...(detail && detail !== "Edit" ? { value: clipText(detail, 24) } : {}),
      ...(row.version > 0 ? { version: row.version } : {}),
      ...(row.decided ? { decided: true } : {}),
      ...(thumb ? { thumbDataUrl: thumb } : {}),
    };
  });
  const conversationRows: RememberedConversationRow[] = (rail.conversationRows ?? [])
    .slice(0, MAX_ROWS)
    .map(row => ({
      id: row.id,
      title: clipText(row.title, 90) ?? "Conversation",
      ...(row.status ? { status: clipText(row.status, 36) } : {}),
      ...(row.answerTime ? { answerTime: clipText(row.answerTime, 16) } : {}),
      ...(row.question ? { question: true } : {}),
      ...(row.needs ? { needs: true } : {}),
    }));
  const marks: RememberedMark[] = (rail.marks ?? [])
    .filter(m => Number.isFinite(m.time) && m.time >= 0)
    .slice(0, MAX_MARKS)
    .map(m => ({ time: m.time, ...(m.need ? { need: true } : {}) }));

  return {
    version: 1,
    savedAt: Date.now(),
    deviceId,
    deviceName,
    projectId: project.id,
    projectName: project.name,
    ...(project.branch && project.branch !== "main" ? { branch: project.branch } : {}),
    aspect: project.settings.aspect,
    width: project.settings.width || 1920,
    height: project.settings.height || 1080,
    duration,
    playhead: safePlayhead,
    hasMedia: media.length > 0,
    full: true,
    turns: summarizeTurns(threads),
    needsCount: rail.need,
    ...(conversationRows.length ? { conversationRows } : {}),
    needsRows,
    safeCount: rail.optional,
    workingCount: rail.working,
    doneCount: rail.done,
    clips: extractClips(timeline),
    marks,
    ...(posterDataUrl ? { posterDataUrl } : {}),
  };
}
