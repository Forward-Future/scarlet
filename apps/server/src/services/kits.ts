/**
 * Editing kits: one file with what another editor needs to edit the same way. A kit is made from the library, reviewed
 * item by item where it is opened, and brought in as the editor chose. An item is known again by its maker's id, so a
 * later version of the kit updates what nobody changed since and asks only about the rest.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { removeTemporary, renameWithRetry, resolveFontFile, resolveWebFontFile } from "@scarlet/render";
import {
  BUILT_IN_COMMANDS, calledSkill, commandGuides, earlierSummaries, type ImportKitRequest, KitManifest, KitPreference, kitReferences, portableShots, renameReferences, ServerSettings, skillRuns, skillSummary, slugifyStyleGuideName,
  StyleGuideRecord,
  TALKING_TO_YOU_MAX, taskModelChoice, withNeeded,
  type ImportKitResult, type KitAction, type KitChoices, type KitFile, type KitKind, type KitPlan, type KitPlanItem, type KitSettings, type User,
} from "@scarlet/shared";
import { newId, stableStringify } from "@scarlet/timeline";
import type { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { inside } from "../devices/files.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { fileEntry, openZip, textEntry, type OpenZip, type ZipEntry } from "../zip.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { assertDiskSpace } from "./diskSpace.js";
import { keepSkillMirror, startKitImport, withImportFiles } from "./kitHistory.js";
import { deleteLut, importLut, listLuts, MAX_LUT_BYTES, readLuts, writeLuts } from "./luts.js";
import { checkRewrite } from "./skillChecks.js";
import { exampleSkill } from "./skillSeed.js";
import { createSkill, outOfBoxSkill, updateSkill } from "./skills.js";
import { eachText, localText, portableText } from "./styleFolder.js";
import { findDuplicateStyleGuide, listStyleGuides, styleGuideAssetPaths, updateStyleGuide } from "./styleGuides.js";
import { deleteTransitionPack, importTransitionPack, listTransitionPacks, MAX_TRANSITION_PACK_BYTES, readTransitionPacks, writeTransitionPacks } from "./transitions.js";

const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const portable = (ctx: Ctx) => portableText(ctx.paths.styleGuidesLibrary);

// ---------------------------------------------------------------------------
// What makes two items the same
// ---------------------------------------------------------------------------

type SkillWords = { description: string; content: string };
/** A skill's words, whatever it is called here. Its summary counts whole, however an earlier version stored it. */
const skillHash = (skill: SkillWords, summary = skillSummary(skill)) =>
  sha(`${summary}\n${skill.content.replace(/\r\n/g, "\n").replace(/^(---\n(?:(?!---\n).*\n)*?)name:.*\n/, "$1")}`);

/** The same as an earlier version can have noted it when it brought the skill in. */
const earlierSkillHashes = (skill: SkillWords) => earlierSummaries(skill).map(summary => skillHash(skill, summary));

/** The still of a shot the maker kept, which stays with them as their preview footage does. */
const isShotPicture = (style: StyleGuideRecord, assetId: string) => !!style.shots?.some(s => s.pictureAssetId === assetId);

/** What a style sets and the files it uses, wherever it is kept. `files` and `packs` name those by their contents. */
function styleHash(ctx: Ctx, style: StyleGuideRecord, files: ReadonlyMap<string, string>, packs: ReadonlyMap<string, string>) {
  const { description, instructions, captionStyle, transitions, graphics, sounds, colorLook } = style, shots = portableShots(style.shots);
  return sha(stableStringify(eachText({
    description, instructions, captionStyle, graphics, sounds, colorLook, ...(shots.length && { shots }),
    transitions: transitions.map(t => t.packId ? { ...t, packId: packs.get(t.packId) ?? t.packId } : t),
    assets: style.assets.filter(a => !isShotPicture(style, a.id)).map(a => [a.id, a.name, files.get(`assets/${a.id}/${a.name}`)]),
  }, text => portable(ctx)(text).replaceAll(style.id, "{style}"))));
}

const contents = async (file: string) => (await fileEntry("", file)).sha256;
async function packHashes(ctx: Ctx) {
  const hashes = new Map<string, string>();
  for (const pack of listTransitionPacks(ctx)) hashes.set(pack.id, `${await contents(join(ctx.paths.transitions, pack.path))} ${pack.mode}`);
  return hashes;
}
async function localStyleHash(ctx: Ctx, style: StyleGuideRecord, packs: ReadonlyMap<string, string>) {
  const files = new Map<string, string>();
  for (const asset of styleGuideAssetPaths(ctx, style)) {
    const found = await contents(asset.path).catch(() => undefined);
    if (found) files.set(`assets/${asset.id}/${asset.name}`, found);
  }
  return styleHash(ctx, style, files, packs);
}

