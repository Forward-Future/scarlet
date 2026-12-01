import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { HandoffResponse } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { notFound } from "../errors.js";
import { receiveFile } from "./files.js";
import type { DeviceLinks } from "./links.js";
import { DeviceId } from "./transport.js";

const day = 86400000;
export class DeviceHandoffs {
  private offered = new Map<string,{peer:string;file:string;size:number;until:number}>();
  constructor(private ctx:Ctx) {}
  private folder(id:string) { return join(this.ctx.paths.tmp,"linked-handoffs",DeviceId.parse(id)); }
  offer(peer:string, result:HandoffResponse): Response {
    for(const [key,f] of this.offered) if(f.until<Date.now()) this.offered.delete(key);
    for(const file of result.files) if("source" in file) {
      const key=randomUUID();
      this.offered.set(key,{peer,file:file.source,size:file.size,until:Date.now()+day});
      file.source=key;
    }
    return Response.json(result);
  }
  read(peer:string,id:string): Response {
    const file=this.offered.get(id);
    if(!file || file.peer!==peer || file.until<Date.now()) throw notFound("Export file");
    return new Response(Readable.toWeb(createReadStream(file.file)) as ReadableStream<Uint8Array>,{headers:{"content-length":String(file.size)}});
  }
  async stage(links:DeviceLinks,peer:string,result:HandoffResponse,signal:AbortSignal): Promise<Response> {
    const id=randomUUID(), dir=this.folder(id);
    await mkdir(dir,{recursive:true,mode:0o700});
    try {
      for (const [i,file] of result.files.entries()) if("source" in file) {
        const res=await links.request(peer,"/handoff/"+DeviceId.parse(file.source),{signal});
        if(!res.ok) throw new Error("Couldn’t download a hand-off file.");
        await receiveFile(dir,{name:String(i),size:file.size},res.body,signal);
        file.source=join(dir,String(i));
      }
      return Response.json({...result,staging:id});
    } catch(err) { await this.release(id); throw err; }
  }
  release(id:string) { return rm(this.folder(id),{recursive:true,force:true}); }
  async cleanup() {
    const root=join(this.ctx.paths.tmp,"linked-handoffs");
    for(const d of await readdir(root,{withFileTypes:true}).catch(()=>[])) {
      if(d.isDirectory() && DeviceId.safeParse(d.name).success && (await stat(this.folder(d.name))).mtimeMs<Date.now()-day) await this.release(d.name);
    }
  }
}

