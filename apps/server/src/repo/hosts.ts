import { AgentHost, AgentId } from "@scarlet/shared";
import { z } from "zod/v3";
import { now, type Db } from "../db.js";
import { JsonStore } from "./store.js";

// Releases through 0.1.797 reject the entire host if this list contains a provider they don't know.
// Keep newer providers alongside the legacy list, with their original positions for readers that know them.
const legacyHostAgents = new Set(["claude", "codex", "gemini", "api", "ollama", "lmstudio", "openrouter"]);
const extraHostAgents = z.array(z.object({ index: z.number().int().nonnegative(), agent: z.unknown() }));

function compatibleProviders(all: { id: string }[]) {
  const agents = all.filter(agent => legacyHostAgents.has(agent.id));
  if (agents.length === all.length) return undefined;
  const extraAgents = all.flatMap((agent, index) => legacyHostAgents.has(agent.id) ? [] : [{ index, agent }]);
  return { agents, extraAgents };
}

/**
 * How long a host that keeps checking in goes between saves of when it was last here. Each check-in was one, about ten
 * a minute on an idle engine with those of the linked computers, and while other programs kept the drive busy every one
 * of them could hold the engine for seconds (2026-12-16). Another engine on the library reads only what is saved and
 * counts a host as away after 90 s. A host checks in at least every 30 s, so what is saved stays under 75 s old.
 */
const SEEN_SAVE_MS = 45_000;

export class HostsRepo extends JsonStore<AgentHost> {
  /** When each host last checked in with this engine, where that is later than what is saved. */
  private readonly lastHere = new Map<string, string>();

  constructor(db: Db) {
    super(db, "agent_hosts", AgentHost, host => ({
      user_id: host.userId, last_seen_at: host.lastSeenAt ?? null, created_at: host.lastSeenAt ?? now(),
    }));
    // A library can still have an offline host saved by the intervening releases. An older editor
    // reads every row on startup, including hosts that may never register again.
    const oldRows = db.prepare("SELECT id, json FROM agent_hosts WHERE json_valid(json) AND json_type(json, '$.extraAgents') IS NULL").all() as { id: string; json: string }[];
    for (const row of oldRows) {
      const host = JSON.parse(row.json);
      if (!Array.isArray(host?.agents) || !host.agents.every((a: { id?: unknown } | null) => typeof a?.id === "string")) continue;
      const providers = compatibleProviders(host.agents);
      if (providers) db.prepare("UPDATE agent_hosts SET json = ? WHERE id = ? AND json = ?")
        .run(JSON.stringify({ ...host, ...providers }), row.id, row.json);
    }
  }

  /** A claim or presence-only heartbeat says nothing about the provider list a newer host saved. */
  seen(host: AgentHost): AgentHost {
    const lastSeenAt = now();
    const saved = this.db.prepare("SELECT last_seen_at AS at FROM agent_hosts WHERE id = ?").get(host.id) as { at: string | null } | undefined;
    // A saved time ahead of this computer's clock is put right rather than waited out.
    const age = saved?.at ? Date.parse(lastSeenAt) - Date.parse(saved.at) : Infinity;
    if (age >= 0 && age < SEEN_SAVE_MS) {
      this.lastHere.set(host.id, lastSeenAt);
      return { ...host, online: true, lastSeenAt };
    }
    this.db.unsynced(() => this.db.prepare("UPDATE agent_hosts SET last_seen_at = ?, json = json_set(json, '$.online', json('true'), '$.lastSeenAt', ?) WHERE id = ?")
      .run(lastSeenAt, lastSeenAt, host.id));
    this.lastHere.delete(host.id);
    return { ...host, online: true, lastSeenAt };
  }

  protected override write(host: AgentHost) {
    const saved = super.write(host);
    this.lastHere.delete(host.id);
    return saved;
  }

  protected override serialize(host: AgentHost): string {
    const providers = compatibleProviders(host.agents);
    return JSON.stringify(providers ? { ...host, ...providers } : host);
  }

  override parse(json: string): AgentHost {
    const host = JSON.parse(json);
    if (Array.isArray(host?.agents)) {
      if (host.extraAgents !== undefined) {
        for (const { index, agent } of extraHostAgents.parse(host.extraAgents)) host.agents.splice(index, 0, agent);
      }
      // Older storage put every provider in agents. A future provider in either list can be skipped.
      host.agents = host.agents.filter((agent: { id?: unknown } | null) =>
        typeof agent?.id !== "string" || AgentId.safeParse(agent.id).success);
    }
    const lastHere = this.lastHere.get(host?.id);
    if (lastHere && !(host.lastSeenAt > lastHere)) Object.assign(host, { online: true, lastSeenAt: lastHere });
    return AgentHost.parse(host);
  }
}
