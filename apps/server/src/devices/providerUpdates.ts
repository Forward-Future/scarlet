import { randomUUID } from "node:crypto";
import {
  harnessOf,
  isVersionAtLeast,
  UPDATABLE_PROVIDERS,
  type AgentId,
  type ComputerProviderUpdates,
  type ProviderUpdateStartResult,
  type ProviderUpdateState,
  type UpdatableProvider,
} from "@scarlet/shared";
import { z } from "zod/v3";
import { conflict } from "../errors.js";
import type { DeviceLinks } from "./links.js";

/** The desktop app reports every 5 s alongside `AppUpdates`; older reports are treated as gone. */
const FRESH_MS = 20_000;
const ASK_TIMEOUT_MS = 10_000;
/** How long a requested provider update waits for the local desktop app to acknowledge it. */
const PICKUP_TIMEOUT_MS = 25_000;
/** Keep the last live status across up to two transient passive-poll misses. Never reused for `fresh` or `start`. */
const PEER_GRACE_MS = 3 * 60_000;
const PEER_GRACE_MISSES = 2;

const Version = z.string().min(1).max(64);
export const UpdatableProviderSchema = z.enum(UPDATABLE_PROVIDERS);
const ProviderUpdateOutcomeSchema = z.enum(["updated", "current", "not_installed", "failed"]);
const ProviderUpdateStateSchema = z.object({
  installed: z.boolean(),
  version: Version.optional(),
  latestVersion: Version.optional(),
  updatable: z.boolean(),
  updating: z.boolean().optional(),
  requestId: z.string().uuid().optional(),
  outcome: ProviderUpdateOutcomeSchema.optional(),
  error: z.string().max(500).optional(),
});
export const ProviderUpdateReport = z.object({
  claude: ProviderUpdateStateSchema.optional(),
  codex: ProviderUpdateStateSchema.optional(),
  gemini: ProviderUpdateStateSchema.optional(),
});
export const ProviderUpdateStartAsk = z.object({
  provider: UpdatableProviderSchema,
  requestId: z.string().uuid(),
  targetVersion: Version.optional(),
});
const PeerViewResponse = z.object({
  providers: ProviderUpdateReport.nullable().default(null),
  managedServer: z.boolean().optional(),
  installed: z.array(UpdatableProviderSchema).optional(),
});
const PeerStartResponse = z.object({
  accepted: z.boolean(),
  requestId: z.string().uuid().optional(),
  outcome: z.enum(["not_installed", "current", "unsupported", "failed"]).optional(),
  error: z.string().max(500).optional(),
});

type ProviderMap = Partial<Record<UpdatableProvider, ProviderUpdateState>>;
type PendingRequest = { id: string; targetVersion?: string; expiresAt: number };
type DueRequest = { id: string; provider: UpdatableProvider; targetVersion?: string };
type PeerFetch =
  | { ok: true; providers: ProviderMap | null; managedServer?: boolean; installed?: UpdatableProvider[] }
  | { ok: false; unsupported?: boolean };

const NOT_UPDATABLE_MSG = "Couldn’t update automatically. Update it the way it was installed there.";
const OLDER_SCARLET_MSG = "Update Scarlet there to update providers together.";
const SERVER_MSG = "Update Scarlet on that server to update providers together.";

/**
 * Coordinates Claude Code, Codex and Gemini CLI updates across the editor's own linked computers (same Tailscale
 * account only), including managed Scarlet Servers. Each desktop app or server supervisor reports its installed
 * providers and update progress inside `PUT /devices/app-update` using the local editor token, and receives update
 * requests from the editor's other computers in the reply.
 */
export class ProviderUpdates {
  private state?: { providers: ProviderMap; at: number };
  private pending = new Map<UpdatableProvider, PendingRequest>();
  private lastPeer = new Map<string, { providers: ProviderMap; at: number; misses: number }>();
  private checkRequested = false;

  constructor(private readonly links: DeviceLinks) {}

  /** Ask the local supervisor (e.g. Scarlet Server) to check for newer provider versions on its next report. */
  requestCheck(): void {
    this.checkRequested = true;
  }

  /** Consume and return whether a fresh provider version check was requested. */
  takeCheckRequest(): boolean {
    const requested = this.checkRequested;
    this.checkRequested = false;
    return requested;
  }

  /** Updatable providers currently executing a local or shared-model task on this computer. */
  busyProviders(): UpdatableProvider[] {
    const active = this.links.models.activeAgents();
    const rows = this.links.ctx.db.prepare("SELECT DISTINCT agent FROM tasks WHERE state IN ('claimed','running')").all() as { agent: string }[];
    for (const row of rows) active.add(harnessOf(row.agent as AgentId));
    return UPDATABLE_PROVIDERS.filter(p => active.has(p));
  }

