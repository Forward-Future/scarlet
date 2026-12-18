import { DEFAULT_RESULT_CHARS } from "@scarlet/shared";
import { json, notePreparing, raceTimeout, text, unmeasured, type ToolResult } from "./tool-result.js";

type JoinReading = Record<string, unknown>;
type Run = (publish: (index: number, reading: JoinReading, inspected?: () => void) => void) => Promise<ToolResult | void>;

interface JoinJob {
  done: Promise<ToolResult | void>;
  inspections: Map<number, () => void>;
  readings: (JoinReading | undefined)[];
  missed: Map<string, string>;
  finished?: number;
}

/**
 * The longest list of checked joins dialogue_check_join returns whole, in characters, when no harness-specific
 * resultChars is given. Claude Code withholds a tool result over 25,000 tokens, and agy spills past ~10,200 chars.
 */
const JOIN_LIST_CHARS = DEFAULT_RESULT_CHARS;

/** Compact the response that is being delivered. Keep the original measurements for later collection. */
function joinList(job: JoinJob, version: string, pending: boolean, maxChars: number) {
  const joins: JoinReading[] = job.readings.map(reading => reading ? { ...reading } : { status: "pending" });
  const header = pending ? { version, status: "measuring",
    pendingCuts: job.readings.flatMap((reading, i) => reading ? [] : [i]), retryAfterSeconds: 5,
    next: "Repeat the same arguments on the returned version after 5 seconds to collect the remaining readings." } : { version };
  const acknowledge = () => {
    for (const [i, inspected] of job.inspections) {
      if (joins[i]?.audio) { inspected(); job.inspections.delete(i); }
    }
  };
  const whole = JSON.stringify({ ...header, joins });
  if (whole.length <= maxChars) { acknowledge(); return text(whole); }
  // A speech reading that failed says so on every join. Said once, with the cuts it is about, it takes nothing away.
  const unread = new Map<string, number[]>();
  for (const [i, join] of joins.entries()) {
    for (const reason of join.unreadJoinAudio as string[] | undefined ?? []) unread.set(reason, [...unread.get(reason) ?? [], i]);
    delete join.unreadJoinAudio;
  }
  // Reasons that differ from cut to cut, as ones naming a temporary file do, take up to a quarter of the result: the
  // first few say what went wrong. The rest are counted, and their cuts named below, to be checked again.
  const reasons = [...unread].map(([reason, cuts]) => ({ reason, cuts }));
  let told = reasons.length;
  while (told > 1 && JSON.stringify(reasons.slice(0, told)).length > maxChars / 4) told--;
  const untold = reasons.slice(told);
  const said = reasons.length ? { ...header, unreadJoinAudio: reasons.slice(0, told), ...(untold.length && { unreadJoinAudioLeftOut: untold.length }) } : header;
  // A longer list would not reach the model inline, so it gives up its bulk: the words around each join, then
  // the readings at its edges. Joins with both edges on quiet give theirs up first, since nothing about them is
  // left to judge, then the others from the end of the list. Every join keeps its status and its range, and the
  // result names each one that came back without some of it, for the agent to check again in a shorter list.
  const short = new Set(untold.flatMap(({ cuts }) => cuts));
  // Counted as if every join were named, so what goes back is never longer than this.
  let size = JSON.stringify({ ...said, joins, evidenceLeftOut: joins.map((_, i) => i) }).length;
  const settled = (join: JoinReading) => join.status === "unchanged" || join.status === "snapped";
  for (const [field, quiet] of [
    ["nearbyWords", true], ["audio", true], ["alternativeWordRanges", true],
    ["nearbyWords", false], ["audio", false], ["alternativeWordRanges", false],
    ["acousticRetakeContinuity", true], ["acousticRetakeContinuity", false],
    ["partialWordRepeat", true], ["partialWordRepeat", false],
    // Under tighter harness budgets (e.g. Gemini's 9,000 chars), a large batch can still exceed maxChars after
    // dropping the bulk fields above. Shed prose/echo fields on clean joins first so status and range always fit.
    ["notes", true], ["words", true], ["sourceRange", true], ["removes", true], ["plays", true], ["reason", true],
    ["notes", false], ["words", false], ["sourceRange", false], ["removes", false], ["plays", false],
    ["originalRange", true], ["originalRange", false],
  ] as const) {
    for (let i = joins.length - 1; i >= 0 && size > maxChars; i--) {
      const join = joins[i]!;
      if (!(field in join) || settled(join) !== quiet) continue;
      // The value, its name in quotes, the colon and the comma.
      size -= JSON.stringify(join[field]).length + field.length + 4;
      delete join[field];
      short.add(i);
    }
  }
  // Still too long, the last joins keep only their status and range, and the first all they have left. Where even those
  // don't fit, as with a long list of ranges that can't be checked, the list stops at the last one that does.
  for (let i = joins.length - 1; i >= 0 && size > maxChars; i--) {
    const { status, start, end, error } = joins[i]!, bare = { status, start, end };
    const over = JSON.stringify(joins[i]).length - JSON.stringify(bare).length;
    if (error !== undefined || !over) continue;
    joins[i] = bare;
    size -= over;
    short.add(i);
  }
  while (joins.length > 1 && size > maxChars) {
    size -= JSON.stringify(joins.pop()).length + 1;
    short.add(joins.length);
  }
  acknowledge();
  return json({ ...said, joins, ...(short.size && { evidenceLeftOut: [...short].sort((a, b) => a - b) }) });
}

