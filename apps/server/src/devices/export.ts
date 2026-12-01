import { constants } from "node:fs";
import { copyFile, link, mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileInDirectoryAsync } from "@scarlet/render";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { notFound } from "../errors.js";
import { Id } from "./files.js";

export async function saveOnDevice(ctx:Ctx,peer:string,input:unknown, movies = join(homedir(),process.platform === "darwin" ? "Movies" : "Videos")) {
  const body=z.object({renderId:Id,owner:z.string().uuid()}).parse(input);
  const render=ctx.repos.renders.get(body.renderId);
  if (!render || render.state!=="done" || !render.path || render.export?.owner!==body.owner ||
      render.export.deviceId!==peer || !render.export.onHost) throw notFound("Finished device export");
  const source=await fileInDirectoryAsync(ctx.paths.renders(render.projectId),render.path);
  if (!source) throw notFound("Rendered video");
  const folder=join(movies,"Scarlet Exports");
  await mkdir(folder,{recursive:true});
  const name=basename(render.export.name).replace(/[<>:"/\\|?*\x00-\x1f]/g,"_").slice(0,160).replace(/\.mp4$/i,"")||"Scarlet";
  const partial=join(folder,"."+randomUUID()+".partial");
  try {
    await copyFile(source,partial,constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    for (let n=1;;n++) {
      const path=join(folder,name+(n===1?"":" ("+n+")")+".mp4");
      try { await link(partial,path); return {path}; }
      catch(e) { if((e as NodeJS.ErrnoException).code!=="EEXIST") throw e; }
    }
  } finally { await unlink(partial).catch(()=>{}); }
}

