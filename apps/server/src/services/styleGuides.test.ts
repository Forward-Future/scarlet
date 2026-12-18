import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, type Project } from "@scarlet/timeline";
import { StyleGuideColorLook, StyleGuideRecord, type Skill, type Task, type User } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { actorFor } from "./activity.js";
import type { ProbeResult, RenderAdapter } from "../render/adapter.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { MAX_ATTACHMENT_BYTES } from "./graphics.js";
import {
  builtInStyleSoundWav,
  createStyleGuide,
  deleteStyleGuide,
  deleteStyleGuideAsset,
  exportStyleGuideDefinition,
  findStyleGuideAsset,
  importStyleGuideDefinition,
  importStyleGuideMediaToProject,
  importStyleGuideSoundToProject,
  listStyleGuides,
  readStyleGuideAssetDocument,
  renderStyleGuidePreview,
  resolveActiveStyleGuides,
  resolvePromptStyleGuides,
  saveStyleGuideAsset,
  styleGuideAssetPaths,
  styleGuideGraphicThumbnail,
  styleGuidePreviewImagePath,
  styleGuidePreviewSource,
  updateStyleGuide,
} from "./styleGuides.js";
import { createSkill, updateSkill } from "./skills.js";
import { createVersionBranch } from "./branches.js";
import { proposeChange } from "./changes.js";
import { recordHistoryEdit } from "./cutHistory.js";
import { taskPrompt } from "./taskPrompts.js";
import { createTask, saveTask } from "./tasks.js";

// Drawing a page needs a real headless Chrome: stand in for it so previews are fast and certain.
const still = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@scarlet/render", async importOriginal => ({
  ...await importOriginal<typeof import("@scarlet/render")>(),
  renderGraphicStill: (...args: unknown[]) => still.fn(...args),
}));

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const LUT = ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, (_, i) => `${i & 1} ${(i >> 1) & 1} ${(i >> 2) & 1}`)].join("\n");
const drawn = (over: Record<string, unknown> = {}) => ({ png: PNG, missingFonts: [], installedFonts: [], problems: [], ...over });

const editor = { id: "usr_1", name: "Editor" } as User;
const frames = vi.fn<RenderAdapter["extractFrame"]>();
const probe = vi.fn<RenderAdapter["probeMedia"]>();
const render: RenderAdapter = {
  ...scarletRenderAdapter,
  extractFrame: (...args) => frames(...args),
  probeMedia: (...args) => probe(...args),
};

let directory: string;
let workspace: ScarletApp;
let project: Project;
let logged: string[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "scarlet-style-guide-service-"));
  const chrome = join(directory, "chrome");
  writeFileSync(chrome, "");
  logged = [];
  frames.mockReset().mockResolvedValue(Buffer.from("JPEG"));
  probe.mockReset().mockImplementation((path, signal) => scarletRenderAdapter.probeMedia(path, signal));
  still.fn.mockReset().mockResolvedValue(drawn());
  workspace = createApp({
    dataDir: join(directory, "data"),
    skillsSeedDir: join(directory, "empty-seed"),
    env: { SCARLET_CHROME: chrome },
    render,
    log: line => { logged.push(line); },
  });
  project = workspace.ctx.repos.projects.insert(createProject("Style Service", { width: 1280, height: 720, fps: 30, aspect: "16:9" }));
});

afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  await rm(directory, { recursive: true, force: true });
});

const ctx = () => workspace.ctx;
const guide = (name: string, body: Partial<Parameters<typeof createStyleGuide>[2]> = {}, extra?: Parameters<typeof createStyleGuide>[3]) =>
  createStyleGuide(ctx(), null, { name, ...body }, extra);
async function* bytes(...chunks: Array<string | Uint8Array>) {
  for (const chunk of chunks) yield typeof chunk === "string" ? Buffer.from(chunk) : chunk;
}
const addAsset = async (guideId: string, name: string, data: string | Uint8Array, mime?: string) =>
  (await saveStyleGuideAsset(ctx(), guideId, name, bytes(data), mime));
const status = (promise: Promise<unknown> | (() => unknown)) =>
  typeof promise === "function"
    ? (() => { try { promise(); return "ok"; } catch (error) { return (error as { status?: number }).status; } })()
    : promise.then(() => "ok", (error: { status?: number }) => error.status);

describe("saving, renaming and removing style guides", () => {
  it("keeps one default when a guide is made the default by an update, and refuses a name another guide has", () => {
    const first = guide("first-look", { isDefault: true });
    const second = guide("second-look");
    const updated = updateStyleGuide(ctx(), editor, second, { isDefault: true, description: "  Moody  " });
    expect(updated).toMatchObject({ isDefault: true, description: "Moody" });
    expect(ctx().repos.styleGuides.get(first.id)!.isDefault).toBe(false);
    expect(listStyleGuides(ctx()).map(g => g.name)).toEqual(["second-look", "first-look"]);
    expect(status(() => updateStyleGuide(ctx(), editor, updated, { name: "FIRST-LOOK".toLowerCase() }))).toBe(409);
    // A guide keeps its own name without clashing with itself.
    expect(updateStyleGuide(ctx(), null, updated, { name: "second-look" }).name).toBe("second-look");
  });

  it("clears a color look or caption style with null and keeps them when left out", () => {
    const g = guide("look", { captionStyle: { fontFamily: "Inter" }, colorLook: { name: "Warm", notes: "", adjustments: { exposure: 0, contrast: 1, saturation: 1, warmth: 0.2, tint: 0, shadows: 0, highlights: 0, blacks: 0, whites: 0, gamma: 1 } } });
    const kept = updateStyleGuide(ctx(), null, g, { instructions: "New rules" });
    expect(kept.captionStyle).toEqual({ fontFamily: "Inter" });
    expect(kept.colorLook?.name).toBe("Warm");
    const cleared = updateStyleGuide(ctx(), null, kept, { colorLook: null, captionStyle: null });
    expect(cleared.colorLook).toBeUndefined();
    expect(cleared.captionStyle).toBeUndefined();
    expect(cleared.instructions).toBe("New rules");
  });

  it("deletes a guide without an editor and removes its folder once saved", async () => {
    const g = guide("gone-soon");
    await addAsset(g.id, "notes.txt", "x");
    expect(existsSync(ctx().paths.styleGuideDir(g.id))).toBe(true);
    deleteStyleGuide(ctx(), g);
    expect(ctx().repos.styleGuides.get(g.id)).toBeFalsy();
    await vi.waitFor(() => expect(existsSync(ctx().paths.styleGuideDir(g.id))).toBe(false));
  });
});

