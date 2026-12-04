import { expect, it } from "vitest";
import type { TaskEvent } from "@scarlet/shared";
import { requestStages, stageActivity } from "./requestStages";

const log = (stage: string, stageResult?: string): TaskEvent => ({
  type: "log", text: "Checking the opening.", data: { kind: "editor_progress", stage, stageResult },
});

it("keeps the latest result for each part of a request across resumes and revisits", () => {
  const earlier = [log("Camera and screen", "Synced the first pair."), log("camera and screen", "Synced both pairs.")];
  const current = [log("At the cutoff", "Joined the recordings."), log("Dialogue cleanup"), log("Dialogue cleanup")];
  expect(requestStages(current, [earlier])).toEqual([
    { stage: "Camera and screen", stageResult: "Synced both pairs." },
    { stage: "At the cutoff", stageResult: "Joined the recordings." },
    { stage: "Dialogue cleanup" },
  ]);
  expect(requestStages([...current, log(" Camera  and screen ")], [earlier])).toEqual([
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
  expect(requestStages(events.slice(0, 3))).toEqual([]);
  expect(requestStages(events)).toEqual([{ stage: "Closing credits" }]);
});

it("keeps numbers in real headings and results but skips formatted lists", () => {
  const stage = "3 camera angles", stageResult = "2 cameras showed the opening goal.";
  expect(requestStages([log(stage, stageResult), log("1. Goal"), log("**Goal**")])).toEqual([{ stage, stageResult }]);
});

it("shows new live words only once", () => {
  const current = { stage: "Closing credits", stageResult: "Added both names." };
  expect(stageActivity(current, "Closing credits.")).toBeUndefined();
  expect(stageActivity(current, "Added both names")).toBeUndefined();
  expect(stageActivity(current, "timeline_get")).toBeUndefined();
  expect(stageActivity(current, "Checking the spelling.")).toBe("Checking the spelling.");
});
