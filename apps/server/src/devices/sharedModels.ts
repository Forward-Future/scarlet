import { createHash } from "node:crypto";
import { AgentHost, ATTEMPT_HEADER, chooseImageGenerator, listenerKey, harnessOf, isAgentConfiguredOnHost, TASK_HEADER, Task, type AgentId } from "@scarlet/shared";
import { z } from "zod/v3";
import { accessToken } from "../auth.js";
import { forbidden, conflict } from "../errors.js";
import { claimTask } from "../services/taskQueue.js";
import { prefetchDialoguePass } from "../services/dialoguePrefetch.js";
import { requestAttempt } from "../services/taskAttempt.js";
import type { DeviceLinks } from "./links.js";
import { PEER_HEADER, peerJson } from "./origin.js";
import { forwardHeaders, readBoundedJson, readReply } from "./transport.js";

const id = z.string().regex(/^[\w-]{1,128}$/);
const offer = z.object({ host: AgentHost.extend({ id }), running: z.array(z.string()).default([]) });
const claim = offer.extend({ agents: z.array(z.string()), checks: z.array(z.string()).optional() });
const key = (peer: string, host: string) => "linked_" + createHash("sha256").update(peer + "/" + host).digest("hex").slice(0, 24);
const post = (body: unknown, signal?: AbortSignal): RequestInit => ({
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
});
const runKey = (task: Task) => createHash("sha256").update(JSON.stringify([task.hostId, task.id, task.startedAt])).digest("hex");
type Source = { peer: string; host: AgentHost; seen: number };
type Run = { peer: string; host: string; task: string; agent: AgentId; start: string; seen: number };

/** One hop only. An account stays on its computer, and a run stays in its project's queue. */
export class SharedModels {
  private local = new Set<string>();
  private sources = new Map<string, Source>();
  /** When each computer that went away was last here. */
  private left = new Map<string, number>();
  private runs = new Map<string, Run>();
  private waiting = new Set<string>();
  private syncing = false;
  private lastOffer = 0;
  private lastRescan = 0;
  private lastPeers = new Set<string>();
  private lastJoined = 0;
  private alarm = new AbortController();

  get wakeSignal(): AbortSignal { return this.alarm.signal; }

  get pending() { return this.waiting.size > 0; }

  constructor(private links: DeviceLinks) {
    const { ctx } = links;
    ctx.bus.on("task.queued", ({ taskId }) => {
      if (!taskId || !this.sources.size) return;
      const task = ctx.repos.tasks.get(taskId);
      if (!task || task.agent === "api") return;
      for (const peer of new Set([...this.sources.values()].filter(s =>
        s.host.online && s.host.agents.some(a => a.id === task.agent)).map(s => s.peer))) {
        void this.send(peer, "/models/wake", {}).catch(() => {});
      }
    });
  }

  private async send(peer: string, path: string, body: unknown, signal?: AbortSignal) {
    if (!this.links.sameAccount(peer)) throw forbidden();
    return readReply(await this.links.request(peer, path, post(body, signal), { skipOfflineMark: true }));
  }

  hosts() {
    return [...this.sources.values()].filter(s => s.host.online && this.links.sameAccount(s.peer)).map(s => s.host);
  }

  /** A linked computer is being reached again, or just was and may not have said yet which models it has. */
  get settling() {
    return Date.now() - this.lastJoined < 10_000 || this.links.peers().some(p => p.status === "reconnecting" && this.links.sameAccount(p.id));
  }

  /** A computer that went away less than `ms` ago, which may only be restarting. */
  justLeft(hostId: string, ms: number) {
    const at = this.left.get(hostId);
    return at !== undefined && Date.now() - at < ms;
  }

