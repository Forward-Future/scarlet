import { useEffect, useMemo, useState } from "react";
import { heldForFiles, locatedSpot, projectQueue, requestText, type FilesOnTheWay, type QueueHold, type QueueWait, type SpotRangeMapper, type Task } from "@scarlet/shared";
import type { Change, TimeRange } from "@scarlet/timeline";
import { clock, pct } from "../../lib/format";
import { waitingToStart } from "../../lib/requestRuns";
import type { OpenPass } from "./types";
import { useFilesOnTheWay } from "./workspaceHooks";

/** Plain label for a newly submitted spot/range request in Working, without repeating its leading timecode. */
export function pendingSpotLabel(task: Task): string {
  const raw = requestText(task).trim();
  const stripped = raw.replace(/^\d+:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*[–-]\s*\d+:\d{2}(?::\d{2})?(?:\.\d+)?)?\s+/, "").trim();
  if (!stripped) return raw || "New edit";
  return `${stripped.charAt(0).toUpperCase()}${stripped.slice(1)}`;
}
/** How long a request nothing holds back reads "Starting…" before it says it waits for an agent to be free. */
export const STARTING_MS = 15_000;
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
/** A request's words cut to a short name, for "Starts after “Tighten the pacing…”". */
function shortName(text: string, max = 28): string {
  const words = text.trim().replace(/\s+/g, " ");
  return `“${words.length > max ? `${words.slice(0, max - 1).trimEnd()}…` : words}”`;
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

function afterRequest(hold: QueueHold, next: boolean, at: number | undefined, cutName: QueueOptions["cutName"]): Status {
  const { task } = hold;
  const time = at !== undefined ? clock(at) : undefined;
  const name = task.context.reviewRepair ? "final review" : time ?? cutName(task.context) ?? shortName(pendingSpotLabel(task));
  const wholeAhead = !locatedSpot(task) && task.context.editIndex === undefined && task.context.cutIndex === undefined;
  return {
    word: time && hold.why !== "same-thread" ? `After ${time}` : next ? "Up next" : "Queued",
    short: time ? `After ${time}` : hold.running ? "After the current edit" : "After an earlier edit",
    line: task.context.reviewRepair && hold.why === "review-overlap"
      ? "Waiting for final review to finish fixing this part of the video."
      : `Starts after ${name}${holdReason(hold, wholeAhead)}`,
  };
}

function requestStatus(task: Task, now: number, wait: Wait | undefined, files: FilesOnTheWay[]): Status | undefined {
  if (task.rewordingUntil && Date.parse(task.rewordingUntil) > now) return undefined;
  if (wait) return wait.question && wait.words ? { word: wait.words, short: wait.words, line: wait.hint } : undefined;
  if (task.retryAfter) return { word: "Reconnecting…", short: "Reconnecting…", line: "Connection lost. Trying again…" };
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

  // Change “Starting…” to “Waiting for an agent” even when nothing else redraws the workspace.
  const [now, setNow] = useState(() => Date.now());
  let nextEnd: number | undefined;
  for (const task of unblocked) {
    const end = startingUntil(task);
    if (end > now && (nextEnd === undefined || end < nextEnd)) nextEnd = end;
  }
  useEffect(() => {
    if (nextEnd === undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, nextEnd - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [nextEnd]);

  const times = useMemo(() => new Map(spots.map(s => [s.task.id, (s.range ?? s.original).start])), [spots]);
  const byId = new Map<string, { wait?: Wait; status?: Status; waitingForFiles: boolean }>();
  if (!paused) for (const { task, hold, wait } of blockers.values()) {
    if (task.heldAfterFailures) {
      byId.set(task.id, { status: { word: "On hold", short: "On hold", line: "On hold after repeated failures. Resume when you’re ready." }, waitingForFiles: false });
      continue;
    }
    const awaited = hold || wait ? [] : heldForFiles(task, files);
    const status = hold
      ? afterRequest(hold, nextQueuedId === task.id, times.get(hold.task.id) ?? locatedSpot(hold.task)?.start, cutName)
      : requestStatus(task, now, wait, awaited);
    byId.set(task.id, { wait, status, waitingForFiles: awaited.length > 0 });
  }
  // Only new requests have queued bubbles. Keep the chat actions stable while their explanations are unchanged.
  const words = new Map(queued.map(t => [t.id, byId.get(t.id)?.status?.word]));
  const queueStatusKey = queued.map(t => `${t.id}:${byId.get(t.id)?.status?.line ?? ""}`).join("|");
  const transfer = !files.length ? undefined
    : queued.some(task => byId.get(task.id)?.waitingForFiles) ? "queued" as const : "pending" as const;
  const queueHint = (id: string) => {
    const entry = byId.get(id);
    if (!entry) return undefined;
    return entry.status?.line ?? entry.wait?.hint ?? "Waiting for you to finish editing this request.";
  };
  return { queued, byId, transfer, queueHint, nextQueuedId, queuedWord: (id: string) => words.get(id), queueStatusKey };
}