/** A slow join check survives individual MCP calls in this session. Deliver its final reading once so a
 * later independent check gets fresh transcript, scan and audio evidence, even on the same timeline. */
export class JoinChecks {
  private readonly jobs = new Map<string, JoinJob>();
  constructor(private readonly maxChars = JOIN_LIST_CHARS) {}

  async collect(key: string, version: string, count: number, run: Run, waitMs: number): Promise<ToolResult> {
    for (const [id, job] of this.jobs) {
      if (job.finished !== undefined && Date.now() - job.finished > 10 * 60_000) this.jobs.delete(id);
    }
    let job = this.jobs.get(key);
    if (!job) {
      if (this.jobs.size >= 16) {
        const oldest = [...this.jobs].filter(([, j]) => j.finished !== undefined).sort((a, b) => a[1].finished! - b[1].finished!)[0];
        if (oldest) this.jobs.delete(oldest[0]);
        else {
          notePreparing();
          return json({ status: "busy", version, next: "Other join checks are still running. Collect one of those checks, then retry this one." });
        }
      }
      const readings = Array<JoinReading | undefined>(count).fill(undefined);
      const missed = new Map<string, string>();
      const inspections = new Map<number, () => void>();
      const done = unmeasured.run(missed, () => run((index, reading, inspected) => {
        readings[index] = reading;
        if (inspected) inspections.set(index, inspected);
      }));
      const entry: JoinJob = { done, readings, missed, inspections };
      this.jobs.set(key, entry);
      job = entry;
      // Keep errors for the polling caller too. Removing a failed job here would silently start it again.
      const finish = () => { entry.finished = Date.now(); };
      void done.then(finish, finish);
    }
    const pending = Symbol("still measuring");
    try {
      const result = await raceTimeout(job.done, waitMs, pending);
      for (const [what, why] of job.missed) unmeasured.getStore()?.set(what, why);
      if (typeof result === "symbol") {
        notePreparing();
        return joinList(job, version, true, this.maxChars);
      }
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      if (!result) return joinList(job, version, false, this.maxChars);
      // The single-cut response includes all of its audio evidence.
      job.inspections.get(0)?.();
      job.inspections.delete(0);
      return result;
    } catch (err) {
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      throw err;
    }
  }
}
