import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { skillOperation, type ImportKitRequest, type ImportKitResult, type KitAction, type KitChoices, type KitPlan, type StyleGuideRecord } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { openZip, textEntry, writeZip } from "../zip.js";
import { importLut, listLuts } from "./luts.js";
import { createSkill, skillHistory, updateSkill } from "./skills.js";
import { createStyleGuide, findStyleGuideAsset, saveStyleGuideAsset, updateStyleGuide } from "./styleGuides.js";
import { getTransitionPack, importTransitionPack, listTransitionPacks } from "./transitions.js";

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
  const res = await app.app.request(`/api${path}`, {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" },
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

it("chooses the editor's own skills and leaves out the ones every library has, unless they were switched on", async () => {
  const matt = library("matt", true);
  const stock = matt.ctx.repos.skills.select("json_extract(json, '$.source') = 'bundled'");
  const example = stock.find(s => !s.enabled)!, plain = stock.find(s => s.enabled)!;
  updateSkill(matt.ctx, user, example, { enabled: true });
  createSkill(matt.ctx, user, { name: "mine", content: text("mine", `Run /${plain.name}.`) });
  const { items } = await request<KitChoices>(matt, "/kits/library");
  expect(items.filter(i => i.selected).map(i => i.name).sort()).toEqual([example.name, "mine"].sort());
  expect(items.find(i => i.name === "mine")!.uses).toEqual([]);
  // The other editor has the same example, off: the kit turns it on.
  const there = library("sam", true), file = await save(matt);
  expect((await inspect(there, file)).items.find(i => i.name === example.name)).toMatchObject({ status: "update", turns: "on" });
  await bring(there, file);
  expect(skill(there, example.name)).toMatchObject({ enabled: true, source: "bundled", version: 1 });
});

it("takes preferences only where asked, and suggests the ones the editor never set", async () => {
  const matt = await furnished(), there = library("sam");
  matt.ctx.repos.settings.update({ talkingToYou: "Keep it short.", checkIn: "more", learningChecks: false });
  there.ctx.repos.settings.update({ talkingToYou: "Say times as 1:05." });
  const file = await save(matt, { preferences: ["defaultStyle", "talkingToYou", "checkIn", "learningChecks", "cutsAsItGoes"] });
  const plan = await inspect(there, file);
  expect(Object.fromEntries(plan.preferences.map(p => [p.key, p.selected]))).toEqual({ defaultStyle: true, talkingToYou: false, checkIn: true, learningChecks: true });
  await bring(there, file, undefined, { defaultStyle: "replace", talkingToYou: "append", checkIn: "replace" });
  expect(there.ctx.settings()).toMatchObject({ talkingToYou: "Say times as 1:05.\nKeep it short.", checkIn: "more", learningChecks: true });
  expect(style(there, "neon")!.isDefault).toBe(true);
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
