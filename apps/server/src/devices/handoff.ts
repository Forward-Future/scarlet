import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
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
  staging: DeviceId.optional(),
  processedAudio: z.boolean().optional(),
});

/** Generated WAVs and downloaded handoffs share the same cleanup after a save or interrupted transfer. */
export function handoffStagingFolder(ctx: Ctx, id: string) {
  return join(ctx.paths.tmp, "linked-handoffs", DeviceId.parse(id));
}

export class DeviceHandoffs {
  private offered = new Map<string,{peer:string;file:string;size:number;until:number;staging?:string}>();
  constructor(private ctx:Ctx) {}
  private folder(id:string) { return handoffStagingFolder(this.ctx, id); }
  /** A linked computer may fetch the last file hours after the first. Every engine sharing the library
   * must leave that graphic at the advertised size until the offer expires. */
  private async reserveGraphics(result: HandoffResponse, until: number) {
    const movies = result.files.flatMap(file => {
      if (!("source" in file)) return [];
      const id = /^(med_[a-zA-Z0-9]+)\.mov$/.exec(basename(file.source))?.[1];
      return id ? [{ id, file }] : [];
    });
    if (!movies.length) return;
    const { db } = this.ctx;
    db.exec(`CREATE TABLE IF NOT EXISTS linked_handoff_graphics (
      media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, until_ms INTEGER NOT NULL)`);
    db.prepare("DELETE FROM linked_handoff_graphics WHERE until_ms < ?").run(Date.now());
    const reserved = db.prepare(`INSERT INTO linked_handoff_graphics(media_id, until_ms)
      SELECT id, ? FROM media WHERE id IN (SELECT value FROM json_each(?))
        AND json_extract(json, '$.graphic.source') IS NOT NULL AND json_extract(json, '$.path') = id || '.mov'
      ON CONFLICT(media_id) DO UPDATE SET until_ms = max(until_ms, excluded.until_ms)
      RETURNING media_id`).all(until, JSON.stringify(movies.map(m => m.id))) as { media_id: string }[];
    const held = new Set(reserved.map(row => row.media_id));
    // A replacement can finish between building the file list and the reservation taking the write lock.
    for (const { id, file } of movies) if (held.has(id)) {
      const { size } = await stat(file.source);
      result.mediaBytes += size - file.size;
      file.size = size;
    }
  }
  async offer(peer:string, result:HandoffResponse): Promise<Response> {
    const now = Date.now();
    for(const [key,f] of this.offered) if(f.until<now) this.offered.delete(key);
    const checkCapacity = () => {
      if (this.offered.size + result.files.length > MAX_OFFERED_ENTRIES) {
        throw new Error("Too many hand-off files are pending.");
      }
    };
    try {
      checkCapacity();
      await this.reserveGraphics(result, now + day);
      checkCapacity();
    } catch (error) {
      if (result.staging) await this.release(result.staging);
      throw error;
    }
    for(const file of result.files) if("source" in file) {
      const key=randomUUID();
      this.offered.set(key,{peer,file:file.source,size:file.size,until:now+day,staging:result.staging});
      file.source=key;
    }
    return Response.json(result);
  }
  async releaseOffer(peer: string, id: string) {
    let found = false;
    for (const [key, file] of this.offered) if (file.peer === peer && file.staging === id) {
      this.offered.delete(key);
      found = true;
    }
    if (!found) throw notFound("Export files");
    await this.release(id);
  }
  read(peer:string,id:string): Response {
    const file=this.offered.get(id);
    if(!file || file.peer!==peer || file.until<Date.now()) throw notFound("Export file");
    return new Response(Readable.toWeb(createReadStream(file.file)) as ReadableStream<Uint8Array>,{headers:{"content-length":String(file.size)}});
  }
  async stage(links: DeviceLinks, peer: string, raw: unknown, signal: AbortSignal): Promise<Response> {
    const result = HandoffResponseSchema.parse(raw) as HandoffResponse;
    const id = randomUUID();
    try {
      await this.download(links, peer, result, this.folder(id), signal).finally(async () => {
        // Once transferred or cancelled the project computer can discard its own temporary WAVs.
        // After a broken connection its normal expiry cleanup will do this instead.
        if (result.staging) await links.request(peer, "/handoff/" + result.staging, {
          method: "DELETE", signal: AbortSignal.timeout(4000),
        }, { skipOfflineMark: true }).catch(() => {});
      });
      signal.throwIfAborted();
      return Response.json({ ...result, staging: id });
    } catch (error) {
      await this.release(id);
      throw error;
    }
  }
  private async download(links: DeviceLinks, peer: string, result: HandoffResponse, dir: string, signal: AbortSignal) {
    let totalBytes = 0;
    for (const file of result.files) {
      relativeFile(file.path);
      if ("source" in file) totalBytes += file.size;
    }
    if (totalBytes > 0) {
      await assertDiskSpace(this.ctx.paths.tmp, totalBytes + 32 * 1024 * 1024, "download a hand-off folder", this.ctx.options.env);
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const [i, file] of result.files.entries()) if ("source" in file) {
      const res = await links.request(peer, "/handoff/" + DeviceId.parse(file.source), { signal });
      if (!res.ok) throw new Error("Couldn’t download a hand-off file.");
      await receiveFile(dir, { name: String(i), size: file.size }, res.body, signal);
      file.source = join(dir, String(i));
    }
  }
  release(id:string) { return rm(this.folder(id),{recursive:true,force:true}); }
  async cleanup() {
    const root=join(this.ctx.paths.tmp,"linked-handoffs");
    for(const d of await readdir(root,{withFileTypes:true}).catch(()=>[])) {
      if(d.isDirectory() && DeviceId.safeParse(d.name).success && (await stat(this.folder(d.name))).mtimeMs<Date.now()-day) await this.release(d.name);
    }
  }
}

