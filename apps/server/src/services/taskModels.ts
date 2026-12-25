/**
 * Task models: kinds of work the editor gives to a model of their choosing (Settings → Models). The model running a
 * request hands a piece of such work to that model with `hand_off`: a run of its own (a hand_off task), beside the
 * request and outside the project's queue, whose edits join the request. The request waits for it and hears back what
 * it saved and said.
 */
import { AgentId, type AgentHost, type RunChoice, skillCommands, skillLeadTasks, inspectSelectedModels, isAgentConfiguredOnHost, isProjectEditTask, REVIEW_TASK_ID, supportedOptions, taskModelChoice, type HandOffModel, type HandOffResult, type Task, type TaskModelType } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { waitFor } from "../events.js";
import { taskFailureReason } from "../telemetry/failureReason.js";
import { threadOf } from "./changes/common.js";
import { handedOffBy } from "./handOffScope.js";
import { computerNameForModelStatus, hostsWithOnline, recordHelperUnavailable } from "./modelValidation.js";
import { runAttemptIds, runRoot } from "./runAttempts.js";
import { ASSISTANT_UNAVAILABLE_REASONS, FINISHED_TASK, cancelTask, createTask, handOffHeard, requestedDialogue, saveTask } from "./tasks.js";

type By = HandOffModel;
type HostLookup = () => readonly AgentHost[];

const onlineHosts = (ctx: Ctx, getHosts?: HostLookup) => (getHosts ? getHosts() : hostsWithOnline(ctx)).filter(h => h.online);
const readOnlineHosts = (ctx: Ctx, online?: readonly AgentHost[]) => online ?? onlineHosts(ctx);

function matchingAgents(ctx: Ctx, by: Pick<By, "agent" | "model">, online?: readonly AgentHost[]) {
  return readOnlineHosts(ctx, online).flatMap(h => h.agents.filter(a => a.id === by.agent && a.installed && a.loggedIn !== false
    // When its list of models couldn't be read, any model may be there. The queue and unavailableHandOffTypes take it so too.
    && (!by.model || a.model === by.model || (a.models ? a.models.includes(by.model) : isAgentConfiguredOnHost(a)))));
}

function modelProfiles(ctx: Ctx, by: Pick<By, "agent" | "model">, online?: readonly AgentHost[]) {
  return matchingAgents(ctx, by, online)
    .map(a => a.modelOptions?.[by.model ?? a.model ?? ""])
    .filter((p): p is NonNullable<typeof p> => !!p);
}

/** Whether a host the editor has online has this model signed in. */
function signedIn(ctx: Ctx, by: Pick<By, "agent" | "model">, online?: readonly AgentHost[]): boolean {
  return matchingAgents(ctx, by, online).length > 0;
}

function resolvedTuning(ctx: Ctx, by: By, online?: readonly AgentHost[]): Pick<By, "effort" | "serviceTier"> {
  if (!by.effort && !by.serviceTier) return {};
  return supportedOptions(modelProfiles(ctx, by, online), by.effort, by.serviceTier);
}

/** Only skills explicitly selected for the current request can assign the entire edit.
 * A conflicting selection, a dialogue workflow or a missing assignment leaves the project model in charge. */
export function skillLead(ctx: Ctx, projectId: string, text: string, ids?: readonly string[]) {
  if (!ids?.length) return;
  const called = new Set(skillCommands(text).map(command => command.name).filter(Boolean));
  if (requestedDialogue(ctx, text)) return;
  const roles = new Set<string>();
  for (const id of new Set(ids)) {
    const skill = ctx.repos.skills.get(id);
    if (!skill?.enabled || (called.size && !called.has(skill.name)) || (skill.projectId && skill.projectId !== projectId)) continue;
    for (const role of skillLeadTasks(skill)) roles.add(role);
  }
  if (roles.size !== 1) return;
  const type = handOffModels(ctx).find(t => roles.has(t.id));
  const choice = type && taskModelChoice(type);
  if (!choice || !signedIn(ctx, choice)) return;
  const agent = AgentId.safeParse(choice.agent);
  if (agent.success && agent.data !== "api") return { agent: agent.data, model: choice.model, ...resolvedTuning(ctx, choice) };
}

/** Answer, Resume and Retry can send the unchanged project picker along with a request.
 * Keep the assigned lead in that case. A new selection still overrides the run. */
export function continuationChoice(task: Task, choice: RunChoice): RunChoice {
  const prior = task.context.projectChoiceAtDispatch;
  const speed = (c: RunChoice) => c.serviceTier ?? (c.fast ? "fast" : undefined);
  return prior && prior.agent === choice.agent && prior.model === choice.model
    && prior.effort === choice.effort && speed(prior) === speed(choice) ? {} : choice;
}

