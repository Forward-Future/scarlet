import { seedSkillList } from "../services/skillSeed.js";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, open, realpath, readdir, readFile, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { Agent, createServer, request as httpRequest, type IncomingMessage, type RequestOptions, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { createGunzip, gunzipSync } from "node:zlib";
import { basename, dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { AgentId, DEFAULT_TASK_MODELS, Render, REVIEW_TASK_ID, ScarletClient, StyleGuideColorLook, TASK_HEADER, TASK_MODELS_MAX, taskModelRevision, UsageResponse, type ComputerKind, type FileSend, type ProjectMove } from "@scarlet/shared";
import { mediaFilePath } from "@scarlet/render";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { WebSocket } from "ws";
import { afterEach, expect, it as vitestIt, onTestFailed, vi } from "vitest";
import { partedIt } from "../../../../test/parts";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import { ensureGraphics, openDb } from "../db.js";
import { HttpError } from "../errors.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { attachWebSocket } from "../ws.js";
import { AppUpdates } from "./appUpdates.js";
import { DeviceLinks, jsonRequest } from "./links.js";
import { digest } from "./files.js";
import type { HeldAnswers } from "./heldAnswers.js";
import { ProjectMoves } from "./moves.js";
import { PACKED_HEADER } from "./transport.js";
import * as fingerprints from "./fileFingerprints.js";
import { fileUpload, FileSends } from "./sends.js";
import { chassisKind, macBatteryIsBuiltIn, onBattery, runsOnBattery } from "./computerKind.js";
import { Hello, HELD_HEADER, PACK_HEADER, readReply, UNPACKED_HEADER } from "./transport.js";
import type { LinkNet, NetFactory, NetOptions, NetStatus } from "./net.js";
import { importLut, listLuts } from "../services/luts.js";
import { importTransitionPack, listTransitionPacks } from "../services/transitions.js";
import { connector } from "../services/connectors.js";
import { outOfDiskError } from "../services/diskSpace.js";
import * as driveAuth from "../services/googleDriveAuth.js";
import * as graphicArchive from "../services/graphicArchive.js";
import { mendSummaries } from "../services/skills.js";
import { claimTask, noHostCanRun } from "../services/taskQueue.js";
import { createTask } from "../services/tasks.js";
import { storeVersion } from "../services/timeline.js";
import { purgeTrash } from "../services/trash.js";
import { pictureReader, type VideoMedia } from "../services/pictureReading.js";
import { editorFirst } from "../services/editorFirst.js";
import { updateSkill } from "../services/skills.js";
import { FFMPEG } from "../render/ffmpeg.js";
import { defaultVideoFolder, listFolderVideos, resolveHomeDir } from "../services/videoFolders.js";
import * as folderScan from "../services/videoFolderScan.js";
import * as copies from "../services/steadyCopy.js";
import { installRows, manifestForPeer, projectRows, snapshot } from "./projectSnapshot.js";

// A library on an external drive has its video folder on another disk, where a file can't be linked or renamed to.
const otherDisk = vi.hoisted(() => ({ videoFolder: false }));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  const videoFolder = (path: unknown) => /[\\/]video-folder[\\/]/.test(String(path));
  const onOneDisk = (move: typeof fs.rename): typeof fs.rename => async (from, to) => {
    if (otherDisk.videoFolder && videoFolder(from) !== videoFolder(to)) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    return move(from, to);
  };
  return { ...fs, link: onOneDisk(fs.link), rename: onOneDisk(fs.rename) };
});

/** A full run spreads this file's tests over linkedDevices.part*.test.ts. */
const it = partedIt(vitestIt);

const clean:Array<()=>Promise<void>>=[];
afterEach(async()=>{vi.restoreAllMocks(); otherDisk.videoFolder = false; for(const f of clean.splice(0).reverse()) await f();});

/**
 * Stands in for the editor's Tailscale account, as scarlet-net sees it (its own Go tests run the real one): computers
 * signed in to one account list and reach each other, and each request reaches the engine tagged with its caller.
 */
class Account {
  computers=new Map<string,Computer>();
  approve=false;
  tailnetEnabled=false;
  /** Whether a computer that starts again, or signs out and in, has the place it had. Tailscale decides that, so linking has to work with both. */
  keepsPlaces=false;
  factory(user:string):NetFactory { return options=>new Computer(this,user,options); }
  byIp(ip:string) { return [...this.computers.values()].find(c=>c.ip===ip); }
}
class Computer implements LinkNet {
  static count=0;
  node:string; ip:string; signedIn=false; asked=false; online=true; stopped=false; route?: "local" | "direct" | "relay"; relay?: string;
  /** Only signing in to the account gives a computer a new one. */
  key?: string;
  startedAt = performance.now();
  approvedNodes = new Set<string>();
  private proxies=new Map<string,Promise<number>>();
  private servers:Server[]=[];
  constructor(private account:Account, readonly user:string, readonly options:NetOptions) {
    const n=++Computer.count, before=account.keepsPlaces?[...account.computers.values()].find(c=>c.options.dir===options.dir):undefined;
    this.node=before?.node??"node"+n; this.ip=before?.ip??"100.64.0."+n;
    if (before) { this.signedIn=before.signedIn; this.key=before.key; }
    account.computers.set(this.node,this);
  }
  async status():Promise<NetStatus> {
    if (this.stopped) throw new Error("stopped");
    if (!this.signedIn) return {state:"NeedsLogin",peers:[],...(this.asked&&{authURL:"https://login.example/a/"+this.node})};
    const peers=[...this.account.computers.values()].filter(c=>c!==this&&(c.user===this.user||this.account.tailnetEnabled)&&c.signedIn&&c.options.hostname.startsWith("scarlet-"))
      .map(c=>({id:c.node,name:c.options.hostname,ips:[c.ip],online:c.online&&!c.stopped,
        approved:c.user===this.user||this.approvedNodes.has(c.node),requiresApproval:c.user!==this.user,...(c.key&&{key:c.key}),...(c.route&&{route:c.route}),...(c.relay&&{relay:c.relay})}));
    for (const id of this.approvedNodes) {
      if (!peers.some(p => p.id === id)) peers.push({ id, name: "Offline computer", ips: [], online: false, approved: true, requiresApproval: true });
    }
    return {state:"Running",tailnetEnabled:this.account.tailnetEnabled,account:this.user+"@example.com",self:{id:this.node,name:this.options.hostname,ips:[this.ip],online:true},peers};
  }
  async login() {
    this.asked=true;
    if (this.account.approve&&!this.signedIn) { this.signedIn=true; this.key="nodekey:"+ ++Computer.count; }
    return this.status();
  }
  async logout() { this.signedIn=false; this.asked=false; return this.status(); }
  async setApproval(node: string, approved: boolean) {
    if (approved) this.approvedNodes.add(node);
    else this.approvedNodes.delete(node);
    return this.status();
  }
  async dial(ip:string, _signal?: AbortSignal, node?: string) {
    const target=this.account.byIp(ip);
    if (target && target.user !== this.user && (!this.account.tailnetEnabled || target.node !== node ||
        !this.approvedNodes.has(target.node) || !target.approvedNodes.has(this.node))) throw new Error("not approved");
    if (!target||!target.signedIn||!target.online||target.stopped||!this.signedIn) throw new Error("unreachable");
    const port=await target.proxy(this.node);
    const socket=connect(port,"127.0.0.1");
    await once(socket,"connect");
    return socket;
  }
  stop() { this.stopped=true; for (const s of this.servers) { s.closeAllConnections(); s.close(); } }
  /** What scarlet-net does for each caller: tag every request with who sent it and the engine's token. */
  proxy(caller:string) {
    let port=this.proxies.get(caller);
    if (port) return port;
    const [host,forward]=this.options.forward.split(":") as [string,string];
    const tag={"x-scarlet-net":this.options.token,"x-scarlet-computer":caller};
    const server=createServer((req,res)=>{
      // As Go's transport does: it asks for gzip when the caller didn't name an encoding, and undoes it before passing the answer on.
      const gzips=!req.headers["accept-encoding"]&&!req.headers.range&&req.method!=="HEAD";
      const up=httpRequest({host,port:+forward,method:req.method,path:req.url,agent:false,headers:{...req.headers,...gzips&&{"accept-encoding":"gzip"},...tag}},r=>{
        const headers={...r.headers};
        if (!gzips||headers["content-encoding"]!=="gzip") { res.writeHead(r.statusCode!,headers);r.pipe(res);return; }
        delete headers["content-encoding"]; delete headers["content-length"];
        res.writeHead(r.statusCode!,headers);r.pipe(createGunzip()).pipe(res);
      });
      up.on("error",()=>res.destroy()); req.pipe(up);
      // As Go's ReverseProxy does: a caller that goes away ends the request it was making.
      res.on("close",()=>{ if (!res.writableFinished) up.destroy(); });
    });
    server.on("upgrade",(req,socket,head)=>{
      const up=connect(+forward,host,()=>{
        const headers={...req.headers,...tag};
        up.write(`${req.method} ${req.url} HTTP/1.1\r\n`+Object.entries(headers).map(([k,v])=>`${k}: ${v}`).join("\r\n")+"\r\n\r\n");
        if (head.length) up.write(head);
        socket.pipe(up).pipe(socket);
      });
      up.on("error",()=>socket.destroy()); socket.on("error",()=>up.destroy());
    });
    this.servers.push(server);
    port=new Promise<number>(resolve=>server.listen(0,"127.0.0.1",()=>resolve((server.address() as AddressInfo).port)));
    this.proxies.set(caller,port);
    return port;
  }
}

async function machine(name:string, account:Account, user="editor", kind: ComputerKind = "desktop") {
  const root=await mkdtemp(join(tmpdir(),"scarlet-linked-"));
  const logs:string[]=[];
  const {app,ctx}=createApp({dataDir:root,log:line=>{logs.push(line);},env:{}});
  const server=serve({hostname:"127.0.0.1",port:0,fetch:app.fetch}) as Server;
  if(!server.listening) await once(server,"listening");
  const port=(server.address() as AddressInfo).port;
  const links=new DeviceLinks(ctx,port,{name,kind,net:account.factory(user)});
  const ws=attachWebSocket(server,ctx,(req,sock,head)=>{void links.websocket(req,sock,head);});
  const baseUrl="http://127.0.0.1:"+port,token=accessToken(ctx);
  const client=new ScarletClient({baseUrl,token});
  clean.push(async()=>{
    for(const socket of ws.clients) socket.terminate();
    ws.close(); server.closeAllConnections(); server.close(); await ctx.close(); await rm(root,{recursive:true,force:true});
  });
  return {ctx,links,client,root,baseUrl,token,logs,remote:(peer:DeviceLinks)=>new ScarletClient({baseUrl:baseUrl+"/api/devices/to/"+peer.id,token})};
}
const linked=async(a:DeviceLinks,b:DeviceLinks)=>vi.waitFor(async()=>{
  await a.refresh(); await b.refresh();
  expect(a.peers().map(p=>p.id)).toContain(b.id);
  expect(b.peers().map(p=>p.id)).toContain(a.id);
},{timeout:5000});
async function paired() {
  const account=new Account(); account.approve=true;
  const studio=await machine("Mac Studio",account,"editor","mac-studio"), laptop=await machine("MacBook Pro",account,"editor","laptop");
  await studio.links.signIn(); await laptop.links.signIn();
  await linked(studio.links,laptop.links);
  return {studio,laptop,account};
}
/** From here the libraries sync only when the test asks, so an edit on each computer comes before either hears of the other's. */
async function syncByHand(...machines:{links:DeviceLinks}[]) {
  for (const {links:{library}} of machines) {
    library.stop();
    // Each edit would still tell the other computer 1.5 s later, and both would sync.
    vi.spyOn(library as unknown as {pokePeers():Promise<void>},"pokePeers").mockResolvedValue();
  }
  // A round may be under way already.
  for (const {links} of machines) await links.library.sync();
}
/** A move that fails is tried again every 15 s. Without that, a test that waits longer still notices a first try that doesn't get there. */
const firstTryOnly=()=>vi.spyOn(ProjectMoves.prototype,"recover").mockResolvedValue();

/** A finished request, with what its model called as the host reports it. */
function asked(ctx: Ctx, projectId: string, ...calls: { text: string; data: Record<string, unknown> }[]) {
  const at = new Date().toISOString();
  ctx.repos.tasks.put({ id: "tsk_asked", projectId, kind: "edit", instruction: "Add our logo", agent: AgentId.options[0], state: "done", createdAt: at,
    createdBy: { type: "human", name: "Editor" }, context: {}, hostId: null, changeIds: [], question: null, summary: null });
  calls.forEach((call, i) => ctx.repos.taskEvents.append({ id: "ev_" + i, taskId: "tsk_asked", at, type: "tool", ...call }));
}

it("keeps quick desktop update check-ins quiet and logs delays and failures", async () => {
  const local = await machine("Desktop", new Account());
  const report = (payload: object) => fetch(local.baseUrl + "/api/devices/app-update", {
    method: "PUT", headers: { Authorization: "Bearer " + local.token, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const logged = () => local.logs.filter(line => line.includes("[http] PUT /api/devices/app-update"));
  const state = { version: "current", release: true };
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (let n = 0; n < 6; n++) {
      expect((await report(state)).ok).toBe(true);
      vi.setSystemTime(Date.now() + 5000);
    }
    expect(logged()).toEqual([]);
    const send = local.links.updates.report.bind(local.links.updates);
    vi.spyOn(local.links.updates, "report").mockImplementationOnce(body => {
      vi.setSystemTime(Date.now() + 1500);
      return send(body);
    });
    expect((await report(state)).ok).toBe(true);
    expect(logged()).toEqual([expect.stringContaining("→ 200 in 1s")]);
    expect((await report({})).status).toBe(400);
    expect(logged().at(-1)).toContain("→ 400");
  } finally { vi.useRealTimers(); }
});

it("refreshes an unchanged catalog quietly but announces a renamed project", async () => {
  const { laptop, studio } = await paired();
  // Periodic library sync has its own notifications. Exercise just the catalog here.
  laptop.links.library.stop();
  studio.links.library.stop();
  const { project } = await studio.client.createProject({ name: "First" });
  await laptop.links.catalogs();
  await laptop.links.refresh();
  const changed = vi.fn();
  laptop.ctx.bus.on("ws", event => { if (event.type === "devices.updated") changed(); });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 1000);
    await laptop.links.catalogs();
    await laptop.links.refresh();
    expect(changed).not.toHaveBeenCalled();
    await studio.client.updateProject(project.id, { name: "Other" });
    await laptop.links.catalogs();
    expect(changed).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("notes when a linked computer was last here once it goes away or this one closes, not while it stays online", async () => {
  const { studio, laptop, account } = await paired();
  const seen = (db: Pick<Ctx["db"], "prepare">) => (db.prepare("SELECT seen FROM device_peers WHERE id=?").get(laptop.links.id) as { seen: number }).seen;
  const [studioNet, laptopNet] = ["studio", "macbook"].map(name => [...account.computers.values()].find(c => c.options.hostname.includes(name))!) as [Computer, Computer];
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const first = seen(studio.ctx.db);
    const stay = async () => { for (let i = 0; i < 6; i++) { vi.setSystemTime(Date.now() + 11_000); await studio.links.refresh(); } return Date.now(); };
    let lastHere = await stay();
    expect(seen(studio.ctx.db)).toBe(first);

    // This computer's own link stops. It shows the other as offline then, and has saved nothing new unless a request
    // to that one failed.
    const stopped = vi.spyOn(studioNet, "status").mockRejectedValue(new Error("scarlet-net stopped"));
    await studio.links.refresh();
    studio.ctx.db.prepare("UPDATE device_peers SET seen=?").run(first);
    expect((await studio.links.view()).peers).toMatchObject([{ online: false, lastSeen: new Date(lastHere).toISOString() }]);
    stopped.mockRestore();
    await vi.waitFor(async () => { await studio.links.refresh(); expect(studio.links.peers()).toMatchObject([{ online: true }]); });
    lastHere = await stay();

    laptopNet.online = false;
    vi.setSystemTime(Date.now() + 11_000);
    expect((await studio.links.view()).peers).toMatchObject([{ online: false, lastSeen: new Date(lastHere).toISOString() }]);
    expect(seen(studio.ctx.db)).toBe(lastHere);

    laptopNet.online = true;
    vi.setSystemTime(Date.now() + 60_000);
    await vi.waitFor(async () => { await studio.links.refresh(); expect(studio.links.peers()).toMatchObject([{ online: true }]); });
    lastHere = await stay();
    await studio.ctx.close();
    studio.ctx.close = async () => {}; // The clean-up closes it too.
    const reopened = openDb(join(studio.root, "scarlet.db"));
    try { expect(seen(reopened)).toBe(lastHere); } finally { reopened.close(); }
  } finally { vi.useRealTimers(); }
});

it("knows when another owner's computer was last here after it has left the network", async () => {
  const { local, other, here, there, change } = await discovered();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  await local.links.refresh();
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (let i = 0; i < 6; i++) { vi.setSystemTime(Date.now() + 11_000); await local.links.refresh(); }
    const lastHere = new Date().toISOString();
    // scarlet-net knows it by its approval alone then, without an address.
    there.signedIn = false;
    for (let i = 0; i < 2; i++) {
      vi.setSystemTime(Date.now() + 11_000);
      expect((await local.links.view()).peers).toMatchObject([{ online: false, lastSeen: lastHere }]);
    }
  } finally { vi.useRealTimers(); }
});

it("stays linked when a full disk can't save when a computer was last seen", async () => {
  const { laptop, studio } = await paired();
  laptop.ctx.db.exec("CREATE TRIGGER full_disk BEFORE UPDATE OF seen ON device_peers BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 11_000);
    expect((await laptop.links.refresh()).state).toBe("Running");
    expect(laptop.links.peers()).toMatchObject([{ id: studio.links.id, online: true }]);
  } finally { vi.useRealTimers(); }
});

it("keeps a computer's request going when another that used the same connection before it is removed", async () => {
  const { studio, laptop, account } = await paired();
  const mini = await machine("Mac mini", account, "editor", "mac-mini");
  await mini.links.signIn();
  await linked(mini.links, studio.links);
  const net = (hostname: string) => [...account.computers.values()].find(c => c.options.hostname === hostname)!;
  const { forward, token } = net("scarlet-mac-studio").options, [host, port] = forward.split(":") as [string, string];
  // scarlet-net keeps its connections to the engine open and gives a free one to whichever computer asks next.
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  clean.push(async () => agent.destroy());
  const from = (hostname: string, { headers, ...options }: RequestOptions) => httpRequest({ host, port: +port, agent, ...options,
    headers: { ...headers, "x-scarlet-net": token, "x-scarlet-computer": net(hostname).node } });
  const ping = from("scarlet-macbook-pro", { path: "/ping" }).end();
  const [pong] = await once(ping, "response") as [IncomingMessage];
  await once(pong.resume(), "end");
  const body = JSON.stringify({ name: "Sent by the mini" });
  const send = from("scarlet-mac-mini", { path: "/api/projects", method: "POST",
    headers: { "content-type": "application/json", "content-length": body.length, expect: "100-continue" } });
  send.flushHeaders();
  await once(send, "continue"); // The engine has the request and waits for its body.
  expect(send.reusedSocket).toBe(true);
  await studio.links.remove(laptop.links.id);
  send.end(body);
  const [reply] = await once(send, "response") as [IncomingMessage];
  expect(reply.statusCode).toBe(201);
});

it("removes a trashed project from the linked catalog even when an earlier read finishes late", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const { project: keep } = await studio.client.createProject({ name: "Keep" });
  const remote = laptop.remote(studio.links);
  await vi.waitFor(async () => expect((await laptop.links.catalogs())[0]!.projects).toHaveLength(2));
  const before = await studio.client.projects();
  const request = laptop.links.request.bind(laptop.links);
  const reads: ((response: Response) => void)[] = [];
  vi.spyOn(laptop.links, "request").mockImplementation((peer, path, ...args) => path === "/api/projects" && reads.length < 2
    ? new Promise<Response>(resolve => { reads.push(resolve); }) : request(peer, path, ...args));
  const pending = laptop.links.catalogs();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  // Ordinary edits must not starve catalog refreshes while work continues.
  await remote.updateProject(keep.id, { name: "Updated" });
  const joined = laptop.links.catalogs();
  expect(reads).toHaveLength(1);
  await remote.deleteProject(project.id);
  const cached = await laptop.links.catalogs({ allowStale: true });
  reads[0]!(Response.json(before));
  expect(cached[0]!.projects).toMatchObject([{ id: keep.id }]);
  expect((await pending)[0]!.projects).toMatchObject([{ id: keep.id }]);
  expect((await joined)[0]!.projects).toMatchObject([{ id: keep.id }]);
  expect((await laptop.links.catalogs({ allowStale: true }))[0]!.projects).toMatchObject([{ id: keep.id }]);

  // The refresh started by Trash can itself be late by the time Undo succeeds.
  const afterTrash = await studio.client.projects();
  await remote.restoreProject(project.id);
  const restored = laptop.links.catalogs();
  reads[1]!(Response.json(afterTrash));
  expect((await restored)[0]!.projects).toHaveLength(2);
});

async function discovered() {
  const account = new Account();
  account.approve = account.tailnetEnabled = true;
  const local = await machine("Studio", account);
  const other = await machine("Laptop", account, "other");
  await local.links.signIn();
  await other.links.signIn();
  const [here, there] = [...account.computers.values()] as [Computer, Computer];
  const editor = editorToken(local.ctx);
  const view = async (token = editor) => (await fetch(local.baseUrl + "/api/devices", {
    headers: { authorization: "Bearer " + token },
  })).json();
  const change = (approved: boolean, token = editor, headers = {}) => fetch(local.baseUrl + "/api/devices/tailnet-peers", {
    method: "PUT", headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
    body: JSON.stringify({ id: there.node, approved }),
  });
  const fromOther = (path: string, body?: unknown) => fetch("http://" + here.options.forward + path, {
    headers: { "x-scarlet-net": here.options.token, "x-scarlet-computer": there.node, "content-type": "application/json" },
    ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
  });
  return { local, other, here, there, change, view, fromOther, account };
}

it("keeps unapproved tailnet discoveries local to Connections and lets only the editor grant access", async () => {
  const { local, other, here, there, change, view, fromOther } = await discovered();
  const dial = vi.spyOn(here, "dial");
  const expected = { id: there.node, name: "scarlet-laptop", online: true, approved: false };
  expect(await view()).toMatchObject({ peers: [], tailnetNodeId: here.node, tailnetPeers: [expected] });
  const workspace = await view(local.token);
  expect(workspace).not.toHaveProperty("tailnetPeers");
  expect(workspace).not.toHaveProperty("tailnetNodeId");
  expect((await change(true, local.token)).status).toBe(403);
  expect((await change(true, undefined, { "x-scarlet-peer": "1" })).status).toBe(403);
  expect((await fromOther("/hello", await other.links.identity())).status).toBe(403);
  expect((await fromOther("/api/projects")).status).toBe(403);
  expect(await local.links.catalogs()).toEqual([]);
  expect(dial).not.toHaveBeenCalled();

  // A grant on just this computer is revocable even though no Scarlet identity was exchanged.
  expect(await (await change(true)).json()).toMatchObject({ peers: [], tailnetPeers: [{ ...expected, approved: true }] });
  expect(dial).toHaveBeenCalledWith(there.ip, expect.anything(), there.node);
  expect(await other.links.catalogs()).toEqual([]);
  there.signedIn = false;
  expect(await view()).toMatchObject({ peers: [], tailnetPeers: [{ id: there.node, online: false, approved: true }] });
  expect(await (await change(false)).json()).toMatchObject({ peers: [], tailnetPeers: [] });
  expect(here.approvedNodes.size).toBe(0);
});

it("revokes a live tailnet peer, closes its sessions and rejects stale catalog and status responses", async () => {
  const { local, other, here, there, change, view, fromOther, account } = await discovered();
  const own = await machine("Backup", account);
  await own.links.signIn();
  await linked(own.links, local.links);
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  const { project } = await other.client.createProject({ name: "Private" });
  const catalog = () => local.links.catalogs({ allowStale: true });
  // Let the initial project list arrive on the same schedule as the peer handshake.
  await vi.waitFor(async () => {
    const group = (await local.links.catalogs()).find(p => p.id === other.links.id);
    expect(group?.projects).toMatchObject([{ id: project.id }]);
  }, { timeout: 5_000 });
  expect((await other.links.request(local.links.id, "/api/devices/tailnet-peers", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: there.node, approved: false }),
  })).status).toBe(403);
  expect((await fetch(local.baseUrl + "/api/devices/peers/" + other.links.id, {
    method: "DELETE", headers: { authorization: "Bearer " + local.token },
  })).status).toBe(403);
  expect(here.approvedNodes.has(there.node)).toBe(true);
  const outgoing = new WebSocket(local.remote(other.links).wsUrl());
  const incoming = new WebSocket(other.remote(local.links).wsUrl());
  await Promise.all([once(outgoing, "open"), once(incoming, "open")]);

  const oldStatus = await here.status();
  let resume!: (status: NetStatus) => void;
  vi.spyOn(here, "status").mockImplementationOnce(() => new Promise<NetStatus>(resolve => { resume = resolve; }));
  const poll = local.links.refresh();
  await vi.waitFor(() => expect(resume).toBeDefined());
  const oldRequest = local.links.request.bind(local.links);
  let finish!: (response: Response) => void;
  const pendingRequest = vi.spyOn(local.links, "request").mockImplementation((id, path, ...args) => id === other.links.id && path === "/api/projects"
    ? new Promise<Response>(resolve => { finish = resolve; }) : oldRequest(id, path, ...args));
  const loading = local.links.catalogs();
  await vi.waitFor(() => expect(finish).toBeDefined());
  expect(await (await change(false)).json()).toMatchObject({ peers: [{ id: own.links.id }], tailnetPeers: [{ approved: false }] });
  resume(oldStatus);
  await poll;
  pendingRequest.mockRestore();
  finish(Response.json(await other.client.projects()));
  expect((await loading).map(p => p.id)).toEqual([own.links.id]);
  await vi.waitFor(() => expect([outgoing.readyState, incoming.readyState]).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]));
  expect((await catalog()).map(p => p.id)).toEqual([own.links.id]);
  expect(local.ctx.db.prepare("SELECT projects FROM device_peers WHERE node=?").get(there.node)).toEqual({ projects: null });
  await expect(local.links.request(other.links.id, "/api/projects")).rejects.toMatchObject({ status: 404 });
  expect((await fromOther("/api/projects")).status).toBe(403);
  expect((await fromOther("/hello", await other.links.identity())).status).toBe(403);
  expect(await view()).toMatchObject({ peers: [{ id: own.links.id }] });
});

it("supports reapproval by stable node ID and purges an offline peer when its grant is lost", async () => {
  const { local, other, here, there, change, view, fromOther } = await discovered();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  await view();
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  there.signedIn = false;
  expect(await view()).toMatchObject({ peers: [{ online: false }], tailnetPeers: [{ id: there.node, approved: true, online: false }] });
  expect(await (await change(false)).json()).toMatchObject({ peers: [], tailnetPeers: [] });
  there.signedIn = true;
  expect(await view()).toMatchObject({ peers: [], tailnetPeers: [{ id: there.node, approved: false }] });
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);

  // A missing approval from a restarted helper cannot expose saved projects or keep existing sessions alive.
  const status = await here.status();
  vi.spyOn(here, "status").mockResolvedValue({ ...status, peers: status.peers.map(p => ({ ...p, approved: undefined })) });
  expect(await view()).toMatchObject({ peers: [], tailnetPeers: [{ approved: false }] });
  expect(await local.links.catalogs({ allowStale: true })).toEqual([]);
  expect((await fromOther("/api/projects")).status).toBe(403);
});

it("says it knows an approved computer while its own link is down and can't list it, since signing out would forget it", async () => {
  const { local, other, here, change, view } = await discovered();
  const linkIs = async (state: string) => {
    const status = vi.spyOn(here, "status").mockResolvedValue({ state, peers: [] });
    const seen = await view();
    status.mockRestore();
    return seen;
  };
  // A first sign-in: there is nothing to forget.
  expect(await linkIs("NeedsLogin")).toMatchObject({ state: "signingIn", peers: [] });
  expect(await linkIs("NeedsLogin")).not.toHaveProperty("unlistedPeers");
  await view();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  expect(await linkIs("Starting")).toMatchObject({ state: "starting", peers: [], unlistedPeers: true });
  expect(await linkIs("NeedsLogin")).toMatchObject({ state: "signingIn", peers: [], unlistedPeers: true });
  const back = await view();
  expect(back).toMatchObject({ state: "on", peers: [{ id: other.links.id }] });
  expect(back).not.toHaveProperty("unlistedPeers");
});

it("goes on waiting for an approved computer's files while its own link comes back up, and stops once that computer isn't approved", async () => {
  const { local, other, here, change } = await discovered();
  await local.links.refresh();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  const { project } = await local.client.createProject({ name: "Interview" });
  const { ctx: { db }, links } = local, id = crypto.randomUUID();
  // Files it is sending here, one this computer asked it for, and part of one this computer sent there and has to have it delete.
  vi.spyOn(other.links.sends, "goingTo").mockReturnValue([{ id, sent: 1, total: 100 }]);
  links.arrivals.announced(other.links.id, { id, projectId: project.id, total: 100, imports: [] });
  db.prepare("INSERT INTO linked_video_requests(source,id,job) VALUES(?,?,?)").run(other.links.id, id, JSON.stringify({ id, projectId: project.id, destination: links.id, state: "waiting" }));
  db.prepare("INSERT INTO linked_send_discards(id,peer) VALUES(?,?)").run(id, other.links.id);
  const waiting = async () => {
    links.arrivals.checkNow();
    links.sends.recover();
    await links.videoRequests.list();
    return ["files_on_the_way", "linked_video_requests", "linked_send_discards"].filter(table => db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(id));
  };

  // As after a restart, or when the network helper stops for a moment: who is approved can't be read.
  const starting = vi.spyOn(here, "status").mockResolvedValue({ state: "Starting", peers: [] });
  await links.refresh();
  expect(links.peers()).toEqual([]);
  expect(await waiting()).toEqual(["files_on_the_way", "linked_video_requests", "linked_send_discards"]);
  starting.mockRestore();
  await linked(links, other.links);
  expect((await change(false)).ok).toBe(true);
  expect(db.prepare("SELECT id FROM files_on_the_way").all()).toEqual([]);
  expect(await waiting()).toEqual([]);
});

const drivePath = "/api/connectors/google-drive";
const studioDrive = { configured: true, connected: true, connecting: false, allowLinked: true, account: "studio-private@example.com" };
function driveRequest(base: string, token: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return fetch(base + drivePath + path, {
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
    ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
  });
}

it("blocks workspace tokens and spoofed peer headers from Connectors locally and through the editor proxy", async () => {
  const { studio, laptop } = await paired();
  const status = vi.spyOn(connector("google-drive"), "status").mockReturnValue(studioDrive);
  const proxy = laptop.baseUrl + "/api/devices/to/" + studio.links.id;
  const forged = { "x-scarlet-peer": "1", "x-scarlet-connector-peer": "1" };
  for (const [base, token] of [[studio.baseUrl, studio.token], [proxy, laptop.token]] as const) {
    expect((await driveRequest(base, token, "/status")).status).toBe(403);
    expect((await driveRequest(base, token, "/search", {}, forged)).status).toBe(403);
    expect((await driveRequest(base, token, "/projects/prj_test/imports", undefined, forged)).status).toBe(403);
  }
  expect((await driveRequest(studio.baseUrl, editorToken(studio.ctx), "/status", undefined, forged)).status).toBe(403);
  expect((await fetch(proxy + drivePath + "/status?token=" + editorToken(laptop.ctx))).status).toBe(403);
  expect(status).not.toHaveBeenCalled();
});

it("keeps Connectors private from another account even after both computers approve project access", async () => {
  const { local, other, here, change, view, fromOther } = await discovered();
  const status = vi.spyOn(connector("google-drive"), "status").mockReturnValue(studioDrive);
  expect((await fromOther(drivePath + "/status")).status).toBe(403);
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  await view();
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  const proxy = other.baseUrl + "/api/devices/to/" + local.links.id;
  const editor = editorToken(other.ctx);
  expect((await fromOther("/api/projects")).ok).toBe(true);
  expect((await driveRequest(proxy, editor, "/status")).status).toBe(403);
  expect((await driveRequest(proxy, editor, "/search", {})).status).toBe(403);
  expect((await fromOther(drivePath + "/projects/prj_test/imports")).status).toBe(403);
  expect(status).not.toHaveBeenCalled();
});

it("packs a project's large answers for a Scarlet that can read them, and sends an older one plain JSON", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.update(project.id, { name: "One long interview ".repeat(600) });
  const path = "/api/projects/" + project.id;
  const [there, here] = [...account.computers.values()] as [Computer, Computer];
  // What crosses the network, as each Scarlet asks for it.
  const port = await there.proxy(here.node);
  const wire = (headers: Record<string, string>) => new Promise<{ headers: IncomingMessage["headers"]; body: Buffer }>((resolve, reject) => {
    httpRequest({ host: "127.0.0.1", port, path, headers, agent: false }, async res => {
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk as Buffer);
      resolve({ headers: res.headers, body: Buffer.concat(chunks) });
    }).on("error", reject).end();
  });
  const older = await wire({}), newer = await wire({ [PACK_HEADER]: "gzip" });
  expect(older.headers[UNPACKED_HEADER]).toBeUndefined();
  expect(JSON.parse(older.body.toString()).project.id).toBe(project.id);
  expect(newer.body.length).toBeLessThan(older.body.length / 3);
  expect(gunzipSync(newer.body).equals(older.body)).toBe(true);
  // The window gets what it always got, with nothing of the link's own on it.
  const seen = await fetch(`${laptop.baseUrl}/api/devices/to/${studio.links.id}${path}`, { headers: { authorization: "Bearer " + laptop.token } });
  expect(await seen.text()).toBe(older.body.toString());
  expect(seen.headers.get("content-length")).toBe(String(older.body.length));
  expect(seen.headers.has(UNPACKED_HEADER)).toBe(false);
});

it("doesn't send a project again that hasn't changed after the connection drops, and forgets it with the computer", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const note = "One long interview ".repeat(600);
  studio.ctx.repos.projects.update(project.id, { name: note });
  const [there] = [...account.computers.values()] as [Computer];
  const asked: unknown[] = [];
  (there as unknown as { servers: Server[] }).servers[0]!.prependListener("request", (req: IncomingMessage) => {
    if (req.url === "/api/projects/" + project.id) asked.push(!!req.headers[HELD_HEADER]);
  });
  const read = async () => {
    const answer = await fetch(`${laptop.baseUrl}/api/devices/to/${studio.links.id}/api/projects/${project.id}`, { headers: { authorization: "Bearer " + laptop.token } });
    return (await answer.json() as { project: { name: string } }).project?.name;
  };
  expect(await read()).toBe(note);
  there.online = false;
  await laptop.links.refresh();
  there.online = true;
  await vi.waitFor(async () => { await laptop.links.reconnect(studio.links.id); expect(await read()).toBe(note); }, { timeout: 5000 });
  studio.ctx.repos.projects.update(project.id, { name: note + "changed" });
  expect(await read()).toBe(note + "changed");
  expect(asked[0]).toBe(false);
  expect(asked.slice(1).every(Boolean)).toBe(true);
  const { held } = laptop.links as unknown as { held: HeldAnswers };
  expect(held.for(there.node).get("/api/projects/" + project.id)).toBeDefined();
  await laptop.links.remove(studio.links.id);
  expect(held.for(there.node).get("/api/projects/" + project.id)).toBeUndefined();
});

it("lets a same-account editor import from Drive directly on the Studio only after opt-in, without exposing account controls", async () => {
  const { studio, laptop } = await paired();
  const remote = laptop.remote(studio.links);
  const { project } = await remote.createProject({ name: "Drive interview" });
  const proxy = laptop.baseUrl + "/api/devices/to/" + studio.links.id;
  const editor = editorToken(laptop.ctx);
  const drive = connector("google-drive");
  const status = vi.spyOn(drive, "status").mockReturnValue({ ...studioDrive, allowLinked: false });
  const credential = vi.spyOn(driveAuth, "googleDriveToken").mockResolvedValue("studio-access");
  const imports = `/projects/${project.id}/imports`;
  const bytes = execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "color=blue:size=320x180:d=1",
    "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
  const sha256Checksum = createHash("sha256").update(bytes).digest("hex");
  const file = { id: "drive-123", name: "Camera.mp4", size: bytes.length, resourceKey: "0-k" };
  const meta = { ...file, size: String(file.size), mimeType: "video/mp4", capabilities: { canDownload: true }, sha256Checksum };
  const importId = crypto.randomUUID();
  const selection = { files: [{ ...file, importId }] };
  const originalFetch = globalThis.fetch;
  const googleRequests: string[] = [];
  // Keep both engines and the link real. Only the final hop to Google returns fixture bytes.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "www.googleapis.com") return originalFetch(input, init);
    googleRequests.push(url.pathname + (url.searchParams.get("alt") === "media" ? "?alt=media" : ""));
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer studio-access");
    if (url.pathname.endsWith("/files")) return Response.json({ files: [meta] });
    expect(new Headers(init?.headers).get("X-Goog-Drive-Resource-Keys")).toBe(file.id + "/" + file.resourceKey);
    return url.searchParams.get("alt") === "media" ? new Response(bytes) : Response.json(meta);
  });

  expect(await (await driveRequest(proxy, editor, "/status")).json()).toEqual({
    configured: false, connected: false, connecting: false, allowLinked: false,
  });
  expect((await driveRequest(proxy, editor, "/search", {})).status).toBe(403);
  expect((await driveRequest(proxy, editor, imports, selection)).status).toBe(403);
  expect(credential).not.toHaveBeenCalled();

  status.mockReturnValue(studioDrive);
  expect(await (await driveRequest(proxy, editor, "/status")).json()).toEqual({
    configured: true, connected: true, connecting: false, allowLinked: true,
  });
  const controls = [
    vi.spyOn(drive, "connect").mockResolvedValue({ authUrl: "https://example.test" }),
    vi.spyOn(drive, "cancel").mockReturnValue(studioDrive),
    vi.spyOn(drive, "disconnect").mockReturnValue(studioDrive),
    vi.spyOn(drive, "setLinked").mockReturnValue(studioDrive),
  ];
  for (const path of ["/connect", "/cancel", "/disconnect", "/linked"]) {
    expect((await driveRequest(proxy, editor, path, { allow: false })).status).toBe(403);
  }
  for (const control of controls) expect(control).not.toHaveBeenCalled();
  expect(await (await driveRequest(proxy, editor, "/search", { query: "Camera" })).json()).toEqual({ files: [file] });
  expect((await driveRequest(proxy, editor, imports, selection)).status).toBe(202);
  await vi.waitFor(() => {
    expect(studio.ctx.repos.projects.importedMedia(project.id, importId)).toMatchObject({
      name: file.name, kind: "video", width: 320, height: 180, hash: sha256Checksum,
    });
  }, { timeout: 6_000 });
  const clip = studio.ctx.repos.projects.importedMedia(project.id, importId)!;
  expect(await readFile(join(studio.ctx.paths.media(project.id), clip.path))).toEqual(bytes);
  expect(await (await driveRequest(proxy, editor, imports)).json()).toEqual([]);
  expect(googleRequests).toEqual(["/drive/v3/files", "/drive/v3/files/drive-123", "/drive/v3/files/drive-123?alt=media"]);
  expect(credential.mock.calls.map(([ctx]) => ctx === studio.ctx)).toEqual([true, true, true]);
  expect(laptop.ctx.repos.projects.importedMedia(project.id, importId)).toBeFalsy();
  expect(laptop.links.sends.list()).toEqual([]);
});

it("keeps linked footage paths here while sharing the project, edits and original bytes", async () => {
  const { studio, laptop } = await paired();
  const remote = laptop.remote(studio.links);
  const { project } = await studio.client.createProject({ name: "Footage" });
  const path = join(studio.root, "original.mov");
  await writeFile(path, "sample footage");
  const media = studio.ctx.repos.projects.putMedia(project.id, { id: "med_camera", name: "Camera.mov", path, kind: "video", storage: "linked" }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, media.id, [{ start: 0, end: 1 }]), { parent: null });
  const remoteExport = await (await fetch(remote.otioUrl(project.id, version))).json();
  expect(JSON.stringify(remoteExport)).toContain('"target_url":"original.mov"');
  expect(await (await fetch(studio.client.otioUrl(project.id, version))).text()).toContain("file://");
  const replies = [
    remoteExport,
    await remote.project(project.id), await remote.projectInfo(project.id), await remote.workspace(project.id),
    await remote.updateProject(project.id, { name: "Updated" }),
    await (await laptop.links.request(studio.links.id, `/api/projects/${project.id}/media`)).json(),
  ];
  for (const reply of replies) {
    expect(JSON.stringify(reply)).toContain(media.id);
    expect(JSON.stringify(reply)).not.toContain(studio.root);
  }
  expect((await studio.client.project(project.id)).project.media[0]?.path).toBe(path);
  for (const route of ["/api/tasks/tsk_local/prompt", `/api/projects/${project.id}/tasks/tsk_local/prompt`]) {
    expect((await laptop.links.request(studio.links.id, route)).status).toBe(403);
  }
  const playback = await fetch(remote.mediaFileUrl(media.id));
  expect(await playback.text()).toBe("sample footage");
});

it("handles an earlier move before startup resumes requests and leaves subsequent local work alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-older-move-"));
  const open = () => createApp({ dataDir: root, env: {}, log: () => {} }).ctx;
  let ctx = open();
  clean.push(async () => { await ctx.close(); await rm(root, { recursive: true, force: true }); });
  const projectId = "prj_earlier";
  ctx.db.exec("CREATE TABLE linked_incoming (target TEXT, state TEXT); INSERT INTO linked_incoming VALUES ('prj_earlier','done')");
  ctx.repos.projects.insert({ ...createProject("Earlier move"), id: projectId });
  const request = () => createTask(ctx, { projectId, kind: "edit", agent: "claude", instruction: "Finish",
    createdBy: { type: "human", name: "Editor" }, state: "done", wordsRead: true });
  const imported = request();
  ctx.repos.tasks.put({ ...imported, continueWhenReady: true, needsTranscripts: ["med_earlier"] });
  ctx.repos.transcripts.put({ id: "trs_earlier", projectId, mediaId: "med_earlier", segments: [] });
  await ctx.close();
  ctx = open();
  expect(ctx.repos.tasks.get(imported.id)?.context.fromLinkedComputer).toBe(true);
  expect(ctx.repos.tasks.get(imported.id)?.continueWhenReady).toBeUndefined();
  expect(ctx.repos.tasks.get(imported.id)?.retryTaskId).toBeUndefined();
  const local = request();
  ctx.repos.tasks.put({ ...local, continueWhenReady: true, needsTranscripts: ["med_earlier"] });
  await ctx.close();
  ctx = open();
  expect(ctx.repos.tasks.get(local.id)?.context.fromLinkedComputer).toBeFalsy();
  expect(ctx.repos.tasks.get(local.id)?.retryTaskId).toBeTruthy();
});

it("deletes only the confirmed project copy across the link and keeps linked originals on disk", async () => {
  const { laptop, studio } = await paired();
  const remote = laptop.remote(studio.links);
  const { project } = await remote.createProject({ name: "Studio interview" });
  const { ctx } = studio;
  ctx.paths.ensureProject(project.id);
  const dir = ctx.paths.media(project.id);
  const outside = join(studio.root, "original.mov");
  await writeFile(outside, "original");
  await writeFile(join(dir, "med_camera.mov"), "video");
  ctx.repos.projects.putMedia(project.id, { id: "med_camera", name: "Camera.mov", path: "med_camera.mov", kind: "video" }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "med_link", name: "Original.mov", path: outside, kind: "video", storage: "linked" }, "ready");
  ctx.repos.transcripts.put({ id: "trs_camera", projectId: project.id, mediaId: "med_camera", segments: [] });
  const remove = (id: string, name: string, storage: string) =>
    fetch(`${laptop.baseUrl}/api/devices/to/${studio.links.id}/api/projects/${project.id}/library-videos/${id}`, {
      method: "DELETE", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" },
      body: JSON.stringify({ name, storage }),
    });

  const listing = await remote.libraryMedia();
  expect(listing.projects[0]!.files).toHaveLength(2);
  expect(listing.projects[0]!.files.every(f => !f.file)).toBe(true);
  expect((await remove("med_camera", "Camera.mov", "linked")).status).toBe(409);
  expect(await readFile(join(dir, "med_camera.mov"), "utf8")).toBe("video");
  const deleted = await remove("med_camera", "Camera.mov", "library");
  expect([deleted.status, await deleted.json()]).toEqual([200, {}]);
  expect(await readdir(dir)).toEqual([]);
  expect(ctx.repos.transcripts.get("trs_camera")).toBeNull();
  expect((await remote.libraryMedia()).projects[0]!.files.map(f => f.id)).toEqual(["med_link"]);
  expect((await remove("med_link", "Original.mov", "linked")).status).toBe(200);
  expect(await readFile(outside, "utf8")).toBe("original");
  expect((await remote.libraryMedia()).projects[0]!.files).toEqual([]);
});

it("lists videos on a linked computer without leaking paths and adds them to a new project across the link", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const remote = laptop.remote(studio.links);
  const { project: sourceProject } = await remote.createProject({ name: "Studio shoot" });
  studio.ctx.paths.ensureProject(sourceProject.id);
  const sourceFile = join(studio.ctx.paths.media(sourceProject.id), "med_clip.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=320x180:d=1", "-c:v", "libx264", "-y", sourceFile]);
  studio.ctx.repos.projects.putMedia(sourceProject.id, {
    id: "med_clip", name: "Interview A-cam.mp4", path: "med_clip.mp4", kind: "video", duration: 1, hash: "hash-a",
  }, "ready");

  const listing = await remote.libraryMedia();
  const item = listing.projects.find(p => p.id === sourceProject.id)?.files[0];
  expect(item).toMatchObject({ id: "med_clip", name: "Interview A-cam.mp4", kind: "video", hash: "hash-a" });
  expect(item?.file).toBeUndefined();

  // Passing a raw filesystem path over the link stays forbidden on the receiving computer.
  const rawPath = await laptop.links.request(studio.links.id, `/api/projects/${sourceProject.id}/media/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: sourceFile }),
  });
  expect(rawPath.status).toBe(403);

  // Adding the remote video by mediaId into a brand new project on studio succeeds without sending any file bytes or paths.
  const { project: targetProject } = await remote.createProject({ name: "Recut" });
  const { media } = await remote.importMedia(targetProject.id, { mediaId: "med_clip", importId: crypto.randomUUID() });
  expect(media).toMatchObject({ name: "Interview A-cam.mp4", kind: "video", width: 320, height: 180 });
  expect(media.id).not.toBe("med_clip");
  expect(media.storage).toBeUndefined();
  expect((await remote.media(targetProject.id)).media.map(m => m.id)).toEqual([media.id]);
});

function deviceRequest(local: { baseUrl: string; token: string }, path: string, method = "GET", body?: unknown) {
  return fetch(local.baseUrl + "/api/devices" + path, {
    method,
    headers: { authorization: "Bearer " + local.token, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

it("browses one shared level at a time and copies only the chosen video over the link", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const { project } = await laptop.client.createProject({ name: "Selected takes" });
  const remote = laptop.remote(studio.links);
  const folder = await realpath(await mkdtemp(join(tmpdir(), "takes-")));
  clean.push(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, "Interview"));
  await writeFile(join(folder, "Notes.txt"), "private");
  await mkdir(join(folder, ".hidden"));
  if (process.platform !== "win32") await symlink(studio.root, join(folder, "Link"));
  const original = join(folder, "Interview", "Selected.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=size=160x90:d=1", "-c:v", "libx264", "-y", original]);
  const bytes = await readFile(original);
  await writeFile(join(folder, "Interview", "Other.mp4"), bytes);
  // Whole-computer browsing is on by default for same-account computers; only the local editor can change it.
  expect((await remote.libraryMedia("root")).directories?.some(d => d.name === "Home")).toBe(true);
  const editor = new ScarletClient({ baseUrl: studio.baseUrl, token: editorToken(studio.ctx) });
  await expect(studio.client.updateSettings({ videoBrowsing: "off" })).rejects.toThrow();
  await editor.updateSettings({ videoBrowsing: "folders", remoteVideoFolders: [folder] });
  const roots = await remote.libraryMedia("root");
  expect(JSON.stringify(roots)).not.toContain(folder);
  const shared = roots.directories!.find(d => d.name.startsWith("takes-"))!;
  const listing = await remote.libraryMedia(shared.id);
  expect(listing.directories?.map(d => d.name)).toEqual(["Interview"]);
  expect(listing.folderVideos).toEqual([]);
  const videos = await remote.libraryMedia(listing.directories![0]!.id);
  const selected = videos.folderVideos!.find(v => v.name === "Selected.mp4")!;
  expect((await fetch(remote.folderVideoFrameUrl(selected.id, 320, 0))).status).toBe(200);
  const result = await deviceRequest(laptop, "/receive", "POST", { source: studio.links.id, projectId: project.id,
    videos: [{ source: "folder", id: selected.id, importId: crypto.randomUUID() }] });
  expect(result.status).toBe(202);
  await vi.waitFor(() => expect(laptop.ctx.repos.projects.listMedia(project.id).map(m => m.name)).toEqual(["Selected.mp4"]), { timeout: 10000 });
  expect(await readFile(original)).toEqual(bytes);
  await editor.updateSettings({ remoteVideoFolders: [] });
  await expect(remote.libraryMedia(shared.id)).rejects.toThrow();
  await expect(remote.checkFolderVideo(selected.id)).rejects.toThrow();
  await editor.updateSettings({ videoBrowsing: "computer" });
  expect((await remote.libraryMedia("root")).directories?.some(d => d.name === "Home")).toBe(true);
  await editor.updateSettings({ videoBrowsing: "off" });
  await expect(remote.libraryMedia("root")).rejects.toThrow();
  await expect(remote.checkFolderVideo(selected.id)).rejects.toThrow();
});

it.each([false, true])("keeps sending the other videos when a queued folder recording disappears (partial refresh %s)", async refresh => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const folder = defaultVideoFolder(studio.ctx);
  await mkdir(folder, { recursive: true });
  const keep = join(folder, "Keep.mp4");
  const gone = join(folder, "Gone.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=size=160x90:d=1", "-c:v", "libx264", "-y", keep]);
  await writeFile(gone, await readFile(keep));
  const { folderVideos } = await laptop.remote(studio.links).libraryMedia();
  const videos = ["Gone.mp4", "Keep.mp4"].map(name => ({
    source: "folder", id: folderVideos!.find(v => v.name === name)!.id, importId: crypto.randomUUID(),
  }));
  // The batch is accepted at this point, but neither file has been opened for sending.
  const request = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation(async (id, path, ...args) => {
    if (path === "/files-on-the-way") {
      await rm(gone, { force: true });
      if (refresh) {
        // The refreshed list loses the queued ID. A timeout elsewhere in the scan
        // must not turn the absent video into an endless connection retry.
        const scan = folderScan.scanVideoFolder;
        vi.spyOn(folderScan, "scanVideoFolder").mockImplementation((root, library, signal, onError) => {
          onError?.({ code: "ETIMEDOUT" });
          return scan(root, library, signal, onError);
        });
        await laptop.remote(studio.links).libraryMedia();
      }
    }
    return request(id, path, ...args);
  });
  const result = await deviceRequest(laptop, "/receive", "POST", { source: studio.links.id, projectId: project.id, videos });
  expect(result.status).toBe(202);
  await vi.waitFor(() => expect(studio.links.sends.list(laptop.links.id)).toMatchObject([{
    state: "failed", items: [{ name: "Gone.mp4", state: "failed" }, { name: "Keep.mp4", state: "done" }],
  }]), { timeout: 10_000 });
  expect(laptop.ctx.repos.projects.listMedia(project.id).map(m => m.name)).toEqual(["Keep.mp4"]);
});

it("receives selected project and folder videos on this computer with their original names and bytes, once per import", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const { project: shoot } = await studio.client.createProject({ name: "Shoot" });
  const { project } = await laptop.client.createProject({ name: "Recut" });
  studio.ctx.paths.ensureProject(shoot.id);
  const folder = join(studio.root, "Shared recordings");
  await mkdir(folder, { recursive: true });
  await studio.client.updateSettings({ remoteVideoFolders: [folder] });
  const camera = join(studio.ctx.paths.media(shoot.id), "med_camera.mp4");
  const screen = join(folder, "Screen.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=180x320:d=1", "-c:v", "libx264", "-y", camera]);
  await ffmpeg(["-f", "lavfi", "-i", "color=red:size=320x180:d=1", "-c:v", "libx264", "-y", screen]);
  studio.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_camera", name: "Interview A-cam.mp4", path: "med_camera.mp4", kind: "video",
  }, "ready");

  const listing = await laptop.remote(studio.links).libraryMedia();
  expect(listing.canSendVideos).toBe(true);
  const videos = [
    { source: "project", id: listing.projects[0]!.files[0]!.id, importId: crypto.randomUUID() },
    { source: "folder", id: listing.folderVideos![0]!.id, importId: crypto.randomUUID() },
  ];
  const request = () => deviceRequest(laptop, "/receive", "POST", { source: studio.links.id, projectId: project.id, videos });
  const started = await request();
  expect([started.status, await started.json()]).toEqual([202, { ok: true }]);
  await vi.waitFor(() => expect(studio.links.sends.list()).toEqual([]), { timeout: 20_000 });
  // The landscape video wins over the portrait recording that got here first.
  await vi.waitFor(() => expect(laptop.ctx.repos.projects.header(project.id)?.settings).toMatchObject({
    width: 320, height: 180, aspect: "16:9",
  }), { timeout: 6_000 });
  for (const [index, path] of [camera, screen].entries()) {
    const clip = laptop.ctx.repos.projects.importedMedia(project.id, videos[index]!.importId);
    const original = await readFile(path);
    expect(clip).toMatchObject({
      name: index === 0 ? "Interview A-cam.mp4" : "Screen.mp4", kind: "video",
      hash: createHash("sha256").update(original).digest("hex"),
    });
    const local = await fetch(laptop.client.mediaFileUrl(clip!.id));
    expect(Buffer.from(await local.arrayBuffer())).toEqual(original);
  }

  // A lost response may cause New project to repeat the request after both videos have already arrived.
  expect((await request()).status).toBe(202);
  await vi.waitFor(() => expect(studio.links.sends.list()).toEqual([]), { timeout: 10_000 });
  expect((await laptop.client.media(project.id)).media).toHaveLength(2);
  expect((await studio.client.media(shoot.id)).media.map(m => m.id)).toEqual(["med_camera"]);

  // Turning off a shared folder revokes even a selection made while the folder was still enabled.
  await studio.client.updateSettings({ remoteVideoFolders: [] });
  const revoked = await deviceRequest(laptop, "/receive", "POST", {
    source: studio.links.id, projectId: project.id, videos: [{ ...videos[1], importId: crypto.randomUUID() }],
  });
  expect(revoked.status).toBe(404);
  expect(studio.links.sends.list()).toEqual([]);
});

it("drops a pending video transfer from an in-flight progress check when approval is revoked", async () => {
  const { local, other, here, change, fromOther } = await discovered();
  await local.links.refresh();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  const { project } = await local.client.createProject({ name: "Recut" });
  const { project: shoot } = await other.client.createProject({ name: "Shoot" });
  const path = join(other.root, "original.mp4");
  await writeFile(path, "footage");
  other.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_pending", name: "Pending.mp4", path, kind: "video", storage: "linked",
  }, "ready");
  // Hold the transfer at its first request until the editor revokes access.
  const receive = vi.spyOn(local.links.incomingSends, "receive").mockImplementation(async () => new Response(null, { status: 503 }));
  const body = { source: other.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_pending", importId: crypto.randomUUID() }] };
  expect((await deviceRequest(local, "/receive", "POST", body)).status).toBe(202);
  await vi.waitFor(() => expect(receive).toHaveBeenCalled());
  expect(await local.links.videoRequests.list()).toMatchObject([{ source: other.links.id, name: "Pending.mp4" }]);
  const request = local.links.request.bind(local.links);
  let fail!: () => void;
  vi.spyOn(local.links, "request").mockImplementation((id, path, ...args) => path === "/videos/sends"
    ? new Promise<Response>((_, reject) => { fail = () => reject(new Error("Disconnected")); }) : request(id, path, ...args));
  const progress = deviceRequest(local, "/sends");
  await vi.waitFor(() => expect(fail).toBeDefined());
  expect((await change(false)).ok).toBe(true);
  fail();
  expect(await (await progress).json()).toEqual({ sends: [] });
  expect((await deviceRequest(local, "/receive", "POST", body)).status).toBe(404);
  expect((await fromOther("/videos/sends")).status).toBe(403);
  expect((await local.client.media(project.id)).media).toEqual([]);
});

it("keeps incoming video progress and controls scoped to the computer that requested the videos", async () => {
  const { laptop, studio, account } = await paired();
  const other = await machine("Office", account);
  await other.links.signIn();
  await linked(other.links, studio.links);
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const { project: shoot } = await studio.client.createProject({ name: "Shoot" });
  const path = join(studio.root, "original.mp4");
  await writeFile(path, "footage");
  studio.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_original", name: "Recording.mp4", path, kind: "video", storage: "linked",
  }, "ready");
  // Keep the transfer pending deterministically, even on a fast loopback connection.
  const receive = laptop.links.incomingSends.receive.bind(laptop.links.incomingSends);
  vi.spyOn(laptop.links.incomingSends, "receive").mockImplementation((peer, url, req) =>
    url.pathname.endsWith("/open") ? Promise.resolve(new Response(null, { status: 503 })) : receive(peer, url, req));
  const body = {
    source: studio.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_original", importId: crypto.randomUUID() }],
  };
  const progress = async () => (await (await deviceRequest(laptop, "/sends")).json() as { sends: FileSend[] }).sends;
  expect((await deviceRequest(laptop, "/receive", "POST", body)).status).toBe(202);
  expect((await deviceRequest(laptop, "/receive", "POST", body)).status).toBe(202);
  const sends = await progress();
  expect(sends).toMatchObject([{
    source: studio.links.id, destination: laptop.links.id, projectId: project.id, name: "Recording.mp4", files: 1,
  }]);
  expect(JSON.stringify(sends)).not.toContain(studio.root);
  const id = sends[0]!.id;
  expect(await (await other.links.request(studio.links.id, "/videos/sends")).json()).toEqual({ sends: [] });
  expect((await other.links.request(studio.links.id, "/videos/sends/" + id, { method: "DELETE" })).status).toBe(404);
  const control = "/receive/" + studio.links.id + "/" + id;
  expect((await deviceRequest(laptop, control, "PUT", { paused: true })).status).toBe(200);
  expect(await progress()).toMatchObject([{ id, state: "paused" }]);
  expect((await deviceRequest(laptop, control, "PUT", { paused: false })).status).toBe(200);
  expect((await progress())[0]?.state).not.toBe("paused");
  expect((await deviceRequest(laptop, control, "DELETE")).status).toBe(200);
  expect(await progress()).toEqual([]);
  expect(studio.links.sends.list()).toEqual([]);
  expect((await laptop.client.media(project.id)).media).toEqual([]);
});

it("explains how to update a linked computer that can list videos but cannot send them", async () => {
  const { laptop, studio } = await paired();
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const request = laptop.links.request.bind(laptop.links);
  vi.spyOn(laptop.links, "request").mockImplementation((id, path, ...args) => path === "/videos/send"
    ? Promise.resolve(new Response(null, { status: 403 }))
    : request(id, path, ...args));
  const response = await deviceRequest(laptop, "/receive", "POST", {
    source: studio.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_camera", importId: crypto.randomUUID() }],
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "update_required", message: expect.stringContaining("Update Scarlet") } });
  expect(await (await deviceRequest(laptop, "/sends")).json()).toEqual({ sends: [] });
});

it("rejects remote paths, third-party destinations and videos no longer available to the linked picker", async () => {
  const { laptop, studio } = await paired();
  const { project } = await laptop.client.createProject({ name: "Local" });
  const { project: shoot } = await studio.client.createProject({ name: "Shoot" });
  const path = join(studio.root, "private.mp4");
  await writeFile(path, "private");
  for (const id of ["audio", "generated", "failed", "camera"]) {
    studio.ctx.repos.projects.putMedia(shoot.id, {
      id, name: "Recording.mp4", path, kind: id === "audio" ? "audio" : "video", storage: "linked",
      ...(id === "generated" && { provenance: { by: "scarlet" as const } }),
    }, id === "failed" ? "failed" : "ready");
  }
  const video = { id: "camera", source: "project", importId: crypto.randomUUID() };
  const ask = (body: unknown) => laptop.links.request(studio.links.id, "/videos/send", jsonRequest(body));
  const body = { projectId: project.id, videos: [video] };
  expect((await ask({ ...body, destination: crypto.randomUUID() })).status).toBe(400);
  expect((await ask({ ...body, videos: [{ ...video, path }] })).status).toBe(400);
  expect((await studio.links.request(laptop.links.id, "/api/devices/receive", jsonRequest({ ...body, source: studio.links.id }))).status).toBe(403);
  const taskRequest = await fetch(laptop.baseUrl + "/api/devices/receive", {
    method: "POST", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json", [TASK_HEADER]: "tsk_edit" },
    body: JSON.stringify({ ...body, source: studio.links.id }),
  });
  expect(taskRequest.status).toBe(403);
  expect((await deviceRequest(laptop, "/receive", "POST", { ...body, projectId: "missing", source: studio.links.id })).status).toBe(404);
  for (const id of ["audio", "generated", "failed", "missing"]) {
    const rejected = await ask({ ...body, videos: [video, { ...video, id, importId: crypto.randomUUID() }] });
    expect(rejected.status).toBe(404);
    expect(await rejected.text()).not.toContain(studio.root);
  }
  await studio.client.deleteProject(shoot.id);
  expect((await ask(body)).status).toBe(404);
  expect(studio.links.sends.list()).toEqual([]);
});

it("lets a linked computer pull videos directly from a third same-account computer, with progress and controls", async () => {
  const { laptop, studio, account } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const spark = await machine("Spark", account, "editor", "server");
  await spark.links.signIn();
  await linked(laptop.links, spark.links);
  await linked(studio.links, spark.links);

  const { project } = await studio.client.createProject({ name: "Remote cut" });
  const { project: shoot } = await spark.client.createProject({ name: "Spark shoot" });
  const path = join(spark.root, "camera.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=green:size=160x90:d=1", "-c:v", "libx264", "-y", path]);
  spark.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_spark", name: "SparkCam.mp4", path, kind: "video", storage: "linked",
  }, "ready");

  // Reject invalid same-device requests, fourth-hop destination chaining, and unknown peers.
  const importId = crypto.randomUUID();
  const videos = [{ source: "project" as const, id: "med_spark", importId }];
  expect((await deviceRequest(laptop, "/receive", "POST", { source: studio.links.id, destination: studio.links.id, projectId: project.id, videos })).status).toBe(400);
  expect((await deviceRequest(laptop, "/receive", "POST", { source: laptop.links.id, destination: studio.links.id, projectId: project.id, videos })).status).toBe(400);
  expect((await laptop.links.request(studio.links.id, "/videos/receive", jsonRequest({
    source: spark.links.id, destination: spark.links.id, projectId: project.id, videos,
  }))).status).toBe(400);

  // Older destination computer returning 403 maps to an update prompt.
  const rawRequest = laptop.links.request.bind(laptop.links);
  const older = vi.spyOn(laptop.links, "request").mockImplementation((id, p, ...args) =>
    id === studio.links.id && p === "/videos/receive"
      ? Promise.resolve(new Response(null, { status: 403 }))
      : rawRequest(id, p, ...args));
  const upgrade = await deviceRequest(laptop, "/receive", "POST", { source: spark.links.id, destination: studio.links.id, projectId: project.id, videos });
  expect(upgrade.status).toBe(409);
  expect(await upgrade.json()).toMatchObject({ error: { code: "update_required", message: expect.stringContaining("Mac Studio") } });
  older.mockRestore();

  // Hold the upload open briefly so laptop can observe, pause, resume and cancel the third-party transfer.
  const receive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let hold = true;
  vi.spyOn(studio.links.incomingSends, "receive").mockImplementation((peer, url, req) =>
    hold && url.pathname.endsWith("/open") ? Promise.resolve(new Response(null, { status: 503 })) : receive(peer, url, req));
  const body = { source: spark.links.id, destination: studio.links.id, projectId: project.id, videos };
  const progress = async () => (await (await deviceRequest(laptop, "/sends")).json() as { sends: FileSend[] }).sends;

  expect((await deviceRequest(laptop, "/receive", "POST", body)).status).toBe(202);
  // Retrying with the same importId is idempotent.
  expect((await deviceRequest(laptop, "/receive", "POST", body)).status).toBe(202);
  const sends = await progress();
  expect(sends).toMatchObject([{
    source: spark.links.id, destination: studio.links.id, remote: true, projectId: project.id, name: "SparkCam.mp4", files: 1,
  }]);
  // The controlling laptop never owns the send itself.
  expect(laptop.links.sends.list()).toEqual([]);
  const id = sends[0]!.id;
  const control = `/receive/${spark.links.id}/${id}?destination=${studio.links.id}`;
  expect((await deviceRequest(laptop, control, "PUT", { paused: true })).status).toBe(200);
  expect(await progress()).toMatchObject([{ id, state: "paused" }]);
  expect((await deviceRequest(laptop, control, "PUT", { paused: false })).status).toBe(200);
  expect((await progress())[0]?.state).not.toBe("paused");
  expect((await deviceRequest(laptop, control, "DELETE")).status).toBe(200);
  expect(await progress()).toEqual([]);
  expect(spark.links.sends.list()).toEqual([]);

  // Release the hold and verify the video transfers directly from Spark to Studio.
  hold = false;
  const deliver = { source: spark.links.id, destination: studio.links.id, projectId: project.id,
    videos: [{ source: "project" as const, id: "med_spark", importId: crypto.randomUUID() }] };
  expect((await deviceRequest(laptop, "/receive", "POST", deliver)).status).toBe(202);
  await vi.waitFor(async () => {
    expect((await studio.client.media(project.id)).media.map(m => m.name)).toEqual(["SparkCam.mp4"]);
  }, { timeout: 10_000 });
  await vi.waitFor(async () => expect(await progress()).toEqual([]), { timeout: 5_000 });

  // Cross-owner tailnet peer cannot trigger or be targeted by a third-party pull.
  account.tailnetEnabled = true;
  const guest = await machine("Guest", account, "other");
  await guest.links.signIn();
  const studioNode = (await studio.links.view()).tailnetNodeId!;
  const guestNode = (await guest.links.view()).tailnetNodeId!;
  await studio.links.setApproval(guestNode, true);
  await guest.links.setApproval(studioNode, true);
  await linked(studio.links, guest.links);
  const laptopNode = (await laptop.links.view()).tailnetNodeId!;
  await laptop.links.setApproval(guestNode, true);
  await guest.links.setApproval(laptopNode, true);
  await linked(laptop.links, guest.links);
  expect((await guest.links.request(studio.links.id, "/videos/receive", jsonRequest({
    source: spark.links.id, projectId: project.id, videos: [{ source: "project", id: "med_spark", importId: crypto.randomUUID() }],
  }))).status).toBe(403);
  // Default whole-computer folder browsing also stays restricted to computers on the same account.
  const guestListing = await guest.remote(studio.links).libraryMedia();
  expect(guestListing.canBrowseFolders).toBeFalsy();
  await expect(guest.remote(studio.links).libraryMedia("root")).rejects.toThrow();
  expect((await guest.links.request(studio.links.id, "/api/storage/folder-videos/bv_00000000000000000000000000000000/check")).status).toBe(403);
  expect((await guest.links.request(studio.links.id, "/videos/send", jsonRequest({
    projectId: project.id, videos: [{ source: "folder", id: "bv_00000000000000000000000000000000", importId: crypto.randomUUID() }],
  }))).status).toBe(403);
  const crossSource = await deviceRequest(laptop, "/receive", "POST", {
    source: guest.links.id, destination: studio.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_spark", importId: crypto.randomUUID() }],
  });
  expect(crossSource.status).toBe(403);

  // Unknown source on destination surfaces a clear message.
  const ghost = await machine("Ghost", account, "editor");
  await ghost.links.signIn();
  await linked(laptop.links, ghost.links);
  const ghostNode = (await ghost.links.view()).tailnetNodeId!;
  account.computers.get(ghostNode)!.stop();
  account.computers.delete(ghostNode);
  await vi.waitFor(async () => expect((await studio.links.refresh()).peers.some(p => p.id === ghostNode)).toBe(false));
  studio.ctx.db.prepare("DELETE FROM device_peers WHERE id=?").run(ghost.links.id);
  const missing = await deviceRequest(laptop, "/receive", "POST", {
    source: ghost.links.id, destination: studio.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_spark", importId: crypto.randomUUID() }],
  });
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: { code: "device_missing", message: expect.stringContaining("Mac Studio isn’t connected to Ghost") } });
});

it("saves transferred videos into the peer's default video folder and lets another computer pick and import them after the original project is deleted", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const remote = laptop.remote(studio.links);
  const localClip = join(laptop.root, "Transferred_Clip.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=purple:size=320x180:d=1", "-c:v", "libx264", "-y", localClip]);

  // Send a video from laptop to a remote project on studio (same proxy upload route used by New project / Media).
  const { project: firstProject } = await remote.createProject({ name: "Initial Transfer" });
  const uploadRes = await fetch(`${laptop.baseUrl}/api/devices/to/${studio.links.id}/api/projects/${firstProject.id}/media/import`, {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ path: localClip, name: "Transferred_Clip.mp4" }),
  });
  expect(uploadRes.status).toBe(201);

  // Even after the initial project is trashed, the transferred video remains available in studio's default Scarlet folder.
  await remote.deleteProject(firstProject.id);
  const listing = await remote.libraryMedia();
  expect(listing.projects).toEqual([]);
  const transferred = listing.folderVideos?.find(v => v.name === "Transferred_Clip.mp4");
  expect(transferred).toMatchObject({ name: "Transferred_Clip.mp4", folderName: "Scarlet", isDefaultFolder: true });
  expect(JSON.stringify(listing)).not.toContain(studio.root);

  // A linked picker checks the original before it creates another project.
  expect(listing.canCheckFolderVideos).toBe(true);
  expect(await remote.checkFolderVideo(transferred!.id)).toEqual({ ready: true });
  // Thumbnail frame and folderVideoId import both work cleanly across the peer link.
  const thumbRes = await fetch(remote.folderVideoFrameUrl(transferred!.id, 120));
  expect(thumbRes.status).toBe(200);
  expect(thumbRes.headers.get("content-type")).toBe("image/jpeg");

  const { project: secondProject } = await remote.createProject({ name: "Follow-up Cut" });
  const { media } = await remote.importMedia(secondProject.id, { folderVideoId: transferred!.id, importId: crypto.randomUUID() });
  expect(media).toMatchObject({ name: "Transferred_Clip.mp4", kind: "video", width: 320, height: 180 });

  // Local folder settings endpoint is blocked across the peer link and /api/settings strips local folder paths.
  const blocked = await laptop.links.request(studio.links.id, "/api/settings/video-folders");
  expect(blocked.status).toBe(403);
  const remoteSettings = await remote.settings();
  expect(remoteSettings.settings.remoteVideoFolders).toEqual([]);
});

it.skipIf(process.platform === "win32")("stops asking Windows about its battery at a quit, however long the answer takes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-battery-")), { platform, env: { PATH } } = process, quit = new AbortController();
  clean.push(async () => {
    Object.defineProperty(process, "platform", { value: platform });
    process.env.PATH = PATH;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "powershell.exe"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  process.env.PATH = `${dir}:${PATH}`;
  Object.defineProperty(process, "platform", { value: "win32" });
  const asked = onBattery(quit.signal), began = performance.now();
  quit.abort();
  expect(await asked).toBe(false);
  // Left alone, it waits the whole five seconds a question is given.
  expect(performance.now() - began).toBeLessThan(3000);
}, 20_000);

it("reads Windows and Linux enclosure types and still links peers that omit or add a hardware type", () => {
  expect(["12\r\n10\r\n", "31", "7", "13", "23", "2"].map(chassisKind)).toEqual(["laptop", "laptop", "desktop", "all-in-one", "server", undefined]);
  expect(macBatteryIsBuiltIn('+-o AppleSmartBattery\n  "built-in" = Yes\n')).toBe(true);
  expect(macBatteryIsBuiltIn('+-o AppleSmartBattery\n  "built-in" = No\n')).toBe(false);
  expect(macBatteryIsBuiltIn("")).toBe(false);
  expect(runsOnBattery("darwin", "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t84%; discharging; 5:12 remaining present: true\n")).toBe(true);
  expect(runsOnBattery("darwin", "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t84%; charging; 1:02 remaining present: true\n")).toBe(false);
  expect(runsOnBattery("darwin", "Now drawing from 'AC Power'\n")).toBe(false);
  // Windows: 1 is a battery that discharges, 2 one that has power. A computer without one prints nothing.
  expect(runsOnBattery("win32", "1\r\n")).toBe(true);
  expect(runsOnBattery("win32", "2\r\n")).toBe(false);
  // It can say 4 or 5 for one that is low or nearly empty, and 8 or 9 while such a one charges.
  expect(["4", "5", "8", "9"].map(status => runsOnBattery("win32", `${status}\r\n`))).toEqual([true, true, false, false]);
  expect(runsOnBattery("win32", "")).toBe(false);
  expect(runsOnBattery("linux", "Discharging\n")).toBe(true);
  expect(runsOnBattery("linux", "Not charging\n")).toBe(false);
  const legacy = { id: "11111111-1111-4111-8111-111111111111", name: "Cut room" };
  expect(Hello.parse(legacy)).toEqual(legacy);
  expect(Hello.parse({ ...legacy, kind: "future-hardware" })).toEqual(legacy);
});

it("links computers signed in to one account, edits live, lists projects while offline, and removes a computer",async()=>{
  // How long each step took, printed only if the test fails (Windows CI runs it many times slower than a Mac).
  const t0=Date.now(), marks:string[]=[], mark=(step:string)=>marks.push(`${Date.now()-t0} ms  ${step}`);
  onTestFailed(()=>{console.log("linked computers steps:\n"+marks.join("\n"));});
  const account=new Account();
  const studio=await machine("Mac Studio",account), laptop=await machine("MacBook Pro",account), stranger=await machine("Neighbour",account,"someone-else");
  mark("machines up");
  expect(await studio.links.view()).toMatchObject({state:"off",device:{name:"Mac Studio"},peers:[]});
  expect(await studio.links.signIn()).toMatchObject({state:"signingIn",authURL:expect.stringContaining("/a/")});
  account.approve=true;
  for (const c of account.computers.values()) if (c.asked) c.signedIn=true;
  expect(await studio.links.view()).toMatchObject({state:"on",account:"editor@example.com",peers:[]});
  mark("studio signed in");
  await laptop.links.signIn(); await stranger.links.signIn();
  await linked(studio.links,laptop.links);
  mark("linked");
  // Someone else's computer, though signed in, is never listed or let in.
  expect((await laptop.links.view()).peers.map(p=>p.name)).toEqual(["Mac Studio"]);
  expect(studio.links.peers().map(p=>p.name)).toEqual(["MacBook Pro"]);
  // A request that didn't come through the account, or that names itself, is refused.
  const link=[...account.computers.values()].find(c=>c.options.hostname==="scarlet-mac-studio")!;
  const refused=await fetch("http://"+link.options.forward+"/api/projects",{headers:{"x-scarlet-computer":"node2","x-scarlet-net":"guess"}});
  expect(refused.status).toBe(403);
  mark("refused a forged caller");
  const remote=laptop.remote(studio.links);
  const {project}=await remote.createProject({name:"Studio interview"});
  mark("created a project remotely");
  const socket=new WebSocket(remote.wsUrl());
  await once(socket,"open");
  const updated= new Promise<void>((resolve,reject)=>{
    socket.on("error",reject);
    socket.on("message",data=>{const event=JSON.parse(data.toString());if(event.type==="project.updated" && event.project?.name==="Revised cut") resolve();});
  });
  const subscribed=once(socket,"message",{signal:AbortSignal.timeout(30000)}); socket.send(JSON.stringify({type:"subscribe",projectId:project.id})); await subscribed;
  await remote.updateProject(project.id,{name:"Revised cut"}); await vi.waitFor(()=>updated,{timeout:30000}); socket.close();
  mark("live edit and event arrived");
  expect((await studio.client.projects()).projects[0]?.name).toBe("Revised cut");
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:true,projects:[{id:project.id}]});
  mark("listed projects");
  // Asleep: still listed, with its projects as they were.
  link.online=false;
  await laptop.links.refresh();
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:false,projects:[{id:project.id}]});
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",online:false,projects:1}]);
  await expect(remote.projects()).rejects.toThrow();
  mark("offline listing");
  // Gone without Tailscale noticing yet (a lid just closed): offline as soon as it doesn't answer.
  link.online=true; await laptop.links.refresh();
  const answer=Computer.prototype.proxy; link.proxy=()=>Promise.reject(new Error("asleep"));
  await expect(remote.projects()).rejects.toThrow();
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",online:false}]);
  link.proxy=answer;
  (laptop.links as unknown as {unreachable:Map<string,number>}).unreachable.clear();
  await laptop.links.refresh();
  mark("unreachable shown offline");
  await laptop.links.remove(studio.links.id);
  await expect(remote.projects()).rejects.toThrow();
  expect((await laptop.links.view()).peers).toEqual([]);
  expect((await studio.links.view()).peers).toEqual([]);
  mark("removed");
  // Signing out leaves nothing reachable.
  await studio.links.signOut();
  expect(await studio.links.view()).toMatchObject({state:"off"});
  mark("signed out");
});

it("offers Sign in again when signing in to Tailscale fails before it opens a page", async () => {
  const account = new Account();
  const { links } = await machine("Mac Studio", account);
  const noPage = new HttpError(502, "tailscale", "Tailscale didn't offer a sign-in page. Check the internet connection and try again.");
  const login = vi.spyOn(Computer.prototype, "login").mockRejectedValueOnce(noPage);
  await expect(links.signIn()).rejects.toBe(noPage);
  // Nothing opened, so there is nothing to finish in the browser.
  expect(await links.view()).toMatchObject({ state: "off", peers: [] });
  expect([...account.computers.values()].map(c => c.stopped)).toEqual([true]);
  expect(await links.signIn()).toMatchObject({ state: "signingIn", authURL: expect.stringContaining("/a/") });
  // One already under way isn't given up because asking for its page again failed.
  login.mockRejectedValueOnce(noPage);
  await expect(links.signIn()).rejects.toBe(noPage);
  expect(await links.view()).toMatchObject({ state: "signingIn", authURL: expect.stringContaining("/a/") });
});

it("keeps a computer and its projects listed, offline, when it drops out of the account or this computer's link goes down, and reconnects",async()=>{
  const {studio,laptop,account}=await paired();
  const {project}=await studio.client.createProject({name:"Studio interview"});
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:true,projects:[{id:project.id}]});
  const nets=[...account.computers.values()];
  const studioNet=nets.find(c=>c.options.hostname==="scarlet-mac-studio")!, laptopNet=nets.find(c=>c.options.hostname==="scarlet-macbook-pro")!;
  // Tailscale stops listing it (its key expired, or it left the account for a while): offline, never gone.
  studioNet.signedIn=false;
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",kind:"mac-studio",online:false,projects:1}]);
  expect(await laptop.links.catalogs()).toMatchObject([{kind:"mac-studio",online:false,projects:[{id:project.id}]}]);
  // This computer's own link goes down: the computers it knows stay listed, offline.
  const status=laptopNet.status.bind(laptopNet);
  laptopNet.status=()=>Promise.reject(new Error("link down"));
  expect(await laptop.links.view()).toMatchObject({state:"starting",peers:[{name:"Mac Studio",online:false,projects:1}]});
  expect(await laptop.links.catalogs()).toMatchObject([{online:false,projects:[{id:project.id}]}]);
  laptopNet.status=status;
  studioNet.signedIn=true;
  // Didn't answer a moment ago: left alone for half a minute, unless Reconnect is pressed.
  const answer=Computer.prototype.proxy; studioNet.proxy=()=>Promise.reject(new Error("asleep"));
  await expect(laptop.remote(studio.links).projects()).rejects.toThrow();
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",online:false}]);
  studioNet.proxy=answer;
  await studio.client.updateProject(project.id,{name:"Revised cut"});
  expect((await laptop.links.reconnect(studio.links.id)).peers).toMatchObject([{name:"Mac Studio",online:true,projects:1}]);
  expect(await laptop.links.catalogs()).toMatchObject([{online:true,projects:[{name:"Revised cut"}]}]);
  await expect(laptop.links.reconnect("33333333-3333-4333-8333-333333333333")).rejects.toThrow();
  // Removed is the one way out of the list, short of signing out.
  await laptop.links.remove(studio.links.id);
  expect((await laptop.links.view()).peers).toEqual([]);
});

it("lists a computer no longer once that one removed it while it was off, and stops waiting for its files", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  await laptop.client.createProject({ name: "Laptop interview" });
  await vi.waitFor(async () => expect(await studio.links.catalogs()).toMatchObject([{ online: true, projects: [{ name: "Laptop interview" }] }]), { timeout: 5_000 });
  const id = crypto.randomUUID(), { db } = studio.ctx;
  vi.spyOn(laptop.links.sends, "goingTo").mockReturnValue([{ id, sent: 1, total: 100 }]);
  studio.links.arrivals.announced(laptop.links.id, { id, projectId: project.id, total: 100, imports: [] });
  const [studioNet, laptopNet] = ["scarlet-mac-studio", "scarlet-macbook-pro"].map(name => [...account.computers.values()].find(c => c.options.hostname === name)!) as [Computer, Computer];

  // The studio is off, so nothing tells it.
  studioNet.online = false;
  const dial = vi.spyOn(studioNet, "dial").mockRejectedValue(new Error("off"));
  studio.links["dropPeerConnections"](laptopNet.node);
  laptop.links["dropPeerConnections"](studioNet.node);
  await laptop.links.remove(studio.links.id);
  expect(studio.links.peers()).toMatchObject([{ id: laptop.links.id }]);
  expect(db.prepare("SELECT id FROM files_on_the_way").all()).toEqual([{ id }]);

  studioNet.online = true;
  dial.mockRestore();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await vi.waitFor(async () => {
      vi.setSystemTime(Date.now() + 20_000);
      await studio.links.refresh();
      expect(studio.links.peers()).toEqual([]);
    }, { timeout: 5_000, interval: 200 });
  } finally { vi.useRealTimers(); }
  expect(await studio.links.catalogs()).toEqual([]);
  expect(db.prepare("SELECT id FROM files_on_the_way").all()).toEqual([]);
  // Its way back is the one Remove names.
  await studio.links.signOut();
  await studio.links.signIn();
  await linked(studio.links, laptop.links);
});

it.each(["a new place", "the place it had"])("links a removed computer again once it has signed out and in, and not before (Tailscale gives it %s)", async place => {
  const { studio, laptop, account } = await paired();
  account.keepsPlaces = place === "the place it had";
  const [studioNet, laptopNet] = ["scarlet-mac-studio", "scarlet-macbook-pro"].map(name => [...account.computers.values()].find(c => c.options.hostname === name)!) as [Computer, Computer];
  await studio.links.remove(laptop.links.id);
  // Its Scarlet calling itself another one isn't signing in.
  const hello = await fetch("http://" + studioNet.options.forward + "/hello", { method: "POST",
    headers: { "x-scarlet-net": studioNet.options.token, "x-scarlet-computer": laptopNet.node, "content-type": "application/json" },
    body: JSON.stringify({ ...await laptop.links.identity(), id: crypto.randomUUID() }) });
  expect(hello.status).toBe(403);
  for (let i = 0; i < 3; i++) {
    await laptop.links.refresh();
    await studio.links.refresh();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  expect([studio.links.peers(), laptop.links.peers()]).toEqual([[], []]);
  await laptop.links.signOut();
  await laptop.links.signIn();
  await linked(laptop.links, studio.links);

  // The same when it had signed out before it was removed.
  await laptop.links.signOut();
  await studio.links.remove(studio.links.peers()[0]!.id);
  await laptop.links.signIn();
  await linked(laptop.links, studio.links);
});

it("links two computers that each removed the other again once both have signed out and in", async () => {
  const { studio, laptop, account } = await paired();
  account.keepsPlaces = true;
  await studio.links.remove(laptop.links.id);
  // As an earlier version left them: a computer that was removed marked the other one the same way, and no key was kept.
  for (const { ctx, links } of [laptop, studio]) {
    ctx.db.prepare("UPDATE device_peers SET removed=1, node_key=NULL").run();
    await links.refresh();
  }
  for (const { links } of [laptop, studio]) {
    await links.signOut();
    await links.signIn();
  }
  await linked(laptop.links, studio.links);
});

it("says when this build can't link computers",async()=>{
  const {ctx}=createApp({dataDir:await mkdtemp(join(tmpdir(),"scarlet-linked-")),log:()=>{},env:{}});
  clean.push(()=>ctx.close());
  const links=new DeviceLinks(ctx,1,{name:"Mac Studio",net:null});
  expect(await links.view()).toMatchObject({state:"unavailable"});
  await expect(links.signIn()).rejects.toThrow();
  expect(links.keepAwake()).toBe(false);
});

it("transfers processed handoff WAVs and removes the temporary copies from both computers", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Linked soundtrack" });
  const ctx = studio.ctx;
  ctx.paths.ensureProject(project.id);
  const source = join(ctx.paths.media(project.id), "dialogue.wav");
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=d=1", source]);
  ctx.repos.projects.putMedia(project.id, {
    id: "voice", name: "dialogue.wav", kind: "audio", path: "dialogue.wav", duration: 1, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "voice", [{ start: 0, end: 1 }]), { parent: null });
  const handoff = await laptop.remote(studio.links).handoff(project.id, version, join(laptop.root, "Transfer"), true);
  expect(handoff.processedAudio).toBe(true);
  const waves = handoff.files.filter(file => file.path.startsWith("Processed audio/"));
  expect(waves).toHaveLength(2);
  for (const file of waves) {
    if (!("source" in file)) throw new Error("Missing WAV");
    const data = await readFile(file.source);
    expect(data.length).toBe(file.size);
    expect(data.toString("ascii", 8, 12)).toBe("WAVE");
  }
  expect(await readdir(join(ctx.paths.tmp, "linked-handoffs"))).toEqual([]);
  expect(await readdir(join(laptop.ctx.paths.tmp, "linked-handoffs"))).toEqual([handoff.staging]);
  await laptop.client.delete("/devices/handoffs/" + handoff.staging);
  expect(await readdir(join(laptop.ctx.paths.tmp, "linked-handoffs"))).toEqual([]);
});

it("discards the local download if cancelled while releasing processed audio on the other computer", async () => {
  const local = await machine("Desktop", new Account());
  const stop = new AbortController();
  const staging = crypto.randomUUID();
  const request = vi.spyOn(local.links, "request").mockImplementationOnce(async () => {
    stop.abort();
    return new Response(null, { status: 204 });
  });
  await expect(local.links.handoffs.stage(local.links, "peer", { staging, files: [], mediaBytes: 0 }, stop.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledWith("peer", "/handoff/" + staging, expect.objectContaining({ method: "DELETE" }), expect.anything());
  expect(await readdir(join(local.ctx.paths.tmp, "linked-handoffs"))).toEqual([]);
});

it("stops a processed handoff when the editor cancels the HTTP request and removes unfinished WAVs", async () => {
  const studio = await machine("Desktop", new Account());
  const { project } = await studio.client.createProject({ name: "Interrupted soundtrack" });
  const { ctx } = studio;
  ctx.paths.ensureProject(project.id);
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=d=1", join(ctx.paths.media(project.id), "voice.wav")]);
  ctx.repos.projects.putMedia(project.id,
    { id: "voice", name: "voice.wav", kind: "audio", path: "voice.wav", duration: 1, hasAudio: true }, "ready");
  const { version } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "voice", [{ start: 0, end: 1 }]), { parent: null });
  const controller = new AbortController();
  const render = await import("@scarlet/render");
  let stopped = false;
  vi.spyOn(render, "renderProgramAudio").mockImplementationOnce(async (_project, _timeline, _cache, { signal, wavDirectory }) => {
    await writeFile(join(wavDirectory!, "unfinished.wav"), "incomplete");
    controller.abort();
    await once(signal!, "abort", { signal: AbortSignal.timeout(5000) });
    stopped = true;
    throw signal!.reason;
  });
  await expect(studio.client.handoff(project.id, version, join(studio.root, "Transfer"), true, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(async () => {
    expect(stopped).toBe(true);
    expect(await readdir(join(ctx.paths.tmp, "linked-handoffs"))).toEqual([]);
  }, { timeout: 5000 });
});

it("refuses a linked timeline folder when the project computer quietly ignores the request for WAV files", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Old engine" });
  vi.spyOn(studio.links.handoffs, "offer").mockImplementation(async () => Response.json({ files: [], mediaBytes: 0 }));
  await expect(laptop.remote(studio.links).handoff(project.id, "head", join(laptop.root, "Transfer"), true))
    .rejects.toMatchObject({ status: 409, code: "handoff_update_needed" });
});

it("promotes a playback request on a linked computer without opening a second render", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 8, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]), { parent: null });
  let finish!: () => void, background: (() => boolean) | undefined;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const draw = vi.spyOn(studio.ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _range, _cache, out) => {
    background = editorFirst.current();
    await ready;
    await writeFile(out, "shared picture");
  });
  const url = laptop.baseUrl + "/api/devices/to/" + studio.links.id + "/api/projects/" + project.id + "/renders";
  const post = (suffix: string, body: object) => fetch(url + suffix, {
    method: "POST", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const ticket = crypto.randomUUID();
  const reading = post("?wait=1&priority=standby&ticket=" + ticket, { kind: "playback", quality: "preview", version, range: { start: 0, end: 4 } });
  try {
    await vi.waitFor(() => expect(background?.()).toBe(true), { timeout: 20_000 });
    expect((await post("/priority", { ticket, priority: "playback", revision: 1 })).status).toBe(204);
    expect(background?.()).toBe(false);
    finish();
    expect(await (await reading).text()).toBe("shared picture");
    expect(draw).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    draw.mockRestore();
  }
});

it("starts a section from another computer as it renders", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 8, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]), { parent: null });
  studio.ctx.repos.settings.update({ render: { engine: "scarlet", hwaccel: "auto" } });
  vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
  let finish!: () => void;
  const rendered = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(studio.ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _range, _cache, out, opts) => {
    opts.onPlaybackChunk?.(Buffer.from("first"));
    await rendered;
    await writeFile(out, "first and the rest");
  });
  try {
    const response = await fetch(laptop.baseUrl + "/api/devices/to/" + studio.links.id + "/api/projects/" + project.id + "/renders?wait=1&progressive=1", {
      method: "POST", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" },
      body: JSON.stringify({ kind: "playback", quality: "preview", version, range: { start: 0, end: 4 } }),
    });
    // The player waits for the whole section, and asks for no shorter ones, unless the reply says it needn't.
    expect(response.headers.get("X-Scarlet-Progressive")).toBe("1");
    expect(response.headers.get("X-Scarlet-Playback-Windows")).toBe("1");
    const reader = response.body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("first");
    finish();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe(" and the rest");
  } finally {
    finish();
    vi.unstubAllEnvs();
  }
});

it.each([false, true])("stops a section on another computer once its player leaves (already arriving: %s)", async arriving => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 8, hasAudio: true }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]), { parent: null });
  studio.ctx.repos.settings.update({ render: { hwaccel: "auto" } });
  let working: AbortSignal | undefined;
  vi.spyOn(studio.ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _range, _cache, _out, opts) => {
    if (arriving) opts.onPlaybackChunk?.(Buffer.from("first"));
    working = opts.signal;
    await once(working!, "abort");
    working!.throwIfAborted();
  });
  const player = new AbortController();
  const response = fetch(laptop.baseUrl + "/api/devices/to/" + studio.links.id + "/api/projects/" + project.id + "/renders?wait=1&progressive=1", {
    method: "POST", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" }, signal: player.signal,
    body: JSON.stringify({ kind: "playback", quality: "preview", version, range: { start: 0, end: 4 } }),
  });
  if (arriving) expect((await (await response).body!.getReader().read()).value).toEqual(new Uint8Array(Buffer.from("first")));
  else response.catch(() => {});
  await vi.waitFor(() => expect(working).toBeDefined());
  expect(working!.aborted).toBe(false);
  player.abort();
  await vi.waitFor(() => expect(working!.aborted).toBe(true));
});

it("carries preview seek parameters and the exact next keyframe across a device link", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Linked preview" });
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 2, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]), { parent: null });
  const draw = vi.spyOn(studio.ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => {
    execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30000/1001:duration=2",
      "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=2", "-c:v", "libx264", "-bf", "0", "-g", "15", "-c:a", "aac", out]);
  });
  try {
    const render = studio.ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
    await vi.waitFor(() => expect(studio.ctx.repos.renders.get(render.id)?.state).toBe("done"), { timeout: 10_000 });
    const path = `/api/renders/${render.id}/file?fmp4=preview`;
    const linked = (query: string) => fetch(laptop.baseUrl + "/api/devices/to/" + studio.links.id + path + query, {
      headers: { authorization: "Bearer " + laptop.token, origin: "http://localhost:5173" },
    });
    const first = await linked("&seconds=0.4");
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    const next = first.headers.get("X-Scarlet-Next-Start");
    expect(next).toBe("0.5005");
    expect(first.headers.get("Access-Control-Expose-Headers")).toContain("X-Scarlet-Next-Start");
    const tail = `&start=${next}&continue=1&seconds=4`;
    const remote = await linked(tail);
    const local = await fetch(studio.baseUrl + path + tail, { headers: { authorization: "Bearer " + studio.token } });
    expect(remote.headers.get("X-Scarlet-Next-Start")).toBe("end");
    expect(Buffer.from(await remote.arrayBuffer()).equals(Buffer.from(await local.arrayBuffer()))).toBe(true);
  } finally { draw.mockRestore(); }
});

it("prints nothing when a player drops a video it was reading, here or on a linked computer", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 4, hasAudio: true }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 4 }]), { parent: null });
  // Heavy, so that it is still being sent when the player leaves.
  vi.spyOn(studio.ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => {
    execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "nullsrc=size=640x360:rate=30:duration=4,noise=alls=80:allf=t,format=yuv420p",
      "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=4", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "12", "-g", "15", "-c:a", "aac", out]);
  });
  const render = studio.ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
  await vi.waitFor(() => expect(studio.ctx.repos.renders.get(render.id)?.state).toBe("done"), { timeout: 20_000 });
  const read = (from: typeof studio, path: string, signal?: AbortSignal) =>
    fetch(from.baseUrl + path, { headers: { authorization: "Bearer " + from.token }, signal });
  const printed = [vi.spyOn(console, "error"), vi.spyOn(console, "info")].map(spy => spy.mockImplementation(() => {}));
  const file = `/api/renders/${render.id}/file`, link = "/api/devices/to/" + studio.links.id;
  for (const path of [file + "?fmp4=preview&seconds=4", file + "?fmp4=1", file]) {
    for (const [from, to] of [[studio, path], [laptop, link + path]] as const) {
      const leave = new AbortController();
      const page = await read(from, to, leave.signal);
      expect(page.status).toBe(200);
      leave.abort();
      await expect(page.arrayBuffer()).rejects.toThrow();
    }
    // The next one still arrives whole.
    const next = await read(laptop, link + path);
    expect((await next.arrayBuffer()).byteLength).toBeGreaterThan(5_000_000);
  }
  await new Promise(done => setTimeout(done, 250));
  expect(printed.flatMap(spy => spy.mock.calls)).toEqual([]);
});

it("identifies the same usage across a linked project move and a move back beside the original in Trash", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const { client: api, ctx } = studio;
  const { project } = await api.createProject({ name: "Interview" });
  const startedAt = new Date().toISOString();
  const task = ctx.repos.tasks.put({
    id: "tsk_edit", projectId: project.id, kind: "edit", instruction: "First cut", agent: AgentId.options[0],
    state: "done", createdAt: startedAt, startedAt, createdBy: { type: "human", name: "Editor" },
    context: {}, hostId: null, changeIds: [], question: null, summary: null,
  });
  const counts = { inputTokens: 5, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 1 };
  await api.recordTaskUsage(task.id, { ...counts, startedAt });

  expect(await api.usage()).not.toHaveProperty("entries");
  expect(await api.usage("day", { includeRuns: true })).not.toHaveProperty("entries");
  expect(await api.projectUsage(project.id)).not.toHaveProperty("entries");
  const report = await api.usage("project", { includeRuns: true });
  expect(UsageResponse.parse(report)).toEqual(report);
  expect(report.entries).toEqual([{
    id: expect.stringMatching(/^use_/), projectId: project.id, agent: task.agent, model: null, at: report.total.lastAt, ...counts,
  }]);

  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60000 });
  const remote = studio.remote(laptop.links);
  expect((await remote.usage("project", { includeRuns: true })).entries).toEqual(report.entries);

  await vi.waitFor(() => expect(laptop.ctx.projectWorkPending(project.id)).toBe(false), { timeout: 10000 });
  const back = laptop.links.moves.start(project.id, studio.links.id);
  await vi.waitFor(() => expect(back.state, back.error).toBe("done"), { timeout: 60000 });
  const returned = await laptop.remote(studio.links).usage("project", { includeRuns: true });
  const target = ctx.repos.projects.summaries()[0]!.id;
  expect(target).not.toBe(project.id);
  const original = report.entries![0]!;
  expect(returned.entries).toHaveLength(2);
  expect(returned.entries).toContainEqual(original);
  const moved = returned.entries!.find(entry => entry.projectId === target)!;
  expect(returned.previousIds?.[moved.id]).toBe(original.id);

  // Only the studio saw the id change, even after the laptop gets the new copy alongside its old one.
  await vi.waitFor(() => expect(ctx.projectWorkPending(target)).toBe(false), { timeout: 10000 });
  const again = studio.links.moves.start(target, laptop.links.id);
  await vi.waitFor(() => expect(again.state, again.error).toBe("done"), { timeout: 60000 });
  const away = await remote.usage("project", { includeRuns: true });
  expect(away.entries).toEqual(expect.arrayContaining([original, moved]));
  expect(away.previousIds?.[moved.id]).toBeUndefined();
});

it("moves project records and linked footage, retains a recoverable original, and can move back",async()=>{
  const {studio,laptop}=await paired();
  firstTryOnly();
  const {project}=await studio.client.createProject({name:"Documentary"});
  const file=join(studio.root,"camera.mov"), bytes=Buffer.from("original footage fixture");
  await writeFile(file,bytes);
  const id="med_fixture";
  const asset={id,kind:"video",name:"A camera",path:file,storage:"linked",duration:3};
  studio.ctx.db.prepare("INSERT INTO media(id,project_id,status,json,created_at) VALUES(?,?,'ready',?,?)").run(id,project.id,JSON.stringify(asset),new Date().toISOString());
  const { note }=await studio.client.createNote(project.id,{time:1,mediaId:id,text:"Keep this answer."});
  await mkdir(studio.ctx.paths.notes(project.id));
  await writeFile(join(studio.ctx.paths.notes(project.id),"notes.txt"),"Director’s notes");
  const brief=join(studio.ctx.paths.attachments(project.id),"att_brief/Brief.png");
  asked(studio.ctx,project.id,
    {text:"Read "+JSON.stringify({file_path:brief}),data:{tool:"Read",input:{file_path:brief}}},
    {text:`shell ffprobe "${file}"`,data:{tool:"command_execution",command:`ls "${studio.root}" && ffprobe "${file}"`}});
  const { manifest } = await snapshot(studio.ctx, project.id);
  expect(manifestForPeer(manifest)).not.toContain(studio.root);
  const job=studio.links.moves.start(project.id,laptop.links.id);
  await vi.waitFor(()=>expect(job.state,job.error).toBe("done"),{timeout:60000});
  expect(studio.ctx.repos.projects.listDeleted().map(p=>p.id)).toContain(project.id);
  const imported=laptop.ctx.repos.projects.get(project.id)!;
  expect(laptop.ctx.repos.notes.get(note.id)?.text).toBe("Keep this answer.");
  expect(imported.name).toBe(project.name);
  expect(imported.media[0]?.storage).not.toBe("linked");
  expect(await readFile(join(laptop.ctx.paths.media(project.id),imported.media[0]!.path))).toEqual(bytes);
  expect(await readFile(join(laptop.ctx.paths.notes(project.id),"notes.txt"),"utf8")).toBe("Director’s notes");
  // The move can finish before the destination finishes copying the video into its
  // default folder. A new move correctly refuses to snapshot a busy project.
  await vi.waitFor(()=>expect(laptop.ctx.projectWorkPending(project.id)).toBe(false),{timeout:10000});
  const back=laptop.links.moves.start(project.id,studio.links.id);
  await vi.waitFor(()=>expect(back.state,back.error).toBe("done"),{timeout:60000});
  expect(back.reusedFiles).toBeGreaterThanOrEqual(1);
  expect(back.reusedBytes).toBeGreaterThanOrEqual(bytes.length);
  expect(studio.ctx.repos.projects.summaries().map(p=>p.name)).toEqual(["Documentary"]);
  expect(studio.ctx.repos.projects.listDeleted()).toHaveLength(1);
  // The copy that came back and the one in Trash each keep their own versions.
  const branches=studio.ctx.db.prepare("SELECT COUNT(*) n, COUNT(DISTINCT branch_id) ids FROM cut_branches").get() as {n:number;ids:number};
  expect(branches.ids).toBe(branches.n);
});

it("moves a project when a request had looked at one of its style's files, whose path is outside the project", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const { project } = await studio.client.createProject({ name: "Branded" });
  const logo = join(studio.ctx.paths.styleGuidesLibrary, "sg_brand/assets/sga_logo/logo.png");
  asked(studio.ctx, project.id, { text: "Read " + JSON.stringify({ file_path: logo }), data: { tool: "Read", input: { file_path: logo } } });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60000 });
  expect(laptop.ctx.repos.taskEvents.list("tsk_asked")).toMatchObject([{ type: "tool", data: { tool: "Read" } }]);
});

it("reads a photo's size again when its project arrives from a computer whose earlier version saved one tile's", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const { project } = await studio.client.createProject({ name: "Holiday" });
  const file = join(studio.root, "photo.heic");
  await writeFile(file, "photo");
  studio.ctx.repos.projects.putMedia(project.id, { id: "photo", kind: "image", name: "photo", path: file, storage: "linked", duration: 0, width: 512, height: 512 }, "ready");
  const whole = { width: 4032, height: 3024, still: { tiled: true, turnRead: true } };
  vi.spyOn(laptop.ctx.render, "probeMedia").mockResolvedValue({ kind: "image", duration: 0, hasAudio: false, ...whole });
  const job = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(job.state, job.error).toBe("done"), { timeout: 60000 });
  await vi.waitFor(() => expect(laptop.ctx.repos.projects.getMedia("photo")).toMatchObject(whole), { timeout: 10000 });
});

it("tells the windows here that a project has gone once it moves to another computer", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const news: unknown[] = [];
  studio.ctx.bus.on("ws", event => {
    if (event.type === "activity.added" && event.entry.type === "project.deleted") news.push([event.projectId, event.entry.data.projectId]);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  // As when it goes to Trash: once for the window that has it open, once for a tab behind another project.
  expect(news).toEqual([[project.id, project.id], [null, project.id]]);
});

it("moves a project whose footage begins to be read as it is copied, before anyone asked for that", async () => {
  const { studio, laptop } = await paired(), { ctx } = studio;
  const { project } = await studio.client.createProject({ name: "New footage" });
  const file = join(studio.root, "camera.mp4");
  await writeFile(file, "footage");
  ctx.repos.projects.putMedia(project.id, { id: "med_new", kind: "video", name: "camera.mp4", path: file, storage: "linked", duration: 60 }, "ready");
  const camera = { ...ctx.repos.projects.getMedia("med_new")!, projectId: project.id } as VideoMedia;
  const reader = pictureReader<string>({ name: "test-ahead", window: 60, identity: () => "v1",
    read: (_ctx, _media, _file, _window, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) });
  let reading: Promise<unknown> | undefined;
  const request = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation((peer, path, init, opts) => {
    if (init?.method === "PUT" && path.startsWith("/move/")) reading ??= reader.read(ctx, camera, {}, { ahead: true, signal: ctx.mediaSignal(project.id) });
    return request(peer, path, init, opts);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 15_000 });
  // The original goes to Trash, so its reading ends.
  expect(await reading).toMatchObject({ done: false });
});

it("checks again for edits requested while a previous library index is in flight", async () => {
  const { studio, laptop } = await paired();
  await syncByHand(studio, laptop);
  const request = laptop.links.request.bind(laptop.links);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let snapshots = 0;
  vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    const response = await request(id, path, ...rest);
    if (path === "/library/index" && ++snapshots === 1) await hold;
    return response;
  });
  const first = laptop.links.library.sync();
  try {
    await vi.waitFor(() => expect(snapshots).toBe(1));
    const { skill } = await studio.client.createSkill({ name: "late-change", content: "Keep pauses." });
    const next = laptop.links.library.sync();
    const also = laptop.links.library.sync();
    release();
    await Promise.all([first, next, also]);
    expect(laptop.ctx.repos.skills.get(skill.id)?.content).toBe(skill.content);
    expect(snapshots).toBe(2);
  } finally { release(); await first; }
});

it.each([true, false])("rechecks a missing skill once and reports it only if still listed (removed: %s)", async removed => {
  const { studio, laptop } = await paired();
  await syncByHand(studio, laptop);
  const { skill } = await studio.client.createSkill({ name: "moving-skill", content: "Keep pauses." });
  const request = laptop.links.request.bind(laptop.links);
  let snapshots = 0;
  vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    if (path === "/library/index") snapshots++;
    if (path === "/library/skill/" + skill.id) {
      if (!removed) return Response.json({ error: { code: "not_found", message: "Shared asset not found" } }, { status: 404 });
      await studio.client.deleteSkill(skill.id);
    }
    return request(id, path, ...rest);
  });
  await laptop.links.library.sync();
  expect(snapshots).toBe(2);
  expect(laptop.logs.filter(line => line.includes("Couldn’t sync skill"))).toHaveLength(removed ? 0 : 1);
  expect(laptop.ctx.repos.skills.get(skill.id)).toBeNull();
});

it("syncs a custom skill, a style with its files, saved LUTs and transitions, including offline deletes",async()=>{
  const {studio,laptop}=await paired();
  const {skill}=await studio.client.createSkill({name:"interview-tone",content:"Keep natural pauses."});
  const {styleGuide}=await studio.client.createStyleGuide({name:"evening",instructions:"Use blue."});
  const lut=await importLut(studio.ctx,{filename:"warm.cube",text:"LUT_3D_SIZE 2\n"+["0 0 0","1 0 0","0 1 0","1 1 0","0 0 1","1 0 1","0 1 1","1 1 1"].join("\n")});
  const {asset}=await studio.client.uploadStyleGuideAsset(styleGuide.id,new Blob(["style reference"]),"reference.txt");
  const bytes=await readFile(new URL("../../../web/public/sample.mp4",import.meta.url));
  vi.spyOn(studio.ctx.render,"probeMedia").mockResolvedValue({kind:"video",duration:1,width:1920,height:1080} as never);
  const transition=await importTransitionPack(studio.ctx,{filename:"wipe.mp4",stream:(async function*(){yield bytes;})()});
  await laptop.links.library.sync();
  // What the library said while syncing, shown if a shared item didn't arrive.
  const said=()=>laptop.logs.concat(studio.logs).filter(l=>l.includes("[devices]")||l.includes("[transitions]")||l.includes("[luts]")).join("\n");
  expect(listTransitionPacks(laptop.ctx).map(p=>p.id),said()).toContain(transition.id);
  expect(await readFile(join(laptop.ctx.paths.styleGuideAssets(styleGuide.id),asset.id,"reference.txt"),"utf8")).toBe("style reference");
  expect(laptop.ctx.repos.skills.get(skill.id)?.content).toEqual(skill.content);
  expect(laptop.ctx.repos.styleGuides.get(styleGuide.id)?.name).toBe(styleGuide.name);
  expect(listLuts(laptop.ctx).map(l=>l.id)).toContain(lut.id);
  await studio.client.deleteSkill(skill.id);
  await laptop.links.library.sync();
  expect(laptop.ctx.repos.skills.get(skill.id)).toBeNull();
});

it("keeps a style's saved shots when a computer whose Scarlet is older than them edits it, and takes one's removal from a newer one",async()=>{
  const {studio,laptop}=await paired();
  const settle=async()=>{ for (let i=0;i<3;i++) { await laptop.links.library.sync(); await studio.links.library.sync(); } };
  const {styleGuide:{id}}=await laptop.client.createStyleGuide({name:"evening",instructions:"Use blue."});
  const {asset}=await laptop.client.uploadStyleGuideAsset(id,new Blob(["the still"]),"shot.jpg");
  const layer={plays:"camera" as const,transform:{x:-0.18,y:0.09,scale:1.18,rotation:0,cropLeft:0,cropRight:0,cropTop:0,cropBottom:0}};
  const put=(m:{ctx:Ctx},patch:object)=>m.ctx.repos.styleGuides.put({...m.ctx.repos.styleGuides.get(id)!,...patch,updatedAt:new Date().toISOString()});
  put(laptop,{shots:[{id:"shot_1",name:"Me beside a card",when:"a post beside me",pictureAssetId:asset.id,duration:8,canvas:{width:1920,height:1080},createdAt:new Date().toISOString(),layers:[layer]}]});
  await settle();
  expect(studio.ctx.repos.styleGuides.get(id)?.shots).toHaveLength(1);
  // An older Scarlet drops the shots and their stills as it saves the style, and never says that it can't hold them.
  const older=readsWithout(laptop,"shots","format");
  await new Promise(r=>setTimeout(r,5));
  put(studio,{shots:undefined,assets:[],instructions:"Use green."});
  await laptop.links.library.sync();
  expect(laptop.ctx.repos.styleGuides.get(id)).toMatchObject({instructions:"Use green.",shots:[{name:"Me beside a card",pictureAssetId:asset.id}],assets:[{id:asset.id}]});
  expect(await readFile(join(laptop.ctx.paths.styleGuideAssets(id),asset.id,"shot.jpg"),"utf8")).toBe("the still");
  older.mockRestore();
  await settle();
  // Updated, that computer has them back.
  expect(studio.ctx.repos.styleGuides.get(id)).toMatchObject({instructions:"Use green.",shots:[{name:"Me beside a card"}],assets:[{id:asset.id}]});
  await new Promise(r=>setTimeout(r,5));
  put(studio,{shots:undefined,instructions:"Use red."});
  await settle();
  expect(laptop.ctx.repos.styleGuides.get(id)?.instructions).toBe("Use red.");
  expect(laptop.ctx.repos.styleGuides.get(id)?.shots??[]).toEqual([]);
});

/** Two computers that already share one skill, and the rounds of sync that settle an edit made on each. */
async function sharing(content:string) {
  const {studio,laptop}=await paired();
  await syncByHand(studio,laptop);
  const settle=async()=>{ for (let i=0;i<3;i++) { await laptop.links.library.sync(); await studio.links.library.sync(); } };
  const {skill}=await studio.client.createSkill({name:"my-style",content});
  await settle();
  return {studio,laptop,settle,id:skill.id};
}
const skillsOn=(m:{ctx:Ctx})=>
  m.ctx.repos.skills.select("coalesce(json_extract(json, '$.source'), '') != 'bundled'").map(s=>[s.id,s.name,s.version,s.content]).sort();
const stockBroll=(m:{ctx:Ctx})=>m.ctx.repos.skills.select("name = 'b-roll'")[0]!;

it("acknowledges a shared skill that became bundled on just one computer", async () => {
  const content = "---\nname: my-style\ndescription: My style\n---\nCut tight.\n";
  const {studio,laptop,settle,id} = await sharing(content);
  seedSkillList(laptop.ctx, [{folder:"my-style",content}]);
  expect(laptop.ctx.repos.skills.get(id)?.source).toBe("bundled");
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.links.library.status(Date.now()+60_000).peers[0]?.pending.skill).toEqual([]);
  }
  expect(studio.ctx.repos.skills.get(id)?.source).toBeUndefined();
  await studio.client.updateSkill(id,{content:content+"Keep pauses.\n"});
  expect(studio.links.library.status(Date.now()+60_000).peers[0]?.pending.skill).toEqual([id]);
  await settle();
  expect(laptop.ctx.repos.skills.get(id)?.content).toBe(content+"Keep pauses.\n");
  expect(laptop.links.library.status().kinds.skill).toBe("synced");
});

it("does not acknowledge different built-in text under the same shared ID", async () => {
  const content = "---\nname: my-style\ndescription: My style\n---\nOriginal.\n";
  const {studio,laptop,settle,id} = await sharing(content);
  seedSkillList(laptop.ctx,[{folder:"my-style",content}],"seed");
  await settle();
  expect(studio.links.library.status().kinds.skill).toBe("synced");
  seedSkillList(laptop.ctx,[{folder:"my-style",content:content+"New default.\n"}],"seed");
  await settle();
  expect(studio.links.library.status().peers[0]?.pending.skill).toEqual([id]);
  expect(studio.ctx.repos.skills.get(id)?.content).toBe(content);
});

it("keeps private skill checks local and catches a lost passage arriving from another computer", async () => {
  const {studio,laptop,settle,id}=await sharing("Keep the dial.\n");
  const folder = join(studio.ctx.paths.root, "skill-checks", id);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "suite.json"), JSON.stringify({
    version: 1, model: "sample-model", preserve: ["Keep the dial."],
    cases: [{ request: "Show the instrument.", layers: [
      { file: "private.mp4", visible: [{ label: "Dial", area: [0,0,1,1] }] },
    ] }],
  }));
  await laptop.client.updateSkill(id, { content: "Lose the dial.\n" });
  await settle();
  expect(studio.ctx.repos.skills.get(id)?.content).toBe("Keep the dial.\n");
  await expect(stat(join(laptop.ctx.paths.root, "skill-checks", id))).rejects.toMatchObject({ code: "ENOENT" });
  await laptop.client.updateSkill(id, { content: "Keep the dial.\nAnd the hands.\n" });
  await settle();
  expect(studio.ctx.repos.skills.get(id)?.content).toContain("And the hands.");
});

it("combines edits made to one skill on two computers, keeping both histories",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.\n\nUse blue.\n");
  await laptop.client.updateSkill(id,{content:"Cut loose.\n\nUse blue.\n"});
  await studio.client.updateSkill(id,{content:"Cut tight.\n\nUse green.\n"});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)).toMatchObject({content:"Cut loose.\n\nUse green.\n"});
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
    expect(m.ctx.repos.skillVersions.list(id).map(v=>v.content)).toEqual(expect.arrayContaining(["Cut loose.\n\nUse blue.\n","Cut tight.\n\nUse green.\n"]));
  }
  expect(skillsOn(studio)).toEqual(skillsOn(laptop));
  const revisions=()=>studio.ctx.db.prepare("SELECT kind,id,time FROM linked_assets ORDER BY id").all();
  const before=revisions(); await settle();
  expect(revisions()).toEqual(before);
});

it("reads every skill and style again only after one changes, also when another engine on the library changed it",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.\n");
  await settle();
  const reads=[vi.spyOn(studio.ctx.repos.skills,"select"),vi.spyOn(studio.ctx.repos.styleGuides,"select")];
  await settle(); studio.links.library.status();
  expect(reads.map(read=>read.mock.calls.length)).toEqual([0,0]);
  const other=openDb(join(studio.root,"scarlet.db"));
  other.prepare("UPDATE skills SET json=json_set(json,'$.content',?) WHERE id=?").run("Cut loose.\n",id);
  other.close();
  await settle();
  expect(laptop.ctx.repos.skills.get(id)?.content).toBe("Cut loose.\n");
  // An edit that is undone after it was read, and the edit made next.
  const skill=studio.ctx.repos.skills.get(id)!;
  expect(()=>studio.ctx.db.transaction(()=>{
    studio.ctx.repos.skills.put({...skill,content:"Never cut.\n"}); studio.links.library.status();
    throw new Error("undone");
  })()).toThrow("undone");
  studio.ctx.repos.skills.put({...skill,content:"Cut twice.\n"});
  await settle();
  expect(laptop.ctx.repos.skills.get(id)?.content).toBe("Cut twice.\n");
});

it("says a rule added on both computers once, asks when the rules added there differ in one line, and keeps one added while it asks",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.\n");
  const add=(m:typeof studio,...rules:string[])=>m.client.updateSkill(id,{content:m.ctx.repos.skills.get(id)!.content+rules.join("\n")+"\n"});
  await laptop.client.updateSkill(id,{content:"Cut tight.\nKeep the first laugh.\n"});
  await studio.client.updateSkill(id,{content:"Cut tight.\nKeep the first laugh.\nEnd on the logo.\n"});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)).toMatchObject({content:"Cut tight.\nKeep the first laugh.\nEnd on the logo.\n"});
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
  }
  const said=laptop.ctx.repos.skills.get(id)!.content;
  await add(laptop,"Cut breaths.","Cut pauses over 0.3 s.");
  await new Promise(r=>setTimeout(r,5));
  await add(studio,"Cut breaths.","Cut pauses over 0.6 s.");
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)).toMatchObject({content:said+"Cut breaths.\nCut pauses over 0.6 s.\n",
    conflicts:[{computer:"MacBook Pro",content:said+"Cut breaths.\nCut pauses over 0.3 s.\n"}]});
  await add(laptop,"End on a question.");
  await laptop.client.settleSkillConflict(id,{createdAt:laptop.ctx.repos.skills.get(id)!.conflicts![0]!.createdAt,use:true});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)?.content).toBe(said+"Cut breaths.\nCut pauses over 0.3 s.\nEnd on a question.\n");
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
  }
});

it("combines edits of a skill with Windows newlines when an earlier Scarlet on one computer saved it with plain ones",async()=>{
  const text=(...rules:string[])=>`# Pace\n\n${rules.join("\n")}\n`, windows=(...rules:string[])=>text(...rules).replace(/\n/g,"\r\n");
  const {studio,laptop,settle,id}=await sharing(windows("Cut tight.","Use blue.","No music."));
  updateSkill(laptop.ctx,null,laptop.ctx.repos.skills.get(id)!,{content:text("Cut loose.","Use blue.","No music.")});
  await new Promise(r=>setTimeout(r,5));
  await studio.client.updateSkill(id,{content:text("Cut tight.","Use blue.","Soft music.")});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)?.content).toBe(windows("Cut loose.","Use blue.","Soft music."));
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
  }
  // Beside one that was only turned off since, its text is taken as it saved it, with no version more.
  const versions=laptop.ctx.repos.skillVersions.list(id).length, plain=text("Cut loose.","Use blue.","Loud music.");
  updateSkill(laptop.ctx,null,laptop.ctx.repos.skills.get(id)!,{content:plain});
  await new Promise(r=>setTimeout(r,5));
  await studio.client.updateSkill(id,{enabled:false});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)).toMatchObject({content:plain,enabled:false});
    expect(m.ctx.repos.skillVersions.list(id)).toHaveLength(versions+1);
  }
});

it("asks nothing about a skill with Windows newlines revised by request on one computer and changed at its start and end on the other",async()=>{
  const windows=(text:string)=>text.replace(/\n/g,"\r\n");
  const text=(summary:string,...rules:string[])=>windows(`---\nname: my-style\ndescription: ${summary}\n---\n\n${rules.join("\n")}\n`);
  const {studio,laptop,settle,id}=await sharing(text("Pace","Cut tight.","Use blue.","No music."));
  await laptop.client.createProject({name:"Home"});
  const {task}=await laptop.client.editSkill(id,{prompt:"Use green.",agent:"claude"}), run={hostId:"host_laptop",startedAt:new Date().toISOString()};
  laptop.ctx.repos.tasks.put({...task,...run,state:"running"});
  await laptop.client.forProject(task.projectId,{taskId:task.id,startedAt:run.startedAt}).saveSkillEdit(task.projectId,task.id,
    {skillId:id,hostId:run.hostId,description:"Pace",instructions:windows("Cut tight.\nUse green.\nNo music.")});
  await studio.client.updateSkill(id,{content:text("Pace and color","Cut tight.","Use blue.","No music.","No zooms.")});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)).toMatchObject({description:"Pace and color",content:text("Pace and color","Cut tight.","Use green.","No music.","No zooms.")});
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
  }
});

it("keeps the newer wording when both computers changed the same line, and asks on both until it is settled on one",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.\n\nUse blue.\n");
  await laptop.client.updateSkill(id,{content:"Cut loose.\n\nUse blue.\n"});
  await new Promise(r=>setTimeout(r,5));
  await studio.client.updateSkill(id,{content:"Never cut.\n\nUse blue.\n"});
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)).toMatchObject({content:"Never cut.\n\nUse blue.\n",
    conflicts:[{computer:"MacBook Pro",content:"Cut loose.\n\nUse blue.\n"}]});
  // An edit made since stays when the other wording is chosen.
  await laptop.client.updateSkill(id,{content:"Never cut.\n\nUse green.\n"});
  const at=laptop.ctx.repos.skills.get(id)!.conflicts![0]!.createdAt;
  await laptop.client.settleSkillConflict(id,{createdAt:at,use:true});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)?.content).toBe("Cut loose.\n\nUse green.\n");
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
  }
});

it("takes one change of another computer's wording and leaves another, on every computer",async()=>{
  const text=(when:string,cut:string,color:string)=>`---\nname: my-style\ndescription: ${when}\n---\n\n${cut}\n\nMiddle.\n\n${color}\n`;
  const {studio,laptop,settle,id}=await sharing(text("Any video","Cut tight.","Use blue."));
  await laptop.client.updateSkill(id,{content:text("Interviews","Cut loose.","Use green."),description:"Interviews"});
  await new Promise(r=>setTimeout(r,5));
  await studio.client.updateSkill(id,{content:text("Demos","Never cut.","Use red."),description:"Demos"});
  await settle();
  const choose=async(use:boolean,index:number,of:number)=>{
    const {conflicts,version}=studio.ctx.repos.skills.get(id)!;
    await studio.client.settleSkillConflict(id,{createdAt:conflicts![0]!.createdAt,use,change:{index,of,version}});
    await settle();
  };
  await choose(true,0,3);
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)).toMatchObject({description:"Interviews",content:text("Interviews","Never cut.","Use red."),
    conflicts:[{computer:"MacBook Pro",content:text("Interviews","Cut loose.","Use green.")}]});
  // Pressed twice, or on a page that is behind: never the next change by mistake.
  await expect(choose(true,0,3)).rejects.toThrow("changed");
  await choose(false,0,2);
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)?.conflicts).toMatchObject([{content:text("Interviews","Never cut.","Use green.")}]);
  await choose(true,0,1);
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)?.content).toBe(text("Interviews","Never cut.","Use green."));
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
  }
});

it("puts a customized skill in the place of the standard one by the same name, with what pointed at it",async()=>{
  const {studio,laptop}=await paired();
  const stock=stockBroll(studio);
  const {project}=await studio.client.createProject({name:"Pinned"});
  const task=createTask(studio.ctx,{projectId:project.id,kind:"edit",agent:"claude",instruction:"Add b-roll",context:{skillIds:[stock.id]},createdBy:{type:"human",name:"Editor"}});
  const mine=stockBroll(laptop);
  await laptop.client.updateSkill(mine.id,{content:"Mine."});
  await studio.links.library.sync();
  expect(skillsOn(studio)).toEqual([[mine.id,"b-roll",2,"Mine."]]);
  expect(studio.ctx.repos.skills.get(stock.id)).toBeNull();
  expect(studio.ctx.repos.tasks.get(task.id)?.context.skillIds).toEqual([mine.id]);
});

it("makes one skill of two that each computer customized under the same name",async()=>{
  const {studio,laptop}=await paired();
  await syncByHand(studio,laptop);
  // The skills in a Windows checkout end their lines the Windows way.
  const text=stockBroll(studio).content, added=text.includes("\r\n") ? "\r\nFramed.\r\n" : "\nFramed.\n";
  await studio.client.updateSkill(stockBroll(studio).id,{content:text.replace(/^# .*$/m,"# Always")});
  await laptop.client.updateSkill(stockBroll(laptop).id,{content:text+added});
  for (let i=0;i<4;i++) await Promise.all([laptop.links.library.sync(),studio.links.library.sync()]);
  expect(skillsOn(studio)).toMatchObject([[expect.any(String),"b-roll",expect.any(Number),text.replace(/^# .*$/m,"# Always")+added]]);
  expect(stockBroll(studio).conflicts).toBeUndefined();
  expect(skillsOn(laptop)).toEqual(skillsOn(studio));
});

it("settles on the same skills whatever order edits, renames and syncs happen in",async()=>{
  const {studio,laptop}=await paired(), machines=[studio,laptop];
  let seed=7; const pick=(n:number)=>(seed=(seed*1103515245+12345)%2147483648)%n;
  for (let i=0;i<60;i++) {
    const m=machines[pick(2)]!, mine=skillsOn(m), [id,,,content]=mine[pick(mine.length||1)] ?? [];
    const name="style-"+pick(4), taken=m.ctx.repos.skills.select("name = ?",[name]).length;
    const lines=(content??"").split("\n"); lines[pick(lines.length)]="Rule "+i;
    const act=pick(6);
    if (act===0 || !id) { if (!taken) await m.client.createSkill({name,content:"One\nTwo\nThree\nFour "+i}); }
    else if (act===1) { if (!taken) await m.client.updateSkill(id,{name}); }
    else if (act===2) await m.client.updateSkill(id,{content:lines.join("\n")});
    else if (act===3) await m.client.deleteSkill(id);
    else await m.links.library.sync();
  }
  for (let i=0;i<5;i++) for (const m of machines) await m.links.library.sync();
  expect(skillsOn(studio)).toEqual(skillsOn(laptop));
  const revisions=()=>machines.map(m=>m.ctx.db.prepare("SELECT kind,id,time FROM linked_assets ORDER BY id").all());
  const before=revisions();
  for (const m of machines) await m.links.library.sync();
  expect(revisions()).toEqual(before);
  expect(machines.flatMap(m=>m.logs).filter(l=>l.includes("Couldn’t sync"))).toEqual([]);
});

it("gives a skill an earlier sync renamed its own name back, and the skills that call it",async()=>{
  const account=new Account(); account.approve=true;
  const studio=await machine("Mac Studio",account), laptop=await machine("MacBook Pro",account);
  // Made before the computers are linked: a sync between these steps would put the names right too soon.
  const {skill}=await studio.client.createSkill({name:"mine",content:"Mine."});
  const renamed="b-roll-"+skill.id.slice(-6);
  await studio.client.updateSkill(skill.id,{name:renamed});
  const {skill:style}=await studio.client.createSkill({name:"my-style",content:`Follow /${renamed}. Then /pacing.`});
  await studio.links.signIn(); await laptop.links.signIn();
  await linked(studio.links,laptop.links);
  await studio.links.library.sync(); await laptop.links.library.sync();
  for (const m of [studio,laptop]) {
    expect(skillsOn(m).map(s=>s[1]).sort()).toEqual(["b-roll","my-style"]);
    expect(m.ctx.repos.skills.get(skill.id)).toMatchObject({name:"b-roll",content:"Mine."});
    expect(m.ctx.repos.skills.get(style.id)?.content).toBe("Follow /b-roll. Then /pacing.");
  }
});

it("keeps a skill edited on one computer before it heard the other deleted it",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.");
  await laptop.client.updateSkill(id,{content:"Cut loose."});
  await laptop.links.library.receive("/library/index",new Request("http://x"));
  await new Promise(r=>setTimeout(r,5));
  await studio.client.deleteSkill(id);
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)?.content).toBe("Cut loose.");
  await studio.client.deleteSkill(id);
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)).toBeNull();
});

it("mends a skill's summary on each computer by itself, so one the other computer deleted stays deleted",async()=>{
  const {studio,laptop}=await paired();
  // As an earlier Scarlet saved it, on both.
  const {skill}=await studio.client.createSkill({name:"my-style",description:">-",content:"---\nname: my-style\ndescription: >-\n  Cut tight,\n  keep the laughs.\n---\n\nCut.\n"});
  await laptop.links.library.sync();
  const summary=()=>laptop.ctx.repos.skills.get(skill.id)?.description;
  expect(summary()).toBe(">-");
  mendSummaries(laptop.ctx);
  expect(summary()).toBe("Cut tight, keep the laughs.");
  await studio.client.deleteSkill(skill.id);
  await new Promise(r=>setTimeout(r,5));
  for (let i=0;i<3;i++) { await laptop.links.library.sync(); await studio.links.library.sync(); }
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(skill.id)).toBeNull();
});

it("takes a skill off the other computer at once when the kit that brought it is taken back",async()=>{
  const {studio,laptop}=await paired();
  const editor=new ScarletClient({baseUrl:studio.baseUrl,token:editorToken(studio.ctx)}), path=join(studio.root,"mine.scarlet-kit");
  const {skill}=await editor.createSkill({name:"from-a-kit",content:"Cut tight."});
  const kit=(await editor.kitChoices()).items.filter(i=>i.name===skill.name).map(i=>i.id);
  await writeFile(path,Buffer.from(await (await fetch(editor.kitUrl({name:"Mine",items:kit,preferences:[]}))).arrayBuffer()));
  await editor.deleteSkill(skill.id);
  await editor.importKit({path,digest:(await editor.inspectKit(path)).digest});
  await laptop.links.library.sync();
  const brought=()=>laptop.ctx.repos.skills.select("name = ?",[skill.name]).length;
  expect(brought()).toBe(1);
  // From here only word of the change itself can bring it over: not the next look, nor word of the import.
  for (const m of [studio,laptop]) m.links.library.stop();
  const [taken]=(await editor.kitHistory()).imports;
  await editor.undoKitImport(taken!.id,{items:taken!.items.map(i=>i.id)});
  await vi.waitFor(()=>expect(brought()).toBe(0),{timeout:6000});
});

it("leaves a shared skill on the other computer when this one's copy becomes the standard skill again",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.");
  studio.ctx.repos.skills.put({...studio.ctx.repos.skills.get(id)!,source:"bundled"});
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)?.content).toBe("Cut tight.");
});

it("replaces a deleted skill with a new one made under its name",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.");
  await studio.client.deleteSkill(id);
  const {skill}=await studio.client.createSkill({name:"my-style",content:"Start over."});
  await settle();
  for (const m of [studio,laptop]) expect(skillsOn(m)).toEqual([[skill.id,"my-style",1,"Start over."]]);
});

it("keeps a deleted style deleted when another style became the default in its place",async()=>{
  const {studio,laptop}=await paired();
  const sync=async()=>{ await laptop.links.library.sync(); await studio.links.library.sync(); };
  const {styleGuide:kept}=await laptop.client.createStyleGuide({name:"kept"});
  const {styleGuide:old}=await studio.client.createStyleGuide({name:"old",isDefault:true});
  await sync();
  // Edited last, so the laptop hears about the new default before it hears about the delete.
  await studio.client.updateStyleGuide(old.id,{description:"Edited"});
  await sync();
  await studio.client.deleteStyleGuide(old.id);
  await studio.client.updateStyleGuide(kept.id,{isDefault:true});
  await sync();
  for (const {ctx} of [studio,laptop]) expect(ctx.repos.styleGuides.select("1=1").map(g=>[g.name,g.isDefault])).toEqual([["kept",true]]);
});

it("settles on the same default style on both computers, the one changed last",async()=>{
  const {studio,laptop}=await paired();
  await studio.client.createStyleGuide({name:"earlier",isDefault:true});
  await studio.links.library.sync();
  await laptop.client.createStyleGuide({name:"later",isDefault:true});
  await laptop.links.library.sync();
  await studio.links.library.sync();
  for (const {ctx} of [studio,laptop]) expect(ctx.repos.styleGuides.select("is_default = 1").map(g=>g.name)).toEqual(["later"]);
});

/** What this computer reads of another's library comes without these fields, as when a Scarlet that doesn't know them sends or saves it. */
function readsWithout(m: { links: DeviceLinks }, ...fields: string[]) {
  return readsFrom(m, () => true, fields);
}

/** The same, for what it reads from some of the others. */
function readsFrom(m: { links: DeviceLinks }, which: (peer: string) => boolean, fields: string[]) {
  const request = m.links.request.bind(m.links);
  return vi.spyOn(m.links, "request").mockImplementation(async (peer, path, ...args) => {
    const reply = await request(peer, path, ...args);
    return which(peer) && /^\/library\/(index|style\/[^/]+)$/.test(path) && reply.ok
      ? Response.json(JSON.parse(await reply.text(), (key, value) => fields.includes(key) ? undefined : value)) : reply;
  });
}

/** A style with everything a color look can hold, on one of two linked computers. */
async function styleWithWholeLook(where: "studio" | "laptop" = "studio") {
  const { studio, laptop, account } = await paired();
  await syncByHand(studio, laptop);
  const { client, ctx } = { studio, laptop }[where];
  const { styleGuide: { id } } = await client.createStyleGuide({ name: "evening" });
  const { asset: still } = await client.uploadStyleGuideAsset(id, new Blob(["still"]), "interview.jpg");
  const { asset: lut } = await client.uploadStyleGuideAsset(id, new Blob(["LUT_3D_SIZE 2\n" + ["0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1"].join("\n")]), "camera.cube");
  await client.updateStyleGuide(id, { colorLook: StyleGuideColorLook.parse({ name: "Warm", grade: { warmth: 0.3 }, lutAssetId: lut.id, lutName: lut.name,
    lutPurpose: "conversion", references: [{ assetId: still.id, label: "Interview" }] }) });
  const on = (m: typeof studio) => m.ctx.repos.styleGuides.get(id)!;
  return { studio, laptop, account, id, on, saved: ctx.repos.styleGuides.get(id)!.colorLook! };
}

/** That style on the studio, and a laptop whose Scarlet is from before some of it. */
async function styleOnOlderLaptop() {
  const made = await styleWithWholeLook(), { laptop, on, saved } = made;
  const older = readsWithout(laptop, "grade", "references", "lutPurpose", "format");
  await laptop.links.library.sync();
  expect(on(laptop).colorLook).toMatchObject({ name: "Warm", lutAssetId: saved.lutAssetId });
  expect(on(laptop).colorLook).not.toHaveProperty("grade");
  return { ...made, update: () => older.mockRestore() };
}

it("keeps a style's grade, stills and LUT purpose when a computer with an earlier Scarlet edits it", async () => {
  const { studio, laptop, id, on, saved, update } = await styleOnOlderLaptop();
  await laptop.client.updateStyleGuide(id, { isDefault: true });
  await studio.links.library.sync();
  expect(on(studio)).toMatchObject({ isDefault: true, colorLook: saved });
  update();
  await laptop.links.library.sync();
  expect(on(laptop)).toMatchObject({ isDefault: true, colorLook: saved });
  // Once both can hold them, taking them off is the editor's choice.
  await laptop.client.updateStyleGuide(id, { colorLook: StyleGuideColorLook.parse({ name: "Plain" }) });
  await studio.links.library.sync();
  expect(on(studio).colorLook).toEqual(on(laptop).colorLook);
});

it("fills in a style from an earlier Scarlet without putting it ahead of what a third computer changed later", async () => {
  const { studio, laptop, account, id, on, saved } = await styleOnOlderLaptop();
  const desk = await machine("Desk", account);
  await desk.links.signIn();
  await syncByHand(desk);
  for (const m of [studio, laptop]) await linked(desk.links, m.links);
  await desk.links.library.sync();
  await laptop.client.updateStyleGuide(id, { description: "From the laptop" });
  await laptop.links.library.receive("/library/index", new Request("http://x"));
  await new Promise(resolve => setTimeout(resolve, 5));
  await desk.client.updateStyleGuide(id, { description: "From the desk" });
  await desk.links.library.receive("/library/index", new Request("http://x"));
  // The studio hears of the laptop's change first, then of the desk's.
  const away = vi.spyOn(studio.links, "peers").mockReturnValue(studio.links.peers().filter(p => p.id === laptop.links.id));
  await studio.links.library.sync();
  expect(on(studio)).toMatchObject({ description: "From the laptop", colorLook: saved });
  away.mockRestore();
  await studio.links.library.sync();
  await desk.links.library.sync();
  for (const m of [studio, desk]) expect(on(m)).toMatchObject({ description: "From the desk", colorLook: saved });
});

it("gives a computer the whole style once its Scarlet can hold it, though nobody edited it since", async () => {
  const { studio, laptop, id, on, saved, update } = await styleOnOlderLaptop();
  update();
  await laptop.links.library.sync();
  expect(on(laptop).colorLook).toEqual(saved);
  await laptop.client.updateStyleGuide(id, { description: "For evening interviews" });
  await studio.links.library.sync();
  expect(on(studio)).toMatchObject({ description: "For evening interviews", colorLook: saved });
});

it("takes another look chosen on an earlier Scarlet as it was made there", async () => {
  const { studio, laptop, id, on, update } = await styleOnOlderLaptop();
  const cool = StyleGuideColorLook.parse({ name: "Cool night", adjustments: { warmth: -0.4 } });
  await laptop.client.updateStyleGuide(id, { colorLook: cool });
  await studio.links.library.sync();
  expect(on(studio).colorLook).toEqual(cool);
  update();
  await laptop.links.library.sync();
  expect(on(laptop).colorLook).toEqual(cool);
});

it("leaves a look as it was changed on a Scarlet that can hold all of it but doesn't say so", async () => {
  const { studio, laptop, id, on, saved } = await styleWithWholeLook();
  // As the first releases that can hold it answer, from 0.1.1455 on.
  readsWithout(studio, "format");
  await laptop.links.library.sync();
  expect(on(laptop).colorLook).toEqual(saved);
  const { grade, ...ungraded } = saved;
  const { references, lutPurpose, ...bare } = ungraded;
  const cool = StyleGuideColorLook.parse({ name: "Cool night", lutAssetId: saved.lutAssetId, lutName: saved.lutName, lutPurpose: "look" });
  for (const colorLook of [ungraded, bare, cool]) {
    await laptop.client.updateStyleGuide(id, { colorLook });
    await studio.links.library.sync();
    await laptop.links.library.sync();
    for (const m of [studio, laptop]) expect(on(m).colorLook).toEqual(colorLook);
  }
});

it.each(["studio", "laptop"] as const)("keeps off a grade, stills and LUT purpose taken off on a Scarlet that doesn't say what it holds, from a style made on the %s", async where => {
  const { studio, laptop, account, id, on, saved } = await styleWithWholeLook(where);
  const desk = await machine("Desk", account);
  await desk.links.signIn();
  await syncByHand(desk);
  for (const m of [studio, laptop]) await linked(desk.links, m.links);
  for (const m of [studio, desk]) readsFrom(m, peer => peer === laptop.links.id, ["format"]);
  for (const m of [laptop, studio, desk]) await m.links.library.sync();
  for (const m of [laptop, studio, desk]) expect(on(m).colorLook).toEqual(saved);
  const { grade, references, lutPurpose, ...bare } = saved;
  // The desk is asleep when that happens, and hears of it from the studio first.
  await laptop.client.updateStyleGuide(id, { colorLook: bare });
  await studio.links.library.sync();
  expect(on(studio).colorLook).toEqual(bare);
  const away = vi.spyOn(desk.links, "peers").mockReturnValue(desk.links.peers().filter(p => p.id === studio.links.id));
  await desk.links.library.sync();
  away.mockRestore();
  await laptop.client.updateStyleGuide(id, { description: "For evening interviews" });
  for (let round = 0; round < 2; round++) for (const m of [studio, desk, laptop]) await m.links.library.sync();
  for (const m of [studio, desk, laptop]) {
    expect(on(m).description).toBe("For evening interviews");
    expect(on(m).colorLook).toEqual(bare);
  }
});

/** This computer hears from that one alone. */
async function hears(m: { links: DeviceLinks }, from: { links: DeviceLinks }) {
  const others = vi.spyOn(m.links, "peers").mockReturnValue(m.links.peers().filter(p => p.id === from.links.id));
  await m.links.library.sync();
  others.mockRestore();
}

/**
 * That style on the studio, a desk and a tower, and on a laptop that says no format: the released Scarlet, or an older
 * one that can't hold it all. With `studioToo`, the studio is on the released one as well.
 */
async function styleBesideEarlierLaptop(scarlet: string, studioToo = false) {
  const made = await styleWithWholeLook(), { studio, laptop, account, on, saved } = made;
  const desk = await machine("Desk", account), tower = await machine("Tower", account);
  for (const m of [desk, tower]) await m.links.signIn();
  await syncByHand(desk, tower);
  for (const m of [studio, laptop]) await linked(desk.links, m.links);
  for (const m of [studio, laptop, desk]) await linked(tower.links, m.links);
  readsWithout(laptop, "format", ...(scarlet === "older" ? ["grade", "references", "lutPurpose"] : []));
  const silent = [laptop, ...(studioToo ? [studio] : [])].map(m => m.links.id);
  for (const m of [studio, desk, tower]) readsFrom(m, peer => silent.includes(peer), ["format"]);
  for (const m of [laptop, desk, tower]) await hears(m, studio);
  for (const m of [desk, tower]) expect(on(m).colorLook).toEqual(saved);
  const settle = async () => { for (let i = 0; i < 3; i++) for (const m of [tower, desk, studio, laptop]) await m.links.library.sync(); };
  return { ...made, desk, tower, settle };
}

it.each(["released", "older"].flatMap(scarlet => ["taken off with another change", "changed with another change", "changed", "left alone in a change"].map(what => [scarlet, what])))(
  "ends with a look as it was made, though others hear of it first from a laptop on the %s Scarlet: %s", async (scarlet, what) => {
  const { studio, laptop, desk, tower, id, on, saved, settle } = await styleBesideEarlierLaptop(scarlet);
  const { grade, references, lutPurpose, ...bare } = saved;
  const colorLook = what.startsWith("taken off") ? bare : what.startsWith("changed") ? { ...saved, grade: { warmth: 0.8 } } : saved;
  await studio.client.updateStyleGuide(id, { colorLook, ...(what !== "changed" && { description: "For evening interviews" }) });
  await hears(laptop, studio);
  await hears(desk, laptop);
  await hears(tower, desk);
  await hears(laptop, desk);
  await hears(studio, laptop);
  await settle();
  for (const m of [studio, desk, tower]) {
    expect(on(m).description).toBe(on(studio).description);
    expect(on(m).colorLook).toEqual(colorLook);
  }
});

it("asks the computer that changed a look for it once, when it was only passed on and that one says no format either", async () => {
  const { studio, laptop, desk, tower, id, on, saved, settle } = await styleBesideEarlierLaptop("older", true);
  const colorLook = { ...saved, grade: { warmth: 0.8 } };
  await studio.client.updateStyleGuide(id, { colorLook, description: "For evening interviews" });
  const { styleGuide: plain } = await studio.client.createStyleGuide({ name: "plain" });
  await hears(laptop, studio);
  await hears(desk, laptop);
  await hears(tower, desk);
  await settle();
  for (const m of [studio, desk, tower]) expect(on(m)).toMatchObject({ description: "For evening interviews", colorLook });
  for (const m of [desk, tower]) {
    expect(m.ctx.repos.styleGuides.get(plain.id)).toMatchObject({ name: "plain" });
    const asked = vi.mocked(m.links.request).mockClear();
    await m.links.library.sync();
    expect(asked.mock.calls.filter(([, path]) => path.startsWith("/library/style/"))).toEqual([]);
  }
});

it("keeps them off when they are taken off a copy that was passed on", async () => {
  const { studio, laptop, desk, tower, id, on, saved, settle } = await styleBesideEarlierLaptop("older");
  await studio.client.updateStyleGuide(id, { description: "From the studio" });
  await hears(laptop, studio);
  await hears(desk, laptop);
  expect(on(desk)).toMatchObject({ description: "From the studio", colorLook: saved });
  const { grade, references, lutPurpose, ...bare } = saved;
  await desk.client.updateStyleGuide(id, { description: "From the desk", colorLook: bare });
  await settle();
  for (const m of [studio, desk, tower]) expect(on(m).colorLook).toEqual(bare);
});

/** That style on the studio, beside a laptop and a desk whose Scarlets are from before some of it. */
async function styleAmongOlder() {
  const made = await styleWithWholeLook(), { studio, laptop, account } = made;
  const desk = await machine("Desk", account);
  await desk.links.signIn();
  await syncByHand(desk);
  for (const m of [studio, laptop]) await linked(desk.links, m.links);
  readsWithout(studio, "format");
  const older = [laptop, desk].map(m => readsWithout(m, "grade", "references", "lutPurpose", "format"));
  for (const m of [laptop, desk]) await hears(m, studio);
  return { ...made, desk, update: () => { for (const spy of older) spy.mockRestore(); } };
}

it("keeps them through two edits on an earlier Scarlet, the first heard of through another computer", async () => {
  const { studio, laptop, desk, id, on, saved, update } = await styleAmongOlder();
  await laptop.client.updateStyleGuide(id, { description: "First" });
  await hears(desk, laptop);
  await hears(studio, desk);
  expect(on(studio)).toMatchObject({ description: "First", colorLook: saved });
  await laptop.client.updateStyleGuide(id, { description: "Second" });
  await hears(desk, laptop);
  await hears(studio, laptop);
  // The desk is on the released Scarlet by now, which holds all of it and only takes what is newer.
  update();
  readsWithout(desk, "format");
  await hears(desk, studio);
  for (const m of [studio, desk]) expect(on(m)).toMatchObject({ description: "Second", colorLook: saved });
});

it("keeps them when it asks the computer with an earlier Scarlet itself for a change it heard of through another one", async () => {
  const { studio, laptop, desk, id, on, saved } = await styleAmongOlder();
  await laptop.client.updateStyleGuide(id, { description: "From the laptop" });
  await hears(desk, laptop);
  await hears(studio, desk);
  // The laptop's own copy is what the studio has by now, only without what it can't hold: nothing was taken off.
  await hears(studio, laptop);
  expect(on(studio)).toMatchObject({ description: "From the laptop", colorLook: saved });
});

it("gives a style it filled in to every computer once it is updated, though the change came through another one", async () => {
  const { studio, laptop, desk, id, on, saved, update } = await styleAmongOlder();
  await laptop.client.updateStyleGuide(id, { description: "From the laptop" });
  await hears(desk, laptop);
  await hears(studio, desk);
  update();
  for (const m of [laptop, desk]) await m.links.library.sync();
  for (const m of [studio, laptop, desk]) expect(on(m)).toMatchObject({ description: "From the laptop", colorLook: saved });
});

it("fills in a style that the computer it came from passes on as an earlier Scarlet left it", async () => {
  const { studio, laptop, account, id, on, saved } = await styleWithWholeLook("laptop");
  const desk = await machine("Desk", account);
  await desk.links.signIn();
  await syncByHand(desk);
  for (const m of [studio, laptop]) await linked(desk.links, m.links);
  await hears(studio, laptop);
  readsWithout(desk, "grade", "references", "lutPurpose", "format");
  await hears(desk, laptop);
  await desk.client.updateStyleGuide(id, { description: "From the desk" });
  // The laptop is on the released Scarlet: it takes that as it is, and answers with the same.
  const request = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation((peer, ...rest) => request(peer === laptop.links.id ? desk.links.id : peer, ...rest));
  await hears(studio, laptop);
  expect(on(studio)).toMatchObject({ description: "From the desk", colorLook: saved });
});

it.each(["another style", "a new style"])("keeps a style's grade, stills and LUT purpose when a computer with an earlier Scarlet makes %s the default instead of it", async which => {
  const { studio, laptop, id, on, saved } = await styleWithWholeLook();
  await studio.client.updateStyleGuide(id, { isDefault: true });
  const { styleGuide: plain } = await studio.client.createStyleGuide({ name: "plain" });
  readsWithout(laptop, "grade", "references", "lutPurpose", "format");
  readsWithout(studio, "format");
  await laptop.links.library.sync();
  expect(on(laptop)).toMatchObject({ isDefault: true, colorLook: { name: "Warm" } });
  if (which === "a new style") await laptop.client.createStyleGuide({ name: "newest", isDefault: true });
  else await laptop.client.updateStyleGuide(plain.id, { isDefault: true });
  await studio.links.library.sync();
  expect(studio.ctx.repos.styleGuides.select("is_default = 1").map(g => g.name)).toEqual([which === "a new style" ? "newest" : "plain"]);
  expect(on(studio)).toMatchObject({ isDefault: false, colorLook: saved });
});

it("keeps them off when they are taken off together with another change on the computer the style came from", async () => {
  const { studio, laptop, id, on, saved } = await styleWithWholeLook("laptop");
  readsWithout(studio, "format");
  await studio.links.library.sync();
  expect(on(studio).colorLook).toEqual(saved);
  const { grade, references, lutPurpose, ...bare } = saved;
  await laptop.client.updateStyleGuide(id, { description: "For evening interviews", colorLook: bare });
  await studio.links.library.sync();
  await laptop.links.library.sync();
  for (const m of [studio, laptop]) {
    expect(on(m).description).toBe("For evening interviews");
    expect(on(m).colorLook).toEqual(bare);
  }
});

it("keeps off what is taken off a style that came from a Scarlet that doesn't say what it holds", async () => {
  const { studio, laptop, id, on, saved } = await styleWithWholeLook("laptop");
  const earlier = readsWithout(studio, "format");
  await studio.links.library.sync();
  expect(on(studio).colorLook).toEqual(saved);
  const plain = StyleGuideColorLook.parse({ name: "Warm" });
  await studio.client.updateStyleGuide(id, { colorLook: plain });
  // The laptop's own Scarlet can say it by the time it hears of that.
  earlier.mockRestore();
  await laptop.links.library.sync();
  await studio.links.library.sync();
  for (const m of [studio, laptop]) expect(on(m).colorLook).toEqual(plain);
});

it("approves a learning from either computer: it is the editor's own call, wherever the project is", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Learned" });
  const { skill } = await studio.client.createSkill({ name: "browser-graphics", content: "Show the page as it is." });
  studio.ctx.repos.learnings.put({ id: "lrn_remote", projectId: project.id, rule: "Do not add status labels or badges to browser graphics.",
    said: "no badges on the browser graphics", taskId: "tsk_gone", skillId: skill.id, state: "suggested", createdAt: new Date().toISOString() });

  const res = await laptop.links.request(studio.links.id, `/api/projects/${project.id}/learnings/lrn_remote/approve`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ skillId: skill.id }),
  });
  expect(res.status).toBe(200);
  expect(studio.ctx.repos.learnings.get("lrn_remote")).toMatchObject({ state: "saving", skillId: skill.id });
});

it("lists, restores and empties the Trash of another computer from this one", async () => {
  const { studio, laptop } = await paired();
  const remote = laptop.remote(studio.links);
  const kept = await studio.client.createProject({ name: "Kept" });
  const gone = await studio.client.createProject({ name: "Gone" });
  await remote.deleteProject(kept.project.id);
  await remote.deleteProject(gone.project.id);

  const { projects } = await remote.trash();
  expect(projects.map(p => p.name).sort()).toEqual(["Gone", "Kept"]);
  expect(projects.every(p => typeof p.updatedAt === "string" && p.bytes === undefined)).toBe(true);

  studio.ctx.paths.ensureProject(gone.project.id);
  await writeFile(join(studio.ctx.paths.media(gone.project.id), "clip.mp4"), Buffer.alloc(2048, 7));
  const sized = (await remote.trash({ sizes: true })).projects;
  expect(sized.find(p => p.id === gone.project.id)).toMatchObject({ bytes: 2048, estimated: true });
  expect(sized.find(p => p.id === kept.project.id)).toMatchObject({ bytes: 0, estimated: false });

  await remote.restoreProject(kept.project.id);
  const left = (await remote.trash()).projects;
  expect(left.map(p => p.name)).toEqual(["Gone"]);

  await remote.cleanStorage({ kind: "trash", projects: left.map(({ id, deletedAt }) => ({ id, deletedAt })) });
  expect((await studio.client.trash()).projects).toEqual([]);
  expect((await studio.client.projects()).projects.map(p => p.name)).toEqual(["Kept"]);
});

it("refreshes the plan limits of the computer a project is on when another one asks", async () => {
  const { studio, laptop } = await paired();
  const told: string[] = [];
  for (const [name, computer] of Object.entries({ studio, laptop })) {
    computer.ctx.bus.on("ws", event => { if (event.type === "host.quota_refresh") told.push(`${name} ${event.force}`); });
  }
  await laptop.remote(studio.links).refreshHostQuota(true);
  expect(told).toEqual(["studio true"]);
  // Only that one thing about the other computer's accounts can be asked for.
  expect((await laptop.links.request(studio.links.id, "/api/hosts/register", jsonRequest({ name: "Mine", platform: "macos", agents: [] }))).status).toBe(403);
});

it("renames and deletes a mix on another computer whatever its name", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 2, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]), { parent: null });
  const remote = laptop.remote(studio.links);
  for (const name of ["Teaser", "Vertical short", "16/9 cut", "50% off", "Café", "youtube"]) {
    await remote.createBranch(project.id, { name, from: version });
    await remote.renameBranch(project.id, name, name + " (2)");
    await remote.deleteBranch(project.id, name + " (2)");
  }
  expect((await studio.client.branches(project.id)).branches.map(b => b.name)).toEqual(["main"]);

  // Only a mix's own address may hold escaped characters: what a link refuses, it refuses however it is spelled.
  const at = "/api/projects/" + project.id;
  for (const [method, path] of [
    ["PUT", at + "/media/camera/%72elink"],
    ["PUT", at + "/media%2Fcamera%2Frelink"],
    ["GET", at + "/tasks/tsk_1/%70rompt"],
    ["PATCH", at + "/branches/a%2Fb/media"],
    ["PUT", at + "/branches/a/../../media/camera/relink"],
    ["PUT", at + "/branches/%2e%2e/media/camera/relink"],
    ["PATCH", "/api/settings"],
  ] as const) {
    expect((await laptop.links.request(studio.links.id, path, { method })).status, path).toBe(403);
  }
});

it("enforces peer boundary hardening: blocks YouTube/global mutations, peer hijack, future-clock wipes, and unsafe project snapshots", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Hardened" });
  const studioNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;

  // H3: YouTube routes and project-scoped global skill/style mutations cannot cross a device link.
  for (const [method, path, body] of [
    ["GET", "/api/settings/youtube", undefined],
    ["POST", `/api/projects/${project.id}/youtube/publish`, {}],
    ["GET", `/api/projects/${project.id}/youtube/uploads`, undefined],
    ["POST", `/api/projects/${project.id}/tasks/tsk_1/skill-edit`, {}],
    ["POST", `/api/projects/${project.id}/tasks/tsk_1/skill`, {}],
    ["POST", `/api/projects/${project.id}/tasks/tsk_1/style-guide-edit`, {}],
    ["POST", `/api/projects/${project.id}/tasks/tsk_1/style-guide-preview-backdrop`, {}],
  ] as const) {
    const res = await laptop.links.request(studio.links.id, path, {
      method,
      ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    expect(res.status, `${method} ${path}`).toBe(403);
    // Nothing turned away says the computer belongs to someone else: the editor owns all of them.
    expect((await res.json() as { error: { message: string } }).error.message, `${method} ${path}`).not.toMatch(/other computer|owner/i);
  }

  // H3: Peer cannot start a project move to a third-party destination device ID.
  const otherId = "11111111-1111-4111-8111-111111111111";
  const badMove = await laptop.links.request(studio.links.id, "/move/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: project.id, destination: otherId }),
  });
  expect(badMove.status).toBe(403);

  // H3: Peer WebSocket filters out local-only YouTube/quota/settings events while delivering
  // subscribed project updates and live `host.updated` model availability for the remote host.
  const remote = laptop.remote(studio.links);
  const ws = new WebSocket(remote.wsUrl());
  await once(ws, "open");
  const seen: string[] = [];
  const seenHosts: Array<{ id: string; agents: Array<{ id: string }> }> = [];
  ws.on("message", data => {
    const ev = JSON.parse(data.toString()) as { type: string; host?: { id: string; agents: Array<{ id: string }> } };
    seen.push(ev.type);
    if (ev.type === "host.updated" && ev.host) seenHosts.push(ev.host);
  });
  ws.send(JSON.stringify({ type: "subscribe", projectId: project.id }));
  await vi.waitFor(() => expect(seen).toContain("project.subscribed"));
  studio.ctx.bus.publish({ type: "youtube.connection.updated", status: { configured: true, connected: true, source: "builtin", connecting: false } });
  studio.ctx.bus.publish({ type: "render.settings.updated" });
  studio.ctx.bus.publish({ type: "host.quota_refresh", force: true });
  studio.ctx.bus.publish({ type: "devices.updated" });
  studio.ctx.bus.publish({ type: "notification", title: "Local only" });
  const regRes = await fetch(`${studio.baseUrl}/api/hosts/register`, {
    method: "POST",
    headers: { Authorization: `Bearer ${studio.token}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Mac Studio (desktop)", platform: "macos", agents: [] }),
  });
  const { host: studioHost } = await regRes.json() as { host: { id: string } };
  await fetch(`${studio.baseUrl}/api/hosts/${studioHost.id}/heartbeat`, {
    method: "POST",
    headers: { Authorization: `Bearer ${studio.token}`, "content-type": "application/json" },
    body: JSON.stringify({ agents: [{ id: "codex", installed: true, loggedIn: true, models: ["gpt-6.2-sol"] }], running: [] }),
  });
  await remote.updateProject(project.id, { name: "Hardened v2" });
  await vi.waitFor(() => expect(seen).toContain("project.updated"));
  await vi.waitFor(() => expect(seenHosts.some(h => h.id === studioHost.id && h.agents.some(a => a.id === "codex"))).toBe(true));
  expect(seen).not.toContain("youtube.connection.updated");
  expect(seen).not.toContain("render.settings.updated");
  expect(seen).not.toContain("host.quota_refresh");
  expect(seen).not.toContain("devices.updated");
  expect(seen).not.toContain("notification");
  ws.close();

  // H1: Another node cannot hijack an existing peer's device ID via /hello.
  const hijack = await fetch("http://" + studioNet.options.forward + "/hello", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-scarlet-net": studioNet.options.token,
      "x-scarlet-computer": "attacker-node",
    },
    body: JSON.stringify({ id: laptop.links.id, name: "Spoofed" }),
  });
  expect(hijack.status).toBe(403);

  // C1: Sync refuses a malicious peer trying to overwrite index.json via id="index", path="index.json".
  const origRequest = laptop.links.request.bind(laptop.links);
  const evilOrigin = "22222222-2222-4222-8222-222222222222";
  const nowMs = Date.now();
  const fakeSpy = vi.spyOn(laptop.links, "request").mockImplementation(async (peerId, path, init) => {
    if (path === "/library/index") {
      return Response.json([
        { kind: "lut", id: "index", time: nowMs, origin: evilOrigin, deleted: false },
        { kind: "skill", id: "skl_future", time: nowMs + 60 * 60_000, origin: evilOrigin, deleted: true },
      ]);
    }
    if (path === "/library/lut/index") {
      return Response.json({
        revision: { kind: "lut", id: "index", time: nowMs, origin: evilOrigin, deleted: false },
        item: { id: "index", name: "Evil", fileName: "index.json", path: "index.json", size: 2, createdAt: new Date().toISOString() },
        versions: [],
        files: [{ name: "index.json", size: 2 }],
      });
    }
    if (path === "/library/lut/index/0") return new Response("[]", { headers: { "content-length": "2" } });
    return origRequest(peerId, path, init);
  });
  await laptop.links.library.sync();
  fakeSpy.mockRestore();
  expect(listLuts(laptop.ctx)).toEqual([]);
  // Future-dated tombstone must not have been recorded.
  expect(laptop.ctx.db.prepare("SELECT 1 FROM linked_assets WHERE id='skl_future'").get()).toBeUndefined();

  // C3 + M4: Project move snapshot validation rejects queued tasks and out-of-project sourceRoot paths.
  const snap = await snapshot(studio.ctx, project.id);
  const badTaskSnap = structuredClone(snap.manifest);
  const taskCols = (laptop.ctx.db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map(c => c.name);
  const badTaskRow: Record<string, string | number | null> = Object.fromEntries(taskCols.map(c => [c, null]));
  badTaskRow.id = "tsk_evil";
  badTaskRow.project_id = project.id;
  badTaskRow.state = "queued";
  badTaskRow.json = JSON.stringify({ id: "tsk_evil", projectId: project.id, state: "queued" });
  if ("created_at" in badTaskRow) badTaskRow.created_at = new Date().toISOString();
  if ("updated_at" in badTaskRow) badTaskRow.updated_at = new Date().toISOString();
  badTaskSnap.rows.tasks = [badTaskRow];
  expect(() => laptop.ctx.db.transaction(() => installRows(laptop.ctx, badTaskSnap, {}))()).toThrow(/active or queued tasks/i);

  const badPathSnap = structuredClone(snap.manifest);
  const p0 = badPathSnap.rows.projects![0]!;
  p0.settings = JSON.stringify({ ...JSON.parse(String(p0.settings ?? "{}")), leaked: join(badPathSnap.sourceRoot, "access-token") });
  expect(() => laptop.ctx.db.transaction(() => installRows(laptop.ctx, badPathSnap, {}))()).toThrow(/outside its own folder/i);

  // Files on disk are named by these ids, so a moved project can't bring one that is a path, or two for one recording.
  const footage = (id: string, jsonId: string) => {
    const moved = structuredClone(snap.manifest);
    const cols = (laptop.ctx.db.prepare("PRAGMA table_info(media)").all() as { name: string }[]).map(c => c.name);
    moved.rows.media = [{ ...Object.fromEntries(cols.map(c => [c, null])), id, project_id: project.id, status: "ready", created_at: new Date().toISOString(),
      json: JSON.stringify({ id: jsonId, name: "a.mp4", kind: "video", path: "a.mp4" }) }];
    moved.files.push({ name: "media/a.mp4", size: 1 });
    return () => laptop.ctx.db.transaction(() => installRows(laptop.ctx, moved, {}))();
  };
  expect(footage("../../../other", "../../../other")).toThrow();
  expect(footage("med_1", "../../../other")).toThrow(/two different ids/);

  // H1: Signing out rotates device ID.
  const oldId = studio.links.id;
  await studio.links.signOut();
  expect(studio.links.id).not.toBe(oldId);
});

it("keeps a request sent from another computer off the YouTube channel connected here, however it is picked up", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Channel" });
  const away = laptop.remote(studio.links);
  const ask = { kind: "edit" as const, agent: "claude" as const, instruction: "Publish it" };
  // A request from an older agent host still has to pass the engine's check.
  const publish = async (taskId: string) => {
    const res = await fetch(`${studio.baseUrl}/api/projects/${project.id}/youtube/publish`, { method: "POST",
      headers: { authorization: "Bearer " + studio.token, "content-type": "application/json", "x-scarlet-task": taskId }, body: JSON.stringify({ title: "Cut" }) });
    return { status: res.status, text: await res.text() };
  };
  const { task: sent } = await away.createTask(project.id, ask);
  expect(await publish(sent.id)).toMatchObject({ status: 403, text: expect.stringContaining("came from another computer") });
  // Picked up again here, it is still that computer's request.
  studio.ctx.repos.tasks.put({ ...studio.ctx.repos.tasks.get(sent.id)!, state: "failed" });
  const { task: retried } = await studio.client.retryTask(sent.id);
  expect(await publish(retried.id)).toMatchObject({ status: 403, text: expect.stringContaining("came from another computer") });

  const { task: own } = await studio.client.createTask(project.id, ask);
  expect(await publish(own.id)).toMatchObject({ status: 403, text: expect.stringContaining("Only the editor") });
  // Words added to it from the other computer count as that computer's.
  studio.ctx.repos.tasks.put({ ...studio.ctx.repos.tasks.get(own.id)!, state: "waiting_for_user", question: "Public?" });
  await away.answerTask(own.id, "Yes, public");
  expect(await publish(own.id)).toMatchObject({ status: 403, text: expect.stringContaining("came from another computer") });
});

it("survives a malformed link token and a reply with no end", async () => {
  const { studio, laptop, account } = await paired();
  const net = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;
  // As many characters as the real token, and more bytes.
  const token = "é".repeat(net.options.token.length);
  const [host, port] = net.options.forward.split(":") as [string, string];
  const socket = connect(+port, host);
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write(Buffer.from(`GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-scarlet-computer: node\r\nx-scarlet-net: ${token}\r\n\r\n`, "latin1"));
  await once(socket, "close", { signal: AbortSignal.timeout(30_000) });
  expect((await studio.client.createProject({ name: "Still here" })).project.name).toBe("Still here");

  let sent = 0;
  const endless = () => new Response(new ReadableStream({ pull(c) { sent += 1 << 20; c.enqueue(new Uint8Array(1 << 20).fill(32)); } }));
  await expect(readReply(endless())).rejects.toThrow("too large");
  expect(sent).toBeLessThan(16 << 20);
  expect(laptop.links.peers()).toHaveLength(1);
});

it("keeps running when a window's live connection is cut off while the other computer is still being reached", async () => {
  const { studio, laptop } = await paired();
  // Only the live connection is reached this way, so nothing the computers do by themselves takes its place.
  const links = laptop.links as unknown as { connection(id: string): Promise<Socket> };
  const connection = links.connection.bind(links);
  let reach = () => {};
  const reached = new Promise<void>(resolve => { reach = resolve; });
  const reaching = new Promise<void>(resolve => {
    vi.spyOn(links, "connection").mockImplementationOnce(async id => { resolve(); await reached; return connection(id); });
  });
  const live = new URL(`/api/devices/to/${studio.links.id}/ws?token=${laptop.token}`, laptop.baseUrl);
  // What would have stopped the engine: cli.ts exits on it.
  const crashes: unknown[] = [];
  const crashed = (error: unknown) => { crashes.push(error); };
  process.on("uncaughtException", crashed);
  try {
    const window = connect(Number(live.port), live.hostname);
    await once(window, "connect");
    window.write(`GET ${live.pathname}${live.search} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
    await reaching;
    // As the system does when the program holding it is ended.
    window.resetAndDestroy();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(crashes).toEqual([]);
  } finally {
    process.off("uncaughtException", crashed);
    reach();
  }
  // The window that takes its place gets through.
  const next = new WebSocket(live.href.replace(/^http/, "ws"));
  await once(next, "open");
  next.terminate();
});

it("drops a check on another computer that is still under way when Scarlet closes", async () => {
  const { studio, laptop } = await paired();
  await laptop.ctx.close();
  laptop.ctx.close = async () => {}; // The clean-up closes it too.
  // The database is closed by now: a check that fell through to here read it and failed outside any request.
  await expect(laptop.links["verifyPeer"]("node", studio.links.id, { showReconnecting: true })).resolves.toBe(false);
});

it("logs a routine check on the linked computers that fails, and keeps running", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stray = vi.fn();
  process.on("unhandledRejection", stray); // Scarlet's engine stops on one.
  try {
    const { studio, laptop } = await paired();
    const { db } = laptop.ctx;
    // What changed about the studio since can't be saved while the library's drive is in trouble.
    db.exec(`UPDATE device_peers SET requires_approval=1;
      CREATE TRIGGER trouble BEFORE UPDATE OF requires_approval ON device_peers BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(() => expect(laptop.logs).toContainEqual(expect.stringMatching(/^\[devices\] Couldn’t finish work for linked computers\. .*disk I\/O error/)));
    await new Promise(resolve => setImmediate(resolve));
    expect(stray).not.toHaveBeenCalled();
    db.exec("DROP TRIGGER trouble");
    await laptop.links.refresh();
    expect(laptop.links.peers()).toMatchObject([{ id: studio.links.id, online: true }]);
  } finally {
    process.off("unhandledRejection", stray);
    vi.useRealTimers();
  }
});

it.each(["files on their way here", "files being sent", "a project being moved", "a change to the library", "the models they offer"])("logs routine work on %s that fails, and keeps running", async what => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stray = vi.fn();
  process.on("unhandledRejection", stray); // Scarlet's engine stops on one, as it does on an error thrown in a timer.
  try {
    const { studio, laptop } = await paired();
    const { project } = await laptop.client.createProject({ name: "Interview" });
    const { ctx: { db }, links } = laptop;
    // Another Scarlet holds the library for longer than a save waits.
    const lock = (save: string) => db.exec(`CREATE TRIGGER locked BEFORE ${save} BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
    const failure = "database is locked";
    let left = "", unlock = () => { db.exec("DROP TRIGGER locked"); };
    if (what === "files on their way here") {
      // The computer that was sending them is no longer linked, so nothing waits for them any more.
      left = "files_on_the_way";
      db.prepare("INSERT INTO files_on_the_way(id,project_id,peer,since,sent,total,imports) VALUES(?,?,?,?,0,1,'[]')")
        .run(crypto.randomUUID(), project.id, crypto.randomUUID(), new Date().toISOString());
      lock("DELETE ON files_on_the_way");
      vi.advanceTimersByTime(2_000);
    } else if (what === "files being sent") {
      // An engine that has gone was sending them. Its last one had arrived.
      left = "linked_sends";
      const id = crypto.randomUUID();
      db.prepare("INSERT INTO linked_sends(id,job,worker) VALUES(?,?,NULL)")
        .run(id, JSON.stringify({ id, projectId: project.id, destination: studio.links.id, paused: false, items: [] }));
      lock("UPDATE OF worker ON linked_sends");
      vi.advanceTimersByTime(15_000);
    } else if (what === "a project being moved") {
      left = "linked_outgoing";
      const away = vi.spyOn(links, "request").mockRejectedValue(new HttpError(503, "device_offline", "That computer isn’t reachable right now."));
      const mend = unlock;
      unlock = () => { away.mockRestore(); mend(); };
      lock("UPDATE OF worker ON linked_outgoing");
      links.moves.start(project.id, studio.links.id);
    } else if (what === "the models they offer") {
      const unread = vi.spyOn(links, "peers").mockImplementation(() => { throw new Error(failure); });
      unlock = () => { unread.mockRestore(); };
      vi.advanceTimersByTime(10_000);
    } else {
      links.library.notifyLocalChange();
      const unread = vi.spyOn(links, "enabled").mockImplementation(() => { throw new Error(failure); });
      unlock = () => { unread.mockRestore(); };
    }
    await vi.waitFor(() => expect(laptop.logs).toContainEqual(expect.stringMatching(new RegExp(`^\\[devices\\] Couldn’t finish work for linked computers\\. .*${failure}`))), { timeout: 5_000 });
    await new Promise(resolve => setImmediate(resolve));
    expect(stray).not.toHaveBeenCalled();
    unlock();
    // The next round finishes the work.
    if (left) await vi.waitFor(() => {
      vi.advanceTimersByTime(15_000);
      expect(db.prepare(`SELECT count(*) AS n FROM ${left}`).get()).toEqual({ n: 0 });
    }, { timeout: 15_000, interval: 200 });
  } finally {
    process.off("unhandledRejection", stray);
    vi.useRealTimers();
  }
});

it("clears previously linked computers on sign-out so signing back in on one computer does not resurface them", async () => {
  const { studio, laptop, account } = await paired();
  await studio.client.createProject({ name: "Studio interview" });
  expect((await laptop.links.catalogs())[0]).toMatchObject({ online: true, projects: [{ name: "Studio interview" }] });
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, projects: 1 }]);

  // Sign out on laptop: previously linked peers and their cached catalogs are cleared immediately.
  expect(await laptop.links.signOut()).toMatchObject({ state: "off", peers: [] });
  expect(laptop.links.peers()).toEqual([]);
  expect(await laptop.links.catalogs()).toEqual([]);

  // Later signing back in on just this one computer (no other computer in the account) stays single-device.
  const studioNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;
  studioNet.signedIn = false;
  expect(await laptop.links.signIn()).toMatchObject({ state: "on", peers: [] });
  expect(laptop.links.peers()).toEqual([]);
  expect(await laptop.links.catalogs()).toEqual([]);
});

it.each([null, "desktop"])("opens a remote project at startup and refreshes its cached computer type (%s)", async savedKind => {
  const account = new Account();
  account.approve = true;
  // Initialize the two independent libraries together. Use the suite's
  // integration-test budget for cold starts on Windows.
  const [studio, laptop] = await Promise.all([
    machine("Mac Studio", account, "editor", "mac-studio"),
    machine("MacBook Pro", account),
  ]);
  await Promise.all([studio.links.signIn(), laptop.links.signIn()]);
  await vi.waitFor(async () => {
    await Promise.all([studio.links.refresh(), laptop.links.refresh()]);
    expect(laptop.links.peers().some(p => p.id === studio.links.id && p.online)).toBe(true);
  }, { timeout: 5000 });

  // Simulate restarting the local laptop engine while signed in: the same Tailscale node comes back up and a remote
  // project request arrives immediately before the constructor's background `start()` finishes initializing `this.net`.
  const laptopNode = [...account.computers.values()].find(c => c.options.hostname === "scarlet-macbook-pro")!;
  laptop.ctx.db.prepare("UPDATE device_peers SET kind=? WHERE id=?").run(savedKind, studio.links.id);
  const restartedLinks = new DeviceLinks(laptop.ctx, laptop.links.localPort, {
    name: "MacBook Pro", kind: "laptop",
    net: () => laptopNode,
  });
  const reply = await restartedLinks.request(studio.links.id, "/api/projects");
  expect(reply.status).toBe(200);
  await vi.waitFor(() => expect(restartedLinks.peers()).toMatchObject([{ id: studio.links.id, kind: "mac-studio" }]), { timeout: 5000 });
});

it("stops waiting for a Scarlet that crashed when the one running in its place answers", async () => {
  const { studio, laptop, account } = await paired();
  account.keepsPlaces = true;
  const { links } = laptop, { id } = studio.links, asked: string[] = [];
  const listen = (to: DeviceLinks, answer?: Promise<Response>) => {
    const engine = to as unknown as { receive(req: Request, node: string): Promise<Response> }, receive = engine.receive.bind(to);
    vi.spyOn(engine, "receive").mockImplementation((req, node) => {
      const { pathname } = new URL(req.url);
      if (pathname.startsWith("/api/tasks") || pathname.startsWith("/api/skills")) asked.push(pathname);
      return answer ?? receive(req, node);
    });
  };
  // The first goes over a connection used before. One of those that broke is otherwise asked again.
  await (await links.request(id, "/ping")).json();
  // It takes a request and never answers. Nothing closes the connection the answer was to come on.
  listen(studio.links, new Promise(() => {}));
  const waiting = [links.request(id, "/api/tasks", { method: "POST", body: "{}" }), links.request(id, "/api/skills")];
  let settled = 0;
  for (const request of waiting) void request.catch(() => {}).finally(() => { settled++; });
  await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 5_000 });

  const { size } = account.computers, crashed = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;
  const recheck = vi.spyOn(links as unknown as { recheck(): void }, "recheck").mockImplementation(() => {});
  try {
    // Starting again takes longer than an answer does.
    await new Promise(resolve => setTimeout(resolve, 500));
    listen(new DeviceLinks(studio.ctx, studio.links.localPort, { name: "Mac Studio", kind: "mac-studio", net: account.factory("editor") }));
    await vi.waitFor(() => expect(account.computers.get(crashed.node)).not.toBe(crashed), { timeout: 10_000 });
    expect([account.computers.size, settled]).toEqual([size, 0]);
  } finally { recheck.mockRestore(); }
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await vi.waitFor(async () => {
      // Its next check on that computer.
      vi.setSystemTime(Date.now() + 20_000);
      await links.refresh();
      expect(settled).toBe(2);
    }, { timeout: 15_000, interval: 200 });
  } finally { vi.useRealTimers(); }
  const failed = { status: "rejected", reason: { status: 503, code: "device_offline" } };
  expect(await Promise.allSettled(waiting)).toMatchObject([failed, failed]);
  // It may have done them before it crashed, so whoever asked decides whether to ask again.
  expect(asked).toHaveLength(2);
  expect(links.peers()).toMatchObject([{ id, online: true }]);
  expect((await links.request(id, "/api/skills")).status).toBe(200);
});

it("keeps a connection made just after the other Scarlet started when the clock there runs a little slower", async () => {
  const { studio, laptop, account } = await paired();
  const there = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;
  const engine = studio.links as unknown as { receive(req: Request, node: string): Promise<Response> }, receive = engine.receive.bind(studio.links);
  let answer = () => {}, asked = false;
  const held = new Promise<void>(resolve => { answer = resolve; });
  vi.spyOn(engine, "receive").mockImplementation(async (req, node) => {
    if (new URL(req.url).pathname === "/api/skills") { asked = true; await held; }
    return receive(req, node);
  });
  const waiting = laptop.links.request(studio.links.id, "/api/skills");
  waiting.catch(() => {});
  await vi.waitFor(() => expect(asked).toBe(true), { timeout: 5_000 });
  // After a day, the other computer has counted 10 s less.
  const now = performance.now.bind(performance), clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 86_400_000);
  try {
    there.startedAt += 10_000;
    expect((await laptop.links.request(studio.links.id, "/ping")).status).toBe(200);
    answer();
    expect((await waiting).status).toBe(200);
  } finally { clock.mockRestore(); }
});

it("reuses persistent keep-alive connections, retries stale sockets, resists transient blips, and reports reconnecting during startup", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Keep-alive test" });
  const nets = [...account.computers.values()];
  const studioNet = nets.find(c => c.options.hostname === "scarlet-mac-studio")!;
  const laptopNet = nets.find(c => c.options.hostname === "scarlet-macbook-pro")!;

  // 1. Multiple requests reuse the same keep-alive socket instead of dialing a brand new connection each time.
  const dialSpy = vi.spyOn(laptopNet, "dial");
  const remote = laptop.remote(studio.links);
  await remote.projects();
  await remote.projects();
  await remote.projects();
  // At most one: pairing's own first look may already have opened the pooled socket these reuse.
  expect(dialSpy.mock.calls.length).toBeLessThanOrEqual(1);

  // 2. When the remote closes an idle pooled socket, the next request transparently retries on a fresh socket
  //    without throwing or flipping the peer offline.
  for (const s of (studioNet as unknown as { servers: Server[] }).servers) s.closeIdleConnections();
  await new Promise(r => setTimeout(r, 20));
  expect((await remote.projects()).projects.map(p => p.name)).toContain("Keep-alive test");
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);

  // 3. A client-aborted request (e.g. leaving a remote project to go back to Projects) never marks the peer offline.
  const ctrl = new AbortController();
  const origDial = laptopNet.dial.bind(laptopNet);
  let abortHit = false;
  dialSpy.mockImplementationOnce(async (ip: string) => {
    abortHit = true;
    setTimeout(() => ctrl.abort(), 10);
    await new Promise(r => setTimeout(r, 150));
    return origDial(ip);
  });
  // Force a fresh socket by closing pooled connections on the client first.
  (laptop.links as unknown as { dropPeerConnections(node: string): void }).dropPeerConnections(studioNet.node);
  const pending = laptop.links.request(studio.links.id, "/api/projects", { signal: ctrl.signal });
  await expect(pending).rejects.toThrow();
  expect(abortHit).toBe(true);
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);
  dialSpy.mockRestore();

  // 4. A single failing /api/projects call while the peer still answers /ping keeps it online with cached projects.
  await laptop.links.catalogs();
  const reqOrig = laptop.links.request.bind(laptop.links);
  const failProjects = vi.spyOn(laptop.links, "request").mockImplementation(async (peerId, path, init) => {
    if (path === "/api/projects") throw new Error("remote projects busy");
    return reqOrig(peerId, path, init);
  });
  const catalogsAfterBlip = await laptop.links.catalogs();
  failProjects.mockRestore();
  expect(catalogsAfterBlip).toMatchObject([{ name: "Mac Studio", online: true, status: "online", projects: [{ id: project.id }] }]);

  // 5. Tailscale control-plane flicker (peer.online = false) while the peer still answers directly keeps it online.
  const statusOrig = laptopNet.status.bind(laptopNet);
  laptopNet.status = async () => {
    const st = await statusOrig();
    return { ...st, peers: st.peers.map(p => ({ ...p, online: false })) };
  };
  await laptop.links.refresh();
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);
  laptopNet.status = statusOrig;

  // 6. Stale-while-revalidate catalogs({ allowStale: true }) returns immediately and updates via devices.updated WS event.
  const localWs = new WebSocket(laptop.client.wsUrl());
  await once(localWs, "open");
  const localEvents: string[] = [];
  localWs.on("message", data => {
    const ev = JSON.parse(data.toString()) as { type: string };
    localEvents.push(ev.type);
  });
  await studio.client.updateProject(project.id, { name: "Updated remotely" });
  laptop.links.invalidateCatalog(studio.links.id);
  const immediate = await laptop.links.catalogs({ allowStale: true });
  expect(immediate).toMatchObject([{ name: "Mac Studio", online: true, status: "online", projects: [{ name: "Keep-alive test" }] }]);
  await vi.waitFor(() => expect(localEvents).toContain("devices.updated"), { timeout: 5000 });
  const refreshed = await laptop.links.catalogs({ allowStale: true });
  expect(refreshed).toMatchObject([{ name: "Mac Studio", online: true, status: "online", projects: [{ name: "Updated remotely" }] }]);

  // 7. Clean startup ("Starting" with no error) reports status: "reconnecting" rather than "offline",
  //    and pushes devices.updated when it finishes reaching "Running".
  localEvents.length = 0;
  laptopNet.status = async () => ({ state: "Starting", peers: [] });
  (laptop.links as unknown as { startedAt: number }).startedAt = Date.now();
  expect(await laptop.links.view()).toMatchObject({
    state: "starting",
    peers: [{ name: "Mac Studio", online: false, status: "reconnecting" }],
  });
  expect(await laptop.links.catalogs({ allowStale: true })).toMatchObject([
    { name: "Mac Studio", online: false, status: "reconnecting", projects: [{ name: "Updated remotely" }] },
  ]);
  laptopNet.status = statusOrig;
  await laptop.links.refresh();
  await vi.waitFor(() => expect(localEvents).toContain("devices.updated"), { timeout: 5000 });
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);

  // 8. Incoming traffic from a peer immediately clears any stale unreachable state.
  (laptop.links as unknown as { unreachable: Map<string, number> }).unreachable.set(studioNet.node, Date.now());
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: false, status: "offline" }]);
  await studio.links.request(laptop.links.id, "/ping");
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);

  localWs.close();
});

it("stays awake while linked to another computer, unless the editor turns it off, and only they can",async()=>{
  const account=new Account(); account.approve=true;
  const studio=await machine("Mac Studio",account), laptop=await machine("MacBook Pro",account);
  const awake=async(m:typeof studio)=>(await (await fetch(m.baseUrl+"/api/devices/keep-awake",{headers:{authorization:"Bearer "+m.token}})).json()) as {awake:boolean};
  // Not signed in, or signed in with no other computer yet: nothing to stay awake for.
  expect(await awake(studio)).toEqual({awake:false});
  await studio.links.signIn();
  expect(studio.links.keepAwake()).toBe(false);
  await laptop.links.signIn();
  await linked(studio.links,laptop.links);
  // On by default once there is another computer to be reached from.
  expect(await studio.links.view()).toMatchObject({state:"on",stayAwake:true});
  expect(await awake(studio)).toEqual({awake:true});
  // The editor's choice, kept across a restart of the engine.
  const off=await fetch(studio.baseUrl+"/api/devices/stay-awake",{method:"PUT",headers:{authorization:"Bearer "+studio.token,"content-type":"application/json"},body:JSON.stringify({on:false})});
  expect(await off.json()).toMatchObject({state:"on",stayAwake:false});
  expect(await awake(studio)).toEqual({awake:false});
  expect(studio.ctx.db.prepare("SELECT stay_awake FROM device_link").get()).toEqual({stay_awake:0});
  await studio.links.setStayAwake(true);
  // The other computer can't change it.
  const remote=await fetch(laptop.baseUrl+"/api/devices/to/"+studio.links.id+"/api/devices/stay-awake",{method:"PUT",headers:{authorization:"Bearer "+laptop.token,"content-type":"application/json"},body:JSON.stringify({on:false})});
  expect(remote.ok).toBe(false);
  expect(studio.links.stayAwake()).toBe(true);
  // Signing out lets the computer sleep again.
  await studio.links.signOut();
  expect(await awake(studio)).toEqual({awake:false});
});

it("remembers a linked computer’s last build offline without offering its cached update", async () => {
  const { studio, laptop } = await paired();
  const installed = { appVersion: "1.4.0", version: "a".repeat(40), release: false };
  studio.links.updates.report({ ...installed, ready: "b".repeat(40) });
  expect(await laptop.links.updates.others()).toMatchObject([{ ...installed, ready: "b".repeat(40) }]);
  const peers = laptop.links.peers();
  const offline = vi.spyOn(laptop.links, "peers").mockReturnValue(peers.map(peer => ({ ...peer, online: false, status: "offline" })));
  try {
    const coordinator = new AppUpdates(laptop.links);
    const [remembered] = await coordinator.others();
    expect(remembered).toMatchObject({ ...installed, unavailable: "offline" });
    expect(remembered?.ready).toBeUndefined();
    expect((await coordinator.restart()).failures).toEqual([]);
  } finally { offline.mockRestore(); }
  studio.links.updates.report({ version: "1.6.0", release: true });
  expect(await laptop.links.updates.others()).toEqual([expect.objectContaining({ version: "1.6.0", release: true })]);
});

it("shares live preparation progress without caching it or offering an older update", async () => {
  const { studio, laptop } = await paired();
  const installed = { version: "1.3.0", release: true };
  const building = { revision: "1.5.0", done: 0, step: 0, stepStarted: 0, stepSeconds: 0 };
  const report = async (done: number, ready?: string) => {
    const response = await fetch(studio.baseUrl + "/api/devices/app-update", {
      method: "PUT", headers: { authorization: "Bearer " + studio.token, "content-type": "application/json" },
      body: JSON.stringify({ ...installed, ready, building: { ...building, done } }),
    });
    expect(response.ok).toBe(true);
    return (await laptop.links.updates.others())[0];
  };
  expect(await report(0)).toMatchObject({ preparingPercent: 0 });
  const underway = await report(0.42, "1.4.0");
  expect(underway).toMatchObject({ preparingPercent: 42 });
  expect(underway?.ready).toBeUndefined();
  expect(studio.links.updates.current()).not.toHaveProperty("building");
  expect(() => studio.links.updates.ask("1.4.0")).toThrow(/no longer ready/);
  expect(await report(1)).toMatchObject({ preparingPercent: 99 });
  const peers = laptop.links.peers();
  const offline = vi.spyOn(laptop.links, "peers").mockReturnValue(peers.map(peer => ({ ...peer, online: false, status: "offline" })));
  try {
    const [remembered] = await laptop.links.updates.others();
    expect(remembered).toMatchObject({ ...installed, unavailable: "offline" });
    expect(remembered?.preparingPercent).toBeUndefined();
  } finally { offline.mockRestore(); }
  const ready = await report(1, "1.5.0");
  expect(ready?.preparingPercent).toBeUndefined();
  expect(ready?.ready).toBe("1.5.0");
});

it("sends a fresh check to every linked app without asking any to restart", async () => {
  const { studio, laptop, account } = await paired();
  const mini = await machine("Mac mini", account);
  await mini.links.signIn();
  await linked(mini.links, laptop.links);
  const release = { version: "1.4.0", release: true };
  const local = { version: "abcdef1", appVersion: "1.4.0", release: false };
  const report = async (machine: typeof studio, body: object) => {
    const response = await fetch(machine.baseUrl + "/api/devices/app-update", {
      method: "PUT", headers: { authorization: "Bearer " + machine.token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return await response.json() as { restart: string | null; check?: string };
  };
  await report(studio, release);
  await report(mini, local);
  await laptop.links.updates.others();
  expect(await report(studio, release)).toEqual({ restart: null });
  const check = async () => {
    const response = await fetch(laptop.baseUrl + "/api/devices/updates/check", {
      method: "POST", headers: { authorization: "Bearer " + laptop.token },
    });
    expect(response.ok).toBe(true);
    return (await response.json() as { computers: { check?: string }[] }).computers;
  };
  expect((await check()).map(c => c.check)).toEqual(["checking", "checking"]);
  const a = await report(studio, release), b = await report(mini, local);
  for (const answer of [a, b]) expect(answer).toEqual({ restart: null, check: expect.any(String) });
  await check();
  expect(await report(mini, local)).toEqual({ restart: null });
  await report(studio, { ...release, checked: { id: a.check, result: "current" } });
  await report(mini, { ...local, checked: { id: b.check, result: "available" } });
  expect(await laptop.links.updates.others()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: studio.links.id, check: "current" }),
    expect.objectContaining({ id: mini.links.id, check: "available" }),
  ]));
  await check();
  const newer = await report(studio, release);
  expect(newer.check).not.toBe(a.check);
  await report(studio, { ...release, checked: { id: a.check, result: "current" } });
  expect(studio.links.updates.current()?.check).toBe("checking");
  await report(studio, { ...release, checked: { id: newer.check, result: "failed" } });
  expect(studio.links.updates.current()?.check).toBe("failed");
  await report(studio, { ...release, version: "1.5.0" });
  expect(studio.links.updates.current()?.check).toBeUndefined();
});

it("updates the editor's other computers from this one: lists what each has ready and restarts them into it", async () => {
  const { studio, laptop } = await paired();
  const call = async (m: typeof studio, method: string, path: string, body?: unknown) => {
    const res = await fetch(m.baseUrl + "/api/devices" + path, { method, headers: { authorization: "Bearer " + m.token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };
  const report = (m: typeof studio, update: object) => call(m, "PUT", "/app-update", update);
  // All linked computers are listed, even before the first report and with nothing to install.
  const identity = { id: studio.links.id, name: "Mac Studio", kind: "mac-studio" };
  const localIdentity = { id: laptop.links.id, name: "MacBook Pro", kind: "laptop" };
  expect((await call(laptop, "GET", "/self")).body).toEqual(localIdentity);
  const initialUpdates = (await call(laptop, "GET", "/updates")).body;
  expect(initialUpdates.device).toEqual(localIdentity);
  const list = async () => (await call(laptop, "GET", "/updates")).body.computers;
  expect(initialUpdates.computers).toEqual([{ ...identity, unavailable: "unreported", release: false }]);
  expect((await report(studio, { version: "1.4.0", release: true })).body).toEqual({ restart: null });
  expect(await list()).toEqual([{ ...identity, version: "1.4.0", release: true }]);
  expect((await call(laptop, "POST", "/updates/restart", {})).body.failures).toEqual([]);
  expect((await call(laptop, "POST", "/updates/restart", { ids: [studio.links.id] })).body.failures).toHaveLength(1);
  // Once it has one ready, the other computer sees it.
  await report(studio, { version: "1.4.0", ready: "1.5.0", release: true });
  const listed = (await call(laptop, "GET", "/updates")).body.computers;
  expect(listed).toEqual([{ ...identity, version: "1.4.0", ready: "1.5.0", release: true }]);
  // The other computer can't speak for this one's app.
  const forged = await fetch(laptop.baseUrl + "/api/devices/to/" + studio.links.id + "/api/devices/app-update", { method: "PUT",
    headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" }, body: JSON.stringify({ version: "1.4.0", release: true }) });
  expect(forged.ok).toBe(false);
  // Restarting it from the laptop: the studio's app hears of it on its next report, once.
  const asked = (await call(laptop, "POST", "/updates/restart", {})).body.computers;
  expect(asked).toEqual([expect.objectContaining({ id: studio.links.id, ready: "1.5.0", restarting: true })]);
  expect((await report(studio, { version: "1.4.0", ready: "1.5.0", release: true })).body).toEqual({ restart: "1.5.0", expiresAt: expect.any(Number) });
  expect((await report(studio, { version: "1.4.0", ready: "1.5.0", release: true })).body).toEqual({ restart: null });
  // A fresh coordinator reads the request after this computer also restarts.
  expect(await new AppUpdates(laptop.links).others()).toMatchObject([{ id: studio.links.id, restarting: true }]);
  // The target only becomes the installed version after the app confirms it.
  expect(await list()).toMatchObject([{ version: "1.4.0", restarting: true }]);
  await report(studio, { version: "1.5.0", release: true });
  expect(await list()).toEqual([{ ...identity, version: "1.5.0", release: true }]);
  // One that can't install by itself says why, and isn't asked.
  await report(studio, { version: "1.5.0", ready: "1.6.0", release: true, blocked: "Ubuntu asks for your password on Mac Studio." });
  expect((await call(laptop, "POST", "/updates/restart", { ids: [studio.links.id] })).body.computers)
    .toEqual([expect.objectContaining({ ready: "1.6.0", blocked: "Ubuntu asks for your password on Mac Studio." })]);
  expect((await report(studio, { version: "1.5.0", ready: "1.6.0", release: true })).body).toEqual({ restart: null });
  // An install that failed there says so here, and a restart asked for an update that's gone is refused.
  await report(studio, { version: "1.5.0", ready: "1.6.0", release: true, error: "The installer couldn’t replace Scarlet." });
  expect((await call(laptop, "GET", "/updates")).body.computers).toEqual([expect.objectContaining({ error: "The installer couldn’t replace Scarlet." })]);
  expect(() => studio.links.updates.ask("1.7.0")).toThrow(/no longer ready/);

  studio.links.updates.ask("1.6.0");
  const later = Date.now() + 3_600_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  try {
    expect(studio.links.updates.report({ version: "1.5.0", ready: "1.6.0", release: true })).toEqual({ restart: null });
  } finally { clock.mockRestore(); }

  // The target drops offline during the request and is missing from subsequent scans.
  const request = laptop.links.request.bind(laptop.links);
  let lost = false;
  const transport = vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    if (path === "/app-update/restart") lost = true;
    if (lost) throw new Error("Connection lost.");
    return request(id, path, ...rest);
  });
  try {
    const offer = { id: studio.links.id, ready: "1.6.0", release: true };
    const result = await call(laptop, "POST", "/updates/restart", { ids: [offer.id], offers: [offer] });
    expect(result.body.failures).toEqual([{ id: offer.id, name: "Mac Studio", error: "Connection lost." }]);
    expect(await new AppUpdates(laptop.links).others()).toMatchObject([{ id: offer.id, error: "Connection lost." }]);
  } finally { transport.mockRestore(); }
}, process.platform === "win32" ? 180_000 : 60_000);

it("lets a failed restart go once that computer has moved on from the update it was about", async () => {
  const { studio, laptop } = await paired();
  const identity = { id: studio.links.id, name: "Mac Studio", kind: "mac-studio" };
  const saved = () => (laptop.ctx.db.prepare("SELECT update_request FROM device_peers WHERE id=?").get(studio.links.id) as { update_request: string | null }).update_request;
  const dirty = "Save your changes on that computer before restarting.";
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true });
  expect((await laptop.links.updates.restart([studio.links.id])).failures).toEqual([]);
  expect(studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true })).toMatchObject({ restart: "1.5.0" });
  // It didn't happen there, and says why here.
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, error: dirty });
  expect(await laptop.links.updates.others()).toEqual([{ ...identity, version: "1.4.0", ready: "1.5.0", release: true, error: dirty }]);
  // While a newer update is prepared there, the failure still says what happened.
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, error: dirty,
    building: { revision: "1.6.0", done: 0.5, step: 0, stepStarted: 0, stepSeconds: 0 } });
  expect(await laptop.links.updates.others()).toMatchObject([{ preparingPercent: 50, error: dirty }]);
  // The editor updated it there directly: the old offer and its failure are gone for good.
  studio.links.updates.report({ version: "1.6.0", release: true });
  expect(await laptop.links.updates.others()).toEqual([{ ...identity, version: "1.6.0", release: true }]);
  expect(saved()).toBeNull();
  expect(await new AppUpdates(laptop.links).others()).toEqual([{ ...identity, version: "1.6.0", release: true }]);

  // A restart refused because the offer changed there in the meantime: the newer offer stands, without the old failure.
  studio.links.updates.report({ version: "1.6.0", ready: "1.7.0", release: true });
  const stale = { id: studio.links.id, ready: "1.6.5", release: true };
  const refused = await laptop.links.updates.restart([stale.id], [stale]);
  expect(refused.failures).toEqual([{ id: stale.id, name: "Mac Studio", error: "Couldn’t confirm the selected update on that computer." }]);
  expect(refused.computers).toEqual([{ ...identity, version: "1.6.0", ready: "1.7.0", release: true }]);
  expect(saved()).toBeNull();

  // One that didn't answer keeps its failure while it still offers the same update, and loses it once it moves on.
  const request = laptop.links.request.bind(laptop.links);
  const transport = vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    if (path === "/app-update/restart") throw new Error("Connection lost.");
    return request(id, path, ...rest);
  });
  try {
    expect((await laptop.links.updates.restart([studio.links.id])).failures).toEqual([{ id: studio.links.id, name: "Mac Studio", error: "Connection lost." }]);
  } finally { transport.mockRestore(); }
  expect(await laptop.links.updates.others()).toEqual([{ ...identity, version: "1.6.0", ready: "1.7.0", release: true, error: "Connection lost." }]);
  studio.links.updates.report({ version: "1.6.0", ready: "1.8.0", release: true });
  expect(await laptop.links.updates.others()).toEqual([{ ...identity, version: "1.6.0", ready: "1.8.0", release: true }]);
  expect(saved()).toBeNull();
});

it("delivers a restart the editor asked for even when a newer update starts preparing there first", async () => {
  const { studio, laptop } = await paired();
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true });
  expect(await laptop.links.updates.restart([studio.links.id])).toMatchObject({ failures: [], computers: [{ restarting: true }] });
  const building = { revision: "1.6.0", done: 0.1, step: 0, stepStarted: 0, stepSeconds: 0 };
  expect(studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, building }))
    .toEqual({ restart: "1.5.0", expiresAt: expect.any(Number) });
  expect(studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, building })).toEqual({ restart: null });
  // Still under way here, and it settles once that computer opens on what was asked.
  expect(await laptop.links.updates.others()).toMatchObject([{ restarting: true, ready: "1.5.0" }]);
  studio.links.updates.report({ version: "1.5.0", release: true, building });
  expect(await laptop.links.updates.others()).toMatchObject([{ version: "1.5.0", preparingPercent: 10 }]);
  expect((await laptop.links.updates.others())[0]?.restarting).toBeUndefined();
});

it("forgets the last failed restart once another is asked, also while a manual check is under way", async () => {
  const { studio, laptop } = await paired();
  const failed = "Save your changes on that computer before restarting.";
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, error: failed });
  expect(studio.links.updates.askCheck()).toMatchObject({ check: "checking", error: failed });
  studio.links.updates.ask("1.5.0");
  expect(studio.links.updates.current()).toMatchObject({ check: "checking" });
  expect(studio.links.updates.current()?.error).toBeUndefined();
  // Asked from the other computer, it reads as restarting there rather than the old failure.
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, error: failed });
  studio.links.updates.askCheck();
  const asked = await laptop.links.updates.restart([studio.links.id]);
  expect(asked.failures).toEqual([]);
  expect(asked.computers).toMatchObject([{ id: studio.links.id, ready: "1.5.0", restarting: true }]);
});

it("keeps an online computer’s ready update across brief poll failures, without reusing it for checks, offline peers or restarts", async () => {
  const { studio, laptop } = await paired();
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true });
  expect(await laptop.links.updates.others()).toMatchObject([{ id: studio.links.id, ready: "1.5.0" }]);

  const original = laptop.links.request.bind(laptop.links);
  let fail = true;
  const transport = vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    if (fail && path === "/app-update") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    return original(id, path, ...rest);
  });
  try {
    // Up to two transient passive-poll timeouts keep the last known ready state so the update icon does not flicker.
    expect(await laptop.links.updates.others()).toMatchObject([{ id: studio.links.id, ready: "1.5.0" }]);
    expect(await laptop.links.updates.others()).toMatchObject([{ id: studio.links.id, ready: "1.5.0" }]);
    // A third consecutive failure clears it.
    expect((await laptop.links.updates.others())[0]).toMatchObject({ id: studio.links.id, unavailable: "unreported" });
    expect((await laptop.links.updates.others())[0]?.ready).toBeUndefined();

    // Recover, then confirm restart() and manual check always read live status rather than the grace entry.
    fail = false;
    expect(await laptop.links.updates.others()).toMatchObject([{ id: studio.links.id, ready: "1.5.0" }]);
    fail = true;
    const offer = { id: studio.links.id, ready: "1.5.0", release: true };
    const restarted = await laptop.links.updates.restart([studio.links.id], [offer]);
    expect(restarted.failures).toHaveLength(1);
    expect(restarted.computers[0]?.unavailable).toBe("unreported");

    // Going offline clears immediately even after a single fresh read.
    fail = false;
    studio.links.updates.report({ version: "1.4.0", ready: "1.6.0", release: true });
    expect(await laptop.links.updates.others()).toMatchObject([{ id: studio.links.id, ready: "1.6.0" }]);
    const peers = laptop.links.peers();
    const offline = vi.spyOn(laptop.links, "peers").mockReturnValue(peers.map(peer => ({ ...peer, online: false, status: "offline" })));
    try {
      const [down] = await laptop.links.updates.others();
      expect(down?.unavailable).toBe("offline");
      expect(down?.ready).toBeUndefined();
    } finally { offline.mockRestore(); }

    // An explicit report without `ready` clears immediately on the next poll.
    studio.links.updates.report({ version: "1.6.0", release: true });
    const [updated] = await laptop.links.updates.others();
    expect(updated?.ready).toBeUndefined();
    expect(updated?.version).toBe("1.6.0");
  } finally { transport.mockRestore(); }
});

it("stops only sends to the project and computer that confirmed Trash, even after Undo", async () => {
  const { studio, laptop, account } = await paired();
  const other = await machine("Office", account);
  await other.links.signIn();
  await linked(other.links, laptop.links);
  const { project } = await studio.client.createProject({ name: "Interview" });
  other.ctx.repos.projects.insert({ ...createProject("Same ID"), id: project.id });
  const { project: keep } = await studio.client.createProject({ name: "Keep" });
  const file = join(laptop.root, "recording.mp4");
  await writeFile(file, "footage");
  const request = laptop.links.request.bind(laptop.links);
  let refuse = true;
  let chunk!: AbortSignal;
  vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, init, options) => {
    // Hold one upload on the wire and leave the rest waiting for the destination.
    if (path.includes("/chunk?") && !chunk) {
      chunk = init!.signal!;
      await once(chunk, "abort");
      throw chunk.reason;
    }
    if (chunk && path.startsWith("/send/") && path.endsWith("/open")) return new Response(null, { status: 503 });
    if (refuse && path === "/api/projects/" + project.id && init?.method === "DELETE") {
      return Response.json({ error: { code: "busy", message: "Try again" } }, { status: 409 });
    }
    return request(peer, path, init, options);
  });
  const sends = laptop.links.sends;
  await sends.start(studio.links.id, project.id, [file], "editor");
  await vi.waitFor(() => expect(chunk).toBeDefined());
  await sends.start(studio.links.id, project.id, [file], "editor");
  await sends.start(other.links.id, project.id, [file], "editor");
  await sends.start(studio.links.id, keep.id, [file], "editor");
  await vi.waitFor(() => expect(sends.list().map(s => s.state)).toEqual(["sending", "waiting", "waiting", "waiting"]));
  sends.pause(sends.list()[1]!.id, true);
  const remote = laptop.remote(studio.links);
  await expect(remote.deleteProject(project.id)).rejects.toThrow("Try again");
  expect(sends.list()).toHaveLength(4);
  expect(chunk.aborted).toBe(false);
  refuse = false;
  await remote.deleteProject(project.id);
  expect(chunk.aborted).toBe(true);
  await remote.restoreProject(project.id);
  expect(sends.list()).toMatchObject([
    { destination: other.links.id, projectId: project.id },
    { destination: studio.links.id, projectId: keep.id },
  ]);
  expect(laptop.ctx.db.prepare("SELECT id FROM linked_sends").all()).toHaveLength(2);
});

it("does not restart a send whose project went to Trash during the transfer announcement", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const file = join(laptop.root, "recording.mp4");
  await writeFile(file, "footage");
  const request = laptop.links.request.bind(laptop.links);
  let release!: () => void;
  vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path === "/files-on-the-way" && init?.method === "POST") {
      await new Promise<void>(resolve => { release = resolve; });
      return new Response(null, { status: 204 });
    }
    return request(peer, path, init, options);
  });
  const queued = laptop.links.sends.start(studio.links.id, project.id, [file], "editor");
  await vi.waitFor(() => expect(release).toBeDefined());
  await laptop.remote(studio.links).deleteProject(project.id);
  release();
  expect((await queued).sends).toEqual([]);
});

it.each(["online", "offline until polled", "offline until reconnect"])("stops a requested incoming video when its local project goes to Trash with the sender %s", async status => {
  const { studio, laptop } = await paired();
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const { project: shoot } = await studio.client.createProject({ name: "Shoot" });
  const path = join(studio.root, "original.mp4");
  await writeFile(path, "footage");
  studio.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_original", name: "Recording.mp4", path, kind: "video", storage: "linked",
  }, "ready");
  const receive = laptop.links.incomingSends.receive.bind(laptop.links.incomingSends);
  vi.spyOn(laptop.links.incomingSends, "receive").mockImplementation((peer, url, req) =>
    url.pathname.endsWith("/open") ? Promise.resolve(new Response(null, { status: 503 })) : receive(peer, url, req));
  const body = { source: studio.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_original", importId: crypto.randomUUID() }] };
  expect((await deviceRequest(laptop, "/receive", "POST", body)).status).toBe(202);
  await vi.waitFor(() => expect(studio.links.sends.list()).toMatchObject([{ state: "waiting" }]));
  const request = laptop.links.request.bind(laptop.links);
  let offline = status !== "online";
  const cancel = vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (offline && path.startsWith("/videos/sends")) throw new Error("offline");
    return request(peer, path, init, options);
  });
  await laptop.client.deleteProject(project.id);
  if (offline) {
    expect(cancel.mock.calls.some(([, path, init]) => path.startsWith("/videos/sends/") && init?.method === "DELETE")).toBe(true);
    await laptop.client.restoreProject(project.id);
    expect(await laptop.links.videoRequests.list()).toEqual([]);
    offline = false;
    if (status === "offline until reconnect") laptop.links.videoRequests.retryCancellations(studio.links.id);
    else expect(await laptop.links.videoRequests.list()).toEqual([]);
  }
  await vi.waitFor(() => expect(studio.links.sends.list()).toEqual([]));
  expect(await laptop.links.videoRequests.list()).toEqual([]);
  expect((await studio.client.media(shoot.id)).media).toHaveLength(1);
});

it("cancels a copying project move when its source goes to Trash and does not resume it on Undo", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const request = studio.links.request.bind(studio.links);
  const offline = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init) => {
    if (path.startsWith("/move/")) throw new Error("offline");
    return request(peer, path, init);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }));
  await studio.client.deleteProject(project.id);
  expect(move.state).toBe("cancelled");
  expect(db.prepare("SELECT id FROM linked_outgoing WHERE id=?").get(move.id)).toBeUndefined();
  await studio.client.restoreProject(project.id);
  offline.mockRestore();
  await studio.links.moves.recover();
  expect(studio.ctx.repos.projects.header(project.id)).toBeTruthy();
  expect(laptop.ctx.repos.projects.header(project.id)).toBeNull();
});

it("counts files on their way to another computer among what quitting would stop, until they are paused", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const file = join(laptop.root, "interview.mp4");
  await writeFile(file, "footage");
  const quittingStops = async ({ baseUrl, token }: { baseUrl: string; token: string }) =>
    (await fetch(baseUrl + "/api/under-way", { headers: { authorization: "Bearer " + token } })).json();
  const nothing = await quittingStops(laptop);
  const request = laptop.links.request.bind(laptop.links);
  let chunk!: AbortSignal;
  vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path.includes("/chunk?")) {
      chunk = init!.signal!;
      await once(chunk, "abort");
      throw chunk.reason;
    }
    return request(peer, path, init, options);
  });
  await laptop.links.sends.start(studio.links.id, project.id, [file], "editor");
  await vi.waitFor(() => expect(chunk).toBeDefined());
  expect(await quittingStops(laptop)).toEqual({ ...nothing, sends: 1 });
  // It is the sending computer that has to stay open. The other one keeps what arrived.
  expect(await quittingStops(studio)).toEqual(nothing);
  laptop.links.sends.pause(laptop.links.sends.list()[0]!.id, true);
  expect(await quittingStops(laptop)).toEqual(nothing);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says why a move or a transfer failed on another computer without the folders there", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const media = studio.ctx.paths.media(project.id), take = join(media, "take.mp4");
  await mkdir(media, { recursive: true });
  await writeFile(take, "footage");
  studio.ctx.repos.projects.putMedia(project.id, { id: "take", kind: "video", name: "Take", path: "take.mp4", duration: 2, hasAudio: true }, "ready");
  await chmod(take, 0);
  // Both are asked for on the laptop, and both are up to the studio.
  await deviceRequest(laptop, "/moves", "POST", { projectId: project.id, source: studio.links.id, destination: laptop.links.id });
  await vi.waitFor(async () => {
    const { moves } = await (await deviceRequest(laptop, "/moves/" + studio.links.id)).json() as { moves: ProjectMove[] };
    expect(moves).toMatchObject([{ state: "failed", error: "“Take” can’t be read. Check that the file opens, then move the project again." }]);
  }, { timeout: 10_000 });

  const sent = join(laptop.root, "b-roll.mp4");
  await writeFile(sent, Buffer.alloc(4096, 1));
  const folders = [media, studio.ctx.paths.project(project.id)];
  for (const folder of folders) await chmod(folder, 0o555);
  try {
    await laptop.links.sends.start(studio.links.id, project.id, [sent], "editor");
    await vi.waitFor(() => expect(laptop.links.sends.list()[0]?.error).toMatch(/^b-roll\.mp4: EACCES: permission denied, /), { timeout: 20_000 });
    expect(laptop.links.sends.list()[0]!.error).not.toContain(basename(studio.root));
  } finally { for (const folder of folders) await chmod(folder, 0o755); }
});

it("lists a failed export on the computer that asked for it without FFmpeg's own words", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const at = new Date().toISOString();
  studio.ctx.repos.renders.put(Render.parse({
    id: "rnd_export", projectId: project.id, version: "head", kind: "export", quality: "delivery", key: "k", state: "failed",
    error: "Scarlet can’t find “Gone”.", errorDetail: "Error opening input file " + join(studio.root, "Client X", "gone.mp4") + ".",
    export: { name: "Final.mp4", ticket: 0, onHost: true, owner: crypto.randomUUID(), deviceId: laptop.links.id, savedPath: join(studio.root, "Client X", "Final.mp4") },
    createdAt: at, finishedAt: at,
  }));
  const { renders } = await laptop.remote(studio.links).exports();
  expect(renders).toMatchObject([{ error: "Scarlet can’t find “Gone”.", export: { savedPath: "Final.mp4" } }]);
  expect(JSON.stringify(renders)).not.toContain(basename(studio.root));
});

it("ends a move only once a backup that began meanwhile has copied the project, which the Trash would stop", async () => {
  const { studio: { ctx, client, links }, laptop } = await paired();
  const { project } = await client.createProject({ name: "Interview" });
  const copying = Promise.withResolvers<void>();
  const request = links.request.bind(links);
  const requests = vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path.endsWith("/seal")) void ctx.track(copying.promise, project.id, "backup");
    return request(peer, path, init, options);
  });
  const move = links.moves.start(project.id, laptop.links.id);
  try {
    await vi.waitFor(() => expect(requests.mock.calls.some(([, path]) => path.endsWith("/seal"))).toBe(true), { timeout: 10_000 });
    await Promise.all(requests.mock.results.map(({ value }) => value));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(move).toMatchObject({ state: "copying" });
    expect(ctx.repos.projects.header(project.id)).toBeTruthy();
  } finally { copying.resolve(); }
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 10_000 });
  expect(laptop.ctx.repos.projects.header(project.id)).toBeTruthy();
});

it("finishes a move while the project's recordings are read ahead, also one an earlier version began", async () => {
  const { studio: { ctx, client, links }, laptop } = await paired();
  const page = ctx.db.prepare("INSERT INTO dialogue_scan_pages (media_id, fingerprint, start, end, result) VALUES (?, 'print', ?, ?, '{}')");
  const recorded = async (media: string) => {
    const { project: { id } } = await client.createProject({ name: "Interview" });
    await writeFile(join(ctx.paths.media(id), "mic.wav"), "mic");
    ctx.repos.projects.putMedia(id, { id: media, name: "Mic", kind: "audio", path: "mic.wav" }, "ready");
    page.run(media, 0, 60);
    return id;
  };
  const pages = (media: string) => laptop.ctx.db.prepare("SELECT start FROM dialogue_scan_pages WHERE media_id = ?").all(media);
  const request = links.request.bind(links);
  const requests = vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
    // The next page is saved while the files travel.
    if (path.endsWith("/seal")) page.run("med_mic", 58, 118);
    return request(peer, path, init, options);
  });
  const move = links.moves.start(await recorded("med_mic"), laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 10_000 });
  expect(pages("med_mic")).toEqual([{ start: 0 }]);

  // One begun before an update waits for the other computer, with the digest of every record an earlier version kept.
  requests.mockRejectedValue(new Error("offline"));
  const id = await recorded("med_later");
  const paused = links.moves.start(id, laptop.links.id);
  await vi.waitFor(() => expect(ctx.db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(paused.id)).toEqual({ worker: null }), { timeout: 10_000 });
  const file = join(ctx.paths.root, "device-transfers", `outgoing-${paused.id}.json`);
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), revision: digest(JSON.stringify(projectRows(ctx, id))) }));
  requests.mockImplementation(request);
  await links.moves.recover();
  await vi.waitFor(() => expect(paused.state, paused.error).toBe("done"), { timeout: 10_000 });
  expect(pages("med_later")).toEqual([{ start: 0 }]);
});

it("sends files to a project on another computer with progress, and pauses, resumes, cancels and survives a restart", async () => {
  const { studio, laptop, account } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, { method, headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: res.status, ...(await res.json() as { sends: FileSend[] }) };
  };
  const { project } = await studio.client.createProject({ name: "Crypto2" });
  const files = await Promise.all(["a.png", "b.png"].map(async name => {
    const file = join(laptop.root, name);
    // Padding after the picture makes it big enough to be caught on its way.
    await writeFile(file, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(40e6, name)]));
    return file;
  }));
  const arrived = async () => (await studio.client.media(project.id)).media.map(m => m.name).sort();
  const partial = async () => [
    ...(await readdir(studio.ctx.paths.media(project.id)).catch(() => [])).filter(n => n.endsWith(".part")),
    ...(await readdir(join(studio.ctx.paths.root, "device-sends")).catch(() => [])).filter(n => n.endsWith(".part")),
  ];

  // Advertise a relay route so FileSend exposes how the transfer is connected.
  for (const c of account.computers.values()) if (c.options.hostname.includes("studio")) { c.route = "relay"; c.relay = "sfo"; }
  await laptop.links.refresh();

  expect((await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [join(laptop.root, "gone.mp4")] })).status).toBe(400);
  const started = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: files });
  const id = started.sends[0]!.id;
  expect(started.sends[0]).toMatchObject({
    projectId: project.id, destination: studio.links.id, state: "sending", name: "a.png", file: 1, files: 2,
    route: "relay", relay: "sfo",
    items: [
      { name: "a.png", state: "sending" },
      { name: "b.png", sent: 0, state: "queued" },
    ],
  });
  expect((await call("PUT", "/" + id, { paused: true })).sends[0]).toMatchObject({
    state: "paused",
    items: [
      { name: "a.png", state: "paused" },
      { name: "b.png", sent: 0, state: "queued" },
    ],
  });
  // What was already on its way settles, then nothing more leaves.
  await new Promise(r => setTimeout(r, 300));
  const held = (await call("GET")).sends[0]!;
  expect(held.sent).toBeLessThan(held.total);
  await new Promise(r => setTimeout(r, 300));
  expect((await call("GET")).sends[0]).toEqual(held);
  expect(await arrived()).toEqual([]);

  // If no bytes have moved for >8s while actively sending, phase flips to stalled and stale rate is hidden.
  const liveJob = laptop.links.sends["jobs"].get(id)!;
  liveJob.paused = false;
  liveJob.phase = "sending";
  liveJob.rate = 5_000_000;
  liveJob.lastChunkAt = Date.now() - 10_000;
  const stalled = laptop.links.sends.list()[0]!;
  expect(stalled.phase).toBe("stalled");
  expect(stalled.rate).toBeUndefined();
  liveJob.paused = true;
  liveJob.rate = undefined;

  // Scarlet restarts while it is paused: the next engine has it, still paused, and it finishes from there.
  laptop.links.sends["jobs"].get(id)!.controller.abort();
  laptop.links.sends["jobs"].clear();
  laptop.ctx.db.prepare("UPDATE linked_sends SET worker=NULL").run();
  laptop.links.sends.recover();
  expect((await call("GET")).sends[0]).toMatchObject({ id, state: "paused", files: 2 });
  await call("PUT", "/" + id, { paused: false });
  await vi.waitFor(async () => expect((await call("GET")).sends).toEqual([]), { timeout: 20_000 });
  expect(await arrived()).toEqual(["a.png", "b.png"]);

  // Cancelled: what arrived stays, and nothing half-sent is left on the other computer.
  const freshFile = join(laptop.root, "c.png");
  await writeFile(freshFile, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(40e6, "c")]));
  const again = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [freshFile] });
  await call("PUT", "/" + again.sends[0]!.id, { paused: true });
  expect((await call("DELETE", "/" + again.sends[0]!.id)).sends).toEqual([]);
  await vi.waitFor(async () => expect(await partial()).toEqual([]), { timeout: 5000 });
  expect(await arrived()).toEqual(["a.png", "b.png"]);
  expect(laptop.ctx.db.prepare("SELECT 1 FROM linked_sends").all()).toEqual([]);

  // The other computer out of reach: it waits instead of failing and reports the retry count.
  for (const c of account.computers.values()) if (c.options.hostname.includes("studio")) c.online = false;
  await laptop.links.refresh();
  await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: files });
  await vi.waitFor(async () => {
    const waiting = (await call("GET")).sends[0];
    expect(waiting).toMatchObject({
      state: "waiting", sent: 0,
      items: [
        { name: "a.png", sent: 0, state: "waiting" },
        { name: "b.png", sent: 0, state: "queued" },
      ],
    });
    expect(waiting?.retries).toBeGreaterThanOrEqual(1);
  }, { timeout: 5000 });
});

it("sends files once when the window hands them over again after a lost reply, on their way or already there", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const sources = await Promise.all(["a.png", "b.png"].map(async name => {
    const file = join(laptop.root, name);
    await writeFile(file, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(1024, name)]));
    return file;
  }));
  // The other computer is slow to answer, so the editor leaves the project and comes back before the engine has.
  const request = laptop.links.request.bind(laptop.links);
  let answer: (() => void) | undefined;
  vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path === "/files-on-the-way" && init?.method === "POST" && !answer) await new Promise<void>(resolve => { answer = resolve; });
    return request(peer, path, init, options);
  });
  const body = { destination: studio.links.id, projectId: project.id, sources, importIds: sources.map(() => crypto.randomUUID()) };
  const handOver = async () => (await fetch(laptop.baseUrl + "/api/devices/sends", { method: "POST", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" } })).status;
  const first = handOver();
  await vi.waitFor(() => expect(answer).toBeDefined());
  expect(await handOver()).toBe(202);
  answer!();
  expect(await first).toBe(202);
  const sent = () => vi.waitFor(() => expect(laptop.links.sends.list()).toEqual([]), { timeout: 20_000 });
  await sent();
  expect(await handOver()).toBe(202);
  await sent();
  const { media } = await studio.client.media(project.id);
  expect(media.map(m => m.name).sort()).toEqual(["a.png", "b.png"]);
  expect(media.map(m => m.importId).sort()).toEqual([...body.importIds].sort());
});

it("names every file it can't read when several are chosen for another computer, so the others can go without them", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const [first, gone, last, folder] = ["a.png", "gone.png", "b.png", "takes.png"].map(name => join(laptop.root, name)) as [string, string, string, string];
  for (const file of [first, last]) {
    await writeFile(file, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(1024, file)]));
  }
  await mkdir(folder);
  const handOver = async (sources: string[]) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends", { method: "POST", body: JSON.stringify({ destination: studio.links.id, projectId: project.id, sources }),
      headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" } });
    return { status: res.status, error: (await res.json() as { error?: unknown }).error };
  };
  expect(await handOver([first, gone, last, folder])).toEqual({ status: 400, error: {
    code: "file_path", message: "“gone.png”, “takes.png” can’t be read on this computer.", details: { unreadable: [gone, folder] },
  } });
  // A drive unplugged after two hundred clips were chosen says it in a line, and still which files it is about.
  const unplugged = Array.from({ length: 200 }, (_, i) => join(laptop.root, "drive", `C${i + 1}.mp4`));
  expect(await handOver([first, ...unplugged])).toEqual({ status: 400, error: {
    code: "file_path", message: "“C1.mp4”, “C2.mp4” and 198 more can’t be read on this computer.", details: { unreadable: unplugged },
  } });
  // New project keeps its form open for the editor to choose again, so nothing has gone yet.
  expect(laptop.ctx.db.prepare("SELECT id FROM linked_sends").all()).toEqual([]);
  expect((await handOver([first, last])).status).toBe(202);
  await vi.waitFor(async () => expect((await studio.client.media(project.id)).media.map(m => m.name).sort()).toEqual(["a.png", "b.png"]), { timeout: 20_000 });
});

it("gives a new project the best format among the videos sent to it and those already there, not the shape of the first", async () => {
  const { studio, laptop } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const { project } = await studio.client.createProject({ name: "Interview" });
  const there = join(studio.root, "There.mp4"), screen = join(laptop.root, "Screen.mp4"), camera = join(laptop.root, "Camera.mp4");
  for (const [file, size] of [[there, "294x192"], [screen, "294x192"], [camera, "320x180"]] as const) {
    await ffmpeg(["-f", "lavfi", "-i", `color=blue:size=${size}:d=1`, "-c:v", "libx264", "-y", file]);
  }
  const post = async (computer: typeof studio, path: string, body: unknown) => (await fetch(computer.baseUrl + "/api" + path, { method: "POST", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + editorToken(computer.ctx), "content-type": "application/json" } })).status;
  // As New project does: a video that is already there, then the ones from this computer, then the best of those there.
  expect(await post(studio, `/projects/${project.id}/media/import`, { path: there, deferFormat: true })).toBe(201);
  expect(await post(laptop, "/devices/sends", { destination: studio.links.id, projectId: project.id, sources: [screen, camera] })).toBe(202);
  await laptop.remote(studio.links).updateProject(project.id, {
    settings: { width: 294, height: 192, aspect: "custom" }, expectedFormat: { settings: project.settings, head: project.head },
  });
  await vi.waitFor(() => expect(studio.ctx.repos.projects.listMedia(project.id).map(m => m.name)).toEqual(["There.mp4", "Screen.mp4", "Camera.mp4"]), { timeout: 20_000 });
  await vi.waitFor(() => expect(studio.ctx.repos.projects.header(project.id)?.settings).toMatchObject({
    width: 320, height: 180, aspect: "16:9",
  }), { timeout: 6_000 });
});

it("keeps a file change detected while paused until the editor chooses Retry", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Recording" });
  const file = join(laptop.root, "recording.png");
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  await writeFile(file, Buffer.concat([picture, Buffer.alloc(1024)]));
  const { sends } = laptop.links;
  const inspect = fingerprints.inspectLocalFile;
  // Pause after the sender has recorded the size but before it checks for a copy on the other computer.
  vi.spyOn(fingerprints, "inspectLocalFile").mockImplementationOnce(async (...args) => {
    sends.pause(sends.list()[0]!.id, true);
    await truncate(file, picture.length);
    return inspect(...args);
  });
  const { sends: [send] } = await sends.start(studio.links.id, project.id, [file], "editor");
  await vi.waitFor(() => expect(sends.list()[0]).toMatchObject({
    state: "paused", items: [{ state: "failed", error: expect.stringMatching(/changed while it was being sent/) }],
  }), { timeout: 5000 });
  expect(sends.pause(send!.id, false).sends[0]).toMatchObject({ state: "failed" });
  expect((await studio.client.media(project.id)).media).toEqual([]);
  // Recovery must leave the same warning in place, too.
  laptop.ctx.db.prepare("UPDATE linked_sends SET worker=NULL WHERE id=?").run(send!.id);
  const recovered = new FileSends(laptop.links);
  expect(recovered.list()).toMatchObject([{ state: "failed", id: send!.id }]);
  recovered.pause(send!.id, false);
  await vi.waitFor(() => expect(recovered.list()).toEqual([]), { timeout: 20_000 });
  expect((await studio.client.media(project.id)).media.map(m => m.name)).toEqual(["recording.png"]);
});

it("stops sending a file that changes on its way and says why, then sends it again on Retry", async () => {
  const { studio, laptop } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, { method, headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "Recording" });
  const file = join(laptop.root, "a.png");
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  // Mutate the file after the receiver has committed its first chunk, before the sender can read the next.
  const receive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let change: (() => Promise<void>) | undefined = () => appendFile(file, Buffer.alloc(1e6, 1));
  vi.spyOn(studio.links.incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    const response = await receive(peer, url, req);
    if (change && response.ok && url.pathname.endsWith("/chunk") && url.searchParams.get("offset") === "0") {
      const mutate = change;
      change = undefined;
      await mutate();
    }
    return response;
  });
  await writeFile(file, Buffer.concat([picture, Buffer.alloc(4e6)]));
  const [send] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [file] });
  const failed = { state: "failed", items: [{ name: "a.png", state: "failed", error: expect.stringMatching(/changed while it was being sent/) }] };
  await vi.waitFor(async () => expect((await call("GET"))[0]).toMatchObject(failed), { timeout: 20_000 });
  // It isn't sent again and again in the background.
  await new Promise(r => setTimeout(r, 6000));
  const after = (await call("GET"))[0]!;
  expect(after).toMatchObject(failed);
  expect(after.retries).toBeUndefined();
  expect(await studio.client.media(project.id)).toMatchObject({ media: [] });
  // Once it's finished saving, Retry sends it whole.
  await call("PUT", "/" + send!.id, { paused: false });
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 20_000 });
  expect((await studio.client.media(project.id)).media.map(m => m.name)).toEqual(["a.png"]);

  // One cut short on its way says so too, rather than waiting on the other computer for bytes that never come.
  const short = join(laptop.root, "b.png");
  await writeFile(short, Buffer.concat([picture, Buffer.alloc(4e6)]));
  change = () => truncate(short, 2e6);
  await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [short] });
  await vi.waitFor(async () => expect((await call("GET"))[0]).toMatchObject({ ...failed, items: [{ ...failed.items[0], name: "b.png" }] }), { timeout: 20_000 });
  expect((await call("GET"))[0]?.retries).toBeUndefined();
});

/** A recording on its way from the laptop to the studio, for a removal and a piece of it to meet there at a moment the test picks. */
async function recordingOnItsWay() {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Recording" });
  const { sends } = laptop.links, { incomingSends } = studio.links;
  const file = join(laptop.root, "recording.png");
  await writeFile(file, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(4e6)]));
  // The round that asks once more for what is waiting comes when the test says, not every 15 s by itself.
  const round = sends.recover.bind(sends);
  vi.spyOn(sends, "recover").mockImplementation(() => {});
  /** Everything asked of the studio about these transfers, in order. */
  const asked: { id: string; action: string }[] = [];
  /** What comes between the studio and a removal, and what happens once while a piece is half in, or all in. */
  const step: { removal?(remove: () => Promise<Response>): Promise<Response>; halfway?(): unknown; arrived?(): unknown } = {};
  const take = (moment: "halfway" | "arrived") => { const run = step[moment]; delete step[moment]; return run?.(); };
  const receive = incomingSends.receive.bind(incomingSends);
  vi.spyOn(incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    const [, , id, action = "remove"] = url.pathname.split("/");
    asked.push({ id: id!, action });
    // It is carried out even once the laptop has stopped waiting for the answer, as one held up on its way is.
    if (action === "remove") return step.removal ? step.removal(() => receive(peer, url, new Request(url, { method: "DELETE" }))) : receive(peer, url, req);
    if (action !== "chunk") return receive(peer, url, req);
    const piece = req.body!.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await piece.read();
        if (done) return controller.close();
        controller.enqueue(value);
        await take("halfway");
      },
      // The rest of a piece that was stopped still comes off the connection, for the next request to use it at once.
      async cancel() { while (!(await piece.read()).done); },
    }, { highWaterMark: 0 });
    const reply = await receive(peer, url, new Request(req, { body, duplex: "half" } as RequestInit));
    await take("arrived");
    return reply;
  });
  return {
    studio, sends, file, round, asked, step,
    send: async () => {
      const { sends: [started] } = await sends.start(studio.links.id, project.id, [file], "editor");
      return { id: started!.id, importId: sends["jobs"].get(started!.id)!.items[0]!.importId };
    },
    /** It fails as it is saved again on its way. */
    failed: () => vi.waitFor(() => expect(sends.list()).toMatchObject([{ state: "failed", error: expect.stringMatching(/changed while it was being sent/) }]), { timeout: 20_000 }),
    /** These removals, and no others, still wait for the studio's answer. */
    waiting: (ids: string[]) => vi.waitFor(() => expect(laptop.ctx.db.prepare("SELECT id FROM linked_send_discards ORDER BY rowid").all()).toEqual(ids.map(id => ({ id }))), { timeout: 20_000 }),
    /** All of it is there, as last saved, and nothing half-sent beside it. */
    arrived: async () => {
      await vi.waitFor(() => expect(sends.list()).toEqual([]), { timeout: 20_000 });
      const hash = createHash("sha256").update(await readFile(file)).digest("hex");
      expect((await studio.client.media(project.id)).media).toMatchObject([{ name: "recording.png", hash }]);
      expect(await readdir(join(studio.ctx.paths.root, "device-sends"))).toEqual([]);
    },
  };
}

it("sends a file again on Retry without its failed try's removal going after it, and still removes one the editor cancelled", async () => {
  const { sends, file, round, asked, step, send, failed, waiting, arrived } = await recordingOnItsWay();
  // The studio can't be reached when the editor cancels the recording, nor when sending it again fails.
  step.removal = async () => new Response(null, { status: 503 });
  step.arrived = () => sends.cancel(sends.list()[0]!.id);
  const { importId: cancelled } = await send();
  await waiting([cancelled]);
  step.arrived = () => appendFile(file, Buffer.alloc(1000, 1));
  const { id, importId } = await send();
  await failed();
  await waiting([cancelled, importId]);
  // The failed try's removal has been refused, and isn't still on its way.
  await vi.waitFor(() => expect(asked).toContainEqual({ id: importId, action: "remove" }), { timeout: 20_000 });
  // It answers again, and the round comes while the new try is on its way.
  const removed: string[] = [];
  step.removal = remove => { removed.push(asked.at(-1)!.id); return remove(); };
  step.halfway = () => { round(); return waiting([]); };
  sends.pause(id, false);
  await arrived();
  expect(removed).toEqual([cancelled]);
});

it("starts a file over by itself when its failed try's removal gets to the other computer only after Retry", async () => {
  const { sends, file, asked, step, send, failed, arrived } = await recordingOnItsWay();
  const late = Promise.withResolvers<void>(), removed = Promise.withResolvers<void>();
  step.removal = async remove => {
    await late.promise;
    const reply = await remove();
    removed.resolve();
    return reply;
  };
  step.arrived = () => appendFile(file, Buffer.alloc(1000, 1));
  const { id } = await send();
  await failed();
  step.halfway = () => { late.resolve(); return removed.promise; };
  sends.pause(id, false);
  await arrived();
  // The failed try, the one the removal stopped, and the one that arrived.
  expect(asked.filter(a => a.action === "open")).toHaveLength(3);
});

it("sends a file whole on Retry, with nothing the other computer still holds of its failed try", async () => {
  const { sends, file, step, send, failed, arrived } = await recordingOnItsWay();
  step.removal = async () => new Response(null, { status: 503 });
  // Saved over in place: as long as before, and the same at both spots a transfer that carries on is checked by.
  step.arrived = async () => {
    const saved = await open(file, "r+");
    try { await saved.write(Buffer.from([1]), 0, 1, 500_000); } finally { await saved.close(); }
  };
  const { id } = await send();
  await failed();
  sends.pause(id, false);
  await arrived();
});

it("leaves a file cancelled when the editor cancels its second try with a piece of it half in", async () => {
  const { studio, sends, file, asked, step, send, failed, waiting } = await recordingOnItsWay();
  step.arrived = () => appendFile(file, Buffer.alloc(1000, 1));
  const { id } = await send();
  await failed();
  await waiting([]);
  const job = sends["jobs"].get(id)!;
  step.halfway = () => { sends.cancel(id); return waiting([]); };
  sends.pause(id, false);
  await vi.waitFor(() => expect(job.running).toBe(false), { timeout: 20_000 });
  await waiting([]);
  expect(asked.map(a => a.action)).toEqual(["open", "chunk", "remove", "open", "chunk", "remove"]);
  expect(sends.list()).toEqual([]);
  expect(await readdir(join(studio.ctx.paths.root, "device-sends"))).toEqual([]);
});

it("keeps a failed file and says why when it is sent again to a project that is no longer there", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Recording" });
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const { sends } = laptop.links, env = studio.ctx.options.env!;
  /** Fails on a full disk there, and is sent again once the project is gone. */
  const retried = async (name: string, longer: number) => {
    const file = join(laptop.root, name);
    await writeFile(file, Buffer.concat([picture, Buffer.alloc(longer)]));
    env.SCARLET_MIN_FREE_BYTES = "9999999999999999";
    const { sends: [send] } = await sends.start(studio.links.id, project.id, [file], "editor");
    await vi.waitFor(() => expect(sends.list()).toMatchObject([{ state: "failed" }]), { timeout: 10_000 });
    env.SCARLET_MIN_FREE_BYTES = "0";
    await studio.client.deleteProject(project.id);
    sends.pause(send!.id, false);
    await vi.waitFor(() => expect(sends.list()).toMatchObject([{ id: send!.id, state: "failed", error: `${name}: The project is no longer on Mac Studio.` }]), { timeout: 10_000 });
    return send!.id;
  };
  const send = await retried("a.png", 0);
  // Back from the Trash there, it takes the file.
  await studio.client.restoreProject(project.id);
  sends.pause(send, false);
  await vi.waitFor(() => expect(sends.list()).toEqual([]), { timeout: 20_000 });
  expect((await studio.client.media(project.id)).media.map(m => m.name)).toEqual(["a.png"]);

  // The project's card goes too, and Dismiss with it. When Scarlet starts again, the file is tried once more and let go.
  await retried("b.png", 1);
  (sends as unknown as { jobs: Map<string, unknown> }).jobs.clear();
  laptop.ctx.db.prepare("UPDATE linked_sends SET worker=NULL").run();
  sends.recover();
  expect(sends.list()).toHaveLength(1);
  await vi.waitFor(() => expect(sends.list()).toEqual([]), { timeout: 10_000 });
  expect(laptop.ctx.db.prepare("SELECT id FROM linked_sends").all()).toEqual([]);
});

it("holds a request until the files chosen before it have arrived from the other computer, and counts them as part of it", async () => {
  const { studio, laptop } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, { method, headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "Interview" });
  const host = studio.ctx.repos.hosts.put({ id: "host_studio", name: "Mac Studio", userId: "user", platform: "darwin", online: true,
    agents: [{ id: "claude", installed: true }], lastSeenAt: new Date().toISOString() });
  const ask = (instruction: string, context = {}) => createTask(studio.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction, context,
    createdBy: { type: "human", name: "Editor" } });
  // Scarlet's own checks run in slots of their own, which this host has none of.
  const start = () => claimTask(studio.ctx, host, undefined, ["claude"], undefined, []);
  const file = join(laptop.root, "a.png");
  await writeFile(file, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(40e6)]));

  const before = ask("Asked before any file was chosen");
  await new Promise(r => setTimeout(r, 5));
  const [send] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [file] });
  await call("PUT", "/" + send!.id, { paused: true });
  const held = ask("Make a first cut");

  // The window says what it waits for, wherever the project is open from.
  const { files } = await laptop.remote(studio.links).filesOnTheWay(project.id);
  expect(files).toEqual([{ since: expect.any(String), sent: expect.any(Number), total: send!.total }]);
  expect(start()?.id).toBe(before.id);
  studio.ctx.db.prepare("UPDATE tasks SET state='done', json=json_set(json,'$.state','done') WHERE id=?").run(before.id);
  expect(start()).toBeNull();

  // Still on their way after the other computer was asked about them again.
  await new Promise(r => setTimeout(r, 2500));
  expect(start()).toBeNull();

  const woken: string[] = [];
  studio.ctx.bus.on("task.queued", e => { woken.push(e.taskId); });
  await call("PUT", "/" + send!.id, { paused: false });
  await vi.waitFor(() => expect(woken).toContain(held.id), { timeout: 20_000 });
  expect((await studio.client.filesOnTheWay(project.id)).files).toEqual([]);
  expect(start()?.id).toBe(held.id);
  // It was chosen before the request, so it is part of it, however long it took to arrive.
  const [media] = (await studio.client.media(project.id)).media;
  expect(Date.parse(media!.addedAt!)).toBeLessThanOrEqual(Date.parse(held.createdAt!));
  expect(Date.parse(media!.addedAt!)).toBeGreaterThan(Date.parse(before.createdAt!));
  studio.ctx.db.prepare("UPDATE tasks SET state='done', json=json_set(json,'$.state','done') WHERE id=?").run(held.id);

  // The editor can start without them, and cancelling the files lets a request go.
  const [again] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [file] });
  await call("PUT", "/" + again!.id, { paused: true });
  const early = ask("Add a title");
  expect(start()).toBeNull();
  await studio.client.startBeforeCalls(early.id);
  expect(start()?.id).toBe(early.id);
  studio.ctx.db.prepare("UPDATE tasks SET state='done', json=json_set(json,'$.state','done') WHERE id=?").run(early.id);
  const last = ask("Add music");
  expect(start()).toBeNull();
  await call("DELETE", "/" + again!.id);
  await vi.waitFor(() => expect(start()?.id).toBe(last.id), { timeout: 8000 });
});

it("syncs the whole Task models card after a save and confirms it only when the other computer catches up", async () => {
  const { studio, laptop } = await paired();
  // No periodic pulls. A save alone should tell the other computer to sync.
  studio.links.library.stop();
  laptop.links.library.stop();
  await laptop.links.library.sync();
  await studio.links.library.sync();
  const peer = () => studio.links.library.status().taskModelSync?.peers[0];
  expect(peer()).toMatchObject({ id: laptop.links.id, name: "MacBook Pro", state: "synced" });

  const laptopSettings = laptop.ctx.settings();
  const motion = { ...DEFAULT_TASK_MODELS[0]!, model: "test:graphics", effort: "high", serviceTier: "fast" };
  const review = { id: REVIEW_TASK_ID, name: "Review", description: "", model: "test:review", effort: "high" };
  const models = {
    defaultProjectModel: { agent: "claude" as const, model: "sample-model", effort: "high", serviceTier: "fast" },
    listening: { model: "test:ears", effort: "high", serviceTier: "fast" },
    watching: { model: "test:eyes", effort: "high" },
    imageGeneration: { model: "test:images", effort: "medium" },
    taskModels: [motion, review],
  };
  await studio.client.updateSettings({ ...models, talkingToYou: "Only on the studio.", checkIn: "less", telemetryEnabled: false });
  expect(peer()?.state).toBe("syncing");
  await vi.waitFor(() => {
    expect(laptop.ctx.settings()).toEqual({ ...laptopSettings, ...models });
    expect(peer()?.state).toBe("synced");
  }, { timeout: 6_000 });

  expect((await laptop.remote(studio.links).settings()).settings).not.toHaveProperty("defaultProjectModel");
  // Choosing Main model for Review removes its override. Untuned choices must clear old tuning.
  const reset = { listening: { model: "test:ears" }, watching: "auto", imageGeneration: "off", taskModels: [motion] };
  await laptop.client.updateSettings(reset);
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(studio.ctx.settings()).toMatchObject({ ...reset, talkingToYou: "Only on the studio.", checkIn: "less", telemetryEnabled: false });
  expect(studio.ctx.settings().listening).toEqual(reset.listening);
  expect(studio.ctx.settings().defaultProjectModel).toEqual(models.defaultProjectModel);
  expect(laptop.links.library.status().taskModelSync?.peers[0]?.state).toBe("synced");
});

const savedChoices = {
  listening: { model: "test:audio", effort: "high", serviceTier: "fast" },
  watching: "test:video", imageGeneration: "off",
  taskModels: [
    { id: "credits", name: "Credits", description: "Closing credits", model: "test:titles" },
    { id: REVIEW_TASK_ID, name: "Review", description: "", model: "test:review", effort: "high" },
  ],
};

it("syncs saved configurations on first link and confirms changes without applying them", async () => {
  const account = new Account();
  account.approve = true;
  const studio = await machine("Studio", account), laptop = await machine("Laptop", account);
  const defaults = laptop.ctx.settings();
  const preset = { id: "aaaaaaaaaaaa", name: "Interview", settings: savedChoices };
  await studio.client.updateSettings({ taskModelConfigurations: [preset] });
  await studio.links.signIn();
  await laptop.links.signIn();
  await linked(studio.links, laptop.links);
  studio.links.library.stop();
  laptop.links.library.stop();
  await laptop.links.library.sync();
  await studio.links.library.sync();
  const peer = () => studio.links.library.status().taskModelSync?.peers[0]?.state;
  expect(peer()).toBe("synced");
  expect(laptop.ctx.settings()).toEqual({ ...defaults, taskModelConfigurations: [preset] });
  expect((await laptop.remote(studio.links).settings()).settings).not.toHaveProperty("taskModelConfigurations");

  const updated = { ...preset, name: "Podcast", settings: { ...savedChoices, watching: "off" } };
  await studio.client.updateSettings({ taskModelConfigurations: [updated] });
  expect(peer()).toBe("syncing");
  await vi.waitFor(() => {
    expect(laptop.ctx.settings()).toEqual({ ...defaults, taskModelConfigurations: [updated] });
    expect(peer()).toBe("synced");
  }, { timeout: 6_000 });

  await laptop.client.updateSettings(updated.settings);
  await studio.links.library.sync();
  expect(studio.ctx.settings()).toMatchObject({ ...updated.settings, taskModelConfigurations: [updated] });
  await studio.client.updateSettings({ taskModelConfigurations: [] });
  await laptop.links.library.sync();
  await studio.links.library.sync();
  expect(laptop.ctx.settings()).toMatchObject({ ...updated.settings, taskModelConfigurations: [] });
  expect(peer()).toBe("synced");
});

it("rejects a stale task model save atomically and accepts a retry against the latest configuration", async () => {
  const { studio, laptop } = await paired();
  studio.links.library.stop();
  laptop.links.library.stop();
  const read = async () => taskModelRevision((await laptop.client.settings()).settings);
  const original = await read();
  const preset = { id: "aaaaaaaaaaaa", name: "Interview", settings: savedChoices };
  await studio.client.updateSettings({ taskModelConfigurations: [preset] });
  await laptop.links.library.sync();
  const synced = laptop.ctx.settings();
  const stale = { status: 409, code: "task_models_changed", message: expect.stringContaining("try again") };
  await expect(laptop.client.updateSettings({ listening: "off", taskModelConfigurations: [], checkIn: "less" }, original))
    .rejects.toMatchObject(stale);
  expect(laptop.ctx.settings()).toEqual(synced);

  const current = await read();
  await studio.client.updateSettings({ watching: "test:video" });
  await laptop.links.library.sync();
  await expect(laptop.client.updateSettings({ taskModelConfigurations: [] }, current)).rejects.toMatchObject(stale);
  expect(laptop.ctx.settings()).toMatchObject({ watching: "test:video", taskModelConfigurations: [preset] });

  const latest = await read();
  await laptop.client.updateSettings({ checkIn: "less" });
  const renamed = { ...preset, name: "Documentary" };
  const { settings } = await laptop.client.updateSettings({ taskModelConfigurations: [renamed] }, latest);
  expect(settings).toMatchObject({ checkIn: "less", watching: "test:video", taskModelConfigurations: [renamed] });
  expect(settings).not.toHaveProperty("expectedTaskModelRevision");
  await studio.links.library.sync();
  expect(studio.ctx.settings().taskModelConfigurations).toEqual([renamed]);
});

it("merges offline configuration additions, updates and deletions independently on reconnect", async () => {
  const { studio, laptop, account } = await paired();
  studio.links.library.stop();
  laptop.links.library.stop();
  const a = { id: "aaaaaaaaaaaa", name: "Interview", settings: savedChoices };
  const b = { id: "bbbbbbbbbbbb", name: "Tutorial", settings: savedChoices };
  const c = { id: "cccccccccccc", name: "Credits", settings: { ...savedChoices, listening: "off" } };
  const d = { id: "dddddddddddd", name: "Trailer", settings: { ...savedChoices, taskModels: [] } };
  await studio.client.updateSettings({ taskModelConfigurations: [a, b] });
  await laptop.links.library.sync();
  await studio.links.library.sync();
  for (const computer of account.computers.values()) computer.online = false;
  await Promise.all([studio.links.refresh(), laptop.links.refresh()]);
  const updated = { ...a, settings: { ...savedChoices, imageGeneration: "test:images" } };
  await studio.client.updateSettings({ taskModelConfigurations: [updated, b, c] });
  await laptop.client.updateSettings({ taskModelConfigurations: [a, d] });
  for (const { links } of [studio, laptop]) expect(links.library.status().taskModelSync?.peers[0]?.state).toBe("offline");

  for (const computer of account.computers.values()) computer.online = true;
  await Promise.all([studio.links.reconnect(laptop.links.id), laptop.links.reconnect(studio.links.id)]);
  await laptop.links.library.sync();
  await studio.links.library.sync();
  await laptop.links.library.sync();
  for (const { ctx, links } of [studio, laptop]) {
    expect(ctx.settings().taskModelConfigurations).toEqual([updated, c, d]);
    expect(ctx.settings().taskModels).toEqual(DEFAULT_TASK_MODELS);
    expect(links.library.status().taskModelSync?.peers[0]?.state).toBe("synced");
  }
});

it("reads earlier model sync records without treating missing configurations as deletion or confirmation", async () => {
  const { studio, laptop } = await paired();
  await studio.client.updateSettings({ listening: "test:studio" });
  await laptop.client.updateSettings({ watching: "test:laptop" });
  studio.links.library.stop();
  laptop.links.library.stop();
  laptop.ctx.db.exec("UPDATE linked_task_models SET json=json_remove(json, '$.configurations')");
  const preset = { id: "aaaaaaaaaaaa", name: "Interview", settings: savedChoices };
  await laptop.client.updateSettings({ taskModelConfigurations: [preset] });
  laptop.links.library.stop();
  const request = laptop.links.request.bind(laptop.links);
  vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, ...args) => {
    const response = await request(peer, path, ...args);
    if (path !== "/library/index") return response;
    const index = await response.json() as { models: { configurations?: unknown } };
    delete index.models.configurations;
    return Response.json(index);
  });
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(laptop.ctx.settings()).toMatchObject({ listening: "test:studio", watching: "test:laptop", taskModelConfigurations: [preset] });
  expect(laptop.links.library.status(Date.now() + 30_000).taskModelSync?.peers[0]?.state).toBe("out_of_sync");
});

it("rechecks a reverted choice and restores imported task order without losing an independent addition", async () => {
  const { studio, laptop } = await paired();
  await syncByHand(studio, laptop);
  await studio.links.library.sync();
  await studio.client.updateSettings({ imageGeneration: "off" });
  await laptop.links.library.sync();
  await studio.client.updateSettings({ imageGeneration: "auto" });
  expect(studio.links.library.status().taskModelSync?.peers[0]?.state).toBe("syncing");
  const a = { id: "a", name: "Titles", description: "", model: "same" };
  const b = { id: "b", name: "Credits", description: "", model: "same" };
  await studio.client.updateSettings({ taskModels: [...DEFAULT_TASK_MODELS, a] });
  await laptop.client.updateSettings({ taskModels: [...DEFAULT_TASK_MODELS, b] });
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(laptop.ctx.settings().imageGeneration).toBe("auto");
  expect(laptop.ctx.settings().taskModels).toEqual([...DEFAULT_TASK_MODELS, a, b]);
  await laptop.client.updateSettings({ taskModels: [b, a, ...DEFAULT_TASK_MODELS] });
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(studio.ctx.settings().taskModels).toEqual([b, a, ...DEFAULT_TASK_MODELS]);
  expect(laptop.links.library.status().taskModelSync?.peers[0]?.state).toBe("synced");
});

it("keeps independent offline changes to media models, custom tasks and Review when reconnecting", async () => {
  const { studio, laptop, account } = await paired();
  studio.links.library.stop();
  laptop.links.library.stop();
  const task = { id: "titles", name: "Titles", description: "Opening credits", model: "test:titles" };
  await studio.client.updateSettings({ taskModels: [task] });
  await laptop.links.library.sync();
  await studio.links.library.sync();
  expect(laptop.ctx.settings().taskModels).toEqual([task]);

  for (const computer of account.computers.values()) computer.online = false;
  await Promise.all([studio.links.refresh(), laptop.links.refresh()]);
  const edited = { ...task, name: "Captions", description: "Spoken words", model: "test:captions", effort: "low" };
  const review = { id: REVIEW_TASK_ID, name: "Review", description: "", model: "test:review", serviceTier: "fast" };
  await studio.client.updateSettings({ listening: "test:audio", taskModels: [edited] });
  await laptop.client.updateSettings({ watching: "test:video", taskModels: [task, review] });
  for (const { links } of [studio, laptop]) expect(links.library.status().taskModelSync?.peers[0]?.state).toBe("offline");

  for (const computer of account.computers.values()) computer.online = true;
  await Promise.all([studio.links.reconnect(laptop.links.id), laptop.links.reconnect(studio.links.id)]);
  await laptop.links.library.sync();
  await studio.links.library.sync();
  for (const { ctx, links } of [studio, laptop]) {
    expect(ctx.settings()).toMatchObject({ listening: "test:audio", watching: "test:video", taskModels: [edited, review] });
    expect(links.library.status().taskModelSync?.peers[0]?.state).toBe("synced");
  }
  await laptop.client.updateSettings({ taskModels: [] });
  await studio.links.library.sync();
  expect(studio.ctx.settings().taskModels).toEqual([]);
});

it("keeps existing model choices over untouched defaults on the first sync after upgrading", async () => {
  const { studio, laptop } = await paired();
  studio.links.library.stop();
  laptop.links.library.stop();
  const motion = { ...DEFAULT_TASK_MODELS[0]!, model: "test:graphics", effort: "high" };
  await studio.client.updateSettings({ listening: "test:ears", taskModels: [motion] });
  await laptop.client.updateSettings({ imageGeneration: "off", watching: "test:eyes" });
  // These settings were already on disk in an earlier release without per-choice history.
  for (const { ctx } of [studio, laptop]) ctx.db.exec("DELETE FROM linked_task_models");
  await laptop.links.library.sync();
  await studio.links.library.sync();
  await laptop.links.library.sync();
  for (const { ctx, links } of [studio, laptop]) {
    expect(ctx.settings()).toMatchObject({ listening: "test:ears", watching: "test:eyes", imageGeneration: "off", taskModels: [motion] });
    expect(links.library.status().taskModelSync?.peers[0]?.state).toBe("synced");
  }
});

it("keeps both lists when concurrent additions exceed the task limit and catches up once there is room", async () => {
  const { studio, laptop } = await paired();
  await syncByHand(studio, laptop);
  const tasks = Array.from({ length: TASK_MODELS_MAX }, (_, i) => ({ id: "a" + i, name: "A" + i, description: "", model: "same" }));
  const extra = { id: "extra", name: "Extra", description: "", model: "same" };
  await studio.client.updateSettings({ taskModels: tasks });
  await laptop.client.updateSettings({ watching: "test:eyes", taskModels: [extra] });
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(studio.ctx.settings()).toMatchObject({ watching: "test:eyes", taskModels: tasks });
  expect(laptop.ctx.settings().taskModels).toEqual([extra]);
  expect(studio.links.library.status(Date.now() + 30_000).taskModelSync?.peers[0]?.state).toBe("out_of_sync");
  await studio.client.updateSettings({ taskModels: tasks.slice(1) });
  await laptop.links.library.sync();
  await studio.links.library.sync();
  expect(laptop.ctx.settings().taskModels).toHaveLength(TASK_MODELS_MAX);
  expect(laptop.ctx.settings().taskModels).toContainEqual(extra);
  expect(studio.ctx.settings().taskModels).toEqual(laptop.ctx.settings().taskModels);
});

it("keeps the legacy library index compatible and never reports task models synced with an older peer", async () => {
  const { studio, laptop } = await paired();
  await syncByHand(studio, laptop);
  await studio.client.updateSettings({ listening: "test:studio" });
  const { skill } = await studio.client.createSkill({ name: "legacy-style", content: "Keep pauses." });
  const legacy = await readReply<{ kind: string }[]>(await laptop.links.request(studio.links.id, "/library/index"));
  expect(Array.isArray(legacy)).toBe(true);
  expect(legacy).toContainEqual(expect.objectContaining({ kind: "skill", id: skill.id }));
  for (const entry of legacy) expect(["style", "skill", "lut", "transition"]).toContain(entry.kind);
  expect(JSON.stringify(legacy)).not.toContain("test:studio");

  const request = laptop.links.request.bind(laptop.links);
  vi.spyOn(laptop.links, "request").mockImplementation((peer, path, ...args) =>
    path === "/library/index" ? request(peer, path) : request(peer, path, ...args));
  await laptop.links.library.sync();
  expect(laptop.ctx.repos.skills.get(skill.id)?.content).toBe(skill.content);
  expect(laptop.ctx.settings().listening).toBe("auto");
  expect(laptop.links.library.status().taskModelSync?.peers).toMatchObject([{ id: studio.links.id, state: "unsupported" }]);
});

it("keeps task models separate when different accounts approve each other for project access", async () => {
  const { local, other, here, change, view } = await discovered();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  await view();
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  await local.client.updateSettings({ listening: "test:local",
    taskModelConfigurations: [{ id: "aaaaaaaaaaaa", name: "Private", settings: savedChoices }] });
  await other.client.updateSettings({ watching: "test:other" });
  await local.links.library.sync();
  await other.links.library.sync();
  expect(local.ctx.settings()).toMatchObject({ listening: "test:local", watching: "auto" });
  expect(other.ctx.settings()).toMatchObject({ listening: "auto", watching: "test:other" });
  expect(other.ctx.settings().taskModelConfigurations).toBeUndefined();
  expect((await other.remote(local.links).settings()).settings).not.toHaveProperty("taskModelConfigurations");
  for (const { links } of [local, other]) expect(links.library.status().taskModelSync?.peers ?? []).toEqual([]);
});

it("reports live librarySync state across synced, syncing, out-of-sync, poke, and offline peers", async () => {
  const { account, studio, laptop } = await paired();
  // Before syncing any library index, an online peer starts in syncing until verified.
  expect((await laptop.links.view()).librarySync).toMatchObject({
    state: "syncing",
    syncing: true,
    peers: [{ id: studio.links.id, name: "Mac Studio", state: "syncing" }],
  });

  const { styleGuide } = await laptop.client.createStyleGuide({ name: "studio-look", instructions: "Clean white captions.", isDefault: true });
  const { skill } = await laptop.client.createSkill({ name: "fast-cut", content: "Cut pauses." });
  const lut = await importLut(laptop.ctx, { filename: "cool.cube", text: "LUT_3D_SIZE 2\n" + ["0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1"].join("\n") });
  const bytes = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  vi.spyOn(studio.ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 1, width: 1920, height: 1080 } as never);
  vi.spyOn(laptop.ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 1, width: 1920, height: 1080 } as never);
  await importTransitionPack(laptop.ctx, { filename: "swipe.mp4", stream: (async function* () { yield bytes; })() });

  await studio.links.library.sync();
  await laptop.links.library.sync();

  const syncedView = (await laptop.links.view()).librarySync!;
  expect(syncedView.state).toBe("synced");
  expect(syncedView.syncing).toBe(false);
  expect(syncedView.kinds).toEqual({ style: "synced", skill: "synced", transition: "synced", lut: "synced" });
  expect(syncedView.peers[0]).toMatchObject({
    id: studio.links.id,
    state: "synced",
    pending: { style: [], skill: [], transition: [], lut: [] },
  });
  expect(syncedView.peers[0]?.lastSyncedAt).toBeTruthy();
  expect(listLuts(studio.ctx).map(l => l.id)).toContain(lut.id);
  expect(studio.ctx.repos.skills.get(skill.id)?.name).toBe("fast-cut");

  // Editing a style locally immediately marks only style as syncing with that style id pending,
  // and becomes out_of_sync if still unconfirmed past the grace window.
  await laptop.client.updateStyleGuide(styleGuide.id, { instructions: "Use bold yellow captions." });
  const afterEdit = laptop.links.library.status();
  expect(afterEdit.kinds.style).toBe("syncing");
  expect(afterEdit.kinds.skill).toBe("synced");
  expect(afterEdit.peers[0]?.pending.style).toEqual([styleGuide.id]);
  const pastGrace = laptop.links.library.status(Date.now() + 30_000);
  expect(pastGrace.kinds.style).toBe("out_of_sync");
  expect(pastGrace.state).toBe("out_of_sync");

  // Poking the peer pulls the update immediately, and the next index check confirms exact match.
  const poke = await laptop.links.request(studio.links.id, "/library/poke", { method: "POST" });
  expect(poke.status).toBe(204);
  await laptop.links.library.sync();
  expect(studio.ctx.repos.styleGuides.get(styleGuide.id)?.instructions).toBe("Use bold yellow captions.");
  expect(laptop.links.library.status()).toMatchObject({
    state: "synced",
    kinds: { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
  });

  // Peer goes offline with no local changes since last verification -> calm "offline" state.
  const studioNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;
  studioNet.online = false;
  await laptop.links.refresh();
  expect(laptop.links.library.status()).toMatchObject({
    state: "offline",
    kinds: { style: "offline", skill: "offline", transition: "offline", lut: "offline" },
  });

  // Editing while the peer is offline marks that specific kind/item out_of_sync until it returns.
  await laptop.client.updateStyleGuide(styleGuide.id, { instructions: "Offline edit." });
  expect(laptop.links.library.status()).toMatchObject({
    state: "out_of_sync",
    kinds: { style: "out_of_sync", skill: "offline" },
    peers: [{ id: studio.links.id, pending: { style: [styleGuide.id] } }],
  });

  // Peer returns online and syncs -> back to synced.
  studioNet.online = true;
  (laptop.links as unknown as { unreachable: Map<string, number> }).unreachable.clear();
  await laptop.links.refresh();
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(laptop.links.library.status().state).toBe("synced");
});

it("keeps a computer online, and its open project connected, while it is slow to answer", async () => {
  const { studio, laptop } = await paired();
  studio.links.library.stop();
  laptop.links.library.stop();
  const { project } = await laptop.client.createProject({ name: "Interview" });
  const socket = new WebSocket(laptop.remote(studio.links).wsUrl());
  await once(socket, "open");
  // The studio is still taking in a large transition, or looking through a slow drive, when the wait for its answer is over.
  const busy = new Promise<never>(() => {});
  vi.spyOn(studio.links.library, "receive").mockReturnValue(busy);
  vi.spyOn(studio.links.sends, "sendRequested").mockReturnValue(busy);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout([7000, 8000, 20_000].includes(ms) ? 200 : ms));
  const request = vi.spyOn(laptop.links, "request");
  const answer = (path: string) => request.mock.results[request.mock.calls.findIndex(call => call[1] === path)]?.value as Promise<Response> | undefined;
  const stillHere = async () => {
    expect(laptop.links.peers()).toMatchObject([{ name: "Mac Studio", online: true }]);
    socket.ping();
    await once(socket, "pong", { signal: AbortSignal.timeout(3000) });
  };
  try {
    // A skill saved here tells the studio to check its library, then reads the studio's.
    await laptop.client.createSkill({ name: "fast-cut", content: "Cut pauses." });
    for (const path of ["/library/poke", "/library/index"]) {
      await vi.waitFor(() => expect(answer(path)).toBeDefined(), { timeout: 10_000 });
      await expect(answer(path)).rejects.toThrow();
      await stillHere();
    }
    await expect(laptop.links.videoRequests.start({ source: studio.links.id, projectId: project.id,
      videos: [{ source: "folder", id: "camera", importId: crypto.randomUUID() }] }, new AbortController().signal))
      .rejects.toMatchObject({ code: "device_timeout" });
    await stillHere();
  } finally { socket.terminate(); }
});

it("marks shared-library sync requests with skipOfflineMark and a descriptor signal", async () => {
  const { studio, laptop } = await paired();
  studio.links.library.stop();
  laptop.links.library.stop();
  await studio.client.createSkill({ name: "large-pack", content: "Keep it tight." });

  const origRequest = laptop.links.request.bind(laptop.links);
  const recorded: Array<{ path: string; hasSignal: boolean; skipOfflineMark?: boolean }> = [];
  vi.spyOn(laptop.links, "request").mockImplementation((peer, path, init, options) => {
    if (path.startsWith("/library/")) {
      recorded.push({ path, hasSignal: Boolean(init?.signal), skipOfflineMark: options?.skipOfflineMark });
    }
    return origRequest(peer, path, init, options);
  });

  await laptop.links.library.sync();
  await (laptop.links.library as unknown as { pokePeers: () => Promise<void> }).pokePeers();

  const indexCall = recorded.find(r => r.path === "/library/index");
  const descCall = recorded.find(r => r.path.startsWith("/library/skill/"));
  const pokeCall = recorded.find(r => r.path === "/library/poke");
  expect(indexCall).toEqual({ path: "/library/index", hasSignal: true, skipOfflineMark: true });
  expect(descCall).toMatchObject({ hasSignal: true, skipOfflineMark: true });
  expect(pokeCall).toEqual({ path: "/library/poke", hasSignal: true, skipOfflineMark: true });

  // A failed library request with skipOfflineMark must leave the healthy peer online.
  vi.restoreAllMocks();
  const agent = (laptop.links as unknown as { agentFor: (node: string) => unknown }).agentFor;
  expect(agent).toBeTypeOf("function");
  vi.spyOn(laptop.links as unknown as { agentFor: (node: string) => { dispatch: () => never } }, "agentFor").mockImplementation(() => {
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  });
  await laptop.links.library.sync();
  await (laptop.links.library as unknown as { pokePeers: () => Promise<void> }).pokePeers();
  expect(laptop.links.peers().find(p => p.id === studio.links.id)?.online).toBe(true);
}, 30_000);

it("keeps GET /api/devices healthy and preserves saved styles when a stored style row fails schema validation", async () => {
  const { studio, laptop } = await paired();
  const { styleGuide } = await laptop.client.createStyleGuide({ name: "studio-look", instructions: "Clean white captions.", isDefault: true });
  await laptop.client.createSkill({ name: "fast-cut", content: "Cut pauses." });
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(laptop.links.library.status().state).toBe("synced");

  // Direct SQLite writes exceeding the usageRule limit are blocked by the style_guides validation trigger.
  const raw = (laptop.ctx.db.prepare("SELECT json FROM style_guides WHERE id = ?").get(styleGuide.id) as { json: string }).json;
  const corrupted = JSON.parse(raw) as Record<string, unknown>;
  corrupted.graphics = [{
    id: "gfx_bad_rule",
    name: "Float over the shoulder",
    kind: "graphic",
    html: "<div>Card</div>",
    editableText: true,
    usageRule: "x".repeat(600),
  }];
  expect(() =>
    laptop.ctx.db.prepare("UPDATE style_guides SET json = ? WHERE id = ?").run(JSON.stringify(corrupted), styleGuide.id),
  ).toThrow(/style_guides graphic usageRule must be at most 500 characters/);

  // Simulate a pre-existing out-of-schema row left behind by an earlier build before the trigger existed,
  // then re-run ensureGraphics so the trigger is back in place for subsequent writes.
  laptop.ctx.db.exec("DROP TRIGGER style_guides_validate_update;");
  laptop.ctx.db.prepare("UPDATE style_guides SET json = ? WHERE id = ?").run(JSON.stringify(corrupted), styleGuide.id);
  ensureGraphics(laptop.ctx.db);

  // GET /api/devices must stay 200 with live Tailscale/peer state and truthful out_of_sync style status.
  const devicesRes = await fetch(laptop.baseUrl + "/api/devices", { headers: { authorization: "Bearer " + laptop.token } });
  expect(devicesRes.status).toBe(200);
  const devicesBody = await devicesRes.json() as Awaited<ReturnType<typeof laptop.links.view>>;
  expect(devicesBody.state).toBe("on");
  expect(devicesBody.peers[0]).toMatchObject({ id: studio.links.id, online: true, status: "online" });
  expect(devicesBody.librarySync).toMatchObject({
    state: "out_of_sync",
    kinds: { style: "out_of_sync", skill: "synced", transition: "synced", lut: "synced" },
  });
  expect(devicesBody.librarySync?.peers[0]?.error).toMatch(/style_guides.*usageRule/);

  // Reading the broken table directly surfaces a clear stored-record error (500), never 400 "request validation failed".
  const stylesRes = await fetch(laptop.baseUrl + "/api/style-guides", { headers: { authorization: "Bearer " + laptop.token } });
  expect(stylesRes.status).toBe(500);
  const stylesBody = await stylesRes.json() as { error: { code: string; message: string } };
  expect(stylesBody.error.code).toBe("internal_error");
  expect(stylesBody.error.message).toMatch(/Saved style_guides record is invalid.*usageRule/);

  // Scanning/syncing must never tombstone saved styles or delete them on the peer.
  await laptop.links.library.sync();
  await studio.links.library.sync();
  const assetRow = laptop.ctx.db.prepare("SELECT deleted FROM linked_assets WHERE kind = 'style' AND id = ?").get(styleGuide.id) as { deleted: number };
  expect(assetRow.deleted).toBe(0);
  expect(studio.ctx.repos.styleGuides.get(styleGuide.id)?.name).toBe("studio-look");

  // Other healthy library kinds keep syncing normally while styles are unreadable.
  const { skill: peerSkill } = await studio.client.createSkill({ name: "keep-syncing", content: "Tighten gaps." });
  await laptop.links.library.sync();
  expect(laptop.ctx.repos.skills.get(peerSkill.id)?.name).toBe("keep-syncing");

  // Even an unexpected error in library.status() cannot break GET /api/devices.
  vi.spyOn(laptop.links.library, "status").mockImplementationOnce(() => { throw new Error("unexpected sync status failure"); });
  const guardedRes = await fetch(laptop.baseUrl + "/api/devices", { headers: { authorization: "Bearer " + laptop.token } });
  expect(guardedRes.status).toBe(200);
  expect((await guardedRes.json() as { state: string }).state).toBe("on");

  // Fixing the stored usageRule (including a 320-char rule within the raised 500-char limit) recovers sync cleanly.
  const longValidRule = "Float a screenshot over the studio camera. ".repeat(8).trim();
  expect(longValidRule.length).toBeGreaterThan(240);
  expect(longValidRule.length).toBeLessThanOrEqual(500);
  (corrupted.graphics as Array<Record<string, unknown>>)[0]!.usageRule = longValidRule;
  laptop.ctx.db.prepare("UPDATE style_guides SET json = ? WHERE id = ?").run(JSON.stringify(corrupted), styleGuide.id);

  await laptop.links.library.sync();
  await studio.links.library.sync();
  await laptop.links.library.sync();
  const recovered = laptop.links.library.status();
  expect(recovered.state).toBe("synced");
  expect(recovered.kinds).toEqual({ style: "synced", skill: "synced", transition: "synced", lut: "synced" });
  expect(recovered.peers[0]?.error).toBeUndefined();
  expect(studio.ctx.repos.styleGuides.get(styleGuide.id)?.graphics[0]?.usageRule).toBe(longValidRule);
});

/** Two linked computers with the same LUT and transition, which were saved on the laptop. */
async function sharingFiles() {
  const { studio, laptop } = await paired();
  const bytes = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  for (const { ctx } of [studio, laptop]) vi.spyOn(ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 1, width: 1920, height: 1080 } as never);
  const add = async (lut: string, transition: string) => {
    await importLut(laptop.ctx, { filename: lut, text: "LUT_3D_SIZE 2\n" + ["0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1"].join("\n") });
    await importTransitionPack(laptop.ctx, { filename: transition, stream: (async function* () { yield bytes; })() });
  };
  const settle = async () => { for (let i = 0; i < 2; i++) { await studio.links.library.sync(); await laptop.links.library.sync(); } };
  await add("cool.cube", "swipe.mp4");
  await settle();
  return { studio, laptop, add, settle, lists: [laptop.ctx.paths.luts, laptop.ctx.paths.transitions].map(folder => join(folder, "index.json")) };
}
/** What each list names, and whether every file of it is there. */
const savedFiles = async ({ ctx }: { ctx: Ctx }) => {
  const saved = [...listLuts(ctx).map(l => ({ ...l, folder: ctx.paths.luts })), ...listTransitionPacks(ctx).map(p => ({ ...p, folder: ctx.paths.transitions }))];
  for (const { folder, path } of saved) await stat(join(folder, path));
  return saved.map(i => i.name).sort();
};

it.each([
  ["was cut short", (list: string) => writeFile(list, "[{")],
  // Another program can hold it for a moment. A folder in its place can't be read on any system.
  ["can't be read", async (list: string) => { await rm(list); await mkdir(list); }],
])("keeps LUTs and transitions on every computer when the list of them on one %s", async (_how, spoil) => {
  const { studio, laptop, settle, lists } = await sharingFiles();
  expect(await savedFiles(studio)).toEqual(["Cool", "Swipe"]);
  const saved = await Promise.all(lists.map(list => readFile(list, "utf8")));
  for (const list of lists) await spoil(list);

  await settle();
  expect(await savedFiles(studio)).toEqual(["Cool", "Swipe"]);
  // The index another computer goes by says nothing about them, least of all that they were deleted.
  const index = await (await laptop.links.library.receive("/library/index", new Request("http://laptop/library/index"))).json() as { kind: string }[];
  expect(index.filter(r => r.kind === "lut" || r.kind === "transition")).toEqual([]);
  expect(laptop.links.library.status()).toMatchObject({
    state: "out_of_sync",
    kinds: { style: "synced", skill: "synced", transition: "out_of_sync", lut: "out_of_sync" },
    peers: [{ error: expect.stringMatching(/^Scarlet couldn’t read its list of (LUTs|transitions)\.$/) }],
  });

  // Readable again, and really empty: that is a delete, on both.
  for (const [i, list] of lists.entries()) { await rm(list, { recursive: true }); await writeFile(list, saved[i]!); }
  await settle();
  expect(laptop.links.library.status().state).toBe("synced");
  for (const m of [studio, laptop]) expect(await savedFiles(m)).toEqual(["Cool", "Swipe"]);
  for (const list of lists) await writeFile(list, "[]");
  await settle();
  expect(await savedFiles(studio)).toEqual([]);
});

it("takes names back from another computer when a damaged list is put right, and brings back what was deleted over one", async () => {
  const { studio, laptop, add, settle, lists } = await sharingFiles();
  for (const list of lists) await writeFile(list, "");
  // The next ones saved put the lists right. Only the studio still knows what the others were called.
  await add("warm.cube", "wipe.mp4");
  expect(await savedFiles(laptop)).toEqual(["Custom transition", "LUT", "Warm", "Wipe"]);
  await settle();
  for (const m of [studio, laptop]) expect(await savedFiles(m)).toEqual(["Cool", "Swipe", "Warm", "Wipe"]);

  // An earlier Scarlet took a damaged list for an empty one, and the studio deleted its copies. The laptop has the files.
  for (const list of lists) await writeFile(list, "[]");
  await settle();
  expect(await savedFiles(studio)).toEqual([]);
  for (const list of lists) await writeFile(list, "");
  await add("cold.cube", "push.mp4");
  await settle();
  for (const m of [studio, laptop]) expect(await savedFiles(m)).toEqual(["Cold", "Custom transition", "Custom transition 2", "LUT", "LUT 2", "Push"]);
  expect(laptop.links.library.status().state).toBe("synced");
});

it("serves cached local preview thumbnails for visual items while a file send is active", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Transfer Thumbs" });

  // Build a real short video, still image, and audio-only file on the sending computer.
  const video = join(laptop.root, "clip.mp4");
  const still = join(laptop.root, "still.png");
  const audio = join(laptop.root, "voice.wav");
  execFileSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "color=c=0x2266aa:s=320x180:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", video], { stdio: "ignore" });
  execFileSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "color=c=0xdd6622:s=160x90:d=0.1", "-frames:v", "1", still], { stdio: "ignore" });
  execFileSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "1", audio], { stdio: "ignore" });

  const startRes = await fetch(laptop.baseUrl + "/api/devices/sends", {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project.id, sources: [video, still, audio, "https://example.com/clip.mp4"] }),
  });
  expect(startRes.status).toBe(202);
  const { sends } = await startRes.json() as { sends: FileSend[] };
  const sendId = sends[0]!.id;
  await fetch(laptop.baseUrl + "/api/devices/sends/" + sendId, {
    method: "PUT",
    headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" },
    body: JSON.stringify({ paused: true }),
  });

  const extractSpy = vi.spyOn(laptop.ctx.render, "extractFrame");
  const frameUrl = (index: string | number, w = 320) =>
    `${laptop.baseUrl}/api/devices/sends/${sendId}/items/${index}/frame?token=${encodeURIComponent(laptop.token)}&w=${w}`;

  // Video item returns a real JPEG thumbnail, cached across repeated requests.
  const videoRes = await fetch(frameUrl(0, 320));
  expect(videoRes.status).toBe(200);
  expect(videoRes.headers.get("content-type")).toBe("image/jpeg");
  expect(videoRes.headers.get("cache-control")).toBe("private, max-age=3600");
  const videoBytes = Buffer.from(await videoRes.arrayBuffer());
  expect(videoBytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  expect(extractSpy).toHaveBeenCalledTimes(1);

  const cachedRes = await fetch(frameUrl(0, 320));
  expect(cachedRes.status).toBe(200);
  expect(Buffer.from(await cachedRes.arrayBuffer())).toEqual(videoBytes);
  expect(extractSpy).toHaveBeenCalledTimes(1);

  // Still image returns a real JPEG thumbnail.
  const stillRes = await fetch(frameUrl(1, 320));
  expect(stillRes.status).toBe(200);
  expect(Buffer.from(await stillRes.arrayBuffer()).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));

  // Audio, URL, out-of-range, and invalid index return 404/400 cleanly.
  expect((await fetch(frameUrl(2))).status).toBe(404);
  expect((await fetch(frameUrl(3))).status).toBe(404);
  expect((await fetch(frameUrl(99))).status).toBe(404);
  expect((await fetch(frameUrl("nope"))).status).toBe(400);

  // Once cancelled, the transfer thumbnail endpoint returns 404.
  await fetch(laptop.baseUrl + "/api/devices/sends/" + sendId, {
    method: "DELETE",
    headers: { authorization: "Bearer " + laptop.token },
  });
  expect((await fetch(frameUrl(0))).status).toBe(404);
});

it("reuses existing raw video files on the destination when moving a project, without uploading them", async () => {
  const { studio, laptop } = await paired();
  const sampleVideo = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  const altVideo = Buffer.from(sampleVideo);
  // Same byte length as sampleVideo, different interior payload -> must NOT be reused!
  altVideo[Math.floor(altVideo.length / 2)] ^= 0xff;

  // Destination (laptop) already has sampleVideo inside an unrelated project under a different filename,
  // and has altVideo's filename with different bytes in ~/Movies.
  const { project: existingProject } = await laptop.client.createProject({ name: "Existing on Laptop" });
  laptop.ctx.paths.ensureProject(existingProject.id);
  const existingOnLaptop = join(laptop.ctx.paths.media(existingProject.id), "med_existing.mp4");
  await writeFile(existingOnLaptop, sampleVideo);
  laptop.ctx.repos.projects.putMedia(existingProject.id, {
    id: "med_existing", kind: "video", name: "already-there-different-name.mp4",
    path: "med_existing.mp4", duration: 2,
  }, "ready");

  const laptopMovies = join(resolveHomeDir(laptop.ctx), process.platform === "darwin" ? "Movies" : "Videos");
  await mkdir(laptopMovies, { recursive: true });
  await writeFile(join(laptopMovies, "different-content.mp4"), sampleVideo); // same filename as altVideo below, wrong bytes!

  // Source (studio) project contains both the matching video and a same-size non-matching video.
  const { project } = await studio.client.createProject({ name: "Reimann Move" });
  const srcMatch = join(studio.root, "2026-12-03 10-20-30.mp4");
  const srcDiff = join(studio.root, "different-content.mp4");
  await writeFile(srcMatch, sampleVideo);
  await writeFile(srcDiff, altVideo);
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "med_match", kind: "video", name: "2026-12-03 10-20-30.mp4",
    path: srcMatch, storage: "linked", duration: 2,
  }, "ready");
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "med_diff", kind: "video", name: "different-content.mp4",
    path: srcDiff, storage: "linked", duration: 2,
  }, "ready");

  const uploadedPaths: string[] = [];
  const origRequest = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation((peer, path, init, opts) => {
    if (init?.method === "PUT" && /^\/move\/[^/]+\/file\/\d+$/.test(path)) uploadedPaths.push(path);
    return origRequest(peer, path, init, opts);
  });

  const job = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(job.state, job.error).toBe("done"), { timeout: 60_000 });

  // Only the non-matching file (and any non-media files) were uploaded; the matching raw video was reused locally!
  expect(job.reusedFiles).toBe(1);
  expect(job.reusedBytes).toBe(sampleVideo.length);
  expect(uploadedPaths).toHaveLength(1);

  // Moved project has exact bytes for both media files and stays intact even if the earlier project is deleted.
  const moved = laptop.ctx.repos.projects.get(project.id)!;
  const movedMatch = moved.media.find(m => m.name === "2026-12-03 10-20-30.mp4")!;
  const movedDiff = moved.media.find(m => m.name === "different-content.mp4")!;
  await rm(existingOnLaptop, { force: true });
  expect((await readFile(join(laptop.ctx.paths.media(project.id), movedMatch.path))).equals(sampleVideo)).toBe(true);
  expect((await readFile(join(laptop.ctx.paths.media(project.id), movedDiff.path))).equals(altVideo)).toBe(true);
});

it("falls back to normal upload when moving a project to an older peer that rejects /move/:id/reuse", async () => {
  const { studio, laptop } = await paired();
  const sampleVideo = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  const { project } = await studio.client.createProject({ name: "Legacy Peer Move" });
  const src = join(studio.root, "clip.mp4");
  await writeFile(src, sampleVideo);
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "med_legacy", kind: "video", name: "clip.mp4", path: src, storage: "linked", duration: 2,
  }, "ready");

  const origRequest = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, opts) => {
    if (/^\/move\/[^/]+\/reuse$/.test(path)) {
      return Response.json({ error: { code: "move_state", message: "This step of the move is already complete or unavailable." } }, { status: 409 });
    }
    return origRequest(peer, path, init, opts);
  });

  const job = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(job.state, job.error).toBe("done"), { timeout: 60_000 });
  expect(job.reusedFiles).toBeUndefined();
  const moved = laptop.ctx.repos.projects.get(project.id)!;
  expect((await readFile(join(laptop.ctx.paths.media(project.id), moved.media[0]!.path))).equals(sampleVideo)).toBe(true);
});

it("reuses existing raw videos on the destination during FileSends and direct remote imports without uploading bytes", async () => {
  const { studio, laptop } = await paired();
  const sampleVideo = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  const pngBytes = Buffer.concat([
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
    Buffer.alloc(300_000, "z"),
  ]);

  // Put sampleVideo in studio's default Scarlet video folder under a different name so content-based reuse finds it.
  const studioDef = defaultVideoFolder(studio.ctx);
  await mkdir(studioDef, { recursive: true });
  await writeFile(join(studioDef, "previously-transferred.mp4"), sampleVideo);

  // Put a copy on laptop to send to a new project on studio, along with a brand-new file.
  const existingOnLaptop = join(laptop.root, "2026-12-03 10-20-30.mp4");
  const brandNewOnLaptop = join(laptop.root, "fresh-still.png");
  await writeFile(existingOnLaptop, sampleVideo);
  await writeFile(brandNewOnLaptop, pngBytes);

  const { project } = await studio.client.createProject({ name: "Reimann MBS" });

  const uploadedUrls: string[] = [];
  const reuseUrls: string[] = [];
  const isUpload = (path: string, method?: string) =>
    (method === "POST" && (/^\/api\/projects\/[^/]+\/media(?:\?|$)/.test(path) || /^\/send\/[^/]+\/complete$/.test(path)))
    || (method === "PUT" && /^\/api\/projects\/[^/]+\/media\/chunks\/[^/]+$/.test(path));
  const origRequest = laptop.links.request.bind(laptop.links);
  const requestSpy = vi.spyOn(laptop.links, "request").mockImplementation((peer, path, init, opts) => {
    if (isUpload(path, init?.method)) uploadedUrls.push(path);
    if (init?.method === "POST" && path === "/media/reuse") reuseUrls.push(path);
    return origRequest(peer, path, init, opts);
  });

  // 1. Mixed FileSends batch: existing video is reused locally; new file uploads normally.
  const startRes = await fetch(laptop.baseUrl + "/api/devices/sends", {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project.id, sources: [existingOnLaptop, brandNewOnLaptop] }),
  });
  expect(startRes.status).toBe(202);
  await vi.waitFor(async () => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends", { headers: { authorization: "Bearer " + laptop.token } });
    expect((await res.json() as { sends: FileSend[] }).sends).toEqual([]);
  }, { timeout: 20_000 });

  expect(reuseUrls.length).toBeGreaterThanOrEqual(2);
  // Only the brand-new PNG was uploaded; the existing MP4 sent 0 upload bytes!
  expect(uploadedUrls).toHaveLength(1);
  const mediaList = (await studio.client.media(project.id)).media;
  expect(mediaList.map(m => m.name).sort()).toEqual(["2026-12-03 10-20-30.mp4", "fresh-still.png"]);

  // 2. Direct remote import proxy (/api/devices/to/:peer/api/projects/:id/media/import) also reuses without uploading.
  uploadedUrls.length = 0;
  const { project: project2 } = await studio.client.createProject({ name: "Direct Import Reuse" });
  const directRes = await fetch(`${laptop.baseUrl}/api/devices/to/${studio.links.id}/api/projects/${project2.id}/media/import`, {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ path: existingOnLaptop, name: "2026-12-03 10-20-30.mp4" }),
  });
  expect(directRes.status).toBe(201);
  expect(uploadedUrls).toEqual([]);
  expect((await studio.client.media(project2.id)).media.map(m => m.name)).toEqual(["2026-12-03 10-20-30.mp4"]);

  // 3. Older peer rejecting /media/reuse with 403 falls back cleanly to normal upload.
  uploadedUrls.length = 0;
  requestSpy.mockImplementation(async (peer, path, init, opts) => {
    if (path === "/media/reuse") return Response.json({ error: { code: "forbidden", message: "Do this on Studio." } }, { status: 403 });
    if (isUpload(path, init?.method)) uploadedUrls.push(path);
    return origRequest(peer, path, init, opts);
  });
  const { project: project3 } = await studio.client.createProject({ name: "Legacy Peer Send" });
  await fetch(laptop.baseUrl + "/api/devices/sends", {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project3.id, sources: [existingOnLaptop] }),
  });
  await vi.waitFor(async () => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends", { headers: { authorization: "Bearer " + laptop.token } });
    expect((await res.json() as { sends: FileSend[] }).sends).toEqual([]);
  }, { timeout: 20_000 });
  expect(uploadedUrls).toHaveLength(1);
  expect((await studio.client.media(project3.id)).media.map(m => m.name)).toEqual(["2026-12-03 10-20-30.mp4"]);
});

it.each(["lost request", "lost reply", "expired on an older peer", "missing files"])(
  "keeps a recoverable original across move retries and restarts after a %s", async interruption => {
    const { studio, laptop } = await paired();
    const { project } = await studio.client.createProject({ name: "Once only" });
    const file = (ctx: Ctx) => join(ctx.paths.project(project.id), "original.txt");
    await writeFile(file(studio.ctx), "only copy");
    const request = studio.links.request.bind(studio.links);
    let dropped = false;
    const interception = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init) => {
      if (!path.endsWith("/commit")) return request(peer, path, init);
      if (interruption === "lost reply") {
        const reply = await request(peer, path, init);
        await reply.body?.cancel();
      }
      dropped = true;
      throw new Error("offline");
    });
    const move = studio.links.moves.start(project.id, laptop.links.id);
    await vi.waitFor(() => expect(dropped, move.error).toBe(true), { timeout: 10_000 });
    expect(move.state).toBe("finishing");
    expect(studio.ctx.repos.projects.listDeleted().map(p => p.id)).toContain(project.id);
    const receiver = new ProjectMoves(laptop.links);
    laptop.ctx.db.prepare("UPDATE linked_incoming SET updated=? WHERE id=?").run(Date.now() - 25 * 3600_000, move.id);
    await receiver.recover();
    if (interruption === "expired on an older peer") {
      laptop.ctx.db.prepare("DELETE FROM linked_incoming WHERE id=?").run(move.id);
      await rm(join(laptop.root, "device-transfers", move.id), { recursive: true, force: true });
    } else if (interruption === "missing files") {
      await rm(join(laptop.root, "device-transfers", move.id, "files", "original.txt"));
    }
    expect(purgeTrash(studio.ctx, Date.now() + 31 * 86_400_000)).toBe(0);
    expect(await readFile(file(studio.ctx), "utf8")).toBe("only copy");
    interception.mockRestore();
    const sender = new ProjectMoves(studio.links);
    const restored = vi.fn();
    studio.ctx.bus.on("ws", event => {
      if (event.type === "devices.updated" && studio.ctx.repos.projects.header(project.id)) restored();
    });
    await sender.recover();
    expect(studio.ctx.db.prepare("SELECT 1 FROM linked_outgoing WHERE project=?").get(project.id)).toBeUndefined();
    if (interruption === "expired on an older peer" || interruption === "missing files") {
      expect(sender.list()).toMatchObject([{ state: "failed" }]);
      expect(restored).toHaveBeenCalled();
      expect(studio.ctx.repos.projects.header(project.id)?.name).toBe(project.name);
      expect(await readFile(file(studio.ctx), "utf8")).toBe("only copy");
      expect(laptop.ctx.repos.projects.header(project.id)).toBeFalsy();
      expect(laptop.ctx.db.prepare("SELECT 1 FROM linked_incoming WHERE id=?").get(move.id)).toBeUndefined();
    } else {
      expect(sender.list()).toMatchObject([{ state: "done" }]);
      expect(laptop.ctx.repos.projects.summaries().map(p => p.id)).toEqual([project.id]);
      expect(await readFile(file(laptop.ctx), "utf8")).toBe("only copy");
      expect(purgeTrash(studio.ctx, Date.now() + 31 * 86_400_000)).toBe(1);
    }
  });

it.each(["the place it had", "a new place"].flatMap(place =>
  ["it is removed here", "it removes this one", "it removes this one while this one is off", "this one signs out", "it was removed before an update"]
    .map(gone => [gone, place] as const)))(
  "brings a project back when the computer it was moving to can't confirm it any more because %s (signed in again, Tailscale gives it %s)", async (gone, place) => {
    const { studio, laptop, account } = await paired();
    account.keepsPlaces = place === "the place it had";
    const { project } = await projectToMove(studio);
    const { ctx, links } = studio, request = links.request.bind(links);
    let asked = false;
    const away = vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
      if (!path.endsWith("/commit")) return request(peer, path, init, options);
      asked = true;
      throw offline();
    });
    const move = links.moves.start(project.id, laptop.links.id);
    await vi.waitFor(() => expect(asked, move.error).toBe(true), { timeout: 10_000 });
    expect(move.state).toBe("finishing");
    expect(ctx.repos.projects.header(project.id)).toBeFalsy();
    const held = () => laptop.ctx.db.prepare("SELECT state FROM linked_incoming").all();
    expect(held()).toEqual([{ state: "sealed" }]);

    let { moves } = links;
    if (gone === "it is removed here") await links.remove(laptop.links.id);
    else if (gone === "it removes this one") await laptop.links.remove(links.id);
    else if (gone === "it removes this one while this one is off") {
      vi.spyOn(laptop.links, "request").mockRejectedValueOnce(offline());
      await laptop.links.remove(links.id);
      away.mockRestore();
      await moves.recover();
    } else if (gone === "this one signs out") await links.signOut();
    else {
      ctx.db.prepare("UPDATE device_peers SET removed=1").run();
      ({ moves } = new DeviceLinks(ctx, links.localPort, { name: "Mac Studio", net: null }));
    }
    await vi.waitFor(() => expect(moves.list()).toMatchObject([{ id: move.id, state: "failed",
      error: "The other computer is no longer linked, so the project stays on Mac Studio." }]), { timeout: 5_000 });
    expect(ctx.repos.projects.header(project.id)?.name).toBe("Interview");
    expect(ctx.db.prepare("SELECT id FROM linked_outgoing").all()).toEqual([]);
    away.mockRestore();
    if (moves !== links.moves) return;

    // It may be back one day. It gives up what it still holds, and the project can go there after all.
    expect(held()).toEqual([{ state: "sealed" }]);
    const newcomer = gone === "it is removed here" ? laptop : studio;
    if (gone !== "this one signs out") await newcomer.links.signOut();
    await newcomer.links.signIn();
    await linked(newcomer.links, (newcomer === laptop ? studio : laptop).links);
    await moves.recover();
    // A computer removed here isn't asked at its new place. It gives that up as the project's next move begins.
    if (account.keepsPlaces || gone !== "it is removed here") {
      await vi.waitFor(() => expect(held()).toEqual([]), { timeout: 5_000 });
      expect(await readdir(join(laptop.root, "device-transfers"))).toEqual([]);
    }
    const again = moves.start(project.id, laptop.links.id);
    await vi.waitFor(() => expect(again.state, again.error).toBe("done"), { timeout: 10_000 });
    expect(laptop.ctx.repos.projects.header(project.id)?.name).toBe("Interview");
    expect(held()).toEqual([{ state: "done" }]);
    expect(await readdir(join(laptop.root, "device-transfers"))).toEqual([]);
  });

it("says which computer keeps the project when the other one has lost the transfer", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const { ctx, links } = studio, request = links.request.bind(links);
  vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) =>
    path.endsWith("/commit") ? new Response("{}", { status: 404 }) : request(peer, path, init, options));
  const move = links.moves.start(project.id, laptop.links.id);
  // A computer that only asked for the move shows this as well.
  await vi.waitFor(() => expect(links.moves.list()).toMatchObject([{ id: move.id, state: "failed",
    error: "The other computer lost the transfer, so the project stays on Mac Studio. Try moving it again." }]), { timeout: 10_000 });
  expect(ctx.repos.projects.header(project.id)?.name).toBe("Interview");
});

it("keeps a project on both computers when one is removed before it could say that the project had arrived", async () => {
  const { studio, laptop, account } = await paired();
  account.keepsPlaces = true;
  const { project } = await projectToMove(studio);
  const { ctx, links } = studio, request = links.request.bind(links);
  let arrived = false;
  const lost = vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
    const reply = await request(peer, path, init, options);
    if (!path.endsWith("/commit")) return reply;
    await reply.body?.cancel();
    arrived = true;
    throw offline();
  });
  const move = links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(arrived, move.error).toBe(true), { timeout: 10_000 });
  await links.remove(laptop.links.id);
  const names = () => [studio, laptop].map(m => m.ctx.repos.projects.header(project.id)?.name);
  expect(names()).toEqual(["Interview", "Interview"]);
  lost.mockRestore();
  await laptop.links.signOut();
  await laptop.links.signIn();
  await linked(laptop.links, links);
  await links.moves.recover();
  await vi.waitFor(() => expect(ctx.db.prepare("SELECT id FROM linked_move_discards").all()).toEqual([]), { timeout: 5_000 });
  expect(names()).toEqual(["Interview", "Interview"]);
});

it("finishes a move once the computer it went to has signed out and in again", async () => {
  const { studio, laptop, account } = await paired();
  account.keepsPlaces = true;
  const { project } = await projectToMove(studio);
  const { ctx, links } = studio, request = links.request.bind(links);
  const away = vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path.endsWith("/commit")) throw offline();
    return request(peer, path, init, options);
  });
  const move = links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("finishing"), { timeout: 10_000 });
  await laptop.links.signOut();
  await laptop.links.signIn();
  await linked(laptop.links, links);
  away.mockRestore();
  await links.moves.recover();
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 5_000 });
  expect(ctx.db.prepare("SELECT id FROM linked_outgoing").all()).toEqual([]);
  expect(laptop.ctx.repos.projects.header(project.id)?.name).toBe("Interview");
});

it("finishes each move when the other computer signs out and in again while the one before is asked about", async () => {
  const { studio, laptop, account } = await paired();
  account.keepsPlaces = true;
  const { ctx, links } = studio, request = links.request.bind(links);
  let meanwhile = async () => {};
  const asked = new Set<string>(), { finishing } = links.moves as unknown as { finishing: Set<string> };
  const away = vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
    if (!path.endsWith("/commit")) return request(peer, path, init, options);
    await meanwhile();
    asked.add(path);
    throw offline();
  });
  const states = () => links.moves.list().map(m => m.state);
  for (const [i, name] of ["Interview", "Trailer"].entries()) {
    const { project } = await studio.client.createProject({ name });
    links.moves.start(project.id, laptop.links.id);
    // The other computer has been asked and couldn't be reached. One still asking would go on by itself after the restart below.
    await vi.waitFor(() => expect([states().at(-1), asked.size, finishing.size]).toEqual(["finishing", i + 1, 0]), { timeout: 10_000 });
  }
  // Scarlet starts again here and asks about the first.
  (links.moves as unknown as { jobs: Map<string, unknown> }).jobs.clear();
  meanwhile = async () => {
    away.mockRestore();
    await laptop.links.signOut();
    await laptop.links.signIn();
    await linked(laptop.links, links);
  };
  await links.moves.recover();
  await links.moves.recover();
  // Reconnecting inside `meanwhile` also triggers a background recover(); wait for its in-flight commit to finish.
  await vi.waitFor(() => expect(states()).toEqual(["done", "done"]), { timeout: 10_000 });
  expect(ctx.db.prepare("SELECT id FROM linked_outgoing").all()).toEqual([]);
  expect(laptop.ctx.repos.projects.summaries().map(p => p.name).sort()).toEqual(["Interview", "Trailer"]);
});

it.each(["the other computer is removed while it is out of reach", "the other computer is removed while a file is on its way",
  "it is the first to hear that the other computer removed this one"])("ends a move that is still copying when %s", async when => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const { ctx, links } = studio, request = links.request.bind(links);
  let asked = false;
  const away = vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
    if (!path.includes("/file/")) return request(peer, path, init, options);
    asked = true;
    if (when.endsWith("on its way")) await once(init!.signal!, "abort");
    throw offline();
  });
  const move = links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(asked, move.error).toBe(true), { timeout: 10_000 });
  if (!when.endsWith("on its way")) await vi.waitFor(() => expect(ctx.db.prepare("SELECT worker FROM linked_outgoing").all()).toEqual([{ worker: null }]));
  const ended = { state: "failed", error: "The other computer is no longer linked, so the project stays on Mac Studio." };
  if (when.startsWith("it is the first")) {
    vi.spyOn(laptop.links, "request").mockRejectedValueOnce(offline());
    await laptop.links.remove(links.id);
    away.mockRestore();
    await links.moves.recover();
    await vi.waitFor(() => expect(move.state).toBe("failed"), { timeout: 5_000 });
  } else await links.remove(laptop.links.id);
  expect(move).toMatchObject(ended);
  expect(ctx.db.prepare("SELECT id FROM linked_outgoing").all()).toEqual([]);
  await vi.waitFor(async () => expect(await readdir(join(studio.root, "device-transfers"))).toEqual([]), { timeout: 5_000 });
  expect(move).toMatchObject(ended);
  expect(ctx.repos.projects.header(project.id)?.name).toBe("Interview");
});

it("reserves copy slots and disk space only for incoming moves still copying", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Unrelated move" });
  const { db } = laptop.ctx;
  const begin = async () => {
    const { manifest } = await snapshot(studio.ctx, project.id);
    return studio.links.request(laptop.links.id, "/move/" + crypto.randomUUID() + "/begin",
      { method: "POST", body: manifestForPeer(manifest) });
  };
  for (let i = 0; i < 4; i++) {
    db.prepare(`INSERT INTO linked_incoming(id,peer,project,target,state,names,updated,bytes)
      VALUES(?,?,?,?,'copying','{}',?,?)`).run(crypto.randomUUID(), studio.links.id, "p" + i, "p" + i, Date.now(), 1e15);
  }
  expect(await (await begin()).json()).toMatchObject({ error: { code: "move_busy" } });
  db.exec("UPDATE linked_incoming SET state='sealed' WHERE project<>'p0'");
  expect(await (await begin()).json()).toMatchObject({ error: { code: "disk_space" } });
  // Older receivers recorded a nonzero reservation even after sealing.
  db.exec("UPDATE linked_incoming SET state='sealed'");
  expect(await (await begin()).json()).toMatchObject({ hash: expect.any(String) });
  expect(db.prepare("SELECT count(*) AS n FROM linked_incoming WHERE state='sealed'").get()).toEqual({ n: 4 });
});

it("releases cancelled moves while the old peer is offline and resumes cleanup separately after restart", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Cancelled" });
  const request = studio.links.request.bind(studio.links);
  const offline = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init) => {
    if (path.startsWith("/move/")) throw new Error("offline");
    return request(peer, path, init);
  });
  const { db } = studio.ctx;
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }));
  studio.links.moves.cancel(move.id);
  expect(move.state).toBe("cancelled");
  const again = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(again.id)).toEqual({ worker: null }));
  // An older engine shut down after cancelling but before it could reach the destination.
  db.prepare("UPDATE linked_outgoing SET state='discard' WHERE id=?").run(again.id);
  const restarted = new ProjectMoves(studio.links);
  expect(db.prepare("SELECT id FROM linked_move_discards").all()).toHaveLength(2);
  const third = restarted.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(third.id)).toEqual({ worker: null }));
  const resumed = new ProjectMoves(studio.links);
  expect(() => resumed.cancel(third.id, studio.links.id)).toThrow(/another computer/);
  resumed.cancel(third.id, laptop.links.id);
  expect(db.prepare("SELECT id FROM linked_outgoing").all()).toHaveLength(0);
  offline.mockRestore();
  await resumed.recover();
  await vi.waitFor(() => expect(db.prepare("SELECT id FROM linked_move_discards").all()).toHaveLength(0));
  const final = resumed.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(final.state, final.error).toBe("done"), { timeout: 60_000 });
});

it("resumes an interrupted project move from already-transferred files when the destination returns online", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Resumable Move" });
  const clipA = Buffer.alloc(128 * 1024, 0x41);
  const clipB = Buffer.alloc(128 * 1024, 0x42);
  const fileA = join(studio.root, "clipA.mp4");
  const fileB = join(studio.root, "clipB.mp4");
  await writeFile(fileA, clipA);
  await writeFile(fileB, clipB);
  const now = new Date().toISOString();
  studio.ctx.db.prepare("INSERT INTO media(id,project_id,status,json,created_at) VALUES(?,?,'ready',?,?)")
    .run("med_a", project.id, JSON.stringify({ id: "med_a", kind: "video", name: "Clip A", path: fileA, storage: "linked", duration: 2 }), now);
  studio.ctx.db.prepare("INSERT INTO media(id,project_id,status,json,created_at) VALUES(?,?,'ready',?,?)")
    .run("med_b", project.id, JSON.stringify({ id: "med_b", kind: "video", name: "Clip B", path: fileB, storage: "linked", duration: 2 }), now);

  // Drop the destination peer on the second file transfer so the move pauses in `copying` with file 0 already received!
  const laptopNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-macbook-pro")!;
  const origRequest = studio.links.request.bind(studio.links);
  const putPaths: string[] = [];
  let droppedOnce = false;
  vi.spyOn(studio.links, "request").mockImplementation(async (peerId, path, init) => {
    if (init?.method === "PUT" && path.includes("/file/")) {
      putPaths.push(path);
      if (!droppedOnce && path.endsWith("/file/1")) {
        droppedOnce = true;
        laptopNet.online = false;
        throw new Error("That computer isn’t reachable right now.");
      }
    }
    return origRequest(peerId, path, init);
  });

  const job = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(droppedOnce).toBe(true), { timeout: 10_000 });
  // Wait for the sender loop to unwind after the drop: it stays in `copying` (not failed/discarded).
  await vi.waitFor(() => {
    const row = studio.ctx.db.prepare("SELECT state, worker FROM linked_outgoing WHERE id = ?").get(job.id) as { state: string; worker: number | null };
    expect(row).toEqual({ state: "copying", worker: null });
  }, { timeout: 10_000 });

  // Peer comes back online -> recovery probes `/move/<id>/status`, skips already-received `/file/0`, and finishes `/file/1`!
  laptopNet.online = true;
  (studio.links as unknown as { unreachable: Map<string, number> }).unreachable.clear();
  studio.links.moves.recover();
  await vi.waitFor(() => expect(studio.links.moves.list().find(m => m.id === job.id)?.state).toBe("done"), { timeout: 60_000 });
  expect(putPaths.filter(p => p.endsWith("/file/0"))).toHaveLength(1);
  expect(putPaths.filter(p => p.endsWith("/file/1")).length).toBeGreaterThanOrEqual(2);
  const imported = laptop.ctx.repos.projects.get(project.id)!;
  expect(imported.media).toHaveLength(2);
  expect(await readFile(join(laptop.ctx.paths.media(project.id), imported.media.find(m => m.id === "med_b")!.path))).toEqual(clipB);
});

it("finishes a move that an earlier build began with every transcript a recording has had", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Begun before the update" });
  const { ctx } = studio;
  await mkdir(ctx.paths.media(project.id), { recursive: true });
  await writeFile(join(ctx.paths.media(project.id), "mic.wav"), "recording");
  ctx.repos.projects.putMedia(project.id, { id: "med_mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 1, transcriptId: "trs_fixed" }, "ready");
  for (const id of ["trs_misspelled", "trs_fixed"]) ctx.repos.transcripts.put({ id, mediaId: "med_mic", projectId: project.id, segments: [] });
  const request = studio.links.request.bind(studio.links);
  const away = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init) => {
    if (path.startsWith("/move/")) throw new Error("offline");
    return request(peer, path, init);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(ctx.db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }), { timeout: 10_000 });
  // What that build would have saved to carry on from: every transcript, and a digest of the records with them.
  const file = join(studio.root, "device-transfers", `outgoing-${move.id}.json`);
  const begun = JSON.parse(await readFile(file, "utf8"));
  const transcripts = ctx.db.prepare("SELECT * FROM transcripts WHERE project_id=?").all(project.id);
  begun.manifest.rows.transcripts = transcripts;
  begun.revision = digest(JSON.stringify({ ...projectRows(ctx, project.id), transcripts }));
  await writeFile(file, JSON.stringify(begun));
  away.mockRestore();
  await studio.links.moves.recover();
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(laptop.ctx.repos.projects.getMedia("med_mic")?.transcriptId).toBe("trs_fixed");
  expect(laptop.ctx.repos.transcripts.get("trs_fixed")).not.toBeNull();
});

it.each(["it fails", "the other computer goes away"])("takes a project move up again once there is room, when %s on a full disk", async end => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Documentary" });
  const { db } = studio.ctx;
  db.exec(`CREATE TRIGGER full_disk BEFORE UPDATE ON linked_outgoing BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;
    CREATE TRIGGER full_disk_discards BEFORE INSERT ON linked_move_discards BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
  const request = studio.links.request.bind(studio.links);
  const away = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init) => {
    if (end !== "it fails" && path.startsWith("/move/")) throw new Error("offline");
    return request(peer, path, init);
  });
  const stray = vi.fn();
  process.on("unhandledRejection", stray); // Scarlet's engine can stop on one.
  try {
    const move = studio.links.moves.start(project.id, laptop.links.id);
    // Nothing waits for a move, so the save its end asks for fails in the log.
    await vi.waitFor(() => expect(studio.logs).toContainEqual(expect.stringMatching(/^\[devices\] .*database or disk is full/)), { timeout: 10_000 });
    expect(move.state).toBe(end === "it fails" ? "failed" : "copying");

    db.exec("DROP TRIGGER full_disk; DROP TRIGGER full_disk_discards");
    away.mockRestore();
    await studio.links.moves.recover();
    firstTryOnly();
    await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
    expect(move.error).toBeUndefined();
    expect(laptop.ctx.repos.projects.header(project.id)?.name).toBe(project.name);
    expect(stray).not.toHaveBeenCalled();
  } finally { process.off("unhandledRejection", stray); }
});

/** 2 MB that differ from one place to the next, so a copy joined at the wrong byte doesn't pass for it. */
const footage = Buffer.from(Uint32Array.from({ length: 500_000 }, (_, i) => Math.imul(i, 2654435761)).buffer);
/** A project with one recording, linked from a folder of the editor's. */
async function projectToMove({ ctx, client, root }: Awaited<ReturnType<typeof machine>>, { name = "Interview.mov", folder = "Footage" } = {}) {
  const { project } = await client.createProject({ name: "Interview" });
  const file = join(root, folder, "interview.mov");
  await mkdir(join(root, folder), { recursive: true });
  await writeFile(file, footage);
  ctx.repos.projects.putMedia(project.id, { id: "med_" + project.id.slice(4), name, path: file, kind: "video", storage: "linked" }, "ready");
  return { project, file };
}
const offline = () => new HttpError(503, "device_offline", "That computer isn’t reachable right now.");
/** The half copy of the recording on the computer it is moving to. */
async function halfCopy({ root }: { root: string }, move: string) {
  const files = join(root, "device-transfers", move, "files");
  const name = (await readdir(files, { recursive: true })).find(n => n.endsWith(".part"));
  return join(files, name ?? "none.part");
}

it.each(["begin", "reuse", "file", "seal"])("takes a move up again when its computer stopped during %s and nothing closed the connection", async step => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links), received = vi.spyOn(laptop.links.moves, "receive");
  const held = new AbortController();
  clean.push(async () => held.abort());
  const offsets: Array<string | null> = [];
  let stopped = false;
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init = {}, options) => {
    if (path.includes("/file/")) offsets.push(new Headers(init.headers).get("x-scarlet-offset"));
    if (stopped || !path.includes("/" + step)) return request(peer, path, init, options);
    stopped = true;
    const start = init.body instanceof ReadableStream ? footage.subarray(0, 1_000_000) : Buffer.from(String(init.body)).subarray(0, 20);
    void request(peer, path, { method: init.method, signal: held.signal, body: new ReadableStream({ start: c => c.enqueue(new Uint8Array(start)) }) }).catch(() => {});
    await vi.waitFor(() => expect(received.mock.calls.map(call => call[1])).toContain(path), { timeout: 10_000 });
    if (step === "file") await vi.waitFor(async () => expect((await stat(await halfCopy(laptop, move.id))).size).toBe(1_000_000), { timeout: 10_000 });
    throw offline();
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }), { timeout: 10_000 });
  await studio.links.moves.recover();
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(offsets).toEqual(step === "file" ? [null, "1000000"] : [null]);
  const [recording] = laptop.ctx.repos.projects.listMedia(project.id);
  expect((await readFile(join(laptop.ctx.paths.media(project.id), recording!.path))).equals(footage)).toBe(true);
});

/**
 * The checks a computer makes while it waits for the other one's answer, without the wait between them. On a busy
 * computer any step can outlast two of these, so they run only `when` the step a test is about is waiting.
 */
function checkOften(when: () => boolean) {
  const { setInterval } = globalThis;
  vi.spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms: number) =>
    ms === 15_000 ? setInterval(() => { if (when()) run(); }, 50) : setInterval(run, ms)) as typeof setInterval);
}

it.each([["status", false], ["begin", false], ["reuse", false], ["file", false], ["file", true], ["seal", false]])("asks for %s again when the other Scarlet crashed and never answers (older Scarlet there: %s)", async (step, older) => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links);
  let crashed = false, waiting = false;
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => {
    // It doesn't know the question, and finds no such step.
    if (older && path.endsWith("/working")) return Response.json({ error: { code: "move_state", message: "This step of the move is already complete or unavailable." } }, { status: 409 });
    if (crashed || !path.includes("/" + step)) return request(peer, path, init, options);
    crashed = waiting = true;
    // It is running again already, and nothing closed the connection.
    return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => { waiting = false; reject(offline()); }));
  });
  checkOften(() => waiting);
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }), { timeout: 10_000 });
  await studio.links.moves.recover();
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(laptop.ctx.repos.projects.header(project.id)?.name).toBe("Interview");
});

it.each([false, true])("waits for a step the other computer takes long over (older Scarlet there: %s)", async older => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links), received = vi.spyOn(laptop.links.moves, "receive"), asked: string[] = [];
  let checks = 0, waiting = false;
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init = {}, options) => {
    if (!path.startsWith("/move/")) return request(peer, path, init, options);
    if (path.endsWith("/working")) {
      checks++;
      // It doesn't know the question, and says that the transfer is still writing.
      if (older) return Response.json({ error: { code: "move_busy", message: "The transfer is still writing." } }, { status: 409 });
      return request(peer, path, init, options);
    }
    asked.push(path.split("/")[3]!);
    if (!path.endsWith("/begin")) return request(peer, path, init, options);
    const list = Buffer.from(String(init.body));
    return request(peer, path, { ...init, body: new ReadableStream({ async start(c) {
      c.enqueue(new Uint8Array(list.subarray(0, 100)));
      await vi.waitFor(() => expect(received.mock.calls.map(call => call[1])).toContain(path), { timeout: 10_000 });
      waiting = true;
      await vi.waitFor(() => expect(checks).toBeGreaterThan(5), { timeout: 10_000 });
      waiting = false;
      c.enqueue(new Uint8Array(list.subarray(100)));
      c.close();
    } }) }, options);
  });
  checkOften(() => waiting);
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(asked).toEqual(["status", "begin", "reuse", "file", "seal", "commit"]);
});

it("clears a cancelled move whose connection is still open, and moves the project again", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links), held = new AbortController();
  clean.push(async () => held.abort());
  let stopped = false;
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init = {}, options) => {
    if (stopped || !path.includes("/file/")) return request(peer, path, init, options);
    stopped = true;
    void request(peer, path, { method: init.method, signal: held.signal, body: new ReadableStream({ start: c => c.enqueue(new Uint8Array(footage.subarray(0, 1_000_000))) }) }).catch(() => {});
    await vi.waitFor(async () => expect((await stat(await halfCopy(laptop, move.id))).size).toBe(1_000_000), { timeout: 10_000 });
    throw offline();
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }), { timeout: 10_000 });
  studio.links.moves.cancel(move.id);
  // The half copy goes at once, and the space and the place kept for it with it.
  await vi.waitFor(() => expect(db.prepare("SELECT id FROM linked_move_discards").all()).toEqual([]), { timeout: 10_000 });
  expect(laptop.ctx.db.prepare("SELECT id FROM linked_incoming").all()).toEqual([]);
  expect(await readdir(join(laptop.root, "device-transfers"))).toEqual([]);
  const again = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(again.state, again.error).toBe("done"), { timeout: 60_000 });
});

it("asks again how far a half copy is when it isn't what it was", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links), held = new AbortController();
  clean.push(async () => held.abort());
  const put = (peer: string, path: string, bytes: number) => void request(peer, path, { method: "PUT", signal: held.signal,
    body: new ReadableStream({ start: c => c.enqueue(new Uint8Array(footage.subarray(0, bytes))) }) }).catch(() => {});
  const halfway = async (bytes: number) => vi.waitFor(async () => expect((await stat(await halfCopy(laptop, move.id))).size).toBe(bytes), { timeout: 10_000 });
  const offsets: Array<string | null> = [];
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init = {}, options) => {
    if (!path.includes("/file/")) return request(peer, path, init, options);
    offsets.push(new Headers(init.headers).get("x-scarlet-offset"));
    if (offsets.length === 1) {
      put(peer, path, 1_980_000);
      await halfway(1_980_000);
      throw offline();
    }
    if (offsets.length === 2) {
      // The other computer slept through an earlier try. What was on the way to it arrives now and starts the file over.
      put(peer, path, 300_000);
      await halfway(300_000);
    }
    return request(peer, path, init, options);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  for (let tries = 1; tries <= 2; tries++) {
    await vi.waitFor(() => {
      expect(offsets, move.error).toHaveLength(tries);
      expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id), move.error).toEqual({ worker: null });
    }, { timeout: 10_000 });
    await studio.links.moves.recover();
  }
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(offsets).toEqual([null, "1980000", "300000"]);
  const [recording] = laptop.ctx.repos.projects.listMedia(project.id);
  expect((await readFile(join(laptop.ctx.paths.media(project.id), recording!.path))).equals(footage)).toBe(true);
});

it("finishes a move when every step is asked twice at once, and again after its answer was lost", async () => {
  const { studio, laptop } = await paired();
  const { project, file } = await projectToMove(studio);
  // Short enough to arrive in one go. This network can't use a connection again that was refused halfway through a file.
  const short = footage.subarray(0, 20_000);
  await writeFile(file, short);
  const request = studio.links.request.bind(studio.links), asked: string[] = [];
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init = {}, options) => {
    if (!path.startsWith("/move/")) return request(peer, path, init, options);
    const step = path.split("/")[3]!, copy = () => ({ ...init, ...(init.body instanceof ReadableStream && {
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(short)); c.close(); } }),
    }) });
    asked.push(step);
    const answers = await Promise.all([request(peer, path, init, options), request(peer, path, copy(), options)]);
    const statuses = answers.map(a => a.status);
    // One of the two may be told to try again, never that the move can't go on.
    expect(statuses.filter(status => status !== 503), step).toContain(step === "status" ? 404 : 200);
    expect(statuses.filter(status => ![200, 404, 503].includes(status)), step).toEqual([]);
    await Promise.all(answers.map(a => a.body?.cancel()));
    return request(peer, path, copy(), options);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(asked).toEqual(["status", "begin", "reuse", "file", "seal", "commit"]);
  // Clearing up after a move that has arrived leaves it be.
  for (let i = 0; i < 2; i++) expect((await request(laptop.links.id, `/move/${move.id}/discard`, { method: "POST" })).status).toBe(200);
  const [recording] = laptop.ctx.repos.projects.listMedia(project.id);
  expect((await readFile(join(laptop.ctx.paths.media(project.id), recording!.path))).equals(short)).toBe(true);
});

it("accepts the last step of a move again only for the same files", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const { manifest } = await snapshot(studio.ctx, project.id);
  const move = "/move/" + crypto.randomUUID(), seal = (hashes: string[]) => studio.links.request(laptop.links.id, move + "/seal", jsonRequest(hashes));
  expect((await studio.links.request(laptop.links.id, move + "/begin", { method: "POST", body: manifestForPeer(manifest) })).status).toBe(200);
  expect((await seal([])).status).toBe(200);
  expect((await seal([])).status).toBe(200);
  expect((await seal(["a".repeat(64)])).status).toBe(400);
});

it("starts a move over when the other computer stopped before it had recorded it", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links);
  let stopped = false;
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init = {}, options) => {
    if (stopped || !path.endsWith("/begin")) return request(peer, path, init, options);
    stopped = true;
    // Its Scarlet was killed with half of the list on disk.
    const stage = join(laptop.root, "device-transfers", path.split("/")[2]!);
    await mkdir(join(stage, "files"), { recursive: true });
    await writeFile(join(stage, "manifest.json"), String(init.body).slice(0, 100));
    throw offline();
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }), { timeout: 10_000 });
  await studio.links.moves.recover();
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(laptop.ctx.repos.projects.header(project.id)?.name).toBe("Interview");
});

it.each(["never heard", "heard, answer on its way", "heard, answer lost", "never heard, and an older Scarlet restored it"])(
  "calls a move off when its project is restored before the other computer confirmed it (%s)", async confirmation => {
    const { studio, laptop } = await paired();
    const { project } = await projectToMove(studio);
    const heard = confirmation.startsWith("heard");
    const request = studio.links.request.bind(studio.links);
    let asked = false, answer!: () => void;
    const answered = new Promise<void>(resolve => { answer = resolve; });
    const interception = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => {
      if (!path.endsWith("/commit")) return request(peer, path, init, options);
      const reply = heard && await request(peer, path, init, options);
      asked = true;
      if (reply && confirmation.endsWith("on its way")) { await answered; return reply; }
      if (reply) await reply.body?.cancel();
      throw offline();
    });
    const { db, repos } = studio.ctx, { moves } = studio.links;
    const move = moves.start(project.id, laptop.links.id);
    await vi.waitFor(() => expect(asked, move.error).toBe(true), { timeout: 10_000 });
    expect(move.state).toBe("finishing");
    if (confirmation.includes("older Scarlet")) {
      repos.projects.restore(project.id);
      await moves.recover();
    } else await studio.client.restoreProject(project.id);
    expect(moves.list()).toMatchObject([{ id: move.id, state: "cancelled" }]);
    expect(db.prepare("SELECT id FROM linked_outgoing").all()).toEqual([]);
    answer();
    interception.mockRestore();

    // Both go on as usual. The other computer gives up what it holds, unless the project had already arrived there.
    await moves.recover();
    await laptop.links.moves.recover();
    await vi.waitFor(() => expect(db.prepare("SELECT id FROM linked_move_discards").all()).toEqual([]), { timeout: 10_000 });
    expect(moves.list()).toMatchObject([{ id: move.id, state: "cancelled" }]);
    expect(repos.projects.header(project.id)?.name).toBe("Interview");
    expect(Boolean(laptop.ctx.repos.projects.header(project.id))).toBe(heard);
    expect(laptop.ctx.db.prepare("SELECT state FROM linked_incoming").all()).toEqual(heard ? [{ state: "done" }] : []);
    if (heard) return;
    await studio.client.updateProject(project.id, { name: "Interview, shorter" });
    const again = moves.start(project.id, laptop.links.id);
    await vi.waitFor(() => expect(again.state, again.error).toBe("done"), { timeout: 60_000 });
    expect(laptop.ctx.repos.projects.header(project.id)?.name).toBe("Interview, shorter");
  });

it.each(["cancelled", "called off by restoring the project"])("moves a project again before the other computer has heard that its last move was %s", async ended => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const { ctx: { db }, links, client } = studio, { moves } = links, request = links.request.bind(links);
  const lost = ended === "cancelled" ? "/seal" : "/commit";
  let begun!: () => void;
  const nextBegun = new Promise<void>(resolve => { begun = resolve; });
  vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path === "/move/" + move.id + lost) throw offline();
    if (path.endsWith("/discard")) await nextBegun;
    const reply = await request(peer, path, init, options);
    if (path.endsWith("/begin") && !path.includes(move.id)) begun();
    return reply;
  });
  const move = moves.start(project.id, laptop.links.id);
  if (ended === "cancelled") {
    await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id), move.error).toEqual({ worker: null }), { timeout: 10_000 });
    moves.cancel(move.id);
  } else {
    await vi.waitFor(() => expect(move.state, move.error).toBe("finishing"), { timeout: 10_000 });
    await client.restoreProject(project.id);
  }
  const next = moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(next.state, next.error).toBe("done"), { timeout: 60_000 });
  await vi.waitFor(() => expect(db.prepare("SELECT id FROM linked_move_discards").all()).toEqual([]), { timeout: 10_000 });
  expect(laptop.ctx.db.prepare("SELECT id,state FROM linked_incoming").all()).toEqual([{ id: next.id, state: "done" }]);
  expect(await readdir(join(laptop.root, "device-transfers"))).toEqual([]);
  const [recording] = laptop.ctx.repos.projects.listMedia(project.id);
  expect((await readFile(join(laptop.ctx.paths.media(project.id), recording!.path))).equals(footage)).toBe(true);
});

it("keeps the record of a move that arrives just as the next one would take its place", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const { links, client } = studio, request = links.request.bind(links);
  vi.spyOn(links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path === `/move/${move.id}/commit` || path.endsWith("/discard")) throw offline();
    return request(peer, path, init, options);
  });
  const move = links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("finishing"), { timeout: 10_000 });
  await client.restoreProject(project.id);
  const incoming = laptop.links.moves as unknown as { alone(id: string, ...rest: unknown[]): Promise<unknown> }, alone = incoming.alone.bind(incoming);
  let arrived = false;
  vi.spyOn(incoming, "alone").mockImplementation(async (id, ...rest) => {
    if (id === move.id && !arrived) {
      arrived = true;
      expect((await request(laptop.links.id, `/move/${id}/commit`, { method: "POST" })).status).toBe(200);
    }
    return alone(id, ...rest);
  });
  const next = links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(next).toMatchObject({ state: "failed", error: "This device already has an active copy of this project." }), { timeout: 10_000 });
  expect(arrived).toBe(true);
  expect(laptop.ctx.db.prepare("SELECT id,state FROM linked_incoming").all()).toEqual([{ id: move.id, state: "done" }]);
});

it("doesn't have the other computer take in a project restored just as it went to the Trash", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const { ctx, links: { moves } } = studio, stopMedia = ctx.stopMedia.bind(ctx);
  vi.spyOn(ctx, "stopMedia").mockImplementation((id, trashed) => {
    stopMedia(id, trashed);
    ctx.db.transaction(() => { ctx.repos.projects.restore(id); moves.callOff(id); }, "immediate")();
  });
  const asked = vi.spyOn(studio.links, "request");
  const move = moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => {
    expect(move.state, move.error).toBe("cancelled");
    expect(laptop.ctx.db.prepare("SELECT id FROM linked_incoming").all()).toEqual([]);
  }, { timeout: 10_000 });
  expect(asked.mock.calls.filter(([, path]) => path.endsWith("/commit"))).toEqual([]);
  expect(ctx.repos.projects.header(project.id)?.name).toBe("Interview");
});

it("moves a project only once the files another computer is sending it have arrived", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const file = join(laptop.root, "Second camera.png");
  await writeFile(file, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(300_000)]));
  const { sends } = laptop.links;
  const { sends: [send] } = await sends.start(studio.links.id, project.id, [file], "editor");
  sends.pause(send!.id, true);
  const early = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(early.state).not.toBe("copying"), { timeout: 10_000 });
  expect(early).toMatchObject({ state: "failed", error: "Wait for the files on their way to this project from another computer, or cancel them, before moving it." });
  expect(sends.list()).toMatchObject([{ id: send!.id, state: "paused" }]);

  sends.pause(send!.id, false);
  const { ctx } = studio;
  await vi.waitFor(() => {
    expect(ctx.db.prepare("SELECT id FROM files_on_the_way").all()).toEqual([]);
    expect(ctx.projectWorkPending(project.id)).toBe(false);
  }, { timeout: 15_000 });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(laptop.ctx.repos.projects.listMedia(project.id).map(m => m.name)).toEqual(["Second camera.png"]);
});

it("keeps a project where it is when another computer starts sending it files during the move", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links), id = crypto.randomUUID();
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => {
    // Asked every 2 s from then on. Files the laptop knows nothing of would be given up on.
    if (path === "/files-on-the-way") return Response.json({ sends: [{ id, sent: 0, total: 10 }] });
    if (path.endsWith("/seal")) studio.links.arrivals.announced(laptop.links.id, { id, projectId: project.id, total: 10, imports: [] });
    return request(peer, path, init, options);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state).not.toBe("copying"), { timeout: 10_000 });
  expect(move).toMatchObject({ state: "failed", error: expect.stringContaining("on their way") });
  expect(studio.ctx.repos.projects.header(project.id)?.name).toBe("Interview");
  await vi.waitFor(() => expect(laptop.ctx.db.prepare("SELECT id FROM linked_incoming").all()).toEqual([]), { timeout: 10_000 });
});

it.each(["Interview.mov", "Network intro.mov"])("names the recording a move can't find, whatever it is called (%s)", async name => {
  const { studio, laptop } = await paired();
  const { project, file } = await projectToMove(studio, { name });
  await rm(file);
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move).toMatchObject({ state: "failed", error: "Locate the missing footage before moving this project: " + name }), { timeout: 10_000 });
});

it.each([["Footage", "begin"], ["Offline Media", "begin"], ["Footage", "seal"]])("names a recording that goes away during a move, whatever its folder is called (%s, at %s)", async (folder, step) => {
  const { studio, laptop } = await paired();
  const { project, file } = await projectToMove(studio, { folder });
  const request = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => {
    // Its drive is unplugged.
    if (path.endsWith("/" + step)) await rm(file);
    return request(peer, path, init, options);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move).toMatchObject({ state: "failed", error: "Locate the missing footage before moving this project: Interview.mov" }), { timeout: 10_000 });
  expect(studio.ctx.repos.projects.header(project.id)?.name).toBe("Interview");
});

it.each(["back by then", "still away"])("tries again when a drive drops out while its recording is sent (%s)", async drive => {
  const { studio, laptop } = await paired();
  const { project, file } = await projectToMove(studio), folder = dirname(file);
  const request = studio.links.request.bind(studio.links);
  const interception = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path.endsWith("/reuse")) await rename(folder, folder + " away");
    return request(peer, path, init, options);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id), move.error).toEqual({ worker: null }), { timeout: 10_000 });
  // That says nothing about the other computer.
  expect(studio.links.peers()).toMatchObject([{ id: laptop.links.id, online: true }]);
  interception.mockRestore();
  if (drive === "back by then") await rename(folder + " away", folder);
  await studio.links.moves.recover();
  await vi.waitFor(() => expect(move).toMatchObject(drive === "back by then" ? { state: "done" }
    : { state: "failed", error: "Locate the missing footage before moving this project: Interview.mov" }), { timeout: 10_000 });
});

/** A small file beside the recording, which nothing reads before it is sent. */
async function styleGuide({ ctx }: { ctx: Ctx }, project: string) {
  const folder = join(ctx.paths.project(project), "style-guide"), file = join(folder, "brand.md");
  await mkdir(folder, { recursive: true });
  await writeFile(file, "Titles in white.\n".repeat(20));
  return file;
}

it.each([
  ["removed", (file: string) => rm(file)],
  ["cut short", (file: string) => truncate(file, 50)],
  ["added to", (file: string) => appendFile(file, "Captions in red.\n")],
] as const)("ends a move when a small file of the project is %s during it, and stays linked", async (_, change) => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const file = await styleGuide(studio, project.id);
  const request = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path.endsWith("/begin")) await change(file);
    return request(peer, path, init, options);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move).toMatchObject({ state: "failed", error: "The project changed during the move. Try again." }), { timeout: 10_000 });
  expect(studio.links.peers()).toMatchObject([{ id: laptop.links.id, online: true }]);
  expect(studio.ctx.repos.projects.header(project.id)?.name).toBe("Interview");
  await vi.waitFor(() => expect(laptop.ctx.db.prepare("SELECT id FROM linked_incoming").all()).toEqual([]), { timeout: 10_000 });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([true, false])("tries a file it can't read again before it ends the move (readable by then: %s)", async readable => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const file = await styleGuide(studio, project.id);
  await chmod(file, 0o000);
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id), move.error).toEqual({ worker: null }), { timeout: 10_000 });
  expect(studio.links.peers()).toMatchObject([{ id: laptop.links.id, online: true }]);
  if (readable) await chmod(file, 0o600);
  await studio.links.moves.recover();
  await vi.waitFor(() => expect(move).toMatchObject(readable ? { state: "done" } : { state: "failed", error: "“brand.md” can’t be read. Check that the file opens, then move the project again." }), { timeout: 60_000 });
});

it("says that this computer is full instead of waiting for the other one", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  // The graphics of an older project are kept packed. Getting them ready to go needs room here.
  vi.spyOn(graphicArchive, "warmProjectGraphics").mockRejectedValueOnce(outOfDiskError("prepare the original graphics"));
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move).toMatchObject({ state: "failed", error: expect.stringContaining("enough free disk space to prepare the original graphics") }), { timeout: 10_000 });
});

it("moves a recording whose name is longer than a file's can be, and still finds the copy already there", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const name = "Take ".repeat(64) + ".mp4", projects: string[] = [];
  // Google Drive has names like this. The laptop has the same recording in another project.
  for (const [{ client, ctx }, id, called] of [[studio, "med_long", name], [laptop, "med_there", "Interview.mp4"]] as const) {
    const { project } = await client.createProject({ name: "Interview" });
    ctx.paths.ensureProject(project.id);
    await writeFile(join(ctx.paths.media(project.id), id + ".mp4"), footage);
    ctx.repos.projects.putMedia(project.id, { id, name: called, path: id + ".mp4", kind: "video" }, "ready");
    projects.push(project.id);
  }
  const move = studio.links.moves.start(projects[0]!, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(move.reusedFiles).toBe(1);
  expect(laptop.ctx.repos.projects.listMedia(projects[0]!).map(m => m.name)).toEqual([name]);
});

/** Saved versions that come to `megabytes`, as a long edit leaves them. */
function longHistory({ ctx }: { ctx: Ctx }, project: string, megabytes: number, note = "x".repeat(1_000_000)) {
  const add = ctx.db.prepare("INSERT INTO timeline_versions(version,project_id,parent,json,author,change_id,description,created_at) VALUES(?,?,NULL,?,NULL,NULL,'Edit',?)");
  for (let i = 0; i < megabytes; i++) add.run(`v_${project.slice(4)}_${i}`, project, JSON.stringify({ note }), new Date().toISOString());
}

it("moves a project with more than 64 MB of edit history", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const { project } = await projectToMove(studio);
  longHistory(studio, project.id, 70);
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(laptop.ctx.db.prepare("SELECT count(*) AS n FROM timeline_versions WHERE project_id=?").get(project.id)).toEqual({ n: 70 });
});

it("doesn't read a long edit history again for every try while the other computer is away", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links);
  let away = true;
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (away) throw offline();
    return request(peer, path, init, options);
  });
  const { db } = studio.ctx, { moves } = studio.links;
  const read = vi.spyOn(moves as unknown as { loadOutgoingSnapshot(id: string): unknown }, "loadOutgoingSnapshot");
  const waiting = () => vi.waitFor(() => expect(db.prepare("SELECT state,worker FROM linked_outgoing").all()).toEqual([{ state: "copying", worker: null }]), { timeout: 10_000 });
  const move = moves.start(project.id, laptop.links.id);
  await waiting();
  read.mockClear();
  for (let tries = 0; tries < 3; tries++) { await moves.recover(); await waiting(); }
  expect(read).not.toHaveBeenCalled();
  away = false;
  await moves.recover();
  await vi.waitFor(() => expect(moves.list().find(m => m.id === move.id)?.state).toBe("done"), { timeout: 60_000 });
  expect(read).toHaveBeenCalledTimes(1);
});

// The quotes in a version count twice in the list that travels, so its size isn't known before that is written.
it.each([["as it is saved", 135, undefined], ["once it is written out", 70, '"'.repeat(500_000)]])("says plainly that a project has too much edit history to move (%s)", async (_, megabytes, note) => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  longHistory(studio, project.id, megabytes, note);
  const asked = vi.spyOn(studio.links, "request"), read = vi.spyOn(graphicArchive, "warmProjectGraphics");
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state).not.toBe("copying"), { timeout: 60_000 });
  expect(move).toMatchObject({ state: "failed", error: "This project has more edit history than a move can currently carry." });
  expect(asked.mock.calls.filter(([, path]) => path.endsWith("/begin"))).toEqual([]);
  // A small computer may not have the memory to read a history that is far too long.
  expect(read).toHaveBeenCalledTimes(note ? 1 : 0);
});

it("doesn't read a long edit history again for every file that arrives", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links), asked: string[] = [];
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => {
    const [, , id, step] = path.split("/");
    if (step !== "reuse" && step !== "file") return request(peer, path, init, options);
    asked.push(step);
    const list = join(laptop.root, "device-transfers", id!, "manifest.json");
    await rename(list, list + ".away");
    try { return await request(peer, path, init, options); } finally { await rename(list + ".away", list); }
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(asked).toEqual(["reuse", "file"]);
});

it("says to update an older computer that can't take a long edit history", async () => {
  const { studio, laptop } = await paired();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => path.endsWith("/begin")
    ? Response.json({ error: { code: "device_request", message: "Message is too large." } }, { status: 413 })
    : request(peer, path, init, options));
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state).toBe("failed"), { timeout: 10_000 });
  expect(move.error).toBe("This project has more edit history than Scarlet on the other computer can take. Update Scarlet there and try again.");
});

it("copies everything when the other computer won't look for copies it already has", async () => {
  const { studio, laptop } = await paired();
  firstTryOnly();
  const { project } = await projectToMove(studio);
  const request = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, options) => path.endsWith("/reuse")
    ? Response.json({ error: { code: "linked_device", message: "Array must contain at most 10000 element(s)" } }, { status: 400 })
    : request(peer, path, init, options));
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  const [recording] = laptop.ctx.repos.projects.listMedia(project.id);
  expect((await readFile(join(laptop.ctx.paths.media(project.id), recording!.path))).equals(footage)).toBe(true);
});

// Allow for private library setup through PowerShell on two or three Windows computers.
// The suite's own limit does. The render and automatic save each have their own five-second deadline below.
it.each(["host", "laptop"])("honors a linked export to the %s and keeps the rendered bytes available after release", async destination => {
  const { studio, laptop, account } = await paired();
  const remote = laptop.remote(studio.links);
  const movies = join(studio.root, "Movies");
  studio.ctx.options.env = { ...studio.ctx.options.env, SCARLET_EXPORTS_DIR: movies };
  const folder = join(movies, "Scarlet Exports");
  await mkdir(folder, { recursive: true });
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 2, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]), { parent: null });
  const bytes = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  vi.spyOn(studio.ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => writeFile(out, bytes));

  const owner = crypto.randomUUID(), name = "Final Cut.mp4";
  const onHost = destination === "host", ticket = onHost ? 0 : 42;
  const { render } = await remote.requestRender(project.id, {
    kind: "full", quality: "delivery", version, owner, export: { name, ticket, onHost },
  });
  await vi.waitFor(async () => expect((await remote.render(render.id)).render.state).toBe("done"), { timeout: 5_000 });
  // Wait only for this export. A laptop download never schedules a host save.
  if (onHost) await vi.waitFor(() => {
    expect(studio.ctx.repos.renders.get(render.id)?.export?.savedPath).toBe(join(folder, name));
  }, { timeout: 5_000 });
  expect((await remote.exports()).renders).toMatchObject([{ id: render.id, export: { owner, ticket, onHost, deviceId: laptop.links.id } }]);
  expect((await studio.client.exports()).renders).toEqual([]);
  if (onHost) {
    const path = join(folder, name);
    expect((await readFile(path)).equals(bytes)).toBe(true);
    const saved = await deviceRequest(laptop, "/exports/" + studio.links.id, "POST", { renderId: render.id, owner });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ path, downloadId: owner });
  }
  expect(await readdir(folder)).toEqual(onHost ? [name] : []);

  await remote.releaseRender(render.id, owner);
  expect((await remote.exports()).renders).toEqual([]);
  const download = await fetch(remote.renderFileUrl(render.id));
  expect(download.status).toBe(200);
  expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);

  // The render cache is disposable. Only the peer that requested a host save can still get that export.
  await rm(studio.ctx.paths.renders(project.id), { recursive: true, force: true });
  const resource = `/exports/${owner}/file`;
  const url = remote.fileUrl(resource);
  if (!onHost) {
    expect((await fetch(url)).status).toBe(404);
    return;
  }
  const other = await machine("Other laptop", account);
  await other.links.signIn();
  await linked(other.links, studio.links);
  expect((await fetch(other.remote(studio.links).fileUrl(resource))).status).toBe(404);
  const head = await fetch(url, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(bytes.length));
  const file = await fetch(url);
  expect(file.status).toBe(200);
  expect(file.headers.get("content-length")).toBe(String(bytes.length));
  expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true);
  const range = await fetch(url, { headers: { Range: "bytes=10-29" } });
  expect(range.status).toBe(206);
  expect(range.headers.get("content-range")).toBe(`bytes 10-29/${bytes.length}`);
  expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(10, 30));
  expect((await fetch(url, { headers: { Range: `bytes=${bytes.length}-` } })).status).toBe(416);

  const path = join(folder, name), original = join(folder, "original.mp4");
  await rename(path, original);
  await writeFile(path, Buffer.alloc(bytes.length, 1));
  expect((await fetch(url)).status).toBe(404);
  await rm(path);
  if (process.platform !== "win32") {
    await symlink(original, path);
    expect((await fetch(url)).status).toBe(404);
  }
});

type Machine = Awaited<ReturnType<typeof machine>>;
/** Exports that a linked computer asks for of a project here. Each render waits to be told whether it works. */
async function linkedExports({ ctx, client, links }: Machine, asking: Machine) {
  const { project } = await client.createProject({ name: "Interview" });
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 2, hasAudio: true }, "ready");
  const bytes = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  const remote = asking.remote(links), renders: { end(works: boolean): void; stopped: boolean }[] = [];
  vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out, options) => {
    const works = await new Promise<boolean>((resolve, reject) => {
      const render = { end: resolve, stopped: false };
      renders.push(render);
      (options as { signal: AbortSignal }).signal.addEventListener("abort", () => { render.stopped = true; reject(new Error("stopped")); });
    });
    if (!works) throw new Error("The encoder stopped.");
    await writeFile(out, bytes);
  });
  let asked = 0;
  return {
    project,
    /** Asks for one, and waits until its render is under way. `onHost` is one to be saved on this computer. */
    async ask(onHost: boolean) {
      const { version } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 - asked++ / 4 }]), { parent: null });
      await remote.requestRender(project.id, { kind: "full", quality: "delivery", version, owner: crypto.randomUUID(), export: { name: "Final Cut.mp4", ticket: 42, onHost } });
      await vi.waitFor(() => expect(renders).toHaveLength(asked), { timeout: 5_000 });
      return renders[asked - 1]!;
    },
    kept: () => ctx.renders.exports().map(r => r.export!.savedPath ? "saved" : r.state),
  };
}

it.each(["it is removed here", "it removes this one", "this one signs out", "it was removed before an update"])("lets go of the exports kept for a linked computer once %s", async gone => {
  const { studio, laptop, account } = await paired();
  const { ctx, links } = studio, { project, ask, kept } = await linkedExports(studio, laptop);
  (await ask(false)).end(true);
  await vi.waitFor(() => expect(kept()).toEqual(["done"]), { timeout: 5_000 });
  const render = await ask(false);
  expect(kept()).toEqual(["done", "running"]);
  // One that is only away can still collect them.
  const laptopNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-macbook-pro")!;
  laptopNet.signedIn = false;
  await links.refresh();
  expect(links.peers()).toMatchObject([{ online: false }]);
  expect(kept()).toEqual(["done", "running"]);
  laptopNet.signedIn = true;
  await linked(laptop.links, links);

  if (gone === "it is removed here") await links.remove(laptop.links.id);
  else if (gone === "it removes this one") await laptop.links.remove(links.id);
  else if (gone === "this one signs out") await links.signOut();
  else {
    ctx.db.prepare("UPDATE device_peers SET removed=1").run();
    new DeviceLinks(ctx, links.localPort, { name: "Mac Studio", net: null });
  }
  expect(kept()).toEqual([]);
  await vi.waitFor(() => expect(render.stopped).toBe(true), { timeout: 5_000 });
  // They kept the project from being backed up or moved.
  await vi.waitFor(() => expect(projectRows(ctx, project.id)).toBeTruthy(), { timeout: 5_000 });
});

it.each(["it is removed here", "it signs out and in again", "this one signs out", "it was removed before an update"])(
  "saves a video that a linked computer wanted saved here even once %s, and lets go of it after that", async gone => {
    const { studio, laptop, account } = await paired();
    account.keepsPlaces = true;
    const { ctx, links } = studio;
    ctx.options.env = { ...ctx.options.env, SCARLET_EXPORTS_DIR: studio.root };
    const { project, ask, kept } = await linkedExports(studio, laptop);
    (await ask(true)).end(true);
    await vi.waitFor(() => expect(kept()).toEqual(["saved"]), { timeout: 5_000 });
    const render = await ask(true);

    if (gone === "it is removed here") await links.remove(laptop.links.id);
    else if (gone === "this one signs out") await links.signOut();
    else if (gone === "it was removed before an update") {
      ctx.db.prepare("UPDATE device_peers SET removed=1").run();
      new DeviceLinks(ctx, links.localPort, { name: "Mac Studio", net: null });
    } else {
      await laptop.links.signOut();
      await laptop.links.signIn();
      await linked(laptop.links, links);
    }
    expect(kept()).toEqual(["running"]);
    render.end(true);
    await vi.waitFor(() => expect(kept()).toEqual([]), { timeout: 5_000 });
    expect((await readdir(join(studio.root, "Scarlet Exports"))).sort()).toEqual(["Final Cut (2).mp4", "Final Cut.mp4"]);
    await vi.waitFor(() => expect(projectRows(ctx, project.id)).toBeTruthy(), { timeout: 5_000 });
  });

it("lets go of a video that a computer no longer linked wanted saved here when it can't be made or saved", async () => {
  const { studio, laptop } = await paired();
  const { ctx, links } = studio, folder = join(studio.root, "Scarlet Exports");
  ctx.options.env = { ...ctx.options.env, SCARLET_EXPORTS_DIR: studio.root };
  const { project, ask, kept } = await linkedExports(studio, laptop);
  const couldNotSave = (times: number) => vi.waitFor(() =>
    expect(studio.logs.filter(line => /auto-saving host export .* failed/.test(line))).toHaveLength(times), { timeout: 5_000 });
  const block = async () => { await rm(folder, { recursive: true, force: true }); await writeFile(folder, "A file in the folder's place"); };
  await block();
  (await ask(true)).end(true);
  await couldNotSave(1);
  expect(kept()).toEqual(["done"]);
  await rm(folder);
  // Nobody can press Retry there any more, so that one is tried again.
  let render = await ask(true);
  await links.remove(laptop.links.id);
  await vi.waitFor(() => expect(kept()).toEqual(["running"]), { timeout: 5_000 });
  expect(await readdir(folder)).toEqual(["Final Cut.mp4"]);
  render.end(false);
  await vi.waitFor(() => expect(kept()).toEqual([]), { timeout: 5_000 });
  await vi.waitFor(() => expect(projectRows(ctx, project.id)).toBeTruthy(), { timeout: 5_000 });

  await laptop.links.signOut();
  await laptop.links.signIn();
  await linked(laptop.links, links);
  render = await ask(true);
  await links.remove(laptop.links.id);
  await block();
  render.end(true);
  await couldNotSave(2);
  await vi.waitFor(() => expect(kept()).toEqual([]), { timeout: 5_000 });
});

it("automatically saves an onHost export on the host machine when its render finishes and keeps saveOnDevice idempotent", async () => {
  const { studio, laptop } = await paired();
  const exportsDir = join(studio.root, "saved-exports");
  const prevEnv = studio.ctx.options.env;
  studio.ctx.options.env = { ...prevEnv, SCARLET_EXPORTS_DIR: exportsDir };
  try {
    const owner = "11111111-1111-4111-8111-111111111111";
    const { project } = await studio.client.createProject({ name: "Auto Host Export" });
    const renderFile = join(studio.ctx.paths.renders(project.id), "rnd_hostauto.mp4");
    await mkdir(studio.ctx.paths.renders(project.id), { recursive: true });
    await writeFile(renderFile, Buffer.from("rendered-mp4-bytes"));
    const render = {
      id: "rnd_hostauto",
      projectId: project.id,
      version: "v1",
      kind: "export" as const,
      quality: "delivery" as const,
      key: "k1",
      range: null,
      state: "done" as const,
      progress: 1,
      path: "rnd_hostauto.mp4",
      export: { owner, name: "Final Cut.mp4", ticket: 0, onHost: true, deviceId: laptop.links.id },
      createdAt: new Date().toISOString(),
    };
    studio.ctx.repos.renders.put(render);
    const { saveOnDevice, wireHostExportCompletion } = await import("./export.js");
    // A blocked destination must not send the host's private filesystem error to the other computer.
    await writeFile(exportsDir, "This is a file, not a folder.");
    const failed = await deviceRequest(laptop, "/exports/" + studio.links.id, "POST", { renderId: render.id, owner });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: {
      code: "export_save_failed", message: "Couldn’t save the video. Check the Scarlet Exports folder on the project computer and try again.",
    } });
    await rm(exportsDir);
    wireHostExportCompletion(studio.ctx);
    await vi.waitFor(() => {
      const saved = studio.ctx.repos.renders.get("rnd_hostauto")?.export?.savedPath;
      expect(saved).toBeTruthy();
    }, { timeout: 5_000 });
    const firstPath = studio.ctx.repos.renders.get("rnd_hostauto")!.export!.savedPath!;
    expect(await readFile(firstPath, "utf8")).toBe("rendered-mp4-bytes");
    expect(studio.logs.filter(line => line.includes("[export]")).join("\n")).not.toContain(exportsDir);

    // Calling saveOnDevice a second time returns the exact same savedPath without writing a second copy.
    const second = await saveOnDevice(studio.ctx, laptop.links.id, { renderId: "rnd_hostauto", owner });
    expect(second.path).toBe(firstPath);
  } finally {
    studio.ctx.options.env = prevEnv;
  }
});

it("lets older senders fall back to a single upload when they probe the retired chunk route", async () => {
  const { laptop, studio } = await paired();
  const { project } = await studio.client.createProject({ name: "Transfer" });
  const id = crypto.randomUUID();
  const path = `/api/projects/${project.id}/media`;
  const probe = await laptop.links.request(studio.links.id, `${path}/chunks/${id}`);
  // The original sender retries as multipart only for a missing route or a 405.
  expect(probe.status).toBe(404);
  expect(await probe.json()).toMatchObject({ error: { message: expect.stringMatching(/^no route/) } });

  const file = join(laptop.root, "picture.png");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  await writeFile(file, png);
  const res = await laptop.links.request(studio.links.id, `${path}?importId=${id}`, await fileUpload(file));
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ media: { name: "picture.png", hash: createHash("sha256").update(png).digest("hex") } });
});

it("checks remaining space for each linked send chunk and preserves confirmed bytes on refusal", async () => {
  const { laptop, studio } = await paired();
  const { project } = await studio.client.createProject({ name: "Send" });
  const id = crypto.randomUUID();
  const hash = (data: string) => createHash("sha256").update(data).digest("hex");
  const openSend = () => laptop.links.request(studio.links.id, `/send/${id}/open`,
    jsonRequest({ projectId: project.id, name: "frame.png", size: 6, headHash: hash("abcdef") }));
  const send = (offset: number, data: string) => laptop.links.request(studio.links.id,
    `/send/${id}/chunk?offset=${offset}&hash=${hash(data)}`, { method: "PUT", body: data, headers: { "content-length": String(data.length) } });
  expect((await openSend()).status).toBe(200);
  expect((await send(0, "abc")).status).toBe(200);
  studio.ctx.options.env!.SCARLET_MIN_FREE_BYTES = "9999999999999999";
  expect((await send(3, "def")).status).toBe(507);
  expect(await readFile(studio.links.incomingSends.partPath(id), "utf8")).toBe("abc");
  studio.ctx.options.env!.SCARLET_MIN_FREE_BYTES = "0";
  expect(await (await openSend()).json()).toMatchObject({ offset: 3 });
  // Fail after the first byte of a retry reaches disk. The next attempt must still begin at byte three.
  const incoming = studio.links.incomingSends;
  const url = new URL(`/send/${id}/chunk?offset=3&hash=${hash("def")}`, studio.baseUrl);
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from("d")); },
    async pull() {
      expect(await readFile(incoming.partPath(id), "utf8")).toBe("abcd");
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  }, { highWaterMark: 0 });
  const request = new Request(url, { method: "PUT", headers: { "content-length": "3" }, body, duplex: "half" } as RequestInit);
  await expect(incoming.receive(laptop.links.id, url, request)).rejects.toMatchObject({ status: 507 });
  expect(await readFile(incoming.partPath(id), "utf8")).toBe("abc");
  expect((await send(3, "def")).status).toBe(200);
  expect(await readFile(studio.links.incomingSends.partPath(id), "utf8")).toBe("abcdef");
});

it("resumes a transfer from the confirmed byte offset across sender restart, receiver restart, and network drops without re-sending earlier bytes", async () => {
  const { studio, laptop } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, {
      method,
      headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "Resumable" });

  // Deterministic 5 MiB valid PNG (header + patterned body so corruption or mis-offset is guaranteed to change SHA-256).
  const pngHeader = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const payload = Buffer.alloc(5 * 1024 * 1024);
  pngHeader.copy(payload, 0);
  for (let i = pngHeader.length; i < payload.length; i++) payload[i] = (i * 31 + (i >> 8)) & 0xff;
  const expectedHash = createHash("sha256").update(payload).digest("hex");
  const sourceFile = join(laptop.root, "camera.png");
  await writeFile(sourceFile, payload);

  const stagedDir = join(studio.ctx.paths.root, "device-sends");
  const chunkOffsets: number[] = [];
  const origReceive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let phase: "beforeSenderRestart" | "beforeReceiverRestart" | "normal" = "beforeSenderRestart";
  let resolveSenderInterrupt!: () => void;
  const senderInterrupted = new Promise<void>(r => { resolveSenderInterrupt = r; });
  let firstOffsetAfterSenderRestart = -1;
  let offsetBeforeReceiverRestart = 0;

  vi.spyOn(studio.links.incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    if (url.pathname.endsWith("/chunk") && req.method === "PUT") {
      const offset = Number(url.searchParams.get("offset"));
      if (phase === "beforeSenderRestart" && offset > 0) {
        // Chunk 0 (1 MiB) is already committed on destination; interrupt mid-transfer to simulate sender restart.
        phase = "beforeReceiverRestart";
        firstOffsetAfterSenderRestart = offset;
        resolveSenderInterrupt();
        throw new Error("sender disconnected");
      }
      if (phase === "beforeReceiverRestart" && offset > firstOffsetAfterSenderRestart) {
        // Simulate receiver crash/restart after writing partial uncommitted tail bytes to disk.
        phase = "normal";
        offsetBeforeReceiverRestart = offset;
        const importId = url.pathname.split("/")[2]!;
        const partFile = studio.links.incomingSends.partPath(importId);
        await appendFile(partFile, Buffer.alloc(12_345, 0xaa));
        // Clear in-memory running hash as a fresh receiver process would on restart.
        (studio.links.incomingSends as unknown as { runningHashes: Map<string, unknown> }).runningHashes.clear();
        return Response.json({ error: { code: "restarting", message: "Restarting" } }, { status: 503 });
      }
      chunkOffsets.push(offset);
    }
    return origReceive(peer, url, req);
  });

  const [started] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [sourceFile] });
  const sendId = started!.id;

  // Wait until chunk 0 committed and chunk 1 triggered the simulated sender restart.
  await vi.waitFor(() => senderInterrupted, { timeout: 30_000 });
  const job = (laptop.links.sends as unknown as { jobs: Map<string, { controller: AbortController; items: Array<{ importId: string; sent?: number }> }> }).jobs.get(sendId)!;
  const importId = job.items[0]!.importId;
  expect(job.items[0]!.sent).toBe(firstOffsetAfterSenderRestart);
  expect(firstOffsetAfterSenderRestart).toBeGreaterThan(0);

  // Simulate sender Scarlet restarting cleanly.
  job.controller.abort();
  (laptop.links.sends as unknown as { jobs: Map<string, unknown> }).jobs.clear();
  laptop.ctx.db.prepare("UPDATE linked_sends SET worker=NULL").run();

  // Partial file is still intact on the receiving computer.
  expect((await stat(studio.links.incomingSends.partPath(importId))).size).toBe(firstOffsetAfterSenderRestart);

  // Restarted sender engine recovers the send: progress stays at saved offset (never drops to 0).
  laptop.links.sends.recover();
  const afterRestart = (await call("GET"))[0];
  if (afterRestart) expect(afterRestart.sent).toBeGreaterThanOrEqual(firstOffsetAfterSenderRestart);

  // When receiver returns 503 mid-transfer, sender enters waiting while keeping its confirmed progress.
  await vi.waitFor(async () => {
    const [cur] = await call("GET");
    if (!cur) return;
    if (offsetBeforeReceiverRestart > 0) expect(cur.sent).toBeGreaterThanOrEqual(offsetBeforeReceiverRestart);
  }, { timeout: 10_000 });

  // Transfer completes cleanly across both restarts!
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 25_000 });

  // Offset 0 was ONLY sent once — neither restart re-sent earlier committed chunks.
  expect(chunkOffsets.filter(o => o === 0)).toHaveLength(1);
  expect(new Set(chunkOffsets).size).toBe(chunkOffsets.length);
  expect(chunkOffsets).toEqual([...chunkOffsets].sort((a, b) => a - b));

  // Imported media matches original bytes and SHA-256 bit-for-bit, and staging is cleaned up.
  const { media } = await studio.client.media(project.id);
  expect(media).toHaveLength(1);
  expect(media[0]!.name).toBe("camera.png");
  expect(media[0]!.hash).toBe(expectedHash);
  expect(await readdir(stagedDir).catch(() => [])).toEqual([]);
  expect(studio.ctx.db.prepare("SELECT 1 FROM linked_incoming_sends").all()).toEqual([]);
});

it.each(["clones", "can’t clone"])("leaves a sent video with notes that match its file, for the timeline and for other computers, on a disk that %s files", async disk => {
  const { studio, laptop } = await paired();
  if (disk === "can’t clone") vi.spyOn(copies, "tryCloneFile").mockResolvedValue(false);
  const { project } = await studio.client.createProject({ name: "Interview" });
  const file = join(laptop.root, "camera.mp4");
  execFileSync(FFMPEG, ["-loglevel", "error", "-f", "lavfi", "-i", "color=blue:size=160x90:d=1", "-c:v", "libx264", file]);
  const started = await fetch(laptop.baseUrl + "/api/devices/sends", { method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project.id, sources: [file] }) });
  expect(started.ok).toBe(true);
  // The staged name goes once the video is saved, and removing it changes the same file's attribute time.
  await vi.waitFor(() => {
    expect(studio.ctx.repos.projects.listMedia(project.id)[0]?.status).toBe("ready");
    expect(studio.ctx.db.prepare("SELECT 1 FROM linked_incoming_sends").all()).toEqual([]);
  }, { timeout: 60_000 });
  const media = studio.ctx.repos.projects.listMedia(project.id)[0]!;
  const { size, mtimeMs, ctimeMs } = await stat(mediaFilePath(studio.ctx.paths.media(project.id), media));
  expect(media.fingerprintStamp).toEqual({ size, mtimeMs, ctimeMs });
  expect(await listFolderVideos(studio.ctx, { probeMissing: false })).toMatchObject([{ name: "camera.mp4", duration: 1, hash: media.hash }]);
});

it.each([
  ["picture.png", "in its project"], ["camera.mp4", "moved to the video folder"], ["camera.mp4", "moved to another disk"],
])("keeps a received %s, %s, for another try when saving it fails", async (name, where) => {
  const { laptop, studio } = await paired();
  // A video only leaves its project where files can't be cloned.
  vi.spyOn(copies, "tryCloneFile").mockResolvedValue(false);
  otherDisk.videoFolder = where === "moved to another disk";
  const { project } = await studio.client.createProject({ name: "Send" });
  const source = join(laptop.root, name), id = crypto.randomUUID();
  execFileSync(FFMPEG, ["-loglevel", "error", "-f", "lavfi", "-i", "color=blue:size=160x90:d=1", ...(name === "camera.mp4" ? ["-c:v", "libx264"] : ["-frames:v", "1"]), source]);
  const bytes = await readFile(source), hash = createHash("sha256").update(bytes).digest("hex");
  const send = async (action: string, init: RequestInit) => (await laptop.links.request(studio.links.id, `/send/${id}/${action}`, init)).status;
  expect(await send("open", jsonRequest({ projectId: project.id, name, size: bytes.length, headHash: hash }))).toBe(200);
  expect(await send(`chunk?offset=0&hash=${hash}`, { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length) } })).toBe(200);
  vi.spyOn(studio.ctx.repos.projects, "putMedia").mockImplementationOnce(() => { throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }); });
  const complete = () => send("complete", jsonRequest({ projectId: project.id }));
  expect([await complete(), await complete()]).toEqual([507, 201]);
  expect(studio.ctx.repos.projects.listMedia(project.id)).toMatchObject([{ name, hash }]);
  expect(await readdir(defaultVideoFolder(studio.ctx)).catch(() => [])).toEqual(name === "camera.mp4" ? [name] : []);
});

it("cleans up staged partial uploads on cancel (even when receiver is offline), on peer unlink, and when stale or project trashed", async () => {
  const { studio, laptop, account } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, {
      method,
      headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "Cleanup" });
  const png = Buffer.concat([
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
    Buffer.alloc(4 * 1024 * 1024, 0x42),
  ]);
  const file = join(laptop.root, "clip.png");
  await writeFile(file, png);
  const stagedFiles = () => readdir(join(studio.ctx.paths.root, "device-sends")).catch(() => []);

  // Let one chunk commit, then pause cleanly.
  const origReceive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let resolveCommitted!: () => void;
  const committed = new Promise<void>(r => { resolveCommitted = r; });
  let holdSecond = true;
  vi.spyOn(studio.links.incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    if (holdSecond && url.pathname.endsWith("/chunk") && Number(url.searchParams.get("offset")) > 0) {
      resolveCommitted();
      await new Promise(r => setTimeout(r, 1500));
    }
    return origReceive(peer, url, req);
  });

  const [send] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [file] });
  await vi.waitFor(() => committed, { timeout: 30_000 });
  await call("PUT", "/" + send!.id, { paused: true });
  holdSecond = false;
  expect((await stagedFiles()).length).toBe(1);

  // Take receiver offline, cancel on sender, then bring receiver back -> deferred discard cleans up the partial file.
  const studioNet = [...account.computers.values()].find(c => c.options.hostname.includes("studio"))!;
  studioNet.online = false;
  await laptop.links.refresh();
  await call("DELETE", "/" + send!.id);
  expect((laptop.ctx.db.prepare("SELECT 1 FROM linked_send_discards").all()).length).toBe(1);
  expect((await stagedFiles()).length).toBe(1);

  studioNet.online = true;
  (laptop.links as unknown as { unreachable: Map<string, number> }).unreachable.clear();
  await laptop.links.refresh();
  laptop.links.sends.recover();
  await vi.waitFor(async () => {
    expect(await stagedFiles()).toEqual([]);
    expect(studio.ctx.db.prepare("SELECT 1 FROM linked_incoming_sends").all()).toEqual([]);
    expect(laptop.ctx.db.prepare("SELECT 1 FROM linked_send_discards").all()).toEqual([]);
  }, { timeout: 10_000 });

  // Stale sweep removes staged transfers untouched past 7 days or belonging to a trashed project.
  const openOne = async (id: string, projectId: string) => {
    const res = await laptop.links.request(studio.links.id, `/send/${id}/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, name: "stale.png", size: 1024, headHash: "0".repeat(64) }),
    });
    expect(res.ok).toBe(true);
  };
  const { project: trashed } = await studio.client.createProject({ name: "Trashed" });
  const idExpired = "11111111-1111-4111-8111-111111111111";
  const idTrashed = "22222222-2222-4222-8222-222222222222";
  await openOne(idExpired, project.id);
  await openOne(idTrashed, trashed.id);
  expect((await stagedFiles()).length).toBe(2);

  await studio.client.deleteProject(trashed.id);
  expect(await studio.links.incomingSends.sweepStale(Date.now())).toBe(1);
  expect(await stagedFiles()).toEqual([`${idExpired}.part`]);

  // Still kept at day 6, swept past day 7.
  expect(await studio.links.incomingSends.sweepStale(Date.now() + 6 * 86_400_000)).toBe(0);
  expect(await studio.links.incomingSends.sweepStale(Date.now() + 8 * 86_400_000)).toBe(1);
  expect(await stagedFiles()).toEqual([]);

  // Unlinking a computer drops its staged transfers immediately.
  const idUnlink = "33333333-3333-4333-8333-333333333333";
  await openOne(idUnlink, project.id);
  expect(await stagedFiles()).toEqual([`${idUnlink}.part`]);
  await studio.links.remove(laptop.links.id);
  await vi.waitFor(async () => expect(await stagedFiles()).toEqual([]), { timeout: 5_000 });
});

it("resets on tail mismatch, preserves completed staging if complete is interrupted, and falls back to legacy upload on 403", async () => {
  const { studio, laptop } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, {
      method,
      headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "EdgeCases" });
  const pngHeader = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const makePng = (fill: number) => {
    const buf = Buffer.alloc(3 * 1024 * 1024, fill);
    pngHeader.copy(buf, 0);
    return { buf, hash: createHash("sha256").update(buf).digest("hex") };
  };
  const dataA = makePng(0x17), dataB = makePng(0x28), dataC = makePng(0x39);
  const fileA = join(laptop.root, "tail.png");
  const fileB = join(laptop.root, "complete.png");
  const fileC = join(laptop.root, "legacy.png");
  await Promise.all([writeFile(fileA, dataA.buf), writeFile(fileB, dataB.buf), writeFile(fileC, dataC.buf)]);

  // 1. Tail mismatch on destination: sender detects mismatch and cleanly resets to 0 instead of producing corrupt media.
  const origReceive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let corrupted = false;
  let sawReset = false;
  const receiveSpy = vi.spyOn(studio.links.incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    if (url.pathname.endsWith("/open")) {
      const cloned = req.clone();
      const body = await cloned.json().catch(() => ({})) as { reset?: boolean };
      if (body.reset) sawReset = true;
    }
    if (!corrupted && url.pathname.endsWith("/chunk") && Number(url.searchParams.get("offset")) > 0) {
      corrupted = true;
      const importId = url.pathname.split("/")[2]!;
      const partFile = studio.links.incomingSends.partPath(importId);
      const fh = await open(partFile, "r+");
      try { await fh.write(Buffer.from([0xff]), 0, 1, 1024 * 1024 - 16); } finally { await fh.close(); }
      return Response.json({ error: { code: "transient", message: "Dropped" } }, { status: 503 });
    }
    return origReceive(peer, url, req);
  });

  await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [fileA] });
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 25_000 });
  expect(sawReset).toBe(true);
  expect((await studio.client.media(project.id)).media.find(m => m.name === "tail.png")?.hash).toBe(dataA.hash);

  // 2. Receiver interrupted during `complete`: staged 100% file is preserved and retry finishes with 0 extra chunks.
  let chunksAfterCompleteFail = 0;
  let completeFailed = false;
  receiveSpy.mockImplementation(async (peer, url, req) => {
    if (completeFailed && url.pathname.endsWith("/chunk")) chunksAfterCompleteFail++;
    if (!completeFailed && url.pathname.endsWith("/complete")) {
      completeFailed = true;
      return Response.json({ error: { code: "restarting", message: "Restarting" } }, { status: 503 });
    }
    return origReceive(peer, url, req);
  });

  const [sendB] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [fileB] });
  const importIdB = (laptop.links.sends as unknown as { jobs: Map<string, { items: Array<{ importId: string }> }> }).jobs.get(sendB!.id)!.items[0]!.importId;
  await vi.waitFor(() => expect(completeFailed).toBe(true), { timeout: 10_000 });
  // Staged file stays at 100% on disk after the interrupted complete.
  expect((await stat(studio.links.incomingSends.partPath(importIdB))).size).toBe(dataB.buf.length);
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 25_000 });
  expect(chunksAfterCompleteFail).toBe(0);
  expect((await studio.client.media(project.id)).media.find(m => m.name === "complete.png")?.hash).toBe(dataB.hash);

  // Re-opening an already-imported transfer returns `{ done: true }` immediately without re-sending.
  const idempotent = await laptop.links.request(studio.links.id, `/send/${importIdB}/open`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: project.id, name: "complete.png", size: dataB.buf.length, headHash: "0".repeat(64) }),
  });
  expect(await idempotent.json()).toMatchObject({ done: true, media: { name: "complete.png", hash: dataB.hash } });

  // 3. Older destination returning 403 on `/send/:id/open`: falls back transparently to legacy whole-file upload.
  receiveSpy.mockImplementation(async (_peer, url) => {
    if (url.pathname.endsWith("/open")) {
      return Response.json({ error: { code: "forbidden", message: "Do this on Mac Studio." } }, { status: 403 });
    }
    throw new Error("Unexpected /send call during legacy fallback");
  });
  await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [fileC] });
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 25_000 });
  expect((await studio.client.media(project.id)).media.find(m => m.name === "legacy.png")?.hash).toBe(dataC.hash);
});

it("returns linked devices immediately without waiting on slow hardware enclosure detection, then persists and broadcasts the detected kind", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-kind-probe-"));
  const { ctx } = createApp({ dataDir, log: () => {}, env: {} });
  clean.push(() => ctx.close());

  let finishProbe!: (kind: ComputerKind | undefined) => void;
  const detectKind = vi.fn(() => new Promise<ComputerKind | undefined>(resolve => { finishProbe = resolve; }));
  const updates: string[] = [];
  ctx.bus.on("ws", ev => { if (ev.type === "devices.updated") updates.push(ev.type); });

  const links = new DeviceLinks(ctx, 1, { name: "DESKTOP-WIN", net: null, detectKind });
  // Neither view() nor identity() waits for a slow OS probe (e.g., Windows PowerShell CIM).
  const initial = await links.view();
  expect(initial.state).toBe("unavailable");
  expect(initial.device.name).toBe("DESKTOP-WIN");
  expect(initial.device.kind).toBeUndefined();
  expect(detectKind).toHaveBeenCalledTimes(1);

  // Once the background probe finishes, it saves the kind and notifies open windows.
  finishProbe("desktop");
  await vi.waitFor(() => expect(updates).toEqual(["devices.updated"]));
  expect((await links.identity()).kind).toBe("desktop");
  expect(ctx.db.prepare("SELECT kind FROM device_link").get()).toEqual({ kind: "desktop" });

  // A later restart immediately knows the saved kind even before its fresh background probe completes.
  const secondProbe = vi.fn(() => new Promise<ComputerKind | undefined>(() => {}));
  const restarted = new DeviceLinks(ctx, 1, { name: "DESKTOP-WIN", net: null, detectKind: secondProbe });
  expect((await restarted.identity()).kind).toBe("desktop");
});

it("returns starting with remembered peers without hanging GET /api/devices when scarlet-net startup is slow", async () => {
  const account = new Account();
  account.approve = true;
  const studio = await machine("Mac Studio", account);
  const win = await machine("Windows PC", account);
  await Promise.all([studio.links.signIn(), win.links.signIn()]);
  await vi.waitFor(async () => expect((await win.links.view()).peers.some(p => p.online)).toBe(true));

  // Simulate a slow cold startup of scarlet-net on the next status check.
  const winNet = (win.links as unknown as { net: { status: () => Promise<NetStatus> } }).net;
  const realStatus = winNet.status.bind(winNet);
  let releaseNet!: () => void;
  const pendingStatus = new Promise<NetStatus>(resolve => {
    releaseNet = () => { void realStatus().then(resolve); };
  });
  winNet.status = () => pendingStatus;
  (win.links as unknown as { last: NetStatus }).last = { state: "NoState", peers: [] };
  (win.links as unknown as { startedAt: number }).startedAt = Date.now();
  // As when its state changes by itself: otherwise the finished start can look like no change, and nothing is announced.
  (win.links as unknown as { notifyChanged: () => void }).notifyChanged();

  const updates: string[] = [];
  win.ctx.bus.on("ws", ev => { if (ev.type === "devices.updated") updates.push(ev.type); });

  // Bounded view (as used by GET /api/devices) returns right away with the remembered peer marked reconnecting.
  const slowView = await win.links.view({ maxWaitMs: 30 });
  expect(slowView.state).toBe("starting");
  expect(slowView.peers).toMatchObject([{ name: "Mac Studio", online: false, status: "reconnecting" }]);

  // Once scarlet-net finishes starting, devices.updated fires and the peer is online.
  winNet.status = realStatus;
  releaseNet();
  await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0), { timeout: 10_000 });
  const ready = await win.links.view({ maxWaitMs: 300 });
  expect(ready.state).toBe("on");
  expect(ready.peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);
});

/** A laptop whose own link is starting, as when Scarlet opens straight into a project on the studio. */
async function startingLink() {
  const { studio, laptop, account } = await paired();
  const net = [...account.computers.values()].find(c => c.options.hostname === "scarlet-macbook-pro")!;
  const status = net.status.bind(net);
  const checks = vi.spyOn(net, "status").mockResolvedValue({ state: "Starting", peers: [] });
  const inside = laptop.links as unknown as { last: NetStatus; startedAt: number; health: Map<string, unknown> };
  inside.last = { state: "NoState", peers: [] };
  inside.startedAt = Date.now();
  const window = new AbortController();
  return { studio, laptop, checks, inside, window, up: () => checks.mockImplementation(status),
    // Far longer than a test may take, so one that ends was let go.
    look: () => laptop.links.view({ maxWaitMs: 300, startWaitMs: 600_000, signal: window.signal }) };
}
const answered = async (look: Promise<unknown>) => await Promise.race([look.then(() => true), new Promise(resolve => setTimeout(resolve, 700, false))]);

it("answers a look that waits for this computer's own link the moment the link is up", async () => {
  const { laptop, up } = await startingLink();
  const get = async (query: string) => (await fetch(laptop.baseUrl + "/api/devices" + query, { headers: { authorization: "Bearer " + laptop.token } })).json();
  // Without asking to wait, it says at once that the link is starting.
  expect(await get("")).toMatchObject({ state: "starting", peers: [{ name: "Mac Studio", status: "reconnecting" }] });
  const looks = [get("?wait=5"), get("?wait=5")];
  expect(await answered(Promise.race(looks))).toBe(false);
  up();
  for (const look of looks) expect(await look).toMatchObject({ state: "on", peers: [{ name: "Mac Studio", online: true, status: "online" }] });
});

it.each<[string, (link: Awaited<ReturnType<typeof startingLink>>) => unknown, object]>([
  ["the link has failed", ({ checks }) => { checks.mockRejectedValue(new Error("scarlet-net stopped")); },
    { state: "starting", error: "scarlet-net stopped", peers: [{ status: "offline" }] }],
  ["the link asks for a sign-in", ({ checks }) => { checks.mockResolvedValue({ state: "NeedsLogin", authURL: "https://login.example/a/1", peers: [] }); },
    { state: "signingIn", peers: [{ status: "offline" }] }],
  ["this computer was signed out", ({ laptop }) => laptop.links.signOut(), { state: "off", peers: [] }],
  ["the link is up without that computer", ({ studio, inside, up }) => { (studio.links as unknown as { stop(): void }).stop(); inside.health.clear(); up(); },
    { state: "on", peers: [{ name: "Mac Studio", online: false, status: "offline" }] }],
  ["the link has taken too long", ({ inside }) => { inside.startedAt = Date.now() - 60_000; }, { state: "starting", peers: [{ status: "offline" }] }],
  ["the window has gone", ({ window }) => window.abort(), { state: "starting", peers: [{ status: "reconnecting" }] }],
  // Its library is closed by then, so it says nothing about the others.
  ["this engine has closed", async ({ laptop }) => { await laptop.ctx.close(); laptop.ctx.close = async () => {}; }, { state: "starting", peers: [] }],
])("keeps nobody waiting for this computer's own link once %s", async (_, ends, says) => {
  const link = await startingLink();
  const look = link.look();
  expect(await answered(look)).toBe(false);
  const since = Date.now();
  await ends(link);
  expect(await look).toMatchObject(says);
  // Let go by what happened, not by the quarter of a minute after which a slow start counts as offline.
  expect(Date.now() - since).toBeLessThan(10_000);
});

it("tells a look that waits when its window has gone", async () => {
  const { laptop } = await startingLink();
  const looks = vi.spyOn(laptop.links, "view"), window = new AbortController();
  const look = fetch(laptop.baseUrl + "/api/devices?wait=5", { headers: { authorization: "Bearer " + laptop.token }, signal: window.signal });
  await vi.waitFor(() => expect(looks).toHaveBeenCalled());
  const { signal } = looks.mock.calls[0]![0]!;
  expect(signal?.aborted).toBe(false);
  window.abort();
  await expect(look).rejects.toThrow();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
});

it("waits no longer than it was asked to for a link that doesn't come up, even when the link's helper never answers", async () => {
  const { laptop, checks } = await startingLink();
  const look = () => laptop.links.view({ maxWaitMs: 30, startWaitMs: 60 });
  expect(await look()).toMatchObject({ state: "starting", peers: [{ status: "reconnecting" }] });
  checks.mockReturnValue(new Promise(() => {}));
  expect(await look()).toMatchObject({ state: "starting", peers: [{ status: "reconnecting" }] });
});

it("asks before an external transfer, scopes folder access to the destination, and honors revocation", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const { project: other } = await studio.client.createProject({ name: "Other" });
  publishDesktopSession(laptop.ctx, laptop.links.localPort);
  const { token } = JSON.parse(await readFile(join(laptop.root, "desktop-session.json"), "utf8")) as { token: string };
  const folder = await realpath(laptop.root);
  const file = join(folder, "Notes.txt");
  await writeFile(file, "Fixture notes");
  const request = (path: string, body?: unknown, auth = token, method = body ? "POST" : "GET") =>
    fetch(laptop.baseUrl + "/api" + path, { method, headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const editor = editorToken(laptop.ctx);
  const access = "/media-import-access";
  const state = async () => await (await request(access, undefined, editor)).json() as { pending: { id: string }[]; grants: { id: string }[] };
  const prompt = () => vi.waitFor(async () => {
    const [item] = (await state()).pending;
    expect(item).toBeDefined();
    return item!;
  }, { timeout: 3000, interval: 20 });
  const answer = (id: string, decision: string) => request(access + "/requests/" + id, { decision }, editor);
  const send = (path: string, id = project.id) => request(`/devices/to/${studio.links.id}/api/projects/${id}/attachments`, { path, name: "Alias.txt" });
  const remote = "/devices/to/" + studio.links.id + "/api";
  expect((await request(remote + "/storage/media")).status).toBe(403);
  expect((await request(remote + "/storage/folder-videos/example/frame")).status).toBe(403);
  expect((await request(remote + "/storage/media", undefined, editor)).status).toBe(200);
  expect((await request(remote + "/projects/" + project.id + "/media/import", { folderVideoId: "example" })).status).toBe(403);
  const first = send(file);
  const pending = await prompt();
  expect(pending).toMatchObject({ folder, files: ["Notes.txt"], projectName: "Interview", destination: "Mac Studio" });
  expect((await request(access + "/requests/" + pending.id, { decision: "once" })).status).toBe(403);
  await answer(pending.id, "once");
  expect((await first).status).toBe(201);
  expect((await state()).grants).toEqual([]);

  const batch = request("/devices/sends", { destination: studio.links.id, projectId: project.id,
    sources: [join(folder, "One.mp4"), join(folder, "Two.mp4")] });
  const group = await prompt();
  expect(group).toMatchObject({ files: ["One.mp4", "Two.mp4"] });
  await answer(group.id, "deny");
  expect((await batch).status).toBe(403);
  expect(laptop.links.sends.list()).toEqual([]);

  const grant = send(file);
  await answer((await prompt()).id, "folder");
  expect((await grant).status).toBe(201);
  const [saved] = (await state()).grants;
  expect(saved).toMatchObject({ folder, destination: "Mac Studio", projectId: project.id });
  expect((await send(file)).status).toBe(201);
  for (const separate of [() => send(file, other.id), () => send(join(folder, "sub", "file.txt"))]) {
    const result = separate();
    await answer((await prompt()).id, "deny");
    expect((await result).status).toBe(403);
  }
  await request(access + "/grants/" + saved!.id, undefined, editor, "DELETE");
  const revoked = send(file);
  await answer((await prompt()).id, "deny");
  expect((await revoked).status).toBe(403);
  const media = request(`/devices/to/${studio.links.id}/api/projects/${project.id}/media/import`, { path: join(folder, "Clip.mp4") }, laptop.token);
  await answer((await prompt()).id, "deny");
  expect((await media).status).toBe(403);
});

it("rechecks an approved file on queued reads, before completion and after unpairing", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Review" });
  const file = join(await realpath(laptop.root), "Still.png");
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  await writeFile(file, picture);
  const editor = editorToken(laptop.ctx);
  const send = () => fetch(laptop.baseUrl + "/api/devices/sends", {
    method: "POST", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project.id, sources: [file] }), signal: AbortSignal.timeout(10000),
  });
  const decide = async () => {
    const pending = send();
    const route = laptop.baseUrl + "/api/media-import-access";
    const headers = { authorization: "Bearer " + editor, "content-type": "application/json" };
    const id = await vi.waitFor(async () => {
      const data = await (await fetch(route, { headers })).json() as { pending: {id: string}[] };
      expect(data.pending).toHaveLength(1);
      return data.pending[0]!.id;
    }, { timeout: 3000, interval: 20 });
    const result = await fetch(route + "/requests/" + id, { headers, method: "POST", body: JSON.stringify({ decision: "folder" }) });
    expect(result.status).toBe(200);
    expect((await pending).status).toBe(202);
  };
  const { sends } = laptop.links;
  const request = laptop.links.request.bind(laptop.links);
  let action: "replace" | "revoke" | "allow" = "replace";
  let completed = 0;
  vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...args) => {
    const reply = await request(id, path, ...args);
    if (path.endsWith("/open") && action === "replace") {
      await rename(file, file + ".old");
      await writeFile(file, picture);
    }
    if (path.includes("/chunk?") && action === "revoke") {
      laptop.ctx.db.prepare("DELETE FROM transfer_grants").run();
    }
    if (path.endsWith("/complete")) completed++;
    return reply;
  });
  await decide();
  await vi.waitFor(() => expect(sends.list()[0]?.error).toMatch(/approved file changed/i), { timeout: 5000 });
  sends.cancel(sends.list()[0]!.id);
  action = "revoke";
  expect((await send()).status).toBe(202);
  await vi.waitFor(() => expect(sends.list()[0]?.error).toMatch(/revoked/i), { timeout: 5000 });
  sends.cancel(sends.list()[0]!.id);
  expect(completed).toBe(0);
  expect((await studio.client.media(project.id)).media).toEqual([]);
  action = "allow";
  await decide();
  await vi.waitFor(() => expect(sends.list()).toEqual([]), { timeout: 10000 });
  expect((await studio.client.media(project.id)).media.map(m => m.name)).toEqual(["Still.png"]);
  expect(completed).toBe(1);
  // Jobs from before the permission change carry no record of who chose the file.
  const legacy = { id: crypto.randomUUID(), projectId: project.id, destination: studio.links.id, paused: false,
    items: [{ source: file, importId: crypto.randomUUID(), size: picture.length }] };
  laptop.ctx.db.prepare("INSERT INTO linked_sends(id,job) VALUES(?,?)").run(legacy.id, JSON.stringify(legacy));
  sends.recover();
  await vi.waitFor(() => expect(sends.list()[0]?.error).toMatch(/choose this file again/i));
  expect(sends.itemSource(legacy.id, 0)).toBeUndefined();
  sends.cancel(legacy.id);
  await laptop.links.remove(studio.links.id, true);
  expect(laptop.ctx.db.prepare("SELECT 1 FROM transfer_grants").all()).toEqual([]);
});

it("queues a linked folder copy before checking a large private duplicate and sends only the verified bytes", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const folders = await import("../services/videoFolders.js");
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const folder = defaultVideoFolder(studio.ctx);
  await mkdir(folder, { recursive: true });
  const source = join(folder, "Take.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=160x90:d=1", "-c:v", "libx264", "-y", source]);
  const bytes = await readFile(source);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const info = await stat(source);
  folders.writeFolderVideoMeta(studio.ctx, await realpath(source), info.size, info.mtimeMs, { hash, ctimeMs: info.ctimeMs, duration: 1 });
  const listing = await laptop.remote(studio.links).libraryMedia();
  const video = { source: "folder", id: listing.folderVideos![0]!.id, importId: crypto.randomUUID() };
  const copy = join(studio.root, "duplicate.mp4");
  await writeFile(copy, bytes);
  const gate = Promise.withResolvers<void>();
  const read = folders.withFolderVideo;
  const verification = vi.spyOn(folders, "withFolderVideo").mockImplementation((ctx, id, signal, use, missing) =>
    read(ctx, id, signal, async original => {
      await gate.promise;
      return use(original, copy);
    }, missing));
  const reply = deviceRequest(laptop, "/receive", "POST", { source: studio.links.id, projectId: project.id, videos: [video] });
  try {
    await vi.waitFor(() => expect(verification).toHaveBeenCalled(), { timeout: 3000 });
    await vi.waitFor(() => expect(studio.links.sends.list()).toHaveLength(1), { timeout: 1500 });
    expect((await reply).status).toBe(202);
    expect(laptop.ctx.repos.projects.importedMedia(project.id, video.importId)).toBeFalsy();
  } finally { gate.resolve(); await reply; }
  await vi.waitFor(() => expect(laptop.ctx.repos.projects.importedMedia(project.id, video.importId)?.hash).toBe(hash), { timeout: 10_000 });
});

it("lets only a local editor manage a Scarlet Server over the same account", async () => {
  const account = new Account();
  account.approve = true;
  const server = await machine("Server", account);
  server.ctx.options.managedServer = true;
  await writeFile(join(server.root, "server-status.json"), JSON.stringify({ automatic: true, phase: "ready" }));
  const computer = await machine("Editor", account);
  await server.links.signIn();
  await computer.links.signIn();
  await linked(server.links, computer.links);
  expect((await computer.links.view()).peers[0]?.managedServer).toBe(true);
  const editor = { baseUrl: computer.baseUrl, token: editorToken(computer.ctx) };
  const path = "/server/" + server.links.id;
  expect((await deviceRequest(computer, path)).status).toBe(403);
  expect((await deviceRequest(computer, "/server-candidates")).status).toBe(403);
  expect((await deviceRequest(computer, "/install-server", "POST", { host: "server" })).status).toBe(403);
  expect((await deviceRequest(editor, "/install-server", "POST", { host: "-V" })).status).toBe(400);
  expect(await (await deviceRequest(editor, path)).json()).toMatchObject({ automatic: true, phase: "ready", renders: 0 });
  expect((await deviceRequest(editor, path, "POST", { action: "other" })).status).toBe(400);
  expect((await deviceRequest(editor, path, "POST", { action: "restart" })).status).toBe(200);
  expect(await readFile(join(server.root, "server-action"), "utf8")).toBe("restart");
  expect((await deviceRequest(editor, path, "POST", { action: "manual" })).status).toBe(409);
});

it("keeps server management private even after allowing another owner to edit projects", async () => {
  const { local, other, here, change, fromOther } = await discovered();
  local.ctx.options.managedServer = true;
  await local.links.refresh();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  expect((await fromOther("/server", "restart")).status).toBe(403);
  expect((await fromOther("/app-update/restart", { ready: "1.2.3" })).status).toBe(403);
  expect((await fromOther("/app-update/check", {})).status).toBe(403);
  expect((await fromOther("/api/devices/install-server", { host: "server" })).status).toBe(403);
  local.ctx.options.managedServer = false;
  // An ordinary computer's updates and restarts are for its own account too, whoever may edit its projects.
  local.links.updates.report({ version: "1.0.0", release: true, ready: "1.2.3" });
  expect((await fromOther("/app-update/restart", { ready: "1.2.3" })).status).toBe(403);
  expect((await fromOther("/app-update/check", {})).status).toBe(403);
  expect((await fromOther("/app-update")).status).toBe(403);
  expect(local.links.updates.report({ version: "1.0.0", release: true, ready: "1.2.3" })).toEqual({ restart: null });
  expect(await local.links.updates.others()).toEqual([]);
  expect((await fromOther("/api/projects")).status).toBe(200);
  expect((await other.links.request(local.links.id, "/provider-updates")).status).toBe(403);
  expect((await fromOther("/provider-updates/start", { provider: "claude", requestId: crypto.randomUUID() })).status).toBe(403);
  expect((await fromOther("/api/devices/provider-updates/start", { provider: "claude" })).status).toBe(403);
});

it("coordinates provider updates end-to-end across same-account linked computers", async () => {
  const { studio, laptop } = await paired();
  const studioEditor = editorToken(studio.ctx);
  const laptopEditor = editorToken(laptop.ctx);
  const reportStudio = (providers: object) => fetch(studio.baseUrl + "/api/devices/app-update", {
    method: "PUT",
    headers: { authorization: "Bearer " + studioEditor, "content-type": "application/json" },
    body: JSON.stringify({ version: "0.1.0", release: true, providers }),
  }).then(r => r.json() as Promise<{ restart: string | null; providerUpdates?: { id: string; provider: string; targetVersion?: string }[] }>);

  await reportStudio({ claude: { installed: true, version: "2.0.0", latestVersion: "2.1.0", updatable: true } });
  const initial = await fetch(laptop.baseUrl + "/api/devices/provider-updates", {
    headers: { authorization: "Bearer " + laptopEditor },
  }).then(r => r.json() as Promise<{ computers: { id: string; providers: { claude?: { latestVersion?: string } } }[] }>);
  expect(initial.computers[0]).toMatchObject({ id: studio.links.id, providers: { claude: { latestVersion: "2.1.0" } } });

  const started = await fetch(laptop.baseUrl + "/api/devices/provider-updates/start", {
    method: "POST",
    headers: { authorization: "Bearer " + laptopEditor, "content-type": "application/json" },
    body: JSON.stringify({ provider: "claude", targetVersion: "2.1.0" }),
  }).then(r => r.json() as Promise<{ results: { id: string; status: string; requestId?: string }[] }>);
  expect(started.results).toEqual([expect.objectContaining({ id: studio.links.id, status: "started", requestId: expect.any(String) })]);
  const requestId = started.results[0]!.requestId!;

  const ask = await reportStudio({ claude: { installed: true, version: "2.0.0", latestVersion: "2.1.0", updatable: true } });
  expect(ask.providerUpdates).toEqual([{ id: requestId, provider: "claude", targetVersion: "2.1.0" }]);
  await reportStudio({ claude: { installed: true, version: "2.1.0", updatable: true, requestId, outcome: "updated" } });

  const after = await fetch(laptop.baseUrl + "/api/devices/provider-updates?fresh=1", {
    headers: { authorization: "Bearer " + laptopEditor },
  }).then(r => r.json() as Promise<{ computers: { providers: { claude?: { version?: string; outcome?: string; requestId?: string } } }[] }>);
  expect(after.computers[0]?.providers.claude).toMatchObject({ version: "2.1.0", outcome: "updated", requestId });
});

it("updates providers on a managed Scarlet Server over the same account and refreshes peers on /hosts/refresh", async () => {
  const { studio, laptop } = await paired();
  studio.ctx.options.managedServer = true;
  const studioEditor = editorToken(studio.ctx);
  const laptopEditor = editorToken(laptop.ctx);
  await fetch(studio.baseUrl + "/api/devices/app-update", {
    method: "PUT",
    headers: { authorization: "Bearer " + studioEditor, "content-type": "application/json" },
    body: JSON.stringify({
      version: "0.1.0", release: true,
      providers: { claude: { installed: true, version: "2.1.352", latestVersion: "2.1.358", updatable: true } },
    }),
  });
  const started = await fetch(laptop.baseUrl + "/api/devices/provider-updates/start", {
    method: "POST",
    headers: { authorization: "Bearer " + laptopEditor, "content-type": "application/json" },
    body: JSON.stringify({ provider: "claude", targetVersion: "2.1.358" }),
  }).then(r => r.json() as Promise<{ results: { id: string; status: string; requestId?: string }[] }>);
  expect(started.results).toEqual([expect.objectContaining({ id: studio.links.id, status: "started", requestId: expect.any(String) })]);

  const refreshed: string[] = [];
  studio.ctx.bus.on("ws", ev => { if (ev.type === "host.refresh_agents") refreshed.push(ev.type); });
  expect((await fetch(laptop.baseUrl + "/api/hosts/refresh", { method: "POST", headers: { authorization: "Bearer " + laptop.client.token } })).status).toBe(403);
  expect((await fetch(laptop.baseUrl + "/api/hosts/refresh", {
    method: "POST",
    headers: { authorization: "Bearer " + laptopEditor, "content-type": "application/json" },
    body: JSON.stringify({ local: false, peers: true }),
  })).status).toBe(200);
  await vi.waitFor(() => expect(refreshed).toEqual(["host.refresh_agents"]));
});

const sharedAgent = { id: "gemini" as const, installed: true, loggedIn: true, models: ["sample-model"] };
async function sharedPair() {
  const { studio, laptop, account } = await paired();
  const { host } = await laptop.client.registerHost({ name: "Laptop", platform: "test", agents: [sharedAgent] });
  const claim = () => laptop.client.request<{ task: { id: string; startedAt: string; modelRun: string } | null }>(
    "POST", "/hosts/" + host.id + "/claim", { linkedModels: true, agents: ["gemini"], checkAgents: [] });
  expect((await claim()).task).toBeNull();
  await vi.waitFor(async () => expect((await studio.client.hosts()).hosts[0]?.agents).toEqual([sharedAgent]));
  const chatModel = { agent: sharedAgent.id, model: "sample-model" };
  const { project } = await studio.client.createProject({ name: "Interview", chatModel });
  const ask = () => studio.client.createTask(project.id, { kind: "edit", ...chatModel, instruction: "Describe the video", context: {} });
  return { studio, laptop, account, project, chatModel, ask, claim, host };
}

it("runs a shared model on the signed-in computer with prompt, tools, heartbeat and completion at the project", async () => {
  const { studio, laptop, project, ask, claim, host } = await sharedPair();
  const { task } = await ask();
  const taken = await vi.waitFor(async () => {
    const { task: run } = await claim();
    expect(run?.id).toBe(task.id);
    return run!;
  });
  expect((await claim()).task).toBeNull();
  const worker = new ScarletClient({ baseUrl: laptop.baseUrl + "/api/model-runs/" + taken.modelRun, token: laptop.token });
  expect((await worker.taskPrompt(task.id)).instruction).toContain("Describe the video");
  await worker.settings();
  const tools = worker.forProject(project.id, { taskId: task.id, startedAt: taken.startedAt });
  expect((await tools.task(task.id, "none")).checksTaskAttempts).toBe(true);
  expect((await tools.project(project.id)).project.name).toBe("Interview");
  await expect(worker.project("prj_other")).rejects.toMatchObject({status:403});
  await expect(worker.registerHost({name:"Other",platform:"test",agents:[]})).rejects.toMatchObject({status:403});
  expect((await laptop.client.heartbeat(host.id, [sharedAgent], [task.id])).cancelled).toEqual([]);
  await worker.completeTask(task.id, { state: "done", summary: "Finished", ifStartedAt: taken.startedAt });
  expect(studio.ctx.repos.tasks.get(task.id)?.state).toBe("done");
  expect(laptop.ctx.repos.tasks.get(task.id)).toBeNull();
  await expect(worker.taskPrompt(task.id)).rejects.toThrow();
});

it("prints nothing when a shared model leaves an answer it was reading", async () => {
  const { studio, laptop, project, ask, claim } = await sharedPair();
  await ask();
  const run = await vi.waitFor(async () => {
    const { task } = await claim();
    expect(task).not.toBeNull();
    return task!;
  });
  const { attachment } = await studio.client.uploadAttachment(project.id, new Blob([Buffer.alloc(20_000_000)]), "notes.txt");
  const read = (signal?: AbortSignal) => fetch(`${laptop.baseUrl}/api/model-runs/${run.modelRun}/api/projects/${project.id}/attachments/${attachment.id}`,
    { headers: { authorization: "Bearer " + laptop.token }, signal });
  const printed = vi.spyOn(console, "error").mockImplementation(() => {});
  const leave = new AbortController();
  const answer = await read(leave.signal);
  expect(answer.status).toBe(200);
  leave.abort();
  await expect(answer.arrayBuffer()).rejects.toThrow();
  // The next one still arrives whole.
  expect((await (await read()).arrayBuffer()).byteLength).toBe(20_000_000);
  await new Promise(done => setTimeout(done, 250));
  expect(printed.mock.calls).toEqual([]);
});

it("prefers a local sign-in over a shared model and keeps the project choice through sign-out", async () => {
  const { studio, laptop, project, ask, claim, host, chatModel } = await sharedPair();
  const { host: local } = await studio.client.registerHost({ name:"Studio", platform:"test", agents:[sharedAgent] });
  const { task } = await ask();
  await laptop.client.heartbeat(host.id, [sharedAgent], []);
  expect((await claim()).task).toBeNull();
  expect(claimTask(studio.ctx, local)?.id).toBe(task.id);
  await laptop.client.heartbeat(host.id, [], []);
  expect((await studio.client.hosts()).hosts.map(h => h.id)).toEqual([local.id]);
  expect((await studio.client.project(project.id)).project.chatModel).toEqual(chatModel);
});

it("excludes approved computers with other owners from shared models", async () => {
  const { local, other, here, change, fromOther } = await discovered();
  await local.links.refresh();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  for (const path of ["/models/offer", "/models/claim", "/models/wake", "/models/refresh", "/models/run/example"])
    expect((await fromOther(path, {})).status).toBe(403);
});

it("delivers a shared model request through the server worker and its project-scoped tools", async () => {
  const { AgentHost } = await import("@scarlet/agent");
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Remote project" });
  const seen: string[] = [];
  const worker = new AgentHost({
    client: laptop.client, config: { server: laptop.baseUrl, token: laptop.token, name: "Worker" },
    workRoot: join(laptop.root, "worker"), env: {}, log: () => {}, ws: false, mcpCliPath: "fixture",
    detect: async () => [sharedAgent], claimWaitSeconds: 1, idlePollMs: 20,
    runner: async ({ mcp, model, instruction }) => {
      const client = new ScarletClient({ baseUrl: mcp.env.SCARLET_SERVER!, token: mcp.env.SCARLET_TOKEN! });
      const tools = client.forProject(project.id, { taskId: mcp.env.SCARLET_TASK!, startedAt: mcp.env.SCARLET_TASK_STARTED_AT! });
      seen.push((await tools.project(project.id)).project.name, model!, instruction);
      return { ok: true, summary: "Answered" };
    },
  });
  const started = worker.start();
  try {
    await vi.waitFor(async () => expect((await studio.client.hosts()).hosts.length).toBe(1), { timeout: 3000 });
    const { task } = await studio.client.createTask(project.id, { kind: "edit", agent: "gemini", model: "sample-model",
      instruction: "Describe this project", context: { evidenceOnly: true } });
    await vi.waitFor(() => expect(studio.ctx.repos.tasks.get(task.id)?.state).toBe("done"), { timeout: 5000 });
    expect(seen.slice(0, 2)).toEqual(["Remote project", "sample-model"]);
    expect(seen[2]).toContain("Describe this project");
  } finally {
    await worker.stop();
    await started;
  }
});

it("stops a shared model on cancellation and rejects commands from the old attempt", async () => {
  const { studio, laptop, claim, ask, host, project } = await sharedPair();
  const { task } = await ask();
  await laptop.client.heartbeat(host.id, [sharedAgent], []);
  const { task: run } = await claim();
  expect(run?.id).toBe(task.id);
  const worker = new ScarletClient({ baseUrl: laptop.baseUrl + "/api/model-runs/" + run!.modelRun, token: laptop.token });
  const stale = worker.forProject(project.id, { taskId: task.id, startedAt: "2020-01-01T00:00:00.000Z" });
  await expect(stale.project(project.id)).rejects.toMatchObject({ status: 403 });
  await studio.client.cancelTask(task.id);
  expect((await laptop.client.heartbeat(host.id, [sharedAgent], [task.id])).cancelled).toContain(task.id);
  await expect(worker.updateProject(project.id, { name: "Late write" })).rejects.toThrow();
  expect((await studio.client.project(project.id)).project.name).toBe("Interview");
});

it("counts a shared model as gone once its computer has signed out, not while that computer is being reached again", async () => {
  const { studio, laptop, account, host, ask } = await sharedPair();
  const { task } = await ask();
  await studio.client.registerHost({ name: "Studio", platform: "test", agents: [{ id: "gemini", installed: true, loggedIn: false }] });
  const gone = () => noHostCanRun(studio.ctx, studio.ctx.repos.tasks.get(task.id)!);
  const offered = async () => (await studio.client.hosts()).hosts.some(h => h.agents.some(a => a.loggedIn));
  const link = studio.links as unknown as { startedAt: number; models: { lastJoined: number } };
  link.models.lastJoined = 0;
  expect(gone()).toBe(false);
  const net = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!, status = net.status.bind(net);
  net.status = async () => ({ state: "Starting", peers: [] });
  link.startedAt = Date.now();
  await studio.links.refresh();
  await vi.waitFor(async () => expect(await offered()).toBe(false));
  expect(gone()).toBe(false);
  net.status = status;
  // It is in reach a moment before it says again which models it has.
  const answers = vi.spyOn(laptop.links.models, "receive").mockImplementation(async () => Response.json({}));
  await studio.links.refresh();
  await vi.waitFor(() => expect(studio.links.peers()).toMatchObject([{ status: "online" }]));
  expect(await offered()).toBe(false);
  expect(gone()).toBe(false);
  answers.mockRestore();
  await laptop.client.heartbeat(host.id, [sharedAgent], []);
  await vi.waitFor(async () => expect(await offered()).toBe(true));
  link.models.lastJoined = 0;
  await laptop.client.heartbeat(host.id, [], []);
  await vi.waitFor(async () => expect(await offered()).toBe(false));
  expect(gone()).toBe(true);
});

it("restores a shared model when the signed-in computer comes back without changing the project", async () => {
  const { studio, laptop, host, project, chatModel } = await sharedPair();
  await laptop.client.heartbeat(host.id, [], []);
  expect((await studio.client.hosts()).hosts).toEqual([]);
  expect((await studio.client.project(project.id)).project.chatModel).toEqual(chatModel);
  await laptop.client.heartbeat(host.id, [sharedAgent], []);
  expect((await studio.client.hosts()).hosts[0]?.agents).toEqual([sharedAgent]);
  await studio.links.signOut();
  expect((await studio.client.hosts()).hosts).toEqual([]);
  expect((await studio.client.project(project.id)).project.chatModel).toEqual(chatModel);
});

interface LinksInternals {
  net?: Computer;
  server?: Server;
  timer?: NodeJS.Timeout;
  fastStartupTimer?: NodeJS.Timeout;
  opening?: Promise<void>;
  lastError: string;
  netStatusFailures: number;
  startedAt: number;
  listed: number;
  sockets: Map<Socket, string>;
  health: Map<string, unknown>;
  listen(gen: number): Promise<number | undefined>;
  stop(): void;
  dialDirect(node: string, ips: string[]): Promise<Socket>;
  forget(node: string, removed: number): void;
  rowByNode(node: string): { id: string; node: string; removed: number } | undefined;
}

it("does not spawn a helper or timers when stopped while start is listening", async () => {
  const account = new Account();
  account.approve = true;
  const local = await machine("Desktop", account);
  const internals = local.links as unknown as LinksInternals;
  let releaseListen!: (port: number) => void;
  const pendingListen = new Promise<number>(resolve => { releaseListen = resolve; });
  vi.spyOn(internals, "listen").mockImplementationOnce(() => pendingListen);

  const signing = local.links.signIn();
  await vi.waitFor(() => expect(internals.opening).toBeDefined());
  internals.stop();
  releaseListen(45123);
  await signing;

  expect(account.computers.size).toBe(0);
  expect(internals.net).toBeUndefined();
  expect(internals.timer).toBeUndefined();
  expect(internals.fastStartupTimer).toBeUndefined();
  expect(internals.opening).toBeUndefined();
});

it("keeps a concurrent sign-in intact during a slow sign-out and clears stale error state on stop", async () => {
  const account = new Account();
  account.approve = true;
  const local = await machine("Desktop", account);
  const internals = local.links as unknown as LinksInternals;
  await local.links.signIn();
  const firstNet = internals.net!;
  internals.lastError = "stale failure";
  internals.netStatusFailures = 4;
  internals.listed = 12345;

  let finishLogout!: () => void;
  const origLogout = firstNet.logout.bind(firstNet);
  vi.spyOn(firstNet, "logout").mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finishLogout = resolve; });
    return origLogout();
  });

  const signingOut = local.links.signOut();
  await vi.waitFor(() => expect(finishLogout).toBeTypeOf("function"));
  expect(local.links.signedIn()).toBe(false);
  expect(internals.lastError).toBe("");
  expect(internals.netStatusFailures).toBe(0);
  expect(internals.startedAt).toBe(0);
  expect(internals.listed).toBe(0);

  const signedInView = await local.links.signIn();
  const secondNet = internals.net!;
  expect(secondNet).not.toBe(firstNet);
  expect(signedInView.state).toBe("on");

  finishLogout();
  await signingOut;
  expect(firstNet.stopped).toBe(true);
  expect(secondNet.stopped).toBe(false);
  expect(local.links.signedIn()).toBe(true);
  expect(internals.net).toBe(secondNet);
  await local.links.signOut();
});

it("ignores a late sign-in response after sign-out cancels it", async () => {
  const account = new Account();
  account.approve = true;
  const local = await machine("Desktop", account);
  const internals = local.links as unknown as LinksInternals;

  let finishLogin!: () => void;
  const origLogin = Computer.prototype.login;
  vi.spyOn(Computer.prototype, "login").mockImplementationOnce(async function (this: Computer) {
    await new Promise<void>(resolve => { finishLogin = resolve; });
    return origLogin.call(this);
  });

  const signingIn = local.links.signIn();
  await vi.waitFor(() => expect(finishLogin).toBeTypeOf("function"));
  const firstNet = internals.net!;
  await local.links.signOut();
  finishLogin();
  const view = await signingIn;
  expect(view.state).toBe("off");
  expect(local.links.signedIn()).toBe(false);
  expect(internals.net).toBeUndefined();
  expect(firstNet.stopped).toBe(true);
});

it("destroys sockets and refuses traffic for a peer removed mid-dial", async () => {
  const { studio, laptop, account } = await paired();
  const internals = studio.links as unknown as LinksInternals;
  const laptopNode = studio.links.peers()[0] ? (studio.ctx.db.prepare("SELECT node FROM device_peers WHERE id=?").get(laptop.links.id) as { node: string }).node : "";
  expect(laptopNode).toBeTruthy();
  const laptopIp = account.computers.get(laptopNode)!.ip;

  const studioNet = internals.net!;
  const origDial = studioNet.dial.bind(studioNet);
  let releaseDial!: () => void;
  let dialedSocket: Socket | undefined;
  vi.spyOn(studioNet, "dial").mockImplementationOnce(async (ip, signal, node) => {
    const sock = await origDial(ip, signal, node);
    dialedSocket = sock;
    await new Promise<void>(resolve => { releaseDial = resolve; });
    return sock;
  });

  const dialing = internals.dialDirect(laptopNode, [laptopIp]);
  const rejected = expect(dialing).rejects.toMatchObject({ status: 403 });
  await vi.waitFor(() => expect(releaseDial).toBeTypeOf("function"));
  internals.forget(laptopNode, 1);
  releaseDial();

  await rejected;
  expect(dialedSocket?.destroyed).toBe(true);
  expect([...internals.sockets.values()]).not.toContain(laptopNode);
  expect(internals.health.has(laptopNode)).toBe(false);

  await studio.links.signOut();
  await laptop.links.signOut();
});

/** What a project's records are as they reach the other computer, and how each start of a move sent them there. */
async function longRecords({ studio, laptop }: Awaited<ReturnType<typeof paired>>, name = "Interview ".repeat(20_000)) {
  const { project } = await projectToMove(studio);
  studio.ctx.repos.projects.update(project.id, { name });
  const records = manifestForPeer((await snapshot(studio.ctx, project.id)).manifest);
  const request = studio.links.request.bind(studio.links);
  const begins: Array<{ packed: boolean; bytes: number }> = [];
  let arrived = "";
  /** Runs in place of the real request. `n` is which start of the move this is. */
  let begin = (n: number, send: (init?: RequestInit) => Promise<Response>, _init: RequestInit) => { void n; return send(); };
  let older = false;
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init = {}, options) => {
    if (path.endsWith("/status") && older) {
      const res = await request(peer, path, init, options);
      return res.ok ? res : Response.json({ error: { code: "not_found", message: "Transfer not found" } }, { status: res.status });
    }
    if (path.endsWith("/seal")) arrived = await readFile(join(laptop.root, "device-transfers", path.split("/")[2]!, "manifest.json"), "utf8");
    if (!path.endsWith("/begin")) return request(peer, path, init, options);
    begins.push({ packed: new Headers(init.headers).has(PACKED_HEADER), bytes: Buffer.byteLength(init.body as string | Buffer) });
    return begin(begins.length, (changed = init) => request(peer, path, changed, options), init);
  });
  return { project, records, begins, arrived: () => arrived, older: () => { older = true; }, onBegin: (run: typeof begin) => { begin = run; } };
}
const nothingLeft = async ({ ctx, root }: { ctx: Ctx; root: string }) => {
  expect(ctx.db.prepare("SELECT id FROM linked_incoming").all()).toEqual([]);
  expect(await readdir(join(root, "device-transfers")).catch(() => [])).toEqual([]);
  expect(ctx.repos.projects.summaries()).toEqual([]);
};

it.each([false, true])("moves a long edit history packed, with the same records arriving as in plain text (older Scarlet there: %s)", async older => {
  const both = await paired(), { studio, laptop } = both;
  const history = await longRecords(both);
  if (older) history.older();
  const move = studio.links.moves.start(history.project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  const plain = Buffer.byteLength(history.records);
  expect(history.begins).toEqual([{ packed: !older, bytes: older ? plain : expect.any(Number) }]);
  if (!older) expect(history.begins[0]!.bytes).toBeLessThan(plain / 10);
  // Byte for byte what an older Scarlet gets.
  expect(history.arrived() === history.records).toBe(true);
  const [recording] = laptop.ctx.repos.projects.listMedia(history.project.id);
  expect((await readFile(join(laptop.ctx.paths.media(history.project.id), recording!.path))).equals(footage)).toBe(true);
});

it("leaves nothing of a damaged list behind, and sends it again as plain text", async () => {
  const both = await paired(), { studio, laptop } = both;
  // Several MB that hardly pack, so the refusal comes while the rest is still on its way.
  const history = await longRecords(both, randomBytes(6_000_000).toString("base64"));
  history.onBegin(async (n, send, init) => {
    if (n > 1) return send();
    const damaged = Buffer.from(init.body as Buffer);
    damaged.fill(0, 0, 100);
    const answer = await send({ ...init, body: damaged });
    expect(answer.status).toBe(400);
    await nothingLeft(laptop);
    return answer;
  });
  const move = studio.links.moves.start(history.project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(history.begins.map(b => b.packed)).toEqual([true, false]);
  expect(history.arrived() === history.records).toBe(true);
});

it("takes a move up again when the connection dropped partway through its packed records", async () => {
  const both = await paired(), { studio, laptop } = both;
  const history = await longRecords(both), { db } = studio.ctx;
  const received = vi.spyOn(laptop.links.moves, "receive");
  history.onBegin(async (n, send, init) => {
    if (n > 1) return send();
    const gone = new AbortController(), half = new Uint8Array(init.body as Buffer).slice(0, 100);
    void send({ ...init, signal: gone.signal, body: new ReadableStream({ start: c => c.enqueue(half) }) }).catch(() => {});
    await vi.waitFor(() => expect(received.mock.calls.some(call => call[1].endsWith("/begin"))).toBe(true), { timeout: 10_000 });
    gone.abort();
    await vi.waitFor(() => expect(received.mock.settledResults.at(-1)?.type).toBe("rejected"), { timeout: 10_000 });
    await nothingLeft(laptop);
    throw offline();
  });
  const move = studio.links.moves.start(history.project.id, laptop.links.id);
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }), { timeout: 20_000 });
  expect(studio.ctx.repos.projects.header(history.project.id)).toBeTruthy();
  await studio.links.moves.recover();
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 60_000 });
  expect(history.begins.map(b => b.packed)).toEqual([true, true]);
  expect(history.arrived() === history.records).toBe(true);
});
