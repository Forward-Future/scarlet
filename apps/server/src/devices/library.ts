import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, renameSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable } from "node:stream";
import { lutProblem } from "@scarlet/render";
import {
  SavedLut, Skill, SkillVersion, StyleGuideRecord, TransitionPack, sharedLibraryKinds, taskModelRevision, worstLibrarySyncState,
  type LibrarySyncState, type LibrarySyncView, type PeerLibrarySync, type SharedLibraryKind, type TaskModelSyncView, type WsEvent,
} from "@scarlet/shared";
import { sameJson } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { conflict, HttpError, notFound } from "../errors.js";
import { assertDiskSpace } from "../services/diskSpace.js";
import { deleteLut, isValidLutFilename, MAX_LUT_BYTES, readLuts, setLinkedLut } from "../services/luts.js";
import { checkPinnedText } from "../services/skillChecks.js";
import { deleteSkill, findDuplicateSkill, mirrorSkill, outOfBoxSkill, unmirrorSkill } from "../services/skills.js";
import { deleteStyleGuide, findDuplicateStyleGuide, listStyleGuides } from "../services/styleGuides.js";
import { deleteTransitionPack, isValidTransitionFilename, MAX_TRANSITION_PACK_BYTES, readTransitionPacks, setLinkedTransition } from "../services/transitions.js";
import { digest, FileEntry, Id, inside, listFiles, receiveFile, relativeFile } from "./files.js";
import type { DeviceLinks } from "./links.js";
import { callByOwnNames, mergeSkills, ownName, replaceSkill, type SkillCopy } from "./skillMerge.js";
import { MODEL_INDEX, TaskModelSync } from "./taskModelSync.js";
import { readReply } from "./transport.js";

const Kind = z.enum(["skill","style","lut","transition"]);
type Kind = z.infer<typeof Kind>;
const Revision = z.object({kind:Kind,id:Id,time:z.number().int().nonnegative().safe(),origin:z.string().uuid(),deleted:z.boolean(),
  /** On a delete: the time of the revision it deleted. An edit made after that one wasn't there to see. */
  over:z.number().int().nonnegative().safe().optional(),
  /** On a style: the format its copy is whole in, or passedOn. A Scarlet from before formats says none, and leaves out what it doesn't know. */
  format:z.number().positive().finite().optional()});
type Revision = z.infer<typeof Revision>;
/**
 * The format of a style here. 2 added a color look's grade, reference stills and LUT purpose, and 3 its saved shots. The
 * next field a style gains takes the next number, and needs its own line wherever this file says 2 or 3.
 */
const STYLE_FORMAT = 3;
/**
 * As good as whole in that format, of a copy that came by way of another computer than the one that made the change: what
 * was missing is filled in here, or may have been taken off. The word of the computer that made the change counts more.
 */
const passedOn = (format:number) => format - 0.5;
/** Never more than this Scarlet can hold: what a later one adds is dropped here as it arrives. */
const formatOf = (r:Revision|undefined) => Math.min(r?.format ?? 1,STYLE_FORMAT);
const hasNewerLook = (g:StyleGuideRecord) => !!(g.colorLook?.grade || g.colorLook?.references || g.colorLook?.lutPurpose);
/**
 * The format a copy is whole in: the one said, or 2 for one that has any of what 2 added and 3 for one with a saved shot,
 * since it was never cut down. Releases from 0.1.1455 on can hold all that 2 added, and the first of them don't say so.
 */
const wholeIn = (g:StyleGuideRecord, said:number) => Math.max(said,g.shots?.length ? 3 : hasNewerLook(g) ? 2 : 1);
/** A look changed on a Scarlet that couldn't hold these keeps what this computer has of them. Another look chosen there is taken as it was made. */
function keepNewerLook(guide:StyleGuideRecord, mine:StyleGuideRecord): StyleGuideRecord {
  const look = guide.colorLook, had = mine.colorLook;
  if (!look || !had || look.name !== had.name) return guide;
  const stills = had.references?.filter(ref => guide.assets.some(a => a.id === ref.assetId));
  return StyleGuideRecord.parse({...guide, colorLook:{...look, grade:look.grade ?? had.grade,
    references:look.references ?? (stills?.length ? stills : undefined),
    lutPurpose:look.lutPurpose ?? (look.lutAssetId === had.lutAssetId ? had.lutPurpose : undefined)}});
}
/**
 * Whether that copy is this one but for these, so they were taken off there: a Scarlet that couldn't hold them saves a
 * style only when something else of it changed. One that can't hold saved shots leaves those out as well.
 */
