import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, type Project } from "@scarlet/timeline";
import {
  ATTEMPT_HEADER,
  LearnSession,
  TASK_HEADER,
  TaskLearnDraft,
  type Skill,
  type StyleGuideRecord,
  type Task,
  type User,
  type WsEvent,
} from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import * as ffmpeg from "../render/ffmpeg.js";
import {
  applyLearnTaskDraft,
  createLearnSession,
  publicLearnSession,
  saveLearnSessionToLibrary,
  waitForLearnPrep,
} from "./learn.js";
import { updateStyleGuide } from "./styleGuides.js";
import { saveTask } from "./tasks.js";
import * as webVideo from "./webVideo.js";

const still = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@scarlet/render", async importOriginal => ({
  ...await importOriginal<typeof import("@scarlet/render")>(),
  renderGraphicStill: (...args: unknown[]) => still.fn(...args),
}));

const editor = { id: "usr_1", name: "Editor" } as User;

function assertNoLastSave(session: LearnSession) {
  expect("lastSave" in session).toBe(false);
  expect(Object.prototype.hasOwnProperty.call(session, "lastSave")).toBe(false);
  expect(session.lastSave).toBeUndefined();
  expect(JSON.stringify(session)).not.toContain('"lastSave"');
}

describe("publicLearnSession", () => {
  it("omits lastSave without mutating the input and preserves all other fields", () => {
    const withSnapshot = LearnSession.parse({
      id: "lrn_1",
      name: "studio-look",
      styleDraft: {
        description: "Crisp dark cards",
        instructions: "Keep captions centered.",
        graphics: [{ id: "gfx_1", name: "Lower third", kind: "graphic", html: "<div>Title</div>", editableText: true, usageRule: "Intro" }],
        transitions: [{ id: "tr_1", name: "Dissolve", type: "dissolve", duration: 0.25, direction: "left", usageRule: "Chapters", isDefault: true }],
      },
      skillDraft: { description: "Fast pacing", instructions: "Cut long pauses." },
      styleGuideId: "sty_1",
      skillId: "skl_1",
      savedAt: "2026-12-25T10:00:00.000Z",
      lastSave: {
        style: {
          description: "Crisp dark cards",
          instructions: "Keep captions centered.",
          graphics: [{ id: "gfx_1", name: "Lower third", kind: "graphic", html: "<div>Title</div>", editableText: true, usageRule: "Intro" }],
          transitions: [{ id: "tr_1", name: "Dissolve", type: "dissolve", duration: 0.25, direction: "left", usageRule: "Chapters", isDefault: true }],
        },
        skill: { description: "Fast pacing", content: "---\nname: studio-look\n---\n\nCut long pauses.\n" },
      },
      createdAt: "2026-12-25T09:00:00.000Z",
      updatedAt: "2026-12-25T10:00:00.000Z",
    });

    const snapshotCopy = structuredClone(withSnapshot.lastSave);
    const result = publicLearnSession(withSnapshot);

    assertNoLastSave(result);
    expect(withSnapshot.lastSave).toEqual(snapshotCopy);
    const { lastSave: _lastSave, ...expected } = withSnapshot;
    expect(result).toEqual(expected);
  });

  it("returns the same session object when lastSave is absent and drops an explicit undefined key", () => {
    const withoutSnapshot = LearnSession.parse({
      id: "lrn_2",
      name: "",
      createdAt: "2026-12-25T09:00:00.000Z",
      updatedAt: "2026-12-25T09:00:00.000Z",
    });
    expect("lastSave" in withoutSnapshot).toBe(false);
    expect(publicLearnSession(withoutSnapshot)).toBe(withoutSnapshot);

    const withUndefined: LearnSession = { ...withoutSnapshot, lastSave: undefined };
    expect("lastSave" in withUndefined).toBe(true);
    const stripped = publicLearnSession(withUndefined);
    assertNoLastSave(stripped);
    expect("lastSave" in withUndefined).toBe(true);
    expect(stripped).toEqual(withoutSnapshot);
  });
});

