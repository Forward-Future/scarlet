import { expect, it } from "vitest";
import type { Task, TaskEvent } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { requestProgress, stageActivity } from "./requestStages";

const log = (stage: string, stageResult?: string, text = "Checking the opening.", at?: string): TaskEvent => ({
  type: "log", ...(at && { at }), text, data: { kind: "editor_progress", stage, stageResult },
});

function stageSummaries(events: TaskEvent[], earlier: TaskEvent[][] = [], working = false) {
  return requestProgress({ events, earlier, working }).stages.map(({ stage, stageResult }) => ({ stage, stageResult }));
}

it("keeps the latest result for each part of a request across resumes and revisits", () => {
  const earlier = [log("Camera and screen", "Synced the first pair."), log("camera and screen", "Synced both pairs.")];
  const current = [log("At the cutoff", "Joined the recordings."), log("Dialogue cleanup"), log("Dialogue cleanup")];
  expect(stageSummaries(current, [earlier])).toEqual([
    { stage: "Camera and screen", stageResult: "Synced both pairs." },
    { stage: "At the cutoff", stageResult: "Joined the recordings." },
  ]);
  expect(stageSummaries([...current, log(" Camera  and screen ")], [earlier])).toEqual([
    { stage: "At the cutoff", stageResult: "Joined the recordings." },
    { stage: "Camera and screen", stageResult: "Synced both pairs." },
  ]);
});

it("never checks off a heading without a result or turns plans, tools or old updates into stages", () => {
  const events: TaskEvent[] = [
    { type: "plan", text: "Prepare the mix", data: { steps: [{ text: "Prepare the mix", state: "done" }] } },
    { type: "tool", text: "task_log", data: { input: { stage: "Attempted" } } },
    { type: "log", text: "Checking the picture.", data: { kind: "editor_progress" } },
    log("Looking ahead"), log("theme_music", "Ran ffmpeg."), log("Titles", "Writing /tmp/source"),
    log("More than five words for this title"), log("Music", "x".repeat(121)), log("Closing credits"),
  ];
  expect(stageSummaries(events.slice(0, 3))).toEqual([]);
  expect(stageSummaries(events, [], true)).toEqual([{ stage: "Closing credits" }]);
});

it("keeps numbers in real headings and results but skips formatted lists", () => {
  const stage = "3 camera angles", stageResult = "2 cameras showed the opening goal.";
  expect(stageSummaries([log(stage, stageResult), log("1. Goal"), log("**Goal**")])).toEqual([{ stage, stageResult }]);
});

it("shows new live words only once", () => {
  const current = { stage: "Closing credits", stageResult: "Added both names." };
  expect(stageActivity(current, "Closing credits.")).toBeUndefined();
  expect(stageActivity(current, "Added both names")).toBeUndefined();
  expect(stageActivity(current, "timeline_get")).toBeUndefined();
  expect(stageActivity(current, "Checking the spelling.")).toBe("Checking the spelling.");
});