describe("style guide files", () => {
  it("refuses a file for a guide that doesn't exist", async () => {
    expect(await status(saveStyleGuideAsset(ctx(), "sg_missing", "a.txt", bytes("x")))).toBe(404);
  });

  it("refuses a file over the size limit and leaves nothing behind", async () => {
    const g = guide("big-files");
    const huge = new Uint8Array(4);
    Object.defineProperty(huge, "byteLength", { value: MAX_ATTACHMENT_BYTES + 1 });
    expect(await status(saveStyleGuideAsset(ctx(), g.id, "huge.bin", bytes("ok", huge)))).toBe(413);
    expect(readdirSync(ctx().paths.styleGuideAssets(g.id))).toEqual([]);
    expect(ctx().repos.styleGuides.get(g.id)!.assets).toEqual([]);
  });

  it("says what is wrong with a LUT file that holds none, and leaves nothing behind", async () => {
    const g = guide("lut-files");
    await expect(addAsset(g.id, "brand.cube", "<!doctype html>\n<title>Not found</title>\n")).rejects.toMatchObject({ status: 400, code: "bad_lut" });
    await expect(addAsset(g.id, "brand.3dl", "0 512 1023\n0 0 0\n")).rejects.toMatchObject({ status: 400, code: "bad_lut", message: expect.stringContaining("cube of rows") });
    expect(readdirSync(ctx().paths.styleGuideAssets(g.id))).toEqual([]);
    expect(ctx().repos.styleGuides.get(g.id)!.assets).toEqual([]);
    // A layout FFmpeg can't read by itself is still a LUT.
    expect((await addAsset(g.id, "film.cube", LUT.replace("\n", "\nLUT_3D_INPUT_RANGE 0.0 1.0\n"))).asset.name).toBe("film.cube");
  });

  it("names the type from the file when the upload says only octet-stream, and keeps a given type", async () => {
    const g = guide("typed-files");
    const { asset: svg } = await addAsset(g.id, "logo.svg", "<svg/>", "application/octet-stream");
    expect(svg.mime).toBe("image/svg+xml");
    const { asset: given, styleGuide } = await addAsset(g.id, "data.bin", "x", "application/x-custom");
    expect(given.mime).toBe("application/x-custom");
    expect(styleGuide.assets.map(a => a.name)).toEqual(["logo.svg", "data.bin"]);
  });

  it("measures an audio file's length to the millisecond, and leaves it out when it can't be read or is empty", async () => {
    const g = guide("audio-files");
    probe.mockResolvedValueOnce({ duration: 1.23456 } as ProbeResult);
    expect((await addAsset(g.id, "hit.wav", "RIFF")).duration).toBe(1.235);
    probe.mockRejectedValueOnce(new Error("not audio"));
    expect((await addAsset(g.id, "broken.mp3", "nope")).duration).toBeUndefined();
    probe.mockResolvedValueOnce({ duration: 0 } as ProbeResult);
    expect((await addAsset(g.id, "silent.ogg", "x", "audio/ogg")).duration).toBeUndefined();
    const calls = probe.mock.calls.length;
    expect((await addAsset(g.id, "empty.wav", "")).duration).toBeUndefined();
    expect(probe.mock.calls.length).toBe(calls);
  });

  it("finds a file on disk only by safe ids and only when it is a regular file", async () => {
    const g = guide("find-files");
    const { asset } = await addAsset(g.id, "brand.txt", "brand");
    expect(await findStyleGuideAsset(ctx(), g.id, asset.id)).toEqual({
      asset: { id: asset.id, name: "brand.txt", size: 5, mime: "text/plain" },
      path: join(ctx().paths.styleGuideAssets(g.id), asset.id, "brand.txt"),
    });
    expect(await findStyleGuideAsset(ctx(), g.id, "../escape")).toBeNull();
    expect(await findStyleGuideAsset(ctx(), "sg/../x", asset.id)).toBeNull();
    expect(await findStyleGuideAsset(ctx(), g.id, "sga_none")).toBeNull();
    mkdirSync(join(ctx().paths.styleGuideAssets(g.id), "sga_dir", "nested"), { recursive: true });
    expect(await findStyleGuideAsset(ctx(), g.id, "sga_dir")).toBeNull();
    mkdirSync(join(ctx().paths.styleGuideAssets(g.id), "sga_hidden"), { recursive: true });
    writeFileSync(join(ctx().paths.styleGuideAssets(g.id), "sga_hidden", ".DS_Store"), "");
    expect(await findStyleGuideAsset(ctx(), g.id, "sga_hidden")).toBeNull();
    expect(await status(readStyleGuideAssetDocument(ctx(), g.id, "sga_none"))).toBe(404);
  });

  it("gives each saved file its path on disk and a type from its name when none was stored", () => {
    const g = guide("paths", {}, { assets: [{ id: "sga_font", name: "Brand.woff2", size: 3 }] });
    expect(styleGuideAssetPaths(ctx(), g)).toEqual([{
      id: "sga_font", name: "Brand.woff2", size: 3, mime: "font/woff2",
      path: join(ctx().paths.styleGuideAssets(g.id), "sga_font", "Brand.woff2"),
    }]);
  });

  it("removes a file with the sounds that play it, unpairs their transitions, and clears a LUT it was", async () => {
    const g = guide("cleanup");
    const { asset: audio } = await addAsset(g.id, "swoosh.wav", "");
    const { asset: lut } = await addAsset(g.id, "Warm.cube", LUT);
    const current = updateStyleGuide(ctx(), null, ctx().repos.styleGuides.get(g.id)!, {
      sounds: [
        { id: "sfx_file", name: "Swoosh", source: "asset", assetId: audio.id, volumeDb: -12, usageRule: "" },
        { id: "sfx_pop", name: "Pop", source: "builtin", builtInId: "subtle-pop", volumeDb: -12, usageRule: "" },
      ],
      transitions: [
        { id: "tr_a", name: "Push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_file", usageRule: "", isDefault: true },
        { id: "tr_b", name: "Slide", type: "slide", duration: 0.4, direction: "left", soundId: "sfx_pop", usageRule: "", isDefault: false },
      ],
      colorLook: { name: "Warm", notes: "", lutAssetId: lut.id, lutName: "Warm.cube", adjustments: { exposure: 0, contrast: 1, saturation: 1, warmth: 0, tint: 0, shadows: 0, highlights: 0, blacks: 0, whites: 0, gamma: 1 } },
    });

    const afterAudio = deleteStyleGuideAsset(ctx(), editor, current.id, audio.id);
    expect(afterAudio.sounds.map(s => s.id)).toEqual(["sfx_pop"]);
    expect(afterAudio.transitions.map(t => [t.id, t.soundId])).toEqual([["tr_a", undefined], ["tr_b", "sfx_pop"]]);
    expect(afterAudio.colorLook?.lutAssetId).toBe(lut.id);
    await vi.waitFor(() => expect(existsSync(join(ctx().paths.styleGuideAssets(g.id), audio.id))).toBe(false));

    const afterLut = deleteStyleGuideAsset(ctx(), null, current.id, lut.id);
    expect(afterLut.colorLook).toMatchObject({ name: "Warm" });
    expect(afterLut.colorLook?.lutAssetId).toBeUndefined();
    expect(afterLut.colorLook?.lutName).toBeUndefined();
    expect(afterLut.assets).toEqual([]);
  });

  it("refuses to remove a file by an unsafe id, from a missing guide, or that the guide doesn't have", () => {
    const g = guide("refusals");
    expect(status(() => deleteStyleGuideAsset(ctx(), null, g.id, "../x"))).toBe(404);
    expect(status(() => deleteStyleGuideAsset(ctx(), null, "sg_missing", "sga_1"))).toBe(404);
    expect(status(() => deleteStyleGuideAsset(ctx(), null, g.id, "sga_1"))).toBe(404);
  });

  it("makes each built-in sound's WAV once and knows no sound it doesn't have", () => {
    expect(builtInStyleSoundWav("kazoo")).toBeUndefined();
    const once = builtInStyleSoundWav("builtin:crisp-tick");
    expect(once).toBeInstanceOf(Uint8Array);
    expect(builtInStyleSoundWav("crisp-tick")).toBe(once);
  });
});

