import { auditionRange } from "@scarlet/render";
import { taskCapabilities, canHear, inspectSelectedModels, isHandOff, isLearnFromVideo, isProjectEditTask, mediaModelKey, parseModelSetting, workspaceCapabilities, WATCH_SECONDS, WATCH_SLOWEST, watchPlays, type AgentHost, type AgentId, type Listener, type ListenResult, type Task, type WatchResult } from "@scarlet/shared";
import { mergeRanges, timelineDuration } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { waitFor } from "../events.js";
import { resolveBranchHeader } from "./branches.js";
import { resolveTimeline } from "./timeline.js";
import { taskFailureReason } from "../telemetry/failureReason.js";
import { helperUsed, mediaHelperFor, sameHelper } from "./helperModels.js";
import { effectiveRenderLimits } from "./machine.js";
import { WATCH_LOW_MEMORY } from "./pictureWork.js";
import { computerNameForModelStatus, hostsWithOnline, recordHelperUnavailable } from "./modelValidation.js";
import { runAttemptIds, runRoot } from "./runAttempts.js";
import { requireActiveAttempt } from "./taskAttempt.js";
import { ASSISTANT_UNAVAILABLE_REASONS, FINISHED_TASK, cancelTask, createTask, limitedNow, mayTryHelperAgain } from "./tasks.js";

/** The passage a request wants heard, and what it wants to know of it: a recording's own seconds, or the edit's. */
export interface ListenAsk {
  mediaId?: string;
  version?: string;
  learnSessionId?: string;
  learnVideoId?: string;
  from: number;
  to: number;
  voice?: "me" | "other voices";
  question: string;
  /** It only writes down what is said (`heardSlips`). */
  verbatim?: true;
}

/**
 * Whether a helper's reply is an answer. A run that finished with nothing to say is closed by its host as "Done.", and a
 * helper that couldn't open the file says so on its first line: neither is something it heard or saw, so neither is
 * handed back as one, nor kept for the next ask of the same passage.
 */
export function heardAnswer(summary: string | null | undefined, expected: "HEARD" | "SEEN" = "HEARD"): { answer: string; heard?: true } | { error: string } {
  const answer = summary?.trim() ?? "";
  if (!answer || /^done\.?$/i.test(answer)) return { error: "The helper finished without an answer." };
  const first = answer.split("\n", 1)[0]!.trim();
  if (/^(?:NOT HEARD|NOT SEEN)\b/i.test(first)) return { error: answer.replace(/^(?:NOT HEARD|NOT SEEN)[:.\s-]*/i, "").trim() || "The helper couldn't open the clip." };
  // A free-form error (or the other medium's answer) must never be cached as a successful inspection.
  const observation = answer.slice(first.length).trim();
  const withSound = expected === "SEEN" && first === "SEEN AND HEARD";
  if ((!withSound && first !== expected) || !observation || /^(?:NOT HEARD|NOT SEEN)\b|^done\.?$/i.test(observation)) return { error: "The helper did not confirm playback." };
  return withSound ? { answer: observation, heard: true } : { answer: observation };
}

/** Require both the helper's acknowledgement and delivery of the passage it was asked to inspect.
 * A WAV can arrive in several calls. Ignore other targets, voices, speeds and media channels. */
