import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable } from "node:stream";
import { lutProblem } from "@scarlet/render";
import { SavedLut, Skill, SkillVersion, StyleGuideRecord, TransitionPack } from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { conflict, notFound } from "../errors.js";
import { assertDiskSpace } from "../services/diskSpace.js";
import { deleteLut, isValidLutFilename, listLuts, MAX_LUT_BYTES, setLinkedLut } from "../services/luts.js";
import { deleteSkill, findDuplicateSkill, mirrorSkill, unmirrorSkill } from "../services/skills.js";
import { deleteStyleGuide, findDuplicateStyleGuide, listStyleGuides } from "../services/styleGuides.js";
import { deleteTransitionPack, isValidTransitionFilename, listTransitionPacks, MAX_TRANSITION_PACK_BYTES, setLinkedTransition } from "../services/transitions.js";
import { digest, FileEntry, Id, inside, listFiles, receiveFile, relativeFile } from "./files.js";
import type { DeviceLinks } from "./links.js";
import { readReply } from "./transport.js";

const Kind = z.enum(["skill","style","lut","transition"]);
type Kind = z.infer<typeof Kind>;
const Revision = z.object({kind:Kind,id:Id,time:z.number().int().nonnegative().safe(),origin:z.string().uuid(),deleted:z.boolean()});
type Revision = z.infer<typeof Revision>;
type Saved = Revision & { fingerprint:string };
type Item = Skill | StyleGuideRecord | SavedLut | TransitionPack;
type Local = {kind:Kind; item:Item};
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_REVISIONS = 5000;
// A skill comes with every version of its text.
const MAX_DESCRIPTOR_BYTES = 64 * 1024 * 1024;
const MAX_STYLE_FILES = 256;
const MAX_STYLE_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_SKILL_VERSIONS = 500;
const Descriptor = z.object({revision:Revision, item:z.unknown(), versions:z.array(SkillVersion).max(MAX_SKILL_VERSIONS), files:z.array(FileEntry).max(MAX_STYLE_FILES)});
const itemKey = (kind:Kind,id:string) => kind + "/" + id;
const newer = (a:Revision,b:Revision|undefined) => !b || a.time > b.time || a.time === b.time && a.origin > b.origin;