function handOffModels(ctx: Ctx) {
  return ctx.settings().taskModels.filter(t => t.id !== REVIEW_TASK_ID);
}

/** The model with the name its host gives it ("Gemini 3 Pro"), so the chat and the model running a request say it as the editor reads it. */
function named(ctx: Ctx, by: By, online?: readonly AgentHost[]): By {
  const label = readOnlineHosts(ctx, online).flatMap(h => h.agents).find(a => a.id === by.agent && a.modelLabels?.[by.model ?? ""])?.modelLabels?.[by.model ?? ""];
  return label ? { ...by, label } : by;
}

function sameModel(ctx: Ctx, task: Pick<Task, "agent" | "model" | "effort" | "fast" | "serviceTier">, by: By, online?: readonly AgentHost[]): boolean {
  if (task.agent !== by.agent || (task.model ?? "") !== (by.model ?? "")) return false;
  const tuning = resolvedTuning(ctx, by, online);
  const profiles = modelProfiles(ctx, by, online);
  const defaultEffort = profiles.length > 0 && profiles.every(p => p.defaultEffort === profiles[0]?.defaultEffort) ? profiles[0]?.defaultEffort : undefined;
  const defaultSpeed = profiles.length > 0 && profiles.every(p => p.defaultSpeed === profiles[0]?.defaultSpeed) ? profiles[0]?.defaultSpeed : undefined;
  const taskTier = task.serviceTier ?? (task.fast ? "fast" : undefined);
  const effortMatches = tuning.effort
    ? (task.effort ?? defaultEffort) === tuning.effort
    : (!task.effort || (defaultEffort ? task.effort === defaultEffort : !profiles.some(p => p.efforts.length > 0)));
  const speedMatches = tuning.serviceTier
    ? (taskTier ?? defaultSpeed) === tuning.serviceTier
    : (!taskTier || (defaultSpeed ? taskTier === defaultSpeed : !profiles.some(p => p.speeds.length > 0)));
  return effortMatches && speedMatches;
}

/**
 * The kinds of work this request hands off: those the editor gave a model (or thinking effort / speed) other than the
 * request's own, signed in on a host that is online. A request of any other kind, and a hand-off itself, hands off nothing.
 */
export function handOffTypes(ctx: Ctx, task: Task, getHosts?: HostLookup): Array<TaskModelType & { by: By }> {
  if (!isProjectEditTask(task)) return [];
  let online: readonly AgentHost[] | undefined;
  const readOnline = () => (online ??= onlineHosts(ctx, getHosts));
  return handOffModels(ctx).flatMap(type => {
    const by = taskModelChoice(type);
    if (!by) return [];
    const current = readOnline();
    if (!signedIn(ctx, by, current) || sameModel(ctx, task, by, current)) return [];
    const tuning = resolvedTuning(ctx, by, current);
    return [{ ...type, by: named(ctx, { agent: by.agent, ...(by.model && { model: by.model }), ...tuning }, current) }];
  });
}

/**
 * Editing task models the editor explicitly chose that are currently signed out or unavailable on scanned online hosts,
 * so the request knows not to silently substitute its own model for that work without telling the editor.
 */
export function unavailableHandOffTypes(ctx: Ctx, task: Task): Array<{ name: string; description?: string; model: string; reason: string }> {
  if (!isProjectEditTask(task)) return [];
  const hosts = hostsWithOnline(ctx);
  const computerName = computerNameForModelStatus(ctx, task.context.fromLinkedComputer);
  const report = inspectSelectedModels({
    hosts,
    main: { agent: task.agent, ...(task.model && { model: task.model }) },
    settings: ctx.settings(),
    computerName,
  });
  if (!report.hasScannedOnlineHost) return [];
  const byId = new Map(ctx.settings().taskModels.map((t) => [t.id, t]));
  return report.explicitHelperIssues
    .filter((i) => i.role === "task" && i.taskTypeId !== REVIEW_TASK_ID)
    .map((issue) => ({
      name: issue.roleLabel,
      ...(issue.taskTypeId && byId.get(issue.taskTypeId)?.description ? { description: byId.get(issue.taskTypeId)!.description } : {}),
      model: issue.modelLabel,
      reason: issue.message,
    }));
}

/** The position, files and skills of the request a hand-off works for, so it is told what the request was told. */
function sharedContext(asker: Task): Task["context"] {
  // Keep the editor's selection, including zero-valued indices, and leave the parent's routing and queues behind.
  const keys = [
    "branch", "branchId", "version", "mediaId", "mediaIds", "time", "end", "clipIds", "markedRange", "messageTime",
    "attachments", "pictureMarks", "skillIds", "styleGuideIds", "dialogueOperation", "dialogueRange", "message", "asked",
    "changeId", "cutIndex", "editIndex", "momentEdits", "noteIds", "reviewAllCuts", "fromLinkedComputer", "recordTranscriptDigests",
  ] as const satisfies readonly (keyof Task["context"])[];
  return Object.fromEntries(keys.filter(key => asker.context[key] !== undefined).map(key => [key, asker.context[key]]));
}