  /** Record this computer's latest provider report and return every pending remote request awaiting acknowledgement. */
  report(providers: ProviderMap): DueRequest[] {
    const now = Date.now();
    this.state = { providers, at: now };
    const due: DueRequest[] = [];
    for (const [provider, req] of this.pending) {
      if (providers[provider]?.requestId === req.id || now >= req.expiresAt) {
        this.pending.delete(provider);
        continue;
      }
      due.push({ id: req.id, provider, ...(req.targetVersion && { targetVersion: req.targetVersion }) });
    }
    return due;
  }

  /** This computer's live provider update status while its desktop app keeps reporting. */
  current(): ProviderMap | null {
    const now = Date.now();
    if (!this.state || now - this.state.at >= FRESH_MS) return null;
    const merged: ProviderMap = {};
    for (const provider of UPDATABLE_PROVIDERS) {
      const entry = this.state.providers[provider];
      if (entry) merged[provider] = { ...entry };
    }
    for (const [provider, req] of this.pending) {
      if (now >= req.expiresAt) {
        this.pending.delete(provider);
        continue;
      }
      const existing = merged[provider];
      if (existing?.requestId === req.id) continue;
      merged[provider] = {
        installed: existing?.installed ?? true,
        ...(existing?.version && { version: existing.version }),
        updatable: existing?.updatable ?? true,
        updating: true,
        requestId: req.id,
      };
    }
    return merged;
  }

  /** Payload answered to a same-account peer calling `GET /provider-updates`. */
  peerView() {
    // Omit `managedServer` here so both current and older desktops read live `providers` from an updated server.
    // Older Scarlet Servers still return `{ providers: null, managedServer: true, installed }`, which `others()` marks unsupported.
    return { providers: this.current() };
  }

  /** Another same-account computer asks this desktop to update `provider`. */
  ask(provider: UpdatableProvider, requestId: string, targetVersion?: string) {
    const cur = this.current();
    if (!cur) throw conflict("desktop_unavailable", "Scarlet isn’t reporting provider status on that computer.");
    const existing = cur[provider];
    if (existing?.requestId === requestId) {
      return { accepted: true as const, requestId, state: existing };
    }
    if (existing?.updating && existing.requestId) {
      return { accepted: true as const, requestId: existing.requestId, state: existing };
    }
    if (existing?.updating) {
      throw conflict("already_updating", "Already updating on that computer.");
    }
    if (existing && !existing.installed) {
      return { accepted: false as const, outcome: "not_installed" as const };
    }
    if (existing && !existing.latestVersion && targetVersion && existing.version && isVersionAtLeast(existing.version, targetVersion)) {
      return { accepted: false as const, outcome: "current" as const };
    }
    if (existing && !existing.updatable) {
      return { accepted: false as const, outcome: "failed" as const, error: NOT_UPDATABLE_MSG };
    }
    this.pending.set(provider, { id: requestId, targetVersion, expiresAt: Date.now() + PICKUP_TIMEOUT_MS });
    return { accepted: true as const, requestId, state: this.current()?.[provider] };
  }

  /** Read live provider update state for every same-account linked computer. */
  async others({ fresh = false }: { fresh?: boolean } = {}): Promise<ComputerProviderUpdates[]> {
    const peers = this.links.peers().filter(peer => this.links.sameAccount(peer.id));
    return Promise.all(peers.map(async (peer): Promise<ComputerProviderUpdates> => {
      const base = { id: peer.id, name: peer.name, ...(peer.kind && { kind: peer.kind }) };
      if (!peer.online) {
        this.lastPeer.delete(peer.id);
        return { ...base, unavailable: peer.status === "reconnecting" ? "reconnecting" : "offline", providers: {} };
      }
      const reply = await this.fetchPeer(peer.id);
      const now = Date.now();
      if (reply.ok) {
        if (reply.providers) {
          this.lastPeer.set(peer.id, { providers: reply.providers, at: now, misses: 0 });
          const installed = UPDATABLE_PROVIDERS.filter(p => reply.providers?.[p]?.installed);
          this.rememberInstalled(peer.id, installed);
          return { ...base, providers: reply.providers };
        }
        if (reply.managedServer) {
          this.lastPeer.delete(peer.id);
          if (reply.installed !== undefined) this.rememberInstalled(peer.id, reply.installed);
          return { ...base, managedServer: true, unavailable: "unsupported", providers: {} };
        }
        this.lastPeer.delete(peer.id);
        return { ...base, unavailable: "unreported", providers: {} };
      }
      if (reply.unsupported) {
        this.lastPeer.delete(peer.id);
        return { ...base, unavailable: "unsupported", providers: {} };
      }
      const cached = !fresh ? this.lastPeer.get(peer.id) : undefined;
      if (cached && now - cached.at < PEER_GRACE_MS && cached.misses < PEER_GRACE_MISSES) {
        cached.misses++;
        return { ...base, providers: cached.providers };
      }
      this.lastPeer.delete(peer.id);
      return { ...base, unavailable: "unreported", providers: {} };
    }));
  }

