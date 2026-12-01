import { randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createServer, type Server } from "node:https";
import { hostname } from "node:os";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { getRequestListener } from "@hono/node-server";
import { ProjectSummary, type HandoffResponse, type DeviceProjects, type LinkedDevicesView } from "@scarlet/shared";
import { z } from "zod/v3";
import { accessToken, resolveToken } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../errors.js";
import { DeviceId, PeerInfo, connectPeer, deviceAddresses, discover, endpoint, forwardHeaders, LINK_PORT, linkTLS,
  reachableAddresses, readReply, send, type Identity, type PeerKey } from "./transport.js";
import { ProjectMoves } from "./moves.js";
import { DeviceHandoffs } from "./handoff.js";
import { saveOnDevice } from "./export.js";
import { SharedLibrary } from "./library.js";

const Invitation = "scarlet-invitation-v1";
const instances = new WeakMap<Ctx, DeviceLinks>();
export function devices(ctx: Ctx) {
  const instance = instances.get(ctx);
  if (!instance) throw new HttpError(503, "devices_unavailable", "Linked devices are unavailable in this engine.");
  return instance;
}

type KnownPeer = Identity & { secret: string };
const errorResponse = (err: unknown) => Response.json({ error: {
  code: err instanceof HttpError ? err.code : "linked_device",
  message: err instanceof Error ? err.message : "The device couldn’t complete the request.",
} }, { status: err instanceof HttpError ? err.status : 400 });

