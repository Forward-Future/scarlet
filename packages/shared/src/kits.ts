/** Editing kits: one file with the skills, styles, transitions, LUTs and preferences another editor needs to edit the same way. */
import { z } from "zod/v3";
import { Id } from "@scarlet/timeline";
import { ServerSettings } from "./api.js";
import { SavedLut } from "./luts.js";
import { Skill } from "./skills.js";
import { StyleGuideRecord, styleGuideMentions } from "./styleGuides.js";
import { TransitionPack } from "./transitions.js";

export const KIT_EXTENSION = ".scarlet-kit";

export const KitKind = z.enum(["skill", "style", "transition", "lut"]);
export type KitKind = z.infer<typeof KitKind>;

/** The settings a kit can carry: how Scarlet works with the editor. Accounts, hardware and shortcuts are each editor's own. */
export const KitSettings = ServerSettings.pick({ talkingToYou: true, checkIn: true, cutsAsItGoes: true, learningChecks: true, taskModels: true }).partial();
export type KitSettings = z.infer<typeof KitSettings>;
export const KitPreference = z.enum(["defaultStyle", "talkingToYou", "checkIn", "cutsAsItGoes", "learningChecks", "taskModels"]);
export type KitPreference = z.infer<typeof KitPreference>;

const LibraryId = Id.regex(/^[a-zA-Z0-9_-]{1,128}$/);
const KitFile = z.object({ name: z.string().min(1).max(1024), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export type KitFile = z.infer<typeof KitFile>;

/** `kit.json` inside the file. The other files in it are the ones this names. */
export const KitManifest = z.object({
  format: z.literal(1),
  name: z.string().trim().min(1).max(60),
  createdAt: z.string(),
  skills: z.array(Skill.pick({ name: true, description: true, content: true, enabled: true, favorite: true, bundledName: true }).extend({ id: LibraryId })).max(1000),
  /** `fonts`: ones the style uses and doesn't carry, which the other computer needs installed. */
  styles: z.array(StyleGuideRecord.extend({ id: LibraryId, files: z.array(KitFile).max(1000), fonts: z.array(z.string()).default([]) })).max(500),
  transitions: z.array(TransitionPack.extend({ id: LibraryId, file: KitFile })).max(1000),
  luts: z.array(SavedLut.extend({ id: LibraryId, file: KitFile })).max(1000),
  settings: KitSettings,
  /** The style that was the editor's default, by its id in this kit. */
  defaultStyle: LibraryId.optional(),
});
export type KitManifest = z.infer<typeof KitManifest>;

/** Something in the library that can go in a kit. */
export interface KitChoice {
  id: string;
  kind: KitKind;
  name: string;
  description?: string;
  /** Chosen to begin with: the editor's own. A skill Scarlet came with that they haven't changed is in every library. */
  selected: boolean;
  /** Other items here that this one uses. */
  uses: string[];
  /** Fonts installed on this computer that this style uses and doesn't carry with it. */
  fonts?: string[];
  /** It names a file or folder on this computer, which another computer won't have. */
  localFiles?: boolean;
}
export interface KitChoices {
  items: KitChoice[];
  preferences: Array<{ key: KitPreference; selected: boolean }>;
}

/** The chosen items with everything they use. */
export function withNeeded(items: ReadonlyArray<Pick<KitChoice, "id" | "uses">>, chosen: Iterable<string>): Set<string> {
  const byId = new Map(items.map(item => [item.id, item]));
  const all = new Set<string>();
  const add = (id: string) => {
    const item = byId.get(id);
    if (!item || all.has(id)) return;
    all.add(id);
    item.uses.forEach(add);
  };
  for (const id of chosen) add(id);
  return all;
}

/** What to do with one item: add it (beside one of the same name), put it in the place of the editor's, or leave it out. */
export const KitAction = z.enum(["add", "replace", "skip"]);
export type KitAction = z.infer<typeof KitAction>;

export interface KitPlanItem {
  id: string;
  kind: KitKind;
  name: string;
  description?: string;
  /** "update": from an earlier version of this kit and untouched since. "conflict": the editor has another by this name, or changed theirs. */
  status: "new" | "same" | "update" | "conflict";
  /** The editor's own copy is the one Scarlet came with, unchanged. */
  stock?: boolean;
  /** Only whether the skill is on differs: what the kit has it as. */
  turns?: "on" | "off";
  /** Both versions as text, for a skill or style the editor has another version of. */
  mine?: string;
  theirs?: string;
}
export interface KitPlan {
  name: string;
  /** Names the kit's exact contents, so what is imported is what was reviewed. */
  digest: string;
  items: KitPlanItem[];
  /** Only the ones that differ from the editor's. `selected`: theirs is still as Scarlet set it. */
  preferences: Array<{ key: KitPreference; mine: string; theirs: string; selected: boolean }>;
  missingFonts: string[];
}

export const ImportKitRequest = z.object({
  path: z.string().min(1).max(4096),
  digest: z.string(),
  /** By item id. One left out is added when new, updated when untouched and otherwise left alone. */
  choices: z.record(KitAction).default({}),
  /** Only the ones to take. `append` adds to the editor's own words. */
  preferences: z.record(KitPreference, z.enum(["replace", "append"])).default({}),
});
export type ImportKitRequest = z.input<typeof ImportKitRequest>;
export interface ImportKitResult { added: number; updated: number }

/** One actual change, with only the information needed to review and undo it. */
export interface KitImportItem {
  id: string;
  kind: KitKind | "preference";
  name: string;
  action: "added" | "updated";
  state: "available" | "undone" | "protected";
  reason?: string;
  /** Other changes that must be undone at the same time. */
  requires?: string[];
}
export interface KitImport {
  id: string;
  name: string;
  createdAt: string;
  items: KitImportItem[];
}
export const UndoKitImportRequest = z.object({ items: z.array(z.string().min(1).max(256)).min(1).max(4000) });
export type UndoKitImportRequest = z.infer<typeof UndoKitImportRequest>;

// A name as the prompt reads it: after a space, bracket, quote or Markdown mark, and ending at one. A path isn't one.
const reference = (sign: string) => new RegExp(`(^|[\\s(\\["'“‘\`*_])${sign}([a-z0-9][a-z0-9-]*)(?=[\\s.,;:!?)\\]"'”’\`*_]|$)`, "gim");
const HEADER = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/;

/** The skills (`/name`, `extends:`) and styles (`@name`) a text uses. */
export function kitReferences(text: string): { skills: string[]; styles: string[] } {
  const skills = new Set<string>();
  eachSkillReference(text, name => { skills.add(name); return undefined; });
  return { skills: [...skills], styles: styleGuideMentions(text) };
}

function eachSkillReference(text: string, rename: (name: string) => string | undefined): string {
  const calls = (part: string) => part.replace(reference("/"), (all, before: string, name: string) => {
    const to = rename(name.toLowerCase());
    return to ? `${before}/${to}` : all;
  });
  const header = HEADER.exec(text)?.[0] ?? "";
  const lines = header.split("\n").map(line => {
    // `runs:` names Scarlet's own commands, which go by the same names in every library.
    if (/^runs:/.test(line)) return line;
    if (/^extends:/.test(line)) return "extends:" + line.slice(8).replace(/[a-z0-9][a-z0-9-]*/gi, name => rename(name.toLowerCase()) ?? name);
    return calls(line);
  });
  return lines.join("\n") + calls(text.slice(header.length));
}

/** A text with the skills and styles it uses called by their new names. */
export function renameReferences(text: string, renamed: { skills: ReadonlyMap<string, string>; styles: ReadonlyMap<string, string> }): string {
  const skills = renamed.skills.size ? eachSkillReference(text, name => renamed.skills.get(name)) : text;
  if (!renamed.styles.size) return skills;
  return skills.replace(reference("@"), (all, before: string, name: string) => {
    const to = renamed.styles.get(name.toLowerCase());
    return to ? `${before}@${to}` : all;
  });
}