export interface HandOffAsk {
  /** The kind of work, by its id or its name in Task models. */
  type?: string;
  /** What the request asks of the model that does it. */
  brief?: string;
  /** A hand-off this request already started, to wait for. */
  handoffId?: string;
}

/**
 * Hand a piece of a request's work to the model the editor chose for that kind of work, and wait up to `waitMs` for
 * what it saved and said. A repeated brief reuses work for the same editor answer. Asking by `handoffId`
 * always follows that particular run, even after the editor gives new direction.
 */
export async function handOff(ctx: Ctx, askerId: string, ask: HandOffAsk, waitMs: number, signal?: AbortSignal): Promise<HandOffResult> {
  const asker = ctx.repos.tasks.get(askerId);
  if (!asker || !isProjectEditTask(asker)) throw badRequest("invalid_task", "Only a request that edits the video can hand work off.");
  const attempts = runAttemptIds(asker.projectId, runRoot(asker));
  const mine = () => ctx.repos.tasks.select(
    `project_id = ? AND kind = 'hand_off' AND json_extract(json, '$.context.checksTaskId') IN (${attempts.sql})`,
    [asker.projectId, ...attempts.params],
    "created_at DESC, rowid DESC",
  );
  let run: Task | undefined;
  if (ask.handoffId) {
    run = mine().find(t => t.id === ask.handoffId);
    if (!run) throw badRequest("invalid_hand_off", `${ask.handoffId} isn't a hand-off of this request.`);
  } else {
    const wanted = ask.type?.trim().toLowerCase();
    const types = handOffModels(ctx);
    const type = types.find(t => t.id === wanted) ?? types.find(t => t.name.trim().toLowerCase() === wanted);
    if (!type) throw badRequest("unknown_task_type", `The editor has no kind of work called "${ask.type ?? ""}". They have: ${types.map(t => t.name).join(", ") || "none"}.`);
    const by = taskModelChoice(type);
    if (!by || sameModel(ctx, asker, by)) return { state: "unavailable", reason: `The editor left ${type.name} with the model running this request: do it yourself.` };
    if (!signedIn(ctx, by)) {
      const computerName = computerNameForModelStatus(ctx, asker.context.fromLinkedComputer);
      const where = computerName ? ` on ${computerName}` : " on this computer";
      const label = by.model ?? by.agent;
      const reason = `${label}, the model the editor chose for ${type.name}, isn't signed in${where}. Tell the editor it isn't available instead of silently doing ${type.name} yourself.`;
      recordHelperUnavailable(ctx, asker, "task", `${label} (${type.name}) isn’t signed in${where}.`);
      return { state: "unavailable", reason };
    }
    const brief = ask.brief?.trim();
    if (!brief) throw badRequest("bad_request", "Say what the model should do in `brief`.");
    const answer = ctx.db.prepare(`SELECT id FROM task_events INDEXED BY task_events_kind
      WHERE task_id IN (${attempts.sql}) AND event_kind = 'answer' ORDER BY rowid DESC LIMIT 1`)
      .get(...attempts.params) as { id: string } | undefined;
    const context = { ...sharedContext(asker), threadId: threadOf(asker), checksTaskId: asker.id,
      handOff: { typeId: type.id, name: type.name, ...(type.description && { description: type.description }), brief, ...(answer && { answerId: answer.id }) } };
    // Never start a second writer beside an active one. Only a completed result for the current answer is reusable.
    run = mine().find(t => t.context.handOff?.typeId === type.id && t.context.handOff.brief === brief &&
      (!FINISHED_TASK.has(t.state) || (t.state === "done" && t.context.handOff.answerId === answer?.id)));
    // An unclaimed job has nothing to restart. A reconnect, by contrast, can already have saved work and a session.
    if (run?.state === "queued" && !run.startedAt && !run.resumeRootId && run.context.handOff?.answerId !== answer?.id) {
      run = saveTask(ctx, { ...run, context: { ...run.context, ...context } });
    }
    if (!run) {
      const tuning = resolvedTuning(ctx, by);
      run = createTask(ctx, {
        projectId: asker.projectId, kind: "hand_off", agent: by.agent as AgentId, model: by.model,
        ...(tuning.effort && { effort: tuning.effort }),
        ...(tuning.serviceTier && { serviceTier: tuning.serviceTier }),
        instruction: brief,
        stagedCutRevision: asker.stagedCutRevision,
        context,
        createdBy: asker.createdBy, wordsRead: true,
      });
      ctx.log(`[hand-off] ${asker.id} started ${run.id}`);
    }
  }
  const by = named(ctx, {
    agent: run.agent,
    ...(run.model && { model: run.model }),
    ...(run.effort && { effort: run.effort }),
    ...(run.serviceTier && { serviceTier: run.serviceTier }),
  });
  const deadline = Date.now() + waitMs;
  for (;;) {
    let current = ctx.repos.tasks.get(run.id);
    // Follow an auto-resumed hand-off retry chain seamlessly.
    const seen = new Set<string>(current ? [current.id] : []);
    while (current?.retryTaskId && !seen.has(current.retryTaskId)) {
      seen.add(current.retryTaskId);
      const next = ctx.repos.tasks.get(current.retryTaskId);
      if (!next) break;
      run = next;
      current = next;
    }
    if (current && FINISHED_TASK.has(current.state)) handOffHeard(ctx, current);
    // One that ended because its model signed out keeps why (`endUnavailableHandOff`).
    if (current?.state === "cancelled" && current.error) return { state: "unavailable", reason: current.error };
    if (!current || current.state === "cancelled") return { state: "failed", handoffId: run.id, error: "The hand-off was stopped.", by };
    if (current.state === "failed") {
      if (ASSISTANT_UNAVAILABLE_REASONS.has(taskFailureReason(current))) {
        const reason = current.error?.trim() || `${by.label ?? by.model ?? by.agent} isn't available right now.`;
        recordHelperUnavailable(ctx, asker, "task", reason);
        return { state: "unavailable", reason };
      }
      return { state: "failed", handoffId: run.id, error: current.error ?? "The model couldn't finish.", by };
    }
    if (current.state === "done") {
      const handOffAttempts = runAttemptIds(current.projectId, runRoot(current));
      const changeIds = ctx.repos.changes.select(
        `project_id = ? AND json_extract(json, '$.handedOff.taskId') IN (${handOffAttempts.sql})`,
        [current.projectId, ...handOffAttempts.params],
        "created_at, rowid",
      ).map(c => c.id);
      return { state: "done", handoffId: run.id, summary: current.summary?.trim() || "It finished without saying what it did.", changeIds, by };
    }
    if (current.state === "queued" && !signedIn(ctx, { agent: current.agent, ...(current.model && { model: current.model }) })) {
      const { ended, reason } = endUnavailableHandOff(ctx, asker, current);
      handOffHeard(ctx, ended);
      return { state: "unavailable", reason };
    }
    if (FINISHED_TASK.has(current.state) || signal?.aborted || Date.now() >= deadline) return { state: "working", handoffId: run.id, by };
    await waitFor(ctx.bus, "ws", Math.min(500, deadline - Date.now()), e => (e.type === "task.updated" && e.task.id === run!.id) || e.type === "host.updated", signal);
  }
}

