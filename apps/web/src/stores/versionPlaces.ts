import { player } from "../lib/player";
import { usePlayerStore } from "./player";

/**
 * Per-version playhead positions for the open project.
 * Switching to a version for the first time starts its playhead at 0:00; returning to a version
 * the editor already visited picks up where they left off.
 */

export interface PendingBranchSeek {
  projectId: string;
  branch: string;
  time: number;
  /** The `<video>` element attached right before the switch, used to detect a reused element that still needs seeking. */
  prevVideo: HTMLVideoElement | null;
  seq: number;
}

const placesByProject = new Map<string, Map<string, number>>();
const pendingCreates = new Set<{ projectId: string; branch: string }>();
const pendingRenames = new Set<{ projectId: string; from: string; to: string }>();
const pendingDeletes = new Set<{ projectId: string; branch: string }>();

let cutTimeReader: (() => number | undefined) | undefined;
let lastRename: { projectId: string; from: string; to: string } | undefined;
let pendingSeek: PendingBranchSeek | undefined;
let switchSeq = 0;

function projectPlaces(projectId: string): Map<string, number> {
  let map = placesByProject.get(projectId);
  if (!map) {
    map = new Map();
    placesByProject.set(projectId, map);
  }
  return map;
}

function readLeavingTime(): number | undefined {
  const time = cutTimeReader ? cutTimeReader() : usePlayerStore.getState().time;
  return time !== undefined && Number.isFinite(time) && time >= 0 ? time : undefined;
}

/**
 * Registers the workspace's working-cut playhead reader so leaving a version while an applied cut
 * or Media clip is open records the working-cut time rather than a before-cut or source-clip time.
 */
export function registerCutTimeReader(reader: () => number | undefined): () => void {
  cutTimeReader = reader;
  return () => {
    if (cutTimeReader === reader) cutTimeReader = undefined;
  };
}

/** Marks an in-flight version creation so the new version always starts at 0:00. */
export function beginBranchCreate(projectId: string, branch: string): () => void {
  const token = { projectId, branch };
  pendingCreates.add(token);
  return () => { pendingCreates.delete(token); };
}

/** Marks an in-flight version rename so renaming the active version keeps its playhead and open workspace state. */
export function beginBranchRename(projectId: string, from: string, to: string): () => void {
  const token = { projectId, from, to };
  pendingRenames.add(token);
  return () => { pendingRenames.delete(token); };
}

/** Moves any saved playhead position when a version is renamed (idempotent). */
export function renameVersionPlace(projectId: string, from: string, to: string): void {
  if (from === to) return;
  const map = placesByProject.get(projectId);
  if (!map || !map.has(from)) return;
  const saved = map.get(from)!;
  map.delete(from);
  map.set(to, saved);
}

/** Marks an in-flight version deletion so leaving a deleted version does not save its old playhead. */
export function beginBranchDelete(projectId: string, branch: string): () => void {
  const token = { projectId, branch };
  pendingDeletes.add(token);
  return () => { pendingDeletes.delete(token); };
}

/** Drops any saved playhead position for a deleted version (idempotent). */
export function deleteVersionPlace(projectId: string, branch: string): void {
  placesByProject.get(projectId)?.delete(branch);
}

/** Clears remembered per-version playhead positions when leaving or switching projects. */
export function clearVersionPlaces(projectId?: string): void {
  if (projectId === undefined) {
    placesByProject.clear();
    lastRename = undefined;
    pendingSeek = undefined;
    return;
  }
  placesByProject.delete(projectId);
  if (lastRename?.projectId === projectId) lastRename = undefined;
  if (pendingSeek?.projectId === projectId) pendingSeek = undefined;
}

/**
 * Runs synchronously before React renders a branch change on the open project:
 * - On an active version rename, preserves the playhead and workspace state.
 * - On a real switch, saves the outgoing version's playhead, pauses playback, and moves the
 *   playhead to 0:00 for a version visited for the first time (or restores its saved time).
 */
export function handleBranchTransition(projectId: string, fromBranch: string, toBranch: string): { renamed: boolean; time?: number } {
  if (fromBranch === toBranch) return { renamed: false };

  for (const token of pendingRenames) {
    if (token.projectId === projectId && token.from === fromBranch && token.to === toBranch) {
      pendingRenames.delete(token);
      renameVersionPlace(projectId, fromBranch, toBranch);
      lastRename = { projectId, from: fromBranch, to: toBranch };
      return { renamed: true };
    }
  }

  lastRename = undefined;
  const map = projectPlaces(projectId);

  let deletingFrom = false;
  for (const token of pendingDeletes) {
    if (token.projectId === projectId && token.branch === fromBranch) {
      pendingDeletes.delete(token);
      deletingFrom = true;
      break;
    }
  }
  if (deletingFrom) {
    map.delete(fromBranch);
  } else {
    const leaving = readLeavingTime();
    if (leaving !== undefined) map.set(fromBranch, leaving);
  }

  for (const token of pendingCreates) {
    if (token.projectId === projectId && token.branch === toBranch) {
      pendingCreates.delete(token);
      map.delete(toBranch);
      break;
    }
  }

  const nextTime = map.get(toBranch) ?? 0;
  const prevVideo = player.element();
  player.pauseAndReset(nextTime);
  pendingSeek = { projectId, branch: toBranch, time: nextTime, prevVideo, seq: ++switchSeq };
  return { renamed: false, time: nextTime };
}

/** Returns true (and consumes the marker) if `fromBranch -> toBranch` was an active version rename. */
export function consumeBranchRename(projectId: string, fromBranch: string, toBranch: string): boolean {
  if (lastRename?.projectId === projectId && lastRename.from === fromBranch && lastRename.to === toBranch) {
    lastRename = undefined;
    return true;
  }
  return false;
}

/** Consumes the pending playhead sync for `(projectId, branch)`, if one is waiting. */
export function consumePendingBranchSeek(projectId: string, branch: string): PendingBranchSeek | undefined {
  if (pendingSeek?.projectId === projectId && pendingSeek.branch === branch) {
    const found = pendingSeek;
    pendingSeek = undefined;
    return found;
  }
  return undefined;
}
