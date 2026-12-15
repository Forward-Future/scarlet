import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StyleGuideColorLook, withOtherWording, type LearnSession, type StyleGuideTransition, type User } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import * as ffmpeg from "../render/ffmpeg.js";
import { editorFirst } from "./editorFirst.js";
import {
  addLearnVideoFromStream,
  applyLearnTaskDraft,
  createLearnSession,
  deleteLearnVideo,
  extractLearnVideoFrame,
  learnGraphicThumbnail,
  learnPreviewImagePath,
  learnVideoKeyFramePath,
  saveLearnSessionToLibrary,
  updateLearnSession,
  waitForLearnPrep,
} from "./learn.js";
import { pictureLane } from "./pictureWork.js";
import { updateSkill } from "./skills.js";
import { updateStyleGuide } from "./styleGuides.js";

// Drawing a page needs a real headless Chrome: stand in for it, with a picture that says which page it drew.
const still = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@scarlet/render", async importOriginal => ({
  ...await importOriginal<typeof import("@scarlet/render")>(),
  renderGraphicStill: (...args: unknown[]) => still.fn(...args),
}));

const editor = { id: "usr_1", name: "Editor" } as User;

let directory: string;
let workspace: ScarletApp;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-learn-service-"));
  const chrome = join(directory, "chrome");
  writeFileSync(chrome, "");
  workspace = createApp({ dataDir: join(directory, "data"), skillsSeedDir: join(directory, "empty-seed"), env: { SCARLET_CHROME: chrome }, log: () => {} });
  still.fn.mockReset();
});

afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const ctx = () => workspace.ctx;
const session = (id: string) => ctx().repos.learnSessions.get(id)!;
const style = (s: LearnSession) => ctx().repos.styleGuides.get(s.styleGuideId!)!;
const skill = (s: LearnSession) => ctx().repos.skills.get(s.skillId!)!;
const transition = (id: string, over: Partial<StyleGuideTransition> = {}) =>
  ({ id, name: id, type: "dissolve", duration: 0.3, direction: "left", usageRule: "", isDefault: false, ...over }) as StyleGuideTransition;

