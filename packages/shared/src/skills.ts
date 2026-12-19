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
  return mergeText(versions.findLast(v => v.createdAt === (conflict.beside ?? conflict.createdAt))?.content, skill.content, conflict.content, false).other;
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

/** A skill's fields saved whole. New text sent with the version it was written from is refused once the skill has a later one. */
export const UpdateSkillRequest = UpsertSkillRequest.partial().extend({ baseVersion: SkillPatchRequest.shape.baseVersion });
export type UpdateSkillRequest = z.infer<typeof UpdateSkillRequest>;

/** What the editor wants changed in a skill, in their words, and the model they chose to do it. */
export const EditSkillRequest = RunChoice.extend({
  prompt: z.string().trim().min(1),
});
export type EditSkillRequest = z.infer<typeof EditSkillRequest>;

/**
 * A header value without its quotes. A double-quoted one is read as the JSON it was written as, so a quote, a
 * backslash or a line break in a description comes back as typed, not as escape codes that Save would store.
 */
function headerValue(value: string): string {
  if (/^".*"$/s.test(value)) {
    try {
      const parsed: unknown = JSON.parse(value.replace(/\n/g, "\\n"));
      if (typeof parsed === "string") return parsed;
    } catch { /* not JSON: read as before */ }
  }
  // Two single quotes inside single ones stand for one.
  if (/^'.*'$/s.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  return value.replace(/^["'](.*)["']$/s, "$1");
}

/** Lines as running text: a break reads as a space, a blank line as a break. A line set further in keeps its own. */
const runTogether = (text: string) =>
  text.replace(/^(\S[^\n]*)\n(\n*)(?=\S)/gm, (_, line: string, blank: string) => line + (blank || " "));

/**
 * A header value from the rest of its key's line and the lines after it, read as other tools read a skill. Most end on
 * their line. A long one is often written as a block under `>` or `|`, or runs on over indented lines.
 */
export function headerText(rest: string, after: string[]): string {
  const value = rest.trim();
  const end = after.findIndex(line => /^\S/.test(line));
  const lines = end < 0 ? after : after.slice(0, end);
  const block = /^([>|])[+-]?([1-9]?)[+-]?(?:\s+#.*)?$/.exec(value);
  if (block) {
    const indent = Number(block[2]) || lines.find(line => line.trim())?.search(/\S/) || 0;
    const text = lines.map(line => line.trim() && line.slice(Math.min(indent, line.search(/\S/)))).join("\n");
    return (block[1] === "|" ? text : runTogether(text)).trim();
  }
  let more = lines.map(line => line.trim());
  if (/^["']/.test(value)) {
    // Quotes that close on their line end there.
    if (!/^(?:"(?:[^"\\]|\\.)*\\?|'(?:[^']|'')*)$/.test(value)) more = [];
  } else {
    // A key or a list set in under this one isn't its text, and neither is a note.
    const nested = more.findIndex(line => /^[\w-]+:(?:\s|$)/.test(line) || (!value && /^-(?:\s|$)/.test(line)));
    more = (nested < 0 ? more : more.slice(0, nested)).filter(line => !line.startsWith("#"));
  }
  if (!more.some(Boolean)) return headerValue(value);
  let text = [value, ...more].join("\n").trim();
  // In double quotes a backslash at the end of a line joins it to the next, and one before a space keeps the space.
  if (text.startsWith('"')) text = text.replace(/\\([\s\S])/g, (pair, next: string) => next === "\n" ? "" : next === " " ? next : pair);
  return headerValue(runTogether(text));
}

/** Parse `name:` / `description:` from YAML-ish frontmatter. `read` takes them from their own line alone, as earlier versions did. */
export function parseFrontmatter(content: string, read?: (value: string) => string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!m) return {};
  const out: { name?: string; description?: string } = {};
  const lines = m[1]!.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (kv) out[kv[1] as "name" | "description"] = read ? read(kv[2]!.trim()) : headerText(kv[2]!, lines.slice(i + 1));
  }
  return out;
}

/** The summary in a header as earlier versions stored it: a quoted one with its escape codes, and only the first line of one written over several. */
const storedEarlier = (content: string) => [headerValue, (value: string) => value.replace(/^["']|["']$/g, "")]
  .flatMap(read => parseFrontmatter(content, read).description ?? []);

/**
 * Whether a skill's summary is the one in its header, so it follows edits to the header. One customized separately
 * doesn't. What an earlier version stored for it is the header's too.
 */
export function followsHeader({ description, content }: Pick<Skill, "description" | "content">): boolean {
  return parseFrontmatter(content).description === description || storedEarlier(content).includes(description);
}

/** The summaries earlier versions can have stored for this skill, to know their record of it by. */
export function earlierSummaries(skill: Pick<Skill, "description" | "content">): string[] {
  return followsHeader(skill) ? storedEarlier(skill.content) : [];
}

/** A skill's summary, read whole from its header while it is the one there, however an earlier version stored it. */
export function skillSummary(skill: Pick<Skill, "description" | "content">): string {
  return followsHeader(skill) ? parseFrontmatter(skill.content).description ?? skill.description : skill.description;
}

/**
 * A skill's text with a new description and instructions. The model supplies those two; the name and anything else
 * in the header (its category, say) stay as the editor has them.
 */
export function reviseSkillContent(skill: Pick<Skill, "name" | "content">, draft: { description: string; instructions: string }): string {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skill.content);
  // A description the revision left alone stays as it was written.
  const replaced = followsHeader({ ...draft, content: skill.content }) ? /^(["']?)name\1:/ : /^(["']?)(name|description)\1:/;
  const kept: string[] = [];
  let dropping = false;
  for (const line of header?.[1]!.split(/\r?\n/) ?? []) {
    // A value can run on over indented lines. They go with their key.
    if (replaced.test(line)) dropping = true;
    else if (dropping && (/^[ \t]/.test(line) || !line.trim())) continue;
    else dropping = false;
    if (!dropping) kept.push(line);
  }
  const description = kept.some(line => /^(["']?)description\1:/.test(line)) ? []
    : [`description: ${/^\w[\w .,-]*$/.test(draft.description) ? draft.description : JSON.stringify(draft.description)}`];
  return ["---", `name: ${skill.name}`, ...description, ...kept, "---", "", draft.instructions.trim(), ""].join("\n");
}

/** A header's keys, each with its line and the ones its value runs on over. */
function headerKeys(content: string): { key: string; lines: string[] }[] {
  const keys: { key: string; lines: string[] }[] = [];
  for (const line of /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1]!.split(/\r?\n/) ?? []) {
    const key = /^(["']?)([\w-]+)\1:/.exec(line)?.[2];
    if (key) keys.push({ key, lines: [line] });
    else keys.at(-1)?.lines.push(line);
  }
  return keys;
}

/**
 * A skill's new text, written with a header of its own, and the lines of the saved header that one leaves out, which
 * stay at its end. A key written with nothing after it is not left out: it takes the saved value away.
 */
export function keepHeaderLines(content: string, saved: string): { content: string; kept: string[] } {
  const written = new Set(headerKeys(content).map(({ key }) => key));
  const kept = headerKeys(saved).filter(({ key }) => !written.has(key)).flatMap(({ lines }) => lines);
  const header = /^---\r?\n[\s\S]*?(?=\r?\n---)/.exec(content)?.[0];
  return header && kept.length ? { content: [header, ...kept].join("\n") + content.slice(header.length), kept } : { content, kept: [] };
}
