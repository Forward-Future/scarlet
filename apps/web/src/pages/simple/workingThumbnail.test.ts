// @vitest-environment happy-dom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { Task, type TaskEvent } from "@scarlet/shared";
import { createProject, makeMediaClip, makeTrack, timelineDuration, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { guessExplicitThumbnail, guessWorkingThumbnail, latestVisualMediaId } from "./workingThumbnail";

const NOW = "2026-12-06T12:00:00.000Z";

function video(id: string, over: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id, kind: "video", name: `${id}.mp4`, path: `media/${id}.mp4`,
    duration: 20, fps: 30, width: 1920, height: 1080, hasAudio: true, ...over,
  };
}

function image(id: string, over: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id, kind: "image", name: `${id}.png`, path: `media/${id}.png`,
    width: 1280, height: 720, ...over,
  };
}

function audio(id: string, over: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id, kind: "audio", name: `${id}.wav`, path: `media/${id}.wav`,
    duration: 30, hasAudio: true, ...over,
  };
}

function makeTask(context: Task["context"] = {}): Task {
  return Task.parse({
    id: "task_1", projectId: "prj_1", kind: "edit", agent: "claude",
    instruction: "/matt-talking-head", createdBy: { type: "human", name: "Editor" },
    state: "running", changeIds: [], createdAt: NOW, context,
  });
}

function makeTimeline(projectId: string, tracks: Timeline["tracks"], version = "ver_1"): Timeline {
  return { version, parent: null, projectId, name: "Main", tracks, markers: [], background: "#000000", createdAt: NOW };
}

