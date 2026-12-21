import { useEffect, useMemo, useState } from "react";
import { heldForFiles, isAsideTask, locatedSpot, projectQueue, requestText, type FilesOnTheWay, type QueueHold, type QueueWait, type SpotRangeMapper, type Task } from "@scarlet/shared";
import type { Change, TimeRange } from "@scarlet/timeline";
import { clock, pct } from "../../lib/format";
import { reconnectingUntil, STARTING_MS, waitingToStart } from "../../lib/requestRuns";
import type { OpenPass } from "./types";
import { useFilesOnTheWay } from "./workspaceHooks";

/** Plain label for a newly submitted spot/range request in Working, without repeating its leading timecode. */
export function pendingSpotLabel(task: Task): string {
  const raw = requestText(task).trim();
  const stripped = raw.replace(/^\d+:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*[–-]\s*\d+:\d{2}(?::\d{2})?(?:\.\d+)?)?\s+/, "").trim();
  if (!stripped) return raw || "New edit";
  return `${stripped.charAt(0).toUpperCase()}${stripped.slice(1)}`;
}
export { STARTING_MS };
/** Why a request waits for the one it starts after, said after its name ("Starts after 2:44, which …"). */
function holdReason(hold: QueueHold, wholeAhead: boolean): string {
  switch (hold.why) {
    case "review-overlap": return ", because final review needs to fix this part of the video";
    case "review-unknown": return ", because the final review fixes may overlap this edit";
    case "same-edit": return ", which is about the same edit";
    case "same-thread": return ", which it follows on from";
    case "nearby": return hold.running ? ", which is working close by" : ", which is close by";
    case "whole-video": return !wholeAhead ? ", since this one is about the whole video"
      : hold.running ? ", which is working on the whole video" : ", which is about the whole video";
  }
}
const SHORT_LABEL_MAX = 28;
const LEADING_SKILL_RE = /^\/[a-z0-9][a-z0-9-]*(?=\s|[,.;:!?]|$)/i;
const TRAILING_PUNCT_RE = /[,.;:!?–—\s]+$/;

/** A request's words cut to a short name, for "Starts after “Tighten the pacing…”". */
function shortName(text: string, max = SHORT_LABEL_MAX): string {
  const words = text.trim().replace(/\s+/g, " ");
  return `“${words.length > max ? `${words.slice(0, max - 1).trimEnd()}…` : words}”`;
}

/** Trim long prose on a word boundary for a compact status label when multiple whole-video edits must stay distinct. */
function clipWords(text: string, max = SHORT_LABEL_MAX): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= max) return `“${clean}”`;
  let cut = clean.slice(0, max - 1);
  if (!/\s/.test(clean[max - 1] ?? "")) {
    const space = cut.lastIndexOf(" ");
    if (space >= 12) cut = cut.slice(0, space);
  }
  const trimmed = cut.replace(TRAILING_PUNCT_RE, "").trimEnd();
  return `“${trimmed || cut.trimEnd()}…”`;
}

const isWholeScope = (task: Task) =>
  !locatedSpot(task) && task.context.editIndex === undefined && task.context.cutIndex === undefined;

const sameBranch = (a: Task, b: Task) => (a.context.branch ?? "main") === (b.context.branch ?? "main");

/**
 * Compact "After …" target for a blocker without a single mapped time:
 * final review, a short cut/edit name, a leading /skill name (even with a long paragraph),
 * a short prompt, or undefined for a long prompt when one plain fallback is unambiguous.
 */
function compactBlocker(task: Task, cutName: QueueOptions["cutName"], ambiguous: boolean): string | undefined {
  if (task.context.reviewRepair) return "final review";
  const cut = cutName(task.context)?.trim().replace(/\s+/g, " ");
  if (cut) return cut.length <= SHORT_LABEL_MAX ? cut : ambiguous ? clipWords(cut) : undefined;
  const raw = requestText(task).trim();
  const skill = LEADING_SKILL_RE.exec(raw)?.[0];
  if (skill && skill.length <= SHORT_LABEL_MAX) return skill;
  const title = raw === "Make first cut" ? "First edit" : pendingSpotLabel(task).replace(/\s+/g, " ");
  if (title.length <= SHORT_LABEL_MAX) return `“${title}”`;
  return ambiguous ? clipWords(title) : undefined;
}