  private update(peer: string, host: AgentHost) {
    const hostId = key(peer, host.id);
    const previous = this.sources.get(hostId);
    const agents = host.agents.filter(isAgentConfiguredOnHost);
    const shared = { ...host, id: hostId, agents, online: agents.length > 0, lastSeenAt: new Date().toISOString() };
    if (!shared.online && !previous) return shared;
    this.sources.set(hostId, { peer, host: shared, seen: Date.now() });
    this.left.delete(hostId);
    if (previous?.host.online !== shared.online || JSON.stringify(previous.host.agents) !== JSON.stringify(agents))
      this.links.ctx.bus.publish({ type: "host.updated", host: shared });
    return shared;
  }

  /** A worker opts in only when it understands task-specific return addresses. */
  ready(host: AgentHost) {
    if (this.local.has(host.id)) return;
    this.local.add(host.id);
    void this.announce(host).catch(() => {});
  }

  /** Underlying provider harnesses currently executing a shared-model task on this computer. */
  activeAgents(): Set<string> {
    const active = new Set<string>();
    for (const run of this.runs.values()) active.add(harnessOf(run.agent));
    return active;
  }

  /** Ask online same-account linked computers (or one named peer) to re-scan and re-offer their model lists. */
  async requestPeerRefresh(peerId?: string): Promise<void> {
    if (!this.links.enabled()) return;
    const peers = this.links.peers().filter(p => p.online && this.links.sameAccount(p.id) && (!peerId || p.id === peerId));
    await Promise.allSettled(peers.map(p => this.send(p.id, "/models/refresh", { rescan: true }).catch(() => {})));
  }

  private advertised(host: AgentHost) {
    return { ...host, agents: host.agents.filter(isAgentConfiguredOnHost).map(a => ({
      id: a.id, installed: true, loggedIn: a.loggedIn, ...(a.version && { version: a.version }), model: a.model, models: a.models,
      modelLabels: a.modelLabels, modelOptions: a.modelOptions, auth: a.auth, plan: a.plan, quota: a.quota,
    })) };
  }

  async announce(host: AgentHost, running?: string[]) {
    const cancelled: string[] = [];
    if (!this.local.has(host.id)) return cancelled;
    if (!this.links.enabled()) return cancelled;
    const peers = this.links.peers().filter(p => p.online && this.links.sameAccount(p.id));
    const advertised = this.advertised(host);
    const active = [...this.runs].filter(([, r]) => r.host === host.id && running?.includes(r.task));
    for (const [, run] of active) run.seen = Date.now();
    await Promise.allSettled(peers.map(async p => {
      const jobs = active.filter(([, r]) => r.peer === p.id);
      const result = await this.send(p.id, "/models/offer", { host: advertised, running: jobs.map(([k]) => k) });
      const reply = z.object({ waiting: z.boolean(), cancelled: z.array(z.string()) }).parse(result);
      if (this.links.ctx.shutdown.aborted) return;
      if (reply.waiting) this.wake(p.id);
      for (const [k, run] of jobs) if (this.runs.get(k) === run && reply.cancelled.includes(k)) cancelled.push(run.task);
    }));
    return cancelled;
  }

  async refresh() {
    if (this.syncing || this.links.ctx.shutdown.aborted) return;
    this.syncing = true;
    try {
      const now = Date.now();
      const online = new Set(this.links.peers().filter(p => p.online && this.links.sameAccount(p.id)).map(p => p.id));
      for (const [k, s] of this.sources) if (!online.has(s.peer) || now - s.seen > 45_000) {
        this.sources.delete(k);
        this.left.set(k, s.seen);
        this.links.ctx.bus.publish({ type: "host.updated", host: { ...s.host, online: false, agents: [] } });
      }
      for (const [k, run] of this.runs) if (now - run.seen > 180_000) this.runs.delete(k);
      for (const peer of this.waiting) if (!online.has(peer)) this.waiting.delete(peer);
      const joined = [...online].filter(peer => !this.lastPeers.has(peer));
      this.lastPeers = online;
      if (joined.length) this.lastJoined = now;
      // When the project computer restarts, the other end may still see an uninterrupted connection.
      // Request a new offer immediately rather than waiting for its next heartbeat.
      for (const peer of joined) void this.send(peer, "/models/refresh", {}).catch(() => {});
      if (!joined.length && now - this.lastOffer < 10_000) return;
      this.lastOffer = now;
      if (!online.size) return;
      await Promise.allSettled(this.links.ctx.repos.hosts.select().filter(h => this.local.has(h.id) &&
        h.lastSeenAt && now - Date.parse(h.lastSeenAt) < 90_000).map(h => this.announce(h)));
    } finally { this.syncing = false; }
  }

