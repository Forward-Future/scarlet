import { afterEach, describe, expect, it, vi } from "vitest";
import { Task } from "@scarlet/shared";
import { createProject, newId, type TranscriptSegment } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { openDb, type Db } from "../db.js";
import { createRepos } from "../repo/index.js";
import { claimTranscriptionWork, openTranscriptionWork } from "../services/transcriptionWork.js";
import { savedWindows } from "./seams.js";

function seg(words: Array<[string, number, number]>): TranscriptSegment {
  return {
    id: newId("seg"),
    start: words[0]![1],
    end: words.at(-1)![2],
    text: words.map(w => w[0]).join(" "),
    words: words.map(([text, start, end]) => ({ text, start, end })),
  };
}

const wordsOf = (segments: readonly TranscriptSegment[]) => segments.flatMap(s => s.words.map(w => w.text));

function expectStrictlyIncreasing(throughs: readonly number[], start = -Infinity) {
  let prev = start;
  for (const value of throughs) {
    expect(value).toBeGreaterThan(prev);
    prev = value;
  }
}

describe("savedWindows and transcription_chunks persistence", () => {
  const dbs: Db[] = [];

  afterEach(() => {
    while (dbs.length) dbs.pop()!.close();
  });

  function openWork(mediaId: string, duration: number) {
    const db = openDb(":memory:");
    dbs.push(db);
    const repos = createRepos(db);
    const project = repos.projects.insert(createProject("Test"));
    repos.projects.putMedia(project.id, { id: mediaId, kind: "audio", name: "rec.wav", path: "rec.wav", duration }, "ready");
    const task = repos.tasks.put(Task.parse({
      id: `task_${mediaId}`,
      projectId: project.id,
      kind: "transcribe",
      agent: "api",
      instruction: "Transcribe rec.wav",
      state: "running",
      context: { mediaId },
      createdBy: { type: "scarlet", name: "Scarlet" },
      createdAt: new Date(0).toISOString(),
    }));
    const ctx = { db, repos } as unknown as Ctx;
    claimTranscriptionWork(ctx, mediaId, task);
    const identity = "whispercpp:test";
    const reopen = () => openTranscriptionWork(ctx, task, identity, () => {});
    const throughs = () => (db.prepare("SELECT through FROM transcription_chunks WHERE media_id = ? ORDER BY through").all(mediaId) as Array<{ through: number }>).map(r => r.through);
    return { db, reopen, throughs };
  }

  function trackSaves(work: ReturnType<ReturnType<typeof openWork>["reopen"]>, duration: number, extra?: { modelLabel?: string; beforeSave?: (through: number) => void }) {
    const live = [...work.recognition.result.segments];
    const save = vi.fn((through: number, segments: TranscriptSegment[]) => {
      extra?.beforeSave?.(through);
      work.recognition.save(through, { language: "en", ...(extra?.modelLabel ? { modelLabel: extra.modelLabel } : {}), segments }, through / duration);
      live.push(...segments);
    });
    const windows = savedWindows(work.recognition.through, save);
    const savedThroughs = () => save.mock.calls.map(([through]) => through);
    return { live, save, windows, savedThroughs };
  }

  it("persists final-chunk overlap collisions and unclamped hand-overs in one atomic save without dropping tail words", () => {
    // Final-chunk overlap collision: duration=122, chunk 1 [0..120], chunk 2 [120..122] last=true, matched word ends at 122.0.
    const { reopen, throughs } = openWork("m_final", 122);
    const { live, save, windows, savedThroughs } = trackSaves(reopen(), 122, { modelLabel: "whisper" });

    expect(windows.add([
      seg([["intro", 10, 11]]),
      seg([["before", 115, 116], ["edge", 121.6, 122.0]]),
    ], 0, 120, false)).toBe(112);
    expect(save).toHaveBeenCalledTimes(1);

    expect(windows.add([
      seg([["edge", 121.6, 122.0], ["tail", 122.0, 122.0]]),
    ], 120, 122, true)).toBe(122);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![0]).toBe(122);
    expect(wordsOf(save.mock.calls[1]![1])).toEqual(["before", "edge", "tail"]);
    expectStrictlyIncreasing(savedThroughs(), 0);
    expect(wordsOf(live)).toEqual(["intro", "before", "edge", "tail"]);

    const resumed = reopen();
    expect(resumed.recognition.through).toBe(122);
    expect(resumed.fraction).toBe(1);
    expect(wordsOf(resumed.recognition.result.segments)).toEqual(["intro", "before", "edge", "tail"]);
    expect(throughs()).toEqual([112, 122]);

    // Unclamped hand-over past duration (e.g. cloud provider returning a word ending after seam=duration).
    const unclamped = openWork("m_unclamped", 122);
    const u = trackSaves(unclamped.reopen(), 122);
    expect(u.windows.add([seg([["start", 5, 6]]), seg([["overshoot", 121.8, 122.4]])], 0, 120, false)).toBe(112);
    expect(u.save).toHaveBeenCalledTimes(1);

    expect(u.windows.add([seg([["overshoot", 121.8, 122.4], ["end", 122.5, 122.8]])], 120, 122, true)).toBe(122);
    expect(u.save).toHaveBeenCalledTimes(2);
    expect(u.save.mock.calls[1]![0]).toBe(122);
    expect(wordsOf(u.save.mock.calls[1]![1])).toEqual(["overshoot", "end"]);
    expectStrictlyIncreasing(u.savedThroughs(), 0);
    expect(wordsOf(u.live)).toEqual(["start", "overshoot", "end"]);

    const uResumed = unclamped.reopen();
    expect(uResumed.recognition.through).toBe(122);
    expect(uResumed.fraction).toBe(1);
    expect(wordsOf(uResumed.recognition.result.segments)).toEqual(["start", "overshoot", "end"]);
    expect(unclamped.throughs()).toEqual([112, 122]);
  });

  it("keeps the final window atomic on interruption so resuming preserves all trailing words", () => {
    const { reopen, throughs } = openWork("m_interrupt", 122);
    let failOnce = true;
    const firstRun = trackSaves(reopen(), 122, {
      beforeSave(through) {
        if (through === 122 && failOnce) {
          failOnce = false;
          throw new Error("interrupted");
        }
      },
    });

    expect(firstRun.windows.add([
      seg([["intro", 10, 11]]),
      seg([["edge", 120.2, 120.8]]),
    ], 0, 120, false)).toBe(112);

    const finalChunk = [seg([["edge", 119.6, 120.0], ["tail", 120.15, 120.55], ["end", 120.8, 121.5]])];
    expect(() => firstRun.windows.add(finalChunk, 120, 122, true)).toThrow("interrupted");

    // No partial commit at 120.8: DB remains at through = 112.
    expect(throughs()).toEqual([112]);
    expect(firstRun.save).toHaveBeenCalledTimes(2);
    expectStrictlyIncreasing(firstRun.savedThroughs(), 0);

    // Reopen from persisted state and replay from the saved checkpoint (112).
    const resumedWork = reopen();
    expect(resumedWork.recognition.through).toBe(112);
    const secondRun = trackSaves(resumedWork, 122);
    expect(secondRun.windows.add(finalChunk, resumedWork.recognition.through, 122, true)).toBe(122);

    expect(secondRun.save).toHaveBeenCalledTimes(1);
    expectStrictlyIncreasing(secondRun.savedThroughs(), 112);
    expect(wordsOf(secondRun.live)).toEqual(["intro", "edge", "tail", "end"]);

    const completed = reopen();
    expect(completed.recognition.through).toBe(122);
    expect(completed.fraction).toBe(1);
    expect(wordsOf(completed.recognition.result.segments)).toEqual(["intro", "edge", "tail", "end"]);
    expect(throughs()).toEqual([112, 122]);

    // Retrying the same savedWindows instance after a transient save throw leaves closure state intact.
    const retryWork = openWork("m_retry_same", 122);
    let transientFail = true;
    const retry = trackSaves(retryWork.reopen(), 122, {
      beforeSave(through) {
        if (through === 122 && transientFail) {
          transientFail = false;
          throw new Error("busy");
        }
      },
    });
    expect(retry.windows.add([seg([["intro", 10, 11]]), seg([["edge", 120.2, 120.8]])], 0, 120, false)).toBe(112);
    expect(() => retry.windows.add(finalChunk, 120, 122, true)).toThrow("busy");
    expect(retry.windows.add(finalChunk, 120, 122, true)).toBe(122);
    expect(wordsOf(retry.live)).toEqual(["intro", "edge", "tail", "end"]);
    expect(wordsOf(retryWork.reopen().recognition.result.segments)).toEqual(["intro", "edge", "tail", "end"]);
    expect(retryWork.throughs()).toEqual([112, 122]);
  });

  it("defers non-advancing and overshooting settled windows (mid-run, overshoot, and resume) without dropping words", () => {
    // Mid-run non-advancing settled: chunk 2 has joined.through=120 > settled (117).
    const mid = openWork("m_mid_clamp", 140);
    const m = trackSaves(mid.reopen(), 140);
    expect(m.windows.add([seg([["one", 10, 11]]), seg([["two", 115, 116], ["three", 119.5, 120]])], 0, 120, false)).toBe(112);
    expect(m.windows.add([seg([["three", 119.5, 120], ["four", 121, 122], ["five", 124, 125]])], 120, 125, false)).toBe(112);
    expect(m.windows.add([seg([["five", 124, 125], ["six", 130, 131]])], 125, 140, true)).toBe(140);

    expectStrictlyIncreasing(m.savedThroughs(), 0);
    expect(wordsOf(m.live)).toEqual(["one", "two", "three", "four", "five", "six"]);
    const midResumed = mid.reopen();
    expect(midResumed.recognition.through).toBe(140);
    expect(wordsOf(midResumed.recognition.result.segments)).toEqual(["one", "two", "three", "four", "five", "six"]);
    expect(mid.throughs()).toEqual([112, 140]);

    // Mid-run overshoot: settled (120.4) > through (112) but settled < joined.through (120.7), so pending must not flush early.
    const over = openWork("m_overshoot", 200);
    const o = trackSaves(over.reopen(), 200);
    expect(o.windows.add([seg([["a", 10, 11]]), seg([["b", 115, 116], ["over", 120.3, 120.7]])], 0, 120, false)).toBe(112);
    expect(o.windows.add([seg([["over", 120.3, 120.7], ["c", 122, 123], ["d", 127, 128]])], 120, 128.4, false)).toBe(112);
    expect(o.save).toHaveBeenCalledTimes(1);
    expect(o.windows.add([seg([["d", 127, 128], ["e", 135, 136], ["f", 148, 149]])], 128.4, 150, false)).toBe(142);
    expect(o.save).toHaveBeenCalledTimes(2);
    expect(o.windows.add([seg([["f", 148, 149], ["g", 160, 161]])], 150, 200, true)).toBe(200);

    expectStrictlyIncreasing(o.savedThroughs(), 0);
    expect(wordsOf(o.live)).toEqual(["a", "b", "over", "c", "d", "e", "f", "g"]);
    const overResumed = over.reopen();
    expect(overResumed.recognition.through).toBe(200);
    expect(wordsOf(overResumed.recognition.result.segments)).toEqual(["a", "b", "over", "c", "d", "e", "f", "g"]);
    expect(over.throughs()).toEqual([112, 142, 200]);

    // Resume non-advancing settled: checkpoint.through=115 >= seam - SEAM_CONTEXT (112).
    const res = openWork("m_resume_clamp", 140);
    res.reopen().recognition.save(115, { language: "en", segments: [seg([["saved", 10, 11]])] }, 115 / 140);
    const r = trackSaves(res.reopen(), 140);
    expect(r.windows.add([seg([["old", 113, 114], ["kept", 116, 117], ["bridge", 119.5, 120]])], 115, 120, false)).toBe(115);
    expect(r.save).toHaveBeenCalledTimes(0);
    expect(r.windows.add([seg([["bridge", 119.5, 120], ["done", 126, 127]])], 120, 140, true)).toBe(140);

    expectStrictlyIncreasing(r.savedThroughs(), 115);
    expect(wordsOf(r.live)).toEqual(["saved", "kept", "bridge", "done"]);
    const finalCheck = res.reopen();
    expect(finalCheck.recognition.through).toBe(140);
    expect(wordsOf(finalCheck.recognition.result.segments)).toEqual(["saved", "kept", "bridge", "done"]);
    expect(res.throughs()).toEqual([115, 140]);
  });

  it("carries zero-duration boundary tokens forward across non-advancing seams without PK crashes or reordering", () => {
    const { reopen, throughs } = openWork("m_zero_dur", 250);
    const z = trackSaves(reopen(), 250);

    // Chunk 1 saves at settled=112 and puts zero-duration token [112, 112] into held.
    expect(z.windows.add([
      seg([["alpha", 10, 11]]),
      seg([["zero", 112, 112], ["beta", 115, 116]]),
    ], 0, 120, false)).toBe(112);

    // Chunk 2 matches only "zero" at [112, 112] so joined.through === 112 (non-advancing).
    expect(z.windows.add([
      seg([["zero", 112, 112], ["gamma", 125, 126]]),
      seg([["delta", 235, 236]]),
    ], 120, 240, false)).toBe(232);

    expect(z.windows.add([
      seg([["delta", 235, 236], ["omega", 245, 246]]),
    ], 240, 250, true)).toBe(250);

    expectStrictlyIncreasing(z.savedThroughs(), 0);
    expect(wordsOf(z.live)).toEqual(["alpha", "zero", "gamma", "delta", "omega"]);
    const resumed = reopen();
    expect(resumed.recognition.through).toBe(250);
    expect(wordsOf(resumed.recognition.result.segments)).toEqual(["alpha", "zero", "gamma", "delta", "omega"]);
    expect(throughs()).toEqual([112, 232, 250]);

    // Consecutive non-advancing chunks with pending words stay ordered and never re-match pending words.
    const chain = openWork("m_chain", 140);
    chain.reopen().recognition.save(115, { language: "en", segments: [seg([["p0", 10, 11]])] }, 115 / 140);
    const c = trackSaves(chain.reopen(), 140);
    expect(c.windows.add([seg([["z1", 115, 115], ["m1", 117, 118]])], 115, 118, false)).toBe(115);
    expect(c.windows.add([seg([["z1", 115, 115], ["m2", 119, 120]])], 118, 121, false)).toBe(115);
    expect(c.save).toHaveBeenCalledTimes(0);
    expect(c.windows.add([seg([["m2", 119, 120], ["m3", 128, 129]])], 121, 140, true)).toBe(140);

    expectStrictlyIncreasing(c.savedThroughs(), 115);
    expect(wordsOf(c.live)).toEqual(["p0", "z1", "m2", "m3"]);
    expect(wordsOf(chain.reopen().recognition.result.segments)).toEqual(["p0", "z1", "m2", "m3"]);
    expect(chain.throughs()).toEqual([115, 140]);
  });

  it("defers when settled equals a carried zero-duration boundary token so resuming never duplicates it", () => {
    const chunk1 = [seg([["intro", 10, 11]]), seg([["edge", 120, 120]])];
    const chunk2 = [seg([["edge", 120, 120], ["middle", 124, 125]])];
    const chunk3 = [seg([["middle", 124, 125], ["tail", 130, 131]])];

    // Interrupted after chunk 2 (settled = 128 - 8 = 120 === joined.through for zero-duration "edge" at [120, 120]).
    const interrupted = openWork("m_eq_interrupt", 140);
    const firstRun = trackSaves(interrupted.reopen(), 140);
    expect(firstRun.windows.add(chunk1, 0, 120, false)).toBe(112);
    expect(firstRun.windows.add(chunk2, 120, 128, false)).toBe(112);
    expect(firstRun.save).toHaveBeenCalledTimes(1);
    expect(interrupted.throughs()).toEqual([112]);

    // Resume from persisted checkpoint (112) through chunk 3: no duplicate "edge".
    const resumedWork = interrupted.reopen();
    expect(resumedWork.recognition.through).toBe(112);
    const resumed = trackSaves(resumedWork, 140);
    expect(resumed.windows.add(chunk2, resumedWork.recognition.through, 128, false)).toBe(120);
    expect(resumed.windows.add(chunk3, 128, 140, true)).toBe(140);

    expectStrictlyIncreasing(resumed.savedThroughs(), 112);
    expect(wordsOf(resumed.live)).toEqual(["intro", "edge", "middle", "tail"]);
    const doneResumed = interrupted.reopen();
    expect(doneResumed.recognition.through).toBe(140);
    expect(wordsOf(doneResumed.recognition.result.segments)).toEqual(["intro", "edge", "middle", "tail"]);
    expect(interrupted.throughs()).toEqual([112, 120, 140]);

    // Uninterrupted chunk 1 -> chunk 2 -> chunk 3 keeps strictly increasing through [112, 140].
    const cont = openWork("m_eq_cont", 140);
    const u = trackSaves(cont.reopen(), 140);
    expect(u.windows.add(chunk1, 0, 120, false)).toBe(112);
    expect(u.windows.add(chunk2, 120, 128, false)).toBe(112);
    expect(u.save).toHaveBeenCalledTimes(1);
    expect(u.windows.add(chunk3, 128, 140, true)).toBe(140);

    expectStrictlyIncreasing(u.savedThroughs(), 0);
    expect(wordsOf(u.live)).toEqual(["intro", "edge", "middle", "tail"]);
    const doneCont = cont.reopen();
    expect(doneCont.recognition.through).toBe(140);
    expect(wordsOf(doneCont.recognition.result.segments)).toEqual(["intro", "edge", "middle", "tail"]);
    expect(cont.throughs()).toEqual([112, 140]);
  });
});
