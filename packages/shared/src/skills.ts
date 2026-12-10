/** The editor's skills and their history. */
import { z } from "zod/v3";
import { Author, Id } from "@scarlet/timeline";
import { AgentId, RunChoice } from "./agents.js";
import { mergeText } from "./mergeText.js";

export const SkillSlug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);

/** Wording another of the editor's computers gave the same lines of a skill, for the editor to choose between. */
export const SkillConflict = z.object({
  /** The computer the other wording came from. */
  computer: z.string(),
  /** The whole skill with the other wording in it. */
  content: z.string(),
  /** When the two were put together: the version saved at this moment has the wording in force. */
  createdAt: z.string().datetime(),
  /** When the version it was last set beside was saved, once some of it is settled. */
  beside: z.string().datetime().optional(),
  /** The Learn study whose Update this wording came from, where it isn't another computer's (`computer` is then "Learn"). */
  learnSessionId: Id.optional(),
});
export type SkillConflict = z.infer<typeof SkillConflict>;

/** Where the other wording came from, as the editor reads it: "on MacBook Pro", or "in Learn" for a study's Update. */
export function conflictPlace(conflict: Pick<SkillConflict, "computer" | "learnSessionId">): string {
  return conflict.learnSessionId ? "in Learn" : `on ${conflict.computer}`;
}

/** The skill as it would read with the other wording, keeping what was edited since the question came up. */
export function withOtherWording(skill: Pick<Skill, "content">, versions: SkillVersion[], conflict: SkillConflict): string {
  return mergeText(versions.findLast(v => v.createdAt === (conflict.beside ?? conflict.createdAt))?.content, skill.content, conflict.content).other;
}

export const SettleSkillConflictRequest = z.object({
  createdAt: z.string().datetime(),
  /** Take the other wording, or keep the skill's own. */
  use: z.boolean(),
  /** One change of the `of` that differ from this version of the skill (`textChanges`), or all of them. */
  change: z.object({ index: z.number().int().nonnegative(), of: z.number().int(), version: z.number().int() }).optional(),
});
export type SettleSkillConflictRequest = z.infer<typeof SettleSkillConflictRequest>;

export const Skill = z.object({
  id: Id,
  /** Folder name, which is also its command. Code never looks a skill up by a name of its own choosing. */
  name: SkillSlug,
  description: z.string(),
  /** Full SKILL.md contents including frontmatter. */
  content: z.string(),
  // Keep the original global scope on the wire for older desktop hosts.
  scope: z.literal("team"),
  ownerId: z.null().default(null),
  projectId: z.null().default(null),
  /** Older clients expect an empty list for a skill available to every agent. */
  agents: z.array(AgentId).default([]).transform((): AgentId[] => []),
  enabled: z.boolean().default(true),
  /** Shown at the top of the `/` skills list above the message box. */
  favorite: z.boolean().optional(),
  version: z.number().int().default(1),
  /** Lines changed on two linked computers at once, until the editor settles them. */
  conflicts: z.array(SkillConflict).optional(),
  /** Original shipped name, retained when the editor customizes the guide. */
  bundledName: SkillSlug.optional(),
  /** "bundled" or "seed" while a skill Scarlet came with is unedited, then unset. Otherwise where an added skill came from. */
  source: z.string().optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
});
export type Skill = z.infer<typeof Skill>;

export const SkillVersion = z.object({
  version: z.number().int(),
  content: z.string(),
  author: Author.optional(),
  createdAt: z.string().datetime().optional(),
  /**
   * What this version changed, in one line, for the skill's history. A version Scarlet wrote for a request carries
   * the editor's words for it, or the rule they approved in Learnings (`from` says which). Any other version is named
   * from its difference with the one before: the parts of the skill it added, removed or changed.
   */
  note: z.string().optional(),
  from: z.enum(["request", "learning"]).optional(),
});
export type SkillVersion = z.infer<typeof SkillVersion>;

export const UpsertSkillRequest = Skill.pick({
  name: true,
  description: true,
  content: true,
  scope: true,
  projectId: true,
  agents: true,
  enabled: true,
  favorite: true,
}).partial({ scope: true, projectId: true, agents: true, enabled: true, favorite: true, description: true });
export type UpsertSkillRequest = z.infer<typeof UpsertSkillRequest>;

/** Partial changes are checked against one saved version before anything is written. */
export const SkillPatchRequest = z.object({
  action: z.literal("patch"),
  baseVersion: z.number().int().positive().optional(),
  edits: z.array(z.object({
    oldText: z.string().min(1).max(60000),
    newText: z.string().max(60000),
  }).strict()).min(1).max(50),
}).strict();
export const SkillAppendRequest = z.object({
  action: z.literal("append"),
  baseVersion: SkillPatchRequest.shape.baseVersion,
  text: z.string().max(60000).regex(/\S/, "Provide text to append."),
  afterHeading: z.string().trim().min(1).max(60000).optional(),
}).strict();
export const SkillTextEditRequest = z.discriminatedUnion("action", [SkillPatchRequest, SkillAppendRequest]);
export type SkillTextEditRequest = z.infer<typeof SkillTextEditRequest>;

/** What the editor wants changed in a skill, in their words, and the model they chose to do it. */
export const EditSkillRequest = RunChoice.extend({
  prompt: z.string().trim().min(1).max(8000),
});
export type EditSkillRequest = z.infer<typeof EditSkillRequest>;
