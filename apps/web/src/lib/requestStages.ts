import { createdMixOf, offersExport, ProgressStage, type Task, type TaskEvent } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { appliedEditSummary } from "../components/review/cutReviewDetails";
import { lengthLabel, plural } from "./format";
import { runNow, STARTING, waitingOnHandOff, type CallTime } from "./runNow";
import { readsPlain } from "./taskActivity";
import { isWorkingTask, noteText } from "./taskRun";

const plain = (text: string) => readsPlain(text) && !/\*\*|^(?:#{1,6}|[-*•]|\d+[.)])\s/u.test(text);
const keyOf = (text: string) => text.trim().replace(/\s+/g, " ").replace(/[.!?…]+$/, "").toLowerCase();

const BOILERPLATE_PROGRESS = [
  /^I[’']m applying the dialogue decisions to the timeline\.?$/i,
  /^Applying the dialogue cuts\.?$/i,
  /^Handed .+ to .+\.?$/i,
  /^(?:Vision|Hearing)\s*·\s*.+$/i,
  /^Review \d+ optional dialogue cuts?\.?$/i,
  /^Proposed change\.?$/i,
  /^Starting the editing agent\.?$/i,
  /^Edit resumed\.?$/i,
];

const DIALOGUE_CUT_BATCH = /^Cut (\d+(?:\.\d+)?) s across (\d+) cuts?\.?$/i;
const DIALOGUE_SINGLE_CUT = /^Cut (\d+(?:\.\d+)?) s at (\d+:\d{2}(?::\d{2})?)\.?$/i;

const CHANGE_PREFIX = /^(?:Applied|Proposed) change chg_[a-z0-9_]+:\s*/i;
const MAX_MILESTONE_CHARS = 110;

function isBoilerplate(text: string) {
  return BOILERPLATE_PROGRESS.some(pattern => pattern.test(text));
}

/** Drop a single trailing period so mixed update notes and edit labels share uniform list punctuation. */
function trimBulletPeriod(text: string): string {
  if (!text.endsWith(".") || text.endsWith("..")) return text;
  if (/(?:^|[\s(])[A-Za-z]\.$/.test(text)) return text;
  return text.slice(0, -1);
}

function clipLine(text: string, max = MAX_MILESTONE_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.55 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, "") + "…";
}

function cleanUpdate(text: string): string | undefined {
  const note = noteText(text);
  if (!note) return undefined;
  const first = note.length > MAX_MILESTONE_CHARS ? note.split(/(?<=[.!?…”"])\s+/u, 1)[0] ?? note : note;
  const line = trimBulletPeriod(clipLine(first));
  if (!line || isBoilerplate(line) || !plain(line)) return undefined;
  return line;
}

function cleanChangeText(text: string, change?: Change): string | undefined {
  if (change && change.state === "proposed" && /^Review \d+ optional dialogue/i.test(change.description)) return undefined;
  const stripped = text.replace(CHANGE_PREFIX, "").replace(/\s+/g, " ").trim();
  let candidate = stripped && !/^Proposed change$/i.test(stripped) ? stripped : undefined;
  if (candidate && (DIALOGUE_CUT_BATCH.test(candidate) || DIALOGUE_SINGLE_CUT.test(candidate)) && change?.batchTitle?.trim()) {
    const title = change.batchTitle.replace(/\s+/g, " ").trim();
    if (title && !isBoilerplate(title) && plain(title)) candidate = title;
  }
  if (!candidate && change) {
    const summary = appliedEditSummary(change).replace(/\s+/g, " ").trim();
    if (summary && !/^No description was saved for this edit\.?$/i.test(summary)) candidate = summary;
  }
  if (!candidate) return undefined;
  const line = trimBulletPeriod(clipLine(candidate));
  if (!line || isBoilerplate(line) || !plain(line)) return undefined;
  return line;
}

export interface ProgressMilestone {
  id: string;
  at?: string;
  text: string;
  kind: "update" | "edit";
  /** How many times this identical milestone happened in the stage (> 1 when collapsed). */
  count?: number;
  /** Internal accumulator when rolling multiple dialogue cut batches into one concise milestone. */
  cutBatch?: { seconds: number; cuts: number };
}

export interface ProgressStageEntry extends ProgressStage {
  key: string;
  /** Model label shown beside a handed-off stage (e.g. "GPT-6.2-Sol"). */
  model?: string;
  milestones: ProgressMilestone[];
  state: "working" | "done" | "failed" | "stopped";
  /** Current live step for a handed-off stage while it is working. */
  live?: string;
  handOffId?: string;
}

export interface HandOffProgressInput {
  task: Task;
  model?: string;
  events: readonly TaskEvent[];
}

export interface RequestProgress {
  stages: ProgressStageEntry[];
  /** Concise milestones recorded before any stage was named (or on a run with no named stages). */
  looseMilestones: ProgressMilestone[];
  /** True when the parent task itself still needs a trailing active row after finished hand-offs. */
  parentFinishing: boolean;
  /** Total milestone count across stages and loose milestones (for concise history labels). */
  totalUpdates: number;
}

interface InternalStage {
  key: string;
  stage: string;
  model?: string;
  stageResult?: string;
  milestones: ProgressMilestone[];
  seenChangeIds: Set<string>;
  handOff?: HandOffProgressInput;
  editCount: number;
}

function appendMilestone(list: ProgressMilestone[], next: Omit<ProgressMilestone, "count" | "cutBatch">) {
  // Roll raw "Cut 73.04 s across 11 cuts" / "Cut 4.2 s at 2:05" fallbacks into one clean human-readable milestone per stage.
  const cutMatch = next.kind === "edit" ? DIALOGUE_CUT_BATCH.exec(next.text) : null;
  const singleCutMatch = !cutMatch && next.kind === "edit" ? DIALOGUE_SINGLE_CUT.exec(next.text) : null;
  if (cutMatch || singleCutMatch) {
    const secs = Number((cutMatch ?? singleCutMatch)![1]);
    const cuts = cutMatch ? Number(cutMatch[2]) : 1;
    const atSpot = singleCutMatch?.[2];
    if (Number.isFinite(secs) && Number.isFinite(cuts) && cuts > 0) {
      const idx = list.findIndex(item => !!item.cutBatch);
      const prev = idx >= 0 ? list[idx]!.cutBatch! : { seconds: 0, cuts: 0 };
      const totalSeconds = prev.seconds + secs;
      const totalCuts = prev.cuts + cuts;
      const label = totalCuts === 1 && atSpot
        ? `Removed ${lengthLabel(totalSeconds)} at ${atSpot}`
        : `Removed ${lengthLabel(totalSeconds)} in ${plural(totalCuts, "cut")}`;
      const rolled: ProgressMilestone = {
        id: idx >= 0 ? list[idx]!.id : next.id,
        at: next.at ?? (idx >= 0 ? list[idx]!.at : undefined),
        text: label,
        kind: "edit",
        cutBatch: { seconds: totalSeconds, cuts: totalCuts },
      };
      if (idx >= 0) list.splice(idx, 1);
      list.push(rolled);
      return;
    }
  }
  const k = keyOf(next.text);
  if (!k) return;
  const idx = list.findIndex(item => keyOf(item.text) === k);
  if (idx >= 0) {
    const existing = list[idx]!;
    const updated: ProgressMilestone = {
      ...existing,
      at: next.at ?? existing.at,
      kind: existing.kind === "edit" || next.kind === "edit" ? "edit" : "update",
      count: (existing.count ?? 1) + 1,
    };
    list.splice(idx, 1);
    list.push(updated);
    return;
  }
  list.push(next);
}

function extractHandOffMilestones(
  handOff: HandOffProgressInput,
  changes: readonly Change[],
): { milestones: ProgressMilestone[]; stageResult?: string; editCount: number } {
  const milestones: ProgressMilestone[] = [];
  const seenChangeIds = new Set<string>();
  let stageResult: string | undefined;
  let editCount = 0;

  for (const event of handOff.events) {
    if (event.type === "log" && event.data?.kind === "editor_progress") {
      if (event.data.scanPage || typeof event.data.reviewCounter === "string" || offersExport(event) || createdMixOf(event)) continue;
      if (typeof event.data.stageResult === "string") {
        const res = event.data.stageResult.trim();
        if (res && plain(res) && res.length <= 120) stageResult = res;
      }
      const text = cleanUpdate(event.text);
      if (text) appendMilestone(milestones, { id: event.id ?? `u_${milestones.length}_${text}`, at: event.at, text, kind: "update" });
      continue;
    }
    if (event.type === "change") {
      const changeId = typeof event.data?.changeId === "string" ? event.data.changeId : undefined;
      if (changeId && seenChangeIds.has(changeId)) continue;
      if (changeId) seenChangeIds.add(changeId);
      const change = changeId ? changes.find(c => c.id === changeId) : undefined;
      const text = cleanChangeText(event.text, change);
      if (text) {
        editCount++;
        appendMilestone(milestones, { id: event.id ?? changeId ?? `c_${milestones.length}_${text}`, at: event.at, text, kind: "edit" });
      }
    }
  }

  // Fallback for finished or partially loaded hand-offs whose full event log wasn't fetched yet.
  for (const change of changes) {
    if (change.handedOff?.taskId !== handOff.task.id || seenChangeIds.has(change.id)) continue;
    seenChangeIds.add(change.id);
    const text = cleanChangeText(change.description, change);
    if (text) {
      editCount++;
      appendMilestone(milestones, { id: change.id, at: change.createdAt, text, kind: "edit" });
    }
  }

  return { milestones, stageResult, editCount };
}

function handOffResult(handOff: HandOffProgressInput, stageResult: string | undefined, milestones: readonly ProgressMilestone[], editCount: number): string | undefined {
  if (stageResult) return stageResult;
  const kindName = handOff.task.context.handOff?.name?.trim() || "Handed-off edit";
  const kindLower = kindName.toLowerCase();
  if (handOff.task.state === "failed") return "Couldn’t finish.";
  if (handOff.task.state === "cancelled") return "Stopped.";
  if (handOff.task.state !== "done") return undefined;
  if (editCount === 1) {
    const only = milestones.find(m => m.kind === "edit");
    if (only) return /[.!?…]$/.test(only.text) ? only.text : `${only.text}.`;
  }
  if (editCount > 1) {
    return kindLower.endsWith("edits") ? `Saved ${editCount} ${kindLower}.` : `Saved ${editCount} ${kindLower} edits.`;
  }
  if (handOff.task.summary) {
    const plainSummary = cleanUpdate(handOff.task.summary);
    if (plainSummary) return /[.!?…]$/.test(plainSummary) ? plainSummary : `${plainSummary}.`;
  }
  return `Finished ${kindLower}.`;
}

function eventTime(at?: string): number | undefined {
  if (!at) return undefined;
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? ms : undefined;
}

/** One request, including its resumes. Only a posted result earns a check when the next stage starts.
 * A tool call, a plan or a bare heading is never evidence that anything finished. */
export function requestStages(events: readonly TaskEvent[], earlier: readonly (readonly TaskEvent[] | undefined)[] = []): ProgressStage[] {
  const stages = new Map<string, ProgressStage>();
  for (const history of [...earlier, events]) {
    for (const event of history ?? []) {
      if (event.type !== "log" || event.data?.kind !== "editor_progress" || !event.data.stage) continue;
      const parsed = ProgressStage.safeParse(event.data);
      if (!parsed.success || !plain(parsed.data.stage)) continue;
      const { stage, stageResult } = parsed.data;
      const key = keyOf(stage);
      if (!key) continue;
      const previous = stages.get(key);
      const result = stageResult && plain(stageResult) && keyOf(stageResult) !== key ? stageResult : previous?.stageResult;
      // Revisiting a stage makes it current again, with just its latest result.
      stages.delete(key);
      stages.set(key, { stage: previous?.stage ?? stage, stageResult: result });
    }
  }
  const all = [...stages.values()];
  return all.filter((s, i) => s.stageResult || i === all.length - 1);
}

/**
 * Full concise progress timeline for an open conversation: named stages, chronological hand-offs,
 * and plain-English milestones (updates and saved edits) for both active and finished runs.
 */
export function requestProgress({
  events,
  earlier = [],
  changes = [],
  handOffs = [],
  working,
  callTime,
}: {
  events: readonly TaskEvent[];
  earlier?: readonly (readonly TaskEvent[] | undefined)[];
  changes?: readonly Change[];
  handOffs?: readonly HandOffProgressInput[];
  working: boolean;
  callTime?: CallTime;
}): RequestProgress {
  const allParentEvents: TaskEvent[] = [];
  for (const history of [...earlier, events]) {
    if (history) allParentEvents.push(...history);
  }

  // Sort hand-offs chronologically and interleave them at their start times alongside parent events.
  const sortedHandOffs = [...handOffs].sort((a, b) =>
    (eventTime(a.task.startedAt ?? a.task.createdAt) ?? Infinity) - (eventTime(b.task.startedAt ?? b.task.createdAt) ?? Infinity));

  const stages = new Map<string, InternalStage>();
  let currentKey: string | undefined;
  const looseMilestones: ProgressMilestone[] = [];
  const seenLooseChanges = new Set<string>();
  const handOffChangeIds = new Set(changes.filter(c => c.handedOff?.taskId && handOffs.some(h => h.task.id === c.handedOff?.taskId)).map(c => c.id));

  const attachHandOff = (handOff: HandOffProgressInput) => {
    const name = handOff.task.context.handOff?.name?.trim() || "Handed-off edit";
    const key = keyOf(name) || handOff.task.id;
    const { milestones, stageResult: reported, editCount } = extractHandOffMilestones(handOff, changes);
    const result = handOffResult(handOff, reported, milestones, editCount);
    const existing = stages.get(key);
    if (existing) {
      stages.delete(key);
      const merged: InternalStage = {
        ...existing,
        model: handOff.model ?? existing.model,
        stageResult: result ?? existing.stageResult,
        handOff,
        editCount: existing.editCount + editCount,
      };
      for (const m of milestones) appendMilestone(merged.milestones, m);
      stages.set(key, merged);
    } else {
      stages.set(key, {
        key,
        stage: name,
        model: handOff.model,
        stageResult: result,
        milestones,
        seenChangeIds: new Set(),
        handOff,
        editCount,
      });
    }
    currentKey = key;
  };

  let nextHandOff = 0;
  for (const event of allParentEvents) {
    const at = eventTime(event.at);
    while (nextHandOff < sortedHandOffs.length && at !== undefined) {
      const hoTime = eventTime(sortedHandOffs[nextHandOff]!.task.startedAt ?? sortedHandOffs[nextHandOff]!.task.createdAt);
      if (hoTime !== undefined && hoTime <= at) {
        attachHandOff(sortedHandOffs[nextHandOff]!);
        nextHandOff++;
      } else {
        break;
      }
    }

    if (event.type === "log" && event.data?.kind === "editor_progress") {
      if (event.data.scanPage || typeof event.data.reviewCounter === "string" || offersExport(event) || createdMixOf(event)) continue;
      if (event.data.stage) {
        const parsed = ProgressStage.safeParse(event.data);
        if (parsed.success && plain(parsed.data.stage)) {
          const { stage, stageResult } = parsed.data;
          const key = keyOf(stage);
          if (key) {
            const previous = stages.get(key);
            const result = stageResult && plain(stageResult) && keyOf(stageResult) !== key ? stageResult : previous?.stageResult;
            stages.delete(key);
            const entry: InternalStage = previous
              ? { ...previous, stageResult: result }
              : { key, stage, stageResult: result, milestones: [], seenChangeIds: new Set(), editCount: 0 };
            stages.set(key, entry);
            currentKey = key;
            const update = cleanUpdate(event.text);
            if (update && keyOf(update) !== key && (!result || keyOf(update) !== keyOf(result))) {
              appendMilestone(entry.milestones, { id: event.id ?? `u_${entry.milestones.length}_${update}`, at: event.at, text: update, kind: "update" });
            }
          }
          continue;
        }
      }
      const update = cleanUpdate(event.text);
      if (update) {
        const target = currentKey ? stages.get(currentKey) : undefined;
        if (target && !target.handOff) {
          if (keyOf(update) !== target.key && (!target.stageResult || keyOf(update) !== keyOf(target.stageResult))) {
            appendMilestone(target.milestones, { id: event.id ?? `u_${target.milestones.length}_${update}`, at: event.at, text: update, kind: "update" });
          }
        } else if (!target) {
          appendMilestone(looseMilestones, { id: event.id ?? `lu_${looseMilestones.length}_${update}`, at: event.at, text: update, kind: "update" });
        }
      }
      continue;
    }

    if (event.type === "change") {
      const changeId = typeof event.data?.changeId === "string" ? event.data.changeId : undefined;
      if (changeId && handOffChangeIds.has(changeId)) continue;
      const change = changeId ? changes.find(c => c.id === changeId) : undefined;
      const text = cleanChangeText(event.text, change);
      if (!text) continue;
      const target = currentKey ? stages.get(currentKey) : undefined;
      if (target && !target.handOff) {
        if (changeId && target.seenChangeIds.has(changeId)) continue;
        if (changeId) target.seenChangeIds.add(changeId);
        target.editCount++;
        appendMilestone(target.milestones, { id: event.id ?? changeId ?? `c_${target.milestones.length}_${text}`, at: event.at, text, kind: "edit" });
      } else if (!target) {
        if (changeId && seenLooseChanges.has(changeId)) continue;
        if (changeId) seenLooseChanges.add(changeId);
        appendMilestone(looseMilestones, { id: event.id ?? changeId ?? `lc_${looseMilestones.length}_${text}`, at: event.at, text, kind: "edit" });
      }
    }
  }

  while (nextHandOff < sortedHandOffs.length) {
    attachHandOff(sortedHandOffs[nextHandOff]!);
    nextHandOff++;
  }

  const rawList = [...stages.values()];
  // Preserve honesty: non-final bare headings with no result, no edits, and no hand-off don't earn a check.
  const kept = rawList.filter((item, i) =>
    item.stageResult || item.handOff || item.editCount > 0 || (working && i === rawList.length - 1));

  const parentWaiting = working && waitingOnHandOff(events);
  const anyActiveHandOff = kept.some(item => item.handOff && isWorkingTask(item.handOff.task.state));

  const built: ProgressStageEntry[] = kept.map((item, i) => {
    const isLast = i === kept.length - 1;
    const ho = item.handOff;
    let state: ProgressStageEntry["state"];
    let live: string | undefined;

    if (ho) {
      if (isWorkingTask(ho.task.state) || ho.task.state === "queued") {
        state = "working";
        const kindLower = item.stage.toLowerCase();
        live = runNow(ho.events, undefined, callTime) ?? (ho.task.state === "claimed" || ho.task.state === "queued" ? STARTING : `Working on ${kindLower}`);
      } else if (ho.task.state === "failed") {
        state = "failed";
      } else if (ho.task.state === "cancelled") {
        state = "stopped";
      } else {
        state = "done";
      }
    } else if (working && isLast && !(anyActiveHandOff && parentWaiting)) {
      state = "working";
    } else if (item.stageResult || item.editCount > 0) {
      state = "done";
    } else {
      state = "stopped";
    }

    // If a completed stage saved edits without posting an explicit stageResult, summarize cleanly.
    const onlyEdit = item.editCount === 1 ? item.milestones.find(m => m.kind === "edit")?.text : undefined;
    const fallbackResult = !item.stageResult && state === "done" && item.editCount > 0
      ? (onlyEdit
          ? (/[.!?…]$/.test(onlyEdit) ? onlyEdit : `${onlyEdit}.`)
          : item.editCount === 1
            ? "Saved 1 edit."
            : `Saved ${item.editCount} edits.`)
      : item.stageResult;

    // Filter out milestones that exactly duplicate the stage title or its displayed result.
    const resultKey = fallbackResult ? keyOf(fallbackResult) : "";
    const milestones = item.milestones.filter(m => {
      const mk = keyOf(m.text);
      return mk !== item.key && mk !== resultKey;
    });

    return {
      key: item.key,
      stage: item.stage,
      ...(item.model && { model: item.model }),
      ...(fallbackResult && { stageResult: fallbackResult }),
      milestones,
      state,
      ...(live && { live }),
      ...(ho && { handOffId: ho.task.id }),
    };
  });

  // If the request is still working, has stages, and NONE of them is currently active (e.g. a hand-off finished
  // and the parent is wrapping up without opening a new stage), signal that the parent needs a trailing live row.
  const parentFinishing = working && built.length > 0 && !built.some(s => s.state === "working");
  const totalUpdates = built.reduce((sum, s) => sum + s.milestones.length, 0) + looseMilestones.length;

  return { stages: built, looseMilestones, parentFinishing, totalUpdates };
}

/** A stage update can repeat its heading or result. The ring still shows work is ongoing. */
export function stageActivity(current: ProgressStage, words: string) {
  const key = keyOf(words);
  if (!key || key === keyOf(current.stage) || key === keyOf(current.stageResult ?? "") || !plain(words)) return;
  return words;
}
