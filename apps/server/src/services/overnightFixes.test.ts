import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { createNote } from "./notes.js";
import { settingsLine } from "./machine.js";
import { mixReader } from "./mixLoudness.js";
import { ingestMedia } from "./ingest.js";
import { readPassRepeats } from "./passRepeats.js";
import { storeVersion } from "./timeline.js";
import * as repeatAudit from "./dialogueRepeatAudit.js";
import * as heardSlipsMod from "./heardSlips.js";

let dataDir: string;
let app: ScarletApp;
let project: Project;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-overnight-fixes-"));
  app = createApp({ dataDir, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Overnight fixes"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

it("attributes agent-created notes and their activity entry to the calling agent", async () => {
  const startedAt = "2026-12-25T00:00:00.000Z";
  const task = app.ctx.repos.tasks.put({
    id: "tsk_agent_note",
    projectId: project.id,
    kind: "edit",
    agent: "gemini",
    model: "sample-model",
    instruction: "Review",
    state: "running",
    createdBy: { type: "human", name: "Editor" },
    startedAt,
    context: {},
    createdAt: startedAt,
    updatedAt: startedAt,
  });
  const { note } = await createNote(app.ctx, localUser(app.ctx), project.id, { time: 5, text: "To do: check frame" }, { taskId: task.id, startedAt });
  expect(note.author).toEqual({ type: "agent", id: "gemini", name: "gemini", model: "sample-model" });
  const [entry] = app.ctx.repos.activity.select("project_id = ? AND type = ?", [project.id, "note.added"]);
  expect(entry?.actor).toEqual({ type: "agent", id: "gemini", name: "gemini", model: "sample-model" });
  expect(entry?.summary).toContain("Gemini noted at");
});

it("maps ChromeNotFound to HTTP 422 chrome_not_found instead of HTTP 500", async () => {
  const prev = process.env.SCARLET_CHROME;
  process.env.SCARLET_CHROME = join(dataDir, "no-such-chrome");
  try {
    const form = new FormData();
    form.set("options", JSON.stringify({ name: "Card", duration: 1, width: 320, height: 180 }));
    form.set("html", "<html><body>Hi</body></html>");
    const res = await app.app.request(`/api/projects/${project.id}/graphics/preview`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken(app.ctx)}` },
      body: form,
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "chrome_not_found" } });
  } finally {
    if (prev === undefined) delete process.env.SCARLET_CHROME;
    else process.env.SCARLET_CHROME = prev;
  }
});

it("rejects media uploads immediately with probe_failed when FFprobe is unavailable", async () => {
  const prev = process.env.SCARLET_FFPROBE;
  process.env.SCARLET_FFPROBE = join(dataDir, "no-such-ffprobe");
  try {
    let bodyRead = false;
    const stream = new ReadableStream({
      pull(controller) {
        bodyRead = true;
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const res = await app.app.request(`/api/projects/${project.id}/media`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken(app.ctx)}`,
        "Content-Type": "multipart/form-data; boundary=----scarlet",
        "Content-Length": "1024",
      },
      body: stream,
      // @ts-expect-error Node fetch accepts duplex for ReadableStream bodies
      duplex: "half",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "probe_failed" } });
    expect(bodyRead).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.SCARLET_FFPROBE;
    else process.env.SCARLET_FFPROBE = prev;
  }
});

