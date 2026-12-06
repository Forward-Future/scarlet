import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable } from "node:stream";
import { lutProblem } from "@scarlet/render";
import {
  SavedLut, Skill, SkillVersion, StyleGuideRecord, TransitionPack, sharedLibraryKinds,
  type LibrarySyncState, type LibrarySyncView, type PeerLibrarySync, type SharedLibraryKind, type WsEvent,
} from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { conflict, notFound } from "../errors.js";
import { assertDiskSpace } from "../services/diskSpace.js";
import { deleteLut, isValidLutFilename, listLuts, MAX_LUT_BYTES, setLinkedLut } from "../services/luts.js";
import { deleteSkill, findDuplicateSkill, mirrorSkill, outOfBoxSkill, unmirrorSkill } from "../services/skills.js";
import { deleteStyleGuide, findDuplicateStyleGuide, listStyleGuides } from "../services/styleGuides.js";
import { deleteTransitionPack, isValidTransitionFilename, listTransitionPacks, MAX_TRANSITION_PACK_BYTES, setLinkedTransition } from "../services/transitions.js";
import { digest, FileEntry, Id, inside, listFiles, receiveFile, relativeFile } from "./files.js";
import type { DeviceLinks } from "./links.js";
import { callByOwnNames, mergeSkills, ownName, replaceSkill, type SkillCopy } from "./skillMerge.js";
import { readReply } from "./transport.js";

const Kind = z.enum(["skill","style","lut","transition"]);
type Kind = z.infer<typeof Kind>;
const Revision = z.object({kind:Kind,id:Id,time:z.number().int().nonnegative().safe(),origin:z.string().uuid(),deleted:z.boolean(),
  /** On a delete: the time of the revision it deleted. An edit made after that one wasn't there to see. */
  over:z.number().int().nonnegative().safe().optional()});
type Revision = z.infer<typeof Revision>;
type Saved = Revision & { fingerprint:string };
/** The same skill, whatever it is called here and there. */
const sameSkill = (a:Skill,b:Skill) => JSON.stringify(Skill.parse({...a,name:b.name})) === JSON.stringify(Skill.parse(b));
type Item = Skill | StyleGuideRecord | SavedLut | TransitionPack;
type Local = {kind:Kind; item:Item};
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_REVISIONS = 5000;
/** Grace window before a local edit not yet reflected on an online peer switches from "syncing" to "out_of_sync". */
const SYNC_GRACE_MS = 25_000;
/** Debounce before poking online peers after a local library change so rapid edits coalesce cleanly. */
const POKE_DEBOUNCE_MS = 1_500;
// A skill comes with every version of its text.
const MAX_DESCRIPTOR_BYTES = 64 * 1024 * 1024;
const MAX_STYLE_FILES = 256;
const MAX_STYLE_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_SKILL_VERSIONS = 500;
const Descriptor = z.object({revision:Revision, item:z.unknown(), versions:z.array(SkillVersion).max(MAX_SKILL_VERSIONS), files:z.array(FileEntry).max(MAX_STYLE_FILES)});
const itemKey = (kind:Kind,id:string) => kind + "/" + id;
const newer = (a:Revision,b:Revision|undefined) => !b || a.time > b.time || a.time === b.time && a.origin > b.origin;

const STATE_RANK: Record<LibrarySyncState, number> = { synced: 0, offline: 1, syncing: 2, out_of_sync: 3 };
function worstState(states: readonly LibrarySyncState[]): LibrarySyncState {
  let worst: LibrarySyncState = "synced";
  for (const s of states) if (STATE_RANK[s] > STATE_RANK[worst]) worst = s;
  return worst;
}
function revisionsMatch(a: Revision | undefined, b: Revision | undefined): boolean {
  if (!a && !b) return true;
  if (a?.deleted && !b) return true;
  if (!a && b?.deleted) return true;
  if (!a || !b) return false;
  if (a.deleted !== b.deleted) return false;
  if (a.deleted && b.deleted) return true;
  return a.time === b.time && a.origin === b.origin;
}
function emptyKinds(state: LibrarySyncState): Record<SharedLibraryKind, LibrarySyncState> {
  return { style: state, skill: state, transition: state, lut: state };
}
function emptyPending(): Record<SharedLibraryKind, string[]> {
  return { style: [], skill: [], transition: [], lut: [] };
}

