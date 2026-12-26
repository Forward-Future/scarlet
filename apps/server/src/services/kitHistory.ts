/** An import changes the ordinary library. Keep the previous values here, and expose only names and
 * what can still be undone. Recheck the whole selection under the write lock before touching anything. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { renameWithRetrySync } from "@scarlet/render";
import {
  earlierSummaries, KitPreference, kitReferences, type KitImport, type KitImportItem, type KitKind, type SavedLut,
  type Skill, type StyleGuideRecord, type TransitionPack, type User,
} from "@scarlet/shared";
import { stableStringify } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { inside } from "../devices/files.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { atomicWriteFileSync } from "../util.js";
import { listLuts, readLuts, writeLuts } from "./luts.js";
import { checkPinnedText } from "./skillChecks.js";
import { deleteSkill, skillDiskPath, updateSkill } from "./skills.js";
import { deleteStyleGuide, listStyleGuides, updateStyleGuide } from "./styleGuides.js";
import { listTransitionPacks, readTransitionPacks, writeTransitionPacks } from "./transitions.js";

type Entry = Skill | StyleGuideRecord | TransitionPack | SavedLut;
type Link = { source_id: string; local_id: string; source_hash: string; local_hash: string };
type Change = Pick<KitImportItem, "id" | "kind" | "name" | "action"> & {
  local: string;
  after: string;
  undone?: boolean;
  before?: Entry;
  previousSetting?: unknown;
  previousLink?: Link;
  source?: string;
  displaced?: string;
  previousStamp?: string;
  files?: { name: string; saved?: string }[];
};
type Receipt = Omit<KitImport, "items"> & { items: Change[] };
const digest = (value: unknown) => createHash("sha256").update(stableStringify(value)).digest("hex");
const backup = (ctx: Ctx, id: string) => inside(ctx.paths.root, `import-history/${id}`);
const changed = (message: string) => conflict("import_changed", message);
const byId = <T extends Entry>(items: T[]) => new Map(items.map(item => [item.id, item]));

function library(ctx: Ctx) {
  const styles = listStyleGuides(ctx);
  const settings = ctx.settings();
  const preferences = Object.fromEntries(KitPreference.options.map(key => [key,
    key === "defaultStyle" ? styles.find(s => s.isDefault)?.id ?? null : settings[key]]));
  return {
    skill: byId(ctx.repos.skills.select("1=1")), style: byId(styles),
    transition: byId(listTransitionPacks(ctx)), lut: byId(listLuts(ctx)), preferences,
  };
}
type Library = ReturnType<typeof library>;

function skillStamp({ updatedAt: _, ...skill }: Skill, mirror: string | false) {
  return digest([skill, mirror]);
}
/** A skill's stamp, and those an earlier version can have taken of it, which stored some summaries wrong. */
const skillStamps = (skill: Skill, mirror: string | false) =>
  [skill.description, ...earlierSummaries(skill)].map(description => skillStamp({ ...skill, description }, mirror));
function mirrorOf(ctx: Ctx, skill: Skill) {
  const path = skillDiskPath(ctx, skill);
  return existsSync(path) && readFileSync(path, "utf8");
}

