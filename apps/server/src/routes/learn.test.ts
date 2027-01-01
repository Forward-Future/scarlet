import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findChrome, hasChrome, resolveFfmpeg } from "@scarlet/render";
import { createProject, type Project } from "@scarlet/timeline";
import { ATTEMPT_HEADER, TASK_HEADER, TaskLearnDraft, type LearnSession, type Skill, type StyleGuideRecord, type Task, type TaskPrompt } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { run } from "../render/ffmpeg.js";
import { applyLearnTaskDraft, waitForLearnPrep } from "../services/learn.js";
import * as transcription from "../transcribe/index.js";
import { saveTask } from "../services/tasks.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-learn-test-"));
  workspace = createApp({
    dataDir: directory,
    skillsSeedDir: join(directory, "empty-seed"),
    env: hasChrome() ? { SCARLET_CHROME: findChrome() } : {},
    log: () => {},
  });
  project = workspace.ctx.repos.projects.insert(
    createProject("Learn Test", { width: 1280, height: 720, fps: 30, aspect: "16:9" }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const auth = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
function api(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) {
  return workspace.app.request("/api" + path, {
    method,
    body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
    headers: {
      ...auth(),
      ...(body !== undefined && !(body instanceof FormData) && { "Content-Type": "application/json" }),
      ...extraHeaders,
    },
  });
}

async function makeSyntheticVideo(filePath: string) {
  // 2.4s synthetic video with a visual cut at 1.2s + 1kHz tone and silence gap so FFmpeg measurements exercise every metric.
  await run(resolveFfmpeg(), [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    "-f", "lavfi", "-i", "color=c=#18181b:s=320x180:d=1.2:r=24",
    "-f", "lavfi", "-i", "color=c=#f59e0b:s=320x180:d=1.2:r=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.8",
    "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=0.8",
    "-f", "lavfi", "-i", "sine=frequency=660:duration=0.8",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a][3:a][4:a]concat=n=3:v=0:a=1[a]",
    "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "64k", "-y", filePath,
  ]);
}

describe("Learn mode server routes", () => {
  it("pairs an original with just its finished video and validates the evidence behind the review", async () => {
    const { learnSession: { id } } = await (await api("POST", "/learn", {})).json() as { learnSession: LearnSession };
    const sample = join(directory, "example.mp4");
    await makeSyntheticVideo(sample);
    const add = (originalFor?: string) => api("POST", `/learn/${id}/videos`, { path: sample, originalFor }, { Authorization: "Bearer " + editorToken(workspace.ctx) });
    const upload = async (originalFor?: string) => {
      const res = await add(originalFor);
      expect(res.status).toBe(201);
      return (await res.json() as { video: { id: string } }).video.id;
    };
    const first = await upload();
    const second = await upload();
    const original = await upload(second);
    expect((await add(second)).status).toBe(409);
    expect((await add(original)).status).toBe(409);
    await waitForLearnPrep(workspace.ctx, id);
    const submit = (videoIds: string[], fromOriginal = false, selected?: string[]) => applyLearnTaskDraft(workspace.ctx, id, {
      skill: { instructions: "Start with the speaker." },
      review: { choices: [{ rule: "Start with the speaker.", videoIds, fromOriginal }] },
    }, selected);
    expect(() => submit([first, first])).toThrow(/Cite/);
    expect(() => submit([original])).toThrow(/Cite/);
    expect(() => submit([first], true)).toThrow(/Cite/);
    expect(() => submit([second], true, [second])).toThrow(/Cite/);
    expect(() => submit([first], false, [second])).toThrow(/Cite/);
    expect(submit([first, second]).review?.finishedCount).toBe(2);
    expect(submit([first], false, [first]).review?.finishedCount).toBe(1);
    expect(submit([first, second]).needsStudy).toBe(false);
    expect(submit([second], true).review?.choices[0]?.fromOriginal).toBe(true);
    const start = await api("POST", `/learn/${id}/run`, { agent: "gemini" });
    const { task } = await start.json() as { task: Task };
    const prompt = await (await api("GET", `/tasks/${task.id}/prompt`)).json() as TaskPrompt;
    expect(prompt.instruction).toContain(`original recording for ${second}`);
    expect((await api("DELETE", `/learn/${id}/videos/${original}`)).status).toBe(409);
    saveTask(workspace.ctx, { ...task, state: "done" });
    const remove = await api("DELETE", `/learn/${id}/videos/${second}`);
    const { learnSession } = await remove.json() as { learnSession: LearnSession };
    expect(learnSession.videos.map(v => v.id)).toEqual([first]);
    expect(learnSession.review).toBeUndefined();
    expect(learnSession.needsStudy).toBe(true);
  });

  it("finds gaps between embedded cues over continuous audio and supplies the motion between closing stills", async () => {
    const { learnSession: { id } } = await (await api("POST", "/learn", {})).json() as { learnSession: LearnSession };
    const reader = vi.spyOn(transcription, "getReadBackProvider");
    const path = join(directory, "continuous.mp4");
    const captions = join(directory, "captions.srt");
    writeFileSync(captions, [
      "1", "00:00:00,100 --> 00:00:01,200", "Sample words", "",
      "2", "00:00:03,800 --> 00:00:04,500", "More words", "",
    ].join("\n"));
    await run(resolveFfmpeg(), [
      "-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc2=s=160x90:d=5:r=15",
      "-f", "lavfi", "-i", "sine=frequency=640:duration=5", "-i", captions,
      "-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx264", "-preset", "ultrafast",
      "-c:a", "aac", "-c:s", "mov_text", path,
    ]);
    const added = await api("POST", `/learn/${id}/videos`, { path }, { Authorization: "Bearer " + editorToken(workspace.ctx) });
    expect(added.status).toBe(201);
    await waitForLearnPrep(workspace.ctx, id);
    const video = workspace.ctx.repos.learnSessions.get(id)!.videos[0]!;
    expect(video.measurements?.speechGaps).toMatchObject({ source: "captions", windows: [{ start: 1.2, end: 3.8 }] });
    expect(reader).not.toHaveBeenCalled();
    expect(JSON.stringify(video)).not.toContain("Sample words");
    const transcript = await api("GET", `/learn/${id}/videos/${video.id}/transcript`);
    expect(await transcript.json()).toMatchObject({ source: "captions", transcript: "[0.1–1.2] Sample words\n[3.8–4.5] More words" });
    const sheet = video.closingSheet!;
    expect(sheet.timestamps.length).toBeGreaterThan(12);
    expect(sheet.timestamps.at(-1)).toBeGreaterThan(4.8);
    expect(video.keyFrames.map(f => f.id)).not.toContain(sheet.frameId);
    const image = await api("GET", `/learn/${id}/videos/${video.id}/frames/${sheet.frameId}`);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/jpeg");
    expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  });

  it("reads uncaptioned speech locally once and gives the model timed evidence on request", async () => {
    const { learnSession: { id } } = await (await api("POST", "/learn", {})).json() as { learnSession: LearnSession };
    const path = join(directory, "uncaptioned.mp4");
    await makeSyntheticVideo(path);
    const transcribe = vi.fn(async ({ path: wav }: transcription.TranscribeInput) => {
      expect(readFileSync(wav).subarray(0, 4).toString()).toBe("RIFF");
      return { segments: [
        { id: "a", start: 0, end: 1.8, text: "First second", words: [
          { text: "First", start: 0.1, end: 0.4 }, { text: "second", start: 1.5, end: 1.8 },
        ] },
        { id: "b", start: 0.6, end: 1.1, text: "[Music]", words: [] },
        { id: "c", start: 2, end: 2.1, text: "Third", words: [] },
        { id: "d", start: 2.1, end: 2.6, text: "Last", words: [{ text: "Last", start: 2.2, end: 2.6 }] },
      ] };
    });
    vi.spyOn(transcription, "getReadBackProvider").mockResolvedValue({ provider: { name: "whispercpp", transcribe } });
    await api("POST", `/learn/${id}/videos`, { path }, { Authorization: "Bearer " + editorToken(workspace.ctx) });
    await waitForLearnPrep(workspace.ctx, id);
    const video = workspace.ctx.repos.learnSessions.get(id)!.videos[0]!;
    expect(video.measurements?.speechGaps).toMatchObject({ source: "local transcript", hasTranscript: true,
      windows: [{ start: 0.4, end: 1.5 }, { start: 1.8, end: 2 }, { start: 2.1, end: 2.2 }] });
    expect(JSON.stringify(video)).not.toContain("First second");
    const url = `/learn/${id}/videos/${video.id}`;
    for (let i = 0; i < 2; i++) {
      const response = await api("GET", url + "/transcript");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ transcript: `[0–1.8] First second\n[2–2.1] Third\n[2.1–${Math.round(video.duration! * 100) / 100}] Last` });
    }
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(existsSync(transcribe.mock.calls[0]![0].path)).toBe(false);
    await api("DELETE", url);
    expect((await api("GET", url + "/transcript")).status).toBe(404);
  });

  it.each(["failed", "cloud"] as const)("keeps a reference usable after %s transcription is skipped", async mode => {
    const { learnSession: { id } } = await (await api("POST", "/learn", {})).json() as { learnSession: LearnSession };
    const path = join(directory, "fallback.mp4");
    await makeSyntheticVideo(path);
    const transcribe = vi.fn().mockRejectedValue(new Error("Unavailable"));
    vi.spyOn(transcription, "getReadBackProvider").mockResolvedValue({
      provider: { name: mode === "failed" ? "whispercpp" : "openai", transcribe },
    });
    await api("POST", `/learn/${id}/videos`, { path }, { Authorization: "Bearer " + editorToken(workspace.ctx) });
    await waitForLearnPrep(workspace.ctx, id);
    const video = workspace.ctx.repos.learnSessions.get(id)!.videos[0]!;
    expect(video.status).toBe("ready");
    expect(video.measurements?.speechGaps?.source).toBe("voice activity");
    expect(transcribe).toHaveBeenCalledTimes(mode === "failed" ? 1 : 0);
    expect((await api("GET", `/learn/${id}/videos/${video.id}/transcript`)).status).toBe(404);
  });

  it("removes one graphic from a study whose graphics come to more than 2 MB", async () => {
    const { learnSession: { id } } = await (await api("POST", "/learn", {})).json() as { learnSession: LearnSession };
    const graphics = Array.from({ length: 12 }, (_, i) => ({ id: `gfx_${i}`, name: `Card ${i}`, kind: "graphic", html: "x".repeat(200_000), editableText: true, usageRule: "" }));
    applyLearnTaskDraft(workspace.ctx, id, TaskLearnDraft.parse({ style: { graphics } }));
    // Its page sends every one it keeps.
    const res = await api("PUT", `/learn/${id}`, { styleDraft: { graphics: graphics.slice(1) } });
    expect(await res.json()).toMatchObject({ learnSession: { styleDraft: { graphics: graphics.slice(1).map(g => ({ id: g.id })) } } });
  });

  it("supports session CRUD, video upload with deterministic FFmpeg measurements, frame/clip/audio extraction, draft updates, and atomic Style + Skill publish", async () => {
    // 1. Create Learn session
    const createdRes = await api("POST", "/learn", {});
    expect(createdRes.status).toBe(201);
    const { learnSession: created } = await createdRes.json() as { learnSession: LearnSession };
    expect(created.id).toMatch(/^lrn_/);
    expect(created.name).toBe("");

    // 2. Upload synthetic reference video and await FFmpeg preparation
    const samplePath = join(directory, "sample-ref.mp4");
    await makeSyntheticVideo(samplePath);
    const fd = new FormData();
    fd.append("file", new Blob([readFileSync(samplePath)], { type: "video/mp4" }), "episode-01.mp4");
    const uploadRes = await api("POST", `/learn/${created.id}/videos`, fd);
    expect(uploadRes.status).toBe(201);
    const { video } = await uploadRes.json() as { video: LearnSession["videos"][number] };
    expect(video.name).toBe("episode-01.mp4");

    await waitForLearnPrep(workspace.ctx, created.id);
    const readyRes = await api("GET", `/learn/${created.id}`);
    expect(readyRes.status).toBe(200);
    const { learnSession: prepared } = await readyRes.json() as { learnSession: LearnSession };
    const readyVideo = prepared.videos.find(v => v.id === video.id)!;
    expect(readyVideo.status).toBe("ready");
    expect(readyVideo.duration).toBeGreaterThan(2);
    expect(readyVideo.fps).toBeCloseTo(24);
    expect(readyVideo.measurements?.cutsPerMinute).toBeGreaterThan(0);
    expect(readyVideo.measurements?.integratedLufs).toBeDefined();
    expect(readyVideo.measurements?.speechGaps?.source).toBe("voice activity");
    expect(readyVideo.measurements?.pausesPerMinute).toBeUndefined();
    expect(readyVideo.keyFrames.length).toBeGreaterThan(0);

    // 3. Poster, key frame, dynamic frame, clip, and WAV audio endpoints all serve valid bytes
    const posterRes = await api("GET", `/learn/${created.id}/videos/${video.id}/poster`);
    expect(posterRes.status).toBe(200);
    expect(posterRes.headers.get("content-type")).toBe("image/jpeg");

    const kfRes = await api("GET", `/learn/${created.id}/videos/${video.id}/frames/${readyVideo.keyFrames[0]!.id}`);
    expect(kfRes.status).toBe(200);
    expect((await kfRes.arrayBuffer()).byteLength).toBeGreaterThan(100);

    const frameRes = await api("GET", `/learn/${created.id}/videos/${video.id}/frame?t=0.5&w=320`);
    expect(frameRes.status).toBe(200);
    expect(frameRes.headers.get("content-type")).toBe("image/jpeg");

    const clipRes = await api("GET", `/learn/${created.id}/videos/${video.id}/clip?from=0&to=1.5&h=180`);
    expect(clipRes.status).toBe(200);
    expect(clipRes.headers.get("content-type")).toBe("video/mp4");
    expect((await clipRes.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    const audioRes = await api("GET", `/learn/${created.id}/videos/${video.id}/audio?from=0&to=1.5`);
    expect(audioRes.status).toBe(200);
    expect(audioRes.headers.get("content-type")).toBe("audio/wav");
    expect((await audioRes.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    const short = await api("GET", `/learn/${created.id}/videos/${video.id}/audio?from=0.5&to=0.6`);
    expect(short.status).toBe(200);
    const bytes = (await short.arrayBuffer()).byteLength;
    expect(bytes).toBeGreaterThan(3000);
    expect(bytes).toBeLessThan(4000); // 100 ms of 16 kHz mono PCM plus the WAV header

    // 4. Direct learn_from_video task creation on project tasks is rejected
    const badDirect = await api("POST", `/projects/${project.id}/tasks`, {
      kind: "learn_from_video",
      agent: "gemini",
      instruction: "Study this",
    });
    expect(badDirect.status).toBe(400);

    // 5. Launch via /learn/:id/run -> kept out of project tasks, generates Learn prompt, blocks project edits, allows authorized draft save
    const runRes = await api("POST", `/learn/${created.id}/run`, {
      prompt: "Match the pacing and lower thirds.",
      agent: "gemini",
    });
    expect(runRes.status).toBe(201);
    const { task } = await runRes.json() as { task: Task };
    expect(task.kind).toBe("learn_from_video");
    expect(task.context.learnSessionId).toBe(created.id);

    // Excluded from project conversation tasks
    const projectTasksRes = await api("GET", `/projects/${project.id}/tasks`);
    expect((await projectTasksRes.json() as { tasks: Task[] }).tasks.some(t => t.id === task.id)).toBe(false);

    // Prompt carries measurements & key frames
    const promptRes = await api("GET", `/tasks/${task.id}/prompt`);
    expect(promptRes.status).toBe(200);
    const promptBody = await promptRes.json() as TaskPrompt;
    expect(promptBody.systemPrompt).toContain("Scarlet Learn mode");
    expect(promptBody.instruction).toContain("episode-01.mp4");
    expect(promptBody.instruction).toContain("cuts/min");
    expect(promptBody.workspace).toBe(true);

    // Claim task as active on host_1
    const startedAt = new Date().toISOString();
    saveTask(workspace.ctx, { ...task, state: "running", hostId: "host_1", startedAt });
    const attemptHeaders = { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt };

    // Attempting to mutate any project fails with 400 (task belongs to library scope)
    const blockedEdit = await api("POST", `/projects/${project.id}/changes`, {
      baseVersion: "ver_1",
      description: "Should be blocked",
      ops: [],
    }, attemptHeaders);
    expect(blockedEdit.status).toBe(400);

    // Authorized draft save updates name, styleDraft, and skillDraft
    const draftRes = await api("POST", `/projects/${task.projectId}/tasks/${task.id}/learn-draft`, {
      learnSessionId: created.id,
      hostId: "host_1",
      name: "clean-commentary",
      style: {
        description: "Dark studio cards with amber accents.",
        instructions: "Keep cards minimal and dark.",
        captionStyle: { fontFamily: "Inter", fontSize: 52, color: "#FFFFFF" },
        graphics: [{
          id: "gfx_lt",
          name: "Lower third",
          kind: "graphic",
          html: "<div data-slot='title'>Speaker</div>",
          editableText: true,
          usageRule: "Introduce speaker",
        }],
        transitions: [{ id: "tr_1", name: "Quick dissolve", type: "dissolve", duration: 0.25, direction: "left", usageRule: "Between chapters" }],
        sounds: [{ id: "sfx_1", name: "Soft whoosh", source: "builtin", builtInId: "whoosh-soft", volumeDb: -16, usageRule: "On chapter entry" }],
      },
      skill: {
        description: "Fast commentary cuts with clean studio lower thirds.",
        instructions: "Cut pauses over 0.45s and aim for ~14 cuts/min.",
      },
    }, attemptHeaders);
    expect(draftRes.status).toBe(200);

    // Follow-up draft omitting graphic HTML preserves saved HTML
    const draft2Res = await api("POST", `/projects/${task.projectId}/tasks/${task.id}/learn-draft`, {
      learnSessionId: created.id,
      hostId: "host_1",
      style: {
        graphics: [{ id: "gfx_lt", name: "Lower third", kind: "graphic", editableText: true, usageRule: "Updated rule" }],
      },
    }, attemptHeaders);
    expect(draft2Res.status).toBe(200);
    const { learnSession: afterDraft2 } = await draft2Res.json() as { learnSession: LearnSession };
    expect(afterDraft2.styleDraft.graphics[0]?.html).toBe("<div data-slot='title'>Speaker</div>");
    expect(afterDraft2.styleDraft.graphics[0]?.usageRule).toBe("Updated rule");

    // Mark task done before publishing & deleting
    saveTask(workspace.ctx, { ...task, state: "done", hostId: "host_1", startedAt });

    // 6. Publish atomically to library -> creates linked @clean-commentary Style and /clean-commentary Skill
    const saveRes = await api("POST", `/learn/${created.id}/save`, {});
    expect(saveRes.status).toBe(200);
    const saved = await saveRes.json() as { learnSession: LearnSession; styleGuide: StyleGuideRecord; skill: Skill };
    expect(saved.styleGuide.name).toBe("clean-commentary");
    expect(saved.styleGuide.graphics).toHaveLength(1);
    expect(saved.skill.name).toBe("clean-commentary");
    // Auto-links @clean-commentary so invoking /clean-commentary activates the style automatically
    expect(saved.skill.content).toContain("@clean-commentary");
    expect(saved.learnSession.styleGuideId).toBe(saved.styleGuide.id);
    expect(saved.learnSession.skillId).toBe(saved.skill.id);

    // Re-saving updates the SAME linked Style & Skill instead of duplicating
    const resaveRes = await api("POST", `/learn/${created.id}/save`, { name: "clean-commentary-v2" });
    expect(resaveRes.status).toBe(200);
    const resaved = await resaveRes.json() as { learnSession: LearnSession; styleGuide: StyleGuideRecord; skill: Skill };
    expect(resaved.styleGuide.id).toBe(saved.styleGuide.id);
    expect(resaved.styleGuide.name).toBe("clean-commentary-v2");
    expect(resaved.skill.id).toBe(saved.skill.id);
    expect(resaved.skill.name).toBe("clean-commentary-v2");

    // 7. Delete cleans up session folder while keeping saved library Style & Skill intact
    const learnDir = workspace.ctx.paths.learnDir(created.id);
    expect(existsSync(learnDir)).toBe(true);
    const delRes = await api("DELETE", `/learn/${created.id}`);
    expect(delRes.status).toBe(200);
    expect(existsSync(learnDir)).toBe(false);
    expect(workspace.ctx.repos.styleGuides.get(saved.styleGuide.id)?.name).toBe("clean-commentary-v2");
    expect(workspace.ctx.repos.skills.get(saved.skill.id)?.name).toBe("clean-commentary-v2");
  });
});
