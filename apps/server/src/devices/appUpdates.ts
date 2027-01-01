import { randomUUID } from "node:crypto";
import { buildPercent, type AppUpdateState, type ComputerUpdate } from "@scarlet/shared";
import { z } from "zod/v3";
import { conflict } from "../errors.js";
import type { DeviceLinks } from "./links.js";

/** The desktop app reports every few seconds; an answer older than this is from an app that has gone. */
const FRESH_MS = 20_000;
/** How long a restart asked from here counts as under way before it reads as not having happened. */
const RESTART_MS = 4 * 60_000;
const ASK_TIMEOUT_MS = 10_000;
// Keep an online computer's last reported status across up to two transient passive-poll failures so a brief
// connection delay doesn't hide the update icon. Never persisted across restarts or reused for restart/check.
const PEER_GRACE_MS = 3 * 60_000;
const PEER_GRACE_MISSES = 2;
// Allow a reporting interval on either side of the desktop's 40-second check.
const CHECK_TIMEOUT_MS = 60_000;
const CHECK_RESULT_MS = 5 * 60_000;

const Version = z.string().min(1).max(64);
const CheckResult = z.enum(["current", "available", "failed", "unsupported"]);
const UpdateState = z.object({
  version: Version,
  appVersion: Version.optional(),
  ready: Version.optional(),
  release: z.boolean(),
  blocked: z.string().max(300).optional(),
  error: z.string().max(500).optional(),
});
export const AppUpdateReport = UpdateState.extend({
  building: z.object({
    revision: Version, done: z.number().finite().nonnegative(), step: z.number().finite().nonnegative(),
    stepStarted: z.number().finite().nonnegative(), stepSeconds: z.number().finite().nonnegative(),
  }).optional(),
  checked: z.object({ id: z.string().uuid(), result: CheckResult }).optional(),
});
const PeerUpdate = UpdateState.extend({
  check: z.union([z.literal("checking"), CheckResult]).optional(),
  preparingPercent: z.number().int().min(0).max(99).optional(),
});
export const RestartAsk = z.object({ ready: Version });
type Offer = { id: string; ready: string; release: boolean };
type Installed = Pick<AppUpdateState, "version" | "appVersion" | "release">;
type RequestRecord = { ready: string; release: boolean; at: number; error?: string };

/**
 * The computer opened on the update asked for, or has since moved on from it: it runs or has ready another version.
 * Until then a restart asked from here stays under way, or its failure stays shown. An update being prepared there
 * hides the one asked for without replacing it yet.
 */
function movedOn(update: AppUpdateState, asked: RequestRecord) {
  if (update.version === asked.ready) return true;
  if (update.ready) return update.ready !== asked.ready;
  return update.preparingPercent == null;
}

/**
 * Updating the editor's other computers from this one, as T3 Code does. Each computer's desktop app keeps its own
 * engine told how its update stands (`PUT /devices/app-update`), and hears back of a restart another of the editor's
 * computers asked for. This computer asks the others what they have ready (`GET /app-update` over the link) and asks
 * them to restart into it (`POST /app-update/restart`); each one installs its own verified update and opens again by
 * itself, where an edit it was working on picks up as after any restart.
 */
export class AppUpdates {
  // Keep reporting while the desktop checks. A late answer must never finish a newer check.
  private check?: { id: string; at: number; sent: boolean; result?: z.infer<typeof CheckResult> };
  private state?: { update: AppUpdateState; at: number };
  /** A restart another computer asked for, until the desktop app hears of it. */
  private pending?: { ready: string; expiresAt: number };
  private lastPeer = new Map<string, { update: AppUpdateState; at: number; misses: number }>();

  constructor(private readonly links: DeviceLinks) {}