it("interleaves handed-off activity and collapses repeated actions without listing decisions", () => {
  const handOffTask: Task = {
    id: "tsk_ho_1", projectId: "prj_1", kind: "hand_off", agent: "codex", model: "gpt-6.2-sol",
    instruction: "Build motion graphics",
    context: { checksTaskId: "tsk_parent", handOff: { typeId: "graphics", name: "Motion graphics", brief: "Build graphics" } },
    state: "running", createdBy: { type: "human", name: "Editor" }, hostId: null, changeIds: [],
    question: null, summary: null, createdAt: "2026-12-05T23:06:31.424Z", startedAt: "2026-12-05T23:06:31.424Z",
  };
  const parentEvents: TaskEvent[] = [
    log("Sync and dialogue cut", undefined, "Checking the two recordings to align sync.", "2026-12-05T22:54:12.000Z"),
    { type: "tool", text: "audio_sync" },
    { id: "e1", type: "log", at: "2026-12-05T22:57:00.000Z", text: "I’m applying the dialogue decisions to the timeline.", data: { kind: "editor_progress" } },
    { id: "e2", type: "change", at: "2026-12-05T22:57:01.000Z", text: "Applied change chg_1: Sync camera and screen onto aligned tracks", data: { changeId: "chg_1" } },
    { id: "e3", type: "change", at: "2026-12-05T22:57:02.000Z", text: "Review 1 optional dialogue cut", data: { changeId: "chg_opt" } },
    log("Sync and dialogue cut", "Cut the 41-minute recording down to 12 minutes.", "Finished the dialogue cut.", "2026-12-05T23:05:23.000Z"),
    log("Sponsor segue and sound", "Placed the sponsor segue and leveled mic to -14 LUFS.", "Placed sponsor segue.", "2026-12-05T23:06:31.200Z"),
    { id: "e4", type: "tool", at: "2026-12-05T23:06:31.400Z", text: "scarlet.hand_off", data: { tool: "scarlet.hand_off", input: { type: "Motion graphics" } } },
    { id: "e5", type: "log", at: "2026-12-05T23:08:21.000Z", text: "Handed motion graphics to gpt-6.2-sol.", data: { kind: "editor_progress", activity: "Handing off" } },
    { id: "e6", type: "log", at: "2026-12-05T23:08:28.000Z", text: "(thinking) waiting", data: { kind: "reasoning" } },
    { id: "e7", type: "tool", at: "2026-12-05T23:16:07.000Z", text: "scarlet.hand_off", data: { tool: "scarlet.hand_off", input: { handoffId: "tsk_ho_1" } } },
  ];
  const handOffEvents: TaskEvent[] = [
    { type: "tool", text: "timeline_frame" },
    { type: "tool", text: "timeline_frame" },
    { id: "h1", type: "change", at: "2026-12-05T23:11:19.000Z", text: "Applied change chg_g1: Placed NSA advisory", data: { changeId: "chg_g1" } },
    { id: "h2", type: "change", at: "2026-12-05T23:12:13.000Z", text: "Applied change chg_g2: Framed Matt beside the sources", data: { changeId: "chg_g2" } },
    { id: "h3", type: "change", at: "2026-12-05T23:15:38.000Z", text: "Applied change chg_g3: Framed Matt beside the sources", data: { changeId: "chg_g3" } },
    { id: "h4", type: "tool", at: "2026-12-05T23:18:45.000Z", text: "scarlet.graphic_render", data: { tool: "scarlet.graphic_render", input: { name: "CIRG" } } },
  ];
  const progress = requestProgress({
    events: parentEvents,
    handOffs: [{ task: handOffTask, model: handOffTask.model ?? undefined, events: handOffEvents }],
    working: true,
  });
  expect(progress.stages.map(s => ({ stage: s.stage, state: s.state, model: s.model, result: s.stageResult, live: s.live }))).toEqual([
    { stage: "Sync and dialogue cut", state: "done", model: undefined, result: undefined, live: undefined },
    { stage: "Sponsor segue and sound", state: "done", model: undefined, result: undefined, live: undefined },
    { stage: "Motion graphics", state: "working", model: handOffTask.model, result: undefined, live: "Drawing a graphic" },
  ]);
  expect(progress.stages[0]!.milestones.map(m => m.text)).toEqual(["Lining up the recordings"]);
  expect(progress.stages[1]!.milestones).toEqual([]);
  expect(progress.stages[2]!.milestones.map(m => [m.text, m.count])).toEqual([
    ["Looking at the video", 2],
  ]);
  expect(progress.parentFinishing).toBe(false);
});