it("upgrades an auto-matched format on sequential single-file imports before editing starts, and respects explicit choices", async () => {
  const screenFile = join(dataDir, "screen.mov");
  const camFile = join(dataDir, "cam.mov");
  await writeFile(screenFile, "screen");
  await writeFile(camFile, "cam");
  const probe = vi.spyOn(app.ctx.render, "probeMedia");
  probe.mockResolvedValueOnce({ kind: "video", duration: 10, width: 3024, height: 1964, fps: 50.275, hasAudio: false });
  probe.mockResolvedValueOnce({ kind: "video", duration: 10, width: 3840, height: 2160, fps: 29.993, hasAudio: true });
  const tx = { provider: undefined, revision: 0, signal: new AbortController().signal };

  await ingestMedia(app.ctx, app.ctx.repos.projects.header(project.id)!, { type: "upload", path: screenFile, hash: "h1" }, { name: "screen.mov", transcription: tx });
  expect(app.ctx.repos.projects.header(project.id)!.settings).toMatchObject({ width: 3024, height: 1964, aspect: "custom" });
  expect(app.ctx.repos.projects.formatMatched(project.id)).toBe(true);

  await ingestMedia(app.ctx, app.ctx.repos.projects.header(project.id)!, { type: "upload", path: camFile, hash: "h2" }, { name: "cam.mov", transcription: tx });
  expect(app.ctx.repos.projects.header(project.id)!.settings).toMatchObject({ width: 3840, height: 2160, aspect: "16:9" });

  // Once upgraded to a standard shape, a later standard import keeps it locked.
  expect(app.ctx.repos.projects.formatMatched(project.id)).toBe(false);
  const thirdFile = join(dataDir, "third.mov");
  await writeFile(thirdFile, "third");
  probe.mockResolvedValueOnce({ kind: "video", duration: 10, width: 7680, height: 4320, fps: 60, hasAudio: true });
  await ingestMedia(app.ctx, app.ctx.repos.projects.header(project.id)!, { type: "upload", path: thirdFile, hash: "h3" }, { name: "third.mov", transcription: tx });
  expect(app.ctx.repos.projects.header(project.id)!.settings).toMatchObject({ width: 3840, height: 2160, aspect: "16:9" });

  // Explicit choice on a custom-shape project also stays locked against a later standard import.
  const customProject = app.ctx.repos.projects.insert(createProject("Custom chosen"));
  app.ctx.repos.projects.update(customProject.id, { settings: { width: 3024, height: 1964, aspect: "custom", fps: 60 } });
  const fourthFile = join(dataDir, "fourth.mov");
  await writeFile(fourthFile, "fourth");
  probe.mockResolvedValueOnce({ kind: "video", duration: 10, width: 3840, height: 2160, fps: 30, hasAudio: true });
  await ingestMedia(app.ctx, app.ctx.repos.projects.header(customProject.id)!, { type: "upload", path: fourthFile, hash: "h4" }, { name: "fourth.mov", transcription: tx });
  expect(app.ctx.repos.projects.header(customProject.id)!.settings).toMatchObject({ width: 3024, height: 1964, aspect: "custom" });
});

it("names the video duration when mixLoudness end time exceeds the timeline", async () => {
  const tl = {
    ...emptyTimeline(project.id),
    version: "v1",
    tracks: [{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("m1", 0, 10, 0)] }],
  };
  const read = mixReader(app.ctx);
  await expect(read(app.ctx.repos.projects.get(project.id)!, tl, { from: 0, to: 10.5 }, 0))
    .rejects.toThrow(/past the end of the video \(10\.000 s\)/);
});

it("aborts readPassRepeats promptly with cut_changed when head moves mid-audit", async () => {
  const v1 = storeVersion(app.ctx, project.id, emptyTimeline(project.id), { parent: null, description: "v1" }).version!;
  const v2 = storeVersion(app.ctx, project.id, {
    ...emptyTimeline(project.id),
    tracks: [{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("m1", 0, 5, 0)] }],
  }, { parent: v1, description: "v2" }).version!;
  app.ctx.repos.projects.update(project.id, { head: v1 });
  const startedAt = "2026-12-25T00:00:00.000Z";
  const task = app.ctx.repos.tasks.put({
    id: "tsk_repeat_abort",
    projectId: project.id,
    kind: "edit",
    agent: "codex",
    model: "sample-model",
    instruction: "Cut",
    state: "running",
    createdBy: { type: "human", name: "Editor" },
    startedAt,
    context: {},
    createdAt: startedAt,
    updatedAt: startedAt,
  });
  let aborted = false;
  vi.spyOn(repeatAudit, "auditDialogueAudio").mockImplementation((_ctx, _p, _tl, _t, sig) => new Promise((_res, rej) => {
    sig.addEventListener("abort", () => { aborted = true; rej(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
    queueMicrotask(() => {
      const updated = app.ctx.repos.projects.update(project.id, { head: v2 });
      app.ctx.bus.publish({ type: "project.updated", projectId: project.id, project: updated });
    });
  }));
  vi.spyOn(heardSlipsMod, "heardSlips").mockResolvedValue([]);
  await expect(readPassRepeats(app.ctx, task, { version: v1, keep: [], offset: 0 }, new AbortController().signal))
    .rejects.toMatchObject({ status: 409, code: "cut_changed" });
  expect(aborted).toBe(true);
});

it("logs the resolved local transcription model when settingsLine is given one", () => {
  const s = app.ctx.settings();
  expect(settingsLine(s, "crisperwhisper")).toContain("local_model=crisperwhisper");
});
