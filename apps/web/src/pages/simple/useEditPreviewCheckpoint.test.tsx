// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Task } from "@scarlet/shared";
import { api } from "../../lib/client";
import { buildDb } from "../../lib/mock/fixtures";
import { usePlayerStore } from "../../stores/player";
import { useEditPreviewCheckpoint } from "./useEditPreviewCheckpoint";

let root: Root;
const edited: Task = { ...buildDb().tasks[0]!, kind: "edit", state: "done", changeIds: ["private"], context: {} };
function Preview({ tasks, version, duration }: { tasks: Task[]; version?: string; duration: number }) {
  useEditPreviewCheckpoint(tasks, version, duration);
  return null;
}
const show = (tasks: Task[], version?: string, duration = 60) =>
  act(async () => root.render(<Preview tasks={tasks} version={version} duration={duration} />));
function play(seconds: number) {
  usePlayerStore.setState({ playing: true, playbackReady: true });
  for (let step = 0; step < seconds * 4; step++) usePlayerStore.setState(s => ({ time: s.time + 0.25 }));
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  vi.spyOn(api, "recordCheckpoint").mockResolvedValue();
});
afterEach(async () => {
  await act(async () => root.unmount());
  usePlayerStore.setState(usePlayerStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("counts steady playback of a completed edit once, excluding waits, seeks, raw footage and repeats", async () => {
  await show([edited]);
  play(6);
  await show([edited], "working");
  play(3);
  usePlayerStore.getState().setTime(35, true);
  play(3);
  usePlayerStore.setState({ playbackReady: false });
  play(3);
  expect(api.recordCheckpoint).not.toHaveBeenCalled();
  play(2);
  await show([edited]);
  await show([edited], "working");
  play(6);
  expect(api.recordCheckpoint).toHaveBeenCalledExactlyOnceWith({ event: "edit.previewed" });
});

it("skips the seeded sample, automated work and replies without changes, then counts most of a short edit", async () => {
  await show([{ ...edited, context: { sample: true } }, { ...edited, kind: "transcribe" },
    { ...edited, changeIds: [] }, { ...edited, state: "failed" }], "working");
  play(6);
  await show([edited], "working", 2.5);
  play(1.75);
  expect(api.recordCheckpoint).not.toHaveBeenCalled();
  play(0.25);
  expect(api.recordCheckpoint).toHaveBeenCalledExactlyOnceWith({ event: "edit.previewed" });
});