it("never falls back to saved edit names while handed-off activity is loading", () => {
  const doneHandOff: Task = {
    id: "tsk_ho_done", projectId: "prj_1", kind: "hand_off", agent: "codex", model: "gpt-6.2-sol",
    instruction: "Build motion graphics",
    context: { checksTaskId: "tsk_parent", handOff: { typeId: "graphics", name: "Motion graphics", brief: "Build graphics" } },
    state: "done", createdBy: { type: "human", name: "Editor" }, hostId: null, changeIds: [],
    question: null, summary: "Saved chg_g1 and chg_g2.", createdAt: "2026-12-05T23:06:31.000Z", finishedAt: "2026-12-05T23:20:00.000Z",
  };
  const changes = [
    { id: "chg_g1", description: "Placed NSA advisory", state: "approved", createdAt: "2026-12-05T23:11:00.000Z", handedOff: { taskId: "tsk_ho_done", name: "Motion graphics", agent: "codex" } },
    { id: "chg_g2", description: "Placed DeepMind paper", state: "approved", createdAt: "2026-12-05T23:18:00.000Z", handedOff: { taskId: "tsk_ho_done", name: "Motion graphics", agent: "codex" } },
  ] as unknown as Change[];
  const progress = requestProgress({
    events: [log("Dialogue cut", "Cut to 12 minutes.", "Done.", "2026-12-05T23:05:00.000Z")],
    changes,
    handOffs: [{ task: doneHandOff, model: "GPT-6.2-Sol", events: [] }],
    working: true,
  });
  expect(progress.stages[1]).toMatchObject({
    stage: "Motion graphics",
    model: "GPT-6.2-Sol",
    state: "done",
    milestones: [],
  });
  expect(progress.stages[1]!.stageResult).toBeUndefined();
  expect(progress.parentFinishing).toBe(true);
  const reported = log("Graphics", "Finished the illustrations.");
  const history = requestProgress({ events: [], working: false, changes, handOffs: [{ task: doneHandOff, events: [reported] }] });
  expect(history.stages[0]).toMatchObject({ stageResult: "Finished the illustrations.", milestones: [] });
});

it("uses the same activities before and after a heading, with no change labels or mirrored log calls", () => {
  const result = "Removed the second take.";
  const note = { kind: "editor_progress", activity: "Reviewing retakes", stage: "Dialogue", stageResult: result };
  const events: TaskEvent[] = [
    { type: "tool", text: "project_get" },
    { type: "change", text: "Cut 4.23 s at 2:05." },
    { type: "tool", text: "task_log", data: { input: { ...note, text: result } } },
    { type: "log", text: result, data: note },
    { type: "tool", text: "dialogue_check_join" },
    { type: "change", text: "Cut 73.04 s across 11 cuts." },
    { type: "log", text: "Helper details", data: { kind: "editor_progress", activity: "Hearing · helper" } },
    { type: "log", text: result, data: { kind: "editor_progress", edits: [{ phrase: result }] } },
  ];
  for (const working of [true, false]) {
    const progress = requestProgress({ events, working });
    expect(progress.looseMilestones.map(m => m.text)).toEqual(["Looking at the project"]);
    const activities = progress.stages[0]!.milestones.map(m => [m.text, m.count]);
    expect(activities).toEqual(working
      ? [["Reviewing retakes", 1]]
      : [["Reviewing retakes", 1], ["Checking how the join sounds", 1]]);
    expect(progress.totalUpdates).toBe(working ? 2 : 3);
    expect(progress.stages[0]!.stageResult).toBe(working ? undefined : result);
  }
});

it("uses a saved edit as completion evidence only, even on a resumed stage with no explicit result", () => {
  const earlier: TaskEvent[] = [
    log("Sync and dialogue"),
    { type: "tool", text: "audio_sync" },
    { type: "change", text: "Rejoined the words after the clock", data: { changeId: "chg_1" } },
  ];
  const events = [log("Titles")];
  const progress = requestProgress({ events, earlier: [earlier], working: true });
  expect(progress.stages.map(s => s.state)).toEqual(["done", "working"]);
  expect(progress.stages[0]!.milestones.map(m => m.text)).toEqual(["Lining up the recordings"]);
  expect(progress.stages[0]!.stageResult).toBeUndefined();
  expect(requestProgress({ events: earlier, working: false }).stages[0]!.stageResult).toBeUndefined();
});

it("groups earlier inspections without looking up every cut on a long timeline", () => {
  const events: TaskEvent[] = [log("Dialogue"), ...Array.from({ length: 100 }, (_, index) => ({
    type: "tool" as const, text: "dialogue_review_inspect", data: { input: { changeId: "pass", index } },
  }))];
  const callTime = () => { throw new Error("Only the live step needs a timeline lookup"); };
  expect(requestProgress({ events, working: true, callTime }).stages[0]!.milestones).toEqual([]);
  const next = requestProgress({ events: [...events, { type: "tool", text: "timeline_frame" }], working: true, callTime });
  expect(next.stages[0]!.milestones).toMatchObject([{ text: "Listening to a flagged cut", count: 100 }]);
});
