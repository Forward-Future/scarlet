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

export class HostsRepo extends JsonStore<AgentHost> {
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
    this.db.unsynced(() => this.db.prepare("UPDATE agent_hosts SET last_seen_at = ?, json = json_set(json, '$.online', json('true'), '$.lastSeenAt', ?) WHERE id = ?")
      .run(lastSeenAt, lastSeenAt, host.id));
    return { ...host, online: true, lastSeenAt };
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
    return AgentHost.parse(host);
  }
}