const startingUntil = (task: Task) => Date.parse(task.createdAt ?? "") + STARTING_MS;

interface QueueOptions {
  projectId: string;
  tasks: readonly Task[];
  changes: readonly Change[];
  rootOf: (task: Task) => string;
  mapSpot: SpotRangeMapper;
  paused?: boolean;
  drafting?: boolean;
  pass?: OpenPass;
  spots: readonly { task: Task; original: TimeRange; range?: TimeRange }[];
  cutName: (context: Task["context"]) => string | undefined;
}

interface Wait {
  hint: string;
  words?: string;
  question?: Task;
  review?: boolean;
}

// A pass with all its calls made waits for Scarlet to finish checking it. The editor has nothing left to do.
function describeWait(wait: QueueWait | undefined, answeredPassId?: string): Wait | undefined {
  if (!wait) return undefined;
  if (wait.kind === "review" && wait.change.id !== answeredPassId) {
    return { words: "Waits for your calls", hint: "Starts once you’ve made your calls on the dialogue pass", review: true };
  }
  if (wait.kind === "question") {
    return { words: "Answer Scarlet first", hint: "Starts once you’ve answered Scarlet", question: wait.task };
  }
  return { hint: "Starts when Scarlet finishes what it’s on" };
}

// The row in Working, the shorter line under a chat bubble and its full explanation on hover.
interface Status { word: string; short: string; line: string }

function afterRequest(hold: QueueHold, next: boolean, at: number | undefined, cutName: QueueOptions["cutName"], ambiguous: boolean): Status {
  const { task } = hold;
  const time = at !== undefined ? clock(at) : undefined;
  const name = task.context.reviewRepair ? "final review" : time ?? cutName(task.context) ?? shortName(pendingSpotLabel(task));
  const wholeAhead = isWholeScope(task);
  const fallback = hold.running ? "After the current edit" : "After an earlier edit";
  const target = time ?? compactBlocker(task, cutName, ambiguous);
  const after = target ? `After ${target}` : fallback;
  return {
    word: hold.why !== "same-thread" ? after : next ? "Up next" : "Queued",
    short: hold.why !== "same-thread" ? after : time ? `After ${time}` : fallback,
    line: task.context.reviewRepair && hold.why === "review-overlap"
      ? "Waiting for final review to finish fixing this part of the video."
      : `Starts after ${name}${holdReason(hold, wholeAhead)}`,
  };
}

function requestStatus(task: Task, now: number, wait: Wait | undefined, files: FilesOnTheWay[]): Status | undefined {
  if (task.rewordingUntil && Date.parse(task.rewordingUntil) > now) return undefined;
  if (wait) return wait.question && wait.words ? { word: wait.words, short: wait.words, line: wait.hint } : undefined;
  if (now < reconnectingUntil(task)) return { word: "Reconnecting…", short: "Reconnecting…", line: "Connection lost. Trying again…" };
  if (files.length) {
    const total = files.reduce((sum, f) => sum + f.total, 0), sent = files.reduce((sum, f) => sum + f.sent, 0);
    return { word: "Waiting for files", short: total ? `Waiting for files · ${pct(Math.min(sent / total, 0.99))}` : "Waiting for files",
      line: "Starts once the files you chose have arrived from your other computer" };
  }
  return now < startingUntil(task) ? { word: "Starting…", short: "Starting…", line: "Starting…" }
    : { word: "Waiting for an agent", short: "Waiting for an agent", line: "Waiting for an agent to be free" };
}

/** The engine decides which requests can start. Describe its answers once for both Working and the chat.
 * A resumed request keeps its original conversation, so it needs a status even when it has no queued bubble. */