  private wake(peer: string) {
    this.waiting.add(peer);
    this.alarm.abort();
    this.alarm = new AbortController();
  }

  async take(host: AgentHost, agents: string[], checks: string[] | undefined, signal: AbortSignal) {
    for (const peer of [...this.waiting]) {
      if (signal.aborted) return;
      this.waiting.delete(peer);
      try {
        const result = await this.send(peer, "/models/claim", { host: this.advertised(host), agents, checks }, signal);
        const { task } = z.object({ task: Task.nullable() }).parse(result);
        if (!task || task.hostId !== key(this.links.id, host.id) || !task.startedAt ||
            !id.safeParse(task.id).success || !id.safeParse(task.projectId).success ||
            !host.agents.some(a => a.id === task.agent && isAgentConfiguredOnHost(a) &&
              (task.kind === "image_generate" ? chooseImageGenerator([a], listenerKey(task))
                : !task.model || a.model === task.model || a.models?.includes(task.model)))) continue;
        const modelRun = runKey(task);
        // A late heartbeat for a previous attempt must never cancel its replacement.
        for (const [k, run] of this.runs) if (run.task === task.id) this.runs.delete(k);
        this.runs.set(modelRun, { peer, host: host.id, task: task.id, agent: task.agent, start: task.startedAt, seen: Date.now() });
        this.waiting.add(peer);
        return { task: { ...task, modelRun } };
      } catch { /* Another computer can be asleep or running an older release. */ }
    }
  }

  /** The worker uses its normal loopback client. Its bearer never crosses the link. */
  forward(run: string, request: Request) {
    const target = this.runs.get(run);
    if (!target || !this.links.sameAccount(target.peer)) throw forbidden();
    target.seen = Date.now();
    const url = new URL(request.url);
    const path = url.pathname.slice(("/api/model-runs/" + run).length);
    const attempt = requestAttempt(request);
    if (attempt && (attempt.taskId !== target.task || attempt.startedAt !== target.start)) throw forbidden();
    url.searchParams.delete("token");
    return this.links.request(target.peer, "/models/run/" + run + "/" + target.task + path + url.search,
      { method: request.method, headers: request.headers, body: request.body, signal: request.signal });
  }