  /** Ask every eligible same-account linked computer (or `ids`) to update `provider`. */
  async start(provider: UpdatableProvider, targetVersion?: string, ids?: string[]) {
    const found = await this.others({ fresh: true });
    const selected = ids ? found.filter(c => ids.includes(c.id)) : found;
    const results: ProviderUpdateStartResult[] = [];
    await Promise.all(selected.map(async computer => {
      const known = this.knownInstalled(computer.id);
      if (computer.managedServer) {
        if (known && !known.includes(provider)) return;
        results.push({ id: computer.id, name: computer.name, status: "unsupported", error: SERVER_MSG });
        return;
      }
      if (computer.unavailable === "offline" || computer.unavailable === "reconnecting") {
        if (known && !known.includes(provider)) return;
        results.push({ id: computer.id, name: computer.name, status: "offline", error: "Offline." });
        return;
      }
      if (computer.unavailable === "unsupported") {
        results.push({ id: computer.id, name: computer.name, status: "unsupported", error: OLDER_SCARLET_MSG });
        return;
      }
      if (computer.unavailable === "unreported") {
        results.push({ id: computer.id, name: computer.name, status: "failed", error: "Didn’t answer." });
        return;
      }
      const state = computer.providers[provider];
      if (!state?.installed) return;
      if (!state.latestVersion && targetVersion && state.version && isVersionAtLeast(state.version, targetVersion)) return;
      if (!state.updatable) {
        results.push({ id: computer.id, name: computer.name, status: "failed", error: NOT_UPDATABLE_MSG });
        return;
      }
      const requestId = randomUUID();
      try {
        const response = await this.links.request(computer.id, "/provider-updates/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider, requestId, ...(targetVersion && { targetVersion }) }),
          signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
        }, { skipOfflineMark: true });
        if ([403, 404, 405].includes(response.status)) {
          await response.body?.cancel();
          results.push({ id: computer.id, name: computer.name, status: "unsupported", error: OLDER_SCARLET_MSG });
          return;
        }
        if (!response.ok) {
          const reply = await response.json().catch(() => null) as { error?: { message?: string } } | null;
          throw new Error(reply?.error?.message || `${computer.name} couldn’t start the update.`);
        }
        const parsed = PeerStartResponse.safeParse(await response.json());
        if (!parsed.success) throw new Error(`${computer.name} returned an unexpected response.`);
        const body = parsed.data;
        if (body.accepted && body.requestId) {
          results.push({ id: computer.id, name: computer.name, status: "started", requestId: body.requestId });
          this.links.ctx.log(`[devices] asked ${computer.name} to update ${provider}`);
        } else if (body.outcome === "unsupported") {
          results.push({ id: computer.id, name: computer.name, status: "unsupported", error: body.error || SERVER_MSG });
        } else if (body.outcome === "failed") {
          results.push({ id: computer.id, name: computer.name, status: "failed", error: body.error || "Couldn’t start the update." });
        }
      } catch (err) {
        const error = err instanceof Error && err.name !== "TimeoutError" && err.name !== "AbortError" ? err.message : "Didn’t answer.";
        results.push({ id: computer.id, name: computer.name, status: "failed", error });
      }
    }));
    const computers = results.some(r => r.status === "started") ? await this.others({ fresh: true }) : found;
    return { computers, results };
  }

  private rememberInstalled(peerId: string, installed: UpdatableProvider[]) {
    const value = JSON.stringify([...installed].sort());
    const db = this.links.ctx.db;
    const row = db.prepare("SELECT installed_providers FROM device_peers WHERE id=?").get(peerId) as { installed_providers: string | null } | undefined;
    if (row && row.installed_providers !== value) {
      db.prepare("UPDATE device_peers SET installed_providers=? WHERE id=? AND removed=0").run(value, peerId);
    }
  }

  private knownInstalled(peerId: string): UpdatableProvider[] | null {
    const row = this.links.ctx.db.prepare("SELECT installed_providers FROM device_peers WHERE id=?").get(peerId) as
      { installed_providers: string | null } | undefined;
    if (!row?.installed_providers) return null;
    try {
      const parsed = z.array(UpdatableProviderSchema).safeParse(JSON.parse(row.installed_providers));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async fetchPeer(id: string): Promise<PeerFetch> {
    try {
      const response = await this.links.request(id, "/provider-updates", {
        method: "GET",
        signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      }, { skipOfflineMark: true });
      if ([403, 404, 405].includes(response.status)) {
        await response.body?.cancel();
        return { ok: false, unsupported: true };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false };
      }
      const parsed = PeerViewResponse.safeParse(await response.json());
      if (!parsed.success) return { ok: false };
      return {
        ok: true,
        providers: parsed.data.providers,
        ...(parsed.data.managedServer && { managedServer: true }),
        ...(parsed.data.installed !== undefined && { installed: parsed.data.installed }),
      };
    } catch {
      return { ok: false };
    }
  }
}
