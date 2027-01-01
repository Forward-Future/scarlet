import { createHash } from "node:crypto";
import files, { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import fs, { mkdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { skillOperation, type ImportKitRequest, type ImportKitResult, type KitAction, type KitChoices, type KitImport, type KitPlan, type StyleGuideRecord } from "@scarlet/shared";
import { createProject, stableStringify, timelineFromKeepRanges, Transform } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { openZip, textEntry, writeZip } from "../zip.js";
import { importLut, listLuts } from "./luts.js";
import { createSkill, seedSkillList, skillDiskPath, skillHistory, updateSkill } from "./skills.js";
import { createStyleGuide, findStyleGuideAsset, saveStyleGuideAsset, updateStyleGuide } from "./styleGuides.js";
import { getTransitionPack, importTransitionPack, listTransitionPacks } from "./transitions.js";

// Drawing a page needs a real headless Chrome.
vi.mock("@scarlet/render", async importOriginal => ({
  ...await importOriginal<typeof import("@scarlet/render")>(),
  renderGraphicStill: async () => ({ png: Buffer.from("PNG"), missingFonts: [], installedFonts: [], problems: [] }),
}));

const user = { id: "usr_1", name: "Editor" } as Parameters<typeof updateSkill>[1];
const cube = (low = 0) => ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, (_, i) => `${i & 1 || low} ${(i >> 1) & 1} ${(i >> 2) & 1}`)].join("\n");
const text = (name: string, body: string, header = "") => `---\nname: ${name}\ndescription: ${name} things.\n${header}---\n\n${body}\n`;
async function* bytes(content: string) { yield Buffer.from(content); }

