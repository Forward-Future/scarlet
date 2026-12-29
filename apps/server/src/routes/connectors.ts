import { Hono } from "hono";
import { z } from "zod/v3";
import { bearerToken, type AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { verifiedConnectorPeer } from "../devices/connectorAccess.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { forbidden } from "../errors.js";
import { checkConnectorAccess, type ConnectorImports } from "../services/connectorImports.js";
import { connector } from "../services/connectors.js";
import {
  cancelPicker, cancelPickers, choosePhotos, confirmPhotos, currentPicker, photosResult, pollPhotos,
} from "../services/googlePhotosPicker.js";
import { requestAttempt } from "../services/taskAttempt.js";
import { jsonBody, requireProjectHeader } from "./util.js";

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
const Selection = z.object({
  importId: z.string().uuid(), id: key, resourceKey: key.optional(),
  name: z.string().min(1).max(2048), size: z.number().int().nonnegative().safe(),
}).strict();
const Search = z.union([
  z.object({ query: z.string().max(4096).optional(), pageToken: z.string().max(8192).optional() }).strict(),
  z.object({ pickedIds: z.array(key).min(1).max(100) }).strict(),
]);

export function connectorRoutes(ctx: Ctx, downloads: ConnectorImports) {
  const r = new Hono<AppEnv>();
  r.use("/connectors/:provider/*", async (c, next) => {
    const linked = fromLinkedComputer();
    if (!c.var.editor && !(linked && c.req.param("provider") === "google-drive" && verifiedConnectorPeer(c.req.raw))) throw forbidden("Only the editor can use Connectors.");
    c.header("Cache-Control", "no-store");
    await next();
  });

  const root = "/connectors/:provider";
  r.get(`${root}/status`, c => {
    const status = connector(c.req.param("provider")).status(ctx);
    if (!fromLinkedComputer()) return c.json(status);
    // A disabled connector reveals neither its account nor the state of local sign-in.
    const allowed = status.connected && status.allowLinked;
    return c.json({ configured: allowed, connected: allowed, allowLinked: allowed, connecting: false });
  });
  r.post(`${root}/connect`, async c => {
    const { link } = await jsonBody(c, z.object({ link: z.string().max(4096).optional() }).strict());
    return c.json(await connector(c.req.param("provider")).connect(ctx, link));
  });
  r.post(`${root}/cancel`, c => c.json(connector(c.req.param("provider")).cancel(ctx)));
  r.post(`${root}/disconnect`, async c => {
    const provider = c.req.param("provider");
    if (provider === "google-photos") {
      await downloads.cancelFor(provider, false);
      await cancelPickers(ctx);
    }
    const status = connector(provider).disconnect(ctx);
    if (provider !== "google-photos") await downloads.cancelFor(provider, false);
    return c.json(status);
  });
  r.post(`${root}/linked`, async c => {
    const { allow } = await jsonBody(c, z.object({ allow: z.boolean() }));
    const provider = c.req.param("provider");
    const status = connector(provider).setLinked(ctx, allow);
    if (!allow) await downloads.cancelFor(provider, true);
    return c.json(status);
  });
  r.post(`${root}/search`, async c => {
    const request = await jsonBody(c, Search);
    const service = connector(c.req.param("provider"));
    const linked = fromLinkedComputer();
    const status = service.status(ctx);
    checkConnectorAccess(status, linked);
    if ("pickedIds" in request) {
      const picked = new Set(status.pickedIds);
      if (linked || request.pickedIds.some(id => !picked.has(id))) throw forbidden("Choose files in Google Drive first.");
    }
    const results = await service.search(ctx, request, c.req.raw.signal);
    checkConnectorAccess(service.status(ctx), linked);
    return c.json(results);
  });

  const picker = "/connectors/google-photos/projects/:id/picker";
  r.get(picker, c => {
    const { id } = requireProjectHeader(ctx, c.req.param("id"));
    return c.json({ session: currentPicker(ctx, id) });
  });
  r.post(picker, async c => {
    const { id } = requireProjectHeader(ctx, c.req.param("id"));
    return c.json(await choosePhotos(ctx, id));
  });
  r.post(`${picker}/:sessionId`, async c => {
    const { id } = requireProjectHeader(ctx, c.req.param("id"));
    return c.json(await pollPhotos(ctx, id, c.req.param("sessionId")));
  });
  r.post(`${picker}/:sessionId/import`, async c => {
    const { id } = requireProjectHeader(ctx, c.req.param("id"));
    const { ids } = await jsonBody(c, z.object({ ids: z.array(z.string().min(1)).min(1) }).strict());
    return c.json(await confirmPhotos(ctx, downloads, id, c.req.param("sessionId"), ids), 202);
  });
  r.post(`${picker}/:sessionId/cancel`, async c => {
    const { id } = requireProjectHeader(ctx, c.req.param("id"));
    await cancelPicker(ctx, id, c.req.param("sessionId"));
    return c.json({ cancelled: true });
  });

  // A standalone client can give the editor a Picker link and wait. Only the editor may read or confirm the selection.
  const standalone = "/projects/:id/google-photos/picker";
  r.use(`${standalone}/*`, async (c, next) => {
    if (!c.var.standalone || !bearerToken(c.req.header("authorization")) || fromLinkedComputer() || requestAttempt(c.req.raw)) {
      throw forbidden("Use Google Photos from this computer in Scarlet.");
    }
    c.header("Cache-Control", "no-store");
    await next();
  });
  r.post(standalone, async c => {
    const { id } = requireProjectHeader(ctx, c.req.param("id"));
    return c.json(await choosePhotos(ctx, id));
  });
  r.get(`${standalone}/:sessionId`, c => {
    const { id } = requireProjectHeader(ctx, c.req.param("id"));
    return c.json(photosResult(ctx, id, c.req.param("sessionId")));
  });

  const path = `${root}/projects/:id/imports` as const;
  r.get(path, c => {
    const provider = c.req.param("provider");
    const project = requireProjectHeader(ctx, c.req.param("id"));
    if (fromLinkedComputer() && !connector(provider).status(ctx).allowLinked) return c.json([]);
    return c.json(downloads.list(project.id, provider));
  });
  r.post(path, async c => {
    if (c.req.param("provider") === "google-photos") throw forbidden("Confirm your selection in Google Photos first.");
    const { files } = await jsonBody(c, z.object({ files: z.array(Selection).min(1).max(100) }));
    const provider = c.req.param("provider");
    const linked = fromLinkedComputer();
    checkConnectorAccess(connector(provider).status(ctx), linked);
    downloads.add(c.req.param("id"), provider, files, linked);
    return c.json({ queued: true }, 202);
  });
  r.post(`${path}/:importId`, async c => {
    const { action } = await jsonBody(c, z.object({ action: z.enum(["pause", "resume", "cancel"]) }));
    const provider = c.req.param("provider");
    const project = requireProjectHeader(ctx, c.req.param("id"));
    if (fromLinkedComputer() || action === "resume") checkConnectorAccess(connector(provider).status(ctx), fromLinkedComputer(), provider);
    await downloads.change(project.id, provider, z.string().uuid().parse(c.req.param("importId")), action);
    return c.json(downloads.list(project.id, provider));
  });
  return r;
}