export function useWorkspaceQueue({ projectId, tasks, changes, rootOf, mapSpot, paused, drafting, pass, spots, cutName }: QueueOptions) {
  const queue = useMemo(() => projectQueue(tasks, changes, mapSpot), [tasks, changes, mapSpot]);
  const queued = useMemo(() => queue.ordered().filter(t => waitingToStart(t) && rootOf(t) === t.id), [queue, rootOf]);
  const answeredPassId = pass && !pass.calls.some(c => c.state === "open") ? pass.change.id : undefined;
  const blockers = useMemo(() => new Map(tasks.filter(t => t.state === "queued").map(task => [task.id, {
    task, hold: queue.hold(task), wait: describeWait(queue.wait(task), answeredPassId),
  }])), [tasks, queue, answeredPassId]);

  const first = queued[0];
  const nextQueuedId = !paused && first && !first.heldAfterFailures && !blockers.get(first.id)?.wait?.words ? first.id : undefined;
  const unblocked = paused ? [] : queued.filter(task => {
    const reason = blockers.get(task.id);
    return !task.heldAfterFailures && !reason?.hold && !reason?.wait;
  });
  const files = useFilesOnTheWay(projectId, drafting || unblocked.some(task => heldForFiles(task, [{ since: "" }]).length));

  // Change “Starting…” and “Reconnecting…” to “Waiting for an agent” even when nothing else redraws the workspace.
  const [now, setNow] = useState(() => Date.now());
  let nextEnd: number | undefined;
  for (const end of [...unblocked.map(startingUntil), ...[...blockers.values()].map(({ task }) => reconnectingUntil(task))]) {
    if (end > now && (nextEnd === undefined || end < nextEnd)) nextEnd = end;
  }
  useEffect(() => {
    if (nextEnd === undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, nextEnd - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [nextEnd]);

  const times = new Map(spots.map(s => [s.task.id, (s.range ?? s.original).start]));
  const runningWhole = tasks.filter(t => t.projectId === projectId && t.kind !== "transcribe" && !isAsideTask(t)
    && (t.state === "claimed" || t.state === "running") && !t.context.reviewRepair && isWholeScope(t));
  const queuedWhole = queued.filter(t => !t.context.reviewRepair && isWholeScope(t));
  const byId = new Map<string, { wait?: Wait; status?: Status; waitingForFiles: boolean }>();
  if (!paused) for (const { task, hold, wait } of blockers.values()) {
    if (task.heldAfterFailures) {
      byId.set(task.id, { status: { word: "On hold", short: "On hold", line: "On hold after repeated failures. Resume when you’re ready." }, waitingForFiles: false });
      continue;
    }
    const awaited = hold || wait ? [] : heldForFiles(task, files);
    const ambiguous = !!hold && (hold.running
      ? runningWhole.filter(t => sameBranch(t, hold.task)).length > 1
      : queuedWhole.filter(t => sameBranch(t, hold.task) && t.id !== task.id).length > 1);
    const status = hold
      ? afterRequest(hold, nextQueuedId === task.id, times.get(hold.task.id) ?? locatedSpot(hold.task)?.start, cutName, ambiguous)
      : requestStatus(task, now, wait, awaited);
    byId.set(task.id, { wait, status, waitingForFiles: awaited.length > 0 });
  }
  // Only new requests have queued bubbles. Keep the chat actions stable while their explanations are unchanged.
  const words = new Map(queued.map(t => [t.id, byId.get(t.id)?.status?.word]));
  const queueStatusKey = queued.map(t => {
    const status = byId.get(t.id)?.status;
    return `${t.id}:${status?.word ?? ""}:${status?.short ?? ""}:${status?.line ?? ""}`;
  }).join("|");
  const transfer = !files.length ? undefined
    : queued.some(task => byId.get(task.id)?.waitingForFiles) ? "queued" as const : "pending" as const;
  const queueHint = (id: string) => {
    const entry = byId.get(id);
    if (!entry) return undefined;
    return entry.status?.line ?? entry.wait?.hint ?? "Waiting for you to finish editing this request.";
  };
  return { queued, byId, transfer, queueHint, nextQueuedId, queuedWord: (id: string) => words.get(id), queueStatusKey };
}
