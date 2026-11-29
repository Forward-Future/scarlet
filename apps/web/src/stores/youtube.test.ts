// @vitest-environment happy-dom
import type { YouTubeUploadJob } from "@scarlet/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../lib/client";
import { useYouTubeStore } from "./youtube";

const PROJECT = "prj_1";
const job = (extra: Partial<YouTubeUploadJob> = {}): YouTubeUploadJob => ({
  id: "ytup_1", projectId: PROJECT, version: "ver_1", context: "full", phase: "uploading", progress: 0.5,
  title: "Interview", visibility: "private", createdAt: "2026-11-26T18:00:00.000Z", ...extra,
});
const stored = () => useYouTubeStore.getState().uploads[PROJECT];

beforeEach(() => useYouTubeStore.setState(useYouTubeStore.getInitialState(), true));
afterEach(() => {
  useYouTubeStore.setState(useYouTubeStore.getInitialState(), true);
  vi.restoreAllMocks();
});

it("says an upload stopped once the engine no longer lists it, as after the engine restarted", async () => {
  useYouTubeStore.getState().applyUpload(job());
  vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
  await useYouTubeStore.getState().loadProjectUploads(PROJECT);
  expect(stored()).toEqual(job({ phase: "failed", error: "The upload stopped before it finished." }));
});

it("keeps an upload that started while the list was being read", async () => {
  let answer!: (value: { uploads: YouTubeUploadJob[] }) => void;
  vi.spyOn(api, "youtubeUploads").mockReturnValue(new Promise(resolve => { answer = resolve; }));
  const reading = useYouTubeStore.getState().loadProjectUploads(PROJECT);
  useYouTubeStore.getState().applyUpload(job({ id: "ytup_new", phase: "queued", progress: 0 }));
  answer({ uploads: [] });
  await reading;
  expect(stored()).toEqual(job({ id: "ytup_new", phase: "queued", progress: 0 }));
});

it("keeps a finished upload the engine no longer lists, and takes the engine's newest over a stored one", async () => {
  const done = job({ phase: "done", progress: 1, studioUrl: "https://studio.youtube.com/video/abc/edit" });
  useYouTubeStore.getState().applyUpload(done);
  const list = vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [] });
  await useYouTubeStore.getState().loadProjectUploads(PROJECT);
  expect(stored()).toEqual(done);
  const newer = job({ id: "ytup_2", phase: "rendering", progress: 0.2 });
  list.mockResolvedValue({ uploads: [newer, done] });
  await useYouTubeStore.getState().loadProjectUploads(PROJECT);
  expect(stored()).toEqual(newer);
});

it("leaves the stored upload as it is when the list can't be read", async () => {
  useYouTubeStore.getState().applyUpload(job());
  vi.spyOn(api, "youtubeUploads").mockRejectedValue(new TypeError("Load failed"));
  expect(await useYouTubeStore.getState().loadProjectUploads(PROJECT)).toEqual([]);
  expect(stored()).toEqual(job());
});

it("doesn't bring back a finished upload the editor put away, and still shows a newer one", async () => {
  const done = job({ phase: "done", progress: 1, studioUrl: "https://studio.youtube.com/video/abc/edit" });
  useYouTubeStore.getState().applyUpload(done);
  useYouTubeStore.getState().clearUpload(PROJECT);
  const list = vi.spyOn(api, "youtubeUploads").mockResolvedValue({ uploads: [done] });
  await useYouTubeStore.getState().loadProjectUploads(PROJECT);
  expect(stored()).toBeUndefined();
  const again = job({ id: "ytup_2", phase: "queued", progress: 0 });
  list.mockResolvedValue({ uploads: [again, done] });
  await useYouTubeStore.getState().loadProjectUploads(PROJECT);
  expect(stored()).toEqual(again);
});
