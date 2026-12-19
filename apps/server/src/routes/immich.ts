import { randomUUID } from "node:crypto";
import type { ImmichConnection } from "@scarlet/shared";
import { Hono } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { conflict, forbidden } from "../errors.js";
import { createImmichClient, type ImmichVideo } from "../services/immichClient.js";
import { importImmichVideo, reviewImmichAlbum, type ImmichSnapshot } from "../services/immichImport.js";
import { approveImmichMount, reuseImmichMount, suggestImmichMounts, type ImmichMount } from "../services/immichMounts.js";
import type { ImmichFolder } from "../services/immichOriginal.js";
import { boundedVideoAccess } from "../services/videoFolderAccess.js";
import { jsonBody, requireProjectHeader } from "./util.js";

const connect = z.object({ serverUrl: z.string().min(1).max(2048), apiKey: z.string().min(1).max(512) }).strict();
const session = z.object({ sessionId: z.string().uuid() }).strict();
const id = z.string().min(1).max(128);
const album = session.extend({ albumId: id, projectId: id.optional() });
const permission = session.extend({ snapshotId: z.string().uuid(), mountId: id });
const preview = session.extend({ assetId: id, kind: z.enum(["thumbnail", "preview", "video"]) });
const selection = session.extend({ projectId: id, snapshotId: z.string().uuid(), assetId: id });

type Review = {
  albumId: string;
  projectId?: string;
  clips: ImmichVideo[];
  ids: Set<string>;
  mounts: ImmichMount[];
  stop: AbortController;
  folder?: ImmichFolder;
  approvedId?: string;
  snapshot: ImmichSnapshot;
};
type Connection = {
  info: ImmichConnection;
  nonce: string;
  client: (signal: AbortSignal) => ReturnType<typeof createImmichClient>;
  stop: AbortController;
  loading?: AbortController;
  approved?: ImmichFolder;
  reviews: Map<string, Review>;
};

const disconnected = () => conflict("immich_session", "The connection changed. Reopen Immich.");
const refresh = () => conflict("immich_selection", "Refresh the album and select the video again.");

function publicReview(review: Review, videos: Awaited<ReturnType<typeof reviewImmichAlbum>>["videos"]) {
  const { snapshot, mounts, folder } = review;
  return { snapshotId: snapshot.id, videos, approved: !!folder,
    mounts: mounts.filter(m => m.id !== review.approvedId).map(({ id, label, count }) => ({ id, label, count })) };
}