export function helperAnswer(ctx: Ctx, task: Task): ReturnType<typeof heardAnswer> {
  const { watchCheck: watch, listenCheck: listen } = task.context;
  const ask = watch ?? listen;
  const answer = heardAnswer(task.summary, watch ? "SEEN" : "HEARD");
  if ("error" in answer) return answer;
  if (!ask || task.kind !== "listen_check") return { error: "No playback was requested." };
  const rows = ctx.db.prepare(`SELECT json_extract(json, '$.data') AS data FROM task_events
    WHERE task_id = ? AND json_extract(json, '$.data.kind') = 'helper_delivery'`).all(task.id) as { data: string }[];
  const sampled = watch && taskCapabilities(task).sampledVision;
  const parts = rows.flatMap(row => {
    const d = JSON.parse(row.data);
    if (d.mediaId !== ask.mediaId || d.version !== ask.version || d.learnSessionId !== ask.learnSessionId ||
        d.learnVideoId !== ask.learnVideoId || d.voice !== listen?.voice || (d.slow ?? 1) !== (watch?.slow ?? 1) ||
        (watch && (sampled ? d.frames !== true : d.video !== true)) || ((!watch || answer.heard) && (d.audio !== true || (!sampled && (d.slow ?? 1) > 1)))) return [];
    return Number.isFinite(d.from) && Number.isFinite(d.to) && d.to > d.from ? [{ start: d.from, end: d.to }] : [];
  });
  // The prompt gives inline audio calls in milliseconds.
  if (!mergeRanges(parts).some(r => r.start <= ask.from + 0.0005 && r.end >= ask.to - 0.0005)) {
    return { error: "The helper did not receive the whole requested passage." };
  }
  return sampled ? { ...answer, answer: `From timestamped frames (motion between frames is unverified): ${answer.answer}` } : answer;
}

/**
 * The model that hears for this request, when the request's own model can't hear and a host the editor has online
 * has one signed in that can. None for a request whose model hears itself: it plays the recording with its own tools.
 * Work handed to another model goes by the same rule, on the model it was handed to.
 */
export function listenerFor(ctx: Ctx, task: Task, getHosts?: () => readonly AgentHost[]): Listener | undefined {
  if (!isProjectEditTask(task) && !isHandOff(task) && !isLearnFromVideo(task)) return undefined;
  const env = (ctx.options.env ?? process.env).SCARLET_AGENT_CAPS;
  if (canHear(workspaceCapabilities(taskCapabilities(task, env)))) return undefined;
  return mediaHelperFor(ctx, "listening", getHosts);
}

function helperUnavailableReason(ctx: Ctx, asker: Task, role: "vision" | "hearing"): string {
  const setting = role === "vision" ? ctx.settings().watching : ctx.settings().listening;
  if (setting === "off") return role === "vision" ? "The editor turned vision off." : "The editor turned listening off.";
  const hosts = hostsWithOnline(ctx);
  const computerName = computerNameForModelStatus(ctx, asker.context.fromLinkedComputer);
  const report = inspectSelectedModels({
    hosts,
    main: { agent: asker.agent, ...(asker.model && { model: asker.model }) },
    settings: ctx.settings(),
    computerName,
  });
  const issue = report.activeHelperIssues.find((i) => i.role === role);
  if (issue) return issue.message;
  return role === "vision"
    ? "No model that watches video is signed in on this computer."
    : "No model that can hear is signed in on this computer.";
}

// Capture the input identity at the time of the request. Looking up an earlier version
// with today's files would let a replacement recording pass for the one actually played.
function editPlaybackKey(ctx: Ctx, asker: Task, version: string, ask: ListenAsk | WatchAsk) {
  if (!ctx.repos.versions.exists(asker.projectId, version)) return;
  const project = askersMix(ctx, asker);
  const range = auditionRange({ start: ask.from, end: ask.to }, project.settings.fps);
  return ctx.renders.withSources(project.id, version, () =>
    ctx.renders.inspectionKey(ctx.repos.projects.withMedia(project), version, range), { ranges: [range], settings: project.settings });
}