describe("bringing a style guide's sound into a project", () => {
  const audioMedia = (p: string) => ctx().repos.projects.get(p)!.media.filter(m => m.kind === "audio");

  it("refuses a missing project, an unknown built-in, a missing guide, or a request that names nothing", async () => {
    const g = guide("sounds");
    expect(await status(importStyleGuideSoundToProject(ctx(), "prj_missing", null, { builtInId: "soft-whoosh" }))).toBe(404);
    expect(await status(importStyleGuideSoundToProject(ctx(), project.id, null, { builtInId: "kazoo" }))).toBe(404);
    expect(await status(importStyleGuideSoundToProject(ctx(), project.id, null, { styleGuideId: "sg_missing", soundId: "sfx_1" }))).toBe(404);
    expect(await status(importStyleGuideSoundToProject(ctx(), project.id, null, { styleGuideId: g.id, soundId: "builtin:kazoo" }))).toBe(404);
    expect(await status(importStyleGuideSoundToProject(ctx(), project.id, null, {} as never))).toBe(400);
  });

  it("refuses a guide's sound that isn't there, lacks its built-in id or file, or isn't audio", async () => {
    const g = guide("broken-sounds");
    const { asset: doc } = await addAsset(g.id, "notes.txt", "words");
    ctx().repos.styleGuides.put(StyleGuideRecord.parse({
      ...ctx().repos.styleGuides.get(g.id)!,
      sounds: [
        { id: "sfx_nobuiltin", name: "No slug", source: "builtin" },
        { id: "sfx_nofile", name: "No file", source: "asset" },
        { id: "sfx_lost", name: "Lost file", source: "asset", assetId: "sga_lost" },
        { id: "sfx_doc", name: "Doc", source: "asset", assetId: doc.id },
      ],
    }));
    const tryIt = (body: object) => status(importStyleGuideSoundToProject(ctx(), project.id, null, { styleGuideId: g.id, ...body }));
    expect(await tryIt({ soundId: "sfx_unknown" })).toBe(404);
    expect(await tryIt({ soundId: "sfx_nobuiltin" })).toBe(400);
    expect(await tryIt({ soundId: "sfx_nofile" })).toBe(400);
    expect(await tryIt({ soundId: "sfx_lost" })).toBe(404);
    expect(await tryIt({ soundId: "sfx_doc" })).toBe(400);
    expect(await tryIt({ assetId: "sga_lost" })).toBe(404);
    expect(await tryIt({ assetId: doc.id })).toBe(400);
    expect(audioMedia(project.id)).toEqual([]);
  });

  it("brings in a guide's custom sound once, and reuses the same audio for a built-in with the same bytes", async () => {
    const g = guide("custom-sounds");
    const wav = builtInStyleSoundWav("subtle-pop")!;
    const { asset } = await addAsset(g.id, "my-pop.wav", wav, "audio/wav");
    updateStyleGuide(ctx(), null, ctx().repos.styleGuides.get(g.id)!, {
      sounds: [{ id: "sfx_mine", name: "My pop", source: "asset", assetId: asset.id, volumeDb: -6, duration: 0.2, usageRule: "On badges" }],
    });

    const first = await importStyleGuideSoundToProject(ctx(), project.id, editor, { styleGuideId: g.id, soundId: "sfx_mine" });
    expect(first).toMatchObject({ name: "My pop", volumeDb: -6, usageRule: "On badges" });
    expect(first.volume).toBeCloseTo(0.501, 3);
    expect(first.media).toMatchObject({ kind: "audio", name: "My pop.wav" });

    const byAsset = await importStyleGuideSoundToProject(ctx(), project.id, editor, { styleGuideId: g.id, assetId: asset.id });
    expect(byAsset).toMatchObject({ name: "My pop", volumeDb: -6, usageRule: "On badges" });
    expect(byAsset.media.id).toBe(first.media.id);

    const builtIn = await importStyleGuideSoundToProject(ctx(), project.id, editor, { styleGuideId: g.id, soundId: "builtin:subtle-pop" });
    expect(builtIn).toMatchObject({ name: "Subtle pop", volumeDb: -12, usageRule: "When a stat callout or badge appears" });
    expect(builtIn.media.id).toBe(first.media.id);
    expect(audioMedia(project.id)).toHaveLength(1);
  });

  it("names an unlisted audio file after itself at the usual level, and a built-in entry by its own name and level", async () => {
    const g = guide("loose-audio");
    const { asset } = await addAsset(g.id, "Room Tone.wav", builtInStyleSoundWav("crisp-tick")!, "audio/wav");
    const loose = await importStyleGuideSoundToProject(ctx(), project.id, null, { styleGuideId: g.id, assetId: asset.id });
    expect(loose).toMatchObject({ name: "Room Tone", volumeDb: -14, usageRule: "" });
    expect(loose.media.name).toBe("Room Tone.wav");

    updateStyleGuide(ctx(), null, ctx().repos.styleGuides.get(g.id)!, {
      sounds: [{ id: "sfx_chime", name: "Brand chime", source: "builtin", builtInId: "clean-chime", volumeDb: -20, usageRule: "Titles" }],
    });
    const chime = await importStyleGuideSoundToProject(ctx(), project.id, null, { styleGuideId: g.id, soundId: "sfx_chime" });
    expect(chime).toMatchObject({ name: "Brand chime", volumeDb: -20, usageRule: "Titles" });
    expect(chime.media.name).toBe("Brand chime.wav");
  });
});

describe("a style guide's live preview", () => {
  const html = "<!doctype html><html><body>Sheet</body></html>";
  const previewDir = (id: string) => ctx().paths.styleGuidePreview(id);
  const leftovers = (id: string) => readdirSync(join(previewDir(id), "..")).filter(n => n.startsWith("preview."));

  it("refuses a guide that doesn't exist", async () => {
    expect(await status(renderStyleGuidePreview(ctx(), "sg_missing", { html }))).toBe(404);
    expect(await status(styleGuidePreviewSource(ctx(), "sg_missing"))).toBe(404);
  });

  it("keeps the old preview when a font is missing, naming installed fonts only when there are some", async () => {
    const g = guide("fonts");
    still.fn.mockResolvedValueOnce(drawn({ missingFonts: [{ family: "Brand", sample: "Aa" }], installedFonts: ["Inter"], problems: ["slow"] }));
    expect(await renderStyleGuidePreview(ctx(), g.id, { html })).toEqual({
      missingFonts: [{ family: "Brand", sample: "Aa" }], installedFonts: ["Inter"], problems: ["slow"], width: 1920, height: 1080,
    });
    still.fn.mockResolvedValueOnce(drawn({ missingFonts: [{ family: "Brand", sample: "Aa" }] }));
    expect(await renderStyleGuidePreview(ctx(), g.id, { html, width: 640, height: 360 })).toEqual({
      missingFonts: [{ family: "Brand", sample: "Aa" }], problems: [], width: 640, height: 360,
    });
    expect(existsSync(styleGuidePreviewImagePath(ctx(), g.id))).toBe(false);
    expect(ctx().repos.styleGuides.get(g.id)!.preview).toBeUndefined();
    expect(leftovers(g.id)).toEqual([]);
  });

  it("saves the drawn sheet with its page, draws it at the given moment, and carries linked files into the next version", async () => {
    const g = guide("sheet");
    const { asset } = await addAsset(g.id, "logo.svg", "<svg/>");
    const logo = join(ctx().paths.styleGuideAssets(g.id), asset.id, "logo.svg");
    const first = await renderStyleGuidePreview(ctx(), g.id, { html: `<img src="${logo}">`, width: 3840, height: 2160, at: 2 });
    expect(first).toMatchObject({ missingFonts: [], problems: [], width: 3840, height: 2160, jpeg: Buffer.from("JPEG").toString("base64") });
    expect(first.styleGuide?.preview).toMatchObject({ width: 3840, height: 2160 });
    expect(still.fn).toHaveBeenLastCalledWith(expect.objectContaining({ width: 3840, height: 2160, time: 2, outputWidth: 1280, chromePath: join(directory, "chrome") }));
    expect(readFileSync(styleGuidePreviewImagePath(ctx(), g.id))).toEqual(PNG);
    const linked = readdirSync(join(previewDir(g.id), "linked"));
    expect(linked).toEqual([expect.stringMatching(/^[0-9a-f]{8}-logo\.svg$/)]);
    expect(readFileSync(join(previewDir(g.id), "index.html"), "utf8")).toContain(`linked/${linked[0]}`);

    frames.mockRejectedValueOnce(new Error("no ffmpeg"));
    const second = await renderStyleGuidePreview(ctx(), g.id, { html: `<img src="linked/${linked[0]}">` });
    expect(second.jpeg).toBeUndefined();
    expect(second.styleGuide?.preview).toMatchObject({ width: 1920, height: 1080 });
    expect(still.fn).toHaveBeenLastCalledWith(expect.objectContaining({ time: 0.5 }));
    expect(readdirSync(join(previewDir(g.id), "linked"))).toEqual(linked);
    expect(leftovers(g.id)).toEqual([]);
  });

  it("gives Chrome a scan and a phone's photo as pictures it can read, in the preview and in a design's thumbnail", async () => {
    const g = guide("scans");
    const links = [];
    for (const name of ["scan.tif", "IMG_0412.HEIC", "logo.svg"]) {
      const { asset } = await addAsset(g.id, name, `the file ${name}`);
      links.push(`<img src="${join(ctx().paths.styleGuideAssets(g.id), asset.id, name)}">`);
    }
    frames.mockImplementation(async (_path, _t, opts) => opts.format === "png" ? PNG : Buffer.from("JPEG"));
    const onThePage: unknown[] = [];
    still.fn.mockImplementation(async ({ htmlFile }: { htmlFile: string }) => {
      const folder = join(dirname(htmlFile), "linked");
      onThePage.push(Object.fromEntries(readdirSync(folder).map(name => [name.slice(9), readFileSync(join(folder, name))])));
      return drawn();
    });
    await renderStyleGuidePreview(ctx(), g.id, { html: links.join("") });
    updateStyleGuide(ctx(), null, ctx().repos.styleGuides.get(g.id)!, { graphics: [{ id: "gfx_card", name: "Card", kind: "graphic", editableText: true, usageRule: "", html: links.join("") }] });
    await styleGuideGraphicThumbnail(ctx(), g.id, "gfx_card");
    const readable = { "scan.tif": PNG, "IMG_0412.HEIC": PNG, "logo.svg": Buffer.from("the file logo.svg") };
    expect(onThePage).toEqual([readable, readable]);
  });

  it("cleans up its working folder when drawing fails", async () => {
    const g = guide("fails");
    still.fn.mockRejectedValueOnce(new Error("Chrome crashed"));
    await expect(renderStyleGuidePreview(ctx(), g.id, { html })).rejects.toThrow("Chrome crashed");
    expect(leftovers(g.id)).toEqual([]);
    expect(existsSync(previewDir(g.id))).toBe(false);
  });

  it("reads back the saved page with its picture, and sizes a page saved without preview details as 1920×1080", async () => {
    const g = guide("source");
    expect(await status(styleGuidePreviewSource(ctx(), g.id))).toBe(404);
    await renderStyleGuidePreview(ctx(), g.id, { html, width: 800, height: 450 });
    const saved = ctx().repos.styleGuides.get(g.id)!;
    expect(await styleGuidePreviewSource(ctx(), g.id)).toEqual({
      html, width: 800, height: 450, updatedAt: saved.preview!.updatedAt, jpeg: Buffer.from("JPEG").toString("base64"),
    });

    const bare = guide("bare-source");
    mkdirSync(previewDir(bare.id), { recursive: true });
    writeFileSync(join(previewDir(bare.id), "index.html"), "<p>hand made</p>");
    frames.mockRejectedValueOnce(new Error("no picture"));
    expect(await styleGuidePreviewSource(ctx(), bare.id)).toEqual({ html: "<p>hand made</p>", width: 1920, height: 1080, updatedAt: bare.updatedAt });
  });
});