  /** Each report can deliver one restart or manual check requested by a linked computer. */
  report({ checked, building, ...reported }: z.infer<typeof AppUpdateReport>) {
    const update: AppUpdateState = reported;
    // What the app can install now. A restart already accepted for it still goes while a newer one is prepared.
    const installable = update.ready;
    // Use this computer's clock and the same estimate as its window. Only the percentage crosses the link.
    if (building && building.revision !== update.ready) {
      update.preparingPercent = buildPercent(building, Date.now());
      // As in the local window, don't offer a previous version while a newer one is being prepared.
      delete update.ready;
    }
    if (this.current()?.version !== update.version) this.check = undefined;
    this.state = { update, at: Date.now() };
    if (this.check && checked?.id === this.check.id) this.check.result = checked.result;
    const pending = this.pending;
    this.pending = undefined;
    if (pending && pending.ready === installable && !update.blocked && Date.now() < pending.expiresAt) {
      delete update.error;
      return { restart: pending.ready, expiresAt: pending.expiresAt };
    }
    if (this.check && !this.check.sent && Date.now() - this.check.at < FRESH_MS) {
      this.check.sent = true;
      return { restart: null, check: this.check.id };
    }
    return { restart: null };
  }

  /** How this computer's update stands, while its desktop app keeps saying so. */
  current(): AppUpdateState | null {
    if (!this.state || Date.now() - this.state.at >= FRESH_MS) return null;
    const { update } = this.state;
    if (!this.check) return update;
    const age = Date.now() - this.check.at;
    if (age >= CHECK_RESULT_MS) return update;
    return { ...update, check: this.check.result ?? (age >= CHECK_TIMEOUT_MS ? "failed" : "checking") };
  }

  /** A manual check never requests a restart. Concurrent callers share the same check. */
  askCheck() {
    const update = this.current();
    if (!update || update.check === "checking") return update;
    this.check = { id: randomUUID(), at: Date.now(), sent: false };
    return this.current();
  }

  /** Another of the editor's computers asks this one to restart into the update it has ready. */
  ask(ready: string) {
    const update = this.current();
    if (!update?.ready || update.ready !== ready) throw conflict("update_gone", "That update is no longer ready there.");
    if (update.blocked) throw conflict("update_blocked", update.blocked);
    this.pending = { ready, expiresAt: Date.now() + FRESH_MS };
    // The previous attempt's failure no longer describes this attempt. `current()` may be a copy, so clear what's kept.
    delete this.state?.update.error;
    return { accepted: true };
  }