/** A window-only connector. The server owns credentials, mounted paths and file identities. */
export function immichRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  let active: Connection | undefined;
  const current = (sessionId: string) => {
    if (!active || active.info.sessionId !== sessionId) throw disconnected();
    return active;
  };
  r.use("/immich/*", async (c, next) => {
    if (!c.var.editor || c.var.standalone) throw forbidden("Open Immich in the editor on this computer.");
    c.header("Cache-Control", "no-store");
    await next();
  });
  r.get("/immich/status", c => c.json({ connection: active?.info ?? null }));
  r.post("/immich/connect", async c => {
    const { serverUrl, apiKey } = await jsonBody(c, connect, 16 * 1024);
    const signal = c.req.raw.signal;
    const client = (signal: AbortSignal) => createImmichClient(serverUrl, apiKey, signal);
    const service = client(signal);
    const albums = await service.albums();
    signal.throwIfAborted();
    const info = { sessionId: randomUUID(), origin: service.origin, albums };
    active?.stop.abort(disconnected());
    active = { info, client, nonce: randomUUID(), stop: new AbortController(), reviews: new Map() };
    return c.json({ connection: info });
  });
  r.post("/immich/disconnect", async c => {
    const { sessionId } = await jsonBody(c, session);
    current(sessionId).stop.abort(disconnected());
    active = undefined;
    return c.json({ ok: true });
  });

  r.post("/immich/album", async c => {
    const { sessionId, albumId, projectId } = await jsonBody(c, album);
    const connection = current(sessionId);
    if (!connection.info.albums.some(a => a.id === albumId)) throw forbidden("Choose an album from this connection.");
    if (projectId) requireProjectHeader(ctx, projectId);
    connection.loading?.abort(refresh());
    const stop = new AbortController();
    connection.loading = stop;
    for (const [key, review] of connection.reviews) {
      if (review.albumId !== albumId && review.projectId === projectId) continue;
      review.stop.abort(refresh());
      connection.reviews.delete(key);
    }
    const signal = AbortSignal.any([connection.stop.signal, stop.signal, c.req.raw.signal,
      ...(projectId ? [ctx.projectSignal(projectId)] : [])]);
    const clips = await connection.client(signal).videos(albumId);
    const mounts = await suggestImmichMounts(clips, ctx.paths.root);
    let folder: ImmichFolder | undefined;
    let approvedId: string | undefined;
    const prior = connection.approved;
    if (prior) {
      for (const mount of mounts) {
        folder = await boundedVideoAccess(ctx, "immich:" + mount.id, () => reuseImmichMount(prior, mount, ctx.paths.root),
          { signal, metadataOnly: true, timeoutMs: 5_000 });
        if (folder) { approvedId = mount.id; break; }
      }
    }
    const { snapshot, videos } = await reviewImmichAlbum(ctx, projectId, folder, connection.info.origin, connection.nonce, clips, signal);
    signal.throwIfAborted();
    connection.loading = undefined;
    // Keep selections from other albums, with a bound on how much private metadata the engine retains.
    const expired: string[] = [];
    let count = clips.length, albumsKept = 1;
    for (const review of [...connection.reviews.values()].reverse()) {
      count += review.clips.length;
      if (count > 100_000 || ++albumsKept > 32) {
        review.stop.abort(refresh());
        connection.reviews.delete(review.snapshot.id);
        expired.push(review.snapshot.id);
      }
    }
    const review = { albumId, projectId, clips, ids: new Set(clips.map(clip => clip.id)), mounts, approvedId, folder, stop, snapshot };
    connection.reviews.set(snapshot.id, review);
    return c.json({ ...publicReview(review, videos), expired });
  });

  r.post("/immich/approve", async c => {
    const { sessionId, snapshotId, mountId } = await jsonBody(c, permission);
    const connection = current(sessionId);
    const review = connection.reviews.get(snapshotId);
    const mount = review?.mounts.find(m => m.id === mountId);
    if (!review || !mount || review.approvedId === mountId) throw refresh();
    const { projectId, clips } = review;
    const signal = AbortSignal.any([connection.stop.signal, review.stop.signal, c.req.raw.signal,
      ...(projectId ? [ctx.projectSignal(projectId)] : [])]);
    const folder = await boundedVideoAccess(ctx, "immich:" + mount.id, () => approveImmichMount(mount, ctx.paths.root),
      { signal, metadataOnly: true, timeoutMs: 5_000 });
    if (!folder) throw conflict("immich_drive", "The network drive isn’t responding. Refresh the album to retry.");
    const { snapshot, videos } = await reviewImmichAlbum(ctx, projectId, folder, connection.info.origin, connection.nonce, clips, signal);
    signal.throwIfAborted();
    if (!connection.reviews.delete(snapshotId)) throw refresh();
    connection.approved = folder;
    review.stop.abort(refresh());
    const approved = { ...review, folder, approvedId: mountId, snapshot, stop: new AbortController() };
    connection.reviews.set(snapshot.id, approved);
    return c.json(publicReview(approved, videos));
  });

  // Even a thumbnail needs the editor bearer header. No credentials or asset IDs in a URL.
  r.post("/immich/preview", async c => {
    const { sessionId, assetId, kind } = await jsonBody(c, preview);
    const connection = current(sessionId);
    const review = [...connection.reviews.values()].find(item => item.ids.has(assetId));
    if (!review && (kind !== "thumbnail" || !connection.info.albums.some(a => a.thumbnailId === assetId))) throw refresh();
    const signal = AbortSignal.any([connection.stop.signal, c.req.raw.signal, ...(review ? [review.stop.signal] : [])]);
    const client = connection.client(signal);
    const response = kind === "video" ? await client.previewVideo(assetId, review!.albumId)
      : await client.thumbnail(assetId, kind === "preview");
    signal.throwIfAborted();
    return new Response(response.body, { headers: {
      "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    } });
  });

  r.post("/immich/import", async c => {
    const { sessionId, projectId, snapshotId, assetId } = await jsonBody(c, selection);
    const connection = current(sessionId);
    const review = connection.reviews.get(snapshotId);
    const choice = review?.snapshot.choices.get(assetId);
    if (!review?.folder || review.projectId !== projectId || !choice) throw refresh();
    requireProjectHeader(ctx, projectId);
    const signal = AbortSignal.any([connection.stop.signal, review.stop.signal, c.req.raw.signal, ctx.projectSignal(projectId)]);
    return c.json(await ctx.track(importImmichVideo(ctx, projectId, review.folder, choice, c.var.user, signal), projectId));
  });
  return r;
}
