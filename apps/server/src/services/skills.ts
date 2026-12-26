import { randomUUID } from "node:crypto";
import { lstatSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { followsHeader, guidesFor, LIBRARY_PROJECT_ID, parseFrontmatter, PROJECT_EDIT_TASK_KINDS, savedLearningIds, Skill, skillCommands, skillCovers, skillExtends, skillGuides, skillInherits, skillLeftToRead, skillLookupLine, skillOnRequest, skillReadBefore, takeChanges, textChanges, withOtherWording, type SettleSkillConflictRequest, type SkillConflict, type Task, type UnreadGuide, type UpsertSkillRequest, type User } from "@scarlet/shared";
import type { Author } from "@scarlet/timeline";
import { historyLineage, newId } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, HttpError } from "../errors.js";
import { atomicWriteFileSync } from "../util.js";
import { actorFor, authorName, logActivity, quote } from "./activity.js";
import { resolveBranchHeader } from "./branches.js";

export { addCommandHeaders, mendSummaries, migrateGlobalSkills, retireMergedSkills, seedSkillList, seedSkills } from "./skillSeed.js";
export { parseFrontmatter, reviseSkillContent } from "@scarlet/shared";

type MirrorLocation = Pick<Skill, "id" | "name"> & {
  scope: "project" | "personal" | "team";
  projectId?: string | null;
  ownerId?: string | null;
};

/** Scoped paths are read only to clean up pre-global skill mirrors. */
export function skillDiskPath(ctx: Ctx, skill: Omit<MirrorLocation, "id">): string {
  const parts: string[] = [skill.scope];
  if (skill.scope === "personal") parts.push(skill.ownerId ?? "");
  if (skill.scope === "project") parts.push(skill.projectId ?? "");
  parts.push(skill.name, "SKILL.md");
  let path = ctx.paths.skills;
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw badRequest("unsafe_skill_path", "invalid skills root");
  for (const part of parts) {
    if (part !== "SKILL.md" && !/^[a-z0-9_-]+$/i.test(part)) throw badRequest("unsafe_skill_path", "invalid skill path component");
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw badRequest("unsafe_skill_path", "skill paths cannot contain symlinks");
  }
  return path;
}

export function mirrorSkill(ctx: Ctx, skill: Skill) {
  const p = skillDiskPath(ctx, skill);
  atomicWriteFileSync(p, skill.content, join(dirname(p), randomUUID() + ".tmp"), { flag: "wx", mode: 0o600 });
}