const onlyWithout = (guide:StyleGuideRecord, mine:StyleGuideRecord) => sameJson({...guide,updatedAt:"",shots:guide.shots ?? mine.shots},
  {...mine,updatedAt:"",colorLook:{...mine.colorLook,grade:undefined,references:undefined,lutPurpose:undefined}});
type Saved = Revision & { fingerprint:string;
  /** On a style: whether its copy came from the computer that made the change, which may have more of it than another passed on. */
  asked?:boolean };
/** The same skill, whatever it is called here and there. */
const sameSkill = (a:Skill,b:Skill) => JSON.stringify(Skill.parse({...a,name:b.name})) === JSON.stringify(Skill.parse(b));
type Item = Skill | StyleGuideRecord | SavedLut | TransitionPack;
type Local = {kind:Kind; id:string; fingerprint:string;
  /** On a style: the format its copy is whole in by what it holds alone. */
  format?:number};
interface LocalRead {
  items: Local[];
  stockSkills: Map<string, () => string[]>;
  errors: Partial<Record<Kind, string>>;
}
const fingerprintOf = (item:Item) => digest(JSON.stringify(item));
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
/**
 * Newer, or the same style nearer to whole there: here it was cut down by the Scarlet this computer had before, or only
 * passed on. The computer that made the change is asked for its own copy once, since it may not say what it can hold.
 */
const wanted = (a:Revision,b:Saved|undefined,peer:string) => newer(a,b)
  || a.kind === "style" && !a.deleted && !b!.deleted && a.time === b!.time && a.origin === b!.origin
    && (formatOf(a) > formatOf(b) || peer === a.origin && !b!.asked && formatOf(b) < STYLE_FORMAT);

// A bundled copy can acknowledge the last shared revision without offering it for download.
type StatusRevision = Revision & { bundled?: boolean };
function revisionsMatch(a: StatusRevision | undefined, b: StatusRevision | undefined): boolean {
  if (a?.bundled && (!b || b.bundled)) return true;
  if (b?.bundled && !a) return true;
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
  revisions: Map<string, StatusRevision>;
  verifiedAt: number;
  errors: Partial<Record<Kind, string>>;
  fetchError?: string;
  models?: { revision: string; checkedEdit: number } | "unsupported" | "error";
  modelsBehindSince?: number;
  aheadSince: Map<string, number>;
}

const LOCAL_LIBRARY_EVENTS = new Set<WsEvent["type"]>([
  "style_guide.updated",
  "style_guide.deleted",
  "skill.updated",
  "skill.deleted",
]);