describe("which style guides a request uses", () => {
  const skill = (content: string) => ({ id: `skl_${content.length}`, name: "s", content } as Skill);
  const baseTask = (over: Partial<Task> = {}) =>
    createTask(ctx(), { projectId: project.id, kind: "edit", agent: "claude", instruction: "Add a title", createdBy: actorFor(editor), ...over } as Parameters<typeof createTask>[1]);

  it("uses none when the library has no guides", () => {
    expect(resolvePromptStyleGuides(ctx(), baseTask(), [])).toEqual([]);
    expect(resolveActiveStyleGuides(ctx())).toEqual([]);
  });

  it("gives a hand-off the guides its request named, by @mention or by id", () => {
    guide("default-look", { isDefault: true });
    guide("named-look");
    const byId = guide("by-id-look");
    const parent = baseTask({ instruction: "Titles in @named-look", context: { styleGuideIds: [byId.id] } } as Partial<Task>);
    const handOff = { ...parent, id: "tsk_hand", kind: "hand_off", instruction: "Make the titles", context: { checksTaskId: parent.id } } as Task;
    expect(resolvePromptStyleGuides(ctx(), handOff, []).map(g => [g.name, g.reason])).toEqual([["by-id-look", "mentioned"], ["named-look", "mentioned"]]);
    const orphan = { ...handOff, context: { checksTaskId: "tsk_missing" } } as Task;
    expect(resolvePromptStyleGuides(ctx(), orphan, []).map(g => [g.name, g.reason])).toEqual([["default-look", "default"]]);
  });

  it("never takes a style from another model's brief", () => {
    guide("matt", { isDefault: true });
    guide("reviews");
    const parent = baseTask({ instruction: "Add the graphics" });
    const handOff = { ...parent, id: "tsk_hand", kind: "hand_off", instruction: "Make four cards in @matt, NOT @reviews.", context: { checksTaskId: parent.id } } as Task;
    expect(resolvePromptStyleGuides(ctx(), handOff, []).map(g => [g.name, g.reason])).toEqual([["matt", "default"]]);
    expect(resolvePromptStyleGuides(ctx(), { ...handOff, context: { checksTaskId: "tsk_missing" } } as Task, []).map(g => g.name)).toEqual(["matt"]);
    // Picked up again after a stop, it carries that brief as its message.
    expect(resolvePromptStyleGuides(ctx(), { ...handOff, context: { ...handOff.context, message: handOff.instruction } } as Task, []).map(g => [g.name, g.reason])).toEqual([["matt", "default"]]);
  });

  it("keeps the default beside a style a skill names, for the model to go by the skill's words", () => {
    guide("matt", { isDefault: true });
    guide("reviews");
    const { id } = createSkill(ctx(), editor, { name: "hands-on", content: "Hands-on reviews use @reviews. Everything else is @matt." });
    const task = baseTask({ context: { skillIds: [id] } });
    const active = (t: Task) => resolveActiveStyleGuides(ctx(), { taskId: t.id }).map(g => [g.name, g.reason]);
    // Both are named, so neither is hidden; one named by a skill isn't listed again as the default.
    expect(active(task)).toEqual([["reviews", "skill"], ["matt", "skill"]]);
    updateSkill(ctx(), editor, ctx().repos.skills.get(id)!, { content: "Hands-on reviews use @reviews." });
    expect(active(task)).toEqual([["reviews", "skill"], ["matt", "default"]]);
    const { systemPrompt } = taskPrompt(ctx(), task, { fresh: true });
    expect(systemPrompt).toContain("A skill used for this edit names @reviews. Go by what that skill says about when to use it.");
    expect(systemPrompt).toContain("The editor's default style (@matt), which applies wherever a skill's words don't give this video another style above.");
  });

  it("says what the default is when the editor's words name another style, which they may be turning down", () => {
    guide("matt", { isDefault: true });
    const reviews = guide("reviews");
    const { systemPrompt } = taskPrompt(ctx(), baseTask({ instruction: "This isn't a review, stop using @reviews", context: { styleGuideIds: [reviews.id] } }), { fresh: true });
    expect(systemPrompt).toContain("The editor names @reviews in this request. Their default is @matt: style_guide_get opens it if their words call for that one.");
    const { systemPrompt: own } = taskPrompt(ctx(), baseTask({ instruction: "Titles in @matt" }), { fresh: true });
    expect(own).toContain("The editor names @matt in this request.");
    expect(own).not.toContain("Their default is");
  });

  it("takes each guide a skill names once, and falls back to none without a default", () => {
    guide("skill-look");
    const task = baseTask();
    expect(resolvePromptStyleGuides(ctx(), task, [skill("Use @skill-look and @unknown-look."), skill("Again @skill-look")]).map(g => g.name)).toEqual(["skill-look"]);
    expect(resolvePromptStyleGuides(ctx(), task, [])).toEqual([]);
  });

  it("keeps house rules without letting an unused skill or an unsaved request select a style", () => {
    guide("normal", { isDefault: true });
    guide("promo", { instructions: "Use large yellow lettering." });
    const other = createSkill(ctx(), editor, { name: "other-client", content: "Keep names intact. Use @promo for this client." });
    const active = (task: Task) => resolveActiveStyleGuides(ctx(), { taskId: task.id }).map(g => [g.name, g.reason]);
    const fix = () => baseTask({ instruction: "Fix the caption spelling" });
    const first = fix();
    expect(active(first)).toEqual([["normal", "default"]]);
    const prompt = taskPrompt(ctx(), first, { fresh: true }).systemPrompt;
    expect(prompt).toContain("Keep names intact.");
    expect(prompt).toContain("## @normal");
    expect(prompt).not.toContain("Use large yellow lettering.");

    createVersionBranch(ctx(), editor, project.id, { name: "Trailer" });
    for (const [branch, state] of [["Trailer", "failed"], ["main", "failed"], ["main", "done"]] as const) {
      baseTask({ state, context: { branch, skillIds: [other.id] } });
      const followUp = fix();
      expect(active(followUp)).toEqual([["normal", "default"]]);
      expect(taskPrompt(ctx(), followUp, { fresh: true }).systemPrompt).not.toContain("The editor made this video with this skill");
    }
    const selected = baseTask({ context: { skillIds: [other.id] } });
    expect(active(selected)).toEqual([["promo", "skill"], ["normal", "default"]]);
    const chosen = taskPrompt(ctx(), selected, { fresh: true }).systemPrompt;
    expect(chosen).toContain("A skill used for this edit names @promo.");
    expect(chosen).not.toContain("The editor names");
    expect(active(baseTask({ instruction: "Use @normal", context: { skillIds: [other.id] } }))).toEqual([["normal", "mentioned"]]);
  });

  it("takes the style a guide names when the chosen workflow leaves that guide to be read once it is asked for", () => {
    guide("normal", { isDefault: true });
    guide("bold-captions", { instructions: "Use large yellow lettering." });
    createSkill(ctx(), editor, { name: "my-captions", content: "Two lines at most. Use @bold-captions." });
    const workflow = createSkill(ctx(), editor, { name: "weekly", content: "---\nname: weekly\non-request: my-captions\n---\nCut it. When asked, /my-captions." });
    const task = baseTask({ instruction: "/weekly with captions", context: { skillIds: [workflow.id] } });
    // The prompt describes that guide without its words on the style, so it says what the style is for. The rest of the video keeps the default.
    expect(resolveActiveStyleGuides(ctx(), { taskId: task.id }).map(g => [g.name, g.reason, g.forGuide])).toEqual([["bold-captions", "skill", "my-captions"], ["normal", "default", undefined]]);
    const prompt = taskPrompt(ctx(), task, { fresh: true }).systemPrompt;
    expect(prompt).toContain("Use large yellow lettering.");
    expect(prompt).toContain("The guide /my-captions names @bold-captions. The style is for that guide's work alone, once the request calls for it.");
    expect(prompt).toContain("## @normal");
    expect(prompt).not.toContain("Two lines at most.");
    // One a skill in the prompt names too goes by that skill's words.
    updateSkill(ctx(), editor, workflow, { content: "---\nname: weekly\non-request: my-captions\n---\nTitles in @bold-captions. When asked, /my-captions." });
    expect(resolveActiveStyleGuides(ctx(), { taskId: task.id }).map(g => [g.name, g.forGuide])).toEqual([["bold-captions", undefined], ["normal", undefined]]);
  });

  it("inherits styles only from saves still in the mix, including a shared ancestor", () => {
    guide("normal", { isDefault: true });
    guide("promo");
    const skill = createSkill(ctx(), editor, { name: "trailers", content: "Titles in @promo." });
    createVersionBranch(ctx(), editor, project.id, { name: "Other" });
    const first = baseTask({ state: "running", context: { skillIds: [skill.id] } });
    const { timeline, change } = proposeChange(ctx(), editor, project.id, {
      taskId: first.id, intent: "requested", description: "Mark the opening", skipRender: true,
      ops: [{ op: "addMarker", marker: { id: "opening", time: 0, kind: "chapter", text: "Opening", resolved: false } }],
    });
    saveTask(ctx(), { ...ctx().repos.tasks.get(first.id)!, state: "done" });
    guide("unrelated");
    const other = createSkill(ctx(), editor, { name: "announcements", content: "Use @unrelated." });
    const referred = baseTask({ context: { skillIds: [other.id] } });
    saveTask(ctx(), { ...referred, state: "done", changeIds: [change.id] });
    createVersionBranch(ctx(), editor, project.id, { name: "Fork" });
    const active = (branch: string) => {
      const task = baseTask({ context: { branch } });
      return resolveActiveStyleGuides(ctx(), { taskId: task.id }).map(g => g.name);
    };
    expect(active("Other")).toEqual(["normal"]);
    expect(active("main")).toEqual(["promo", "normal"]);
    expect(active("Fork")).toEqual(["promo", "normal"]);
    recordHistoryEdit(ctx(), editor, project.id, timeline.version, "revert", timeline.version, "main");
    expect(active("main")).toEqual(["normal"]);
    expect(active("Fork")).toEqual(["promo", "normal"]);
  });

  it("gives a guide's sounds as linear levels and its LUT's file and path", async () => {
    const g = guide("graded", { isDefault: true });
    const { asset: lut } = await addAsset(g.id, "Grade.cube", LUT);
    updateStyleGuide(ctx(), null, ctx().repos.styleGuides.get(g.id)!, {
      captionStyle: { fontFamily: "Inter" },
      sounds: [{ id: "sfx_1", name: "Pop", source: "builtin", builtInId: "subtle-pop", volumeDb: 0, usageRule: "" }],
      colorLook: { name: "Grade", notes: "", lutAssetId: lut.id, lutName: "Grade.cube", adjustments: { exposure: 0, contrast: 1, saturation: 1, warmth: 0, tint: 0, shadows: 0, highlights: 0, blacks: 0, whites: 0, gamma: 1 } },
    });
    const lutPath = join(ctx().paths.styleGuideAssets(g.id), lut.id, "Grade.cube");
    const expected = {
      name: "graded", reason: "default", captionStyle: { fontFamily: "Inter" },
      sounds: [expect.objectContaining({ id: "sfx_1", volumeLinear: 1 })],
      colorLook: expect.objectContaining({ lutFile: `${g.id}/assets/${lut.id}/Grade.cube`, lutPath }),
    };
    expect(resolveActiveStyleGuides(ctx())).toEqual([expect.objectContaining(expected)]);
    expect(resolvePromptStyleGuides(ctx(), baseTask(), [])).toEqual([expect.objectContaining(expected)]);

    // A LUT id with no such file gives the look without a file.
    updateStyleGuide(ctx(), null, ctx().repos.styleGuides.get(g.id)!, { assets: [] });
    expect(resolveActiveStyleGuides(ctx())[0]!.colorLook).not.toHaveProperty("lutFile");
    expect(resolvePromptStyleGuides(ctx(), baseTask(), [])[0]!.colorLook).not.toHaveProperty("lutPath");
  });

  it("uses a task's own guides only within its project, and skips skills for a run beside a request", () => {
    guide("default-look", { isDefault: true });
    guide("skill-look");
    const task = baseTask({ instruction: "Plain request" });
    const skillRow = createSkill(ctx(), editor, { name: "brand-titles", content: "Draw titles in @skill-look." });
    const withSkill = saveTask(ctx(), { ...task, context: { ...task.context, skillIds: [skillRow.id] } });
    expect(resolveActiveStyleGuides(ctx(), { projectId: project.id, taskId: withSkill.id }).map(g => g.name)).toEqual(["skill-look", "default-look"]);
    expect(resolveActiveStyleGuides(ctx(), { projectId: "prj_other", taskId: withSkill.id }).map(g => [g.name, g.reason])).toEqual([["default-look", "default"]]);
    expect(resolveActiveStyleGuides(ctx(), { taskId: "tsk_missing" }).map(g => g.name)).toEqual(["default-look"]);
    const aside = saveTask(ctx(), { ...withSkill, kind: "skill_from_change" });
    expect(resolveActiveStyleGuides(ctx(), { taskId: aside.id }).map(g => g.name)).toEqual(["default-look"]);
  });
});

