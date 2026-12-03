import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { getRequestListener } from "@hono/node-server";
import { ProjectSummary, type HandoffResponse, type DeviceProjects, type LinkedComputer, type LinkedDevicesView } from "@scarlet/shared";
import { z } from "zod/v3";
import { accessToken, resolveToken } from "../auth.js";
import type { Ctx } from "../context.js";
import { conflict, forbidden, HttpError, notFound } from "../errors.js";
import { DeviceId, Hello, forwardHeaders, readBoundedJson, readReply, send } from "./transport.js";
import { computerName, netBinary, netHostname, TailnetNet, type LinkNet, type NetFactory, type NetPeer, type NetStatus } from "./net.js";
import { ProjectMoves } from "./moves.js";
import { DeviceHandoffs } from "./handoff.js";
import { saveOnDevice } from "./export.js";
import { SharedLibrary } from "./library.js";

const instances = new WeakMap<Ctx, DeviceLinks>();
export function devices(ctx: Ctx) {
  const instance = instances.get(ctx);
  if (!instance) throw new HttpError(503, "devices_unavailable", "Linked computers are unavailable in this engine.");
  return instance;
}

type PeerRow = { id: string; node: string; name: string; removed: number; projects: string | null; seen: number };
const errorResponse = (err: unknown) => Response.json({ error: {
  code: err instanceof HttpError ? err.code : "linked_device",
  message: err instanceof Error ? err.message : "The computer couldn’t complete the request.",
} }, { status: err instanceof HttpError ? err.status : 400 });

const smallJson = (req: Request) => readBoundedJson(req, 8192);

