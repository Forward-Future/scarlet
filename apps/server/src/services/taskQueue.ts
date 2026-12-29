import { chooseImageGenerator, listenerKey, canHear, heldForFiles, isAsideTask, LIBRARY_PROJECT_ID, mapSpotAcrossTimelines, modelInputModalities, PROJECT_EDIT_TASK_KINDS, queueBlocker, SIDE_CHECK_KINDS, supportedOptions, taskCapabilities, type AgentHost, type QueueChange, type Task, type TaskKind } from "@scarlet/shared";
import { awaitingVideoFormat, filesOnTheWay, matchArrivedFormat } from "./filesOnTheWay.js";
import type { Change, Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { linkedDevices } from "../devices/links.js";
import { conflict } from "../errors.js";
import { logId, since, throttledLog } from "../logText.js";
import { startLayerChecks } from "./layerCheck.js";
import { effectiveRenderLimits } from "./machine.js";
import { hostsWithOnline } from "./modelValidation.js";
import { beingCopied } from "./storage.js";
import { prepareMediaFollowUp } from "./importedFootage.js";
import { appendTaskEvent, cancelTask, editsDialogue, FINISHED_TASK, heldSinceStart, pausedWork, saveTask, scheduleTaskWakeup, SESSION_HOST_RETURN_MS } from "./tasks.js";

const queueLogs = new WeakMap<Ctx, ReturnType<typeof throttledLog>>();
const SIDE_CHECKS = `(${SIDE_CHECK_KINDS.map(kind => `'${kind}'`).join(",")})`;
/** What a pause of the project's editing holds back: its requests, and the reads of their words, which run on Resume. */
const HELD_WHILE_PAUSED = `(${[...PROJECT_EDIT_TASK_KINDS, "learning_check", "instruction_check", "watch_review_check", "layer_check", "layout_check"].map(kind => `'${kind}'`).join(",")})`;

function usableAgent(host: AgentHost, task: Task) {
  const agent = host.agents.find(a => a.id === task.agent && a.installed && a.loggedIn !== false);
  if (!agent) return undefined;
  if (task.kind === "image_generate") {
    if (!chooseImageGenerator([agent], listenerKey(task))) return undefined;
  } else if (task.model && agent.models && !agent.models.includes(task.model) && agent.model !== task.model) return undefined;
  return { agent, options: agent.modelOptions?.[task.model ?? agent.model ?? ""] };
}

type Tuning = Pick<Task, "effort" | "serviceTier" | "fast">;
type HostLookup = () => readonly AgentHost[];

/**
 * The effort and speed this host runs the request at. A request waits for the host that offers what it asks for. When
 * no online host does, it runs on what the model does offer: a model's list can change while a request is in line
 * (2026-12-14: an update took Fast off the model of an edit it had interrupted, and the edit waited forever).
 */
function claimTuning(ctx: Ctx, host: AgentHost, task: Task, getHosts?: HostLookup): Tuning | undefined {
  const { effort, serviceTier } = task;
  const offers = (h: AgentHost) => {
    const options = usableAgent(h, task)?.options;
    return (!effort || !!options?.efforts.some(o => o.id === effort)) && (!serviceTier || !!options?.speeds.some(o => o.id === serviceTier));
  };
  if (offers(host)) return {};
  if ((getHosts ? getHosts() : hostsWithOnline(ctx)).some(h => h.online && h.id !== host.id && offers(h))) return undefined;
  const usable = usableAgent(host, task);
  if (!usable) return undefined;
  // No list at all is one that couldn't be read, as when Scarlet starts on a busy computer. It says nothing about the
  // model, so the request runs as it was sent, as one without an effort or speed does.
  if (!usable.agent.models && !usable.agent.modelOptions) return {};
  if (!usable.options) return undefined;
  const tuning = supportedOptions([usable.options], effort, serviceTier);
  return { ...tuning, ...(serviceTier && !tuning.serviceTier && { fast: undefined }) };
}

export function claimInputs(ctx: Ctx, host: AgentHost, task: Task, getHosts?: HostLookup): Pick<Task, "hostDefaultModel" | "hostDefaultEffort" | "inputModalities" | "outputModalities"> & Tuning | undefined {
  const { agent, options } = usableAgent(host, task) ?? {};
  const tuning = agent && claimTuning(ctx, host, task, getHosts);
  if (!agent || !tuning) return undefined;
  const effort = "effort" in tuning ? tuning.effort : task.effort;
  const inputs = { hostDefaultModel: task.model ? undefined : agent.model, hostDefaultEffort: effort ? undefined : options?.defaultEffort, inputModalities: modelInputModalities([agent], task.agent, task.model) };
  if (task.kind === "image_generate" && options?.outputModalities) return { ...inputs, outputModalities: options.outputModalities, ...tuning };
  if (task.kind === "listen_check") {
    const caps = taskCapabilities({ agent: task.agent, model: task.model, ...inputs });
    if (task.context.watchCheck ? !caps.videoFiles && !caps.sampledVision : !canHear(caps)) return undefined;
  }
  return { ...inputs, ...tuning };
}

/**
 * Whether the computers in reach say the model a queued run waits for can't run on any of them. Only an explicit scan
 * tells that from a busy slot, a host still starting up or a linked computer coming back: those leave the run waiting.
 */
export function noHostCanRun(ctx: Ctx, task: Task): boolean {
  const hosts = hostsWithOnline(ctx).filter(h => h.online);
  return hosts.some(h => h.agents.some(a => a.id === task.agent)) && !hosts.some(h => claimInputs(ctx, h, task))
    && !linkedDevices(ctx)?.models.settling;
}

/** Say in the request's conversation that it runs without the effort or speed it was sent with. */
function reportTuning(ctx: Ctx, asked: Task, tuning: Tuning & Pick<Task, "hostDefaultEffort">): void {
  const speedLost = asked.serviceTier && "serviceTier" in tuning && !tuning.serviceTier;
  const effortLost = asked.effort && "effort" in tuning && !tuning.effort;
  const lost = [speedLost && "speed", effortLost && "effort"].filter(Boolean).join(" and ");
  if (!lost) return;
  ctx.log(`[task] ${asked.id} runs at the model's default ${lost}: no online host offers effort=${asked.effort ?? "default"} speed=${asked.serviceTier ?? "default"} for it now`);
  if (!editsDialogue(asked.kind)) return;
  // Effort is named by the level the model runs at, never as a default.
  const instead = !effortLost ? "using the default"
    : tuning.hostDefaultEffort ? `using ${speedLost ? "the default speed and " : ""}${tuning.hostDefaultEffort} effort`
    : speedLost ? "leaving both to the model" : "leaving it to the model";
  appendTaskEvent(ctx, asked, {
    type: "log", text: `The ${lost} you chose isn’t available for this model now, so Scarlet is ${instead}.`,
    data: { kind: "editor_progress", warning: "model_unavailable", role: "main" },
  });
}

/** Lazy version-to-version spot mapper for a project's queue snapshot. Reads timelines only when versions differ. */
export function projectSpotMapper(ctx: Ctx, projectId: string) {
  let mapper: ReturnType<typeof mapSpotAcrossTimelines> | undefined;
  const cache = new Map<string, Timeline | undefined>();
  const read = (version: string) => {
    if (!cache.has(version)) cache.set(version, ctx.repos.versions.get(projectId, version)?.timeline);
    return cache.get(version);
  };
  return (range: { start: number; end: number }, fromVersion: string, toVersion: string) => {
    mapper ??= mapSpotAcrossTimelines(read, ctx.repos.projects.header(projectId)?.settings.fps ?? 30);
    return mapper(range, fromVersion, toVersion);
  };
}

/** What the queue reads to decide which requests a host can start. */
function projectQueueSnapshot(ctx: Ctx, projectId: string) {
  // Only the columns the queue reads: an open pass's cut reasons are counted in SQL, never parsed, and an edit's
  // lineage and ranges are read lazily when needed to check concurrent edit/spot overlap.
  const lineage = ctx.db.prepare("SELECT json_extract(json, '$.timelineEdits') AS edits, json_extract(json, '$.toVersion') AS version, json_extract(json, '$.ranges') AS ranges, json_array_length(json_extract(json, '$.cutReasons')) AS cuts FROM changes WHERE id = ?");
  const changes = (ctx.db.prepare(`SELECT id, project_id AS projectId, state, json_extract(json, '$.intent') AS intent,
      json_extract(json, '$.taskId') AS taskId, json_extract(json, '$.threadId') AS threadId,
      json_array_length(json_extract(json, '$.cutReasons')) AS cuts
    FROM changes WHERE project_id = ? AND state IN ('ready', 'revising')
      AND json_extract(json, '$.intent') = 'suggestion' AND json_array_length(json_extract(json, '$.cutReasons')) > 0`)
    .all(projectId) as (Omit<QueueChange, "cutReasons" | "taskId" | "threadId"> & { taskId: string | null; threadId: string | null; cuts: number })[])
    .map(({ cuts, taskId, threadId, ...change }): QueueChange =>
      ({ ...change, taskId: taskId ?? undefined, threadId: threadId ?? undefined, cutReasons: { length: cuts } }));
  const tasks = ctx.repos.tasks.queue(projectId, changes.flatMap(change => change.taskId ? [change.taskId] : []));
  const edits = new Map<string, (Pick<Change, "id" | "timelineEdits" | "toVersion"> & { ranges?: Change["ranges"]; cutReasons?: { readonly length: number } }) | undefined>();
  const lookup = (id: string) => {
    if (!edits.has(id)) {
      const row = lineage.get(id) as { edits: string | null; version: string; ranges: string | null; cuts: number | null } | undefined;
      edits.set(id, row ? {
        id, toVersion: row.version,
        ...(row.edits && { timelineEdits: JSON.parse(row.edits) }),
        ...(row.ranges && { ranges: JSON.parse(row.ranges) }),
        ...(row.cuts ? { cutReasons: { length: row.cuts } } : {}),
      } : undefined);
    }
    return edits.get(id);
  };
  return { tasks, changes, lookup, mapSpot: projectSpotMapper(ctx, projectId) };
}

/**
 * Claim the oldest queued task this host can run (or a specific one). Null when none.
 *
 * `freeAgents` are the runtimes with a free request slot. A host that runs side checks in slots of their own also sends
 * `checkAgents`, the runtimes with a free check slot: requests then go only to `freeAgents` and side checks only to
 * `checkAgents`. A host that sends no `checkAgents` claims every kind from `freeAgents`, as before.
 */
export function claimTask(ctx: Ctx, host: AgentHost, taskId?: string, freeAgents?: string[], desktopPid?: number, checkAgents?: string[]): Task | null {
  return ctx.db.transaction(() => claimNext(ctx, host, taskId, freeAgents, desktopPid, checkAgents), "immediate")();
}

function claimNext(ctx: Ctx, host: AgentHost, taskId?: string, freeAgents?: string[], desktopPid?: number, checkAgents?: string[], hosts?: HostLookup): Task | null {
  let allHosts: readonly AgentHost[] | undefined;
  const getHosts: HostLookup = hosts ?? (() => (allHosts ??= hostsWithOnline(ctx)));
  if (taskId) {
    const target = ctx.repos.tasks.get(taskId);
    if (!target) return null;
    if (target.state !== "queued") throw conflict("not_queued", `task is ${target.state}`);
    if (!claimInputs(ctx, host, target, getHosts)) throw conflict("agent_unavailable", `host has no usable "${target.agent}" agent`);
  }
  const usable = (free?: string[]) => host.agents.filter(a => a.installed && a.loggedIn !== false && (!free || free.includes(a.id))).map(a => a.id);
  const agents = usable(freeAgents);
  const checkers = checkAgents && usable(checkAgents);
  if (!taskId && !agents.length && !checkers?.length) return null;
  const filter = taskId ? "q.id = ?" : checkers
    ? `q.kind != 'transcribe' AND ((q.kind NOT IN ${SIDE_CHECKS} AND q.agent IN (SELECT value FROM json_each(?)))
      OR (q.kind IN ${SIDE_CHECKS} AND q.agent IN (SELECT value FROM json_each(?))))`
    : "q.kind != 'transcribe' AND q.agent IN (SELECT value FROM json_each(?))";
  const filterArgs = taskId ? [taskId] : checkers ? [JSON.stringify(agents), JSON.stringify(checkers)] : [JSON.stringify(agents)];
  // Include only tasks this host can claim in the candidate scan. The shared queue still sees
  // requests for other hosts and requests being reworded, since they can hold up later work. A look at a frame or a
  // listen serves the run that asked for it, and starts only while that run is at work.
  const checkedAt = now();
  const rows = ctx.db.prepare(`SELECT q.id, q.project_id, q.kind, q.json, q.created_at, coalesce(p.editing_paused, 0) AS editing_paused,
    coalesce(json_extract(q.json, '$.rewordingUntil') > ?, 0) AS rewording,
    coalesce(json_extract(q.json, '$.retryAfter') > ?, 0) AS reconnecting FROM tasks q LEFT JOIN projects p ON p.id = q.project_id
    LEFT JOIN tasks root ON root.id = json_extract(q.json, '$.resumeRootId')
    LEFT JOIN tasks asker ON q.kind IN ('area_check', 'listen_check', 'watch_review_check', 'instruction_check', 'layout_check', 'image_generate', 'hand_off', 'layer_check', 'learning_check') AND asker.id = json_extract(q.json, '$.context.checksTaskId')
    WHERE ((p.id IS NOT NULL AND p.deleted_at IS NULL)
      OR (q.project_id = ? AND (q.kind IN ('skill_edit', 'style_guide_edit', 'learn_from_video')
        OR (q.kind = 'listen_check' AND asker.kind = 'learn_from_video')))) AND q.state = 'queued' AND ${filter}
    AND (coalesce(p.editing_paused, 0) = 0 OR q.kind NOT IN ${HELD_WHILE_PAUSED})
    AND coalesce(json_extract(q.json, '$.heldAfterFailures'), 0) = 0
    AND coalesce(json_extract(asker.json, '$.heldAfterFailures'), 0) = 0
    AND (q.kind NOT IN ('area_check', 'listen_check', 'watch_review_check', 'instruction_check', 'layout_check', 'image_generate', 'hand_off') OR asker.state IN ('claimed', 'running')) AND q.kind NOT IN ('broll_make', 'batch_summary')
    ORDER BY coalesce(q.kind NOT IN ('layer_check', 'learning_check') AND asker.state IN ('claimed', 'running'), 0) DESC,
      coalesce(root.created_at, q.created_at), coalesce(root.rowid, q.rowid), q.rowid`)
    .iterate(checkedAt, checkedAt, LIBRARY_PROJECT_ID, ...filterArgs) as Iterable<{
      id: string; project_id: string; kind: TaskKind; json: string; created_at: string; editing_paused: number; rewording: number; reconnecting: number;
    }>;
  function readQueue(projectId: string, editingPaused: boolean) {
    const { tasks: snapshot, changes, lookup, mapSpot } = projectQueueSnapshot(ctx, projectId);
    const tasks = editingPaused ? snapshot.filter(task => !editsDialogue(task.kind) || FINISHED_TASK.has(task.state)) : snapshot;
    return { blocker: queueBlocker(tasks, editingPaused ? [] : changes, lookup, mapSpot),
      byId: new Map(tasks.map(task => [task.id, task])) };
  }
  const queues = new Map<string, ReturnType<typeof readQueue>>();
  const takingTurns = new Set<ReturnType<typeof readQueue>>();
  let learningCheckActive: boolean | undefined;
  const hasActiveLearningCheck = () =>
    learningCheckActive ??= ctx.repos.tasks.count("kind = 'learning_check' AND state IN ('claimed', 'running')") > 0;
  const logBlocked = (row: { id: string; project_id: string; created_at: string }, reason: string, blocker?: string) => {
    const wait = Date.parse(checkedAt) - Date.parse(row.created_at);
    if (!(wait >= 30_000)) return;
    let write = queueLogs.get(ctx);
    if (!write) queueLogs.set(ctx, write = throttledLog(ctx.log, 60_000, 5000));  // One key per blocked queued request.
    write(`${row.id}/${reason}/${blocker ?? ""}`, `[task] claim_blocked task=${logId(row.id)} project=${logId(row.project_id)} reason=${reason} wait_ms=${wait}` +
      (blocker ? ` blocker=${logId(blocker)}` : ""));
  };
  for (const row of rows) {
    if (row.rewording) {
      logBlocked(row, "rewording");
      continue;
    }
    // Its connection dropped: it waits a little before it tries again.
    if (row.reconnecting) {
      logBlocked(row, "reconnecting");
      continue;
    }
    // Learning checks read rules and decisions across projects, so run one at a time: each check then sees what earlier ones offered.
    if (row.kind === "learning_check" && hasActiveLearningCheck()) {
      logBlocked(row, "learning_check_running");
      continue;
    }
    // One that waits holds up no backup or move, and what it writes would spoil the one under way: it starts after that.
    if (row.kind === "learning_check" && beingCopied(ctx, row.project_id)) {
      logBlocked(row, "project_copy");
      continue;
    }
    // A host that can't run the request never reads the project's queue for it.
    let task = ctx.repos.tasks.parse(row.json);
    const sessionHostId = !taskId && task.session ? task.sessionHostId : undefined;
    const sessionOwner = !!sessionHostId && host.id === sessionHostId;
    const held = !!sessionHostId && !!task.sessionHoldUntil && task.sessionHoldUntil > checkedAt;
    const owner = held && !sessionOwner ? getHosts().find(h => h.online && h.id === sessionHostId) : undefined;
    const ownerOnline = !!owner && !!claimInputs(ctx, owner, task, getHosts);
    // Scarlet is restarting there, as for an update: it isn't back, or is back and still looking for its models.
    const ownerReturning = held && !sessionOwner && (owner ? !owner.agents.length
      : heldSinceStart(ctx, task.id) || !!linkedDevices(ctx)?.models.justLeft(sessionHostId, SESSION_HOST_RETURN_MS));
    const ownerBusy = ownerOnline && !!ctx.db.prepare(
      `SELECT 1 FROM tasks WHERE host_id = ? AND agent = ? AND state IN ('claimed', 'running') AND id != ? AND kind ${isAsideTask({ kind: row.kind }) ? "" : "NOT "}IN ${SIDE_CHECKS} LIMIT 1`,
    ).get(sessionHostId, task.agent, task.id);
    if (ownerReturning || (ownerOnline && !ownerBusy)) {
      const holdUntil = task.sessionHoldUntil!;
      ctx.db.afterCommit(() => scheduleTaskWakeup(ctx, task.id, task.projectId, holdUntil));
      logBlocked(row, "session_host");
      continue;
    }
    // A signed-in provider here has first refusal, even if another computer asks first, unless a linked host holds the live CLI session.
    if (!sessionOwner && host.id.startsWith("linked_") && getHosts().some(h => h.online &&
        !h.id.startsWith("linked_") && claimInputs(ctx, h, task, getHosts))) continue;
    const inputs = claimInputs(ctx, host, task, getHosts);
    if (!inputs) {
      logBlocked(row, "capability");
      continue;
    }
    // Both a screen-area check and a watch need the project's picture reader.
    // Keep their place without occupying a model slot while decoding is paused.
    const needsPictures = task.kind === "area_check" || (task.context.watchCheck && !task.context.watchCheck.learnVideoId);
    if (needsPictures && effectiveRenderLimits(ctx.settings()).lowMemory) {
      logBlocked(row, "low_memory");
      continue;
    }
    if (!isAsideTask({ kind: row.kind })) {
      if (heldForFiles({ ...task, createdAt: task.createdAt ?? row.created_at }, filesOnTheWay(ctx, row.project_id)).length) {
        logBlocked(row, "files_on_the_way");
        continue;
      }
      const queue = queues.get(row.project_id) ?? readQueue(row.project_id, row.editing_paused === 1);
      queues.set(row.project_id, queue);
      const candidate = queue.byId.get(row.id)!;
      const blocker = queue.blocker(candidate);
      if (blocker) {
        logBlocked(row, blocker.reason, blocker.id);
        if (blocker.reason !== "review") takingTurns.add(queue);
        continue;
      }
      // Files it doesn't wait for are still on their way: it works in the format of the videos that are in.
      if (awaitingVideoFormat(ctx, row.project_id)) matchArrivedFormat(ctx, row.project_id);
    }
    if (task.context.mediaFollowUp && !task.startedAt && !task.resumeRootId) {
      const current = prepareMediaFollowUp(ctx, task);
      if (!current) {
        cancelTask(ctx, task);
        queues.delete(row.project_id);
        continue;
      }
      task = current;
    }
    const createdAt = task.createdAt ?? row.created_at;
    const seenAt = now();
    const startedAt = task.startedAt && task.startedAt >= seenAt ? new Date(Date.parse(task.startedAt) + 1).toISOString() : seenAt;
    ctx.db.prepare("UPDATE tasks SET worker_pid = ?, worker_seen_at = ? WHERE id = ?").run(desktopPid, seenAt, task.id);
    const waited = since(createdAt, Date.parse(seenAt));
    ctx.log(`[task] ${task.id} claimed by ${logId(host.id)}${waited ? ` after ${waited} in the queue` : ""}`);
    reportTuning(ctx, task, inputs);
    // Under way, it no longer waits to reconnect: an answer that puts it in line again later starts it as any answer does.
    return saveTask(ctx, { ...task, ...inputs, createdAt, state: "claimed", hostId: host.id, startedAt, workedMs: pausedWork(ctx, task) ?? 0, sessionRevokedFor: undefined, sessionHoldUntil: undefined, retryAfter: undefined });
  }
  // An agent is free and only another request's turn holds these: they could start now if they change other parts of the video.
  const started = !taskId && checkers ? [...takingTurns].filter(queue => startLayerChecks(ctx, [...queue.byId.values()])) : [];
  return started.length ? claimNext(ctx, host, taskId, freeAgents, desktopPid, checkAgents, getHosts) : null;
}