async function smallJson(req: Request) {
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (!reader) throw badRequest("device_request", "Missing request.");
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.length;
    if (bytes > 8192) { await reader.cancel(); throw badRequest("device_request", "Request is too large."); }
    chunks.push(part.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export function jsonRequest(value: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

function plainPath(path: string) {
  return path.startsWith("/") && !path.startsWith("//") && !/[\\%\x00-\x20]/.test(path.split("?")[0]!) &&
    !path.split("?")[0]!.split("/").some(s => s === "." || s === "..");
}

// Only workspace operations cross a device link. Pairing, credentials, host registration,
// filesystem paths and the other device’s links are owned by its local desktop session.
function workspaceRoute(path: string, method: string) {
  if (!plainPath(path)) return false;
  if (/\/(?:expand-paths|relink|import-file|import-frame|eval-export)(?:\/|$)/.test(path)) return false;
  if (/^\/api\/(?:projects|media|tasks|changes|notes|renders|threads|speech|transcripts)(?:\/|$)/.test(path)) return true;
  return method === "GET" && /^\/api\/(?:auth\/me|hosts|settings|storage|skills|style-guides|transitions|luts|exports|activity|usage)(?:\/|$)/.test(path);
}

function bridge(downstream: Duplex, head: Buffer, upstream: ReturnType<typeof httpRequest>) {
  downstream.on("error", () => upstream.destroy());
  downstream.once("close", () => upstream.destroy());
  upstream.on("error", () => downstream.destroy());
  upstream.on("response", res => { res.resume(); downstream.destroy(); });
  upstream.on("upgrade", (response, socket, first) => {
    if (downstream.destroyed) { socket.destroy(); return; }
    const accept = response.headers["sec-websocket-accept"];
    if (!accept) { socket.destroy(); downstream.destroy(); return; }
    downstream.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    if (first.length) downstream.write(first);
    if (head.length) socket.write(head);
    socket.on("error", () => downstream.destroy());
    socket.once("close", () => downstream.destroy());
    downstream.once("close", () => socket.destroy());
    downstream.pipe(socket).pipe(downstream);
  });
  upstream.end();
}

function upgradeHeaders(req: IncomingMessage) {
  return { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13",
    "sec-websocket-key": String(req.headers["sec-websocket-key"] ?? "") };
}

export class DeviceLinks {
  readonly id: string;
  readonly moves: ProjectMoves;
  readonly library: SharedLibrary;
  readonly handoffs: DeviceHandoffs;
  private server?: Server;
  private opening?: Promise<void>;
  private stoppedDiscovery?: () => void;
  private invitation?: { key: string; until: number; attempts: number };
  private nearby = new Map<string, { info: Identity; at: number }>();
  private invites = new WeakMap<TLSSocket,object>();
  private sockets = new Map<TLSSocket, string>();
  private outbound = new Map<TLSSocket, string>();
  private polling = new Map<string, Promise<DeviceProjects>>();
  private port = LINK_PORT;
  constructor(readonly ctx: Ctx, readonly localPort: number, readonly options: { port?: number; host?: string; name?: string; discovery?: boolean } = {}) {
    const db = ctx.db;
    db.exec(`CREATE TABLE IF NOT EXISTS linked_device (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS linked_peers (id TEXT PRIMARY KEY, name TEXT NOT NULL, addresses TEXT NOT NULL, secret TEXT NOT NULL, projects TEXT NOT NULL DEFAULT '[]')`);
    db.prepare("INSERT OR IGNORE INTO linked_device(singleton,id) VALUES(1,?)").run(randomUUID());
    this.id = (db.prepare("SELECT id FROM linked_device").get() as {id:string}).id;
    this.handoffs = new DeviceHandoffs(ctx);
    void this.handoffs.cleanup().catch(()=>{});
    this.moves = new ProjectMoves(this);
    this.library = new SharedLibrary(this);
    instances.set(ctx, this);
    if (this.enabled()) void this.start().then(() => this.library.start()).catch(e => ctx.log("[devices] " + e.message));
    ctx.shutdown.addEventListener("abort", () => this.stop(), { once: true });
  }
  enabled() { return !!(this.ctx.db.prepare("SELECT enabled FROM linked_device").get() as { enabled:number }).enabled; }
  self(): Identity {
    const addresses = this.options.host ? [this.options.host + ":" + this.port] : deviceAddresses(this.port);
    return { id: this.id, name: this.options.name ?? hostname().replace(/\.local$/, ""), addresses };
  }
  peers(): Identity[] {
    return (this.ctx.db.prepare("SELECT id,name,addresses FROM linked_peers ORDER BY name").all() as Array<{id:string;name:string;addresses:string}>)
      .map(p => ({ ...p, addresses: JSON.parse(p.addresses) }));
  }
  private peer(id: string): KnownPeer {
    const row = this.ctx.db.prepare("SELECT id,name,addresses,secret FROM linked_peers WHERE id=?").get(id) as KnownPeer & { addresses:string } | undefined;
    if (!row) throw notFound("Linked device");
    return { ...row, addresses: JSON.parse(row.addresses) };
  }
  private remember(peer: Identity, secret: string) {
    if (peer.id === this.id) throw conflict("same_device", "Choose a different Scarlet library.");
    this.ctx.db.prepare(`INSERT INTO linked_peers(id,name,addresses,secret) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, addresses=excluded.addresses, secret=excluded.secret`)
      .run(peer.id, peer.name, JSON.stringify(peer.addresses), secret);
  }
  view(): LinkedDevicesView {
    const peers = this.peers();
    for (const [id, p] of this.nearby) if (Date.now() - p.at > 20000) this.nearby.delete(id);
    return { enabled: this.enabled(), device: this.self(), peers, nearby: [...this.nearby.values()].map(n => n.info).filter(n => !peers.some(p => p.id === n.id)) };
  }
  private async start() {
    if (this.opening) return this.opening;
    if (this.server?.listening) return;
    const tls = createServer({ ...linkTLS, handshakeTimeout: 5000, pskCallback: (socket, name) => {
      let key: string | undefined;
      if (name === Invitation) {
        const invite = this.invitation;
        if (invite && invite.until > Date.now() && ++invite.attempts <= 12) { key = invite.key; this.invites.set(socket,invite); }
      } else if (DeviceId.safeParse(name).success) {
        key = (this.ctx.db.prepare("SELECT secret FROM linked_peers WHERE id=?").get(name) as {secret:string} | undefined)?.secret;
      }
      if (!key) return null;
      this.sockets.set(socket, name);
      socket.once("close", () => this.sockets.delete(socket));
      return Buffer.from(key, "hex");
    } });
    this.server = tls;
    tls.requestTimeout = 6 * 60 * 60 * 1000;
    tls.on("request", getRequestListener(async (req, env) => {
      try {
        const socket = env.incoming.socket as TLSSocket;
        return await this.receive(req, this.sockets.get(socket), socket);
      } catch (error) { return errorResponse(error); }
    }));
    tls.on("upgrade", (req, socket, head) => {
      const id = this.sockets.get(req.socket as TLSSocket);
      if (!id || id === Invitation || req.url !== "/ws") { socket.destroy(); return; }
      bridge(socket, head, httpRequest({ host: "127.0.0.1", port: this.localPort, path: "/ws",
        headers: { ...upgradeHeaders(req), authorization: "Bearer " + accessToken(this.ctx) } }));
    });
    this.opening = new Promise<void>((resolve, reject) => {
      tls.once("error", reject);
      tls.listen(this.options.port ?? LINK_PORT, this.options.host ?? "0.0.0.0", () => {
        tls.removeListener("error", reject);
        tls.on("error", () => this.stop());
        this.port = (tls.address() as {port:number}).port;
        if (this.options.discovery !== false) this.stoppedDiscovery = discover(() => this.self(), info => {
          if (this.nearby.size < 100 || this.nearby.has(info.id)) this.nearby.set(info.id, { info, at: Date.now() });
        });
        resolve();
      });
    }).finally(() => { this.opening = undefined; });
    return this.opening;
  }
  private stop() {
    this.invitation = undefined;
    this.stoppedDiscovery?.();
    this.nearby.clear();
    for (const socket of [...this.sockets.keys(), ...this.outbound.keys()]) socket.destroy();
    this.server?.close();
    this.server = undefined;
    this.library.stop();
  }
  async enable(value: boolean) {
    if (value) await this.start();
    else { if (this.opening) await this.opening; this.stop(); }
    this.ctx.db.prepare("UPDATE linked_device SET enabled=?").run(value);
    if (value) this.library.start();
    return this.view();
  }
  async invite() {
    await this.enable(true);
    const key = randomBytes(12).toString("hex");
    const until = Date.now() + 5 * 60_000;
    this.invitation = { key, until, attempts: 0 };
    return { code: key.match(/.{4}/g)!.join("-"), until };
  }
  async pair(address: string, code: string) {
    endpoint(address);
    const key = code.replace(/[-\s]/g, "").toLowerCase();
    if (!/^[a-f\d]{24}$/.test(key)) throw badRequest("device_code", "Enter the full pairing code shown on the other device.");
    await this.enable(true);
    const socket = await connectPeer([address], { identity: Invitation, key });
    const peer = await readReply<{ device: Identity; secret: string }>(await send(socket, "/pair", jsonRequest(this.self())));
    const info = PeerInfo.parse(peer.device);
    this.remember({ ...info, addresses: reachableAddresses([address, ...info.addresses]) }, z.string().regex(/^[a-f\d]{64}$/).parse(peer.secret));
    void this.library.sync();
    return this.view();
  }
  remove(id: string) {
    this.ctx.db.prepare("DELETE FROM linked_peers WHERE id=?").run(id);
    for (const [socket, owner] of [...this.sockets, ...this.outbound]) if (owner === id) socket.destroy();
  }
  async unlink(id: string) {
    try { await (await this.request(id, "/unlink", { method: "POST" })).body?.cancel(); } catch { /* An offline device loses access here immediately. */ }
    this.remove(id);
    return this.view();
  }
  private async connection(id: string, signal?: AbortSignal) {
    if (!this.enabled()) throw conflict("devices_disabled", "Turn on linked devices to connect.");
    const peer = this.peer(id);
    const key: PeerKey = { identity: this.id, key: peer.secret };
    const socket = await connectPeer(peer.addresses, key, signal);
    if (!this.enabled() || this.peer(id).secret !== peer.secret) { socket.destroy(); throw forbidden(); }
    this.outbound.set(socket, id);
    socket.once("close", () => this.outbound.delete(socket));
    return socket;
  }
  async request(id: string, path: string, init: RequestInit = {}): Promise<Response> {
    return send(await this.connection(id, init.signal ?? undefined), path, init);
  }
  async websocket(req: IncomingMessage, socket: Duplex, head: Buffer) {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const id = /^\/api\/devices\/to\/([a-f\d-]+)\/ws$/.exec(url.pathname)?.[1];
      const token = url.searchParams.get("token");
      if (!id || !token || !resolveToken(this.ctx, token)) { socket.destroy(); return; }
      const peer = await this.connection(id);
      if (socket.destroyed) { peer.destroy(); return; }
      bridge(socket, head, httpRequest({ createConnection: () => peer, path: "/ws", headers: upgradeHeaders(req) }));
    } catch { socket.destroy(); }
  }
  async catalogs() {
    return Promise.all(this.peers().map(peer => {
      const existing = this.polling.get(peer.id);
      if (existing) return existing;
      const job = this.catalog(peer).finally(() => this.polling.delete(peer.id));
      this.polling.set(peer.id, job);
      return job;
    }));
  }
  private async catalog(peer: Identity): Promise<DeviceProjects> {
    try {
      const reply = await readReply<{ projects: unknown }>(await this.request(peer.id, "/api/projects", {signal:AbortSignal.timeout(6000)}));
      const projects = z.array(ProjectSummary).parse(reply.projects);
      this.ctx.db.prepare("UPDATE linked_peers SET projects=? WHERE id=?").run(JSON.stringify(projects), peer.id);
      return { ...peer, projects, online: true };
    } catch {
      const cache = this.ctx.db.prepare("SELECT projects FROM linked_peers WHERE id=?").get(peer.id) as {projects:string} | undefined;
      return { ...peer, online: false, projects: JSON.parse(cache?.projects ?? "[]") };
    }
  }
  private async receive(req: Request, peerId: string | undefined, socket: TLSSocket) {
    const url = new URL(req.url);
    if (!peerId || !this.enabled()) throw forbidden();
    if (peerId === Invitation) {
      const issued = this.invitation;
      if (url.pathname !== "/pair" || req.method !== "POST" || !issued || this.invites.get(socket)!==issued || issued.until < Date.now()) throw forbidden();
      const info = PeerInfo.parse(await smallJson(req));
      if (this.invitation !== issued || issued.until < Date.now()) throw forbidden();
      this.invitation = undefined;
      const secret = randomBytes(32).toString("hex");
      const addresses = reachableAddresses(info.addresses, socket.remoteAddress, info.addresses[0] ? endpoint(info.addresses[0]).port : LINK_PORT);
      this.remember({ ...info, addresses }, secret);
      return Response.json({ device: this.self(), secret });
    }
    this.peer(peerId);
    if (url.pathname === "/unlink" && req.method === "POST") {
      this.ctx.db.prepare("DELETE FROM linked_peers WHERE id=?").run(peerId);
      setImmediate(() => this.remove(peerId));
      return Response.json({ok:true});
    }
    if (url.pathname === "/move/start" && req.method === "POST") {
      const body = z.object({projectId:z.string(),destination:DeviceId}).parse(await smallJson(req));
      return Response.json(this.moves.start(body.projectId, body.destination), {status:202});
    }
    if (url.pathname === "/move/status" && req.method === "GET") return Response.json({moves:this.moves.list()});
    if (url.pathname.startsWith("/move/cancel/") && req.method === "POST") return Response.json(this.moves.cancel(DeviceId.parse(url.pathname.split("/").pop())));
    if (url.pathname.startsWith("/move/")) return this.moves.receive(peerId, url.pathname, req);
    if (url.pathname.startsWith("/handoff/") && req.method === "GET") return this.handoffs.read(peerId,url.pathname.slice(9));
    if (url.pathname === "/export/save" && req.method === "POST") return Response.json(await saveOnDevice(this.ctx,peerId,await smallJson(req)));
    if (url.pathname === "/api/exports" && req.method === "GET") return Response.json({renders:this.ctx.renders.exports().filter(r=>r.export?.deviceId===peerId)});
    if (url.pathname.startsWith("/library/")) return this.library.receive(url.pathname, req);
    if (!workspaceRoute(url.pathname, req.method)) throw forbidden("This action belongs to the other device’s local settings.");
    if (/\/attachments$/.test(url.pathname) && req.method === "POST" && !req.headers.get("content-type")?.startsWith("multipart/form-data")) throw forbidden();
    if (/\/media\/import$/.test(url.pathname) && req.method === "POST" && (await req.clone().json() as {path?:string}).path !== undefined)
      throw forbidden("Choose footage on the device that holds it.");
    url.searchParams.delete("token");
    let body: RequestInit["body"] = req.body;
    const headers = forwardHeaders(req.headers);
    if (/^\/api\/projects\/[\w-]+\/renders$/.test(url.pathname) && req.method === "POST") {
      const input = await req.json() as {export?:{deviceId:string}};
      if (input.export) input.export.deviceId = peerId;
      body=JSON.stringify(input);
      delete headers["content-length"];
    }
    headers.authorization = "Bearer " + accessToken(this.ctx);
    const response = await fetch("http://127.0.0.1:" + this.localPort + url.pathname + url.search, {
      method: req.method, headers, body, duplex: "half", signal: req.signal, redirect: "error",
    } as RequestInit);
    if (response.ok && url.pathname.endsWith("/handoff") && req.method==="POST") return this.handoffs.offer(peerId,await response.json() as HandoffResponse);
    return response;
  }
}