function previousCheck(ctx: Ctx, asker: Task, helper: Listener, kind: "listenCheck" | "watchCheck",
  ask: ListenAsk & WatchAsk, playbackKey: string | undefined, again: boolean) {
  // A lookup on a linked drive can outlive the request that asked for it.
  if (ask.version && asker.startedAt) requireActiveAttempt(ctx, { taskId: asker.id, startedAt: asker.startedAt }, asker.projectId);
  const attempts = runAttemptIds(asker.projectId, runRoot(asker));
  return ctx.repos.tasks.select(
    `project_id = ? AND kind = 'listen_check' AND json_extract(json, '$.context.checksTaskId') IN (${attempts.sql})`,
    [asker.projectId, ...attempts.params],
    "created_at DESC, rowid DESC",
  ).find(task => {
    const prior: (ListenAsk & WatchAsk) | undefined = task.context[kind];
    if (!prior || !sameHelper(task, helper) || task.state === "cancelled" || task.state === "failed" ||
        prior.mediaId !== ask.mediaId || prior.learnSessionId !== ask.learnSessionId || prior.learnVideoId !== ask.learnVideoId ||
        prior.voice !== ask.voice || prior.verbatim !== ask.verbatim || (prior.slow ?? 1) !== (ask.slow ?? 1) || prior.question.trim() !== ask.question.trim()) return false;
    if (prior.version || ask.version) {
      // An unfinished helper remains pinned to its own cut. Only a confirmed answer to
      // exactly this question about exactly this interval can carry across a save.
      if (!prior.version || !ask.version || prior.from !== ask.from || prior.to !== ask.to ||
          task.context.playbackKey !== playbackKey) return false;
      if (prior.version !== ask.version && (!playbackKey || task.state !== "done")) return false;
    } else if (Math.abs(prior.from - ask.from) >= 0.0005 || Math.abs(prior.to - ask.to) >= 0.0005) return false;
    return !FINISHED_TASK.has(task.state) || (!again && task.state === "done" && "answer" in helperAnswer(ctx, task));
  });
}

/**
 * If this request's most recent finished listen/watch check on `helper` already failed because the assistant itself is
 * signed out, missing, incompatible, rate-limited, or missing the chosen model, stop spawning new checks on it until it
 * may be tried again. A limit counts whichever request met it. Given a check that was `stopped`, say whether that failure is why: one from before it isn't.
 */