describe("workingThumbnail", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("samples an explicitly targeted raw video at its marked range, explicit time, or poster offset", () => {
    const cam = video("med_cam", { duration: 40 });
    const short = video("med_short", { duration: 2 });
    const project = { ...createProject("Talking head"), id: "prj_1", media: [cam, short] };
    const source = { project, timeline: null, cutDuration: undefined, media: project.media };
    const frameSpy = vi.spyOn(api, "frameUrl");

    const fromMarked = guessWorkingThumbnail(source, makeTask({
      markedRange: { mediaId: cam.id, start: 12.5, end: 18 },
    }));
    expect(fromMarked).toContain("/media/med_cam/frame");
    expect(frameSpy).toHaveBeenLastCalledWith("med_cam", 12.5, 160);

    const fromTime = guessWorkingThumbnail(source, makeTask({ mediaId: cam.id, time: 7.25 }));
    expect(fromTime).toContain("/media/med_cam/frame");
    expect(frameSpy).toHaveBeenLastCalledWith("med_cam", 7.25, 160);

    const fromDefault = guessWorkingThumbnail(source, makeTask({ mediaId: cam.id }));
    expect(fromDefault).toContain("/media/med_cam/frame");
    expect(frameSpy).toHaveBeenLastCalledWith("med_cam", 2, 160);

    guessWorkingThumbnail(source, makeTask({ mediaId: short.id }));
    expect(frameSpy).toHaveBeenLastCalledWith("med_short", 1, 160);
  });

  it("samples a targeted raw image or referenced media asset and uses attached images", () => {
    const still = image("med_logo");
    const cam = video("med_cam", { duration: 15 });
    const mic = audio("med_mic");
    const project = { ...createProject("Assets"), id: "prj_1", media: [mic, still, cam] };
    const source = { project, timeline: null, cutDuration: undefined, media: project.media };
    const frameSpy = vi.spyOn(api, "frameUrl");

    const rawImage = guessWorkingThumbnail(source, makeTask({ mediaId: still.id }));
    expect(rawImage).toContain("/media/med_logo/frame");
    expect(frameSpy).toHaveBeenLastCalledWith("med_logo", 0, 160);

    const draggedMedia = guessWorkingThumbnail(source, makeTask({ mediaIds: [mic.id, cam.id] }));
    expect(draggedMedia).toContain("/media/med_cam/frame");
    expect(frameSpy).toHaveBeenLastCalledWith("med_cam", 2, 160);

    const attachedImage = guessWorkingThumbnail(source, makeTask({
      attachments: [
        { id: "att_pdf", name: "brief.pdf", mime: "application/pdf", size: 1200 },
        { id: "att_img", name: "reference.png", mime: "image/png", size: 4200 },
      ],
    }));
    expect(attachedImage).toContain("/projects/prj_1/attachments/att_img");
  });

  it("uses the composited cut frame for whole-video requests, honoring clipIds and skipping leading gaps", () => {
    const cam = video("med_cam", { duration: 30 });
    const project = { ...createProject("Interview"), id: "prj_1", head: "ver_3", media: [cam] };
    const tl = makeTimeline("prj_1", [
      {
        ...makeTrack("video", "V1"),
        clips: [
          makeMediaClip(cam.id, 0, 8, 0, { id: "clip_open" }),
          makeMediaClip(cam.id, 10, 16, 11.5, { id: "clip_wrap" }),
        ],
      },
    ], "ver_3");
    const dur = timelineDuration(tl);

    const wholeUrl = guessWorkingThumbnail({ project, timeline: tl, cutDuration: dur, media: project.media }, makeTask());
    expect(wholeUrl).toContain("/projects/prj_1/versions/ver_3/frame");
    expect(wholeUrl).toContain("frame=60"); // 2s * 30fps

    const clipUrl = guessWorkingThumbnail(
      { project, timeline: tl, cutDuration: dur, media: project.media },
      makeTask({ clipIds: ["clip_wrap"] }),
    );
    expect(clipUrl).toContain("/projects/prj_1/versions/ver_3/frame");

    // guessExplicitThumbnail stays undefined for whole-video or non-image attachment tasks, while honoring explicit targets.
    const explicitSource = { project, timeline: tl, cutDuration: dur, media: project.media };
    expect(guessExplicitThumbnail(explicitSource, makeTask())).toBeUndefined();
    expect(guessExplicitThumbnail(explicitSource, makeTask({
      attachments: [{ id: "att_pdf", name: "brief.pdf", mime: "application/pdf", size: 1200 }],
    }))).toBeUndefined();
    expect(guessExplicitThumbnail(explicitSource, makeTask({ clipIds: ["clip_wrap"] }))).toBe(clipUrl);
    expect(guessExplicitThumbnail(explicitSource, makeTask({ mediaId: cam.id, time: 5 }))).toContain("/media/med_cam/frame");
    expect(clipUrl).toContain("frame=405"); // (11.5 + 2)s * 30fps

    // Leading gap before the first visual clip at 5s jumps into that clip instead of black at 2s.
    const gapped = makeTimeline("prj_1", [
      { ...makeTrack("video", "V1"), clips: [makeMediaClip(cam.id, 0, 6, 5, { id: "clip_late" })] },
    ], "ver_gap");
    const gappedUrl = guessWorkingThumbnail(
      { project, timeline: gapped, cutDuration: timelineDuration(gapped), media: project.media },
      makeTask(),
    );
    expect(gappedUrl).toContain("/projects/prj_1/versions/ver_gap/frame");
    expect(gappedUrl).toContain("frame=210"); // (5 + 2)s * 30fps
  });

  it("before any cut exists, prefers the visual clip Scarlet is inspecting, then main video, then main image", () => {
    const broll = video("med_broll", { duration: 10 });
    const talking = video("med_talking", { duration: 60 });
    const broken = video("med_broken", { status: "failed" });
    const missing = video("med_missing", { missing: true });
    const mic = audio("med_mic");
    const photo = image("med_photo");
    const project = { ...createProject("Fresh"), id: "prj_1", media: [broken, missing, mic, broll, talking, photo] };
    const frameSpy = vi.spyOn(api, "frameUrl");

    const events: TaskEvent[] = [
      { id: "e1", taskId: "task_1", at: NOW, type: "tool", text: "media_profile", data: { tool: "media_profile", input: { mediaId: talking.id } } },
      { id: "e2", taskId: "task_1", at: NOW, type: "tool", text: "media_profile", data: { tool: "media_profile", input: { mediaId: mic.id } } },
    ];
    const inspected = latestVisualMediaId(events, project.media);
    expect(inspected).toBe(talking.id);

    const fromInspected = guessWorkingThumbnail({ project, timeline: null, cutDuration: undefined, media: project.media }, makeTask(), inspected);
    expect(fromInspected).toContain("/media/med_talking/frame");
    expect(frameSpy).toHaveBeenLastCalledWith("med_talking", 2, 160);

    const fromMainVideo = guessWorkingThumbnail({ project, timeline: null, cutDuration: undefined, media: project.media }, makeTask());
    expect(fromMainVideo).toContain("/media/med_broll/frame");
    expect(frameSpy).toHaveBeenLastCalledWith("med_broll", 2, 160);

    const imageOnly = { ...project, media: [mic, photo] };
    const fromImage = guessWorkingThumbnail({ project: imageOnly, timeline: null, cutDuration: undefined, media: imageOnly.media }, makeTask());
    expect(fromImage).toContain("/media/med_photo/frame");
    expect(frameSpy).toHaveBeenLastCalledWith("med_photo", 0, 160);
  });

  it("returns undefined for audio-only projects so the filmstrip fallback icon stays", () => {
    const mic = audio("med_mic");
    const project = { ...createProject("Podcast"), id: "prj_1", media: [mic] };
    const audioTl = makeTimeline("prj_1", [
      { ...makeTrack("audio", "A1"), clips: [makeMediaClip(mic.id, 0, 20, 0, { id: "clip_a1" })] },
    ]);

    expect(guessWorkingThumbnail(
      { project, timeline: audioTl, cutDuration: timelineDuration(audioTl), media: project.media },
      makeTask(),
    )).toBeUndefined();

    expect(guessWorkingThumbnail(
      { project, timeline: null, cutDuration: undefined, media: project.media },
      makeTask({ mediaId: mic.id }),
    )).toBeUndefined();
  });
});
