import { randomUUID } from "node:crypto";
import type { GooglePhotosResult, GooglePhotosSelection, GooglePhotosSession } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import type { ConnectorImports } from "./connectorImports.js";
import { deletePicker, expired, pollPicker, selectedPhotos, startPicker, type PickedPhoto } from "./googlePhotos.js";
import { googlePhotosStatus } from "./googlePhotosAuth.js";

const lifetime = 60 * 60_000;
// Google's download links last an hour. A confirmed queue can take longer, so it gets new links while Google keeps
// the session, which has been about a week.
const freshFor = 45 * 60_000;
const longestQueue = 7 * 24 * 60 * 60_000;
const provider = "google-photos";
type Session = {
  projectId: string;
  googleId: string;
  public: GooglePhotosSession;
  expires: number;
  googleExpires: number;
  listedAt: number;
  pollUntil: number;
  timer?: NodeJS.Timeout;
  files?: Map<string, PickedPhoto>;
  poll?: Promise<GooglePhotosSelection>;
  approved?: string[];
  result?: GooglePhotosResult;
};

// Never persist a Google session, a download URL or a token. Only confirmed jobs go into the queue.
const sessions = new WeakMap<Ctx, Map<string, Session>>();
function active(ctx: Ctx) {
  let map = sessions.get(ctx);
  if (!map) {
    map = new Map();
    sessions.set(ctx, map);
    ctx.shutdown.addEventListener("abort", () => {
      for (const entry of map!.values()) {
        clearTimeout(entry.timer);
        if (!entry.result) void ctx.track(deletePicker(ctx, entry.googleId).catch(() => {}));
      }
      map!.clear();
    }, { once: true });
  }
  return map;
}

function close(ctx: Ctx, entry: Session, result: GooglePhotosResult) {
  if (entry.result) return;
  entry.result = result;
  entry.files = undefined;
  entry.public.pickerUri = "";
  clearTimeout(entry.timer);
  const map = active(ctx);
  // A waiting standalone client can still read the outcome without retaining any download URLs.
  entry.timer = setTimeout(() => map.delete(entry.public.sessionId), lifetime).unref();
  return ctx.track(deletePicker(ctx, entry.googleId).catch(() => {
    ctx.log("[connectors] Google Photos could not close the selection. It will expire automatically.");
  }));
}

function expire(ctx: Ctx, entry: Session) {
  if (!entry.approved) return void close(ctx, entry, { state: "cancelled", mediaIds: [] });
  const result = resultFor(ctx, entry);
  void close(ctx, entry, result.state === "importing" ? { state: "failed", mediaIds: result.mediaIds, error: expired().message } : result);
}

function scheduleExpiry(ctx: Ctx, entry: Session, deadline: number) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => expire(ctx, entry), Math.max(0, deadline - Date.now())).unref();
}

function lookup(ctx: Ctx, projectId: string, sessionId: string) {
  const entry = active(ctx).get(sessionId);
  if (!entry || entry.projectId !== projectId) throw notFound("Google Photos selection");
  return entry;
}

function check(ctx: Ctx, entry: Session) {
  if (entry.result || Date.now() >= entry.expires || (!entry.files && Date.now() >= entry.pollUntil)) {
    expire(ctx, entry);
    throw expired();
  }
}

export function currentPicker(ctx: Ctx, projectId: string) {
  for (const entry of active(ctx).values()) {
    if (entry.projectId === projectId && !entry.approved && !entry.result &&
        entry.expires > Date.now() && (entry.files || entry.pollUntil > Date.now())) return entry.public;
  }
  return null;
}

export async function choosePhotos(ctx: Ctx, projectId: string) {
  if (!googlePhotosStatus(ctx).connected) throw forbidden("Connect Google Photos in Settings to choose photos and videos.");
  const current = currentPicker(ctx, projectId);
  if (current) return { ...current, resumed: true };
  const session = await startPicker(ctx);
  const existing = currentPicker(ctx, projectId);
  if (existing || ctx.shutdown.aborted || !googlePhotosStatus(ctx).connected) {
    await deletePicker(ctx, session.id).catch(() => {});
    if (existing) return { ...existing, resumed: true };
    throw expired();
  }
  const publicSession = { sessionId: randomUUID(), pickerUri: session.pickerUri, pollAfterMs: session.pollAfterMs };
  const expires = Math.min(session.expires ?? Infinity, Date.now() + lifetime);
  const pollUntil = Math.min(expires, Date.now() + session.timeout);
  const entry: Session = {
    projectId, googleId: session.id, public: publicSession, expires, pollUntil,
    googleExpires: session.expires ?? expires, listedAt: 0,
  };
  scheduleExpiry(ctx, entry, pollUntil);
  active(ctx).set(publicSession.sessionId, entry);
  check(ctx, entry);
  return publicSession;
}

async function readSelection(ctx: Ctx, entry: Session): Promise<GooglePhotosSelection> {
  if (!entry.files) {
    const poll = await pollPicker(ctx, entry.googleId);
    check(ctx, entry);
    if (poll.expires !== undefined) {
      entry.googleExpires = poll.expires;
      entry.expires = Math.min(entry.expires, poll.expires);
    }
    if (!poll.selected) {
      entry.pollUntil = Math.min(entry.pollUntil, Date.now() + poll.timeout);
      scheduleExpiry(ctx, entry, entry.pollUntil);
      entry.public.pollAfterMs = poll.pollAfterMs;
      return { pending: true, pollAfterMs: poll.pollAfterMs };
    }
    scheduleExpiry(ctx, entry, entry.expires);
  }
  const listedAt = Date.now();
  const files = await selectedPhotos(ctx, entry.googleId);
  check(ctx, entry);
  entry.files = files;
  entry.listedAt = listedAt;
  const imported = new Set(ctx.repos.projects.listMedia(entry.projectId).map(file => file.googlePhotos?.id));
  return { pending: false, files: [...files.values()].map(({ baseUrl: _, ...file }) => ({
    ...file, alreadyImported: imported.has(file.id),
  })) };
}