  async receive(peer: string, url: URL, req: Request): Promise<Response> {
    if (!this.links.sameAccount(peer)) throw forbidden();
    const { ctx } = this.links;
    if (req.method === "POST" && url.pathname === "/models/refresh") {
      const body = await readBoundedJson(req, 4096).catch(() => null) as { rescan?: unknown } | null;
      if (body && typeof body === "object" && body.rescan === true) {
        const now = Date.now();
        if (now - this.lastRescan >= 5_000) {
          this.lastRescan = now;
          ctx.bus.publish({ type: "host.refresh_agents" });
          this.links.providerUpdates.requestCheck();
        }
      }
      for (const host of ctx.repos.hosts.select()) {
        if (this.local.has(host.id) && host.lastSeenAt && Date.now() - Date.parse(host.lastSeenAt) < 90_000)
          void this.send(peer, "/models/offer", { host: this.advertised(host) }).catch(() => {});
      }
      return Response.json({});
    }
    if (req.method === "POST" && url.pathname === "/models/wake") {
      this.wake(peer);
      return Response.json({});
    }
    if (req.method === "POST" && url.pathname === "/models/offer") {
      const { host, running } = offer.parse(await readBoundedJson(req, 4 * 1024 * 1024));
      const worker = this.update(peer, host);
      const cancelled = new Set(running);
      if (running.length) {
        for (const task of ctx.repos.tasks.select("host_id = ? AND state IN ('claimed','running')", [worker.id])) {
          if (cancelled.delete(runKey(task))) ctx.db.prepare("UPDATE tasks SET worker_seen_at=? WHERE id=?").run(new Date().toISOString(), task.id);
        }
      }
      const waiting = worker.online && !!ctx.db.prepare("SELECT 1 FROM tasks WHERE state='queued' AND agent IN (SELECT value FROM json_each(?)) LIMIT 1")
        .get(JSON.stringify(worker.agents.map(a => a.id)));
      return Response.json({ waiting, cancelled: [...cancelled] });
    }
    if (req.method === "POST" && url.pathname === "/models/claim") {
      const { host, agents, checks } = claim.parse(await readBoundedJson(req, 4 * 1024 * 1024));
      const worker = this.update(peer, host);
      if (req.signal.aborted) return Response.json({ task: null });
      const task = claimTask(ctx, worker, undefined, agents, undefined, checks);
      if (task) {
        try { prefetchDialoguePass(ctx, task); } catch { /* The run can request it normally. */ }
      }
      return peerJson({ task });
    }
    const match = /^\/models\/run\/([a-f0-9]{64})\/([\w-]+)(\/api\/.*)$/.exec(url.pathname);
    if (!match) throw forbidden();
    const [, run, taskId, path] = match;
    const task = ctx.repos.tasks.get(taskId!);
    if (!task?.hostId || !task.startedAt || this.sources.get(task.hostId)?.peer !== peer || runKey(task) !== run)
      throw conflict("inactive_task_attempt", "This run is no longer active.");
    const route = path!;
    const own = "/api/tasks/" + task.id;
    const project = "/api/projects/" + task.projectId;
    const active = task.state === "claimed" || task.state === "running";
    if (route.endsWith("/prompt") && (route !== own + "/prompt" || req.method !== "GET")) throw forbidden();
    const report = req.method === "POST" && ["events","usage","question","complete"].some(s => route === own + "/" + s);
    const read = req.method === "GET" && (route === own || route === project + "/tasks/" + task.id);
    if (!active && !read && !(report && route === own + "/complete")) throw forbidden();
    if (/[\\%]/.test(route) || /\/(?:expand-paths|relink|import-file|import-frame|eval-export|youtube)(?:\/|$)/.test(route)) throw forbidden();
    const reading = req.method === "GET" || req.method === "HEAD";
    const inProject = route.startsWith(project + "/") || (route === project && (reading || req.method === "PATCH"));
    const library = /^\/api\/(?:skills|style-guides|transitions|luts)(?:\/|$)/.test(route);
    const settings = route === "/api/settings" && (reading || req.method === "PATCH");
    const catalog = reading && ["/api/hosts", "/api/usage", "/api/activity"].includes(route);
    if (!report && !read && !(reading && route === own + "/prompt") && !inProject && !library && !settings && !catalog)
      throw forbidden();
    if (route.startsWith(project + "/tasks/") && !route.startsWith(project + "/tasks/" + task.id + "/") &&
        !reading) throw forbidden();
    const headers = forwardHeaders(req.headers);
    headers.authorization = "Bearer " + accessToken(ctx);
    headers[PEER_HEADER] = "1";
    if (!report || task.context.evidenceOnly) {
      headers[TASK_HEADER] = task.id;
      headers[ATTEMPT_HEADER] = task.startedAt;
    }
    url.searchParams.delete("token");
    return this.links.askHere(req, route + url.search, headers);
  }
}
