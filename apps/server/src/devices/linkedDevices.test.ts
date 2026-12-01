import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { ScarletClient } from "@scarlet/shared";
import { WebSocket } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import { attachWebSocket } from "../ws.js";
import { DeviceLinks } from "./links.js";
import { importLut, listLuts } from "../services/luts.js";
import { importTransitionPack, listTransitionPacks } from "../services/transitions.js";

const clean:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const f of clean.splice(0).reverse()) await f();});

async function machine(name:string) {
  const root=await mkdtemp(join(tmpdir(),"scarlet-linked-"));
  const {app,ctx}=createApp({dataDir:root,log:()=>{},env:{}});
  const server=serve({hostname:"127.0.0.1",port:0,fetch:app.fetch}) as Server;
  if(!server.listening) await once(server,"listening");
  const port=(server.address() as AddressInfo).port;
  const links=new DeviceLinks(ctx,port,{host:"127.0.0.1",port:0,name,discovery:false});
  const ws=attachWebSocket(server,ctx,(req,sock,head)=>{void links.websocket(req,sock,head);});
  const baseUrl="http://127.0.0.1:"+port,token=accessToken(ctx);
  const client=new ScarletClient({baseUrl,token});
  clean.push(async()=>{
    for(const socket of ws.clients) socket.terminate();
    ws.close(); server.closeAllConnections(); server.close(); await ctx.close(); await rm(root,{recursive:true,force:true});
  });
  return {ctx,links,client,root,baseUrl,token,remote:(peer:DeviceLinks)=>new ScarletClient({baseUrl:baseUrl+"/api/devices/to/"+peer.id,token})};
}
async function paired() {
  const studio=await machine("Mac Studio"), laptop=await machine("MacBook Pro");
  const invite=await studio.links.invite();
  await laptop.links.pair(studio.links.self().addresses[0]!,invite.code);
  return {studio,laptop};
}

it("pairs once over encrypted transport, routes live edits and events, caches offline projects, and revokes access",async()=>{
  const studio=await machine("Mac Studio"), laptop=await machine("MacBook Pro");
  expect(studio.links.enabled()).toBe(false);
  const {code}=await studio.links.invite(), address=studio.links.self().addresses[0]!;
  await expect(laptop.links.pair(address,"a".repeat(24))).rejects.toThrow();
  await laptop.links.pair(address,code);
  await expect(laptop.links.pair(address,code)).rejects.toThrow();
  expect(studio.links.peers().map(p=>p.id)).toEqual([laptop.links.id]);
  const remote=laptop.remote(studio.links);
  const {project}=await remote.createProject({name:"Studio interview"});
  const socket=new WebSocket(remote.wsUrl());
  await once(socket,"open");
  const updated= new Promise<void>((resolve,reject)=>{
    socket.on("error",reject);
    socket.on("message",data=>{const event=JSON.parse(data.toString());if(event.type==="project.updated" && event.project?.name==="Revised cut") resolve();});
  });
  const subscribed=once(socket,"message"); socket.send(JSON.stringify({type:"subscribe",projectId:project.id})); await subscribed;
  await remote.updateProject(project.id,{name:"Revised cut"}); await updated; socket.close();
  expect((await studio.client.projects()).projects[0]?.name).toBe("Revised cut");
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:true,projects:[{id:project.id}]});
  await studio.links.enable(false);
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:false,projects:[{id:project.id}]});
  await studio.links.enable(true);
  await laptop.links.unlink(studio.links.id);
  await expect(remote.projects()).rejects.toThrow();
},20000);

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
},25000);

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
  expect(listTransitionPacks(laptop.ctx).map(p=>p.id)).toContain(transition.id);
  expect(await readFile(join(laptop.ctx.paths.styleGuideAssets(styleGuide.id),asset.id,"reference.txt"),"utf8")).toBe("style reference");
  expect(laptop.ctx.repos.skills.get(skill.id)?.content).toEqual(skill.content);
  expect(laptop.ctx.repos.styleGuides.get(styleGuide.id)?.name).toBe(styleGuide.name);
  expect(listLuts(laptop.ctx).map(l=>l.id)).toContain(lut.id);
  await studio.client.deleteSkill(skill.id);
  await laptop.links.library.sync();
  expect(laptop.ctx.repos.skills.get(skill.id)).toBeNull();
});

