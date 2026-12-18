import { followsHeader, mergeText, type Skill, type SkillConflict, type SkillVersion } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { deleteSkill, outOfBoxSkill, parseFrontmatter, updateSkill } from "../services/skills.js";

/** A skill as one computer has it, with its history. `computer` saved it last. */
export interface SkillCopy { skill: Skill; versions: SkillVersion[]; computer: string }

const sameVersion = (a: SkillVersion) => (b: SkillVersion) => a.content === b.content && a.createdAt === b.createdAt;

/**
 * One skill from two computers' copies of it. An edit only one of them made is kept, and so are edits to different lines.
 * Where both changed the same lines the words saved last are in force, and the other wording waits on the skill for
 * the editor to choose (`conflicts`). Either computer gets the same result, whichever of them works it out.
 */
export function mergeSkills(newer: SkillCopy, older: SkillCopy): Omit<SkillCopy, "computer"> {
  // The latest text both had. The same version came from the same save; a stock skill's text can also match by itself.
  const shared = older.versions.findLast(v => newer.versions.some(sameVersion(v)))
    ?? older.versions.findLast(v => newer.versions.some(n => n.content === v.content));
  // Revisions are timed when a computer next looks, so whose words are in force goes by when each was saved.
  const [last, before] = (newer.skill.updatedAt ?? "") >= (older.skill.updatedAt ?? "") ? [newer, older] : [older, newer];
  const ours = last.skill.content, theirs = before.skill.content;
  // An edit only the other one made is taken as it is, line endings too.
  const merged = ours === theirs || ours === shared?.content ? { text: theirs, other: theirs } : mergeText(shared?.content, ours, theirs);

  const versions = [...newer.versions];
  const add = (v: SkillVersion) => versions.push({ ...v, version: (versions.at(-1)?.version ?? 0) + 1 });
  for (const v of older.versions) if (!versions.some(known => known.content === v.content)) add(v);
  // A moment of its own, the same on every computer that puts these two together.
  const createdAt = new Date(Math.max(...[...newer.versions, ...older.versions].map(v => Date.parse(v.createdAt ?? "") || 0)) + 1).toISOString();
  const asks = merged.text.replace(/\s+/g, "") !== merged.other.replace(/\s+/g, "");
  if (asks || versions.at(-1)?.content !== merged.text) add({ version: 0, content: merged.text, author: { type: "scarlet", name: "Scarlet" }, createdAt });

  // A question settled on one computer is settled: one that knows of it and no longer has it has the answer.
  const open = (copy: SkillCopy, c: SkillConflict) => copy.skill.conflicts?.some(o => o.createdAt === c.createdAt) || !copy.versions.some(v => v.createdAt === c.createdAt);
  const conflicts = [...newer.skill.conflicts ?? [], ...older.skill.conflicts ?? []]
    .filter((c, i, all) => all.findIndex(o => o.createdAt === c.createdAt) === i && open(newer, c) && open(older, c));
  if (asks) conflicts.push({ computer: before.computer, content: merged.other, createdAt });

  return {
    versions,
    skill: { ...newer.skill, content: merged.text, version: versions.at(-1)!.version, updatedAt: last.skill.updatedAt, conflicts: conflicts.length ? conflicts : undefined,
      bundledName: newer.skill.bundledName ?? older.skill.bundledName,
      description: followsHeader(newer.skill) ? parseFrontmatter(merged.text).description ?? newer.skill.description : newer.skill.description },
  };
}

/** Removes a skill another one has taken the place of, and points what used it at that one. */
export function replaceSkill(ctx: Ctx, old: Skill, id: string) {
  deleteSkill(ctx, old);
  for (const table of ["tasks", "learnings", "learn_sessions"]) {
    ctx.db.prepare(`UPDATE ${table} SET json = replace(json, ?, ?) WHERE instr(json, ?)`).run(`"${old.id}"`, `"${id}"`, `"${old.id}"`);
  }
  ctx.db.prepare("UPDATE kit_items SET local_id = ? WHERE local_id = ?").run(id, old.id);
}

const suffix = (id: string) => "-" + id.slice(-6).toLowerCase();

/**
 * The name a skill went by before an earlier Scarlet renamed it on its way to a computer that had one by that name.
 * Skills that called it kept calling the other one.
 */
export function ownName(skill: Pick<Skill, "id" | "name">): string {
  return skill.name.endsWith(suffix(skill.id)) ? skill.name.slice(0, -7) : skill.name;
}

/** Points skills that call another by such a name at the name it has back. `ids` are all the skills there have been. */
export function callByOwnNames(ctx: Ctx, ids: string[]) {
  const ends = new Set(ids.map(suffix)), skills = ctx.repos.skills.select("1=1"), names = new Set(skills.map(s => s.name));
  for (const skill of skills.filter(s => !outOfBoxSkill(s))) {
    const content = skill.content.replace(/[a-z0-9][a-z0-9-]*/g, word =>
      !names.has(word) && ends.has(word.slice(-7)) && names.has(word.slice(0, -7)) ? word.slice(0, -7) : word);
    if (content !== skill.content) updateSkill(ctx, null, skill, { content });
  }
}
