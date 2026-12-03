import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { HandoffResponse } from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { notFound } from "../errors.js";
import { assertDiskSpace } from "../services/diskSpace.js";
import { receiveFile, relativeFile } from "./files.js";
import type { DeviceLinks } from "./links.js";
import { DeviceId } from "./transport.js";

const day = 86400000;
const MAX_HANDOFF_FILES = 10_000;
const MAX_OFFERED_ENTRIES = 10_000;
const HandoffFileSchema = z.union([
  z.object({ path: z.string().min(1).max(2048), text: z.string() }),
  z.object({ path: z.string().min(1).max(2048), source: DeviceId, size: z.number().int().nonnegative().safe() }),
]);
const HandoffResponseSchema = z.object({
  files: z.array(HandoffFileSchema).max(MAX_HANDOFF_FILES),
  mediaBytes: z.number().int().nonnegative().safe(),
  staging: z.string().optional(),
});

export class DeviceHandoffs {
  private offered = new Map<string,{peer:string;file:string;size:number;until:number}>();
  constructor(private ctx:Ctx) {}
  private folder(id:string) { return join(this.ctx.paths.tmp,"linked-handoffs",DeviceId.parse(id)); }
  offer(peer:string, result:HandoffResponse): Response {
    const now = Date.now();
    for(const [key,f] of this.offered) if(f.until<now) this.offered.delete(key);
    if (this.offered.size + result.files.length > MAX_OFFERED_ENTRIES) {
      throw new Error("Too many hand-off files are pending.");
    }
    for(const file of result.files) if("source" in file) {
      const key=randomUUID();
      this.offered.set(key,{peer,file:file.source,size:file.size,until:now+day});
      file.source=key;
    }
    return Response.json(result);
  }
  read(peer:string,id:string): Response {
    const file=this.offered.get(id);
    if(!file || file.peer!==peer || file.until<Date.now()) throw notFound("Export file");
    return new Response(Readable.toWeb(createReadStream(file.file)) as ReadableStream<Uint8Array>,{headers:{"content-length":String(file.size)}});
  }
  async stage(links:DeviceLinks,peer:string,raw:unknown,signal:AbortSignal): Promise<Response> {
    const result = HandoffResponseSchema.parse(raw) as HandoffResponse;
    let totalBytes = 0;
    for (const file of result.files) {
      relativeFile(file.path);
      if ("source" in file) totalBytes += file.size;
    }
    if (totalBytes > 0) {
      await assertDiskSpace(this.ctx.paths.tmp, totalBytes + 32 * 1024 * 1024, "download a hand-off folder", this.ctx.options.env);
    }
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