/** End a hand-off still waiting for a model no computer has signed in now: the editor is told, and it keeps the reason for its request's model. */
export function endUnavailableHandOff(ctx: Ctx, asker: Task, run: Task): { ended: Task; reason: string } {
  const computerName = computerNameForModelStatus(ctx, asker.context.fromLinkedComputer);
  const where = computerName ? ` on ${computerName}` : " on this computer";
  const name = run.context.handOff?.name || "this task";
  const by = named(ctx, { agent: run.agent, ...(run.model && { model: run.model }) });
  const label = by.label ?? by.model ?? by.agent;
  const reason = `${label}, the model the editor chose for ${name}, isn't signed in${where}. Tell the editor it isn't available instead of silently doing ${name} yourself.`;
  // Said first: a request that only waited for this can end with it.
  recordHelperUnavailable(ctx, asker, "task", `${label} (${name}) isn’t signed in${where}.`);
  return { ended: cancelTask(ctx, { ...run, error: reason }), reason };
}

/** The request a hand-off works for, whose edits its saves are. Any other task is its own request. */
export function requestOf(ctx: Ctx, task: Task): Task {
  if (task.kind !== "hand_off" || !task.context.checksTaskId) return task;
  const asker = ctx.repos.tasks.get(task.context.checksTaskId);
  return asker && asker.projectId === task.projectId ? asker : task;
}

/**
 * Run a save as the request's when a hand-off makes it: `run` is given the id of the task that owns what it saves (the
 * request, for a hand-off; the task itself otherwise), and the changes it creates say which model made them.
 */
export function saveAsRequest<T>(ctx: Ctx, taskId: string | undefined, run: (ownerId: string | undefined) => T): T {
  const task = taskId ? ctx.repos.tasks.get(taskId) : undefined;
  if (!task || task.kind !== "hand_off") return run(taskId);
  const asker = requestOf(ctx, task);
  if (asker === task) return run(taskId);
  return handedOffBy.run({ taskId: task.id, requestId: asker.id, name: task.context.handOff?.name ?? "", agent: task.agent, ...(task.model && { model: task.model }) },
    () => run(asker.id));
}