export async function pollPhotos(ctx: Ctx, projectId: string, sessionId: string) {
  const entry = lookup(ctx, projectId, sessionId);
  check(ctx, entry);
  if (entry.approved) throw conflict("already_confirmed", "These files have already been confirmed.");
  entry.poll ??= readSelection(ctx, entry).finally(() => { entry.poll = undefined; });
  return entry.poll;
}

export async function cancelPicker(ctx: Ctx, projectId: string, sessionId: string) {
  const entry = lookup(ctx, projectId, sessionId);
  if (!entry.approved) await close(ctx, entry, { state: "cancelled", mediaIds: [] });
}

export async function cancelPickers(ctx: Ctx) {
  await Promise.all([...active(ctx).values()].map(entry => close(ctx, entry, { state: "cancelled", mediaIds: [] })));
}

export async function confirmPhotos(ctx: Ctx, downloads: ConnectorImports, projectId: string, sessionId: string, ids: string[]) {
  const entry = lookup(ctx, projectId, sessionId);
  check(ctx, entry);
  if (entry.approved || entry.poll) throw conflict("photos_busy", "This selection is already being processed.");
  const selected = [...new Set(ids)].map(id => {
    const file = entry.files?.get(id);
    if (!file?.ready) throw badRequest("photos_not_ready", "Choose files that are ready in Google Photos.");
    return file;
  });
  const imported = new Set(ctx.repos.projects.listMedia(projectId).map(file => file.googlePhotos?.id));
  const jobs = selected.filter(file => !imported.has(file.id)).map(file => ({
    importId: randomUUID(), id: file.id, name: file.name, size: 0, resourceKey: sessionId,
    transcoded: file.kind === "video",
  }));
  const unconfirmed = entry.expires;
  entry.approved = selected.map(file => file.id);
  entry.expires = Math.max(unconfirmed, Math.min(entry.googleExpires, Date.now() + longestQueue));
  try {
    downloads.add(projectId, provider, jobs, false);
  } catch (error) {
    entry.approved = undefined;
    entry.expires = unconfirmed;
    throw error;
  }
  scheduleExpiry(ctx, entry, entry.expires);
  await finishPhotos(ctx, sessionId);
  return { imports: downloads.list(projectId, provider) };
}

export async function approvedPhoto(ctx: Ctx, sessionId: string | undefined, fileId: string) {
  const entry = sessionId && active(ctx).get(sessionId);
  if (!entry) throw expired();
  check(ctx, entry);
  const file = entry.files?.get(fileId);
  if (!file || !entry.approved?.includes(fileId)) throw forbidden("Confirm this file in Google Photos first.");
  const now = Date.now();
  if (now - entry.listedAt < freshFor) return file;
  try {
    const files = await selectedPhotos(ctx, entry.googleId);
    check(ctx, entry);
    entry.files = files;
    entry.listedAt = now;
  } catch (error) {
    if (now - entry.listedAt < lifetime) return file;
    throw error;
  }
  const fresh = entry.files.get(fileId);
  if (!fresh) throw expired();
  return { ...file, baseUrl: fresh.baseUrl };
}

function resultFor(ctx: Ctx, entry: Session): GooglePhotosResult {
  if (entry.result) return entry.result;
  if (!entry.approved) return { state: "waiting", mediaIds: [] };
  const files = ctx.repos.projects.listMedia(entry.projectId);
  const imported = new Map(files.map(file => [file.googlePhotos?.id, file.id]));
  const mediaIds = entry.approved.flatMap(id => imported.get(id) ?? []);
  if (entry.approved.length === mediaIds.length) return { state: "done", mediaIds };
  const jobs = ctx.db.prepare("SELECT file_id, state FROM connector_imports WHERE project_id = ? AND provider = ?")
    .all(entry.projectId, provider) as { file_id: string; state: string }[];
  const pending = jobs.filter(job => entry.approved!.includes(job.file_id));
  if (pending.some(job => job.state !== "failed")) return { state: "importing", mediaIds };
  if (pending.length) return { state: "failed", mediaIds, error: "Some files could not be imported. Choose them again in Google Photos." };
  return { state: "cancelled", mediaIds };
}

export function photosResult(ctx: Ctx, projectId: string, sessionId: string) {
  return resultFor(ctx, lookup(ctx, projectId, sessionId));
}

export async function finishPhotos(ctx: Ctx, sessionId: string) {
  const map = active(ctx);
  const projectId = map.get(sessionId)?.projectId;
  if (!projectId) return;
  // A second picker can confirm a file while the first download is still running.
  // The queue keeps one job, so its completion must settle both selections.
  const closing = [];
  for (const entry of map.values()) {
    if (entry.projectId !== projectId || !entry.approved || entry.result) continue;
    const result = resultFor(ctx, entry);
    if (result.state !== "importing") closing.push(close(ctx, entry, result));
  }
  await Promise.all(closing);
}