describe("Learn reference frames", () => {
  beforeEach(() => {
    const measurements = vi.spyOn(ffmpeg, "run").mockResolvedValue(Buffer.alloc(0));
    return () => measurements.mockRestore();
  });

  async function prepare(decode: (time: number, signal: AbortSignal) => Promise<Buffer>) {
    const study = createLearnSession(ctx(), editor);
    ctx().render = {
      ...ctx().render,
      probeMedia: async () => ({ kind: "video", duration: 40, hasAudio: false }),
      extractFrame: async (_file, time, opts) => opts.width === 640 ? Buffer.from("poster") : decode(time, opts.signal!),
    };
    await addLearnVideoFromStream(ctx(), study.id, "reference.mp4", Buffer.from("sample"));
    return study.id;
  }

  it("publishes just the chosen still once, independent of the source video, and refuses other frames", async () => {
    const id = await prepare(async time => Buffer.from(String(time)));
    await waitForLearnPrep(ctx(), id);
    const video = session(id).videos[0]!;
    const frame = video.keyFrames[0]!;
    const draft = (assetId: string) => ({ style: { colorLook: StyleGuideColorLook.parse({
      name: "Studio", references: [{ assetId, label: "Daylight" }], grade: { saturation: 0.9 },
    }) } });
    expect(() => applyLearnTaskDraft(ctx(), id, draft("lf_other"))).toThrow(/key frame/);
    expect(() => applyLearnTaskDraft(ctx(), id, draft(frame.id), ["lv_other"])).toThrow(/key frame/);
    applyLearnTaskDraft(ctx(), id, draft(frame.id), [video.id]);
    expect(ctx().repos.styleGuides.select()).toHaveLength(0);
    const { styleGuide } = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "daylight" });
    expect(styleGuide.assets).toHaveLength(1);
    expect(styleGuide.colorLook).toMatchObject({ references: [{ assetId: frame.id, label: "Daylight" }], grade: { saturation: 0.9 } });
    const asset = styleGuide.assets[0]!;
    const target = join(ctx().paths.styleGuideAssets(styleGuide.id), asset.id, asset.name);
    rmSync(learnVideoKeyFramePath(ctx(), id, video.id, frame.id));
    expect((await saveLearnSessionToLibrary(ctx(), editor, id)).styleGuide.assets).toEqual(styleGuide.assets);
    expect(deleteLearnVideo(ctx(), id, video.id).styleDraft.colorLook?.references).toEqual([]);
    expect(await readFile(target, "utf8")).toBe(String(frame.time));
  });

  it("uses the recording's tagged camera transform for the poster, saved examples and fresh inspections", async () => {
    const study = createLearnSession(ctx(), editor);
    const calls: unknown[] = [];
    ctx().render = {
      ...ctx().render,
      probeMedia: async () => ({ kind: "video", duration: 2, hasAudio: false, color: { log: "S-Log3", gamut: "S-Gamut3.Cine" } }),
      extractFrame: async (_file, _time, opts) => {
        calls.push(opts.log);
        return Buffer.from("picture");
      },
    };
    await addLearnVideoFromStream(ctx(), study.id, "reference.mp4", Buffer.from("sample"));
    await waitForLearnPrep(ctx(), study.id);
    const video = session(study.id).videos[0]!;
    await extractLearnVideoFrame(ctx(), study.id, video.id, 1);
    expect(calls).toHaveLength(video.keyFrames.length + 2);
    for (const log of calls) expect(log).toEqual({ curve: "slog3", gamut: "sgamut3cine" });
  });

  it("reads two frames at a time and keeps the surviving pictures in order when the first finishes last", async () => {
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    const started: number[] = [];
    const background: boolean[] = [];
    const id = await prepare(async time => {
      const index = started.push(time) - 1;
      background.push(!!editorFirst.current()?.());
      if (index === 0) await first.promise;
      if (index === 1) await second.promise;
      if (index === 2) throw new Error("unreadable frame");
      return Buffer.from(String(time));
    });
    try {
      await vi.waitFor(() => expect(started).toHaveLength(2));
      expect(pictureLane(ctx()).queued).toBe(0);
      second.resolve();
      await vi.waitFor(() => expect(started).toHaveLength(8));
    } finally {
      first.resolve();
      second.resolve();
    }
    await waitForLearnPrep(ctx(), id);
    const video = session(id).videos[0]!;
    expect(video.status).toBe("ready");
    expect(background.every(Boolean)).toBe(true);
    expect(video.keyFrames.map(frame => frame.time)).toEqual(started.filter((_, i) => i !== 2));
    for (const frame of video.keyFrames) {
      expect(await readFile(learnVideoKeyFramePath(ctx(), id, video.id, frame.id), "utf8")).toBe(String(frame.time));
    }
  });

  it("leaves room for the monitor and cancels both running and queued frames on shutdown", async () => {
    const lane = pictureLane(ctx());
    const hold = Promise.withResolvers<void>();
    const otherWork = Array.from({ length: lane.slots - 1 }, () => lane.run(() => hold.promise));
    const decode = vi.fn(async (_time: number, signal: AbortSignal) => {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return Buffer.from("too late");
    });
    try {
      await prepare(decode);
      await vi.waitFor(() => expect(lane.queued).toBe(1));
      expect(decode).toHaveBeenCalledTimes(1);
      await expect(lane.run(async () => "picture", { priority: "monitor" })).resolves.toBe("picture");
      await ctx().close();
      expect(lane.queued).toBe(0);
      expect(decode).toHaveBeenCalledTimes(1);
    } finally {
      hold.resolve();
      await Promise.all(otherWork);
    }
  });
});