  /** Ask the other computers (these, or every one that can) to restart into what they have ready. */
  async restart(ids?: string[], offers: Offer[] = []) {
    const found = await this.others(false, { fresh: true });
    const targets = new Set(ids ?? found.filter(item => item.ready && !item.blocked && !item.restarting).map(item => item.id));
    const peers = this.links.peers();
    const failures: { id: string; name: string; error: string }[] = [];
    await Promise.all([...targets].map(async id => {
      const item = found.find(item => item.id === id);
      const name = peers.find(peer => peer.id === id)?.name ?? "A selected computer";
      const offer = offers.find(offer => offer.id === id);
      if (item?.restarting) return;
      const fail = (error: string) => {
        failures.push({ id, name, error });
        const previous = offer ?? item;
        if (previous?.ready) this.remember({ id, ready: previous.ready, release: previous.release }, error);
      };
      if (!item?.ready || item.blocked || (offer && offer.ready !== item.ready)) {
        fail(item?.blocked ?? "Couldn’t confirm the selected update on that computer.");
        return;
      }
      try {
        const response = await this.links.request(item.id, "/app-update/restart", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ready: item.ready }),
          signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
        }, { skipOfflineMark: true });
        if (!response.ok) {
          const reply = await response.json().catch(() => null) as { error?: { message?: string } } | null;
          throw new Error(reply?.error?.message || `${item.name} couldn’t start the update.`);
        }
        // This computer may itself restart immediately after sending the requests.
        this.remember({ id, ready: item.ready, release: item.release });
        this.links.ctx.log(`[devices] asked ${item.name} to restart into ${item.ready}`);
      } catch (err) {
        const error = err instanceof Error && err.name !== "TimeoutError" && err.name !== "AbortError" ? err.message : "Didn’t answer.";
        fail(error);
      }
    }));
    const computers = await this.others(false, { fresh: true });
    for (const item of computers) {
      if (targets.has(item.id) && item.error && !failures.some(failure => failure.id === item.id)) {
        failures.push({ id: item.id, name: item.name, error: item.error });
      }
    }
    return { computers, failures };
  }

  private remember(offer: Offer, error?: string) {
    const record: RequestRecord = { ready: offer.ready, release: offer.release, at: Date.now(), error };
    this.links.ctx.db.prepare("UPDATE device_peers SET update_request=? WHERE id=? AND removed=0").run(JSON.stringify(record), offer.id);
  }

  /** The editor's own computers, never an approved one with another owner. Keeps the last known version through a restart or a lost link, never a cached offer to install. */
  async others(check = false, { fresh = check }: { fresh?: boolean } = {}): Promise<ComputerUpdate[]> {
    return Promise.all(this.links.peers().filter(peer => this.links.sameAccount(peer.id)).map(async (peer): Promise<ComputerUpdate> => {
      let update: AppUpdateState | null = null;
      if (!peer.online) {
        this.lastPeer.delete(peer.id);
      } else {
        const reply = await this.peerUpdate(peer.id, check);
        const now = Date.now();
        if (reply.ok) {
          update = reply.update;
          if (update) this.lastPeer.set(peer.id, { update, at: now, misses: 0 });
          else this.lastPeer.delete(peer.id);
        } else {
          const cached = !fresh ? this.lastPeer.get(peer.id) : undefined;
          if (cached && now - cached.at < PEER_GRACE_MS && cached.misses < PEER_GRACE_MISSES) {
            cached.misses++;
            update = cached.update;
          } else {
            this.lastPeer.delete(peer.id);
          }
        }
      }
      const db = this.links.ctx.db;
      const row = db.prepare("SELECT installed_version, update_request FROM device_peers WHERE id=?").get(peer.id) as
        { installed_version: string | null; update_request: string | null } | undefined;
      let installed: Installed | undefined;
      if (update) {
        installed = { version: update.version, appVersion: update.appVersion, release: update.release };
        const value = JSON.stringify(installed);
        if (row?.installed_version !== value) {
          db.prepare("UPDATE device_peers SET installed_version=? WHERE id=? AND removed=0").run(value, peer.id);
        }
      } else if (row?.installed_version) {
        installed = JSON.parse(row.installed_version) as Installed;
      }
      const identity: ComputerUpdate = {
        id: peer.id, name: peer.name, kind: peer.kind, release: false, ...installed,
        ...(update?.check && { check: update.check }),
        ...(update?.preparingPercent != null && { preparingPercent: update.preparingPercent }),
        unavailable: update ? undefined : peer.online ? "unreported" : peer.status === "reconnecting" ? "reconnecting" : "offline",
      };
      if (row?.update_request) {
        const asked = JSON.parse(row.update_request) as RequestRecord;
        const previous = { ...identity, ready: asked.ready, release: installed?.release ?? asked.release };
        if (update && movedOn(update, asked)) {
          this.links.ctx.db.prepare("UPDATE device_peers SET update_request=NULL WHERE id=? AND update_request=?").run(peer.id, row.update_request);
        } else if (!asked.error && !update?.error && Date.now() - asked.at < RESTART_MS) {
          return { ...previous, restarting: true };
        } else {
          const error = update?.error ?? asked.error ?? "Couldn’t confirm the restart. Check Scarlet on that computer.";
          if (error !== asked.error) this.remember({ ...asked, id: peer.id }, error);
          if (!update?.ready) return { ...previous, blocked: error, error };
          return { ...identity, ready: update.ready, release: update.release, blocked: update.blocked, error };
        }
      }
      if (!update?.ready) return identity;
      return { ...identity, ready: update.ready, release: update.release,
        ...(update.blocked && { blocked: update.blocked }), ...(update.error && { error: update.error }) };
    }));
  }

  private async peerUpdate(id: string, check: boolean): Promise<{ ok: true; update: AppUpdateState | null } | { ok: false }> {
    try {
      const response = await this.links.request(id, check ? "/app-update/check" : "/app-update", {
        method: check ? "POST" : "GET", signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      }, { skipOfflineMark: true });
      if (!response.ok) {
        await response.body?.cancel();
        // Older peers can still report their version and any verified update.
        if (!check || ![403, 404, 405].includes(response.status)) return { ok: false };
        const previous = await this.peerUpdate(id, false);
        return previous.ok && previous.update ? { ok: true, update: { ...previous.update, check: "unsupported" } } : previous;
      }
      const parsed = PeerUpdate.nullable().safeParse(((await response.json()) as { update?: unknown }).update ?? null);
      return parsed.success ? { ok: true, update: parsed.data } : { ok: false };
    } catch {
      return { ok: false };
    }
  }
}