function unavailableFromPriorFailure(ctx: Ctx, asker: Task, helper: Listener, fallback: string,
  { stopped, automaticListen }: { stopped?: Task; automaticListen?: boolean } = {}): string | undefined {
  const attempts = runAttemptIds(asker.projectId, runRoot(asker));
  const recent = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'listen_check' AND json_extract(json, '$.context.checksTaskId') IN (${attempts.sql}) AND agent = ? AND state IN ('done', 'failed')`,
    [asker.projectId, ...attempts.params, helper.agent],
    "created_at DESC, rowid DESC",
  );
  // A local server can spend minutes retrying one offline request. After two
  // failed checks, let it recover before automatically starting another on this run.
  if (automaticListen && (helper.agent === "ollama" || helper.agent === "lmstudio")) {
    const last = recent.filter(task => task.context.listenCheck && task.context.checksTaskId === asker.id && sameHelper(task, helper))
      .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? "")).slice(0, 2);
    const now = Date.now();
    if (last.length === 2 && last.every((task, i) => task.state === "failed" && task.finishedAt &&
      now - Date.parse(task.finishedAt) < (i === 0 ? 60_000 : 10 * 60_000) &&
      ["network", "provider_error"].includes(taskFailureReason(task)))) return fallback;
  }
  const limited = limitedNow(ctx, helper.agent, helper.model);
  if (limited && (!stopped || limited.finishedAt! >= stopped.createdAt!)) return limited.error?.trim() || fallback;
  const latest = recent[0];
  if (!latest || latest.state !== "failed") return undefined;
  const reason = taskFailureReason(latest);
  if (!ASSISTANT_UNAVAILABLE_REASONS.has(reason)) return undefined;
  if (reason === "model_unavailable" && latest.model && helper.model && latest.model !== helper.model) return undefined;
  if (stopped ? latest.finishedAt! < stopped.createdAt! : mayTryHelperAgain(latest)) return undefined;
  return latest.error?.trim() || fallback;
}

/**
 * A length read off a rounded figure overshoots by a hair, and the clip made of such a stretch stops where the footage
 * does (routes/inspection.ts). Ask only for what there is, to the last whole millisecond, as the helper is told its times.
 * A stretch with less than `least` left to play gets no clip, so no helper is asked and it is refused here in the same words.
 */
function toTheEnd<T extends { from: number; to: number }>(ask: T, what: string, length: number | undefined, least: number): T {
  if (!length) return ask;
  if (ask.from >= length - least) throw badRequest("outside", `${what} is ${+length.toFixed(2)} s long: choose a stretch that starts before it ends.`);
  return { ...ask, to: Math.min(ask.to, Math.floor(length * 1000 + 1e-6) / 1000) };
}

/**
 * Have a model that hears listen to a passage for a request whose own model can't, and wait up to `waitMs` for what it
 * heard. The listening is a short run of its own (a listen_check), beside the request and outside the project's queue,
 * that plays the passage and answers the question in words. Asked again for the same passage and question, the request
 * gets the answer already given, or waits on the run already listening. `pick` names the listener: the closing check has
 * the edit heard for a request whose own model hears too, by one that hasn't read its transcript.
 */
export async function listenFor(ctx: Ctx, askerId: string, ask: ListenAsk, waitMs: number, again = false, signal?: AbortSignal,
  pick: (asker: Task) => Listener | undefined = asker => listenerFor(ctx, asker)): Promise<ListenResult> {
  const asker = ctx.repos.tasks.get(askerId);
  if (!asker || (!isProjectEditTask(asker) && !isHandOff(asker) && !isLearnFromVideo(asker))) throw badRequest("invalid_task", "Only a request that edits or studies video can ask for a passage to be heard.");
  const isLearnTarget = Boolean(ask.learnSessionId && ask.learnVideoId);
  if (!isLearnTarget && !!ask.mediaId === !!ask.version) throw badRequest("bad_request", "Choose a recording (mediaId) or a version of the edit, not both.");
  let what: string;
  if (isLearnTarget) {
    const session = ctx.repos.learnSessions.get(ask.learnSessionId!);
    const video = session?.videos.find(v => v.id === ask.learnVideoId);
    if (!session || !video || video.status !== "ready") throw badRequest("invalid_media", "That reference video is not ready to listen to.");
    if (video.hasAudio === false) throw badRequest("no_audio", `Reference video "${video.name}" has no sound.`);
    what = video.name;
  } else if (ask.mediaId) {
    const media = ctx.repos.projects.getMedia(ask.mediaId);
    if (!media || media.projectId !== asker.projectId) throw badRequest("invalid_media", `Media ${ask.mediaId} is not in this project.`);
    if (media.hasAudio === false) throw badRequest("no_audio", `Media ${ask.mediaId} has no sound.`);
    ask = toTheEnd(ask, "This recording", media.duration, 0.01);
    what = media.name ?? media.id;
  } else {
    // The edit as it stands now, pinned, so the run hears what the request asked about though the edit moves on: the
    // request's own mix, which may not be the one open in the editor.
    const timeline = resolveTimeline(ctx, askersMix(ctx, asker), ask.version === "head" ? undefined : ask.version);
    ask = toTheEnd({ ...ask, version: timeline.version }, "The edit", timelineDuration(timeline), 0.01);
    what = "the edit";
  }
  const listener = pick(asker);
  if (!listener) {
    const reason = helperUnavailableReason(ctx, asker, "hearing");
    if (parseModelSetting(mediaModelKey(ctx.settings().listening ?? "auto"))) recordHelperUnavailable(ctx, asker, "hearing", reason);
    return { state: "unavailable", reason };
  }
  const playbackKey = ask.version ? await editPlaybackKey(ctx, asker, ask.version, ask) : undefined;
  let check = previousCheck(ctx, asker, listener, "listenCheck", ask, playbackKey, again);
  if (!check) {
    const blocked = unavailableFromPriorFailure(ctx, asker, listener, "The model that listens isn't available right now.", { automaticListen: !again });
    if (blocked) {
      recordHelperUnavailable(ctx, asker, "hearing", blocked);
      return { state: "unavailable", reason: blocked };
    }
    check = createTask(ctx, {
      projectId: asker.projectId, kind: "listen_check", agent: listener.agent as AgentId, model: listener.model,
      effort: listener.effort, serviceTier: listener.serviceTier,
      instruction: `Hear ${what} from ${ask.from} s to ${ask.to} s`,
      context: { checksTaskId: asker.id, ...mixOf(asker), playbackKey, listenCheck: { ...(ask.mediaId && { mediaId: ask.mediaId }), ...(ask.version && { version: ask.version }), ...(ask.learnSessionId && { learnSessionId: ask.learnSessionId }), ...(ask.learnVideoId && { learnVideoId: ask.learnVideoId }), from: ask.from, to: ask.to, ...(ask.voice && { voice: ask.voice }), question: ask.question.trim(), ...(ask.verbatim && { verbatim: true as const }) } },
      createdBy: asker.createdBy,
    });
    ctx.log(`[listen] ${asker.id} requested audio from ${ask.learnVideoId ?? ask.mediaId ?? ask.version} ${ask.from}–${ask.to} s as ${check.id}`);
  }
  const by = helperUsed(ctx, check);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const now = ctx.repos.tasks.get(check.id);
    if (!now || now.state === "cancelled") {
      const blocked = unavailableFromPriorFailure(ctx, asker, listener, "The model that listens isn't available right now.", { stopped: check });
      if (blocked) {
        recordHelperUnavailable(ctx, asker, "hearing", blocked);
        return { state: "unavailable", reason: blocked };
      }
      return { state: "failed", error: "The listening was stopped.", by };
    }
    if (now.state === "failed") {
      if (ASSISTANT_UNAVAILABLE_REASONS.has(taskFailureReason(now))) {
        const reason = now.error?.trim() || "The model that listens isn't available right now.";
        recordHelperUnavailable(ctx, asker, "hearing", reason);
        return { state: "unavailable", reason };
      }
      return { state: "failed", error: now.error ?? "The model that listens couldn't finish.", by };
    }
    if (now.state === "done") {
      const heard = helperAnswer(ctx, now);
      return "answer" in heard ? { state: "heard", answer: heard.answer, by } : { state: "failed", error: heard.error, by };
    }
    // If the helper signed out while this check waited in the queue, fail fast instead of hanging until deadline.
    if (now.state === "queued" && !pick(asker)) {
      cancelTask(ctx, now);
      const reason = helperUnavailableReason(ctx, asker, "hearing");
      recordHelperUnavailable(ctx, asker, "hearing", reason);
      return { state: "unavailable", reason };
    }
    if (FINISHED_TASK.has(now.state) || signal?.aborted || Date.now() >= deadline) return { state: "listening", by };
    // Woken as the listen's state or host availability changes; read again every half second for one another engine runs.
    await waitFor(ctx.bus, "ws", Math.min(500, deadline - Date.now()), e => (e.type === "task.updated" && e.task.id === check.id) || e.type === "host.updated", signal);
  }
}

/**
 * The mix a request edits, which a helper beside it works in too: a clip edited in the background while the editor has
 * another mix open hears and watches its own latest version, in its own shape. All 14 helpers of an interview's six
 * background clips were filed under the mix open in the editor (2026-11-30).
 */
function askersMix(ctx: Ctx, asker: Task) {
  if (!ctx.repos.projects.header(asker.projectId)) throw badRequest("invalid_task", "The project is gone.");
  return resolveBranchHeader(ctx, asker.projectId, asker.context.branch);
}
const mixOf = (asker: Task): Pick<Task["context"], "branch"> => asker.context.branch ? { branch: asker.context.branch } : {};

/** The stretch a request wants watched, and what it wants to know of it: a recording's own seconds, or the edit's. */
export interface WatchAsk {
  mediaId?: string;
  version?: string;
  learnSessionId?: string;
  learnVideoId?: string;
  from: number;
  to: number;
  /** How many times slower it plays, for a closer look. */
  slow?: number;
  question: string;
}

/**
 * The model that watches video for this request, when the request's own model can't and a host the editor has online
 * has one signed in that can. Follows the editor's Vision setting (`watching`, `chooseWatcher`).
 */
export function watcherFor(ctx: Ctx, task: Task, getHosts?: () => readonly AgentHost[]): Listener | undefined {
  if (!isProjectEditTask(task) && !isHandOff(task) && !isLearnFromVideo(task)) return undefined;
  const env = (ctx.options.env ?? process.env).SCARLET_AGENT_CAPS;
  const caps = workspaceCapabilities(taskCapabilities(task, env));
  if (caps.videoFiles && caps.files) return undefined;
  return mediaHelperFor(ctx, "watching", getHosts);
}

/**
 * Automatic review uses the lead when it can watch and hear, otherwise the Vision model when available,
 * then the lead with the tools it has.
 */
export function reviewerFor(ctx: Ctx, task: Task): Listener {
  const env = (ctx.options.env ?? process.env).SCARLET_AGENT_CAPS;
  const caps = workspaceCapabilities(taskCapabilities(task, env));
  // The request's own model reviews at the effort and tier the editor chose for it.
  const own: Listener = { agent: task.agent, ...(task.model && { model: task.model }), ...(task.effort && { effort: task.effort }),
    ...(task.serviceTier && { serviceTier: task.serviceTier }) };
  if (caps.videoFiles && caps.files && canHear(caps)) return own;
  return mediaHelperFor(ctx, "watching") ?? own;
}

/**
 * Have a model that watches video watch a stretch for a request whose own model can't, and wait up to `waitMs` for what
 * it saw. It is a listen_check run with `watchCheck`, beside the request and outside the project's queue, that opens a
 * clip of the stretch (`watch_video`) and answers the question in words. Asked again for the same stretch and question,
 * the request gets the answer already given, or waits on the run already watching.
 */
export async function watchFor(ctx: Ctx, askerId: string, ask: WatchAsk, waitMs: number, again = false, signal?: AbortSignal): Promise<WatchResult> {
  const asker = ctx.repos.tasks.get(askerId);
  if (!asker || (!isProjectEditTask(asker) && !isHandOff(asker) && !isLearnFromVideo(asker))) throw badRequest("invalid_task", "Only a request that edits or studies video can ask for a stretch to be watched.");
  const isLearnTarget = Boolean(ask.learnSessionId && ask.learnVideoId);
  if (!isLearnTarget && ask.mediaId && ask.version) throw badRequest("bad_request", "Choose a recording (mediaId) or a version of the edit, not both.");
  const slow = Math.round(ask.slow ?? 1);
  if (!(slow >= 1 && slow <= WATCH_SLOWEST)) throw badRequest("bad_request", `Slow it by 1 to ${WATCH_SLOWEST} times.`);
  if (!(ask.to > ask.from) || watchPlays({ ...ask, slow }) > WATCH_SECONDS + 0.05) throw badRequest("bad_range", `Choose a stretch that plays for up to ${WATCH_SECONDS / 60} minutes.`);
  let what: string;
  if (isLearnTarget) {
    const session = ctx.repos.learnSessions.get(ask.learnSessionId!);
    const video = session?.videos.find(v => v.id === ask.learnVideoId);
    if (!session || !video || video.status !== "ready") throw badRequest("invalid_media", "That reference video is not ready to watch.");
    what = video.name;
  } else if (ask.mediaId) {
    const media = ctx.repos.projects.getMedia(ask.mediaId);
    if (!media || media.projectId !== asker.projectId) throw badRequest("invalid_media", `Media ${ask.mediaId} is not in this project.`);
    if (media.kind !== "video") throw badRequest("no_video", `Media ${ask.mediaId} has no picture to watch.`);
    ask = toTheEnd(ask, "This recording", media.duration, 0.05);
    what = media.name ?? media.id;
  } else {
    // The edit as it stands now, pinned, so the run watches what the request asked about though the edit moves on: the
    // request's own mix, which may not be the one open in the editor.
    const timeline = resolveTimeline(ctx, askersMix(ctx, asker), ask.version);
    ask = toTheEnd({ ...ask, version: timeline.version }, "The edit", timelineDuration(timeline), 0.05);
    what = "the edit";
  }
  const watcher = watcherFor(ctx, asker);
  if (!watcher) {
    const reason = helperUnavailableReason(ctx, asker, "vision");
    if (parseModelSetting(mediaModelKey(ctx.settings().watching ?? "auto"))) recordHelperUnavailable(ctx, asker, "vision", reason);
    return { state: "unavailable", reason };
  }
  const playbackKey = ask.version ? await editPlaybackKey(ctx, asker, ask.version, ask) : undefined;
  let check = previousCheck(ctx, asker, watcher, "watchCheck", { ...ask, slow }, playbackKey, again);
  // Learn plays its own reference files. Project checks need the same headroom as the
  // picture reader. A completed answer or a model already viewing a clip needs no new read.
  const lowMemory = () => !isLearnTarget && effectiveRenderLimits(ctx.settings()).lowMemory;
  const waitingForClip = (id: string) => lowMemory() && !ctx.db.prepare(`SELECT 1 FROM task_events
    WHERE task_id = ? AND json_extract(json, '$.data.kind') = 'helper_delivery' LIMIT 1`).get(id);
  const paused = (): WatchResult => {
    const current = ctx.repos.tasks.get(asker.id);
    if (current && !FINISHED_TASK.has(current.state)) recordHelperUnavailable(ctx, current, "vision", WATCH_LOW_MEMORY);
    return { state: "unavailable", reason: WATCH_LOW_MEMORY };
  };
  if (!check) {
    const blocked = unavailableFromPriorFailure(ctx, asker, watcher, "The model that watches video isn't available right now.");
    if (blocked) {
      recordHelperUnavailable(ctx, asker, "vision", blocked);
      return { state: "unavailable", reason: blocked };
    }
    if (lowMemory()) return paused();
    check = createTask(ctx, {
      projectId: asker.projectId, kind: "listen_check", agent: watcher.agent as AgentId, model: watcher.model,
      effort: watcher.effort, serviceTier: watcher.serviceTier,
      instruction: `Watch ${what} from ${ask.from} s to ${ask.to} s${slow > 1 ? `, ${slow} times slower` : ""}`,
      context: { checksTaskId: asker.id, ...mixOf(asker), playbackKey, watchCheck: { ...(ask.mediaId && { mediaId: ask.mediaId }), ...(ask.version && { version: ask.version }), ...(ask.learnSessionId && { learnSessionId: ask.learnSessionId }), ...(ask.learnVideoId && { learnVideoId: ask.learnVideoId }), from: ask.from, to: ask.to, ...(slow > 1 && { slow }), question: ask.question.trim() } },
      createdBy: asker.createdBy,
    });
    ctx.log(`[watch] ${asker.id} requested pictures from ${ask.mediaId ?? ask.version} ${ask.from}–${ask.to} s as ${check.id}`);
  }
  const by = helperUsed(ctx, check);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const now = ctx.repos.tasks.get(check.id);
    if (!now || now.state === "cancelled") {
      const blocked = unavailableFromPriorFailure(ctx, asker, watcher, "The model that watches video isn't available right now.", { stopped: check });
      if (blocked) {
        recordHelperUnavailable(ctx, asker, "vision", blocked);
        return { state: "unavailable", reason: blocked };
      }
      return { state: "failed", error: "The watching was stopped.", by };
    }
    if (now.state === "failed") {
      if (ASSISTANT_UNAVAILABLE_REASONS.has(taskFailureReason(now))) {
        const reason = now.error?.trim() || "The model that watches video isn't available right now.";
        recordHelperUnavailable(ctx, asker, "vision", reason);
        return { state: "unavailable", reason };
      }
      return { state: "failed", error: now.error ?? "The model that watches couldn't finish.", by };
    }
    if (now.state === "queued" && !watcherFor(ctx, asker)) {
      cancelTask(ctx, now);
      const reason = helperUnavailableReason(ctx, asker, "vision");
      recordHelperUnavailable(ctx, asker, "vision", reason);
      return { state: "unavailable", reason };
    }
    // A claimed helper may still be waiting for its first clip. Don't spend the
    // full tool timeout waiting or suggest a fresh watch if it couldn't open one.
    if (waitingForClip(now.id)) return paused();
    if (now.state === "done") {
      const seen = helperAnswer(ctx, now);
      return "answer" in seen ? { state: "seen", ...seen, by } : { state: "failed", error: seen.error, by };
    }
    if (FINISHED_TASK.has(now.state) || signal?.aborted || Date.now() >= deadline) return { state: "watching", by };
    await waitFor(ctx.bus, "ws", Math.min(500, deadline - Date.now()), e => (e.type === "task.updated" && e.task.id === check.id) || e.type === "host.updated", signal);
  }
}