describe("importing a style definition file", () => {
  it("refuses a guide that doesn't exist and leaves files that aren't definitions to Scarlet", async () => {
    expect(await status(importStyleGuideDefinition(ctx(), null, "{}", "x.json", { styleGuideId: "sg_missing" }))).toBe(404);
    expect(await importStyleGuideDefinition(ctx(), null, JSON.stringify({ colors: ["#fff"] }), "tokens.json")).toEqual({ imported: false });
    expect(listStyleGuides(ctx())).toEqual([]);
  });

  it("names a new guide after the file, numbering it past names in use, or calls it imported-style", async () => {
    const file = JSON.stringify({ description: "From a file", captionStyle: { fontFamily: "Inter" }, colorLook: null, isDefault: true });
    const first = await importStyleGuideDefinition(ctx(), editor, file, "Brand Kit.style.json");
    const second = await importStyleGuideDefinition(ctx(), editor, file, "brand kit.json");
    const third = await importStyleGuideDefinition(ctx(), null, file, "brand-kit.JSON");
    const unnamed = await importStyleGuideDefinition(ctx(), null, JSON.stringify({ description: "x" }), "!!!.json");
    const names = [first, second, third, unnamed].map(r => r.imported && r.styleGuide.name);
    expect(names).toEqual(["brand-kit", "brand-kit-2", "brand-kit-3", "imported-style"]);
    const saved = first.imported && first.styleGuide;
    expect(saved).toMatchObject({ description: "From a file", captionStyle: { fontFamily: "Inter" }, source: "import" });
    expect(saved && saved.colorLook).toBeUndefined();
    // Each import that asks to be the default takes it over.
    expect(listStyleGuides(ctx()).filter(g => g.isDefault).map(g => g.name)).toEqual(["brand-kit-3"]);
  });

  it("updates a guide in place, keeping sounds and LUTs whose files it already has and sections the file leaves out", async () => {
    const g = guide("in-place", { instructions: "KEEP", captionStyle: { fontFamily: "Inter" } });
    const { asset: audio } = await addAsset(g.id, "hit.wav", "");
    const { asset: lut } = await addAsset(g.id, "Look.cube", LUT);
    const file = JSON.stringify({
      name: "ignored-rename",
      captionStyle: null,
      sounds: [{ name: "Hit", source: "asset", assetId: audio.id }, { name: "Gone", source: "asset", assetId: "sga_gone" }],
      transitions: [{ name: "Cut in", type: "push", sound: "Hit" }],
      colorLook: { name: "Look", lutAssetId: lut.id, lutName: "Look.cube" },
      isDefault: true,
    });
    const result = await importStyleGuideDefinition(ctx(), editor, file, "update.json", { styleGuideId: g.id });
    expect(result.imported).toBe(true);
    const updated = result.imported ? result.styleGuide : undefined;
    expect(updated).toMatchObject({ id: g.id, name: "in-place", instructions: "KEEP", isDefault: true });
    expect(updated!.captionStyle).toBeUndefined();
    expect(updated!.sounds).toEqual([expect.objectContaining({ name: "Hit", source: "asset", assetId: audio.id })]);
    expect(updated!.transitions[0]!.soundId).toBe(updated!.sounds[0]!.id);
    expect(updated!.colorLook).toMatchObject({ lutAssetId: lut.id, lutName: "Look.cube" });
  });

  it("keeps color references scoped to attached stills and unlinks them with the asset", async () => {
    const original = guide("camera-look");
    const { asset: image } = await addAsset(original.id, "reference.png", PNG);
    const { asset: sound, styleGuide: current } = await addAsset(original.id, "sound.wav", "");
    const link = (assetId: string) => updateStyleGuide(ctx(), editor, current, {
      colorLook: StyleGuideColorLook.parse({ references: [{ assetId, label: "Bright room" }] }),
    });
    expect(() => link("sga_foreign")).toThrow(/JPEG or PNG/);
    expect(() => link(sound.id)).toThrow(/JPEG or PNG/);
    expect(link(image.id).colorLook?.references).toHaveLength(1);
    expect(deleteStyleGuideAsset(ctx(), editor, current.id, image.id).colorLook?.references).toEqual([]);
  });

  it("exports and re-imports a style guide with its rendered preview, linked preview files, and attached assets", async () => {
    const original = guide("ff-style", {
      description: "Bold orange and charcoal.",
      instructions: "# Forward Future\nUse #FF5033.",
    });
    const { asset: logo } = await addAsset(original.id, "logo.png", PNG);
    const { asset: audio } = await addAsset(original.id, "whoosh.wav", "RIFFDATA");
    const { asset: lut } = await addAsset(original.id, "Warm.cube", LUT);
    updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(original.id)!, {
      sounds: [{ id: "sfx_custom", name: "Whoosh", source: "asset", assetId: audio.id, volumeDb: -12, usageRule: "Openers" }],
      transitions: [{ id: "tr_1", name: "Push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_custom", usageRule: "Chapters", isDefault: true }],
      colorLook: { name: "Warm", notes: "Film warmth", lutAssetId: lut.id, lutName: "Warm.cube", lutPurpose: "look",
        references: [{ assetId: logo.id, label: "Studio" }], grade: { gain: [1.05, 1, 0.95] }, adjustments: { exposure: 0, contrast: 1, saturation: 1, warmth: 0.2, tint: 0, shadows: 0, highlights: 0, blacks: 0, whites: 0, gamma: 1 } },
    });
    const logoPath = (await findStyleGuideAsset(ctx(), original.id, logo.id))!.path;
    still.fn.mockResolvedValueOnce(drawn());
    await renderStyleGuidePreview(ctx(), original.id, { html: `<img src="${logoPath}"><h1>FF</h1>`, width: 1280, height: 720 });

    const exported = await exportStyleGuideDefinition(ctx(), original.id);
    expect(exported.preview).toMatchObject({ width: 1280, height: 720, pngBase64: PNG.toString("base64") });
    expect((exported.preview as { html?: string }).html).toContain("<h1>FF</h1>");
    expect((exported.preview as { linked?: Array<{ path: string }> }).linked).toHaveLength(1);
    expect((exported.assets as Array<{ name: string }>).map(a => a.name).sort()).toEqual(["Warm.cube", "logo.png", "whoosh.wav"]);

    const reimported = await importStyleGuideDefinition(ctx(), editor, JSON.stringify(exported), "ff-style.style.json");
    expect(reimported.imported).toBe(true);
    const copy = reimported.imported ? reimported.styleGuide : undefined;
    expect(copy).toBeDefined();
    expect(copy!.name).toBe("ff-style-2");
    expect(copy!.preview).toMatchObject({ width: 1280, height: 720 });
    expect(readFileSync(styleGuidePreviewImagePath(ctx(), copy!.id))).toEqual(PNG);
    const copySource = await styleGuidePreviewSource(ctx(), copy!.id);
    expect(copySource.html).toContain("<h1>FF</h1>");
    expect(readdirSync(join(ctx().paths.styleGuidePreview(copy!.id), "linked"))).toHaveLength(1);

    // Bundled assets are copied with fresh IDs and remapped in sounds and colorLook.
    expect(copy!.assets).toHaveLength(3);
    expect(copy!.assets.some(a => a.id === audio.id || a.id === lut.id || a.id === logo.id)).toBe(false);
    expect(copy!.sounds[0]!.assetId).toBe(copy!.assets.find(a => a.name === "whoosh.wav")!.id);
    expect(copy!.colorLook?.lutAssetId).toBe(copy!.assets.find(a => a.name === "Warm.cube")!.id);
    expect(copy!.colorLook).toMatchObject({
      references: [{ assetId: copy!.assets.find(a => a.name === "logo.png")!.id, label: "Studio" }],
      grade: { gain: [1.05, 1, 0.95] }, lutPurpose: "look",
    });
    expect(copy!.transitions[0]!.soundId).toBe("sfx_custom");

    // Re-importing the exported file back into the original guide in place keeps its existing assets without duplicating them.
    const inPlace = await importStyleGuideDefinition(ctx(), editor, JSON.stringify(exported), "ff-style.style.json", { styleGuideId: original.id });
    expect(inPlace.imported).toBe(true);
    expect(inPlace.imported && inPlace.styleGuide.assets).toHaveLength(3);
  });

  it("ignores corrupt PNG bytes and unsafe linked paths during import without failing the import", async () => {
    const file = JSON.stringify({
      name: "safe-import",
      description: "Valid metadata with bad preview bytes",
      instructions: "# Safe",
      preview: {
        pngBase64: Buffer.from("not a png").toString("base64"),
        linked: [{ path: "../escape.png", dataBase64: PNG.toString("base64") }],
      },
    });
    const res = await importStyleGuideDefinition(ctx(), editor, file, "safe-import.style.json");
    expect(res.imported).toBe(true);
    const imported = res.imported ? res.styleGuide : undefined;
    expect(imported!.preview).toBeUndefined();
    expect(existsSync(styleGuidePreviewImagePath(ctx(), imported!.id))).toBe(false);
  });

  it.each([
    ["one file as big as an export can hold", ["logo.bin"], 3_250_000],
    ["more than 32 files", Array.from({ length: 33 }, (_, i) => `icon-${i}.txt`), 16],
  ])("imports every file of a style exported with %s", async (_, names, size) => {
    const { id } = guide("exported");
    for (const name of names) await addAsset(id, name, Buffer.alloc(size, name));
    const exported = await exportStyleGuideDefinition(ctx(), id);
    expect(exported.assets).toHaveLength(names.length);
    const result = await importStyleGuideDefinition(ctx(), editor, JSON.stringify(exported), "exported.style.json");
    expect(result.imported && result.styleGuide.assets.map(a => [a.name, a.size])).toEqual(names.map(name => [name, size]));
  });
});