export class SharedLibrary {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  constructor(private links:DeviceLinks) {
    this.ctx.db.exec(`CREATE TABLE IF NOT EXISTS linked_assets (kind TEXT NOT NULL,id TEXT NOT NULL,time INTEGER NOT NULL,
      origin TEXT NOT NULL,deleted INTEGER NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(kind,id))`);
  }
  private get ctx():Ctx { return this.links.ctx; }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sync(); },12000);
    this.timer.unref();
  }
  stop() { clearInterval(this.timer); this.timer = undefined; }
  private locals(): Local[] {
    return [
      ...this.ctx.repos.skills.select("1=1").filter(s => s.source !== "bundled" && s.source !== "seed").map(item=>({kind:"skill" as const,item})),
      ...listStyleGuides(this.ctx).map(item=>({kind:"style" as const,item})),
      ...listLuts(this.ctx).map(item=>({kind:"lut" as const,item})),
      ...listTransitionPacks(this.ctx).map(item=>({kind:"transition" as const,item})),
    ];
  }
  private record(r:Revision, item?:Item) {
    this.ctx.db.prepare("INSERT OR REPLACE INTO linked_assets VALUES(?,?,?,?,?,?)").run(r.kind,r.id,r.time,r.origin,r.deleted,item ? digest(JSON.stringify(item)) : "");
  }
  private scan() {
    const saved = new Map((this.ctx.db.prepare("SELECT * FROM linked_assets").all() as Saved[]).map(r => [itemKey(r.kind,r.id),{...r,deleted:!!r.deleted}]));
    const locals = this.locals();
    let time = Date.now();
    const maxAllowed = time + MAX_FUTURE_SKEW_MS;
    for (const r of saved.values()) if (r.time <= maxAllowed) time = Math.max(time,r.time);
    const current = new Map<string,Item>();
    for (const {kind,item} of locals) {
      const k = itemKey(kind,item.id); current.set(k,item);
      const hash = digest(JSON.stringify(item)), old = saved.get(k);
      if (old?.fingerprint === hash && !old.deleted) continue;
      const r = {kind,id:item.id,time:++time,origin:this.links.id,deleted:false,fingerprint:hash};
      this.record(r,item); saved.set(k,r);
    }
    for (const [k,r] of saved) if (!r.deleted && !current.has(k)) {
      const gone = {...r,time:++time,origin:this.links.id,deleted:true,fingerprint:""};
      this.record(gone); saved.set(k,gone);
    }
    return {saved,current};
  }
  sync() {
    if (!this.running) this.running = this.pull().catch(err => {
      if (!this.ctx.shutdown.aborted) this.ctx.log("[devices] Library sync will retry: " + (err as Error).message);
    }).finally(() => { this.running = undefined; });
    return this.running;
  }
  private async pull() {
    if (!this.links.enabled()) return;
    for (const peer of this.links.peers().filter(p => p.online)) {
      if (this.ctx.shutdown.aborted) return;
      let revisions:Revision[];
      try {
        revisions = z.array(Revision).max(MAX_REVISIONS).parse(await readReply(await this.links.request(peer.id,"/library/index",{signal:AbortSignal.timeout(7000)})));
      } catch { continue; }
      const {saved} = this.scan();
      for (const r of revisions) {
        if (r.time > Date.now() + MAX_FUTURE_SKEW_MS) continue;
        const k = itemKey(r.kind,r.id);
        if (!newer(r,saved.get(k))) continue;
        try { await this.apply(peer.id,r,k); } catch(e) {
          if (!this.ctx.shutdown.aborted) this.ctx.log("[devices] Couldn’t sync " + r.kind + ": " + (e as Error).message);
        }
      }
    }
  }
  private async assets(kind:Kind,item:Item) {
    if (kind === "style") return listFiles(this.ctx.paths.styleGuideDir(item.id));
    if (kind === "skill") return [];
    const asset = item as SavedLut | TransitionPack;
    const file = this.assetFile(kind,asset);
    return [{name:asset.path,file,size:(await stat(file)).size}];
  }
  private assetFile(kind:"lut"|"transition",item:SavedLut|TransitionPack) {
    const ok = kind === "lut" ? isValidLutFilename(item.id,item.path) : isValidTransitionFilename(item.id,item.path);
    if (!ok) throw new Error("Invalid library asset filename.");
    return inside(kind === "lut" ? this.ctx.paths.luts : this.ctx.paths.transitions,item.path);
  }
  async receive(path:string,req:Request): Promise<Response> {
    if (req.method !== "GET") throw notFound("Shared asset");
    const {saved,current} = this.scan();
    if (path === "/library/index") return Response.json([...saved.values()].map(({fingerprint,...r})=>r));
    const [, , rawKind, rawId, part] = path.split("/");
    const kind = Kind.parse(rawKind), id = Id.parse(rawId), key = itemKey(kind,id);
    const item = current.get(key), rev = saved.get(key);
    if (!item || !rev) throw notFound("Shared asset");
    const files = await this.assets(kind,item);
    if (part === undefined) return Response.json({ revision:rev,item,versions:kind === "skill" ? this.ctx.repos.skillVersions.list(id) : [],
      files:files.map(({name,size})=>({name,size})) });
    if (!/^\d+$/.test(part) || !files[Number(part)]) throw notFound("Asset file");
    const f = files[Number(part)]!;
    return new Response(Readable.toWeb(createReadStream(f.file)) as ReadableStream<Uint8Array>,{headers:{"content-length":String(f.size)}});
  }
  private async apply(peer:string,revision:Revision,key:string) {
    if (revision.time > Date.now() + MAX_FUTURE_SKEW_MS) throw new Error("Shared asset timestamp is too far in the future.");
    const {kind,id} = revision;
    const current = () => newer(revision,this.scan().saved.get(key));
    if (revision.deleted) {
      if (!current()) return;
      if (kind === "skill") { const item=this.ctx.repos.skills.get(id); if(item) deleteSkill(this.ctx,item); }
      if (kind === "style") { const item=this.ctx.repos.styleGuides.get(id); if(item) deleteStyleGuide(this.ctx,item); }
      if (kind === "lut" && listLuts(this.ctx).some(l=>l.id===id)) await deleteLut(this.ctx,id);
      if (kind === "transition" && listTransitionPacks(this.ctx).some(l=>l.id===id)) await deleteTransitionPack(this.ctx,id);
      this.record(revision);
      return;
    }
    const url = "/library/" + key;
    const descriptor = Descriptor.parse(await readReply(await this.links.request(peer,url), MAX_DESCRIPTOR_BYTES));
    if (descriptor.revision.time !== revision.time || descriptor.revision.origin !== revision.origin) return;
    const item = {skill:Skill, style:StyleGuideRecord, lut:SavedLut, transition:TransitionPack}[kind].parse(descriptor.item);
    if (item.id !== id) throw new Error("A shared asset changed identity.");
    if (kind === "skill" && descriptor.files.length > 0) throw new Error("A shared skill cannot include files.");
    const totalBytes = descriptor.files.reduce((sum,f) => sum + f.size, 0);
    if (kind === "style" && totalBytes > MAX_STYLE_TOTAL_BYTES) throw new Error("A shared style is too large.");
    if (kind === "lut" || kind === "transition") {
      const asset = item as SavedLut | TransitionPack;
      this.assetFile(kind,asset);
      if (descriptor.files.length !== 1 || descriptor.files[0]?.name !== asset.path) throw conflict("asset_file","The asset file is missing.");
      const maxBytes = kind === "lut" ? MAX_LUT_BYTES : MAX_TRANSITION_PACK_BYTES;
      if (descriptor.files[0].size > maxBytes) throw new Error("The shared asset file is too large.");
    }
    if (totalBytes > 0) await assertDiskSpace(this.ctx.paths.root, totalBytes + 32 * 1024 * 1024, "sync a shared library item", this.ctx.options.env);
    const tmp = await mkdtemp(join(this.ctx.paths.tmp,"linked-asset-"));
    try {
      for (const [i,f] of descriptor.files.entries()) {
        const res = await this.links.request(peer,url + "/" + i,{signal:this.ctx.shutdown});
        if (!res.ok) throw new Error("An asset file is unavailable.");
        await receiveFile(tmp,f,res.body,this.ctx.shutdown);
      }
      if (!current()) return;
      if (kind === "skill") {
        const skill = Skill.parse(item), previous = this.ctx.repos.skills.get(id);
        const other = findDuplicateSkill(this.ctx,skill.name,id);
        if (other) skill.name += "-" + id.slice(-6).toLowerCase();
        this.ctx.db.transaction(() => {
          if (previous && previous.name !== skill.name) unmirrorSkill(this.ctx,previous);
          mirrorSkill(this.ctx,skill); this.ctx.repos.skills.put(skill);
          this.ctx.repos.skillVersions.removeAll(id);
          for (const v of descriptor.versions) this.ctx.repos.skillVersions.append(id,v);
          this.record(revision,skill);
        },"immediate")();
        this.ctx.bus.publish({type:"skill.updated",skill});
      } else if (kind === "style") {
        const guide = StyleGuideRecord.parse(item);
        if (findDuplicateStyleGuide(this.ctx,guide.name,id)) guide.name += "-" + id.slice(-6).toLowerCase();
        const {saved} = this.scan(), defaults = listStyleGuides(this.ctx).filter(g => g.isDefault && g.id !== id);
        // The default changed last stays the default, so every computer settles on the same one.
        if (defaults.some(g => newer(saved.get(itemKey(kind,g.id))!,revision))) guide.isDefault = false;
        for (const a of guide.assets) { Id.parse(a.id); relativeFile(a.name); if(basename(a.name)!==a.name) throw new Error("Invalid style asset."); }
        const target = this.ctx.paths.styleGuideDir(id), backup = tmp + "-old-" + randomUUID();
        if (existsSync(target)) renameSync(target,backup);
        try {
          renameSync(tmp,target);
          this.ctx.db.transaction(()=>{
            // Giving up the default is not an edit: a new revision here would outrank the style's delete on another computer.
            if (guide.isDefault) for (const old of defaults) {
              const cleared = {...old,isDefault:false};
              this.ctx.repos.styleGuides.put(cleared); this.record(saved.get(itemKey(kind,old.id))!,cleared);
            }
            this.ctx.repos.styleGuides.put(guide); this.record(revision,guide);
          },"immediate")();
        } catch(err) {
          if (existsSync(target)) renameSync(target,tmp);
          if (existsSync(backup)) renameSync(backup,target);
          throw err;
        }
        await rm(backup,{recursive:true,force:true});
        this.ctx.bus.publish({type:"style_guide.updated",styleGuide:guide});
      } else {
        const asset = item as SavedLut | TransitionPack;
        const target = this.assetFile(kind,asset);
        const staged = inside(tmp,asset.path);
        if (kind === "lut") {
          const problem = lutProblem(await readFile(staged,"utf8"),extname(asset.path).toLowerCase());
          if (problem) throw new Error(problem);
        } else {
          const probe = await this.ctx.render.probeMedia(staged,this.ctx.shutdown);
          if (probe.kind !== "video" && probe.kind !== "graphic") throw new Error("That file doesn’t have a video picture Scarlet can use as a transition.");
        }
        await mkdir(kind === "lut" ? this.ctx.paths.luts : this.ctx.paths.transitions,{recursive:true,mode:0o700});
        renameSync(staged,target);
        if (kind === "lut") await setLinkedLut(this.ctx,SavedLut.parse(item));
        else await setLinkedTransition(this.ctx,TransitionPack.parse(item));
        this.record(revision,item);
      }
    } finally { await rm(tmp,{recursive:true,force:true}); }
  }
}

