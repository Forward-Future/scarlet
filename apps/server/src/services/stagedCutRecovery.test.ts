import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyOps, createProject, emptyTimeline, makeMediaClip, makeTrack, type Change, type CutReview, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { currentCutRanges } from "./stagedCutRecovery.js";

let directory: string, workspace: ScarletApp, project: Project;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-staged-"));
  workspace = createApp({ dataDir: join(directory, "data"), skillsSeedDir: join(directory, "empty-seed"), log: () => {} });
  const { projects, transcripts } = workspace.ctx.repos;
  project = projects.insert(createProject("Staged", { width: 1920, height: 1080, fps: 30, aspect: "16:9" }));
  for (const id of ["cam", "music", "narration"]) projects.putMedia(project.id, { id, name: `${id}.wav`, path: `${id}.wav`, kind: "audio", duration: 60, hasAudio: true }, "ready");
  transcripts.put({ id: "tr_music", projectId: project.id, mediaId: "music", segments: [{ id: "s", text: "[Music]", start: 0, end: 60, words: [] }] } as never);
  transcripts.put({ id: "tr_narration", projectId: project.id, mediaId: "narration", segments: [{ id: "s", text: "And here", start: 2, end: 3, words: [{ text: "And", start: 2, end: 2.4 }, { text: "here", start: 2.5, end: 3 }] }] } as never);
});
afterEach(async () => { await workspace.ctx.close(); await rm(directory, { recursive: true, force: true }); });

it("asks again about a waiting cut a voice-over was laid over since, going by its transcript, and not one with music under it", () => {
  const original = applyOps(emptyTimeline(project.id), [{ op: "addTrack", track: makeTrack("audio", "Voice", "voice") }, { op: "addClip", trackId: "voice", clip: makeMediaClip("cam", 0, 30, 0) }]);
  const change = { id: "chg", fromVersion: "v1", toVersion: "v2" } as Change, review = { original, cuts: [{ removed: { start: 5, end: 8 } }] } as unknown as CutReview;
  const over = (mediaId: string) => applyOps(original, [{ op: "addTrack", track: makeTrack("audio", "New", "new") }, { op: "addClip", trackId: "new", clip: makeMediaClip(mediaId, 0, 6, 4) }]);
  const place = (mediaId: string) => currentCutRanges(workspace.ctx, project, change, review, over(mediaId))(0).kind;
  expect([place("music"), place("narration")]).toEqual(["exact", "conflict"]);
});