let dir: string;
const open: ScarletApp[] = [];
/** A library of its own, as on another editor's computer. */
function library(name: string, stock = false): ScarletApp {
  const app = createApp({ dataDir: join(dir, name), skillsSeedDir: stock ? undefined : join(dir, "none"), env: {}, log: () => {} });
  vi.spyOn(app.ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 1, hasAudio: false, hasAlpha: true } as never);
  open.push(app);
  return app;
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-kits-")); });
afterEach(async () => {
  for (const app of open.splice(0)) await app.ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

async function request<T>(app: ScarletApp, path: string, body?: unknown): Promise<T> {
  const token = path === "/kits/inspect" || path === "/kits/import" ? editorToken(app.ctx) : accessToken(app.ctx);
  const res = await app.app.request(`/api${path}`, {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  if (!res.ok) throw new Error(((await res.json()) as { error: { message: string } }).error.message);
  return await res.json() as T;
}
async function save(app: ScarletApp, opts: { items?: string[]; preferences?: string[]; name?: string } = {}): Promise<string> {
  const items = opts.items ?? (await request<KitChoices>(app, "/kits/library")).items.filter(i => i.selected).map(i => i.id);
  const query = new URLSearchParams({ name: opts.name ?? "Matt", items: items.join(","), preferences: (opts.preferences ?? []).join(",") });
  const res = await app.app.request(`/api/kits/export?${query}`, { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
  expect(res.status).toBe(200);
  const file = join(dir, `${Math.random()}.scarlet-kit`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}
const inspect = (app: ScarletApp, path: string) => request<KitPlan>(app, "/kits/inspect", { path });
async function bring(app: ScarletApp, path: string, action?: KitAction, preferences: ImportKitRequest["preferences"] = {}) {
  const plan = await inspect(app, path);
  const choices = Object.fromEntries(action ? plan.items.filter(i => i.status === "conflict").map(i => [i.id, action]) : []);
  return request<ImportKitResult>(app, "/kits/import", { path, digest: plan.digest, choices, preferences });
}
const skill = (app: ScarletApp, name: string) => app.ctx.repos.skills.select("name = ?", [name])[0];
const style = (app: ScarletApp, name: string) => app.ctx.repos.styleGuides.select("name = ?", [name])[0];
const history = async (app: ScarletApp) => (await request<{ imports: KitImport[] }>(app, "/kits/history")).imports;
const item = (entry: KitImport, name: string) => entry.items.find(i => i.name === name)!;
const undo = (app: ScarletApp, entry: KitImport, ...names: string[]) =>
  request<{ imports: KitImport[] }>(app, `/kits/history/${entry.id}/undo`, { items: names.map(name => item(entry, name).id) });

/** A library with one of each: a style that uses its own font file and an imported transition. */
async function furnished() {
  const app = library("matt");
  const { ctx } = app;
  createSkill(ctx, user, { name: "talking-head", content: text("talking-head", "Run /cuts, then use @neon.") });
  createSkill(ctx, user, { name: "cuts", content: text("cuts", "Cut tight.") });
  const pack = await importTransitionPack(ctx, { filename: "burn.mov", stream: Readable.from(bytes("burn")), name: "Film burn" });
  await importLut(ctx, { filename: "teal.cube", text: cube() });
  const guide = createStyleGuide(ctx, user, { name: "neon", instructions: "Bright.", isDefault: true,
    transitions: [{ id: "tr_1", name: "Burn", type: "pack", duration: 1, direction: "left", packId: pack.id, usageRule: "", isDefault: true }] });
  const { asset } = await saveStyleGuideAsset(ctx, guide.id, "Neon Sans.woff2", bytes("font"));
  updateStyleGuide(ctx, user, ctx.repos.styleGuides.get(guide.id)!, { captionStyle: { fontFamily: join(ctx.paths.styleGuideAssets(guide.id), asset.id, asset.name) } });
  return app;
}

/** A style with a phone's photo, a video and a page among its graphics. */
async function illustrated({ ctx }: ScarletApp, instructions: string) {
  const guide = createStyleGuide(ctx, user, { name: "neon", instructions });
  const { asset: photo } = await saveStyleGuideAsset(ctx, guide.id, "studio.heic", bytes("photo"), "image/heic");
  const { asset } = await saveStyleGuideAsset(ctx, guide.id, "sting.mov", bytes("sting"), "video/quicktime");
  updateStyleGuide(ctx, user, ctx.repos.styleGuides.get(guide.id)!, { graphics: [
    { id: "gfx_photo", name: "Studio", kind: "graphic", assetId: photo.id, editableText: false, usageRule: "" },
    { id: "gfx_sting", name: "Sting", kind: "sting", assetId: asset.id, editableText: false, usageRule: "" },
    { id: "gfx_lower", name: "Lower third", kind: "graphic", html: "<b>Name</b>", editableText: false, usageRule: "" },
  ] });
}
/** Open a style's page, which draws a picture of each of its graphics. */
async function look(app: ScarletApp, name: string) {
  app.ctx.options.env!.SCARLET_CHROME = process.execPath;
  vi.spyOn(app.ctx.render, "extractFrame").mockResolvedValue(Buffer.from("JPEG"));
  const guide = style(app, name)!;
  for (const graphic of guide.graphics) {
    const res = await app.app.request(`/api/style-guides/${guide.id}/graphics/${graphic.id}/thumbnail`, { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
    expect(res.status).toBe(200);
  }
}
/** A LUT and a transition. `low` makes their contents their own. */
async function lutAndTransition({ ctx }: ScarletApp, lut: string, transition: string, low = 0) {
  return [
    await importLut(ctx, { filename: "look.cube", text: cube(low), name: lut }),
    await importTransitionPack(ctx, { filename: "clip.mov", stream: Readable.from(bytes(`clip ${low}`)), name: transition }),
  ];
}
const listed = ({ ctx }: ScarletApp) => [listLuts(ctx), listTransitionPacks(ctx)].map(list => list.map(i => i.name).sort());

it("carries skills, styles, transitions and LUTs to another library, where they work the same", async () => {
  const there = library("sam");
  expect(await bring(there, await save(await furnished()))).toEqual({ added: 5, updated: 0 });

  expect(skill(there, "talking-head")!.content).toContain("Run /cuts, then use @neon.");
  expect(listLuts(there.ctx).map(l => l.name)).toEqual(["Teal"]);
  const guide = style(there, "neon")!;
  // Its transition and font are the ones that came with it, in this library.
  const pack = getTransitionPack(there.ctx, guide.transitions[0]!.packId!)!;
  expect(readFileSync(pack.file, "utf8")).toBe("burn");
  const font = (await findStyleGuideAsset(there.ctx, guide.id, guide.assets[0]!.id))!;
  expect(readFileSync(font.path, "utf8")).toBe("font");
  expect(guide.captionStyle!.fontFamily!.replaceAll("\\", "/")).toBe(font.path.replaceAll("\\", "/"));
  expect(guide.isDefault).toBe(false);
});

it("brings in a kit though a scanner on Windows holds each file and folder for a moment", async () => {
  const kit = await save(await furnished()), there = library("sam");
  // This reads the token as well, so nothing below asks Windows to protect it.
  await inspect(there, kit);
  const { platform } = process, { renameSync } = files, rename = fs.rename.bind(fs), held = new Set<unknown>();
  const scan = (from: unknown) => {
    if (held.has(from)) return;
    held.add(from);
    throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  };
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => { scan(from); await rename(from, to); });
  vi.spyOn(files, "renameSync").mockImplementation((from, to) => { scan(from); renameSync(from, to); });
  syncBuiltinESMExports();
  try {
    expect(await bring(there, kit)).toEqual({ added: 5, updated: 0 });
    expect(held.size).toBeGreaterThan(5);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: platform });
  }
  const guide = style(there, "neon")!;
  expect(readFileSync((await findStyleGuideAsset(there.ctx, guide.id, guide.assets[0]!.id))!.path, "utf8")).toBe("font");
});

it("carries the shots a style keeps, without the still or the video each came from", async () => {
  const matt = library("matt"), there = library("sam"), { ctx } = matt;
  const guide = createStyleGuide(ctx, user, { name: "neon", instructions: "Bright." });
  const { asset } = await saveStyleGuideAsset(ctx, guide.id, "Me beside a card.jpg", bytes("my face"));
  const shot = { id: "shot_1", name: "Me beside a card", when: "when a post backs it up", duration: 8, canvas: { width: 1920, height: 1080 },
    layers: [{ plays: "camera" as const, transform: Transform.parse({ x: -0.18, y: 0.09, scale: 1.18 }) }] };
  const keep = (shots: StyleGuideRecord["shots"]) => updateStyleGuide(ctx, user, ctx.repos.styleGuides.get(guide.id)!, { shots });
  keep([{ ...shot, pictureAssetId: asset.id, from: { projectId: "prj_1", projectName: "Unreleased video", time: 6 } }]);
  const file = await save(matt), zip = await openZip(file);
  expect((await zip.read("kit.json", 1e6)).toString()).not.toContain("Unreleased");
  expect(zip.names.filter(name => name.includes(asset.id))).toEqual([]);
  await zip.close();

  await bring(there, file);
  expect(style(there, "neon")!.shots).toEqual([shot]);
  expect(style(there, "neon")!.assets).toEqual([]);
  expect((await inspect(there, file)).items.map(i => i.status)).toEqual(["same"]);
  expect((await inspect(matt, file)).items.map(i => i.status)).toEqual(["same"]);
  // A shot kept since is something new in the style.
  keep([shot, { ...shot, id: "shot_2", name: "Me in the corner", when: "" }]);
  const newer = await save(matt), plan = await inspect(there, newer);
  expect(plan.items.map(i => i.status)).toEqual(["update"]);
  expect(plan.items[0]!.theirs).toContain("Shots: Me beside a card (when a post backs it up), Me in the corner");
});

it("deletes only a style's own still with its shot, whatever id the shot names", async () => {
  const there = library("sam"), { ctx } = there;
  const outside = join(dir, "Documents");
  await mkdir(outside);
  writeFileSync(join(outside, "taxes.txt"), "keep me");
  const up = relative(ctx.paths.styleGuideAssets("sg_any"), outside);
  const shot = { id: "shot_1", name: "Beside a card", when: "", duration: 8, canvas: { width: 1920, height: 1080 },
    layers: [{ plays: "camera" as const, transform: Transform.parse({ x: -0.18 }) }] };
  const manifest = { format: 1, name: "Bad", createdAt: "", skills: [], transitions: [], luts: [], settings: {},
    styles: [{ id: "sg_x", name: "bad", files: [], fonts: [], shots: [{ ...shot, pictureAssetId: up, from: { projectId: "prj_1", time: 6 } }] }] };
  const file = join(dir, "made.scarlet-kit");
  writeFileSync(file, Buffer.concat(await Readable.from(writeZip([textEntry("kit.json", JSON.stringify(manifest))])).toArray()));
  await bring(there, file);
  const guide = style(there, "bad")!;
  expect(guide.shots).toEqual([shot]);

  // One saved before kits were read this way, or sent straight to the style.
  const { asset } = await saveStyleGuideAsset(ctx, guide.id, "still.jpg", bytes("still"));
  const folder = ctx.paths.styleGuideAssets(guide.id);
  await mkdir(join(folder, "sga_unlisted"));
  const current = ctx.repos.styleGuides.get(guide.id)!;
  const named = [up, "sga_unlisted", asset.id].map((pictureAssetId, i) => ({ ...shot, id: `shot_${i}`, pictureAssetId }));
  const held = updateStyleGuide(ctx, user, current, { shots: named, assets: [...current.assets, { ...asset, id: up }] });
  const removed = vi.spyOn(fs, "rm");
  syncBuiltinESMExports();
  try {
    updateStyleGuide(ctx, user, held, { shots: [] });
    await vi.waitFor(() => expect(existsSync(join(folder, asset.id))).toBe(false));
    expect(removed.mock.calls.map(([path]) => path)).toEqual([join(folder, asset.id)]);
  } finally {
    removed.mockRestore();
    syncBuiltinESMExports();
  }
  expect(existsSync(join(outside, "taxes.txt"))).toBe(true);
  expect(existsSync(join(folder, "sga_unlisted"))).toBe(true);
});

it("finds nothing to do in a kit that is already here, and leaves the maker's own folders out of it", async () => {
  const matt = await furnished(), there = library("sam"), file = await save(matt);
  const zip = await openZip(file);
  expect((await zip.read("kit.json", 1e6)).toString()).not.toContain(dir);
  await zip.close();
  await bring(there, file);
  expect(new Set((await inspect(there, file)).items.map(i => i.status))).toEqual(new Set(["same"]));
  expect(await bring(there, file)).toEqual({ added: 0, updated: 0 });
  // Nor in the library it was made from.
  expect(new Set((await inspect(matt, file)).items.map(i => i.status))).toEqual(new Set(["same"]));
});

it("updates what came with an earlier version in place, and asks only about what the editor changed since", async () => {
  const matt = await furnished(), there = library("sam");
  await bring(there, await save(matt));
  const before = { cuts: skill(there, "cuts")!, neon: style(there, "neon")! };
  updateSkill(there.ctx, user, skill(there, "talking-head")!, { content: text("talking-head", "My own way.") });

  updateSkill(matt.ctx, user, skill(matt, "cuts")!, { content: text("cuts", "Cut tighter.") });
  updateSkill(matt.ctx, user, skill(matt, "talking-head")!, { content: text("talking-head", "Version two.") });
  updateStyleGuide(matt.ctx, user, style(matt, "neon")!, { instructions: "Brighter." });
  const next = await save(matt);
  const plan = await inspect(there, next);
  expect(Object.fromEntries(plan.items.map(i => [i.name, i.status]))).toEqual({ "talking-head": "conflict", cuts: "update", neon: "update", "Film burn": "same", Teal: "same" });
  expect(plan.items.find(i => i.name === "talking-head")).toMatchObject({ mine: expect.stringContaining("My own way."), theirs: expect.stringContaining("Version two.") });

  expect(await bring(there, next)).toEqual({ added: 0, updated: 2 });
  expect(skill(there, "cuts")).toMatchObject({ id: before.cuts.id, version: 2, content: expect.stringContaining("Cut tighter.") });
  expect(skillHistory(there.ctx, before.cuts.id)[0]!.content).toContain("Cut tight.");
  expect(style(there, "neon")).toMatchObject({ id: before.neon.id, instructions: "Brighter." });
  expect(skill(there, "talking-head")!.content).toContain("My own way.");
});

it("keeps both: what came in takes a new name and calls its own", async () => {
  const matt = await furnished(), there = library("sam");
  const mine = createSkill(there.ctx, user, { name: "cuts", content: text("cuts", "Barely cut.") });
  createStyleGuide(there.ctx, user, { name: "neon", instructions: "Mine." });
  const file = await save(matt, { name: "Matt's kit" });
  await bring(there, file, "add");
  expect(skill(there, "cuts")).toEqual(mine);
  expect(skill(there, "cuts-matts-kit")!.content).toBe(text("cuts-matts-kit", "Cut tight.").replace("cuts-matts-kit things", "cuts things"));
  expect(skill(there, "talking-head")!.content).toContain("Run /cuts-matts-kit, then use @neon-matts-kit.");
  // It is known by its new name the next time.
  expect(new Set((await inspect(there, file)).items.map(i => i.status))).toEqual(new Set(["same"]));
  updateSkill(matt.ctx, user, skill(matt, "talking-head")!, { content: text("talking-head", "Now run /cuts.") });
  await bring(there, await save(matt, { name: "Matt's kit" }));
  expect(skill(there, "talking-head")!.content).toContain("Now run /cuts-matts-kit.");
});

it("keeps a dialogue guide's command working under its new name", async () => {
  const matt = library("matt"), there = library("sam");
  createSkill(matt.ctx, user, { name: "dialogue-pass", content: text("dialogue-pass", "Matt's cuts.") });
  createSkill(there.ctx, user, { name: "dialogue-pass", content: text("dialogue-pass", "Sam's cuts.") });
  await bring(there, await save(matt), "add");
  const came = skill(there, "dialogue-pass-matt")!;
  expect(skillOperation(came, there.ctx.repos.skills.select("1=1"))).toBe("first-cut");
});

it("replaces: the kit's takes the name, and the editor's own stays in history or beside it", async () => {
  const matt = await furnished(), there = library("sam");
  const mine = createSkill(there.ctx, user, { name: "cuts", content: text("cuts", "Barely cut.") });
  createStyleGuide(there.ctx, user, { name: "neon", instructions: "Mine.", isDefault: true });
  await importLut(there.ctx, { filename: "teal.cube", text: cube(0.5) });
  const burn = await importTransitionPack(there.ctx, { filename: "b.mov", stream: Readable.from(bytes("other burn")), name: "Film burn" });
  await bring(there, await save(matt), "replace");
  expect(skill(there, "cuts")).toMatchObject({ id: mine.id, version: 2, content: expect.stringContaining("Cut tight.") });
  // The one in its place is the default in its place.
  expect(style(there, "neon")).toMatchObject({ instructions: "Bright.", isDefault: true });
  expect(style(there, "neon-old")!.isDefault).toBe(false);
  expect(style(there, "neon-old")!.instructions).toBe("Mine.");
  // Videos already made with them keep their files.
  expect(listTransitionPacks(there.ctx).map(p => p.name).sort()).toEqual(["Film burn", "Film burn (old)"]);
  expect(readFileSync(getTransitionPack(there.ctx, burn.id)!.file, "utf8")).toBe("other burn");
  expect(listLuts(there.ctx).map(l => l.name).sort()).toEqual(["Teal", "Teal (old)"]);
});

it("brings in both of two that share a name with the editor's own when both are to replace it", async () => {
  const matt = library("matt"), there = library("sam");
  const mine = await lutAndTransition(there, "Teal", "Burn", 0.5);
  await lutAndTransition(matt, "Teal", "Burn");
  await lutAndTransition(matt, "Teal", "Burn", 0.2);
  await bring(there, await save(matt), "replace");
  expect(listed(there)).toEqual([["Teal", "Teal (Matt)", "Teal (old)"], ["Burn", "Burn (Matt)", "Burn (old)"]]);
  const [entry] = await history(there);
  await undo(there, entry!, ...entry!.items.map(i => i.name));
  expect([...listLuts(there.ctx), ...listTransitionPacks(there.ctx)]).toEqual(mine);
});

it.each([["words of its own", "Something new."], ["the words the first one had", "Cut tight."]])("updates the skill an earlier kit brought in, and adds another that has since taken its name with %s", async (_, other) => {
  const matt = library("matt"), there = library("sam");
  const first = createSkill(matt.ctx, user, { name: "cuts", content: text("cuts", "Cut tight.") });
  await bring(there, await save(matt));
  updateSkill(matt.ctx, user, first, { name: "trims", content: text("trims", "Cut tighter.") });
  createSkill(matt.ctx, user, { name: "cuts", content: text("cuts", other) });
  expect(await bring(there, await save(matt), "replace")).toEqual({ added: 1, updated: 1 });
  expect(skill(there, "cuts")!.content).toContain("Cut tighter.");
  expect(skill(there, "cuts-matt")!.content).toContain(other);
});

it("brings in again what was already here when another of the kit's takes the place of its copy", async () => {
  const matt = library("matt"), there = library("sam");
  const cuts = createSkill(matt.ctx, user, { name: "cuts", content: text("cuts", "Cut tight.") });
  const neon = createStyleGuide(matt.ctx, user, { name: "neon", instructions: "Bright." });
  await importLut(matt.ctx, { filename: "teal.cube", text: cube() });
  await bring(there, await save(matt));
  // Matt gives them other names, and makes new ones under the old names.
  updateSkill(matt.ctx, user, cuts, { name: "trims" });
  updateStyleGuide(matt.ctx, user, neon, { name: "glow" });
  createSkill(matt.ctx, user, { name: "cuts", content: text("cuts", "Something new.") });
  createStyleGuide(matt.ctx, user, { name: "neon", instructions: "Dark." });
  await importLut(matt.ctx, { filename: "teal.cube", text: cube(0.5) });
  createSkill(matt.ctx, user, { name: "pass", content: text("pass", "Use /trims, then /cuts, with @glow or @neon.") });
  const file = await save(matt), statuses = async () => (await inspect(there, file)).items.map(i => `${i.name} ${i.status}`).sort();
  const reviewed = await statuses();
  expect(reviewed).toEqual(["Teal conflict", "Teal same", "cuts conflict", "glow same", "neon conflict", "pass new", "trims same"]);

  expect(await bring(there, file, "replace")).toEqual({ added: 3, updated: 3 });
  expect(skill(there, "pass")!.content).toContain("Use /trims, then /cuts, with @glow or @neon.");
  expect(skill(there, "trims")!.content).toContain("Cut tight.");
  expect(skill(there, "cuts")!.content).toContain("Something new.");
  expect([style(there, "glow")!.instructions, style(there, "neon")!.instructions]).toEqual(["Bright.", "Dark."]);
  // A LUT keeps its file under another name, and what uses it finds it there.
  expect(listLuts(there.ctx).map(l => l.name).sort()).toEqual(["Teal", "Teal (old)"]);
  expect(new Set((await inspect(there, file)).items.map(i => i.status))).toEqual(new Set(["same"]));

  const [entry] = await history(there);
  await undo(there, entry!, ...entry!.items.map(i => i.name));
  expect(skill(there, "cuts")!.content).toContain("Cut tight.");
  expect(style(there, "neon")!.instructions).toBe("Bright.");
  expect([skill(there, "trims"), style(there, "glow")]).toEqual([undefined, undefined]);
  expect(await statuses()).toEqual(reviewed);
});

it("makes room in a long name for its ending, so the editor's own and the kit's both stay in the list", async () => {
  const matt = library("matt"), there = library("sam");
  const teal = "Teal".padEnd(118, " Teal"), burn = "Burn".padEnd(118, " Burn");
  const mine = await lutAndTransition(there, teal, burn, 0.5);
  await lutAndTransition(matt, teal, burn);
  await bring(there, await save(matt), "replace");
  expect(listed(there)).toEqual([teal, burn].map(name => [name, `${name.slice(0, 114)} (old)`].sort()));
  await undo(there, (await history(there))[0]!, teal, burn);
  expect([...listLuts(there.ctx), ...listTransitionPacks(there.ctx)]).toEqual(mine);
  // Keeping both puts the kit's name in the ending, which can be 60 characters long.
  const kit = "M".repeat(60);
  await bring(there, await save(matt, { name: kit }), "add");
  expect(listed(there)).toEqual([teal, burn].map(name => [name, `${name.slice(0, 57)} (${kit})`].sort()));
});

it("preselects personal skills and built-ins the editor switched on or off, then adds the skills they call", async () => {
  const matt = library("matt", true);
  const stock = matt.ctx.repos.skills.select("json_extract(json, '$.source') = 'bundled'");
  const example = stock.find(s => !s.enabled)!, plain = stock.find(s => s.enabled)!;
  updateSkill(matt.ctx, user, example, { enabled: true });
  createSkill(matt.ctx, user, { name: "mine", content: text("mine", `Run /${plain.name}.`) });
  const { items } = await request<KitChoices>(matt, "/kits/library");
  expect(items.filter(i => i.selected).map(i => i.name).sort()).toEqual([example.name, "mine"].sort());
  expect(items.find(i => i.name === "mine")!.uses).toEqual([plain.id]);
  // The other editor has the same example, off: the kit turns it on.
  const there = library("sam", true), file = await save(matt);
  const plan = await inspect(there, file);
  expect(plan.items.find(i => i.name === example.name)).toMatchObject({ status: "update", turns: "on" });
  expect(plan.items.find(i => i.name === plain.name)).toMatchObject({ status: "same" });
  await bring(there, file);
  expect(skill(there, example.name)).toMatchObject({ enabled: true, source: "bundled", version: 1 });
  await undo(there, (await history(there))[0]!, example.name);
  expect(skill(there, example.name)).toMatchObject({ enabled: false, source: "bundled", version: 1 });
});

it("exports a workflow with its nested skills and styles even when the other library has no built-ins", async () => {
  const matt = library("matt"), there = library("sam");
  seedSkillList(matt.ctx, [
    { folder: "cuts", content: text("cuts", "Run /levels.") },
    { folder: "levels", content: text("levels", "Balance the voices.") },
    { folder: "titles", content: text("titles", "Use @neon.") },
    { folder: "unrelated", content: text("unrelated", "Make a trailer.") },
  ]);
  const edit = createSkill(matt.ctx, user, { name: "edit", content: text("edit", "Use @neon.", "extends: cuts\n") });
  createStyleGuide(matt.ctx, user, { name: "neon", instructions: "Run /cuts and /titles." });
  const file = await save(matt, { items: [edit.id] });
  expect((await inspect(there, file)).items.map(i => i.name).sort()).toEqual(["cuts", "edit", "levels", "neon", "titles"]);
  expect(await bring(there, file)).toEqual({ added: 5, updated: 0 });
  expect(skill(there, "levels")!.content).toBe(skill(matt, "levels")!.content);
});

it("includes the skill behind a built-in command when it goes by another name", async () => {
  const matt = library("matt", true);
  const edit = createSkill(matt.ctx, user, { name: "edit", content: text("edit", "Run /tighten-pauses-here.") });
  const file = await save(matt, { items: [edit.id] });
  const plan = await inspect(library("sam"), file);
  expect(plan.items.map(i => i.name).sort()).toEqual(["dialogue-pass", "edit"]);
});

it("includes the stock guide a workflow calls when the editor gave it another name, and the call still means that one", async () => {
  const matt = library("matt", true), there = library("sam", true);
  const stock = skill(matt, "motion-graphics")!;
  updateSkill(matt.ctx, user, stock, { name: "my-graphics", content: `${stock.content}\nMy cards stay up for 3 s.\n` });
  const show = createSkill(matt.ctx, user, { name: "my-show", content: text("my-show", "Run /motion-graphics.") });
  const file = await save(matt, { items: [show.id] });
  expect((await inspect(there, file)).items.map(i => i.name).sort()).toEqual(["my-graphics", "my-show"]);
  await bring(there, file);
  expect(skill(there, "my-show")!.content).toContain("Run /my-graphics.");
  expect(skill(there, "my-graphics")!.content).toContain("My cards stay up for 3 s.");
  expect(skill(there, "motion-graphics")!.content).toBe(stock.content);
  for (const app of [matt, there]) expect(new Set((await inspect(app, file)).items.map(i => i.status))).toEqual(new Set(["same"]));
});

it("leaves a workflow's call to a built-in command as it is where the maker gave the stock skill of that name another", async () => {
  const matt = library("matt", true), there = library("sam", true);
  const stock = skill(matt, "dialogue-pass")!;
  updateSkill(matt.ctx, user, stock, { name: "my-pass", content: `${stock.content}\nI like short pauses.\n` });
  const show = createSkill(matt.ctx, user, { name: "my-show", content: text("my-show", "Run /dialogue-pass.") });
  await bring(there, await save(matt, { items: [show.id] }));
  expect(skill(there, "my-pass")!.content).toContain("I like short pauses.");
  expect(skill(there, "my-show")!.content).toContain("Run /dialogue-pass.");
});

it("takes preferences only where asked, and suggests the ones the editor never set", async () => {
  const matt = await furnished(), there = library("sam");
  expect((await request<KitChoices>(matt, "/kits/library")).defaultStyle).toBe(style(matt, "neon")!.id);
  matt.ctx.repos.settings.update({ talkingToYou: "Keep it short.", checkIn: "more", learningChecks: false });
  there.ctx.repos.settings.update({ talkingToYou: "Say times as 1:05." });
  const file = await save(matt, { preferences: ["defaultStyle", "talkingToYou", "checkIn", "learningChecks"] });
  const plan = await inspect(there, file);
  expect(Object.fromEntries(plan.preferences.map(p => [p.key, p.selected]))).toEqual({ defaultStyle: true, talkingToYou: false, checkIn: true, learningChecks: true });
  await bring(there, file, undefined, { defaultStyle: "replace", talkingToYou: "append", checkIn: "replace" });
  expect(there.ctx.settings()).toMatchObject({ talkingToYou: "Say times as 1:05.\nKeep it short.", checkIn: "more", learningChecks: true });
  expect(style(there, "neon")!.isDefault).toBe(true);
});

it("undoing a customized built-in does not opt out of the original arriving in a later release", async () => {
  const matt = library("matt"), there = library("sam");
  const stock = [{ folder: "intro", content: text("intro", "Original.") }];
  seedSkillList(matt.ctx, stock);
  updateSkill(matt.ctx, user, skill(matt, "intro")!, { content: text("intro", "Customized.") });
  await bring(there, await save(matt));
  await undo(there, (await history(there))[0]!, "intro");
  expect(skill(there, "intro")).toBeUndefined();
  seedSkillList(there.ctx, stock);
  expect(skill(there, "intro")?.content).toBe(stock[0]!.content);
});

it("says which fonts and local files an item counts on, and which fonts are missing where it is opened", async () => {
  const matt = library("matt"), there = library("sam");
  createSkill(matt.ctx, user, { name: "intro", content: text("intro", "Open with /Users/matt/Movies/intro.mov.") });
  createStyleGuide(matt.ctx, user, { name: "plain", instructions: "Plain." });
  expect((await request<KitChoices>(matt, "/kits/library")).items.find(i => i.name === "intro")).toMatchObject({ localFiles: true, uses: [] });
  const file = await save(matt), zip = await openZip(file);
  const manifest = JSON.parse((await zip.read("kit.json", 1e6)).toString());
  await zip.close();
  manifest.styles[0].fonts = ["No Such Font 9"];
  writeFileSync(file, Buffer.concat(await Readable.from(writeZip([textEntry("kit.json", JSON.stringify(manifest))])).toArray()));
  expect((await inspect(there, file)).missingFonts).toEqual(["No Such Font 9"]);
});

it("imports exactly what was reviewed", async () => {
  const matt = await furnished(), there = library("sam"), file = await save(matt);
  await expect(request(there, "/kits/import", { path: file, digest: "another" })).rejects.toThrow(/changed/);
  expect(skill(there, "cuts")).toBeUndefined();
  expect(await history(there)).toEqual([]);
});

it("leaves no partial import on disk if saving history fails", async () => {
  const there = library("sam"), { ctx } = there;
  const mine = createSkill(ctx, user, { name: "cuts", content: text("cuts", "Keep mine.") });
  const file = await save(await furnished());
  ctx.db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON kit_imports BEGIN SELECT RAISE(ABORT, 'cannot save history'); END");
  await expect(bring(there, file, "replace")).rejects.toThrow();
  expect(await history(there)).toEqual([]);
  expect(skill(there, "cuts")).toEqual(mine);
  expect(readFileSync(skillDiskPath(ctx, mine), "utf8")).toBe(mine.content);
  expect(existsSync(skillDiskPath(ctx, { ...mine, name: "talking-head" }))).toBe(false);
  expect(style(there, "neon")).toBeUndefined();
  expect(listLuts(ctx)).toEqual([]);
  expect(listTransitionPacks(ctx)).toEqual([]);
});

it("remembers only what changed and lets the editor undo one addition after reopening without the file", async () => {
  const matt = library("matt"), there = library("sam");
  for (const name of ["same", "skip", "intro", "outro"]) createSkill(matt.ctx, user, { name, content: text(name, "From Matt.") });
  const same = createSkill(there.ctx, user, { name: "same", content: text("same", "From Matt.") });
  const skipped = createSkill(there.ctx, user, { name: "skip", content: text("skip", "Mine.") });
  const file = await save(matt);
  await bring(there, file, "skip");
  await bring(there, file, "skip");
  rmSync(file);
  await there.ctx.close();
  open.splice(open.indexOf(there), 1);
  const reopened = library("sam");
  const entries = await history(reopened);
  expect(entries).toHaveLength(1);
  const entry = entries[0]!;
  expect(entry).toMatchObject({ name: "Matt", createdAt: expect.any(String) });
  expect(entry.items.map(i => i.name).sort()).toEqual(["intro", "outro"]);
  expect(item(entry, "intro")).toMatchObject({ kind: "skill", action: "added", state: "available" });
  const { imports } = await undo(reopened, entry, "intro");
  expect(item(imports[0]!, "intro").state).toBe("undone");
  expect(item(imports[0]!, "outro").state).toBe("available");
  expect(await history(reopened)).toEqual(imports);
  expect(skill(reopened, "intro")).toBeUndefined();
  expect(skill(reopened, "outro")).toBeDefined();
  expect(skill(reopened, "same")).toEqual(same);
  expect(skill(reopened, "skip")).toEqual(skipped);
  await expect(undo(reopened, entry, "intro", "outro")).rejects.toThrow();
  expect(skill(reopened, "outro")).toBeDefined();
});

it("rechecks the entire selection at undo time and keeps edits made after opening history", async () => {
  const matt = await furnished(), there = library("sam");
  await bring(there, await save(matt));
  const entry = (await history(there))[0]!;
  expect(item(entry, "talking-head").state).toBe("available");
  updateSkill(there.ctx, user, skill(there, "talking-head")!, { content: text("talking-head", "My new instructions.") });
  await expect(undo(there, entry, "Teal", "talking-head")).rejects.toThrow();
  expect(listLuts(there.ctx)).toHaveLength(1);
  expect(skill(there, "talking-head")!.content).toContain("My new instructions.");
  expect(item((await history(there))[0]!, "talking-head")).toMatchObject({ state: "protected", reason: expect.any(String) });
});

it("lets the editor unwind successive updates to the same skill in reverse order", async () => {
  const matt = library("matt"), there = library("sam");
  const original = createSkill(matt.ctx, user, { name: "intro", content: text("intro", "First.") });
  await bring(there, await save(matt));
  updateSkill(matt.ctx, user, original, { content: text("intro", "Second.") });
  await bring(there, await save(matt));
  const [latest, earlier] = await history(there);
  expect(item(earlier!, "intro").state).toBe("protected");
  const { imports } = await undo(there, latest!, "intro");
  expect(skill(there, "intro")!.content).toBe(original.content);
  expect(item(imports[1]!, "intro").state).toBe("available");
  await undo(there, earlier!, "intro");
  expect(skill(there, "intro")).toBeUndefined();
});

it.each([
  ["in quotes", String.raw`"Cuts the \"ums\" out."`, String.raw`Cuts the \"ums\" out.`, 'Cuts the "ums" out.'],
  ["over several lines", ">-\n  Cuts the ums\n  out.", ">-", "Cuts the ums out."],
])("undoes and updates a skill whose summary, written %s, an earlier version stored wrong", async (_, written, stored, whole) => {
  const words = (body: string) => `---\nname: intro\ndescription: ${written}\n---\n\n${body}\n`;
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  // As that version stored it, which is how its kits carry it.
  const matt = library("matt");
  const original = createSkill(matt.ctx, user, { name: "intro", description: stored, content: words("First.") });
  const first = await save(matt);
  matt.ctx.repos.skills.put({ ...updateSkill(matt.ctx, user, original, { content: words("Second.") }), description: stored });
  const second = await save(matt);
  for (const [name, imported] of [["sam", "before this version"], ["kim", "with it"]] as const) {
    let there = library(name);
    await bring(there, first);
    if (imported === "before this version") {
      const { updatedAt: _saved, ...skillThen } = there.ctx.repos.skills.put({ ...skill(there, "intro")!, description: stored });
      const hash = sha(`${stored}\n${skillThen.content.replace("name: intro\n", "")}`);
      there.ctx.db.prepare("UPDATE kit_imports SET json = json_set(json, '$.items[0].after', ?)").run(sha(stableStringify([skillThen, skillThen.content])));
      there.ctx.db.prepare("UPDATE kit_items SET source_hash = ?, local_hash = ?").run(hash, hash);
    }
    // Opened again, Scarlet reads the summary whole. The editor changed nothing.
    await there.ctx.close();
    open.splice(open.indexOf(there), 1);
    there = library(name);
    const brought = skill(there, "intro")!;
    expect(brought.description).toBe(whole);
    const status = async (kit: string) => (await inspect(there, kit)).items[0]!.status;
    const state = async () => item((await history(there))[0]!, "intro").state;
    expect([imported, await status(first), await status(second), await state()]).toEqual([imported, "same", "update", "available"]);
    // A summary the editor wrote is theirs, and the kit it came from still has nothing new.
    updateSkill(there.ctx, user, brought, { description: "My own words." });
    expect([imported, await status(first), await status(second), await state()]).toEqual([imported, "same", "conflict", "protected"]);
    there.ctx.repos.skills.put(brought);

    await bring(there, second);
    const [latest, earlier] = await history(there);
    await undo(there, latest!, "intro");
    expect(skill(there, "intro")!.content).toBe(words("First."));
    await undo(there, earlier!, "intro");
    expect(skill(there, "intro")).toBeUndefined();
  }
});

it("keeps references intact, including new uses outside the import", async () => {
  const there = library("sam");
  await bring(there, await save(await furnished()));
  const entry = (await history(there))[0]!;
  expect(item(entry, "Film burn").requires).toContain(item(entry, "neon").id);
  await expect(undo(there, entry, "Film burn")).rejects.toThrow();
  expect(listTransitionPacks(there.ctx)).toHaveLength(1);
  createSkill(there.ctx, user, { name: "new", content: text("new", "Run /cuts.") });
  await expect(undo(there, entry, "cuts", "talking-head")).rejects.toThrow();
  expect(item((await history(there))[0]!, "cuts").state).toBe("protected");
  await undo(there, entry, "Film burn", "neon", "talking-head");
  expect(listTransitionPacks(there.ctx)).toEqual([]);
  expect(style(there, "neon")).toBeUndefined();
  expect(skill(there, "cuts")).toBeDefined();
});

it("restores replaced items, including the previous default and the files behind old names", async () => {
  const matt = await furnished(), there = library("sam");
  const mine = createSkill(there.ctx, user, { name: "cuts", content: text("cuts", "Barely cut."), enabled: false });
  const guide = createStyleGuide(there.ctx, user, { name: "neon", instructions: "Mine.", isDefault: true });
  const lut = await importLut(there.ctx, { filename: "teal.cube", text: cube(0.5) });
  const burn = await importTransitionPack(there.ctx, { filename: "b.mov", stream: Readable.from(bytes("my burn")), name: "Film burn" });
  const file = await save(matt);
  await bring(there, file, "replace");
  const entry = (await history(there))[0]!;
  expect(item(entry, "cuts").action).toBe("updated");
  await undo(there, entry, ...entry.items.map(i => i.name));
  expect(skill(there, "cuts")).toMatchObject({ id: mine.id, content: mine.content, enabled: false });
  expect(skillHistory(there.ctx, mine.id).some(v => v.content.includes("Cut tight."))).toBe(true);
  expect(style(there, "neon")).toMatchObject({ id: guide.id, instructions: "Mine.", isDefault: true });
  expect(style(there, "neon-old")).toBeUndefined();
  expect(listLuts(there.ctx)).toEqual([lut]);
  expect(listTransitionPacks(there.ctx)).toEqual([burn]);
  expect(readFileSync(getTransitionPack(there.ctx, burn.id)!.file, "utf8")).toBe("my burn");
  expect((await inspect(there, file)).items.find(i => i.name === "cuts")!.status).toBe("conflict");
});

it("keeps an imported color file used by saved footage", async () => {
  const there = library("sam"), { ctx } = there;
  await bring(there, await save(await furnished()));
  const entry = (await history(there))[0]!;
  const lut = listLuts(ctx)[0]!;
  const project = ctx.repos.projects.insert(createProject("Interview"));
  const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 3 }]);
  timeline.tracks[0]!.effects = [{ type: "lut", params: { file: lut.path }, enabled: true }];
  ctx.repos.versions.insert({ version: "v1", projectId: project.id, parent: null, changeId: null, createdAt: entry.createdAt, timeline });
  ctx.repos.projects.update(project.id, { head: "v1" });
  await expect(undo(there, entry, "Teal")).rejects.toThrow();
  expect(item((await history(there))[0]!, "Teal").state).toBe("protected");
  expect(readFileSync(join(ctx.paths.luts, lut.path), "utf8")).toBe(cube());
});

it("protects both sides of a replacement and files edited outside Scarlet", async () => {
  const there = library("sam"), { ctx } = there;
  createStyleGuide(ctx, user, { name: "neon", instructions: "Original." });
  await bring(there, await save(await furnished()), "replace");
  const entry = (await history(there))[0]!;
  updateStyleGuide(ctx, user, style(there, "neon-old")!, { instructions: "Edited since." });
  writeFileSync(join(ctx.paths.luts, listLuts(ctx)[0]!.path), cube(0.3));
  const current = (await history(there))[0]!;
  expect(item(current, "neon").state).toBe("protected");
  expect(item(current, "Teal").state).toBe("protected");
  await expect(undo(there, entry, "neon", "talking-head")).rejects.toThrow();
  expect(style(there, "neon-old")!.instructions).toBe("Edited since.");
  expect(style(there, "neon")!.instructions).toBe("Bright.");
});

it("keeps the old name of a replaced style when a later skill uses that name", async () => {
  const matt = library("matt"), there = library("sam");
  createStyleGuide(matt.ctx, user, { name: "neon", instructions: "Bright." });
  createStyleGuide(there.ctx, user, { name: "neon", instructions: "Subtle." });
  await bring(there, await save(matt), "replace");
  const entry = (await history(there))[0]!;
  createSkill(there.ctx, user, { name: "intro", content: text("intro", "Use @neon-old.") });
  expect(item((await history(there))[0]!, "neon").state).toBe("protected");
  await expect(undo(there, entry, "neon")).rejects.toThrow();
  expect(style(there, "neon-old")!.instructions).toBe("Subtle.");
});

it("keeps files added under an imported style even when the style itself looks unchanged", async () => {
  const there = library("sam");
  await bring(there, await save(await furnished()));
  const entry = (await history(there))[0]!;
  const path = join(there.ctx.paths.styleGuideDir(style(there, "neon")!.id), "my-notes.txt");
  writeFileSync(path, "Keep these notes.");
  await expect(undo(there, entry, "neon", "talking-head")).rejects.toThrow();
  expect(item((await history(there))[0]!, "neon").state).toBe("protected");
  expect(readFileSync(path, "utf8")).toBe("Keep these notes.");
});

it("doesn't take opening a style for a change to it, though that draws pictures of its graphics into its folder", async () => {
  const matt = library("matt"), there = library("sam");
  await illustrated(matt, "Bright.");
  await illustrated(there, "Mine.");
  await bring(there, await save(matt), "replace");
  const blocked = async () => item((await history(there))[0]!, "neon").reason;
  await look(there, "neon");
  expect(await blocked()).toBeUndefined();
  await look(there, "neon-old");
  expect(await blocked()).toBeUndefined();
  // A file of the editor's own beside those pictures is still theirs to keep.
  const notes = join(there.ctx.paths.styleGuideGraphics(style(there, "neon")!.id), "my-notes.txt");
  writeFileSync(notes, "Keep these notes.");
  expect(await blocked()).toBe("Changed since import.");
  rmSync(notes);
  await undo(there, (await history(there))[0]!, "neon");
  expect(style(there, "neon")!.instructions).toBe("Mine.");
});

it("still undoes imports recorded when the pictures drawn of a style's graphics counted as part of it", async () => {
  const matt = library("matt"), there = library("sam");
  const files = (folder: string): unknown[] => readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap<unknown>(entry => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return files(path).length ? [[entry.name, files(path)]] : [];
    const { ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    return [[entry.name, [ino, size, mtimeNs, ctimeNs].map(String)]];
  });
  /** Put a stamp in the newest record as it was taken then. */
  const recorded = (key: "after" | "displaced", name: string) => {
    const { updatedAt: _, isDefault: __, ...guide } = style(there, name)!;
    const stamp = createHash("sha256").update(stableStringify([guide, files(there.ctx.paths.styleGuideDir(guide.id))])).digest("hex");
    there.ctx.db.prepare(`UPDATE kit_imports SET json = json_set(json, '$.items[0].${key}', ?) WHERE rowid = (SELECT max(rowid) FROM kit_imports)`).run(stamp);
  };
  const update = async (instructions: string) => {
    updateStyleGuide(matt.ctx, user, style(matt, "neon")!, { instructions });
    await bring(there, await save(matt));
  };
  const blocked = async () => item((await history(there))[0]!, "neon").reason;
  const photo = (name: string, picture: string) => {
    const guide = style(there, name)!;
    return join(there.ctx.paths.styleGuideAssets(guide.id), guide.graphics.find(g => g.id === "gfx_photo")!.assetId!, picture);
  };
  /** Open a style as it was opened then: a phone's photo had its picture under the name every other file's has. */
  const lookThen = async (name: string) => {
    await look(there, name);
    renameSync(photo(name, ".thumb-whole.jpg"), photo(name, ".thumb.jpg"));
  };
  /** Draw the page and the photo again under other names, as a later version can. */
  const redraw = (name: string) => {
    const later = Date.now() / 1000 + 60;
    for (const path of [join(there.ctx.paths.styleGuideGraphics(style(there, name)!.id), "gfx_lower-0123456789abcdef.png"), photo(name, ".thumb-whole.jpg")]) {
      writeFileSync(path, "picture");
      utimesSync(path, later, later);
    }
  };

  await illustrated(matt, "Bright.");
  await illustrated(there, "Mine.");
  await lookThen("neon");
  await bring(there, await save(matt), "replace");
  recorded("displaced", "neon-old");
  expect(await blocked()).toBeUndefined();
  redraw("neon-old");
  expect(await blocked()).toBeUndefined();

  // An update in place finds the pictures already drawn. It can be undone after a later one has been.
  await lookThen("neon");
  await update("Brighter.");
  recorded("after", "neon");
  expect(await blocked()).toBeUndefined();
  redraw("neon");
  expect(await blocked()).toBeUndefined();
  await update("Brightest.");
  await undo(there, (await history(there))[0]!, "neon");
  expect(style(there, "neon")!.instructions).toBe("Brighter.");
  await undo(there, (await history(there))[1]!, "neon");
  expect(style(there, "neon")!.instructions).toBe("Bright.");
});

it("keeps a same-size change even when the original modification time is restored", async () => {
  const there = library("sam");
  const original = await importLut(there.ctx, { filename: "teal.cube", text: cube(0.5) });
  const file = join(there.ctx.paths.luts, original.path);
  // Set an exact whole second before import so restoring it loses no timestamp precision.
  const time = 1_700_000_000;
  utimesSync(file, time, time);
  const before = statSync(file, { bigint: true });
  await bring(there, await save(await furnished()), "replace");
  const entry = (await history(there))[0]!;
  const edited = cube(0.6);
  writeFileSync(file, edited);
  utimesSync(file, time, time);
  expect(statSync(file, { bigint: true })).toMatchObject({ size: before.size, ino: before.ino, mtimeNs: before.mtimeNs });
  await expect(undo(there, entry, "Teal")).rejects.toThrow();
  expect(item((await history(there))[0]!, "Teal").state).toBe("protected");
  expect(readFileSync(file, "utf8")).toBe(edited);
});

it("restores changed style files on undo and recognises the update if imported again", async () => {
  const matt = await furnished(), there = library("sam");
  await bring(there, await save(matt));
  const original = style(there, "neon")!, source = style(matt, "neon")!;
  const asset = (await findStyleGuideAsset(matt.ctx, source.id, source.assets[0]!.id))!;
  writeFileSync(asset.path, "next");
  updateStyleGuide(matt.ctx, user, source, { instructions: "New instructions." });
  const next = await save(matt);
  await bring(there, next);
  const file = (await findStyleGuideAsset(there.ctx, original.id, original.assets[0]!.id))!.path;
  expect(readFileSync(file, "utf8")).toBe("next");
  const [latest, earlier] = await history(there);
  expect(item(earlier!, "neon").state).toBe("protected");
  await undo(there, latest!, "neon");
  expect(style(there, "neon")).toMatchObject({ id: original.id, instructions: "Bright." });
  expect(readFileSync(file, "utf8")).toBe("font");
  expect((await inspect(there, next)).items.find(i => i.name === "neon")!.status).toBe("update");
  expect(item((await history(there))[1]!, "neon").state).toBe("available");
  await undo(there, earlier!, "neon", "talking-head");
  expect(style(there, "neon")).toBeUndefined();
});

it("undoes selected preferences without overwriting later changes or removing the imported style", async () => {
  const matt = await furnished(), there = library("sam");
  createStyleGuide(there.ctx, user, { name: "mine", isDefault: true });
  matt.ctx.repos.settings.update({ talkingToYou: "Keep it short.", learningChecks: false });
  there.ctx.repos.settings.update({ talkingToYou: "My words." });
  const file = await save(matt, { preferences: ["talkingToYou", "learningChecks", "defaultStyle"] });
  await bring(there, file, undefined, { talkingToYou: "append", learningChecks: "replace", defaultStyle: "replace" });
  const entry = (await history(there))[0]!;
  expect(item(entry, "talkingToYou")).toMatchObject({ kind: "preference", action: "updated" });
  there.ctx.repos.settings.update({ learningChecks: true });
  await undo(there, entry, "talkingToYou", "defaultStyle");
  expect(there.ctx.settings()).toMatchObject({ talkingToYou: "My words.", learningChecks: true });
  expect(style(there, "mine")!.isDefault).toBe(true);
  expect(style(there, "neon")!.isDefault).toBe(false);
  expect(item((await history(there))[0]!, "learningChecks").state).toBe("protected");
});

it("protects an earlier preference until later imports are undone, even when the value matches again", async () => {
  const matt = library("matt"), there = library("sam");
  there.ctx.repos.settings.update({ talkingToYou: "A" });
  for (const value of ["B", "C", "B"]) {
    matt.ctx.repos.settings.update({ talkingToYou: value });
    const file = await save(matt, { preferences: ["talkingToYou"] });
    await bring(there, file, undefined, { talkingToYou: "replace" });
  }
  const [last, middle, first] = await history(there);
  expect(item(first!, "talkingToYou").state).toBe("protected");
  await expect(undo(there, first!, "talkingToYou")).rejects.toThrow();
  expect(there.ctx.settings().talkingToYou).toBe("B");
  await undo(there, last!, "talkingToYou");
  expect(there.ctx.settings().talkingToYou).toBe("C");
  expect(item((await history(there))[2]!, "talkingToYou").state).toBe("protected");
  await undo(there, middle!, "talkingToYou");
  expect(there.ctx.settings().talkingToYou).toBe("B");
  expect(item((await history(there))[2]!, "talkingToYou").state).toBe("available");
  await undo(there, first!, "talkingToYou");
  expect(there.ctx.settings().talkingToYou).toBe("A");
});

it("refuses a kit made to write outside its folder, and one from a newer Scarlet", async () => {
  const there = library("sam");
  const kit = async (manifest: unknown, ...more: ReturnType<typeof textEntry>[]) => {
    const file = join(dir, "made.scarlet-kit");
    writeFileSync(file, Buffer.concat(await Readable.from(writeZip([textEntry("kit.json", JSON.stringify(manifest)), ...more])).toArray()));
    return file;
  };
  const base = { format: 1, name: "Bad", createdAt: "", skills: [], styles: [], transitions: [], luts: [], settings: {} };
  const out = textEntry("styles/sg_x/assets/sga_1/../../../../../escaped.txt", "x");
  const guide = { id: "sg_x", name: "bad", assets: [{ id: "sga_1", name: "../../../../../escaped.txt", size: 1 }], fonts: [],
    files: [{ name: "assets/sga_1/../../../../../escaped.txt", size: out.size, sha256: out.sha256 }] };
  await expect(inspect(there, await kit({ ...base, styles: [guide as unknown as StyleGuideRecord] }, out))).rejects.toThrow();
  expect(existsSync(join(dir, "escaped.txt"))).toBe(false);
  await expect(inspect(there, await kit({ ...base, format: 2 }))).rejects.toThrow(/newer version of Scarlet/);
  await mkdir(join(dir, "folder"));
  await expect(inspect(there, join(dir, "folder"))).rejects.toThrow(/not found/);
});

it("ignores retired settings in older kits and protects them in earlier import history", async () => {
  const there = library("sam");
  // Existing settings rows that saved cutsAsItGoes load cleanly and drop the retired key.
  there.ctx.db.prepare("INSERT OR REPLACE INTO settings (id, json) VALUES (1, ?)").run(JSON.stringify({ cutsAsItGoes: false, checkIn: "more" }));
  expect(there.ctx.settings()).toMatchObject({ checkIn: "more" });
  expect("cutsAsItGoes" in there.ctx.settings()).toBe(false);
  // Older kit files carrying cutsAsItGoes still inspect cleanly without offering the retired preference.
  const legacyKit = join(dir, "legacy.scarlet-kit");
  const manifest = { format: 1, name: "Legacy", createdAt: "", skills: [], styles: [], transitions: [], luts: [], settings: { cutsAsItGoes: false, checkIn: "less" } };
  writeFileSync(legacyKit, Buffer.concat(await Readable.from(writeZip([textEntry("kit.json", JSON.stringify(manifest))])).toArray()));
  const plan = await inspect(there, legacyKit);
  expect(plan.preferences.map(p => p.key)).toEqual(["checkIn"]);
  // Earlier import receipts mentioning a retired preference stay readable and protected in history.
  const receipt = {
    id: "imp_legacy", name: "Legacy", createdAt: new Date().toISOString(),
    items: [{ id: "chg_legacy", kind: "preference", name: "cutsAsItGoes", action: "updated", local: "cutsAsItGoes", previousSetting: true, after: "old" }],
  };
  there.ctx.db.prepare("INSERT INTO kit_imports (id, json) VALUES (?, ?)").run(receipt.id, JSON.stringify(receipt));
  const [entry] = await history(there);
  expect(item(entry!, "cutsAsItGoes")).toMatchObject({ state: "protected", reason: "No longer a setting." });
});