// Check every file in a style, including files added outside Scarlet. A renamed copy is checked too.
// File identity and change time catch replacements even when the size and modification time are preserved.
function fileStamp(path: string) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && [String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)];
}
/** Opening a style draws pictures of its graphics into its folder. They change nothing the editor made. */
const DRAWN = /^(assets\/[^/]+\/\.thumb(-whole)?\.jpg|graphics\/(\.stage-|[^/]+-[0-9a-f]{16}\.png))/;
function styleFiles(folder: string, asOf: number, within = ""): unknown[] {
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw changed("A style folder changed.");
  return readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap<unknown>(entry => {
    const path = join(folder, entry.name), name = within + entry.name;
    if (DRAWN.test(name) && (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > asOf) return [];
    if (entry.isFile()) return [[entry.name, fileStamp(path)]];
    if (!entry.isDirectory()) throw changed("A style file changed.");
    const children = styleFiles(path, asOf, `${name}/`);
    return children.length ? [[entry.name, children]] : [];
  });
}
/** Earlier versions counted the pictures that were there when they recorded an import. `asOf`, that moment, takes a style's stamp the same way. */
function stamp(ctx: Ctx, kind: KitKind, entry: Entry, asOf = 0) {
  if (kind === "style") {
    // Changing the default is its own choice, independent of the style's contents.
    const { updatedAt: _, isDefault: __, ...style } = entry as StyleGuideRecord;
    return digest([style, styleFiles(ctx.paths.styleGuideDir(entry.id), asOf)]);
  }
  if (kind === "skill") return skillStamp(entry as Skill, mirrorOf(ctx, entry as Skill));
  return digest([entry, fileStamp(join(kind === "lut" ? ctx.paths.luts : ctx.paths.transitions, (entry as SavedLut).path))]);
}

/** A rename can be reversed without copying large assets. Unwind file changes if SQLite rolls back. */
export function withImportFiles<T>(ctx: Ctx, work: (files: ImportFiles) => T): T {
  const revert: Array<() => void> = [];
  const files: ImportFiles = {
    revert: undo => revert.push(undo),
    move(from, to) {
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      renameWithRetrySync(from, to);
      revert.push(() => renameWithRetrySync(to, from));
    },
  };
  try {
    return ctx.db.transaction(() => work(files), "immediate")();
  } catch (error) {
    for (const undo of revert.reverse()) {
      try { undo(); } catch (e) { ctx.log(`[storage] Couldn't restore an import file: ${String(e)}`); }
    }
    throw error;
  }
}
type ImportFiles = { revert(undo: () => void): void; move(from: string, to: string): void };

/** Skill writes mirror the text to disk as well as storing a version in SQLite. Restore both on failure. */
export function keepSkillMirror(ctx: Ctx, files: ImportFiles, name: string, current?: Skill | null) {
  const path = skillDiskPath(ctx, current ?? { scope: "team", name });
  const before = existsSync(path) ? readFileSync(path) : undefined;
  if (before && before.toString("utf8") !== current?.content) throw changed(`The file for “${name}” has changes to keep.`);
  files.revert(() => {
    if (before) atomicWriteFileSync(path, before, path + "." + randomUUID(), { flag: "wx", mode: 0o600 });
    else rmSync(path, { force: true });
  });
}

export function startKitImport(ctx: Ctx, name: string) {
  const id = randomUUID();
  const previous = library(ctx);
  const copies = new Map<string, NonNullable<Change["files"]>>();
  const previousStamps = new Map<string, string>();
  const links = new Map((ctx.db.prepare("SELECT * FROM kit_items").all() as Link[]).map(l => [l.source_id, l]));
  return {
    check(replacing: { kind: KitKind; id: string }[], preferences: string[]) {
      const live = library(ctx);
      if (new Set(replacing.map(i => i.id)).size !== replacing.length ||
          replacing.some(i => stableStringify(live[i.kind].get(i.id)) !== stableStringify(previous[i.kind].get(i.id))) ||
          preferences.some(k => digest(live.preferences[k]) !== digest(previous.preferences[k]))) {
        throw changed("Your library changed. Review the import again.");
      }
      previous.preferences = live.preferences;
    },
    /** Put checked files in place only when committing. Keep anything overwritten for undo. */
    install(files: ImportFiles, stage: string, style: string, names: string[]) {
      const original = previous.style.get(style);
      if (original) {
        const before = stamp(ctx, "style", original);
        // Undoing this import finds the one before it by this stamp. If that was recorded with the pictures counted, it is noted again without them.
        const last = receipts(ctx).find(r => r.items.some(i => !i.undone && (i.local === style || i.before?.id === style)));
        if (last) noteRestored(ctx, [last], style, [stamp(ctx, "style", original, Date.parse(last.createdAt))], before);
        previousStamps.set(style, before);
      }
      copies.set(style, names.map(name => {
        const target = inside(ctx.paths.styleGuideDir(style), name);
        const copy = inside(backup(ctx, id), `${style}/${name}`);
        if (existsSync(target)) files.move(target, copy);
        const saved = existsSync(copy) ? digest(fileStamp(copy)) : undefined;
        files.move(inside(stage, name), target);
        return { name, saved };
      }));
    },
    record(imported: { kind: KitKind; source: string; local: string; replaced?: string }[]) {
      const current = library(ctx);
      const items: Change[] = [];
      for (const { kind, source, local, replaced } of imported) {
        const entry = current[kind].get(local)!;
        const before = previous[kind].get(replaced ?? local);
        const displaced = before && before.id !== local ? current[kind].get(before.id) : undefined;
        const files = copies.get(local);
        items.push({
          id: randomUUID(), kind, name: entry.name, action: before ? "updated" : "added", local,
          before, after: stamp(ctx, kind, entry), files, source, previousLink: links.get(source),
          displaced: displaced && stamp(ctx, kind, displaced), previousStamp: previousStamps.get(local),
        });
      }
      for (const key of KitPreference.options) {
        const previousSetting = previous.preferences[key], after = digest(current.preferences[key]);
        if (after === digest(previousSetting)) continue;
        items.push({ id: randomUUID(), kind: "preference", name: key, action: "updated", local: key, previousSetting, after });
      }
      if (items.length) {
        const receipt: Receipt = { id, name, createdAt: now(), items };
        ctx.db.prepare("INSERT INTO kit_imports (id, json) VALUES (?, ?)").run(id, JSON.stringify(receipt));
      }
      const added = items.filter(i => i.action === "added").length;
      return { added, updated: items.length - added };
    },
  };
}

function receipts(ctx: Ctx): Receipt[] {
  return (ctx.db.prepare("SELECT json FROM kit_imports ORDER BY rowid DESC").all() as { json: string }[]).map(r => JSON.parse(r.json));
}
function save(ctx: Ctx, receipt: Receipt) {
  ctx.db.prepare("UPDATE kit_imports SET json = ? WHERE id = ?").run(JSON.stringify(receipt), receipt.id);
}

// Check saved footage in one pass across all imports, including earlier versions a project can return to.
// Only ids of files we might remove are needed. Stream rows so long projects need no extra copies in memory.
function projectFiles(ctx: Ctx, history: Receipt[], lib: Library) {
  const ids = new Set(history.flatMap(r => r.items.flatMap(i => {
    if (i.undone || i.kind === "skill" || i.kind === "preference" || !lib[i.kind].has(i.local)) return [];
    return [i.local];
  })));
  const used = new Set<string>();
  if (!ids.size) return used;
  // The ids here were allocated by Scarlet, never pasted from an import.
  const match = new RegExp([...ids].map(id => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  for (const row of ctx.db.prepare(`SELECT json FROM timeline_versions UNION ALL SELECT json FROM changes
      UNION ALL SELECT json FROM media UNION ALL SELECT settings FROM projects
      UNION ALL SELECT style_guide FROM projects WHERE style_guide IS NOT NULL
      UNION ALL SELECT settings FROM cut_branches WHERE settings IS NOT NULL`).iterate()) {
    for (const id of (row as { json: string | null }).json?.match(match) ?? []) used.add(id);
    if (used.size === ids.size) break;
  }
  return used;
}

function protectedReason(ctx: Ctx, receipt: Receipt, item: Change, lib: Library, used: Set<string>) {
  const { kind, local, before } = item;
  const edited = "Changed since import.";
  if (kind === "preference") {
    if (!(local in lib.preferences)) return "No longer a setting.";
    if (digest(lib.preferences[local]) !== item.after) return edited;
    if (local === "defaultStyle" && item.previousSetting && !lib.style.has(String(item.previousSetting))) return "The previous default style is gone.";
    return;
  }
  const current = lib[kind].get(local);
  if (!current) return "Already removed.";
  const same = (entry: Entry, recorded?: string) => stamp(ctx, kind, entry) === recorded || (kind === "skill"
    ? skillStamps(entry as Skill, mirrorOf(ctx, entry as Skill)).some(then => then === recorded)
    : stamp(ctx, kind, entry, Date.parse(receipt.createdAt)) === recorded);
  try {
    if (!same(current, item.after)) return edited;
    if (before && before.id !== local) {
      const old = lib[kind].get(before.id);
      if (!old || !same(old, item.displaced)) return "The previous copy changed or was removed.";
    }
    if (item.files?.some(f => f.saved && f.saved !== digest(fileStamp(inside(backup(ctx, receipt.id), `${local}/${f.name}`)) ?? null))) {
      return "An earlier file changed or is missing.";
    }
  } catch {
    return "The original files couldn’t be checked.";
  }
  if (used.has(local)) return "Used in a saved project.";
  if (kind === "skill" || kind === "style") {
    const task = kind === "skill" ? "skill_edit" : "style_guide_edit";
    const key = kind === "skill" ? "$.context.skillId" : "$.context.styleGuideId";
    if (ctx.db.prepare(`SELECT 1 FROM tasks WHERE kind = ? AND json_extract(json, ?) = ?
      AND (created_at > ? OR state IN ('queued','claimed','running','waiting_for_user')) LIMIT 1`)
      .get(task, key, local, receipt.createdAt)) return "There’s editing work to keep.";
  }
}

function reviewContext(ctx: Ctx, history: Receipt[], selected = history) {
  const lib = library(ctx);
  // Values can come back around. If three imports turn a preference on, off and on again,
  // only the last one may be undone, even though the first would also match the current setting.
  const latest = new Map<string, string>();
  for (const receipt of history) {
    for (const item of receipt.items) {
      if (item.undone) continue;
      if (!latest.has(item.local)) latest.set(item.local, receipt.id);
      if (item.before && !latest.has(item.before.id)) latest.set(item.before.id, receipt.id);
    }
  }
  const references = [
    ...[...lib.skill.values()].map(s => ({ ...s, refs: kitReferences(s.content), data: s.content })),
    ...[...lib.style.values()].map(s => ({ ...s, refs: kitReferences(s.instructions), data: JSON.stringify(s) })),
  ];
  return { lib, latest, references, used: projectFiles(ctx, selected, lib) };
}

function review(ctx: Ctx, receipt: Receipt, { lib, latest, references, used }: ReturnType<typeof reviewContext>): KitImport {
  const items = receipt.items.map((item): KitImportItem => {
    const { id, name, kind, action } = item;
    if (item.undone) return { id, name, kind, action, state: "undone" };
    const reason = latest.get(item.local) !== receipt.id ? "Changed by a later import." : protectedReason(ctx, receipt, item, lib, used);
    return { id, name, kind, action, state: reason ? "protected" : "available", ...(reason && { reason }) };
  });
  const byLocal = new Map(receipt.items.map((c, i) => [c.local, items[i]!]));
  const dependencies = new Map<KitImportItem, KitImportItem[]>();
  for (const change of receipt.items) {
    const item = byLocal.get(change.local)!;
    // An in-place update leaves the original id and name available.
    if (item.state !== "available" || change.kind === "preference" || change.before?.id === change.local) continue;
    const need = (id: string, reason: string) => {
      const other = byLocal.get(id);
      if (!other || other.state === "undone") {
        item.state = "protected";
        item.reason = reason;
      } else {
        const list = dependencies.get(item) ?? [];
        list.push(other);
        dependencies.set(item, list);
      }
    };
    if (change.kind === "style" && lib.preferences.defaultStyle === change.local) need("defaultStyle", "This is your default style.");
    // A replacement gave the original style a new name. Don't take that name away from
    // a skill or style that has since begun using it.
    const oldName = change.kind === "style" && change.before ? lib.style.get(change.before.id)?.name.toLowerCase() : undefined;
    for (const ref of references) {
      if (ref.id === change.local) continue;
      const named = !change.before && (change.kind === "skill" ? ref.refs.skills.includes(change.name.toLowerCase())
        : change.kind === "style" && ref.refs.styles.includes(change.name.toLowerCase()));
      if (named || (oldName && ref.refs.styles.includes(oldName)) || ref.data.includes(change.local)) need(ref.id, `Used by “${ref.name}”.`);
    }
  }
  // Follow dependencies to a fixed point, including mutually referring skills.
  let again = true;
  while (again) {
    again = false;
    for (const [item, needed] of dependencies) {
      if (item.state !== "available") continue;
      const blocked = needed.find(i => i.state === "protected");
      if (blocked) {
        item.state = "protected";
        item.reason = blocked.name === "defaultStyle" ? "This is your default style." : `Used by “${blocked.name}”.`;
        again = true;
      }
    }
  }
  for (const [item, needed] of dependencies) if (item.state === "available") item.requires = needed.map(i => i.id);
  return { id: receipt.id, name: receipt.name, createdAt: receipt.createdAt, items };
}

export function kitHistory(ctx: Ctx): KitImport[] {
  const history = receipts(ctx);
  if (!history.length) return [];
  const context = reviewContext(ctx, history);
  return history.map(r => review(ctx, r, context));
}

function restoreDefault(ctx: Ctx, previous: unknown) {
  const style = previous ? ctx.repos.styleGuides.get(String(previous)) : listStyleGuides(ctx).find(s => s.isDefault);
  if (style) updateStyleGuide(ctx, null, style, { isDefault: !!previous });
}

// Restoring an exact earlier import creates a new skill version or changes the timestamps of
// files moved back into place. Recognize that restore without blessing edits to any other version.
function noteRestored(ctx: Ctx, history: Receipt[], id: string, before: string[], restored: string) {
  for (const receipt of history) {
    let touched = false;
    for (const item of receipt.items) {
      if (item.undone) continue;
      if (item.local === id && before.includes(item.after)) { item.after = restored; touched = true; }
      if (item.before?.id === id && item.displaced && before.includes(item.displaced)) { item.displaced = restored; touched = true; }
    }
    if (touched) save(ctx, receipt);
  }
}

function restoreSkill(ctx: Ctx, user: User, files: ImportFiles, current: Skill, previous: Skill | undefined, history: Receipt[]) {
  keepSkillMirror(ctx, files, current.name, current);
  // Removing an imported copy does not opt out of a built-in skill it was based on.
  if (!previous) return deleteSkill(ctx, { ...current, bundledName: undefined }, user);
  // Undo is itself a new version. Restore the stock marker too, if the import customized a built-in skill.
  checkPinnedText(ctx, current, previous.content);
  const restored = updateSkill(ctx, user, current, previous);
  const saved = ctx.repos.skills.put({ ...restored, source: previous.source, bundledName: previous.bundledName });
  ctx.bus.publish({ type: "skill.updated", skill: saved });
  noteRestored(ctx, history, saved.id, skillStamps(previous, previous.content), stamp(ctx, "skill", saved));
}

function restoreStyle(ctx: Ctx, user: User, files: ImportFiles, receipt: Receipt, item: Change, history: Receipt[]) {
  const current = ctx.repos.styleGuides.get(item.local)!;
  const before = item.before as StyleGuideRecord | undefined;
  if (before?.id !== current.id) {
    deleteStyleGuide(ctx, current, user);
    if (before) updateStyleGuide(ctx, null, ctx.repos.styleGuides.get(before.id)!, { name: before.name });
    return;
  }
  const trash = join(ctx.paths.tmp, randomUUID());
  for (const file of item.files ?? []) {
    const target = inside(ctx.paths.styleGuideDir(current.id), file.name);
    files.move(target, inside(trash, file.name));
    if (file.saved) files.move(inside(backup(ctx, receipt.id), `${current.id}/${file.name}`), target);
  }
  ctx.db.afterCommit(() => { void rm(trash, { recursive: true, force: true }).catch(() => undefined); });
  const styleGuide = ctx.repos.styleGuides.put({ ...before, isDefault: current.isDefault, updatedAt: now() });
  ctx.bus.publish({ type: "style_guide.updated", styleGuide });
  if (item.previousStamp) noteRestored(ctx, history, current.id, [item.previousStamp], stamp(ctx, "style", styleGuide));
}

function restoreFile<T extends SavedLut | TransitionPack>(
  ctx: Ctx, files: ImportFiles, item: Change, folder: string, current: T[],
  write: (ctx: Ctx, change: (entries: T[]) => T[]) => void,
) {
  const entry = current.find(i => i.id === item.local)!;
  write(ctx, entries => entries.filter(i => i.id !== entry.id).map(i => i.id === item.before?.id ? { ...i, name: item.before.name } : i));
  files.revert(() => write(ctx, () => current));
  ctx.db.afterCommit(() => { void rm(join(folder, entry.path), { force: true }).catch(() => undefined); });
}

export function undoKitImport(ctx: Ctx, user: User, id: string, selected: string[]) {
  withImportFiles(ctx, files => {
    const history = receipts(ctx);
    const receipt = history.find(r => r.id === id);
    if (!receipt) throw notFound("Import");
    const context = reviewContext(ctx, history, [receipt]);
    const available = review(ctx, receipt, context);
    const wanted = new Set(selected);
    for (const key of wanted) {
      const item = available.items.find(i => i.id === key);
      if (!item) throw badRequest("unknown_item", "That change isn’t part of this import.");
      if (item.state !== "available") throw changed(item.reason ?? "This change has already been undone.");
      const missing = item.requires?.find(other => !wanted.has(other));
      if (missing) throw changed(`Also select “${available.items.find(i => i.id === missing)!.name}” to undo this change.`);
    }
    const changes = receipt.items.filter(i => wanted.has(i.id));
    // Restore the default before removing a style that became the default.
    for (const item of changes.filter(i => i.kind === "preference")) {
      if (item.name === "defaultStyle") restoreDefault(ctx, item.previousSetting);
      else ctx.repos.settings.update({ [item.name]: item.previousSetting });
    }
    for (const item of changes) {
      if (item.kind === "skill") restoreSkill(ctx, user, files, context.lib.skill.get(item.local)!, item.before as Skill | undefined, history);
      if (item.kind === "style") restoreStyle(ctx, user, files, receipt, item, history);
      if (item.kind === "transition") restoreFile(ctx, files, item, ctx.paths.transitions, readTransitionPacks(ctx), writeTransitionPacks);
      if (item.kind === "lut") restoreFile(ctx, files, item, ctx.paths.luts, readLuts(ctx), writeLuts);
      if (item.source) {
        // Reopening the same file after undo must offer the change again.
        const removed = ctx.db.prepare("DELETE FROM kit_items WHERE source_id = ? AND local_id = ?").run(item.source, item.local);
        const link = item.previousLink;
        if (removed.changes && link) ctx.db.prepare("INSERT INTO kit_items (source_id, local_id, source_hash, local_hash) VALUES (?, ?, ?, ?)")
          .run(link.source_id, link.local_id, link.source_hash, link.local_hash);
      }
      item.undone = true;
      delete item.before;
      delete item.previousSetting;
      delete item.previousLink;
    }
    save(ctx, receipt);
  });
}