export class SharedLibrary {
  private timer?: NodeJS.Timeout;
  private startTimer?: NodeJS.Timeout;
  private pokeTimer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private queued?: Promise<void>;
  /** A skill came in since names were last put right, or none were yet. */
  private unchecked = true;
  private applying = false;
  private initializedScan = false;
  private localEditsSinceStart = new Set<string>();
  private peerState = new Map<string, PeerTrack>();
  private loggedLocalErrors: Partial<Record<Kind, string>> = {};
  private readonly models: TaskModelSync;
  private modelEdit = 0;
  private lastStatusSig = "";
  /** Skills and styles as last read. A style can hold megabytes of graphics and this is checked every few seconds. */
  private lastRead?: Pick<LocalRead,"items" | "stockSkills"> & { revision:string };
  private readonly onBusEvent = (event: WsEvent) => {
    if (this.applying || !LOCAL_LIBRARY_EVENTS.has(event.type)) return;
    this.notifyLocalChange();
  };
  constructor(private links:DeviceLinks) {
    this.ctx.db.exec(`CREATE TABLE IF NOT EXISTS linked_assets (kind TEXT NOT NULL,id TEXT NOT NULL,time INTEGER NOT NULL,
      origin TEXT NOT NULL,deleted INTEGER NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS linked_style_formats (id TEXT PRIMARY KEY,time INTEGER NOT NULL,origin TEXT NOT NULL,format REAL NOT NULL,asked INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS linked_library (singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision TEXT NOT NULL);
      INSERT OR IGNORE INTO linked_library VALUES(1,hex(randomblob(16)));`);
    // Any engine's write to a skill or a style is seen here. Random, so a write that is undone never leaves its number
    // to the next one.
    for (const table of ["skills","style_guides"]) for (const action of ["INSERT","UPDATE","DELETE"])
      this.ctx.db.exec(`CREATE TRIGGER IF NOT EXISTS linked_library_${table}_${action} AFTER ${action} ON ${table}
        BEGIN UPDATE linked_library SET revision=hex(randomblob(16)); END`);
    this.models = new TaskModelSync(links, () => {
      // Picking a previous value still needs a fresh confirmation, even if a cached check matched it.
      this.modelEdit++;
      this.notifyLocalChange();
    });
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
  /** Record local changes and schedule a peer check after rapid edits settle. */
  notifyLocalChange() {
    if (!this.links.enabled() || this.ctx.shutdown.aborted) return;
    this.scan();
    this.publishIfChanged();
    if (this.pokeTimer) clearTimeout(this.pokeTimer);
    this.pokeTimer = setTimeout(() => {
      this.pokeTimer = undefined;
      this.links.inBackground(() => this.pokePeers());
    }, POKE_DEBOUNCE_MS);
    this.pokeTimer.unref();
  }
  private async pokePeers() {
    if (!this.links.enabled() || this.ctx.shutdown.aborted) return;
    const onlinePeers = this.links.peers().filter(p => p.online);
    if (!onlinePeers.length) return;
    await Promise.allSettled(onlinePeers.map(async peer => {
      try {
        // It answers once it has taken the change in. A large one takes longer than this waits, and slow isn't offline.
        const res = await this.links.request(peer.id, "/library/poke", {
          method: "POST",
          signal: AbortSignal.any([this.ctx.shutdown, AbortSignal.timeout(8000)]),
        }, { skipOfflineMark: true });
        await res.body?.cancel();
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
  private publishIfChanged(scan?: ReturnType<SharedLibrary["scan"]>) {
    if (this.ctx.shutdown.aborted) return;
    const view = this.buildStatus(Date.now(), scan);
    const sig = JSON.stringify({
      state: view.state,
      kinds: view.kinds,
      syncing: view.syncing,
      taskModelSync: view.taskModelSync,
      peers: view.peers.map(p => ({ id: p.id, state: p.state, kinds: p.kinds, pending: p.pending, error: p.error })),
    });
    if (sig === this.lastStatusSig) return;
    this.lastStatusSig = sig;
    this.ctx.bus.publish({ type: "devices.updated" });
  }
  private modelStatus(now: number): TaskModelSyncView | undefined {
    const computers = this.links.peers().filter(p => this.links.sameAccount(p.id));
    if (!computers.length) return;
    const revision = taskModelRevision(this.ctx.settings());
    const peers = computers.map(({ id, name, online }): TaskModelSyncView["peers"][number] => {
      const track = this.peerState.get(id);
      if (!this.links.enabled() || !online) return { id, name, state: "offline" };
      if (track?.fetchError || track?.models === "error") return { id, name, state: "out_of_sync" };
      if (!track?.models) return { id, name, state: "syncing" };
      if (track.models === "unsupported") return { id, name, state: "unsupported" };
      if (track.models.checkedEdit === this.modelEdit && track.models.revision === revision) {
        track.modelsBehindSince = undefined;
        return { id, name, state: "synced" };
      }
      track.modelsBehindSince ??= now;
      return { id, name, state: now - track.modelsBehindSince < SYNC_GRACE_MS ? "syncing" : "out_of_sync" };
    });
    return { revision, peers };
  }

  status(now = Date.now()): LibrarySyncView {
    return this.buildStatus(now);
  }
  private buildStatus(now: number, scan?: ReturnType<SharedLibrary["scan"]>): LibrarySyncView {
    const peers = this.links.enabled() ? this.links.peers() : [];
    const taskModelSync = this.modelStatus(now);
    const peerIds = new Set(peers.map(p => p.id));
    for (const trackedId of this.peerState.keys()) {
      if (!peerIds.has(trackedId)) this.peerState.delete(trackedId);
    }
    if (!peers.length) {
      return { state: "synced", kinds: emptyKinds("synced"), syncing: false, peers: [], taskModelSync };
    }
    const snapshot = scan ?? this.scan();
    const { localErrors } = snapshot;
    const localMap = this.statusRevisions(snapshot);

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
            if (localErrors[kind] || editedIds.length > 0) {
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
            if (localErrors[kind] || diffIds.length > 0 || track.errors[kind]) {
              pending[kind] = diffIds;
              kinds[kind] = "out_of_sync";
            } else {
              kinds[kind] = "offline";
            }
          }
        }
        const error = Object.values(localErrors).find(Boolean)
          ?? (track ? Object.values(track.errors).find(Boolean) ?? track.fetchError : undefined);
        return {
          id: peer.id,
          name: peer.name,
          state: worstLibrarySyncState(Object.values(kinds)),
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
        for (const kind of sharedLibraryKinds) kinds[kind] = localErrors[kind] ? "out_of_sync" : "syncing";
        const error = Object.values(localErrors).find(Boolean);
        return {
          id: peer.id,
          name: peer.name,
          state: worstLibrarySyncState(Object.values(kinds)),
          kinds,
          pending,
          ...(error && { error }),
        };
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
        if (localErrors[kind] || track.errors[kind]) {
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
      const error = Object.values(localErrors).find(Boolean) ?? Object.values(track.errors).find(Boolean);
      return {
        id: peer.id,
        name: peer.name,
        state: worstLibrarySyncState(Object.values(kinds)),
        kinds,
        pending,
        lastSyncedAt: new Date(track.verifiedAt).toISOString(),
        ...(error && { error }),
      };
    });

    const aggKinds = emptyKinds("synced");
    for (const kind of sharedLibraryKinds) {
      aggKinds[kind] = worstLibrarySyncState(peerViews.map(p => p.kinds[kind]));
    }
    const aggState = worstLibrarySyncState(Object.values(aggKinds));
    return {
      state: aggState,
      kinds: aggKinds,
      syncing: aggState === "syncing" || peerViews.some(p => p.state === "syncing") || !!taskModelSync?.peers.some(p => p.state === "syncing"),
      taskModelSync,
      peers: peerViews,
    };
  }
  private readLocals(): LocalRead {
    // Read before the tables, so a write in between is found by the next check.
    const {revision} = this.ctx.db.prepare("SELECT revision FROM linked_library").get() as {revision:string};
    const known = this.lastRead?.revision === revision ? this.lastRead : undefined;
    const items: Local[] = known ? [...known.items] : [];
    const stockSkills = known?.stockSkills ?? new Map<string, () => string[]>();
    const errors: Partial<Record<Kind, string>> = {};
    const add = (kind: Kind, item: Item) => items.push({ kind, id: item.id, fingerprint: fingerprintOf(item),
      ...(kind === "style" && { format: wholeIn(item as StyleGuideRecord, 1) }) });
    const collect = (kind: Kind, load: () => void) => {
      try {
        load();
      } catch (err) {
        const message = err instanceof Error ? err.message : `Couldn’t read local ${kind} library.`;
        errors[kind] = message;
        if (!this.ctx.shutdown.aborted && this.loggedLocalErrors[kind] !== message) {
          this.loggedLocalErrors[kind] = message;
          this.ctx.log(`[devices] Couldn’t read local ${kind}s for sync: ${message}`);
        }
      }
    };
    if (!known) {
      collect("skill", () => {
        for (const item of this.ctx.repos.skills.select("1=1")) {
          if (!outOfBoxSkill(item)) {
            add("skill", item);
            continue;
          }
          // Only hash previously shared skills, once per library change.
          let hashes: string[] | undefined;
          stockSkills.set(itemKey("skill", item.id), () => hashes ??= [
            fingerprintOf({...item,source:undefined}),
            fingerprintOf({...item,source:undefined,bundledName:undefined}),
          ]);
        }
      });
      collect("style", () => {
        for (const item of listStyleGuides(this.ctx)) add("style", item);
      });
      // One that couldn’t be read is tried again at the next check.
      this.lastRead = errors.skill || errors.style ? undefined : { items: [...items], stockSkills, revision };
    }
    collect("lut", () => {
      for (const item of readLuts(this.ctx)) add("lut", item);
    });
    collect("transition", () => {
      for (const item of readTransitionPacks(this.ctx)) add("transition", item);
    });
    for (const kind of sharedLibraryKinds) {
      if (!errors[kind]) delete this.loggedLocalErrors[kind];
    }
    return { items, stockSkills, errors };
  }
  private record(r:Revision & Pick<Saved,"asked">, item?:Item) {
    this.save({...r,fingerprint:item ? fingerprintOf(item) : String(r.over ?? "")});
  }
  private save(r:Saved) {
    this.ctx.db.prepare("INSERT OR REPLACE INTO linked_assets VALUES(?,?,?,?,?,?)").run(r.kind,r.id,r.time,r.origin,Number(r.deleted),r.fingerprint);
    if (r.kind === "style" && !r.deleted) this.note(r);
  }
  /** Beside linked_assets, which a Scarlet from before this writes by column order. */
  private note(r:Saved) {
    this.ctx.db.prepare("INSERT OR REPLACE INTO linked_style_formats VALUES(?,?,?,?,?)").run(r.id,r.time,r.origin,formatOf(r),Number(r.asked ?? false));
  }
  private scan() {
    const saved = new Map<string,Saved>((this.ctx.db.prepare("SELECT * FROM linked_assets").all() as Saved[])
      .map(r => [itemKey(r.kind,r.id),{...r,deleted:!!r.deleted,over:r.deleted && r.fingerprint ? Number(r.fingerprint) : undefined}]));
    const { items: locals, stockSkills: stock, errors: localErrors } = this.readLocals();
    const formats = new Map((this.ctx.db.prepare("SELECT * FROM linked_style_formats").all() as {id:string;time:number;origin:string;format:number;asked:number}[]).map(f => [f.id,f]));
    const writes: Array<() => void> = [];
    const edited: string[] = [];
    for (const {kind,id,format:least=1} of locals) if (kind === "style") {
      const r = saved.get(itemKey(kind,id)), f = formats.get(id);
      if (!r || r.deleted) continue;
      const known = f && f.time === r.time && f.origin === r.origin;
      r.format = known ? f.format : least;
      r.asked = !!known && !!f.asked;
      // An earlier Scarlet saved it without one. Noted the first time it's seen, before anything is taken off it here.
      if (!known) writes.push(() => this.note(r));
    }
    let time = Date.now();
    const maxAllowed = time + MAX_FUTURE_SKEW_MS;
    for (const r of saved.values()) if (r.time <= maxAllowed) time = Math.max(time,r.time);
    const current = new Set<string>();
    for (const {kind,id,fingerprint,format:least=1} of locals) {
      const k = itemKey(kind,id), old = saved.get(k);
      current.add(k);
      if (old?.fingerprint === fingerprint && !old.deleted) continue;
      const r = {kind,id,time:++time,origin:this.links.id,deleted:false,fingerprint,
        // An edit to a copy that was cut down leaves it cut down, until another computer fills it in. One that was filled in here is whole.
        ...(kind === "style" && {format:old && !old.deleted ? Math.max(Math.ceil(formatOf(old)),least) : STYLE_FORMAT})};
      writes.push(() => this.save(r)); saved.set(k,r);
      if (this.initializedScan && !this.applying) edited.push(k);
    }
    // A shared skill set back to the text Scarlet ships is a stock skill here again. That isn't a delete elsewhere.
    // Never mark a kind's saved items deleted when that kind couldn't be read locally.
    for (const [k,r] of saved) if (!r.deleted && !localErrors[r.kind] && !current.has(k) && !stock.has(k)) {
      const gone = {...r,over:r.time,time:++time,origin:this.links.id,deleted:true,fingerprint:""};
      writes.push(() => this.record(gone)); saved.set(k,gone);
      if (this.initializedScan && !this.applying) edited.push(k);
    }
    // Batch writes after reading and diffing so steady-state scans take no write lock and changes commit once.
    if (writes.length > 0) this.ctx.db.savepoint(() => { for (const write of writes) write(); });
    for (const k of edited) this.localEditsSinceStart.add(k);
    this.initializedScan = true;
    // Seeding an identical custom copy changes only its provenance. A later release
    // may change its contents, so never acknowledge a revision on the ID alone.
    const acknowledged = new Set<string>();
    for (const [key,hashes] of stock) {
      const previous = saved.get(key);
      if (!previous || previous.deleted || localErrors.skill) continue;
      if (hashes().includes(previous.fingerprint)) acknowledged.add(key);
    }
    return {saved,current,acknowledged,localErrors};
  }
  private statusRevisions({saved,current,acknowledged,localErrors}: ReturnType<SharedLibrary["scan"]>) {
    const map = new Map<string, StatusRevision>();
    for (const [key,r] of saved) {
      if (r.deleted || current.has(key) || localErrors[r.kind]) map.set(key,r);
      else if (acknowledged.has(key)) map.set(key,{...r,bundled:true});
    }
    return map;
  }
  sync(): Promise<void> {
    // A request made after the current index was taken must wait for a fresh one.
    // Share that follow-up between callers without running two pulls in parallel.
    if (this.running) return this.queued ??= this.running.then(() => {
      this.queued = undefined;
      return this.sync();
    });
    this.running = this.pull().catch(err => {
      if (!this.ctx.shutdown.aborted) this.ctx.log("[devices] Library sync will retry: " + (err as Error).message);
    }).finally(() => { this.running = undefined; });
    return this.running;
  }
  private async pull() {
    if (!this.links.enabled()) return;
    let lastScan: ReturnType<SharedLibrary["scan"]> | undefined;
    for (const peer of this.links.peers().filter(p => p.online)) {
      if (this.ctx.shutdown.aborted) return;
      lastScan = await this.pullPeer(peer.id, true);
    }
    this.publishIfChanged(lastScan);
  }
  private async pullPeer(peerId: string, recheckMissing: boolean): Promise<ReturnType<SharedLibrary["scan"]> | undefined> {
    const track = this.trackFor(peerId);
    let revisions:Revision[];
    try {
      const sameAccount = this.links.sameAccount(peerId);
      const checkedEdit = this.modelEdit;
      const reply = await readReply(await this.links.request(peerId, "/library/index", {
        signal: AbortSignal.any([this.ctx.shutdown, AbortSignal.timeout(7000)]),
        headers: sameAccount ? { accept: MODEL_INDEX } : undefined,
      }, { skipOfflineMark: true }));
      if (this.ctx.shutdown.aborted || !this.links.enabled()) return;
      const index = Array.isArray(reply) ? { revisions: reply } : z.object({ revisions: z.unknown(), models: z.unknown(), bundledSkills: z.array(Revision).max(MAX_REVISIONS).optional() }).parse(reply);
      revisions = z.array(Revision).max(MAX_REVISIONS).parse(index.revisions);
      if (sameAccount && this.links.sameAccount(peerId)) {
        // A newer or malformed preference must never block an unrelated skill or style.
        try {
          track.models = "models" in index
            ? { revision: this.models.accept(index.models, Date.now() + MAX_FUTURE_SKEW_MS), checkedEdit }
            : "unsupported";
        } catch {
          track.models = "error";
          this.ctx.log("[devices] Couldn’t sync task models. Will retry.");
        }
      }
      track.fetchError = undefined;
      track.verifiedAt = Date.now();
      track.revisions = new Map(revisions.map(r => [itemKey(r.kind, r.id), r]));
      // Only for comparison. Never pull, delete or replace anything from these acknowledgments.
      if ("bundledSkills" in index) for (const r of index.bundledSkills ?? []) {
        const key = itemKey(r.kind,r.id);
        if (r.kind === "skill" && !r.deleted && !track.revisions.has(key)) track.revisions.set(key,{...r,bundled:true});
      }
    } catch (e) {
      track.fetchError = e instanceof Error ? e.message : "Couldn’t check shared library.";
      this.publishIfChanged();
      return;
    }
    if (this.unchecked) this.restoreNames();
    const initial = this.scan();
    const { saved, localErrors } = initial;
    const deleted = new Map(revisions.filter(r => r.deleted && r.kind === "skill").map(r => [r.id,r]));
    const failedKinds = new Set<Kind>();
    let attempted = false;
    // The style that is the default here comes first: another one taken in as the default clears that here by itself, and
    // what an earlier Scarlet left out of this one would then look taken off there.
    const givesUp = revisions.filter(r => r.kind === "style" && !r.deleted && !localErrors.style && wanted(r,saved.get(itemKey(r.kind,r.id)),peerId)
      && this.ctx.repos.styleGuides.get(r.id)?.isDefault);
    // Skills are deleted last: one that took another's place brings along what used it.
    for (const r of [...givesUp,...revisions.filter(r => !deleted.has(r.id) && !givesUp.includes(r)),...deleted.values()]) {
      if (r.time > Date.now() + MAX_FUTURE_SKEW_MS) continue;
      if (localErrors[r.kind]) continue;
      const k = itemKey(r.kind,r.id);
      if (!wanted(r,saved.get(k),peerId)) continue;
      attempted = true;
      try {
        await this.apply(peerId,r,k,deleted);
      } catch(e) {
        // A peer can merge or delete an item after listing it. Check its new index
        // once, preserving a real error if the peer still advertises a missing item.
        if (recheckMissing && e instanceof HttpError && e.status === 404 && !this.ctx.shutdown.aborted) {
          return this.pullPeer(peerId, false);
        }
        failedKinds.add(r.kind);
        track.errors[r.kind] = e instanceof Error ? e.message : "Couldn’t sync item.";
        if (!this.ctx.shutdown.aborted) this.ctx.log("[devices] Couldn’t sync " + r.kind + ": " + (e as Error).message);
      }
    }
    for (const kind of sharedLibraryKinds) {
      if (!localErrors[kind] && !failedKinds.has(kind)) delete track.errors[kind];
    }
    const after = attempted ? this.scan() : initial;
    const localMap = this.statusRevisions(after);
    const now = Date.now();
    for (const key of new Set([...localMap.keys(), ...track.revisions.keys()])) {
      if (revisionsMatch(localMap.get(key), track.revisions.get(key))) {
        track.aheadSince.delete(key);
      } else if (!track.aheadSince.has(key)) {
        track.aheadSince.set(key, now);
      }
    }
    return after;
  }
  private item(kind:Kind,id:string):Item | null | undefined {
    if (kind === "skill") return this.ctx.repos.skills.get(id);
    if (kind === "style") return this.ctx.repos.styleGuides.get(id);
    return (kind === "lut" ? readLuts(this.ctx) : readTransitionPacks(this.ctx)).find(asset => asset.id === id);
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
  async receive(path:string,req:Request,sameAccount = false): Promise<Response> {
    if (path === "/library/poke" && req.method === "POST") {
      await this.sync();
      return new Response(null, { status: 204 });
    }
    if (req.method !== "GET") throw notFound("Shared asset");
    const {saved,current,acknowledged,localErrors} = this.scan();
    if (path === "/library/index") {
      const revisions = [...saved].filter(([k,r]) => !localErrors[r.kind] && (r.deleted || current.has(k)))
        .map(([, { fingerprint, asked, ...r }]) => r);
      if (!sameAccount || req.headers.get("accept") !== MODEL_INDEX) return Response.json(revisions);
      const bundledSkills = [...saved].filter(([key]) => acknowledged.has(key))
        .map(([, { fingerprint, ...r }]) => r);
      return Response.json({ revisions, bundledSkills, models: this.models.snapshot() });
    }
    const [, , rawKind, rawId, part] = path.split("/");
    const kind = Kind.parse(rawKind), id = Id.parse(rawId), key = itemKey(kind,id);
    if (localErrors[kind]) throw conflict("library_unreadable", localErrors[kind]!);
    const item = current.has(key) ? this.item(kind,id) : undefined, rev = saved.get(key);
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
    for (const local of [mine, other]) if (local) checkPinnedText(this.ctx, local, placed.content);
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
    const {saved, localErrors} = this.scan();
    if (localErrors.skill) return;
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
    const current = () => wanted(revision,this.scan().saved.get(key),peer);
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
        if (kind === "lut" && readLuts(this.ctx).some(l=>l.id===id)) await deleteLut(this.ctx,id);
        if (kind === "transition" && readTransitionPacks(this.ctx).some(l=>l.id===id)) await deleteTransitionPack(this.ctx,id);
        this.record(revision);
      } finally { this.applying = false; }
      return;
    }
    const url = "/library/" + key;
    const descriptor = Descriptor.parse(await readReply(await this.links.request(peer, url, {
      signal: AbortSignal.any([this.ctx.shutdown, AbortSignal.timeout(30_000)]),
    }, { skipOfflineMark: true }), MAX_DESCRIPTOR_BYTES));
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
        const res = await this.links.request(peer, url + "/" + i, { signal: this.ctx.shutdown }, { skipOfflineMark: true });
        if (!res.ok) {
          await res.body?.cancel();
          throw new Error("An asset file is unavailable.");
        }
        await receiveFile(tmp,f,res.body,this.ctx.shutdown);
      }
      if (!current()) return;
      this.applying = true;
      try {
        if (kind === "skill") {
          this.placeSkill(Skill.parse(item),descriptor.versions,revision,deleted);
          this.unchecked = true;
        } else if (kind === "style") {
          const {saved} = this.scan(), had = saved.get(key), mine = this.ctx.repos.styleGuides.get(id), asked = peer === revision.origin;
          let guide = StyleGuideRecord.parse(item), kept = {...revision,format:revision.format === undefined ? wholeIn(guide,1) : formatOf(revision),asked};
          const from = kept.format, lacks = (format:number) => from < format || !Number.isInteger(from);
          const look = !!mine && hasNewerLook(mine) && lacks(2), shots = !guide.shots?.length && lacks(3) ? mine?.shots ?? [] : [];
          if (mine && (look || shots.length)) {
            // It doesn't say that it can hold a look's, but had them taken off: nothing else changed, or this computer has them
            // from it. Taken off with another change, on a style last changed elsewhere or heard of first through another
            // computer, they come back until it is updated. Every Scarlet that can hold saved shots says so.
            const again = had?.time === revision.time && had.origin === revision.origin, known = formatOf(had);
            const takenOff = look && (!again && onlyWithout(guide,mine) || asked && had?.origin === peer && known >= 2 && Number.isInteger(known));
            const whole = look && !takenOff ? keepNewerLook(guide,mine) : {...guide};
            if (shots.length) {
              // Their pictures come along: there one is a file like any other, which the editor may have taken out.
              const pictured = new Set(shots.map(s => s.pictureAssetId)), folder = join(this.ctx.paths.styleGuideDir(id),"assets");
              whole.shots = shots; whole.assets = [...whole.assets];
              for (const a of mine.assets) if (pictured.has(a.id) && !whole.assets.some(b => b.id === a.id)) {
                await cp(join(folder,a.id),join(tmp,"assets",a.id),{recursive:true}).then(() => whole.assets.push(a),() => undefined);
              }
            }
            const format = look || from >= 2 ? wholeIn(whole,2) : from;
            // The filled-in copy comes right after the change it was made from, so every computer takes it, and a later
            // change still wins. One that was passed on stays under the change itself, which its own computer may still have whole.
            if (!sameJson(whole,guide)) {
              guide = whole;
              kept = asked ? {...kept,time:revision.time + 1,origin:this.links.id,format} : {...kept,format:Math.max(from,passedOn(format))};
            } else if (takenOff) kept.format = asked ? format : Math.max(from,passedOn(format));
          }
          if (findDuplicateStyleGuide(this.ctx,guide.name,id)) guide.name += "-" + id.slice(-6).toLowerCase();
          const defaults = listStyleGuides(this.ctx).filter(g => g.isDefault && g.id !== id);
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
              this.ctx.repos.styleGuides.put(guide); this.record(kept,guide);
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