export function unmirrorSkill(ctx: Ctx, skill: MirrorLocation) {
  let file: string;
  try {
    file = skillDiskPath(ctx, skill);
  } catch (err) {
    if (!(err instanceof HttpError) || err.code !== "unsafe_skill_path") throw err;
    ctx.log(`[skills] skipped unsafe legacy mirror for ${skill.id}`);
    return;
  }
  rmSync(file, { force: true });
  try {
    rmdirSync(dirname(file));
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
}

/** The latest request to revise this skill with a prompt, whatever state it is in. */
export function latestSkillEdit(ctx: Ctx, skillId: string) {
  return ctx.repos.tasks.select("kind = 'skill_edit' AND json_extract(json, '$.context.skillId') = ?", [skillId], "created_at DESC, rowid DESC LIMIT 1")[0];
}

/** Every request to revise this skill with a prompt, in the order asked: the conversation on the skill's page. */
export function skillEdits(ctx: Ctx, skillId: string) {
  return ctx.repos.tasks.select("kind = 'skill_edit' AND json_extract(json, '$.context.skillId') = ?", [skillId], "created_at ASC, rowid ASC");
}

/** A skill's text in its parts: when to use it, the opening before the first heading, and each section by its heading. */
function skillParts(content: string): Map<string, string> {
  const parts = new Map<string, string>();
  const header = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(content);
  parts.set("when to use it", parseFrontmatter(content).description ?? "");
  let title = "the opening";
  for (const line of content.slice(header?.[0].length ?? 0).split(/\r?\n/)) {
    const heading = /^#{2,6}\s+(.+?)\s*#*$/.exec(line);
    if (heading) title = heading[1]!;
    parts.set(title, `${parts.get(title) ?? ""}${line.trim()}\n`);
  }
  return parts;
}

// A section goes by its heading, in quotes; the two parts every skill has go by what they are.
const named = (title: string) => title === "when to use it" || title === "the opening" ? title : `“${title}”`;
const listed = (titles: string[]) => {
  const words = titles.map(named);
  return words.length < 3 ? words.join(" and ") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
};

/** What one version changed from the one before, in one line, said by the parts of the skill it touched. */
export function versionChange(before: string, after: string): string {
  const was = skillParts(before), now = skillParts(after);
  const key = (title: string) => title.toLowerCase();
  const wasByKey = new Map([...was].map(([title, text]) => [key(title), text]));
  const nowKeys = new Set([...now.keys()].map(key));
  const added = [...now.keys()].filter(title => !wasByKey.has(key(title)));
  const removed = [...was.keys()].filter(title => !nowKeys.has(key(title)));
  const changed = [...now].filter(([title, text]) => wasByKey.has(key(title)) && wasByKey.get(key(title))!.trim() !== text.trim()).map(([title]) => title);
  const touched = added.length + removed.length + changed.length;
  if (!touched) return "Changed the header";
  const sections = Math.max(was.size, now.size) - 1;
  if (sections >= 4 && touched - (changed.includes("when to use it") ? 1 : 0) > sections * 0.6) return "Rewrote most of it";
  const said = [
    added.length && `added ${listed(added)}`,
    removed.length && `removed ${listed(removed)}`,
    changed.length && `changed ${listed(changed)}`,
  ].filter(Boolean) as string[];
  const line = said.join(", ");
  // A long list says how many parts, not which.
  const short = line.length <= 80 ? line : `changed ${touched} parts`;
  return short[0]!.toUpperCase() + short.slice(1);
}

/**
 * The skill's versions, each with a line that says what it changed: for the history on the skill's page. A version
 * Scarlet wrote is matched to the request that asked for it, the latest one that saved this skill after the version before.
 */
export function skillHistory(ctx: Ctx, skillId: string, edits: ReturnType<typeof skillEdits> = skillEdits(ctx, skillId)) {
  const versions = ctx.repos.skillVersions.list(skillId);
  const saves = edits.filter(task => task.resultSkillId === skillId);
  // Read by their words: a save keeps the line endings of what it left alone, so a text put back can have others than it had.
  const texts = versions.map(v => v.content.replace(/\r\n/g, "\n"));
  return versions.map((v, i) => {
    const before = versions[i - 1];
    if (v.author?.type === "agent" && v.createdAt) {
      const after = before?.createdAt ?? "";
      const task = saves.filter(t => t.createdAt && t.createdAt > after && t.createdAt <= v.createdAt!).at(-1);
      // A save of several rules is noted with the rules it carried.
      const carried = task ? task.resultLearningIds ?? savedLearningIds(task) : [];
      const rules = carried.flatMap(id => ctx.repos.learnings.get(id)?.rule ?? []);
      if (rules.length) return { ...v, note: rules.join(" "), from: "learning" as const };
      if (task) return { ...v, note: task.instruction, from: "request" as const };
    }
    if (!before) return { ...v, note: v.author?.type === "scarlet" ? "Came with Scarlet" : "First version" };
    const same = versions[texts.slice(0, i - 1).lastIndexOf(texts[i]!)];
    return { ...v, note: same ? `Restored v${same.version}` : versionChange(texts[i - 1]!, texts[i]!) };
  });
}

export function findDuplicateSkill(ctx: Ctx, name: string, excludeId?: string) {
  return ctx.repos.skills.select("name = ?", [name]).find(skill => skill.id !== excludeId);
}

/** A skill Scarlet came with that the editor hasn't edited. Editing its text makes it theirs (`updateSkill`). */
export function outOfBoxSkill(skill: Skill) {
  return skill.source === "bundled" || skill.source === "seed";
}

export function createSkill(ctx: Ctx, user: User | null, body: UpsertSkillRequest, extra: { source?: string } = {}): Skill {
  const dup = findDuplicateSkill(ctx, body.name);
  if (dup) throw conflict("skill_exists", `a skill named "${body.name}" already exists`, { skillId: dup.id });
  const ts = now();
  const fm = parseFrontmatter(body.content);
  const skill = Skill.parse({
    id: newId("skl"),
    name: body.name,
    description: body.description ?? fm.description ?? "",
    content: body.content,
    scope: "team",
    enabled: body.enabled ?? true,
    favorite: body.favorite || undefined,
    version: 1,
    source: extra.source,
    bundledName: extra.source === "bundled" || extra.source === "seed" ? body.name : undefined,
    createdAt: ts,
    updatedAt: ts,
  });
  mirrorSkill(ctx, skill);
  ctx.repos.skills.put(skill);
  ctx.repos.skillVersions.append(skill.id, { version: 1, content: skill.content, author: actorFor(user), createdAt: ts });
  ctx.bus.publish({ type: "skill.updated", skill });
  if (user) logActivity(ctx, { projectId: skill.projectId ?? null, actor: actorFor(user), type: "skill.created", summary: `${user.name} added the skill ${quote(skill.name)}`, data: { skillId: skill.id } });
  return skill;
}

/** `author`: the agent that wrote this version at the editor's request. Otherwise the editor wrote it. */
export function updateSkill(ctx: Ctx, user: User | null, existing: Skill, body: Partial<UpsertSkillRequest>, extra: { author?: Author } = {}): Skill {
  const favoriteChanged = body.favorite !== undefined && Boolean(body.favorite) !== Boolean(existing.favorite);
  const onlyFavoriteChanged = favoriteChanged
    && (body.name === undefined || body.name === existing.name)
    && (body.description === undefined || body.description === existing.description)
    && (body.content === undefined || body.content === existing.content)
    && (body.enabled === undefined || body.enabled === existing.enabled);
  // A summary that came from the header follows its edits. Keep a separately customized summary.
  const fromHeader = body.content !== undefined && followsHeader(existing) ? parseFrontmatter(body.content).description : undefined;
  const next = {
    ...existing,
    name: body.name ?? existing.name,
    description: body.description ?? fromHeader ?? existing.description,
    content: body.content ?? existing.content,
    enabled: body.enabled ?? existing.enabled,
    favorite: body.favorite !== undefined ? (body.favorite || undefined) : existing.favorite,
    updatedAt: onlyFavoriteChanged ? existing.updatedAt : now(),
  };
  const dup = findDuplicateSkill(ctx, next.name, existing.id);
  if (dup) throw conflict("skill_exists", `a skill named "${next.name}" already exists`, { skillId: dup.id });
  const contentChanged = next.content !== existing.content;
  if (contentChanged) next.version = existing.version + 1;
  // A skill Scarlet came with is the editor's own once they edit it. A later release leaves it alone.
  if (contentChanged && user && outOfBoxSkill(existing)) next.source = undefined;
  const parsed = Skill.parse(next);
  if (!onlyFavoriteChanged) mirrorSkill(ctx, parsed);
  if (parsed.name !== existing.name) {
    unmirrorSkill(ctx, existing);
  }
  const saved = ctx.repos.skills.put(parsed);
  if (contentChanged) {
    ctx.repos.skillVersions.append(saved.id, { version: saved.version, content: saved.content, author: extra.author ?? actorFor(user), createdAt: saved.updatedAt });
  }
  ctx.bus.publish({ type: "skill.updated", skill: saved });
  const version = contentChanged ? ` (now v${saved.version})` : "";
  if (user) logActivity(ctx, { projectId: saved.projectId ?? null, actor: extra.author ?? actorFor(user), type: "skill.updated", data: { skillId: saved.id, version: saved.version },
    summary: extra.author ? `${authorName(extra.author)} changed the skill ${quote(saved.name)} as ${user.name} asked${version}`
      : onlyFavoriteChanged ? `${user.name} ${saved.favorite ? "favorited" : "unfavorited"} the skill ${quote(saved.name)}`
      : `${user.name} edited the skill ${quote(saved.name)}${version}` });
  return saved;
}

/** The editor's choice between two wordings of the same lines, edited on two computers. */
export function settleConflict(ctx: Ctx, user: User | null, skill: Skill, { createdAt, use, change }: SettleSkillConflictRequest) {
  const asked = skill.conflicts?.find(c => c.createdAt === createdAt);
  if (!asked) throw conflict("already_settled", "You already chose between these.");
  const other = withOtherWording(skill, ctx.repos.skillVersions.list(skill.id), asked);
  if (change && (change.version !== skill.version || change.of !== textChanges(skill.content, other).length || change.index >= change.of)) {
    throw conflict("skill_changed", "This skill changed since you opened it. Open it again to see what differs now.");
  }
  const chosen = (i: number) => !change || i === change.index;
  const content = use ? takeChanges(skill.content, other, chosen) : skill.content;
  const left = use ? other : takeChanges(skill.content, other, i => !chosen(i));
  // Nothing but empty lines left to choose between is nothing to ask.
  const asks = content.replace(/\s+/g, "") !== left.replace(/\s+/g, "");
  const conflicts = skill.conflicts!.filter(c => asks || c !== asked);
  return { skill, content, save: () => {
    const saved = updateSkill(ctx, user, { ...skill, conflicts: conflicts.length ? conflicts : undefined }, { content });
    if (!asks) return saved;
    const beside = ctx.repos.skillVersions.list(skill.id).at(-1)?.createdAt;
    const next = ctx.repos.skills.put({ ...saved, conflicts: conflicts.map(c => c === asked ? { ...asked, content: left, beside } : c) });
    ctx.bus.publish({ type: "skill.updated", skill: next });
    return next;
  } };
}

/**
 * Other wording for lines of a skill, set beside the wording in force for the editor to choose, as an edit made on two
 * computers is. `changedAt` is when the skill's text was last saved: a question goes with a version saved at the moment
 * it came up, so another computer that knows the version and not the question takes it as settled.
 */
export function offerWording(ctx: Ctx, user: User | null, skill: Skill, other: Omit<SkillConflict, "createdAt" | "beside">, changedAt?: string): Skill {
  let createdAt = changedAt;
  let version = skill.version;
  if (!createdAt) {
    createdAt = now();
    version = skill.version + 1;
    ctx.repos.skillVersions.append(skill.id, { version, content: skill.content, author: actorFor(user), createdAt });
  }
  const saved = ctx.repos.skills.put({ ...skill, version, updatedAt: createdAt, conflicts: [...skill.conflicts ?? [], { ...other, createdAt }] });
  ctx.bus.publish({ type: "skill.updated", skill: saved });
  return saved;
}

/**
 * A copy of a skill Scarlet came with, edited or not, known by where it came from (`bundledName`, `source`) and never
 * by its name: a skill the editor wrote from scratch is theirs whatever they call it.
 */
export function stockCopy(skill: Skill) {
  return skill.bundledName !== undefined || outOfBoxSkill(skill);
}

export function deleteSkill(ctx: Ctx, skill: Skill, user?: User | null) {
  // The entry for a skill Scarlet comes with names it, which is how seeding knows the editor deleted it and leaves it
  // deleted. One they had edited is theirs by then, and is known by the stock skill it came from. A skill of their own
  // that shares a stock skill's name records nothing: deleting it doesn't delete the stock one.
  const stockSkill = skill.bundledName ?? (outOfBoxSkill(skill) ? skill.name : undefined);
  if (user) logActivity(ctx, { projectId: skill.projectId ?? null, actor: actorFor(user), type: "skill.deleted", summary: `${user.name} deleted the skill ${quote(skill.name)}`, data: { skillId: skill.id, stockSkill } });
  unmirrorSkill(ctx, skill);
  ctx.repos.skillVersions.removeAll(skill.id);
  ctx.repos.skills.remove(skill.id);
  ctx.bus.publish({ type: "skill.deleted", skillId: skill.id });
}

const MADE_WITH = "The editor made this video with this skill. What it says they like holds for every change to the video: follow it in what this request touches, and leave the rest of its steps alone.";

/** Follow the edit's history, including saves shared with a fork, excluding saves made only in another mix or undone. */
function skillsUsedInEdit(ctx: Ctx, task: Task): Set<string> {
  if (task.projectId === LIBRARY_PROJECT_ID) return new Set();
  const { head } = resolveBranchHeader(ctx, task.projectId, task.context.branch, task.context.branchId);
  if (!head) return new Set();
  const links = ctx.repos.versions.links(task.projectId);
  const { lineage, undone } = historyLineage(links, head);
  const applied = new Set(links.flatMap(v => v.changeId && lineage.has(v.version) && !undone.has(v.version) ? [v.changeId] : []));
  if (!applied.size) return new Set();
  // A completion can list other requests' changes. Read only the skillIds array of each actual save's owner,
  // driving both tables by primary key (`+project_id` and `+state` keep SQLite off project/state index scans).
  const rows = ctx.db.prepare(`SELECT DISTINCT json_extract(json, '$.context.skillIds') AS skillIds FROM tasks
    WHERE +project_id = ? AND id != ? AND state NOT IN ('queued', 'cancelled')
      AND kind IN (${PROJECT_EDIT_TASK_KINDS.map(() => "?").join(", ")}) AND json_type(json, '$.context.skillIds') = 'array'
      AND id IN (SELECT json_extract(json, '$.taskId') FROM changes WHERE +project_id = ? AND +state = 'approved'
        AND id IN (SELECT value FROM json_each(?)))`)
    .all(task.projectId, task.id, ...PROJECT_EDIT_TASK_KINDS, task.projectId, JSON.stringify([...applied])) as Array<{ skillIds: unknown }>;
  const used = new Set<string>();
  for (const row of rows) {
    if (typeof row.skillIds !== "string") continue;
    const parsed: unknown = JSON.parse(row.skillIds);
    if (!Array.isArray(parsed)) continue;
    for (const id of parsed) if (typeof id === "string" && id.length > 0) used.add(id);
  }
  return used;
}

/** A skill a style is taken from, in full. `described`: the prompt has only its description, not what it says of the style. */
export type StyleSkill = Skill & { described?: true };

function buildTaskSkillContext(ctx: Ctx, task: Task, all: Skill[]): { skills: Skill[]; styleSkills: StyleSkill[]; lookGuides: Skill[] } {
  const handOffType = task.kind === "hand_off" ? task.context.handOff?.typeId?.trim().toLowerCase() : undefined;
  const handOffSkills = handOffType ? all.filter(s => s.enabled && skillGuides(s).includes(handOffType)).map(s => s.id) : [];
  const selected = task.context.skillIds?.length
    ? [...new Set([...task.context.skillIds, ...handOffSkills])]
    : task.context.skillIds;
  const expandFull = !selected?.length && handOffSkills.length ? new Set(handOffSkills) : undefined;
  const ran = selected?.length ? new Set<string>() : skillsUsedInEdit(ctx, task);
  const skills = assistantSkills(all, selected, true, ran, expandFull);
  // Standing instructions still reach the model in full. Only a guide actually used for this edit can select a style, and
  // one its workflow leaves to be read when the editor asks still does, by its original text.
  const styleSkills = selected?.length ? skills.map(s => skillLeftToRead(s) ? all.find(o => o.id === s.id) ?? s : s)
    : skills.filter(s => ran.has(s.id) || expandFull?.has(s.id));
  // Match the existing look layer against the full headers, before an on-demand guide loses its header.
  // Pass only the guides this task actually offers, preserving whether each is already in its prompt.
  const lookIds = new Set(all.filter(s => task.kind === "edit" && s.enabled && skillGuides(s).includes("look")).map(s => s.id));
  const lookGuides = skills.filter(s => lookIds.has(s.id));
  // Resolve the style from the original text, even when a specialist needs only a workflow's description.
  const given = handOffType && task.context.handOff
    ? specialistSkills(skills, all, selected ?? [], handOffSkills, task.context.handOff.brief) : skills;
  // A specialist may get a workflow the editor chose by its description: that one still says when its style applies.
  const leftToRead = new Set(skills.filter(skillLeftToRead).map(s => s.id));
  const described = new Set(given.filter(s => leftToRead.has(s.id) && skillLeftToRead(s)).map(s => s.id));
  return { skills: given, styleSkills: styleSkills.map((s): StyleSkill => described.has(s.id) ? { ...s, described: true } : s), lookGuides };
}

/**
 * The skills a request's prompt carries. A fix that chooses no skill gets the ones the editor ran on this video, in full:
 * none of the 51 follow-ups on one edit had looked theirs up, so rules they had just approved were broken by the next
 * fix and asked for again (2026-12-03). A hand-off also carries in full every enabled skill whose header names its kind of
 * work under `runs:`, so renaming the skill or the kind keeps the link (it once went by a skill named as the kind's id).
 */
export function taskSkillContext(ctx: Ctx, task: Task): { skills: Skill[]; styleSkills: StyleSkill[]; lookGuides: Skill[] } {
  return buildTaskSkillContext(ctx, task, ctx.repos.skills.select("1=1", [], "name ASC"));
}

export function taskSkills(ctx: Ctx, task: Task): Skill[] {
  return taskSkillContext(ctx, task).skills;
}

/**
 * The enabled guides this request's prompt doesn't carry in full, each with the tools and steps it says to read it
 * before. A run is told of one when it starts that work (`unreadGuideNote` in packages/mcp): a guide only described is
 * read when the model chooses to open it, and none of the 51 follow-ups on one edit had (2026-12-03). A second
 * guide to the very work one in the prompt is for isn't listed: sent to one, all ten test runs of a dialogue pass took
 * its looser pace over the pace of the guide the editor chose (2026-12-20).
 */
export function unreadGuides(ctx: Ctx, task: Task): UnreadGuide[] {
  const all = ctx.repos.skills.select("1=1", [], "name ASC");
  const full = buildTaskSkillContext(ctx, task, all).skills.filter(skill => !skillLeftToRead(skill));
  const carried = new Set(full.map(skill => skill.id)), covered = new Set(full.flatMap(skillCovers));
  return assistantSkills(all, undefined, false)
    .filter(skill => !carried.has(skill.id) && !skill.source?.startsWith("quick-action:"))
    .map(skill => ({ id: skill.id, name: skill.name, before: skillReadBefore(skill).filter(work => !covered.has(work)) }))
    .filter(guide => guide.before.length > 0);
}

function onDemand(skill: Skill): Skill {
  return { ...skill, content: skillLookupLine(skill.id) };
}

/** A pinned workflow may call stock guides for every pass of a long edit. Send the specialist its
 * own branch in full, including workflows that tell it how to do that pass. The editor's words,
 * explicit inheritance, and anything singled out in the brief always travel with it. */
function specialistSkills(skills: Skill[], library: Skill[], selected: string[], specialists: string[], brief: string): Skill[] {
  const focused = selected.length && specialists.length ? focusWorkflow(skills, selected, specialists) : skills;
  // Resolve the brief against the enabled library, even if the parent never mentioned this guide.
  // Expanding a pinned parent again would pull unrelated passes back into the specialist's prompt.
  const named = skillCommands(brief).flatMap(c => guidesFor(c.name, library)).map(s => s.id).filter(id => !selected.includes(id));
  const roots = selected.length ? named : [...specialists, ...named];
  if (!roots.length) return focused;
  const full = new Set(focused.filter(s => !skillLeftToRead(s)).map(s => s.id));
  const extra = assistantSkills(library, roots, true).filter(s => !full.has(s.id));
  const added = new Set(extra.map(s => s.id));
  return [...extra, ...focused.filter(s => !added.has(s.id))];
}

function focusWorkflow(skills: Skill[], selected: string[], specialists: string[]): Skill[] {
  const callers = new Map<string, string[]>();
  for (const skill of skills) {
    for (const base of skillExtends(skill).flatMap(name => guidesFor(name, skills))) {
      const list = callers.get(base.id) ?? [];
      list.push(skill.id);
      callers.set(base.id, list);
    }
  }
  const upstream = new Set(specialists);
  // Iteration includes newly discovered callers. A cycle visits each guide just once.
  for (const id of upstream) for (const caller of callers.get(id) ?? []) upstream.add(caller);

  const inherited = skills.flatMap(skillInherits).flatMap(name => guidesFor(name, skills));
  const roots = [...specialists, ...inherited.map(s => s.id)];
  const full = new Set([...selected, ...upstream, ...assistantSkills(skills, roots, true).map(s => s.id)]);
  return skills.map(skill => full.has(skill.id) || !outOfBoxSkill(skill) ? skill : onDemand(skill));
}

// Pinned skills guide the prompt. The agent can look up any enabled skill.
export function assistantSkills(skills: Skill[], selected: string[] | undefined, forPrompt: boolean, ran?: ReadonlySet<string>, expandFull?: ReadonlySet<string>) {
  // A chosen skill that builds on others brings them along, first and in the order it names them, each with the
  // guides it builds on in turn: the editor's own style is read on top of the guides.
  if (forPrompt && selected?.length) {
    const seen = new Set(selected);
    const onRequest: string[] = [];
    const under = (skill: Skill | undefined): Skill[] => !skill ? [] : skillExtends(skill).flatMap(base => {
      // One the skill keeps for when the editor asks (captions, a hook) is described, to be read once they have.
      if (skillOnRequest(skill).includes(base)) {
        onRequest.push(base);
        return [];
      }
      return guidesFor(base, skills).filter(guide => !seen.has(guide.id)).flatMap(guide => {
        seen.add(guide.id);
        return [...under(guide), guide];
      });
    });
    // One switched off isn't in the prompt, so what it builds on has no place there either.
    const bases = selected.flatMap(id => under(skills.find(s => s.id === id && s.enabled)));
    // Another skill in the prompt may call the same guide for every video: then it is already here in full.
    const described = onRequest.flatMap(base => guidesFor(base, skills)).filter(guide => !seen.has(guide.id)).map(onDemand);
    const chosen = skills.filter(s => selected.includes(s.id));
    return [...new Map([...bases, ...described, ...chosen].map(s => [s.id, s])).values()].filter(skill => skill.enabled);
  }
  const available = forPrompt ? skills.filter(s => !s.source?.startsWith("quick-action:")) : skills;
  return available.filter(skill => skill.enabled).map(skill => {
    // House rules and explicitly selected skills belong in the initial prompt.
    // Workflows Scarlet came with, customized or renamed or not, are read one pass at a time.
    if (forPrompt && ran?.has(skill.id)) return { ...skill, content: skill.content.replace(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)?/, front => `${front}\n${MADE_WITH}\n\n`) };
    if (!forPrompt || expandFull?.has(skill.id) || !stockCopy(skill)) return skill;
    return onDemand(skill);
  });
}