describe("reusable style guide graphics, sting transitions, and media import", () => {
  it("probes video/image uploads, backfills graphic metadata, imports/deduplicates media, and refuses HTML/SVG/non-media", async () => {
    const g = createStyleGuide(ctx(), editor, { name: "brand-media" });

    probe.mockResolvedValueOnce({
      kind: "video", duration: 0.804, fps: 30, width: 1920, height: 1080,
      hasAudio: true, hasAlpha: true,
    });
    const { asset: stingAsset } = await addAsset(g.id, "ff-sting.mov", Buffer.from("STING-MOV-BYTES"));
    expect(stingAsset).toMatchObject({ duration: 0.804, width: 1920, height: 1080, hasAlpha: true, hasAudio: true });

    probe.mockResolvedValueOnce({
      kind: "image", duration: 0, width: 240, height: 80,
      hasAudio: false, hasAlpha: true,
    });
    const { asset: bugAsset } = await addAsset(g.id, "ff-bug.png", PNG);
    const { asset: introAsset } = await addAsset(g.id, "intro.mp4", Buffer.from("INTRO-MP4-BYTES"));
    const { asset: svgAsset } = await addAsset(g.id, "logo.svg", "<svg/>");
    const { asset: lutAsset } = await addAsset(g.id, "look.cube", LUT);

    const updated = updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(g.id)!, {
      graphics: [
        { id: "gfx_sting", name: "Logo sting", kind: "sting", assetId: stingAsset.id, editableText: false, volumeDb: -12, usageRule: "Between topics" },
        { id: "gfx_bug", name: "Corner bug", kind: "overlay", assetId: bugAsset.id, editableText: false, placement: "top right", usageRule: "Whole video" },
        { id: "gfx_intro", name: "Intro", kind: "intro", assetId: introAsset.id, editableText: false, usageRule: "After cold open" },
        { id: "gfx_lt", name: "Lower third", kind: "graphic", html: "<div>Name</div>", editableText: true, duration: 4, usageRule: "First appearance" },
        { id: "gfx_svg", name: "Vector logo", kind: "overlay", assetId: svgAsset.id, editableText: false, usageRule: "" },
      ],
    });
    // Backfilled from probed upload metadata.
    expect(updated.graphics[0]).toMatchObject({ duration: 0.804, width: 1920, height: 1080, hasAlpha: true, hasAudio: true });
    expect(updated.graphics[1]).toMatchObject({ width: 240, height: 80, hasAlpha: true });

    // Importing a sting brings it in as kind "graphic" and deduplicates on the second call.
    probe.mockResolvedValueOnce({
      kind: "video", duration: 0.804, fps: 30, width: 1920, height: 1080,
      hasAudio: true, hasAlpha: true,
    });
    const imp1 = await importStyleGuideMediaToProject(ctx(), project.id, editor, { styleGuideId: g.id, graphicId: "gfx_sting" });
    expect(imp1.media.kind).toBe("graphic");
    expect(imp1).toMatchObject({ name: "Logo sting", graphicKind: "sting", volumeDb: -12, hasAlpha: true, hasAudio: true, usageRule: "Between topics" });
    const imp2 = await importStyleGuideMediaToProject(ctx(), project.id, editor, { styleGuideId: g.id, graphicId: "gfx_sting" });
    expect(imp2.media.id).toBe(imp1.media.id);

    // Importing an intro video brings it in as kind "video".
    probe.mockResolvedValueOnce({
      kind: "video", duration: 3.2, fps: 30, width: 1920, height: 1080,
      hasAudio: true, hasAlpha: false,
    });
    const introImp = await importStyleGuideMediaToProject(ctx(), project.id, editor, { styleGuideId: g.id, graphicId: "gfx_intro" });
    expect(introImp.media.kind).toBe("video");

    // Importing an overlay PNG keeps its placement and kind "graphic".
    probe.mockResolvedValueOnce({
      kind: "image", duration: 0, width: 240, height: 80,
      hasAudio: false, hasAlpha: true,
    });
    const bugImp = await importStyleGuideMediaToProject(ctx(), project.id, editor, { styleGuideId: g.id, graphicId: "gfx_bug" });
    expect(bugImp.media.kind).toBe("graphic");
    expect(bugImp.placement).toBe("top right");

    // Importing a built-in sound delegates cleanly.
    const sfxImp = await importStyleGuideMediaToProject(ctx(), project.id, editor, { builtInId: "soft-whoosh" });
    expect(sfxImp.media.kind).toBe("audio");
    expect(sfxImp.hasAudio).toBe(true);

    // Refusals for HTML-only graphics, SVGs, and non-media assets.
    expect(await status(importStyleGuideMediaToProject(ctx(), project.id, editor, { styleGuideId: g.id, graphicId: "gfx_lt" }))).toBe(400);
    expect(await status(importStyleGuideMediaToProject(ctx(), project.id, editor, { styleGuideId: g.id, graphicId: "gfx_svg" }))).toBe(400);
    expect(await status(importStyleGuideMediaToProject(ctx(), project.id, editor, { styleGuideId: g.id, assetId: lutAsset.id }))).toBe(400);
  });

  it("cascades sting removal and default promotion when a graphic's asset is deleted, and preserves HTML graphics", async () => {
    const g = createStyleGuide(ctx(), editor, { name: "cascade-kit" });
    const { asset: stingAsset } = await addAsset(g.id, "sting.mov", Buffer.from("MOV"));
    const { asset: hybridAsset } = await addAsset(g.id, "ref.png", PNG);
    updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(g.id)!, {
      graphics: [
        { id: "gfx_sting", name: "Logo sting", kind: "sting", assetId: stingAsset.id, editableText: false, usageRule: "" },
        { id: "gfx_hybrid", name: "Hybrid", kind: "graphic", assetId: hybridAsset.id, html: "<div>Hi</div>", editableText: true, usageRule: "" },
      ],
      transitions: [
        { id: "tr_sting", name: "Topic change", type: "sting", duration: 0.8, direction: "left", graphicId: "gfx_sting", isDefault: true, usageRule: "" },
        { id: "tr_whip", name: "Cut to screen", type: "whip", duration: 0.3, direction: "left", isDefault: false, usageRule: "" },
      ],
    });

    const afterStingDel = deleteStyleGuideAsset(ctx(), editor, g.id, stingAsset.id);
    expect(afterStingDel.graphics.map(x => x.id)).toEqual(["gfx_hybrid"]);
    expect(afterStingDel.transitions).toEqual([expect.objectContaining({ id: "tr_whip", isDefault: true })]);

    const afterHybridAssetDel = deleteStyleGuideAsset(ctx(), editor, g.id, hybridAsset.id);
    expect(afterHybridAssetDel.graphics).toEqual([expect.objectContaining({ id: "gfx_hybrid", assetId: undefined, html: "<div>Hi</div>" })]);
  });

  it("draws a phone photo's thumbnail once more, since an earlier version could have drawn one corner of it", async () => {
    const g = createStyleGuide(ctx(), editor, { name: "photo-kit" });
    const { asset: photo } = await addAsset(g.id, "Studio.HEIC", Buffer.from("HEIC-DATA"));
    const { asset: sting } = await addAsset(g.id, "sting.mov", Buffer.from("MOV-DATA"));
    updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(g.id)!, {
      graphics: [
        { id: "gfx_photo", name: "Studio", kind: "graphic", assetId: photo.id, editableText: false, usageRule: "" },
        { id: "gfx_sting", name: "Logo sting", kind: "sting", assetId: sting.id, editableText: false, usageRule: "" },
      ],
    });
    for (const asset of [photo, sting]) writeFileSync(join(ctx().paths.styleGuideAssets(g.id), asset.id, ".thumb.jpg"), "EARLIER");
    frames.mockResolvedValue(Buffer.from("WHOLE"));
    const shown = async (id: string) => readFileSync((await styleGuideGraphicThumbnail(ctx(), g.id, id)).path).toString();
    expect([await shown("gfx_photo"), await shown("gfx_photo"), await shown("gfx_sting")]).toEqual(["WHOLE", "WHOLE", "EARLIER"]);
    expect(frames).toHaveBeenCalledTimes(1);
  });

  it("serves PNG, cached video frame, and rendered HTML thumbnails for graphics and round-trips graphics in export/import", async () => {
    const g = createStyleGuide(ctx(), editor, { name: "thumb-kit" });
    const { asset: bugAsset } = await addAsset(g.id, "bug.png", PNG);
    const { asset: stingAsset } = await addAsset(g.id, "sting.mov", Buffer.from("MOV-DATA"));
    updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(g.id)!, {
      graphics: [
        { id: "gfx_bug", name: "Corner bug", kind: "overlay", assetId: bugAsset.id, editableText: false, hasAlpha: true, placement: "top right", usageRule: "" },
        { id: "gfx_sting", name: "Logo sting", kind: "sting", assetId: stingAsset.id, editableText: false, duration: 0.8, hasAlpha: true, hasAudio: true, volumeDb: -12, usageRule: "" },
        { id: "gfx_lt", name: "Lower third", kind: "graphic", html: "<div>Speaker</div>", editableText: true, duration: 4, usageRule: "" },
      ],
      transitions: [
        { id: "tr_sting", name: "Topic change", type: "sting", duration: 0.8, direction: "left", graphicId: "gfx_sting", isDefault: true, usageRule: "" },
      ],
    });

    // PNG served directly preserving alpha.
    const pngThumb = await styleGuideGraphicThumbnail(ctx(), g.id, "gfx_bug");
    expect(pngThumb.contentType).toBe("image/png");
    expect(readFileSync(pngThumb.path)).toEqual(PNG);

    // Video frame extracted once and cached.
    frames.mockResolvedValueOnce(Buffer.from("JPEG-FRAME"));
    const vidThumb1 = await styleGuideGraphicThumbnail(ctx(), g.id, "gfx_sting");
    expect(vidThumb1.contentType).toBe("image/jpeg");
    expect(readFileSync(vidThumb1.path).toString()).toBe("JPEG-FRAME");
    const vidThumb2 = await styleGuideGraphicThumbnail(ctx(), g.id, "gfx_sting");
    expect(vidThumb2.path).toBe(vidThumb1.path);
    expect(frames).toHaveBeenCalledTimes(1);

    // HTML graphic rendered once and cached.
    still.fn.mockResolvedValueOnce(drawn());
    const htmlThumb1 = await styleGuideGraphicThumbnail(ctx(), g.id, "gfx_lt");
    expect(htmlThumb1.contentType).toBe("image/png");
    expect(readFileSync(htmlThumb1.path)).toEqual(PNG);
    const htmlThumb2 = await styleGuideGraphicThumbnail(ctx(), g.id, "gfx_lt");
    expect(htmlThumb2.path).toBe(htmlThumb1.path);
    expect(still.fn).toHaveBeenCalledTimes(1);

    // Export and re-import remaps graphic asset IDs and keeps sting transition + HTML graphic intact.
    const exported = await exportStyleGuideDefinition(ctx(), g.id);
    const reimported = await importStyleGuideDefinition(ctx(), editor, JSON.stringify(exported), "thumb-kit.style.json");
    expect(reimported.imported).toBe(true);
    const copy = reimported.imported ? reimported.styleGuide : undefined;
    expect(copy!.graphics).toHaveLength(3);
    const copySting = copy!.graphics.find(x => x.id === "gfx_sting")!;
    expect(copySting.assetId).toBe(copy!.assets.find(a => a.name === "sting.mov")!.id);
    expect(copySting.assetId).not.toBe(stingAsset.id);
    expect(copy!.graphics.find(x => x.id === "gfx_lt")?.html).toBe("<div>Speaker</div>");
    expect(copy!.transitions).toEqual([expect.objectContaining({ type: "sting", graphicId: "gfx_sting", isDefault: true })]);
  });

  it("draws a graphic's thumbnail again when an earlier version drew it without the style's own file it links", async () => {
    const { id } = guide("synced");
    const { asset } = await addAsset(id, "logo.png", PNG);
    // It came from another computer, and links its logo where that one keeps it.
    const html = { linked: `<img src="/Users/studio/Scarlet/style-guides/${id}/assets/${asset.id}/logo.png">`, plain: "<h1>Acme</h1>" };
    updateStyleGuide(ctx(), editor, ctx().repos.styleGuides.get(id)!, {
      graphics: (["linked", "plain"] as const).map(name => ({ id: `gfx_${name}`, name, kind: "graphic", html: html[name], editableText: false, usageRule: "" })),
    });
    const folder = ctx().paths.styleGuideGraphics(id);
    mkdirSync(folder, { recursive: true });
    for (const [name, page] of Object.entries(html)) {
      const digest = createHash("sha256").update(`1920x1080\0${page}`).digest("hex").slice(0, 16);
      writeFileSync(join(folder, `gfx_${name}-${digest}.png`), "drawn by an earlier version");
    }
    const pages: string[] = [];
    still.fn.mockImplementation(async ({ htmlFile }: { htmlFile: string }) => { pages.push(readFileSync(htmlFile, "utf8")); return drawn(); });
    for (let i = 0; i < 2; i++) expect(readFileSync((await styleGuideGraphicThumbnail(ctx(), id, "gfx_linked")).path)).toEqual(PNG);
    expect(pages).toEqual([expect.stringMatching(/^<img src="linked\/[0-9a-f]{8}-logo\.png">$/)]);
    // One that links no file keeps the picture it has.
    expect(readFileSync((await styleGuideGraphicThumbnail(ctx(), id, "gfx_plain")).path, "utf8")).toBe("drawn by an earlier version");
  });
});
