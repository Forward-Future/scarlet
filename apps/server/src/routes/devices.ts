import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { Readable } from "node:stream";
import type { HandoffResponse } from "@scarlet/shared";
import { Hono } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { devices, jsonRequest } from "../devices/links.js";
import { DeviceId } from "../devices/transport.js";
import { Id } from "../devices/files.js";
import { badRequest } from "../errors.js";
import { jsonBody } from "./util.js";

export function deviceRoutes(ctx:Ctx) {
  const r = new Hono<AppEnv>();
  const progress = new Map<string,number>();
  r.get("/", async c => c.json(await devices(ctx).view()));
  // Signing in opens Tailscale's page in the browser; the same account on each computer links them.
  r.post("/sign-in", async c => c.json(await devices(ctx).signIn()));
  r.post("/sign-out", async c => c.json(await devices(ctx).signOut()));
  // Stay awake while linked (Settings): the editor's choice, and what the desktop app polls to hold off idle sleep.
  r.put("/stay-awake", async c => c.json(await devices(ctx).setStayAwake((await jsonBody(c, z.object({ on: z.boolean() }))).on)));
  r.get("/keep-awake", c => c.json({ awake: devices(ctx).keepAwake() }));
  r.delete("/peers/:id", async c => c.json(await devices(ctx).remove(DeviceId.parse(c.req.param("id")))));
  // Reconnect on an offline computer (or one of its projects): try it now. With no id, every computer this one knows.
  r.post("/reconnect", async c => {
    const { id } = await jsonBody(c, z.object({ id: DeviceId.optional() }));
    return c.json(await devices(ctx).reconnect(id));
  });
  r.get("/projects", async c => c.json({devices:await devices(ctx).catalogs({ allowStale: c.req.query("cached") === "1" })}));
  r.get("/progress/:id", c => c.json({fraction:progress.get(c.req.param("id")) ?? 0}));
  r.post("/exports/:peer", async c => {
    const body=await jsonBody(c,z.object({renderId:Id,owner:z.string().uuid()}));
    return devices(ctx).request(DeviceId.parse(c.req.param("peer")),"/export/save",jsonRequest(body));
  });
  r.delete("/handoffs/:id",async c=>{await devices(ctx).handoffs.release(c.req.param("id")); return c.body(null,204);});
  r.get("/moves", c => c.json({moves:devices(ctx).moves.list()}));
  r.post("/moves", async c => {
    const {projectId,destination,source} = await jsonBody(c,z.object({projectId:Id,destination:DeviceId,source:DeviceId.optional()}));
    const links = devices(ctx);
    if (!source || source === links.id) return c.json(links.moves.start(projectId,destination),202);
    return links.request(source,"/move/start",jsonRequest({projectId,destination}));
  });
  r.get("/moves/:source", async c => {
    const links=devices(ctx), source=c.req.param("source");
    return source===links.id ? c.json({moves:links.moves.list()}) : links.request(DeviceId.parse(source),"/move/status");
  });
  r.delete("/moves/:source/:id", async c => {
    const links=devices(ctx), id=z.string().uuid().parse(c.req.param("id")), source=c.req.param("source");
    return source===links.id ? c.json(links.moves.cancel(id)) : links.request(DeviceId.parse(source),"/move/cancel/" + id,{method:"POST"});
  });
  r.all("/to/:peer/api/*",async c => {
    const peer=DeviceId.parse(c.req.param("peer"));
    const url=new URL(c.req.url);
    const route=url.pathname.slice(("/api/devices/to/"+peer).length);
    url.search = new URLSearchParams([...url.searchParams].filter(([name]) => name !== "token")).toString();
    const media = /^\/api\/projects\/([\w-]+)\/media\/import$/.exec(route);
    const attachment = /^\/api\/projects\/[\w-]+\/attachments$/.test(route);
    if (c.req.method === "POST" && (media || attachment) && c.req.header("content-type")?.includes("application/json")) {
      const input = await jsonBody(c,z.object({path:z.string().optional(),name:z.string().optional(),importId:z.string().uuid().optional(),
        deferFormat:z.boolean().optional()}).passthrough());
      if (!input.path) return devices(ctx).request(peer,route,jsonRequest(input));
      if (!isAbsolute(input.path)) throw badRequest("file_path","Choose a file on this device.");
      const file=input.path, size=(await stat(file));
      if (!size.isFile()) throw badRequest("file_path","Choose a regular file.");
      const boundary = "Scarlet-" + randomUUID();
      const name=(input.name || basename(file)).replace(/["\r\n]/g,"_");
      const start = Buffer.from("--"+boundary+"\r\nContent-Disposition: form-data; name=\"file\"; filename=\""+name+"\"\r\nContent-Type: application/octet-stream\r\n\r\n");
      const end=Buffer.from("\r\n--"+boundary+"--\r\n");
      let uploaded=0;
      const body=Readable.toWeb(Readable.from((async function*(){
        yield start;
        for await (const chunk of createReadStream(file,{signal:c.req.raw.signal})) {
          uploaded+=chunk.length; if(input.importId) progress.set(input.importId,uploaded/Math.max(1,size.size)); yield chunk;
        }
        yield end;
      })())) as ReadableStream<Uint8Array>;
      const query = new URLSearchParams();
      if (input.deferFormat) query.set("deferFormat","true");
      if (input.importId) query.set("importId",input.importId);
      try {
        return await devices(ctx).request(peer,(media ? route.slice(0,-7) : route)+"?"+query,{
          method:"POST",body,signal:c.req.raw.signal,headers:{"content-type":"multipart/form-data; boundary="+boundary,
            "content-length":String(start.length+end.length+size.size)}});
      } finally { if(input.importId) progress.delete(input.importId); }
    }
    const links=devices(ctx);
    const response=await links.request(peer, route+url.search,{method:c.req.method,headers:c.req.raw.headers,body:c.req.raw.body,signal:c.req.raw.signal});
    if (response.ok && c.req.method !== "GET" && c.req.method !== "HEAD" && /^\/api\/(?:projects|changes|media|notes|tasks)(?:\/|$)/.test(route)) {
      links.invalidateCatalog(peer);
    }
    if (route.endsWith("/handoff") && c.req.method==="POST" && response.ok) return links.handoffs.stage(links,peer,await response.json() as HandoffResponse,c.req.raw.signal);
    return response;
  });
  return r;
}