describe("Learn study names", () => {
  it("names an untitled study with Scarlet's suggestion, and keeps the editor's name after that", async () => {
    const created = createLearnSession(ctx(), editor, {});
    expect(applyLearnTaskDraft(ctx(), created.id, { name: "punchy-tech" }).name).toBe("punchy-tech");

    updateLearnSession(ctx(), editor, session(created.id), { name: "my-brand" });
    applyLearnTaskDraft(ctx(), created.id, { skill: { instructions: "Cut on the beat." } });
    const first = await saveLearnSessionToLibrary(ctx(), editor, created.id, { name: "my-brand" });
    expect(first.styleGuide.name).toBe("my-brand");

    // A later refinement suggests another name: the study, its saved style and its skill keep the editor's.
    const refined = applyLearnTaskDraft(ctx(), created.id, { name: "punchy-tech", style: { instructions: "Bold lower thirds." } });
    expect(refined.name).toBe("my-brand");
    const again = await saveLearnSessionToLibrary(ctx(), editor, created.id, { name: refined.name });
    expect(again.styleGuide.name).toBe("my-brand");
    expect(again.skill.name).toBe("my-brand");
  });
});

describe("Updating a saved Learn study", () => {
  async function savedStudy() {
    const created = createLearnSession(ctx(), editor, { name: "my-brand" });
    applyLearnTaskDraft(ctx(), created.id, {
      style: {
        description: "Dark studio cards.",
        instructions: "Typography: Inter.\nPalette: charcoal and amber.\nMotion: quick eases.",
        captionStyle: { fontFamily: "Inter", color: "#FFFFFF" },
        transitions: [transition("tr_cut"), transition("tr_dip", { type: "dip" })],
        graphics: [
          { id: "gfx_lt", name: "Lower third", kind: "graphic", html: "<div>Lower</div>", editableText: true, usageRule: "" },
          { id: "gfx_old", name: "Old card", kind: "graphic", html: "<div>Old</div>", editableText: false, usageRule: "" },
        ],
        sounds: [
          { id: "sfx_whoosh", name: "Whoosh", source: "builtin", builtInId: "whoosh-soft", volumeDb: -16, usageRule: "" },
          { id: "sfx_pop", name: "Pop", source: "builtin", builtInId: "pop", volumeDb: -18, usageRule: "" },
        ],
        colorLook: { name: "Warm", notes: "", adjustments: { exposure: 0, contrast: 1.1, saturation: 1, warmth: 0.2, tint: 0, shadows: 0, highlights: 0, blacks: 0, whites: 0, gamma: 1 } },
      },
      skill: {
        description: "Fast commentary cuts.",
        instructions: "Pacing: about 14 cuts a minute.\nPauses: cut any over 0.45 s.\nMusic: duck under speech.",
      },
    });
    const saved = await saveLearnSessionToLibrary(ctx(), editor, created.id, {});
    return saved.learnSession;
  }

  it("keeps what the editor changed in the saved style, and brings over what Learn changed since", async () => {
    const study = await savedStudy();
    const before = style(study);

    // The editor works on the saved style in Styles.
    updateStyleGuide(ctx(), editor, before, {
      instructions: "Typography: Inter.\nPalette: charcoal and amber.\nMotion: quick eases, never bouncy.",
      captionStyle: { fontFamily: "Inter", color: "#FFD400" },
      transitions: [...before.transitions, transition("tr_editor", { type: "wipe" })],
      graphics: before.graphics.map(g => g.id === "gfx_old" ? { ...g, usageRule: "The editor's chapter card" } : g),
      sounds: before.sounds.map(s => s.id === "sfx_whoosh" ? { ...s, volumeDb: -10 } : s),
      colorLook: { ...before.colorLook!, name: "Editor warm" },
    });

    // Learn refines its draft: other lines, other caption settings, a changed transition, a new graphic, items taken out.
    applyLearnTaskDraft(ctx(), study.id, {
      style: {
        instructions: "Typography: Inter Tight.\nPalette: charcoal and amber.\nMotion: quick eases.",
        captionStyle: { fontFamily: "Inter Tight", color: "#FFFFFF" },
        transitions: [transition("tr_cut", { duration: 0.2 })],
        graphics: [
          { id: "gfx_lt", name: "Lower third", kind: "graphic", editableText: true, usageRule: "" },
          { id: "gfx_stat", name: "Stat card", kind: "graphic", html: "<div>Stat</div>", editableText: true, usageRule: "" },
        ],
        sounds: [{ id: "sfx_whoosh", name: "Whoosh", source: "builtin", builtInId: "whoosh-soft", volumeDb: -20, usageRule: "" }],
      },
    });
    const updated = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    const after = updated.styleGuide;

    expect(after.instructions).toBe("Typography: Inter Tight.\nPalette: charcoal and amber.\nMotion: quick eases, never bouncy.");
    expect(after.captionStyle).toEqual({ fontFamily: "Inter Tight", color: "#FFD400" });
    // Learn's change to a transition lands, the dip it took out goes, and the editor's own transition stays.
    expect(after.transitions.map(t => [t.id, t.duration])).toEqual([["tr_cut", 0.2], ["tr_editor", 0.3]]);
    // A graphic the editor changed stays though Learn took it out, and Learn's new one comes in.
    expect(after.graphics.map(g => g.id)).toEqual(["gfx_lt", "gfx_stat", "gfx_old"]);
    expect(after.graphics.find(g => g.id === "gfx_old")?.usageRule).toBe("The editor's chapter card");
    // Both changed the whoosh: the editor's level stands. The pop nobody else touched goes with Learn.
    expect(after.sounds.map(s => [s.id, s.volumeDb])).toEqual([["sfx_whoosh", -10]]);
    expect(after.colorLook?.name).toBe("Editor warm");

    // Updating again with nothing new from Learn leaves the editor's style as it is.
    const unchanged = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    expect(unchanged.styleGuide.transitions).toEqual(after.transitions);
    expect(unchanged.styleGuide.graphics).toEqual(after.graphics);
    expect(unchanged.styleGuide.sounds).toEqual(after.sounds);
    expect(unchanged.styleGuide.captionStyle).toEqual(after.captionStyle);
    expect(unchanged.styleGuide.instructions).toBe(after.instructions);
    expect(unchanged.styleGuide.colorLook).toEqual(after.colorLook);
  });

  it("keeps a rule the editor added to the saved skill, and offers Learn's wording where both changed the same lines", async () => {
    const study = await savedStudy();
    const saved = skill(study);

    // The editor adds a rule in Skills and rewords the music line.
    const edited = saved.content
      .replace("Music: duck under speech.", "Music: none under jokes.")
      .replace(/\n*$/, "\n- Always keep the first laugh.\n");
    updateSkill(ctx(), editor, saved, { content: edited });

    // Learn rewords the pacing line, and the music line its own way.
    applyLearnTaskDraft(ctx(), study.id, {
      skill: { instructions: "Pacing: about 18 cuts a minute.\nPauses: cut any over 0.45 s.\nMusic: duck 12 dB under speech." },
    });
    const updated = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    const content = updated.skill.content;
    expect(content).toContain("Pacing: about 18 cuts a minute.");
    expect(content).toContain("Music: none under jokes.");
    expect(content).not.toContain("duck 12 dB");
    expect(content).toContain("- Always keep the first laugh.");

    // Learn's wording for the music waits on the skill for the editor to choose, as an edit on another computer would.
    const now = skill(study);
    expect(now.conflicts).toHaveLength(1);
    expect(now.conflicts![0]!.learnSessionId).toBe(study.id);
    const other = withOtherWording(now, ctx().repos.skillVersions.list(now.id), now.conflicts![0]!);
    expect(other).toContain("Music: duck 12 dB under speech.");
    expect(other).toContain("Pacing: about 18 cuts a minute.");
    expect(other).toContain("- Always keep the first laugh.");

    // Updating again with nothing new from Learn changes nothing and asks nothing more.
    const again = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    expect(again.skill.content).toBe(content);
    expect(skill(study).conflicts).toHaveLength(1);
  });

  it("merges a study saved before Scarlet kept a copy of what it saved", async () => {
    const study = await savedStudy();
    // As a study saved by an earlier Scarlet has it.
    const { lastSave: _dropped, ...legacy } = session(study.id);
    ctx().repos.learnSessions.put(legacy as LearnSession);

    // The skill's history still says what Learn wrote, so the editor's rule stays.
    await new Promise(resolve => setTimeout(resolve, 5));
    const saved = skill(study);
    updateSkill(ctx(), editor, saved, { content: saved.content.replace(/\n*$/, "\n- Always keep the first laugh.\n") });
    applyLearnTaskDraft(ctx(), study.id, {
      skill: { instructions: "Pacing: about 18 cuts a minute.\nPauses: cut any over 0.45 s.\nMusic: duck under speech." },
      style: { transitions: [transition("tr_cut", { duration: 0.2 })] },
    });
    const updated = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    expect(updated.skill.content).toContain("Pacing: about 18 cuts a minute.");
    expect(updated.skill.content).toContain("- Always keep the first laugh.");
    // The style nobody touched since takes Learn's changes.
    expect(updated.styleGuide.transitions.map(t => [t.id, t.duration])).toEqual([["tr_cut", 0.2]]);
    expect(updated.learnSession.lastSave).toBeDefined();
  });

  it("keeps a preview the editor rendered for the saved style", async () => {
    const study = await savedStudy();
    const learnPng = learnPreviewImagePath(ctx(), study.id);
    await mkdir(join(learnPng, ".."), { recursive: true });
    await writeFile(learnPng, Buffer.from("learn preview"));
    const first = { updatedAt: "2026-12-05T10:00:00.000Z", width: 1920, height: 1080 };
    ctx().repos.learnSessions.put({ ...session(study.id), styleDraft: { ...session(study.id).styleDraft, preview: first } });
    expect((await saveLearnSessionToLibrary(ctx(), editor, study.id, {})).styleGuide.preview).toEqual(first);

    // The editor renders the style's own preview, then Learn renders a new one.
    const editors = { updatedAt: "2026-12-05T11:00:00.000Z", width: 1920, height: 1080 };
    updateStyleGuide(ctx(), null, style(study), { preview: editors });
    const learns = { updatedAt: "2026-12-05T12:00:00.000Z", width: 1920, height: 1080 };
    ctx().repos.learnSessions.put({ ...session(study.id), styleDraft: { ...session(study.id).styleDraft, preview: learns } });
    expect((await saveLearnSessionToLibrary(ctx(), editor, study.id, {})).styleGuide.preview).toEqual(editors);
  });
});

