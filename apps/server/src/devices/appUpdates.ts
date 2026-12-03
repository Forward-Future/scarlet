import type { AppUpdateState, ComputerUpdate } from "@scarlet/shared";
import { z } from "zod/v3";
import { conflict } from "../errors.js";
import type { DeviceLinks } from "./links.js";

/** The desktop app reports every few seconds; an answer older than this is from an app that has gone. */
const FRESH_MS = 20_000;
/** How long a restart asked from here counts as under way before it reads as not having happened. */
const RESTART_MS = 4 * 60_000;
const ASK_TIMEOUT_MS = 5_000;

const Version = z.string().min(1).max(64);
export const AppUpdateReport = z.object({
  version: Version,
  ready: Version.optional(),
  release: z.boolean(),
  blocked: z.string().max(300).optional(),
  error: z.string().max(500).optional(),
});
export const RestartAsk = z.object({ ready: Version });

/** A computer as found, with the version it runs, so a restart asked of it can tell when it came back on another. */
type Found = { item: ComputerUpdate; version?: string };

/**
 * Updating the editor's other computers from this one, as T3 Code does. Each computer's desktop app keeps its own
 * engine told how its update stands (`PUT /devices/app-update`), and hears back of a restart another of the editor's
 * computers asked for. This computer asks the others what they have ready (`GET /app-update` over the link) and asks
 * them to restart into it (`POST /app-update/restart`); each one installs its own verified update and opens again by
 * itself, where an edit it was working on picks up as after any restart.
 */
export class AppUpdates {
  private state?: { update: AppUpdateState; at: number };
  /** A restart another computer asked for, until the desktop app hears of it. */
  private pending?: string;
  /** Restarts this computer asked of the others, by computer: what to, from which version, and when. */
  private asked = new Map<string, { item: ComputerUpdate; from: string; at: number }>();

  constructor(private readonly links: DeviceLinks) {}

  /** The desktop app's report. The answer is a restart another computer asked for, given once. */
  report(update: AppUpdateState) {
    this.state = { update, at: Date.now() };
    const restart = this.pending !== undefined && this.pending === update.ready ? this.pending : null;
    this.pending = undefined;
    return { restart };
  }

  /** How this computer's update stands, while its desktop app keeps saying so. */
  current(): AppUpdateState | null {
    return this.state && Date.now() - this.state.at < FRESH_MS ? this.state.update : null;
  }

  /** Another of the editor's computers asks this one to restart into the update it has ready. */
  ask(ready: string) {
    const update = this.current();
    if (!update?.ready || update.ready !== ready) throw conflict("update_gone", "That update is no longer ready there.");
    if (update.blocked) throw conflict("update_blocked", update.blocked);
    this.pending = ready;
    return { accepted: true };
  }

  /**
   * The editor's other computers that have an update ready, or are restarting into one asked from here. An older
   * Scarlet that can't say, an offline computer and one that is up to date aren't listed.
   */
  async others(): Promise<ComputerUpdate[]> {
    return (await this.scan()).map(found => found.item);
  }

  /** Ask the other computers (these, or every one that can) to restart into what they have ready. */
  async restart(ids?: string[]): Promise<ComputerUpdate[]> {
    const asking = (await this.scan()).filter(({ item }) => !item.restarting && !item.blocked && (!ids || ids.includes(item.id)));
    const failed = new Map<string, string>();
    await Promise.all(asking.map(async ({ item, version }) => {
      try {
        const response = await this.links.request(item.id, "/app-update/restart", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ready: item.ready }),
          signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
        }, { skipOfflineMark: true });
        if (!response.ok) {
          const reply = await response.json().catch(() => null) as { error?: { message?: string } } | null;
          throw new Error(reply?.error?.message || `${item.name} couldn’t start the update.`);
        }
        const { error: _, ...asked } = item;
        this.asked.set(item.id, { item: asked, from: version ?? "", at: Date.now() });
        this.links.ctx.log(`[devices] asked ${item.name} to restart into ${item.ready}`);
      } catch (err) {
        failed.set(item.id, err instanceof Error && err.name !== "TimeoutError" && err.name !== "AbortError" ? err.message : `${item.name} didn’t answer.`);
      }
    }));
    return (await this.others()).map(item => failed.has(item.id) ? { ...item, error: failed.get(item.id) } : item);
  }

  private async scan(): Promise<Found[]> {
    const found = await Promise.all(this.links.peers().map(async (peer): Promise<Found | null> => {
      const identity = { id: peer.id, name: peer.name, ...(peer.kind && { kind: peer.kind }) };
      const update = peer.online ? await this.peerUpdate(peer.id) : null;
      const asked = this.asked.get(peer.id);
      if (asked) {
        // Back on another version, no longer holding that update, or saying why it didn't install: the restart asked
        // from here is over. (A build from source keeps its version number from build to build.)
        if ((update && (update.version !== asked.from || update.ready !== asked.item.ready)) || update?.error) this.asked.delete(peer.id);
        else if (Date.now() - asked.at < RESTART_MS) return { item: { ...identity, ready: asked.item.ready, release: asked.item.release, restarting: true } };
        else {
          this.asked.delete(peer.id);
          if (update?.ready) return { version: update.version, item: { ...identity, ready: update.ready, release: update.release,
            error: `${peer.name} didn’t restart. Open Scarlet there to update it.` } };
        }
      }
      if (!update?.ready) return null;
      return { version: update.version, item: { ...identity, ready: update.ready, release: update.release,
        ...(update.blocked && { blocked: update.blocked }), ...(update.error && { error: update.error }) } };
    }));
    return found.filter((item): item is Found => item !== null);
  }

  private async peerUpdate(id: string): Promise<AppUpdateState | null> {
    try {
      const response = await this.links.request(id, "/app-update", { signal: AbortSignal.timeout(ASK_TIMEOUT_MS) }, { skipOfflineMark: true });
      if (!response.ok) return null;
      const parsed = AppUpdateReport.nullable().safeParse(((await response.json()) as { update?: unknown }).update ?? null);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}