export function jsonRequest(value: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

function plainPath(path: string) {
  return path.startsWith("/") && !path.startsWith("//") && !/[\\%\x00-\x20]/.test(path.split("?")[0]!) &&
    !path.split("?")[0]!.split("/").some(s => s === "." || s === "..");
}

// Only workspace operations cross a link. Signing in, credentials, host registration, filesystem paths, YouTube
// publishing, global skill/style mutations, and the other computer's own links are owned by its local desktop session.
function workspaceRoute(path: string, method: string) {
  if (!plainPath(path)) return false;
  if (/\/(?:expand-paths|relink|import-file|import-frame|eval-export|youtube)(?:\/|$)/.test(path)) return false;
  if (/^\/api\/projects\/[^/]+\/(?:learnings\/[^/]+\/approve|tasks\/[^/]+\/(?:skill|skill-edit|style-guide-edit|style-guide-preview-backdrop))(?:\/|$)/.test(path)) return false;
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

const sameSecret = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export interface LinkOptions {
  /** This computer's name as the editor's other computers show it. */
  name?: string;
  /** The network between the editor's computers; null when this build has none. Defaults to the bundled scarlet-net. */
  net?: NetFactory | null;
}

/**
 * Scarlet on the editor's other computers. Signing in to the same Tailscale account on each computer is all it takes:
 * the computers find each other there (scarlet-net, net.ts), say hello once, and from then on list each other's
 * projects, open them live, move them and share the library. Nothing is reachable while this computer is signed out.
 */
export class DeviceLinks {
  private deviceId: string;
  get id(): string { return this.deviceId; }
  readonly name: string;
  readonly moves: ProjectMoves;
  readonly library: SharedLibrary;
  readonly handoffs: DeviceHandoffs;
  private readonly factory?: NetFactory;
  private readonly token = randomBytes(32).toString("hex");
  private net?: LinkNet;
  private server?: Server;
  private opening?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private last: NetStatus = { state: "NoState", peers: [] };
  private lastError = "";
  private sockets = new Map<Duplex, string>();
  private polling = new Map<string, Promise<DeviceProjects>>();
  private greeting = new Map<string, Promise<void>>();
  private listed = 0;
  /** Computers that just didn't answer: offline here at once, before Tailscale notices, and tried again shortly. */
  private unreachable = new Map<string, number>();

  constructor(readonly ctx: Ctx, readonly localPort: number, options: LinkOptions = {}) {
    const db = ctx.db;
    db.exec(`CREATE TABLE IF NOT EXISTS device_link (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, signed_in INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS device_peers (id TEXT PRIMARY KEY, node TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        removed INTEGER NOT NULL DEFAULT 0, projects TEXT, seen INTEGER NOT NULL DEFAULT 0)`);
    // Stay awake: on by default, so a computer that locks or sits idle stays reachable from the editor's others.
    const linkColumns = db.prepare("PRAGMA table_info(device_link)").all() as Array<{ name: string }>;
    if (!linkColumns.some(c => c.name === "stay_awake")) db.exec("ALTER TABLE device_link ADD COLUMN stay_awake INTEGER NOT NULL DEFAULT 1");
    db.prepare("INSERT OR IGNORE INTO device_link(singleton,id) VALUES(1,?)").run(randomUUID());
    this.deviceId = (db.prepare("SELECT id FROM device_link").get() as { id: string }).id;
    this.name = options.name ?? computerName();
    if (options.net !== undefined) this.factory = options.net ?? undefined;
    else {
      const binary = netBinary();
      if (binary) this.factory = netOptions => new TailnetNet(binary, netOptions);
    }
    this.handoffs = new DeviceHandoffs(ctx);
    void this.handoffs.cleanup().catch(() => {});
    this.moves = new ProjectMoves(this);
    this.library = new SharedLibrary(this);
    instances.set(ctx, this);
    if (this.signedIn()) void this.start().catch(e => ctx.log("[devices] " + (e as Error).message));
    ctx.shutdown.addEventListener("abort", () => this.stop(), { once: true });
  }

  /** Signed in (or signing in): the editor asked for their computers to be linked and hasn't signed out since. */
  signedIn() { return !!(this.ctx.db.prepare("SELECT signed_in FROM device_link").get() as { signed_in: number }).signed_in; }
  /** Linked and reachable: signed in, and the account is up. */
  enabled() { return this.signedIn() && this.last.state === "Running"; }

  /** The editor's choice to keep this computer from sleeping by itself while it is linked (Settings, on by default). */
  stayAwake() { return !!(this.ctx.db.prepare("SELECT stay_awake FROM device_link").get() as { stay_awake: number }).stay_awake; }
  async setStayAwake(on: boolean) {
    this.ctx.db.prepare("UPDATE device_link SET stay_awake=?").run(on ? 1 : 0);
    return this.view();
  }
  /**
   * Whether this computer should hold off idle sleep now: the editor wants it, it is signed in, and it has another
   * computer to stay reachable for. The desktop app asks every few seconds and holds the system's own keep-awake
   * (the screen may still lock and turn off); this engine holds nothing itself.
   */
  keepAwake() { return !!this.factory && this.signedIn() && this.stayAwake() && this.rows().length > 0; }

  private rows(): PeerRow[] {
    return this.ctx.db.prepare("SELECT * FROM device_peers WHERE removed=0 ORDER BY name").all() as PeerRow[];
  }
  private row(id: string) { return this.ctx.db.prepare("SELECT * FROM device_peers WHERE id=?").get(id) as PeerRow | undefined; }
  private rowByNode(node: string) { return this.ctx.db.prepare("SELECT * FROM device_peers WHERE node=?").get(node) as PeerRow | undefined; }
  private present(): Map<string, NetPeer> {
    const now = Date.now();
    for (const [node, at] of this.unreachable) if (now - at > 30_000) this.unreachable.delete(node);
    return new Map(this.last.state === "Running" ? this.last.peers.map(p => [p.id, { ...p, online: p.online && !this.unreachable.has(p.id) }]) : []);
  }

  /**
   * The editor's other computers: every one met and not removed. One Tailscale doesn't list right now (this computer's
   * own link dropped, its key expired, or the other one left the account for a while) is offline, never gone: its
   * projects stay in the list with Reconnect. Only Remove or signing out takes a computer away.
   */
  peers() {
    if (!this.signedIn()) return [];
    const present = this.present();
    return this.rows().map(r => ({ id: r.id, name: r.name, online: !!present.get(r.node)?.online }));
  }

  /** Every computer met, as Settings and the Projects list show it, online only where Tailscale says so now. */
  private computers(): LinkedComputer[] {
    const present = this.present();
    return this.rows().map(r => {
      const peer = present.get(r.node);
      const online = !!peer?.online;
      const lastSeen = online ? undefined : peer?.lastSeen ?? (r.seen ? new Date(r.seen).toISOString() : undefined);
      // How many projects it has, once it has said: never a guess of 0.
      const projects = r.projects === null ? undefined : (JSON.parse(r.projects) as unknown[]).length;
      return { id: r.id, name: r.name, online, ...(lastSeen && { lastSeen }), ...(projects !== undefined && { projects }) };
    });
  }

  async view(): Promise<LinkedDevicesView> {
    const device = { id: this.id, name: this.name };
    if (!this.factory) return { state: "unavailable", device, peers: [] };
    if (!this.signedIn()) return { state: "off", device, peers: [] };
    await this.refresh();
    const st = this.last;
    if (st.state === "Running") return { state: "on", account: st.account, stayAwake: this.stayAwake(), device, peers: this.computers() };
    // While this computer's own link is down or asks to sign in again, the others it knows stay listed, offline.
    if (st.state === "NeedsLogin" || st.state === "NeedsMachineAuth") {
      return { state: "signingIn", ...(st.authURL && { authURL: st.authURL }), device, peers: this.computers(), ...(this.lastError && { error: this.lastError }) };
    }
    return { state: "starting", device, peers: this.computers(), ...(this.lastError && { error: this.lastError }) };
  }

  /**
   * Reconnect, pressed on a computer that is offline or one of its projects: try now instead of waiting for Tailscale
   * or the half minute a computer that didn't answer is left alone. It brings this computer's own link back up if it
   * dropped and asks Tailscale to sign in again if this computer's key expired (the view then carries the page to open).
   */
  async reconnect(id?: string) {
    if (!this.factory) throw new HttpError(503, "devices_unavailable", "This build of Scarlet can’t link computers.");
    if (!this.signedIn()) throw conflict("devices_off", "Sign in to reach your other computers.");
    const rows = id ? [this.row(id)] : this.rows();
    if (rows.some(r => !r || r.removed)) throw notFound("Linked computer");
    for (const r of rows) this.unreachable.delete(r!.node);
    await this.start();
    await this.refresh();
    if (this.last.state === "NeedsLogin" || this.last.state === "NeedsMachineAuth") {
      try { this.last = await this.net!.login(); this.lastError = ""; }
      catch (e) { this.lastError = (e as Error).message; }
    }
    if (this.last.state === "Running") {
      // Ask each one for its projects now: an answer is what turns it back online, and its list comes with it.
      this.listed = Date.now();
      await this.catalogs().catch(() => {});
    }
    return this.view();
  }

  private async start() {
    if (this.net) return;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      if (!this.factory) throw new HttpError(503, "devices_unavailable", "This build of Scarlet can’t link computers.");
      const port = await this.listen();
      this.net = this.factory({ dir: join(this.ctx.paths.root, "linked-computers"), hostname: netHostname(this.name), token: this.token,
        forward: "127.0.0.1:" + port, log: line => this.ctx.log(line) });
      this.timer = setInterval(() => { void this.refresh(); }, 10_000);
      this.timer.unref();
      this.library.start();
    })().finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.net?.stop();
    this.net = undefined;
    this.last = { state: "NoState", peers: [] };
    for (const socket of this.sockets.keys()) socket.destroy();
    this.server?.close();
    this.server = undefined;
    this.library.stop();
  }

  async signIn() {
    if (!this.factory) throw new HttpError(503, "devices_unavailable", "This build of Scarlet can’t link computers.");
    this.ctx.db.prepare("UPDATE device_link SET signed_in=1").run();
    await this.start();
    try { this.last = await this.net!.login(); this.lastError = ""; }
    catch (e) { this.lastError = (e as Error).message; throw e; }
    return this.view();
  }

  async signOut() {
    try { await this.net?.logout(); } catch (e) { this.ctx.log("[devices] sign-out: " + (e as Error).message); }
    const nextId = randomUUID();
    this.ctx.db.transaction(() => {
      this.ctx.db.prepare("UPDATE device_link SET signed_in=0, id=?").run(nextId);
      // Signing out clears previously linked computers so signing back in on one device doesn't resurface them.
      this.ctx.db.prepare("DELETE FROM device_peers WHERE removed=0").run();
    })();
    this.deviceId = nextId;
    this.stop();
    return this.view();
  }

  /** Forget a computer (one sold or lost). It comes back only once it signs in again, as a new computer. */
  async remove(id: string) {
    const row = this.row(id);
    if (!row) throw notFound("Linked computer");
    try { await (await this.request(id, "/unlink", { method: "POST", signal: AbortSignal.timeout(4000) })).body?.cancel(); }
    catch { /* An offline computer is refused from now on. */ }
    this.forget(row.node);
    return this.view();
  }
  private forget(node: string) {
    this.ctx.db.prepare("UPDATE device_peers SET removed=1 WHERE node=?").run(node);
    for (const [socket, owner] of this.sockets) if (owner === node) socket.destroy();
  }

  /** What Tailscale says now, and a hello to any computer met for the first time. */
  async refresh(): Promise<NetStatus> {
    if (!this.net) return this.last;
    try { this.last = await this.net.status(); this.lastError = ""; }
    catch (e) { this.lastError = (e as Error).message; this.last = { state: "NoState", peers: [] }; return this.last; }
    if (this.last.state !== "Running") return this.last;
    const now = Date.now();
    for (const peer of this.last.peers) {
      if (!peer.online) continue;
      const row = this.rowByNode(peer.id);
      if (row?.removed) continue;
      if (row) this.ctx.db.prepare("UPDATE device_peers SET seen=? WHERE node=?").run(now, peer.id);
      else void this.greet(peer);
    }
    // Each computer's project list, kept current every half minute so it shows while that computer sleeps.
    if (now - this.listed > 30_000) { this.listed = now; void this.catalogs().catch(() => {}); }
    return this.last;
  }

  private greet(peer: NetPeer) {
    const existing = this.greeting.get(peer.id);
    if (existing) return existing;
    const job = (async () => {
      const socket = await this.dial(peer, AbortSignal.timeout(8000));
      const reply = Hello.parse(await readReply(await send(socket, "/hello", jsonRequest({ id: this.id, name: this.name }))));
      this.remember(reply, peer.id);
      this.listed = 0;
    })().catch(e => this.ctx.log(`[devices] hello ${peer.name}: ${(e as Error).message}`)).finally(() => this.greeting.delete(peer.id));
    this.greeting.set(peer.id, job);
    return job;
  }

  private remember(hello: Hello, node: string) {
    if (hello.id === this.id) throw conflict("same_library", "Both computers use the same Scarlet library.");
    const db = this.ctx.db;
    db.transaction(() => {
      // A computer removed here stays out until it signs in again, which gives it a new place in the account.
      if (this.rowByNode(node)?.removed) throw forbidden();
      // Never let a different Tailscale node claim an existing or previously removed peer's device ID.
      const existingById = this.row(hello.id);
      if (existingById && (existingById.node !== node || existingById.removed)) throw forbidden();
      db.prepare("DELETE FROM device_peers WHERE node=? AND id<>?").run(node, hello.id);
      db.prepare(`INSERT INTO device_peers(id,node,name,seen) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, seen=excluded.seen WHERE node=excluded.node AND removed=0`).run(hello.id, node, hello.name, Date.now());
    })();
  }

  private async dial(peer: NetPeer, signal?: AbortSignal) {
    if (!this.net) throw conflict("devices_off", "Sign in to reach your other computers.");
    const ip = peer.ips.find(a => !a.includes(":")) ?? peer.ips[0];
    if (!ip) throw new HttpError(503, "device_offline", "That computer isn’t reachable right now.");
    let socket: Duplex;
    try { socket = await this.net.dial(ip, signal); }
    catch (e) {
      if (!signal?.aborted || (signal.reason as Error)?.name === "TimeoutError") this.unreachable.set(peer.id, Date.now());
      throw new HttpError(503, "device_offline", "That computer isn’t reachable right now.");
    }
    this.unreachable.delete(peer.id);
    this.sockets.set(socket, peer.id);
    socket.once("close", () => this.sockets.delete(socket));
    return socket;
  }

  private async connection(id: string, signal?: AbortSignal) {
    if (!this.signedIn() || !this.net) throw conflict("devices_off", "Sign in to reach your other computers.");
    const row = this.row(id);
    if (!row || row.removed) throw notFound("Linked computer");
    let peer = this.present().get(row.node);
    if (!peer?.online) { await this.refresh(); peer = this.present().get(row.node); }
    if (!peer?.online) throw new HttpError(503, "device_offline", `${row.name} is offline.`);
    return this.dial(peer, signal);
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

  private async catalog(peer: { id: string; name: string; online: boolean }): Promise<DeviceProjects> {
    const cached = () => {
      const row = this.row(peer.id);
      return { id: peer.id, name: peer.name, online: false, projects: JSON.parse(row?.projects || "[]") as DeviceProjects["projects"] };
    };
    if (!peer.online) return cached();
    try {
      const reply = await readReply<{ projects: unknown }>(await this.request(peer.id, "/api/projects", { signal: AbortSignal.timeout(6000) }));
      const projects = z.array(ProjectSummary).parse(reply.projects);
      this.ctx.db.prepare("UPDATE device_peers SET projects=? WHERE id=?").run(JSON.stringify(projects), peer.id);
      return { id: peer.id, name: peer.name, projects, online: true };
    } catch { return cached(); }
  }

  /** The link server on loopback. scarlet-net forwards the editor's other computers here, each request tagged. */
  private async listen(): Promise<number> {
    if (this.server?.listening) return (this.server.address() as AddressInfo).port;
    const server = createServer();
    server.requestTimeout = 6 * 60 * 60 * 1000;
    const caller = (req: IncomingMessage) => {
      const node = String(req.headers["x-scarlet-computer"] ?? "");
      return sameSecret(String(req.headers["x-scarlet-net"] ?? ""), this.token) && node ? node : undefined;
    };
    const listener = getRequestListener(async (req, env) => {
      try {
        const incoming = env.incoming as IncomingMessage;
        const node = caller(incoming);
        if (!node) throw forbidden();
        this.sockets.set(incoming.socket, node);
        incoming.socket.once("close", () => this.sockets.delete(incoming.socket));
        return await this.receive(req, node);
      } catch (error) { return errorResponse(error); }
    });
    server.on("request", listener);
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const node = caller(req);
      const row = node ? this.rowByNode(node) : undefined;
      if (!row || row.removed || !this.signedIn() || req.url !== "/ws") { socket.destroy(); return; }
      this.sockets.set(socket, node!);
      socket.once("close", () => this.sockets.delete(socket));
      bridge(socket, head, httpRequest({ host: "127.0.0.1", port: this.localPort, path: "/ws",
        headers: { ...upgradeHeaders(req), authorization: "Bearer " + accessToken(this.ctx), "x-scarlet-peer": "1" } }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
    this.server = server;
    return (server.address() as AddressInfo).port;
  }

  private async receive(req: Request, node: string) {
    const url = new URL(req.url);
    if (!this.signedIn()) throw forbidden();
    if (url.pathname === "/hello" && req.method === "POST") {
      this.remember(Hello.parse(await smallJson(req)), node);
      void this.refresh();
      return Response.json({ id: this.id, name: this.name } satisfies Hello);
    }
    const row = this.rowByNode(node);
    if (!row || row.removed) throw forbidden();
    const peerId = row.id;
    if (url.pathname === "/unlink" && req.method === "POST") {
      setImmediate(() => this.forget(node));
      return Response.json({ ok: true });
    }
    if (url.pathname === "/move/start" && req.method === "POST") {
      const body = z.object({ projectId: z.string(), destination: DeviceId }).parse(await smallJson(req));
      if (body.destination !== peerId) throw forbidden("Projects can only be moved to the computer requesting the move.");
      return Response.json(this.moves.start(body.projectId, body.destination), { status: 202 });
    }
    if (url.pathname === "/move/status" && req.method === "GET") {
      return Response.json({ moves: this.moves.list().filter(m => m.destination === peerId) });
    }
    if (url.pathname.startsWith("/move/cancel/") && req.method === "POST") {
      return Response.json(this.moves.cancel(DeviceId.parse(url.pathname.split("/").pop()), peerId));
    }
    if (url.pathname.startsWith("/move/")) return this.moves.receive(peerId, url.pathname, req);
    if (url.pathname.startsWith("/handoff/") && req.method === "GET") return this.handoffs.read(peerId, url.pathname.slice(9));
    if (url.pathname === "/export/save" && req.method === "POST") return Response.json(await saveOnDevice(this.ctx, peerId, await smallJson(req)));
    if (url.pathname === "/api/exports" && req.method === "GET") return Response.json({ renders: this.ctx.renders.exports().filter(r => r.export?.deviceId === peerId) });
    if (url.pathname.startsWith("/library/")) return this.library.receive(url.pathname, req);
    if (!workspaceRoute(url.pathname, req.method)) throw forbidden("This belongs to the other computer’s own settings.");
    if (/\/attachments$/.test(url.pathname) && req.method === "POST" && !req.headers.get("content-type")?.startsWith("multipart/form-data")) throw forbidden();
    url.searchParams.delete("token");
    let body: RequestInit["body"] = req.body;
    const headers = forwardHeaders(req.headers);
    if (/\/media\/import$/.test(url.pathname) && req.method === "POST") {
      const input = await readBoundedJson(req, 64 * 1024) as { path?: unknown };
      if (input && typeof input === "object" && input.path !== undefined) {
        throw forbidden("Choose footage on the computer that holds it.");
      }
      body = JSON.stringify(input);
      delete headers["content-length"];
    }
    if (/^\/api\/projects\/[\w-]+\/renders$/.test(url.pathname) && req.method === "POST") {
      const input = await readBoundedJson(req, 256 * 1024) as { export?: { deviceId: string } };
      if (input && typeof input === "object" && input.export && typeof input.export === "object") input.export.deviceId = peerId;
      body = JSON.stringify(input);
      delete headers["content-length"];
    }
    headers.authorization = "Bearer " + accessToken(this.ctx);
    const response = await fetch("http://127.0.0.1:" + this.localPort + url.pathname + url.search, {
      method: req.method, headers, body, duplex: "half", signal: req.signal, redirect: "error",
    } as RequestInit);
    if (response.ok && url.pathname.endsWith("/handoff") && req.method === "POST") return this.handoffs.offer(peerId, await response.json() as HandoffResponse);
    return response;
  }
}