/** Fonts on this computer that a style's captions, graphics and shots use and its own files don't hold. */
function fontsNeeded(ctx: Ctx, style: StyleGuideRecord): string[] {
  const named = [style.captionStyle?.fontFamily ?? "", ...[...style.graphics, ...(style.shots ?? []).flatMap(s => s.designs ?? [])].flatMap(g =>
    [...(g.html ?? "").matchAll(/font-family\s*:\s*["']?([^;,}"'<]+)/gi)].map(match => match[1]!.trim()))];
  const own = { fontDirs: [ctx.paths.styleGuideAssets(style.id)] };
  return [...new Set(named)].filter(font => font && !/[\\/]/.test(font) && !resolveWebFontFile(font, own) && resolveFontFile(font)?.exact);
}
/** Fonts that come with the OS are already installed on matching computers, so saving a kit doesn't mention them. Opening one checks them all. */
const comesWithSystem = (font: string) => {
  const file = resolveFontFile(font)?.file;
  return !!file && (file.startsWith("/System/") || file.startsWith("/usr/share/fonts/"));
};

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

type SettingKey = Exclude<KitPreference, "defaultStyle">;
const SETTINGS = KitPreference.options.filter((key): key is SettingKey => key !== "defaultStyle");
const untouched = (key: SettingKey, value: unknown) => stableStringify(value) === stableStringify(ServerSettings.shape[key].parse(undefined));

/** A setting in words, for the editor to compare. */
function said(key: SettingKey, settings: KitSettings): string {
  if (key === "taskModels") return (settings.taskModels ?? []).map(type => {
    const choice = taskModelChoice(type);
    if (!choice) return `${type.name}: same as chat`;
    const tuning = [choice.effort, choice.serviceTier].filter(Boolean).join(", ");
    return `${type.name}: ${choice.model ?? choice.agent}${tuning ? ` (${tuning})` : ""}`;
  }).join(", ") || "None";
  const value = settings[key];
  if (typeof value === "boolean") return value ? "On" : "Off";
  return key === "checkIn" ? `${String(value)[0]!.toUpperCase()}${String(value).slice(1)}` : String(value ?? "");
}

// ---------------------------------------------------------------------------
// Making a kit
// ---------------------------------------------------------------------------

/** Everything in the library that can go in a kit, with the editor's own chosen. */
export function kitChoices(ctx: Ctx): KitChoices {
  const skills = ctx.repos.skills.select("1=1", [], "name ASC");
  const styles = listStyleGuides(ctx);
  const defaultStyle = styles.find(s => s.isDefault)?.id;
  // Unchanged built-ins start unchecked, but a workflow that calls one always carries its copy.
  const uses = (text: string) => {
    const named = kitReferences(text);
    const called = new Set(named.skills);
    // As when editing, a built-in command without an enabled namesake brings the skills that guide it.
    for (const { name } of BUILT_IN_COMMANDS) {
      if (!named.skills.includes(name) || skills.some(s => s.name === name && s.enabled)) continue;
      for (const guide of commandGuides(name, skills)) called.add(guide.name);
    }
    // A stock skill the editor gave another name is what its first name still means.
    for (const name of named.skills) called.add(calledSkill(name, skills)?.name ?? name);
    return [...skills.filter(s => called.has(s.name)), ...styles.filter(s => named.styles.includes(s.name.toLowerCase()))].map(item => item.id);
  };
  return {
    items: [
      ...skills.map(s => {
        const enabledByDefault = !exampleSkill(s.content);
        return { id: s.id, kind: "skill" as const, name: s.name, description: s.description, selected: outOfBoxSkill(s) ? s.enabled !== enabledByDefault : s.enabled,
          uses: uses(s.content).filter(id => id !== s.id), ...(/(?:\/Users\/|\/home\/|\/Volumes\/|\b[A-Z]:\\)\S/.test(s.content) && { localFiles: true }) };
      }),
      ...styles.map(s => {
        const fonts = fontsNeeded(ctx, s).filter(font => !comesWithSystem(font));
        return { id: s.id, kind: "style" as const, name: s.name, description: s.description, selected: true,
          uses: [...uses(s.instructions).filter(id => id !== s.id), ...s.transitions.flatMap(t => t.packId ?? [])], ...(fonts.length && { fonts }) };
      }),
      ...listTransitionPacks(ctx).map(p => ({ id: p.id, kind: "transition" as const, name: p.name, selected: true, uses: [] })),
      ...listLuts(ctx).map(l => ({ id: l.id, kind: "lut" as const, name: l.name, selected: true, uses: [] })),
    ],
    defaultStyle,
    preferences: [
      ...(defaultStyle ? [{ key: "defaultStyle" as const, selected: true }] : []),
      ...SETTINGS.map(key => ({ key, selected: !untouched(key, ctx.settings()[key]) })),
    ],
  };
}

/** The files of a kit with the chosen items and what they use, its list of them first. */
export async function makeKit(ctx: Ctx, opts: { name: string; items: string[]; preferences: KitPreference[] }): Promise<ZipEntry[]> {
  const chosen = withNeeded(kitChoices(ctx).items, opts.items);
  const files: ZipEntry[] = [];
  const add = (folder: string, name: string, entry: ZipEntry): KitFile => {
    files.push({ ...entry, name: folder + name });
    return { name, size: entry.size, sha256: entry.sha256 };
  };
  const styles: z.input<typeof KitManifest>["styles"] = [];
  for (const guide of listStyleGuides(ctx).filter(s => chosen.has(s.id))) {
    const folder = `styles/${guide.id}/`, own: KitFile[] = [], assets: StyleGuideRecord["assets"] = [];
    for (const { path, ...asset } of styleGuideAssetPaths(ctx, guide)) {
      if (isShotPicture(guide, asset.id)) continue;
      // A file that is gone here is as gone there.
      const entry = await fileEntry("", path).catch(() => undefined);
      if (!entry) continue;
      own.push(add(folder, `assets/${asset.id}/${asset.name}`, entry));
      assets.push(guide.assets.find(a => a.id === asset.id)!);
    }
    const preview = ctx.paths.styleGuidePreview(guide.id);
    if (guide.preview) for (const name of ["preview.png", ...(await readdir(join(preview, "linked")).catch(() => [])).filter(n => !n.startsWith(".")).map(n => `linked/${n}`)]) {
      const entry = await fileEntry("", join(preview, name)).catch(() => undefined);
      if (entry) own.push(add(folder, `preview/${name}`, entry));
    }
    const page = guide.preview && await readFile(join(preview, "index.html"), "utf8").catch(() => undefined);
    if (page) own.push(add(folder, "preview/index.html", textEntry("", portable(ctx)(page))));
    // The footage behind a preview is from the maker's own projects.
    const { previewBackdrop: _, ...record } = guide;
    styles.push({ ...eachText({ ...record, ...(guide.shots && { shots: portableShots(guide.shots) }) }, portable(ctx)), assets, isDefault: false, files: own, fonts: fontsNeeded(ctx, guide) });
  }
  const transitions = [], luts = [];
  for (const pack of listTransitionPacks(ctx).filter(p => chosen.has(p.id))) {
    transitions.push({ ...pack, file: add("transitions/", pack.path, await fileEntry("", join(ctx.paths.transitions, pack.path))) });
  }
  for (const lut of listLuts(ctx).filter(l => chosen.has(l.id))) {
    luts.push({ ...lut, file: add("luts/", lut.path, await fileEntry("", join(ctx.paths.luts, lut.path))) });
  }
  const settings = ctx.settings();
  const manifest = KitManifest.parse({
    format: 1, name: opts.name, createdAt: now(), styles, transitions, luts,
    skills: ctx.repos.skills.select("1=1", [], "name ASC").filter(s => chosen.has(s.id)),
    settings: Object.fromEntries(SETTINGS.filter(key => opts.preferences.includes(key)).map(key => [key, settings[key]])),
    defaultStyle: opts.preferences.includes("defaultStyle") ? styles.find(s => ctx.repos.styleGuides.get(s.id)?.isDefault)?.id : undefined,
  });
  ctx.log(`[storage] kit made: ${manifest.skills.length} skills, ${styles.length} styles, ${transitions.length} transitions, ${luts.length} LUTs`);
  return [textEntry("kit.json", JSON.stringify(manifest)), ...files];
}

// ---------------------------------------------------------------------------
// Reading one
// ---------------------------------------------------------------------------

interface Kit { zip: OpenZip; root: string; manifest: KitManifest; digest: string }

async function withKit<T>(path: string, use: (kit: Kit) => Promise<T>): Promise<T> {
  const info = isAbsolute(path) ? await stat(path).catch(() => null) : null;
  if (!info?.isFile()) throw notFound("file");
  const zip = await openZip(path);
  try {
    // A kit unpacked and zipped again has its files in a folder.
    const list = zip.names.filter(name => /^(?:[^/]+\/)?kit\.json$/.test(name) && !name.startsWith("__MACOSX")).sort((a, b) => a.length - b.length)[0];
    const unreadable = () => badRequest("not_a_kit", "That file isn’t a kit Scarlet can read.");
    if (!list) throw unreadable();
    const text = (await zip.read(list, MAX_MANIFEST_BYTES)).toString("utf8");
    let raw: { format?: unknown } | undefined;
    try { raw = JSON.parse(text); } catch { throw unreadable(); }
    if (typeof raw?.format === "number" && raw.format > 1) throw badRequest("newer_kit", "This kit was made with a newer version of Scarlet. Update Scarlet to open it.");
    const parsed = KitManifest.safeParse(raw);
    if (!parsed.success) throw unreadable();
    for (const style of parsed.data.styles) {
      const held = new Set(style.files.map(file => file.name));
      // Its files are written by these names, and what reads the style later joins them into paths.
      if (style.assets.some(a => !/^[a-zA-Z0-9_-]+$/.test(a.id) || basename(a.name) !== a.name || /^\.|[\\/:]/.test(a.name) || !held.has(`assets/${a.id}/${a.name}`)) ||
        style.files.some(f => !/^(?:assets\/[a-zA-Z0-9_-]+|preview(?:\/linked)?)\/[^./\\:][^/\\:]*$/.test(f.name))) throw unreadable();
      // A kit never carries a shot's still or the video it came from, so one that names either is read without them.
      if (style.shots) style.shots = portableShots(style.shots);
    }
    return await use({ zip, root: list.slice(0, -"kit.json".length), manifest: parsed.data, digest: sha(text) });
  } finally {
    await zip.close();
  }
}

/** One of the kit's files, as it was when the kit was made. */
async function* kitFile(kit: Kit, folder: string, file: KitFile): AsyncGenerator<Buffer> {
  const hash = createHash("sha256");
  for await (const chunk of await kit.zip.stream(kit.root + folder + file.name, file.size) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    yield chunk;
  }
  if (hash.digest("hex") !== file.sha256) throw badRequest("damaged_kit", "That kit is damaged. Ask for it again.");
}

// ---------------------------------------------------------------------------
// What it would change here
// ---------------------------------------------------------------------------

interface Local { id: string; name: string; hash: string }
interface Planned { id: string; kind: KitKind; name: string; hash: string; status: KitPlanItem["status"]; local?: Local; turns?: "on" | "off" }

/** A style in words, to read beside another version of it. */
const styleText = (s: StyleGuideRecord) => [
  s.description, s.instructions,
  s.shots?.length && `Shots: ${s.shots.map(shot => shot.when ? `${shot.name} (${shot.when})` : shot.name).join(", ")}`,
  ...([["Transitions", s.transitions], ["Graphics", s.graphics], ["Sounds", s.sounds]] as const).flatMap(([title, list]) =>
    list.length ? [`${title}: ${list.map(item => item.usageRule ? `${item.name} (${item.usageRule})` : item.name).join(", ")}`] : []),
  s.captionStyle && `Captions: ${Object.entries(s.captionStyle).map(([key, value]) => `${key} ${String(value).split(/[\\/]/).at(-1)}`).join(", ")}`,
  s.colorLook && `Color look: ${s.colorLook.name || "custom"}`,
].filter(Boolean).join("\n");

async function planKit(ctx: Ctx, { manifest }: Kit, existingPacks?: Map<string, string>): Promise<Planned[]> {
  const packs = existingPacks ?? await packHashes(ctx);
  const theirPacks = new Map(manifest.transitions.map(p => [p.id, `${p.file.sha256} ${p.mode}`]));
  const links = new Map((ctx.db.prepare("SELECT * FROM kit_items").all() as Array<{ source_id: string; local_id: string; source_hash: string; local_hash: string }>).map(l => [l.source_id, l]));
  const planned: Planned[] = [];
  const plan = async <L extends { id: string; name: string }>(kind: KitKind, theirs: Array<{ id: string; name: string; hash: string; earlier?: string[] }>, mine: L[], hash: (item: L) => string | Promise<string>,
    { byContents = false, earlier = (_: L): string[] => [] } = {}) => {
    for (const { earlier: noted = [], ...item } of theirs) {
      const link = links.get(item.id);
      const linked = link && mine.find(m => m.id === link.local_id);
      // LUTs and transitions are the same file under any name.
      let found = linked ?? mine.find(m => m.id === item.id);
      if (!found && byContents) for (const m of mine) if (await hash(m) === item.hash) { found = m; break; }
      found ??= mine.find(m => m.name.toLowerCase() === item.name.toLowerCase());
      const local = found && { id: found.id, name: found.name, hash: await hash(found) };
      const status = !local ? "new"
        : local.hash === item.hash || (linked && [item.hash, ...noted].includes(link.source_hash)) ? "same"
        : linked && [local.hash, ...earlier(linked)].includes(link.local_hash) ? "update" : "conflict";
      planned.push({ ...item, kind, status, local });
    }
  };
  await plan("skill", manifest.skills.map(s => ({ id: s.id, name: s.name, hash: skillHash(s), earlier: earlierSkillHashes(s) })), ctx.repos.skills.select("1=1"), s => skillHash(s), { earlier: earlierSkillHashes });
  await plan("style", manifest.styles.map(s => ({ id: s.id, name: s.name, hash: styleHash(ctx, s, new Map(s.files.map(f => [f.name, f.sha256])), theirPacks) })),
    listStyleGuides(ctx), style => localStyleHash(ctx, style, packs));
  await plan("transition", manifest.transitions.map(p => ({ id: p.id, name: p.name, hash: theirPacks.get(p.id)! })), listTransitionPacks(ctx), p => packs.get(p.id)!, { byContents: true });
  const luts = new Map<string, string>();
  for (const lut of listLuts(ctx)) luts.set(lut.id, await contents(join(ctx.paths.luts, lut.path)));
  await plan("lut", manifest.luts.map(l => ({ id: l.id, name: l.name, hash: l.file.sha256 })), listLuts(ctx), l => luts.get(l.id)!, { byContents: true });
  // The same skill, on for one editor and off for the other. Once it came in, on or off is theirs.
  for (const item of planned) {
    if (item.kind !== "skill" || item.status !== "same" || links.has(item.id)) continue;
    const enabled = manifest.skills.find(s => s.id === item.id)!.enabled;
    if (ctx.repos.skills.get(item.local!.id)!.enabled !== enabled) Object.assign(item, { status: "update", turns: enabled ? "on" : "off" });
  }
  return planned;
}

export function inspectKit(ctx: Ctx, path: string): Promise<KitPlan> {
  return withKit(path, async kit => {
    const { manifest } = kit, settings = ctx.settings();
    const plan = await planKit(ctx, kit);
    const items = plan.map(({ id, kind, name, status, local, turns }): KitPlanItem => {
      const item = { id, kind, name, status, ...(turns && { turns }) };
      if (kind === "skill") {
        const theirs = manifest.skills.find(s => s.id === id)!, mine = local && ctx.repos.skills.get(local.id)!;
        return { ...item, description: skillSummary(theirs), ...(mine && outOfBoxSkill(mine) && { stock: true }),
          ...(mine && !turns && status !== "same" && { mine: mine.content, theirs: theirs.content }) };
      }
      if (kind !== "style") return item;
      const theirs = manifest.styles.find(s => s.id === id)!;
      return { ...item, description: theirs.description, ...(local && status !== "same" && { mine: styleText(ctx.repos.styleGuides.get(local.id)!), theirs: styleText(theirs) }) };
    });
    const preferences: KitPlan["preferences"] = SETTINGS.filter(key => manifest.settings[key] !== undefined && stableStringify(manifest.settings[key]) !== stableStringify(settings[key]))
      .map(key => ({ key, mine: said(key, settings), theirs: said(key, manifest.settings), selected: untouched(key, settings[key]) }));
    const style = manifest.styles.find(s => s.id === manifest.defaultStyle), mine = listStyleGuides(ctx).find(s => s.isDefault);
    if (style && (!mine || mine.id !== plan.find(i => i.id === style.id)!.local?.id)) {
      preferences.unshift({ key: "defaultStyle", mine: mine ? `@${mine.name}` : "", theirs: `@${style.name}`, selected: !mine });
    }
    const fonts = new Set(manifest.styles.flatMap(s => s.fonts));
    return { name: manifest.name, digest: kit.digest, items, preferences, missingFonts: [...fonts].filter(font => !resolveFontFile(font)?.exact) };
  });
}

// ---------------------------------------------------------------------------
// Bringing it in
// ---------------------------------------------------------------------------

/** A skill's text under another name. One that was a command's guide by its name says so in its header instead. */
function renamedSkill(content: string, from: string, to: string): string {
  if (from === to) return content;
  const runs = BUILT_IN_COMMANDS.some(c => c.name === from) && !skillRuns({ content }).length ? `runs: ${from}\n` : "";
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!header) return `---\nname: ${to}\n${runs}---\n\n${content}`;
  const rest = header[1]!.replace(/^name:.*(?:\r?\n|$)/m, "");
  return `---\nname: ${to}\n${runs}${rest}\n---${content.slice(header[0].length)}`;
}

export function importKit(ctx: Ctx, user: User, body: z.output<typeof ImportKitRequest>, signal: AbortSignal): Promise<ImportKitResult> {
  return withKit(body.path, async kit => {
    const { manifest } = kit, settings = ctx.settings();
    if (kit.digest !== body.digest) throw conflict("kit_changed", "That kit changed since you opened it. Open it again.");
    const history = startKitImport(ctx, manifest.name);
    const words = body.preferences.talkingToYou === "append" && settings.talkingToYou.trim()
      ? `${settings.talkingToYou.trim()}\n${manifest.settings.talkingToYou ?? ""}` : manifest.settings.talkingToYou;
    if ((words?.length ?? 0) > TALKING_TO_YOU_MAX) throw badRequest("too_long", `Talking to you can be up to ${TALKING_TO_YOU_MAX} characters. Keep yours or replace it.`);
    const bytes = [...manifest.styles.flatMap(s => s.files), ...[...manifest.transitions, ...manifest.luts].map(item => item.file)].reduce((sum, file) => sum + file.size, 0);
    if (bytes) await assertDiskSpace(ctx.paths.root, bytes + 32 * 1024 * 1024, "bring in this kit", ctx.options.env);

    // What each item will be called here, so what uses it can be told.
    const packs = await packHashes(ctx);
    const plan = await planKit(ctx, kit, packs);
    if (new Set(plan.map(item => item.id)).size !== plan.length) throw badRequest("invalid_kit", "The file contains duplicate items.");
    const taken: Record<KitKind, Set<string>> = {
      skill: new Set(ctx.repos.skills.select("1=1").map(s => s.name)), style: new Set(listStyleGuides(ctx).map(s => s.name.toLowerCase())),
      transition: new Set(listTransitionPacks(ctx).map(p => p.name.toLowerCase())), lut: new Set(listLuts(ctx).map(l => l.name.toLowerCase())),
    };
    const free = (kind: KitKind, name: string, mark: string) => {
      const slug = kind === "skill" || kind === "style";
      const tag = slug ? `-${slugifyStyleGuideName(mark.replace(/['’]/g, "")) || "kit"}` : ` (${mark})`;
      // The lists of LUTs and transitions drop one whose name is over 120 characters, so a long name makes room for its ending.
      const ending = (end: string) => (slug ? name : name.slice(0, 120 - end.length).trimEnd()) + end;
      let next = taken[kind].has(name.toLowerCase()) ? ending(tag) : name;
      for (let n = 2; taken[kind].has(next.toLowerCase()); n++) next = ending(slug ? `${tag}-${n}` : `${tag} ${n}`);
      taken[kind].add(next.toLowerCase());
      return next;
    };
    const items = plan.map(item => {
      const action: KitAction = item.status === "same" ? "skip" : body.choices[item.id] ?? ({ new: "add", update: "replace", conflict: "skip" } as const)[item.status];
      // With nothing of the editor's to replace, it is added.
      return { ...item, action: action === "replace" && !item.local ? "add" as const : action, to: item.local?.name ?? item.name };
    });
    // Two of the kit's can match one of the editor's, and only one can take its place: one that updates it, or else the first. The other is added beside it.
    const replaced = new Set<string>();
    for (const status of ["update", "conflict"]) for (const item of items) {
      if (item.action !== "replace" || item.status !== status) continue;
      if (replaced.has(item.local!.id)) item.action = "add";
      else replaced.add(item.local!.id);
    }
    // Skills and styles are called by name, so one that was here already comes in again when another takes the place of its copy.
    for (const item of items) {
      if (item.status === "same" && (item.kind === "skill" || item.kind === "style") && replaced.has(item.local!.id)) Object.assign(item, { status: "new", action: "add", local: undefined });
    }
    // A name nobody has is kept before one is made up.
    for (const item of [...items].sort((a, b) => Number(!!a.local) - Number(!!b.local))) if (item.action === "add") item.to = free(item.kind, item.name, manifest.name);
    const renamed = { skills: new Map<string, string>(), styles: new Map<string, string>() };
    for (const item of items) if (item.to !== item.name && (item.kind === "skill" || item.kind === "style")) renamed[`${item.kind}s`].set(item.name.toLowerCase(), item.to);
    // The maker's own copy of a stock skill, under another name, is what their workflows mean by its first name (`calledSkill`).
    // Here that name can be another skill's, so they call it by its own.
    for (const { id, action, local, to } of items) {
      const { bundledName, enabled } = manifest.skills.find(s => s.id === id) ?? {};
      if (!bundledName || !enabled || (!local && action === "skip")) continue;
      if (!manifest.skills.some(s => s.name === bundledName) && !BUILT_IN_COMMANDS.some(c => c.name === bundledName)) renamed.skills.set(bundledName, to);
    }
    const of = (kind: KitKind) => items.filter(item => item.kind === kind);
    const becomes = new Map(items.flatMap(item => item.local ? [[item.id, item.local.id]] : []));
    /** Make way for the kit's: the editor's own stays, under another name, so nothing made with it changes. */
    const old = (item: { kind: KitKind; to: string }) => free(item.kind, item.to, "old");

    const rewrites = new Map<string, Awaited<ReturnType<typeof checkRewrite>>>();
    for (const item of of("skill").filter(i => i.action === "replace" && !i.turns)) {
      const skill = ctx.repos.skills.get(item.local!.id);
      if (!skill) throw conflict("skill_changed", "Open the kit again. A skill changed during import.");
      const source = manifest.skills.find(s => s.id === item.id)!;
      const content = renamedSkill(renameReferences(source.content, renamed), source.name, item.to);
      rewrites.set(item.id, await checkRewrite(ctx, { skill, content }));
    }
    const stage = join(ctx.paths.tmp, `kit-${randomUUID()}`);
    const cleanup: Array<() => Promise<void>> = [];
    try {
      for (const item of of("transition").filter(i => i.action !== "skip")) {
        const pack = manifest.transitions.find(p => p.id === item.id)!;
        if (pack.file.size > MAX_TRANSITION_PACK_BYTES) throw badRequest("kit_file_too_large", `“${pack.name}” is too large.`);
        const added = await importTransitionPack(ctx, { filename: pack.fileName, stream: kitFile(kit, "transitions/", pack.file), name: item.to, mode: pack.mode }, signal);
        cleanup.push(() => deleteTransitionPack(ctx, added.id));
        packs.set(added.id, `${pack.file.sha256} ${pack.mode}`);
        becomes.set(item.id, added.id);
      }
      for (const item of of("lut").filter(i => i.action !== "skip")) {
        const lut = manifest.luts.find(l => l.id === item.id)!;
        if (lut.file.size > MAX_LUT_BYTES) throw badRequest("kit_file_too_large", `“${lut.name}” is too large.`);
        const chunks: Buffer[] = [];
        for await (const chunk of kitFile(kit, "luts/", lut.file)) chunks.push(chunk);
        const added = await importLut(ctx, { filename: lut.fileName, text: Buffer.concat(chunks).toString("utf8"), name: item.to, separate: true });
        cleanup.push(() => deleteLut(ctx, added.id));
        becomes.set(item.id, added.id);
      }

      const styles: Array<{ item: (typeof items)[number]; record: StyleGuideRecord; inPlace: boolean }> = [];
      for (const item of of("style").filter(i => i.action !== "skip")) {
        const { files, fonts: _, ...source } = manifest.styles.find(s => s.id === item.id)!;
        // Only an untouched one from an earlier version is written over.
        const inPlace = item.status === "update" && item.action === "replace";
        const id = inPlace ? item.local!.id : newId("sg");
        // A kit from an earlier version can still name its files by the maker's path.
        const here = (text: string) => localText(ctx.paths.styleGuidesLibrary)(portable(ctx)(text).replaceAll(source.id, id));
        const folder = join(stage, id);
        for (const file of files) {
          const target = inside(folder, file.name);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          const part = join(folder, `.${randomUUID()}`);
          try {
            await pipeline(kitFile(kit, `styles/${source.id}/`, file), async function* (chunks: AsyncIterable<Buffer>) {
              if (file.name !== "preview/index.html") return yield* chunks;
              let page = "";
              for await (const chunk of chunks) page += chunk.toString("latin1");
              yield Buffer.from(here(Buffer.from(page, "latin1").toString("utf8")));
            }, createWriteStream(part, { flags: "wx", mode: 0o600 }), { signal });
            await renameWithRetry(part, target, signal);
          } finally {
            await removeTemporary(part);
          }
        }
        const record = eachText(source, here);
        styles.push({ item, inPlace, record: StyleGuideRecord.parse({
          ...record, id, name: item.to, isDefault: false, source: "kit", previewBackdrop: undefined, updatedAt: now(), createdAt: now(),
          description: renameReferences(record.description, renamed), instructions: renameReferences(record.instructions, renamed),
          transitions: record.transitions.map(t => t.packId ? { ...t, packId: becomes.get(t.packId) ?? t.packId } : t),
        }) });
        becomes.set(item.id, id);
      }
      signal.throwIfAborted();
      return withImportFiles(ctx, files => {
        // The import may have spent time reading large files. Never attribute an intervening change
        // to this import, or replace something the editor changed while the file was being read.
        history.check(items.filter(i => i.action === "replace").map(i => ({ kind: i.kind, id: i.local!.id })), Object.keys(body.preferences));
        for (const item of items.filter(i => i.action === "replace" && becomes.get(i.id) !== i.local!.id)) {
          const id = item.local!.id;
          if (item.kind === "transition") {
            const previous = readTransitionPacks(ctx);
            writeTransitionPacks(ctx, entries => entries.map(p => p.id === id ? { ...p, name: old(item) } : p));
            files.revert(() => writeTransitionPacks(ctx, () => previous));
          }
          if (item.kind === "lut") {
            const previous = readLuts(ctx);
            writeLuts(ctx, entries => entries.map(l => l.id === id ? { ...l, name: old(item) } : l));
            files.revert(() => writeLuts(ctx, () => previous));
          }
        }
        for (const { item, record, inPlace } of styles) {
          const source = manifest.styles.find(s => s.id === item.id)!;
          history.install(files, join(stage, record.id), record.id, source.files.map(f => f.name));
          const current = item.local && ctx.repos.styleGuides.get(item.local.id);
          if (item.action === "replace" && !inPlace && current) updateStyleGuide(ctx, null, current, { name: old(item) });
          if (findDuplicateStyleGuide(ctx, record.name, record.id)) throw conflict("style_guide_exists", `A style named "@${record.name}" already exists. Open the kit again.`);
          const saved = ctx.repos.styleGuides.put(inPlace && current
            ? { ...record, isDefault: current.isDefault, previewBackdrop: current.previewBackdrop, createdAt: current.createdAt, source: current.source } : record);
          ctx.bus.publish({ type: "style_guide.updated", styleGuide: saved });
          if (current?.isDefault && !inPlace && item.action === "replace") updateStyleGuide(ctx, null, saved, { isDefault: true });
        }
        for (const item of of("skill").filter(i => i.action !== "skip")) {
          const { name, enabled, favorite, bundledName, ...source } = manifest.skills.find(s => s.id === item.id)!;
          const current = item.action === "replace" ? ctx.repos.skills.get(item.local!.id) : null;
          keepSkillMirror(ctx, files, item.to, current);
          if (current && item.turns) {
            updateSkill(ctx, user, current, { enabled });
            continue;
          }
          const text = { description: renameReferences(skillSummary(source), renamed), content: renamedSkill(renameReferences(source.content, renamed), name, item.to) };
          if (current) rewrites.get(item.id)!(current, text.content);
          const saved = current ? updateSkill(ctx, user, current, { ...text, enabled: item.status === "update" ? current.enabled : enabled })
            : createSkill(ctx, user, { name: item.to, ...text, enabled, favorite }, { source: "kit" });
          // A customized stock guide is still read when its work comes up, not into every request.
          if (bundledName && !saved.bundledName) ctx.repos.skills.put({ ...saved, bundledName });
          becomes.set(item.id, saved.id);
        }
        const patch: KitSettings = Object.fromEntries(SETTINGS.filter(key => body.preferences[key] && manifest.settings[key] !== undefined).map(key => [key, manifest.settings[key]]));
        if (patch.talkingToYou !== undefined) patch.talkingToYou = words;
        if (Object.keys(patch).length) ctx.repos.settings.update(patch);
        const style = body.preferences.defaultStyle && manifest.defaultStyle && ctx.repos.styleGuides.get(becomes.get(manifest.defaultStyle) ?? "");
        if (style) updateStyleGuide(ctx, null, style, { isDefault: true });

        // Record matches in the same transaction as the import. The files have just been verified
        // against their manifest hashes, so there is no need to read them all again.
        const link = ctx.db.prepare("INSERT OR REPLACE INTO kit_items (source_id, local_id, source_hash, local_hash) VALUES (?, ?, ?, ?)");
        for (const item of items) {
          const id = becomes.get(item.id);
          if (!id || (item.action === "skip" && item.status !== "same")) continue;
          const skill = item.kind === "skill" ? ctx.repos.skills.get(id) : undefined, guide = item.kind === "style" ? ctx.repos.styleGuides.get(id) : undefined;
          if (id === item.id || (skill && outOfBoxSkill(skill))) continue;
          const hash = item.status === "same" ? item.local!.hash : skill ? skillHash(skill) : guide
            ? styleHash(ctx, guide, new Map(manifest.styles.find(s => s.id === item.id)!.files.map(f => [f.name, f.sha256])), packs)
            : packs.get(id) ?? item.hash;
          if (item.status !== "same" || hash === item.hash) link.run(item.id, id, item.hash, hash);
        }
        const result = history.record(items.filter(i => i.action !== "skip").map(i => ({
          kind: i.kind, source: i.id, local: becomes.get(i.id)!, replaced: i.action === "replace" ? i.local?.id : undefined,
        })));
        logActivity(ctx, { projectId: null, actor: actorFor(user), type: "kit.imported", summary: `${user.name} imported ${quote(manifest.name)}` });
        ctx.log(`[storage] imported: ${result.added} added, ${result.updated} updated`);
        return result;
      });
    } catch (error) {
      for (const remove of cleanup) await remove().catch(() => undefined);
      throw error;
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
