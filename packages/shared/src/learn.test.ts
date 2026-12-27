import { describe, expect, it } from "vitest";
import { extractUrlsFromMessage, hasLearnDraftContent, LearnSession, TaskLearnDraft } from "./learn.js";
import { isAsideTask, isLearnFromVideo, learnSessionTarget, Task } from "./tasks.js";

describe("learn mode shared contracts", () => {
  it("extracts http(s) URLs from pasted chat messages while preserving prose", () => {
    const res = extractUrlsFromMessage("Match the pacing from https://youtu.be/abc123?t=5, and https://example.com/clip.mp4.");
    expect(res.urls).toEqual(["https://youtu.be/abc123?t=5", "https://example.com/clip.mp4"]);
    expect(res.remainingText).toBe("Match the pacing from and");
  });

  it("deduplicates repeated URLs and leaves non-http text untouched", () => {
    const res = extractUrlsFromMessage("https://youtube.com/watch?v=1 https://youtube.com/watch?v=1 file:///etc/passwd");
    expect(res.urls).toEqual(["https://youtube.com/watch?v=1"]);
    expect(res.remainingText).toBe("file:///etc/passwd");
  });

  it("detects when a Learn session has Style or Skill draft content", () => {
    const now = "2026-12-03T12:00:00.000Z";
    const empty = LearnSession.parse({ id: "lrn_1", createdAt: now, updatedAt: now });
    expect(hasLearnDraftContent(empty)).toBe(false);
    expect(hasLearnDraftContent({ ...empty, skillDraft: { description: "", instructions: "Cut tight." } })).toBe(true);
    expect(hasLearnDraftContent({ ...empty, styleDraft: { ...empty.styleDraft, captionStyle: { fontFamily: "Inter" } } })).toBe(true);
  });

  it("keeps new reviews compact without invalidating existing studies or detailed skill text", () => {
    const now = "2026-12-03T12:00:00.000Z";
    const choice = { rule: "A".repeat(160), videoIds: ["lv_1"] };
    const review = { choices: [choice], note: "B".repeat(180) };
    expect(LearnSession.parse({ id: "lrn_1", createdAt: now, updatedAt: now, review: { ...review, finishedCount: 1 } }).review?.choices).toEqual([choice]);
    expect(TaskLearnDraft.safeParse({ review: { choices: [choice] } }).success).toBe(false);
    const short = { ...choice, rule: "Let the action play out before speaking again." };
    expect(TaskLearnDraft.safeParse({ review: { ...review, choices: [short] } }).success).toBe(false);
    expect(TaskLearnDraft.safeParse({ review: { choices: [short] }, skill: { instructions: choice.rule } }).success).toBe(true);
  });

  it("treats learn_from_video as an aside task with a scoped target", () => {
    const task = Task.parse({
      id: "tsk_learn",
      projectId: "prj_1",
      kind: "learn_from_video",
      agent: "gemini",
      instruction: "Study these reference videos",
      context: { learnSessionId: "lrn_1" },
      state: "running",
      hostId: "hst_1",
      createdBy: { type: "human", id: "usr_1", name: "Editor" },
    });
    expect(isLearnFromVideo(task)).toBe(true);
    expect(isAsideTask(task)).toBe(true);
    expect(learnSessionTarget(task, "prj_1")).toEqual({ learnSessionId: "lrn_1", hostId: "hst_1" });
    expect(learnSessionTarget(task, "prj_other")).toBeUndefined();
  });
});
