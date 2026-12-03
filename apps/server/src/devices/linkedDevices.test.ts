import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { ScarletClient } from "@scarlet/shared";
import { WebSocket } from "ws";
import { afterEach, expect, it, onTestFailed, vi } from "vitest";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import { attachWebSocket } from "../ws.js";
import { DeviceLinks } from "./links.js";
import type { LinkNet, NetFactory, NetOptions, NetStatus } from "./net.js";
import { importLut, listLuts } from "../services/luts.js";
import { importTransitionPack, listTransitionPacks } from "../services/transitions.js";

const clean:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const f of clean.splice(0).reverse()) await f();});

/**
 * Stands in for the editor's Tailscale account, as scarlet-net sees it (its own Go tests run the real one): computers
 * signed in to one account list and reach each other, and each request reaches the engine tagged with its caller.
 */
class Account {
  computers=new Map<string,Computer>();
  approve=false;
  factory(user:string):NetFactory { return options=>new Computer(this,user,options); }
  byIp(ip:string) { return [...this.computers.values()].find(c=>c.ip===ip); }
}
class Computer implements LinkNet {
  static count=0;
  node:string; ip:string; signedIn=false; asked=false; online=true; stopped=false;
  private proxies=new Map<string,Promise<number>>();
  private servers:Server[]=[];
  constructor(private account:Account, readonly user:string, readonly options:NetOptions) {
    const n=++Computer.count;
    this.node="node"+n; this.ip="100.64.0."+n;
    account.computers.set(this.node,this);
  }
  async status():Promise<NetStatus> {
    if (this.stopped) throw new Error("stopped");
    if (!this.signedIn) return {state:"NeedsLogin",peers:[],...(this.asked&&{authURL:"https://login.example/a/"+this.node})};
    const peers=[...this.account.computers.values()].filter(c=>c!==this&&c.user===this.user&&c.signedIn&&c.options.hostname.startsWith("scarlet-"))
      .map(c=>({id:c.node,name:c.options.hostname,ips:[c.ip],online:c.online&&!c.stopped}));
    return {state:"Running",account:this.user+"@example.com",self:{id:this.node,name:this.options.hostname,ips:[this.ip],online:true},peers};
  }
  async login() { this.asked=true; if (this.account.approve) this.signedIn=true; return this.status(); }
  async logout() { this.signedIn=false; this.asked=false; return this.status(); }
  async dial(ip:string) {
    const target=this.account.byIp(ip);
    if (!target||target.user!==this.user||!target.signedIn||!target.online||target.stopped||!this.signedIn) throw new Error("unreachable");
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
      const up=httpRequest({host,port:+forward,method:req.method,path:req.url,agent:false,headers:{...req.headers,...tag}},r=>{res.writeHead(r.statusCode!,r.headers);r.pipe(res);});
      up.on("error",()=>res.destroy()); req.pipe(up);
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

async function machine(name:string, account:Account, user="editor") {
  const root=await mkdtemp(join(tmpdir(),"scarlet-linked-"));
  const logs:string[]=[];
  const {app,ctx}=createApp({dataDir:root,log:line=>{logs.push(line);},env:{}});
  const server=serve({hostname:"127.0.0.1",port:0,fetch:app.fetch}) as Server;
  if(!server.listening) await once(server,"listening");
  const port=(server.address() as AddressInfo).port;
  const links=new DeviceLinks(ctx,port,{name,net:account.factory(user)});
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
  const studio=await machine("Mac Studio",account), laptop=await machine("MacBook Pro",account);
  await studio.links.signIn(); await laptop.links.signIn();
  await linked(studio.links,laptop.links);
  return {studio,laptop,account};
}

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
  const subscribed=once(socket,"message"); socket.send(JSON.stringify({type:"subscribe",projectId:project.id})); await subscribed;
  await remote.updateProject(project.id,{name:"Revised cut"}); await updated; socket.close();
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
},60000);

it("keeps a computer and its projects listed, offline, when it drops out of the account or this computer's link goes down, and reconnects",async()=>{
  const {studio,laptop,account}=await paired();
  const {project}=await studio.client.createProject({name:"Studio interview"});
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:true,projects:[{id:project.id}]});
  const nets=[...account.computers.values()];
  const studioNet=nets.find(c=>c.options.hostname==="scarlet-mac-studio")!, laptopNet=nets.find(c=>c.options.hostname==="scarlet-macbook-pro")!;
  // Tailscale stops listing it (its key expired, or it left the account for a while): offline, never gone.
  studioNet.signedIn=false;
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",online:false,projects:1}]);
  expect(await laptop.links.catalogs()).toMatchObject([{online:false,projects:[{id:project.id}]}]);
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
},60000);

it("says when this build can't link computers",async()=>{
  const {ctx}=createApp({dataDir:await mkdtemp(join(tmpdir(),"scarlet-linked-")),log:()=>{},env:{}});
  clean.push(()=>ctx.close());
  const links=new DeviceLinks(ctx,1,{name:"Mac Studio",net:null});
  expect(await links.view()).toMatchObject({state:"unavailable"});
  await expect(links.signIn()).rejects.toThrow();
});

it("moves project records and linked footage, retains a recoverable original, and can move back",async()=>{
  const {studio,laptop}=await paired();
  const {project}=await studio.client.createProject({name:"Documentary"});
  const file=join(studio.root,"camera.mov"), bytes=Buffer.from("original footage fixture");
  await writeFile(file,bytes);
  const id="med_fixture";
  const asset={id,kind:"video",name:"A camera",path:file,storage:"linked",duration:3};
  studio.ctx.db.prepare("INSERT INTO media(id,project_id,status,json,created_at) VALUES(?,?,'ready',?,?)").run(id,project.id,JSON.stringify(asset),new Date().toISOString());
  const { note }=await studio.client.createNote(project.id,{time:1,mediaId:id,text:"Keep this answer."});
  await writeFile(join(studio.ctx.paths.notes(project.id),"notes.txt"),"Director’s notes");
  const job=studio.links.moves.start(project.id,laptop.links.id);
  await vi.waitFor(()=>expect(job.state,job.error).toBe("done"),{timeout:10000});
  expect(studio.ctx.repos.projects.listDeleted().map(p=>p.id)).toContain(project.id);
  const imported=laptop.ctx.repos.projects.get(project.id)!;
  expect(laptop.ctx.repos.notes.get(note.id)?.text).toBe("Keep this answer.");
  expect(imported.name).toBe(project.name);
  expect(imported.media[0]?.storage).not.toBe("linked");
  expect(await readFile(join(laptop.ctx.paths.media(project.id),imported.media[0]!.path))).toEqual(bytes);
  expect(await readFile(join(laptop.ctx.paths.notes(project.id),"notes.txt"),"utf8")).toBe("Director’s notes");
  const back=laptop.links.moves.start(project.id,studio.links.id);
  await vi.waitFor(()=>expect(back.state,back.error).toBe("done"),{timeout:10000});
  expect(studio.ctx.repos.projects.summaries().map(p=>p.name)).toEqual(["Documentary"]);
  expect(studio.ctx.repos.projects.listDeleted()).toHaveLength(1);
  // The copy that came back and the one in Trash each keep their own versions.
  const branches=studio.ctx.db.prepare("SELECT COUNT(*) n, COUNT(DISTINCT branch_id) ids FROM cut_branches").get() as {n:number;ids:number};
  expect(branches.ids).toBe(branches.n);
},60000);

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