describe("Learn graphic thumbnails", () => {
  it("draws the graphic again when its page or its length changes, even at the same size", async () => {
    let drawn = 0;
    still.fn.mockImplementation(async () => ({ png: Buffer.from(`picture ${++drawn}`), missingFonts: [], installedFonts: [], problems: [] }));
    const created = createLearnSession(ctx(), editor, {});
    const graphic = (html: string, duration?: number) => ({
      id: "gfx_lt", name: "Lower third", kind: "graphic" as const, html, editableText: true, usageRule: "", ...(duration && { duration }),
    });
    applyLearnTaskDraft(ctx(), created.id, { style: { graphics: [graphic("<div style='color:#FF5033'>Name</div>")] } });

    const first = await learnGraphicThumbnail(ctx(), created.id, "gfx_lt");
    expect(String(await learnGraphicThumbnail(ctx(), created.id, "gfx_lt"))).toBe(String(first));
    expect(still.fn).toHaveBeenCalledTimes(1);

    // Same length, another colour.
    applyLearnTaskDraft(ctx(), created.id, { style: { graphics: [graphic("<div style='color:#00AEEF'>Name</div>")] } });
    const recoloured = await learnGraphicThumbnail(ctx(), created.id, "gfx_lt");
    expect(still.fn).toHaveBeenCalledTimes(2);
    expect(String(recoloured)).not.toBe(String(first));

    // The same page, caught at another moment.
    applyLearnTaskDraft(ctx(), created.id, { style: { graphics: [graphic("<div style='color:#00AEEF'>Name</div>", 1)] } });
    await learnGraphicThumbnail(ctx(), created.id, "gfx_lt");
    expect(still.fn).toHaveBeenCalledTimes(3);
    expect(still.fn.mock.calls[2]![0]).toMatchObject({ time: 0.5 });
  });
});
