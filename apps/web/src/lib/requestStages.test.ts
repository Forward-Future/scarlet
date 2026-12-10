import { expect, it } from "vitest";
import type { Task, TaskEvent } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { requestProgress, stageActivity } from "./requestStages";

const log = (stage: string, stageResult?: string, text = "Checking the opening.", at?: string): TaskEvent => ({
  type: "log", ...(at && { at }), text, data: { kind: "editor_progress", stage, stageResult },
});

function stageSummaries(events: TaskEvent[], earlier: TaskEvent[][] = []) {
  return requestProgress({ events, earlier, working: true }).stages.map(({ stage, stageResult }) => ({ stage, stageResult }));
}

it("keeps the latest result for each part of a request across resumes and revisits", () => {
  const earlier = [log("Camera and screen", "Synced the first pair."), log("camera and screen", "Synced both pairs.")];
  const current = [log("At the cutoff", "Joined the recordings."), log("Dialogue cleanup"), log("Dialogue cleanup")];
  expect(stageSummaries(current, [earlier])).toEqual([
    { stage: "Camera and screen", stageResult: "Synced both pairs." },
    { stage: "At the cutoff", stageResult: "Joined the recordings." },
    { stage: "Dialogue cleanup" },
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
  expect(stageSummaries(events)).toEqual([{ stage: "Closing credits" }]);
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

it("interleaves handed-off work as its own stage, cleans change milestones, and collapses duplicates", () => {
  const handOffTask: Task = {
    id: "tsk_ho_1", projectId: "prj_1", kind: "hand_off", agent: "codex", model: "gpt-6.2-sol",
    instruction: "Build motion graphics",
    context: { checksTaskId: "tsk_parent", handOff: { typeId: "graphics", name: "Motion graphics", brief: "Build graphics" } },
    state: "running", createdBy: { type: "human", name: "Editor" }, hostId: null, changeIds: [],
    question: null, summary: null, createdAt: "2026-12-05T23:06:31.424Z", startedAt: "2026-12-05T23:06:31.424Z",
  };
  const parentEvents: TaskEvent[] = [
    log("Sync and dialogue cut", undefined, "Checking the two recordings to align sync.", "2026-12-05T22:54:12.000Z"),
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
    { id: "h1", type: "change", at: "2026-12-05T23:11:19.000Z", text: "Applied change chg_g1: Placed NSA advisory", data: { changeId: "chg_g1" } },
    { id: "h2", type: "change", at: "2026-12-05T23:12:13.000Z", text: "Applied change chg_g2: Framed Matt beside the sources", data: { changeId: "chg_g2" } },
    { id: "h3", type: "change", at: "2026-12-05T23:15:38.000Z", text: "Applied change chg_g3: Framed Matt beside the sources", data: { changeId: "chg_g3" } },
    { id: "h4", type: "tool", at: "2026-12-05T23:18:45.000Z", text: "scarlet.graphic_render", data: { tool: "scarlet.graphic_render", input: { name: "CIRG" } } },
  ];
  const progress = requestProgress({
    events: parentEvents,
    handOffs: [{ task: handOffTask, model: "GPT-6.2-Sol", events: handOffEvents }],
    working: true,
  });
  expect(progress.stages.map(s => ({ stage: s.stage, state: s.state, model: s.model, result: s.stageResult, live: s.live }))).toEqual([
    { stage: "Sync and dialogue cut", state: "done", model: undefined, result: "Cut the 41-minute recording down to 12 minutes.", live: undefined },
    { stage: "Sponsor segue and sound", state: "done", model: undefined, result: "Placed the sponsor segue and leveled mic to -14 LUFS.", live: undefined },
    { stage: "Motion graphics", state: "working", model: "GPT-6.2-Sol", result: undefined, live: "Drawing “CIRG”" },
  ]);
  // Boilerplate dialogue apply & optional-cut noise are omitted from milestones.
  expect(progress.stages[0]!.milestones.map(m => m.text)).toEqual([
    "Checking the two recordings to align sync",
    "Sync camera and screen onto aligned tracks",
    "Finished the dialogue cut",
  ]);
  // Hand-off duplicates are collapsed with a repeat count.
  expect(progress.stages[2]!.milestones.map(m => [m.text, m.count ?? 1])).toEqual([
    ["Placed NSA advisory", 1],
    ["Framed Matt beside the sources", 2],
  ]);
  expect(progress.parentFinishing).toBe(false);
});

it("summarizes a completed hand-off from its saved changes even before hand-off events are loaded", () => {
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
    stageResult: "Saved 2 motion graphics edits.",
  });
  expect(progress.stages[1]!.milestones.map(m => m.text)).toEqual(["Placed NSA advisory", "Placed DeepMind paper"]);
  expect(progress.parentFinishing).toBe(true);
});

it("filters internal Vision/Hearing pings and rolls dialogue cut batches into one concise milestone", () => {
  const events: TaskEvent[] = [
    log("Tighten the dialogue", undefined, "Keeping the finished lines.", "2026-12-05T04:20:00.000Z"),
    { id: "v1", type: "log", at: "2026-12-05T04:21:00.000Z", text: "Vision · Gemini 4 Neon.", data: { kind: "editor_progress" } },
    { id: "h1", type: "log", at: "2026-12-05T04:22:00.000Z", text: "Hearing · Gemini 4 Neon.", data: { kind: "editor_progress" } },
    { id: "c1", type: "change", at: "2026-12-05T04:23:00.000Z", text: "Cut 73.04 s across 11 cuts.", data: { changeId: "chg_1" } },
    { id: "c2", type: "change", at: "2026-12-05T04:24:00.000Z", text: "Cut 99.1 s across 11 cuts.", data: { changeId: "chg_2" } },
    log("Tighten the dialogue", "Cut retries and dead air.", "Done cutting.", "2026-12-05T04:25:00.000Z"),
  ];
  const progress = requestProgress({ events, working: false });
  expect(progress.stages[0]!.milestones.map(m => m.text)).toEqual([
    "Keeping the finished lines",
    "Removed 2:52 in 22 cuts",
    "Done cutting",
  ]);
});

it("prefers batchTitle on split dialogue batches, formats single-cut fallbacks, and normalizes bullet periods", () => {
  const changes = [
    { id: "chg_named", description: "Cut 64.2 s across 8 cuts.", batchTitle: "Cut stumbles in the intro", state: "approved" },
  ] as unknown as Change[];
  const events: TaskEvent[] = [
    log("Dialogue pass", undefined, "Checking U.S. pricing slide.", "2026-12-05T04:20:00.000Z"),
    { id: "b1", type: "log", at: "2026-12-05T04:20:30.000Z", text: "Applying the dialogue cuts", data: { kind: "editor_progress" } },
    { id: "c1", type: "change", at: "2026-12-05T04:21:00.000Z", text: "Cut 64.2 s across 8 cuts.", data: { changeId: "chg_named" } },
    { id: "c2", type: "change", at: "2026-12-05T04:22:00.000Z", text: "Cut 4.23 s at 2:05.", data: { changeId: "chg_single" } },
  ];
  const single = requestProgress({ events, changes, working: true });
  expect(single.stages[0]!.milestones.map(m => m.text)).toEqual([
    "Checking U.S. pricing slide",
    "Cut stumbles in the intro",
    "Removed 4.2 s at 2:05",
  ]);
  const rolled = requestProgress({
    events: [...events, { id: "c3", type: "change", at: "2026-12-05T04:23:00.000Z", text: "Cut 60 s across 7 cuts.", data: { changeId: "chg_batch" } }],
    changes,
    working: true,
  });
  expect(rolled.stages[0]!.milestones.map(m => m.text)).toEqual([
    "Checking U.S. pricing slide",
    "Cut stumbles in the intro",
    "Removed 1:04 in 8 cuts",
  ]);
});