describe("Learn HTTP responses and WebSocket events omit lastSave", () => {
  let directory: string;
  let workspace: ScarletApp;
  let project: Project;
  let published: LearnSession[];
  let ffmpegSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "scarlet-learn-public-"));
    const chrome = join(directory, "chrome");
    writeFileSync(chrome, "");
    workspace = createApp({
      dataDir: join(directory, "data"),
      skillsSeedDir: join(directory, "empty-seed"),
      env: { SCARLET_CHROME: chrome },
      log: () => {},
    });
    workspace.ctx.render = {
      ...workspace.ctx.render,
      probeMedia: async () => ({ kind: "video", duration: 6, fps: 30, width: 1280, height: 720, hasAudio: false }),
      extractFrame: async () => Buffer.from("jpeg-bytes"),
    };
    ffmpegSpy = vi.spyOn(ffmpeg, "run").mockResolvedValue(Buffer.alloc(0));
    still.fn.mockReset();
    project = workspace.ctx.repos.projects.insert(
      createProject("Learn Public Test", { width: 1280, height: 720, fps: 30, aspect: "16:9" }),
    );
    published = [];
    workspace.ctx.bus.on("ws", (event: WsEvent) => {
      if (event.type === "learn_session.updated") published.push(event.learnSession);
    });
  });

  afterEach(async () => {
    ffmpegSpy.mockRestore();
    vi.restoreAllMocks();
    if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const api = (method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) =>
    workspace.app.request(`/api${path}`, {
      method,
      body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
      headers: {
        Authorization: `Bearer ${accessToken(workspace.ctx)}`,
        ...(body !== undefined && !(body instanceof FormData) && { "Content-Type": "application/json" }),
        ...extraHeaders,
      },
    });

  it("strips lastSave across HTTP endpoints and learn_session.updated events while preserving SQLite and merge behavior", async () => {
    const createRes = await api("POST", "/learn", { name: "commentary-look" });
    expect(createRes.status).toBe(201);
    const { learnSession: created } = await createRes.json() as { learnSession: LearnSession };
    assertNoLastSave(created);

    // Populate a rich draft and save directly via the service so lastSave is retained for callers and SQLite.
    applyLearnTaskDraft(workspace.ctx, created.id, TaskLearnDraft.parse({
      style: {
        description: "Original description",
        instructions: "Use crisp lower thirds.",
        graphics: [{
          id: "gfx_lt",
          name: "Lower third",
          kind: "graphic",
          html: "<div data-slot='title'>Speaker Name</div>",
          editableText: true,
          usageRule: "Introduce speaker",
        }],
        transitions: [{
          id: "tr_1",
          name: "Quick dissolve",
          type: "dissolve",
          duration: 0.25,
          direction: "left",
          usageRule: "Between sections",
          isDefault: true,
        }],
      },
      skill: {
        description: "Tight commentary rhythm.",
        instructions: "Trim pauses longer than 0.4s.",
      },
    }));

    const directSaved = await saveLearnSessionToLibrary(workspace.ctx, editor, created.id);
    expect(directSaved.learnSession.lastSave).toBeDefined();
    expect(directSaved.learnSession.lastSave?.style.transitions).toHaveLength(1);

    const storedAfterDirect = workspace.ctx.repos.learnSessions.get(created.id)!;
    expect(storedAfterDirect.lastSave).toEqual(directSaved.learnSession.lastSave);

    // Second saved session so GET /learn checks multiple entries.
    const second = createLearnSession(workspace.ctx, editor, { name: "second-look" });
    applyLearnTaskDraft(workspace.ctx, second.id, TaskLearnDraft.parse({
      style: { description: "Second style" },
      skill: { instructions: "Keep shots steady." },
    }));
    await saveLearnSessionToLibrary(workspace.ctx, editor, second.id);

    // GET /learn
    const listRes = await api("GET", "/learn");
    expect(listRes.status).toBe(200);
    const { learnSessions } = await listRes.json() as { learnSessions: LearnSession[] };
    expect(learnSessions).toHaveLength(2);
    for (const s of learnSessions) assertNoLastSave(s);

    // GET /learn/:learnId
    const getRes = await api("GET", `/learn/${created.id}`);
    expect(getRes.status).toBe(200);
    const { learnSession: fetched } = await getRes.json() as { learnSession: LearnSession };
    assertNoLastSave(fetched);
    const { lastSave: _omitted, ...expectedFetched } = storedAfterDirect;
    expect(fetched).toEqual(expectedFetched);

    // PUT /learn/:learnId
    const putRes = await api("PUT", `/learn/${created.id}`, {
      styleDraft: { instructions: "Use crisp lower thirds with dark backdrop." },
    });
    expect(putRes.status).toBe(200);
    const { learnSession: updated } = await putRes.json() as { learnSession: LearnSession };
    assertNoLastSave(updated);

    // POST /learn/:learnId/videos (multipart upload)
    const fd = new FormData();
    fd.append("file", new Blob([Buffer.from("fake-mp4")], { type: "video/mp4" }), "ref-upload.mp4");
    const uploadRes = await api("POST", `/learn/${created.id}/videos`, fd);
    expect(uploadRes.status).toBe(201);
    const uploaded = await uploadRes.json() as { video: LearnSession["videos"][number]; learnSession: LearnSession };
    assertNoLastSave(uploaded.learnSession);
    await waitForLearnPrep(workspace.ctx, created.id);

    // POST /learn/:learnId/videos/url
    vi.spyOn(webVideo, "aboutWebVideo").mockResolvedValue({
      url: "https://example.com/watch?v=1",
      title: "Ref URL",
      duration: 5,
      width: 1280,
      height: 720,
    } as Awaited<ReturnType<typeof webVideo.aboutWebVideo>>);
    vi.spyOn(webVideo, "saveWebVideoPart").mockRejectedValue(new Error("skip download"));
    const urlRes = await api("POST", `/learn/${created.id}/videos/url`, { url: "https://example.com/watch?v=1" });
    expect(urlRes.status).toBe(201);
    const fromUrl = await urlRes.json() as { video: LearnSession["videos"][number]; learnSession: LearnSession };
    assertNoLastSave(fromUrl.learnSession);
    await waitForLearnPrep(workspace.ctx, created.id);

    // DELETE /learn/:learnId/videos/:videoId
    const delVideoRes = await api("DELETE", `/learn/${created.id}/videos/${fromUrl.video.id}`);
    expect(delVideoRes.status).toBe(200);
    assertNoLastSave(((await delVideoRes.json()) as { learnSession: LearnSession }).learnSession);

    // POST /learn/:learnId/preview (missingFonts leaves learnSession omitted; rendered preview strips lastSave)
    still.fn.mockResolvedValueOnce({ png: Buffer.alloc(0), missingFonts: [{ family: "MissingSans" }] });
    const missingFontRes = await api("POST", `/learn/${created.id}/preview`, { html: "<div>hi</div>" });
    expect(missingFontRes.status).toBe(200);
    const missingFontBody = await missingFontRes.json() as { learnSession?: LearnSession; missingFonts: unknown[] };
    expect("learnSession" in missingFontBody).toBe(false);
    expect(missingFontBody.missingFonts).toHaveLength(1);

    still.fn.mockResolvedValueOnce({ png: Buffer.from("png-bytes"), missingFonts: [] });
    const previewRes = await api("POST", `/learn/${created.id}/preview`, { html: "<div>preview</div>" });
    expect(previewRes.status).toBe(200);
    const previewBody = await previewRes.json() as { learnSession: LearnSession };
    assertNoLastSave(previewBody.learnSession);

    // POST /projects/:id/tasks/:taskId/learn-draft
    const runRes = await api("POST", `/learn/${created.id}/run`, { prompt: "Refine style.", agent: "gemini" });
    expect(runRes.status).toBe(201);
    const { task } = await runRes.json() as { task: Task };
    const startedAt = new Date().toISOString();
    saveTask(workspace.ctx, { ...task, state: "running", hostId: "host_1", startedAt });
    const draftRes = await api("POST", `/projects/${project.id}/tasks/${task.id}/learn-draft`, {
      learnSessionId: created.id,
      hostId: "host_1",
      style: { instructions: "Use crisp lower thirds with dark backdrop and subtle border." },
    }, { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: startedAt });
    expect(draftRes.status).toBe(200);
    assertNoLastSave(((await draftRes.json()) as { learnSession: LearnSession }).learnSession);

    // Editor edits the saved style's description directly before re-saving; mergeLearnStyle must keep it
    // while pulling in Learn's updated instructions, proving SQLite retained lastSave intact.
    updateStyleGuide(workspace.ctx, editor, directSaved.styleGuide, { description: "Editor custom description" });

    // POST /learn/:learnId/save (also exercises the preview-copy publish path)
    const saveRes = await api("POST", `/learn/${created.id}/save`, {});
    expect(saveRes.status).toBe(200);
    const saved = await saveRes.json() as { learnSession: LearnSession; styleGuide: StyleGuideRecord; skill: Skill };
    assertNoLastSave(saved.learnSession);
    expect(saved.styleGuide.description).toBe("Editor custom description");
    expect(saved.styleGuide.instructions).toBe("Use crisp lower thirds with dark backdrop and subtle border.");

    // SQLite retains the updated lastSave snapshot including preview metadata.
    const storedAfterResave = workspace.ctx.repos.learnSessions.get(created.id)!;
    expect(storedAfterResave.lastSave).toBeDefined();
    expect(storedAfterResave.lastSave?.style.instructions).toBe("Use crisp lower thirds with dark backdrop and subtle border.");
    expect(storedAfterResave.lastSave?.style.transitions).toHaveLength(1);
    expect(storedAfterResave.lastSave?.style.preview).toEqual(previewBody.learnSession.styleDraft.preview);

    // Every emitted learn_session.updated bus event omitted lastSave.
    expect(published.length).toBeGreaterThanOrEqual(8);
    for (const eventSession of published) assertNoLastSave(eventSession);
  });
});
