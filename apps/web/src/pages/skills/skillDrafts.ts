import { skillSummary, type Skill, type SkillVersion } from "@scarlet/shared";
import { composeSkill, slugify, type SplitSkill } from "../../lib/frontmatter";
import { normalizeSkillLines } from "../../components/agent/SkillFind";
import { appLog, errorName } from "../../lib/appLog";

/**
 * Unsaved edits as they are kept on this computer, with the version of the skill they were made on. `whole` says the
 * page had read the summary whole. An earlier version read just the first line of one written over several.
 */
export interface Draft { name?: string; description?: string; body: string; enabled?: boolean; version?: number; whole?: true }

/** A skill as it is saved, with its history. */
export interface SavedSkill { skill: Skill; versions: SkillVersion[] }

const isDraft = (draft: unknown): draft is Draft => !!draft && typeof (draft as Draft).body === "string";

// Said once a session each: a draft is written on every keystroke.
const warned = new Set<string>();
function warnOnce(event: "draft-not-saved" | "draft-unreadable", err: unknown) {
  if (warned.has(event)) return;
  warned.add(event);
  appLog("error", event, { kind: "skill", name: errorName(err) }, { level: "warn" });
}

function stored(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch (err) {
    warnOnce("draft-unreadable", err);
    return null;
  }
}

export function readDraft(key: string): Draft | null {
  const draft = stored(key);
  return isDraft(draft) ? draft : null;
}

/** The sets of edits that wait beside the page, the latest first. */
export function readKept(key: string): Draft[] {
  const all = stored(key);
  return Array.isArray(all) ? all.filter(isDraft) : [];
}

export function writeDraft(key: string, kept: Draft | Draft[] | null) {
  try {
    if (!kept || (Array.isArray(kept) && !kept.length)) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(kept));
  } catch (err) { warnOnce("draft-not-saved", err); /* Storage is optional. */ }
}

/** The summary of unsaved edits. Where an earlier version read only part of the one in the header they were made on, that one whole. */
export function draftSummary({ description = "", version, whole }: Draft, saved?: SavedSkill) {
  if (whole || !saved) return description;
  return skillSummary({ description, content: saved.versions.find(v => v.version === version)?.content ?? saved.skill.content });
}

/** Compare what the page holds using the textarea's line endings. */
export const pageOf = (name: string, description: string, body: string, enabled: boolean, original?: SplitSkill) =>
  JSON.stringify([name, enabled, normalizeSkillLines(composeSkill({ name: slugify(name) || name, description }, body, original))]);