interface PeerTrack {
  revisions: Map<string, Revision>;
  verifiedAt: number;
  errors: Partial<Record<Kind, string>>;
  fetchError?: string;
  aheadSince: Map<string, number>;
}

const LOCAL_LIBRARY_EVENTS = new Set<WsEvent["type"]>([
  "style_guide.updated",
  "style_guide.deleted",
  "skill.updated",
]);

export class SharedLibrary {
  private timer?: NodeJS.Timeout;
  private startTimer?: NodeJS.Timeout;
  private pokeTimer?: NodeJS.Timeout;
  private running?: Promise<void>;
  /** A skill came in since names were last put right, or none were yet. */
  private unchecked = true;
  private applying = false;
  private initializedScan = false;
  private localEditsSinceStart = new Set<string>();
  private peerState = new Map<string, PeerTrack>();
  private lastStatusSig = "";
  private readonly onBusEvent = (event: WsEvent) => {
    if (this.applying || !LOCAL_LIBRARY_EVENTS.has(event.type)) return;
    this.notifyLocalChange();
  };
  constructor(private links:DeviceLinks) {
    this.ctx.db.exec(`CREATE TABLE IF NOT EXISTS linked_assets (kind TEXT NOT NULL,id TEXT NOT NULL,time INTEGER NOT NULL,
      origin TEXT NOT NULL,deleted INTEGER NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(kind,id))`);
    this.ctx.bus.on("ws", this.onBusEvent);
    this.ctx.shutdown.addEventListener("abort", () => {
      this.ctx.bus.off("ws", this.onBusEvent);
      this.stop();
    }, { once: true });
  }
  private get ctx():Ctx { return this.links.ctx; }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sync(); },12000);
    this.timer.unref();
    if (!this.startTimer) {
      this.startTimer = setTimeout(() => { this.startTimer = undefined; void this.sync(); }, 1500);
      this.startTimer.unref();
    }
  }
  stop() {
    clearInterval(this.timer); this.timer = undefined;
    clearTimeout(this.startTimer); this.startTimer = undefined;
    clearTimeout(this.pokeTimer); this.pokeTimer = undefined;
  }
  /** Called when a local style, skill, LUT, or transition changes: records the revision and schedules a peer poke. */
  notifyLocalChange() {
    if (!this.links.enabled() || this.ctx.shutdown.aborted) return;
    this.scan();
    this.publishIfChanged();
    if (this.pokeTimer) clearTimeout(this.pokeTimer);
    this.pokeTimer = setTimeout(() => {
      this.pokeTimer = undefined;
      void this.pokePeers();
    }, POKE_DEBOUNCE_MS);
    this.pokeTimer.unref();
  }
  private async pokePeers() {
    if (!this.links.enabled() || this.ctx.shutdown.aborted) return;
    const onlinePeers = this.links.peers().filter(p => p.online);
    if (!onlinePeers.length) return;
    await Promise.allSettled(onlinePeers.map(async peer => {
      try {
        await this.links.request(peer.id, "/library/poke", { method: "POST", signal: AbortSignal.timeout(8000) });
      } catch {
        // Older peers without /library/poke or transiently busy peers catch up on their normal poll.
      }
    }));
    if (!this.ctx.shutdown.aborted) await this.sync();
  }
  private trackFor(peerId: string): PeerTrack {
    let track = this.peerState.get(peerId);
    if (!track) {
      track = { revisions: new Map(), verifiedAt: 0, errors: {}, aheadSince: new Map() };
      this.peerState.set(peerId, track);
    }
    return track;
  }
  private publishIfChanged() {
    if (this.ctx.shutdown.aborted) return;
    const view = this.status();
    const sig = JSON.stringify({
      state: view.state,
      kinds: view.kinds,
      syncing: view.syncing,
      peers: view.peers.map(p => ({ id: p.id, state: p.state, kinds: p.kinds, pending: p.pending, error: p.error })),
    });
    if (sig === this.lastStatusSig) return;
    this.lastStatusSig = sig;
    this.ctx.bus.publish({ type: "devices.updated" });
  }
  /** Live, truthful sync status across all linked computers for styles, skills, transitions, and LUTs. */
  status(now = Date.now()): LibrarySyncView {
    const peers = this.links.enabled() ? this.links.peers() : [];
    const peerIds = new Set(peers.map(p => p.id));
    for (const trackedId of this.peerState.keys()) {
      if (!peerIds.has(trackedId)) this.peerState.delete(trackedId);
    }
    if (!peers.length) {
      return { state: "synced", kinds: emptyKinds("synced"), syncing: false, peers: [] };
    }
    const { saved, current } = this.scan();
    const localMap = new Map<string, Revision>();
    for (const [k, r] of saved) if (r.deleted || current.has(k)) localMap.set(k, r);

    const peerViews: PeerLibrarySync[] = peers.map(peer => {
      const track = this.peerState.get(peer.id);
      const kinds = emptyKinds("synced");
      const pending = emptyPending();

      if (!peer.online) {
        if (!track || track.verifiedAt === 0) {
          for (const kind of sharedLibraryKinds) {
            const editedIds: string[] = [];
            for (const key of this.localEditsSinceStart) {
              if (!key.startsWith(kind + "/")) continue;
              editedIds.push(key.slice(kind.length + 1));
            }
            if (editedIds.length > 0) {
              pending[kind] = editedIds;
              kinds[kind] = "out_of_sync";
            } else {
              kinds[kind] = "offline";
            }
          }
        } else {
          const allKeys = new Set([...localMap.keys(), ...track.revisions.keys()]);
          for (const kind of sharedLibraryKinds) {
            const prefix = kind + "/";
            const diffIds: string[] = [];
            for (const key of allKeys) {
              if (!key.startsWith(prefix)) continue;
              if (!revisionsMatch(localMap.get(key), track.revisions.get(key))) {
                diffIds.push(key.slice(prefix.length));
              }
            }
            if (diffIds.length > 0 || track.errors[kind]) {
              pending[kind] = diffIds;
              kinds[kind] = "out_of_sync";
            } else {
              kinds[kind] = "offline";
            }
          }
        }
        const error = track ? Object.values(track.errors).find(Boolean) ?? track.fetchError : undefined;
        return {
          id: peer.id,
          name: peer.name,
          state: worstState(Object.values(kinds)),
          kinds,
          pending,
          ...(track && track.verifiedAt > 0 && { lastSyncedAt: new Date(track.verifiedAt).toISOString() }),
          ...(error && { error }),
        };
      }

      // Peer is online
      if (!track || track.verifiedAt === 0) {
        if (track?.fetchError) {
          for (const kind of sharedLibraryKinds) kinds[kind] = "out_of_sync";
          return { id: peer.id, name: peer.name, state: "out_of_sync", kinds, pending, error: track.fetchError };
        }
        for (const kind of sharedLibraryKinds) kinds[kind] = "syncing";
        return { id: peer.id, name: peer.name, state: "syncing", kinds, pending };
      }

      if (track.fetchError) {
        for (const kind of sharedLibraryKinds) kinds[kind] = "out_of_sync";
        return {
          id: peer.id,
          name: peer.name,
          state: "out_of_sync",
          kinds,
          pending,
          lastSyncedAt: new Date(track.verifiedAt).toISOString(),
          error: track.fetchError,
        };
      }

      const allKeys = new Set([...localMap.keys(), ...track.revisions.keys()]);
      for (const kind of sharedLibraryKinds) {
        const prefix = kind + "/";
        const diffKeys: string[] = [];
        for (const key of allKeys) {
          if (!key.startsWith(prefix)) continue;
          if (!revisionsMatch(localMap.get(key), track.revisions.get(key))) {
            diffKeys.push(key);
          } else {
            track.aheadSince.delete(key);
          }
        }
        if (track.errors[kind]) {
          pending[kind] = diffKeys.map(k => k.slice(prefix.length));
          kinds[kind] = "out_of_sync";
        } else if (diffKeys.length > 0) {
          pending[kind] = diffKeys.map(k => k.slice(prefix.length));
          let oldest = now;
          for (const key of diffKeys) {
            let since = track.aheadSince.get(key);
            if (since === undefined) {
              since = now;
              track.aheadSince.set(key, since);
            }
            if (since < oldest) oldest = since;
          }
          kinds[kind] = now - oldest < SYNC_GRACE_MS ? "syncing" : "out_of_sync";
        } else {
          kinds[kind] = "synced";
        }
      }
      const error = Object.values(track.errors).find(Boolean);
      return {
        id: peer.id,
        name: peer.name,
        state: worstState(Object.values(kinds)),
        kinds,
        pending,
        lastSyncedAt: new Date(track.verifiedAt).toISOString(),
        ...(error && { error }),
      };
    });

    const aggKinds = emptyKinds("synced");
    for (const kind of sharedLibraryKinds) {
      aggKinds[kind] = worstState(peerViews.map(p => p.kinds[kind]));
    }
    const aggState = worstState(Object.values(aggKinds));
    return {
      state: aggState,
      kinds: aggKinds,
      syncing: aggState === "syncing" || peerViews.some(p => p.state === "syncing"),
      peers: peerViews,
    };
  }
  private locals(): Local[] {
    return [
      ...this.ctx.repos.skills.select("1=1").filter(s => !outOfBoxSkill(s)).map(item=>({kind:"skill" as const,item})),
      ...listStyleGuides(this.ctx).map(item=>({kind:"style" as const,item})),
      ...listLuts(this.ctx).map(item=>({kind:"lut" as const,item})),
      ...listTransitionPacks(this.ctx).map(item=>({kind:"transition" as const,item})),
    ];
  }
  private record(r:Revision, item?:Item) {
    this.ctx.db.prepare("INSERT OR REPLACE INTO linked_assets VALUES(?,?,?,?,?,?)").run(r.kind,r.id,r.time,r.origin,Number(r.deleted),
      item ? digest(JSON.stringify(item)) : String(r.over ?? ""));
  }
  private scan() {
    const saved = new Map<string,Saved>((this.ctx.db.prepare("SELECT * FROM linked_assets").all() as Saved[])
      .map(r => [itemKey(r.kind,r.id),{...r,deleted:!!r.deleted,over:r.deleted && r.fingerprint ? Number(r.fingerprint) : undefined}]));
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
      if (this.initializedScan && !this.applying) this.localEditsSinceStart.add(k);
    }
    // A shared skill set back to the text Scarlet ships is a stock skill here again. That isn't a delete elsewhere.
    const stock = new Set(this.ctx.repos.skills.select("1=1").filter(outOfBoxSkill).map(s => itemKey("skill",s.id)));
    for (const [k,r] of saved) if (!r.deleted && !current.has(k) && !stock.has(k)) {
      const gone = {...r,over:r.time,time:++time,origin:this.links.id,deleted:true,fingerprint:""};
      this.record(gone); saved.set(k,gone);
      if (this.initializedScan && !this.applying) this.localEditsSinceStart.add(k);
    }
    this.initializedScan = true;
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
      const track = this.trackFor(peer.id);
      let revisions:Revision[];
      try {
        revisions = z.array(Revision).max(MAX_REVISIONS).parse(await readReply(await this.links.request(peer.id,"/library/index",{signal:AbortSignal.timeout(7000)})));
        track.fetchError = undefined;
        track.verifiedAt = Date.now();
        track.revisions = new Map(revisions.map(r => [itemKey(r.kind, r.id), r]));
      } catch (e) {
        track.fetchError = e instanceof Error ? e.message : "Couldn’t check shared library.";
        this.publishIfChanged();
        continue;
      }
      if (this.unchecked) this.restoreNames();
      const {saved} = this.scan();
      const deleted = new Map(revisions.filter(r => r.deleted && r.kind === "skill").map(r => [r.id,r]));
      const failedKinds = new Set<Kind>();
      // Skills are deleted last: one that took another's place brings along what used it.
      for (const r of [...revisions.filter(r => !deleted.has(r.id)),...deleted.values()]) {
        if (r.time > Date.now() + MAX_FUTURE_SKEW_MS) continue;
        const k = itemKey(r.kind,r.id);
        if (!newer(r,saved.get(k))) continue;
        try {
          await this.apply(peer.id,r,k,deleted);
        } catch(e) {
          failedKinds.add(r.kind);
          track.errors[r.kind] = e instanceof Error ? e.message : "Couldn’t sync item.";
          if (!this.ctx.shutdown.aborted) this.ctx.log("[devices] Couldn’t sync " + r.kind + ": " + (e as Error).message);
        }
      }
      for (const kind of sharedLibraryKinds) {
        if (!failedKinds.has(kind)) delete track.errors[kind];
      }
      const after = this.scan();
      const localMap = new Map<string, Revision>();
      for (const [k, r] of after.saved) if (r.deleted || after.current.has(k)) localMap.set(k, r);
      const now = Date.now();
      for (const key of new Set([...localMap.keys(), ...track.revisions.keys()])) {
        if (revisionsMatch(localMap.get(key), track.revisions.get(key))) {
          track.aheadSince.delete(key);
        } else if (!track.aheadSince.has(key)) {
          track.aheadSince.set(key, now);
        }
      }
    }
    this.publishIfChanged();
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
    if (path === "/library/poke" && req.method === "POST") {
      await this.sync();
      return new Response(null, { status: 204 });
    }
    if (req.method !== "GET") throw notFound("Shared asset");
    const {saved,current} = this.scan();
    if (path === "/library/index") return Response.json([...saved].filter(([k,r]) => r.deleted || current.has(k)).map(([,r]) => r).map(({fingerprint,...r})=>r));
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
  private computer(id:string) { return id === this.links.id ? this.links.name : this.links.peers().find(p => p.id === id)?.name ?? "another computer"; }
  /** A revision of a skill as it is now, which every computer takes as newer than any it has. */
  private touch(skill:Skill,after:number) {
    this.record({kind:"skill",id:skill.id,time:Math.max(Date.now(),after + 1),origin:this.links.id,deleted:false},skill);
  }
  /**
   * Saves a skill from another computer as the same skill here: one by its id, or by its name, which each computer may
   * have made or customized for itself. `deleted` are those the other computer no longer has.
   */
  private placeSkill(skill:Skill,versions:SkillVersion[],revision:Revision,deleted:Map<string,Revision> = new Map()) {
    const {saved} = this.scan();
    const copyOf = (local:Skill):SkillCopy => ({skill:local,versions:this.ctx.repos.skillVersions.list(local.id),
      computer:this.computer(saved.get(itemKey("skill",local.id))?.origin ?? this.links.id)});
    const incoming:SkillCopy = {skill:{...skill,name:ownName(skill)},versions,computer:this.computer(revision.origin)};
    const mine = this.ctx.repos.skills.get(skill.id), other = findDuplicateSkill(this.ctx,incoming.skill.name,skill.id);
    let merged:Omit<SkillCopy,"computer"> = mine ? mergeSkills(incoming,copyOf(mine)) : incoming;
    let id = skill.id, latest = revision.time;
    if (other) {
      const theirs = saved.get(itemKey("skill",other.id)), gone = deleted.get(other.id);
      // A stock skill, or one deleted there as it last stood, gives way. Otherwise the two are one skill, under the id
      // every computer picks.
      if (!outOfBoxSkill(other) && theirs && !(gone && newer(gone,theirs) && (gone.over ?? gone.time) >= theirs.time)) {
        const here = copyOf(other), there = {...merged,computer:incoming.computer};
        merged = newer(revision,theirs) ? mergeSkills(there,here) : mergeSkills(here,there);
        id = skill.id < other.id ? skill.id : other.id;
        latest = Math.max(latest,theirs.time);
      }
    }
    const placed = Skill.parse({...merged.skill,id});
    const changed = !sameSkill(placed,skill) || merged.versions.length !== versions.length;
    this.ctx.db.transaction(() => {
      for (const old of [mine,other]) if (old && old.id !== id) replaceSkill(this.ctx,old,id);
      for (const lost of [skill.id,other?.id]) if (lost && lost !== id && (lost === skill.id || saved.has(itemKey("skill",lost)))) {
        this.record({kind:"skill",id:lost,time:Math.max(Date.now(),latest + 1),origin:this.links.id,deleted:true,over:latest});
      }
      const previous = this.ctx.repos.skills.get(id);
      if (previous && previous.name !== placed.name) unmirrorSkill(this.ctx,previous);
      mirrorSkill(this.ctx,placed); this.ctx.repos.skills.put(placed);
      this.ctx.repos.skillVersions.removeAll(id);
      for (const v of merged.versions) this.ctx.repos.skillVersions.append(id,v);
      if (changed) this.touch(placed,latest); else this.record(revision,placed);
    },"immediate")();
    this.ctx.bus.publish({type:"skill.updated",skill:placed});
  }
  /** Gives skills an earlier Scarlet renamed as it synced them their names back. */
  private restoreNames() {
    const {saved} = this.scan();
    for (const skill of this.ctx.repos.skills.select("1=1")) {
      const revision = saved.get(itemKey("skill",skill.id));
      if (revision && ownName(skill) !== skill.name) this.placeSkill(skill,this.ctx.repos.skillVersions.list(skill.id),revision);
    }
    callByOwnNames(this.ctx,[...saved.values()].filter(r => r.kind === "skill").map(r => r.id));
    this.unchecked = false;
  }
  private async apply(peer:string,revision:Revision,key:string,deleted:Map<string,Revision>) {
    if (revision.time > Date.now() + MAX_FUTURE_SKEW_MS) throw new Error("Shared asset timestamp is too far in the future.");
    const {kind,id} = revision;
    const current = () => newer(revision,this.scan().saved.get(key));
    if (revision.deleted) {
      if (!current()) return;
      this.applying = true;
      try {
        if (kind === "skill") {
          const item=this.ctx.repos.skills.get(id), local=this.scan().saved.get(key);
          // Edited here before this computer heard of the delete: the edit stays, on both.
          if (item && local && revision.over !== undefined && local.time > revision.over) return this.touch(item,revision.time);
          if (item) deleteSkill(this.ctx,item);
        }
        if (kind === "style") { const item=this.ctx.repos.styleGuides.get(id); if(item) deleteStyleGuide(this.ctx,item); }
        if (kind === "lut" && listLuts(this.ctx).some(l=>l.id===id)) await deleteLut(this.ctx,id);
        if (kind === "transition" && listTransitionPacks(this.ctx).some(l=>l.id===id)) await deleteTransitionPack(this.ctx,id);
        this.record(revision);
      } finally { this.applying = false; }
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
      this.applying = true;
      try {
        if (kind === "skill") {
          this.placeSkill(Skill.parse(item),descriptor.versions,revision,deleted);
          this.unchecked = true;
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
      } finally { this.applying = false; }
    } finally { await rm(tmp,{recursive:true,force:true}); }
  }
}

