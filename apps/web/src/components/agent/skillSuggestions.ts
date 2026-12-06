import { skillRuns } from "@scarlet/shared";
import { splitFrontmatter } from "../../lib/frontmatter";
import type { SkillCommand } from "../../stores/skills";

/** Show starter skill suggestions while the editor has sent fewer than this many real editing requests. */
export const STARTER_REQUEST_LIMIT = 3;

const CATEGORY_ORDER = [
  "story and pacing",
  "sound",
  "picture and graphics",
  "delivery",
];

interface ParsedSkillMeta {
  skill: SkillCommand;
  category: string;
  gettingStarted: boolean;
  example: boolean;
  optedIn: boolean;
  optedOut: boolean;
  order: number;
  builtInRun: boolean;
}

function parseSuggestionFlag(raw: string | undefined): { optedIn: boolean; optedOut: boolean; order: number } {
  if (!raw) return { optedIn: false, optedOut: false, order: Infinity };
  const value = raw.trim().toLowerCase();
  if (!value) return { optedIn: false, optedOut: false, order: Infinity };
  if (value === "false" || value === "no" || value === "0") {
    return { optedIn: false, optedOut: true, order: Infinity };
  }
  if (value === "true" || value === "yes") {
    return { optedIn: true, optedOut: false, order: Infinity };
  }
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) {
    return { optedIn: true, optedOut: false, order: num };
  }
  return { optedIn: false, optedOut: false, order: Infinity };
}

function metaOf(skill: SkillCommand): ParsedSkillMeta {
  const { frontmatter } = splitFrontmatter(skill.content);
  const category = (frontmatter.category ?? "").trim().toLowerCase();
  const flag = parseSuggestionFlag(frontmatter.suggested ?? frontmatter.starter);
  return {
    skill,
    category,
    gettingStarted: category === "getting started" && !flag.optedOut,
    example: category === "examples",
    optedIn: flag.optedIn,
    optedOut: flag.optedOut,
    order: flag.order,
    builtInRun: skillRuns(skill).length > 0,
  };
}

function compareCurated(a: ParsedSkillMeta, b: ParsedSkillMeta): number {
  return (
    a.order - b.order ||
    Number(b.gettingStarted) - Number(a.gettingStarted) ||
    Number(!!b.skill.favorite) - Number(!!a.skill.favorite) ||
    Number(b.builtInRun) - Number(a.builtInRun) ||
    a.skill.name.localeCompare(b.skill.name)
  );
}

function compareFallback(a: ParsedSkillMeta, b: ParsedSkillMeta): number {
  return (
    Number(b.builtInRun) - Number(a.builtInRun) ||
    Number(!!b.skill.favorite) - Number(!!a.skill.favorite) ||
    a.skill.name.localeCompare(b.skill.name)
  );
}

/** Human-readable display label for a skill pill, reading optional `label:` frontmatter or humanizing its slug. */
export function skillDisplayLabel(skill: Pick<SkillCommand, "name" | "content">): string {
  const custom = splitFrontmatter(skill.content).frontmatter.label?.trim();
  if (custom) return custom;
  const words = skill.name.replace(/-/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : skill.name;
}

/**
 * Pick starter skills to suggest above the input box from the enabled library without naming any skill in code.
 *
 * Priority:
 * 1. Skills explicitly marked `suggested:` / `starter:` in frontmatter (numeric values set exact display order).
 * 2. Remaining skills in `category: Getting started` (so newly added starter workflows surface automatically).
 * 3. Diverse round-robin across editing categories (putting built-in command guides and favorites first) to reach `limit`.
 */
export function suggestedSkills(skills: readonly SkillCommand[], limit = 5): SkillCommand[] {
  if (!skills.length || limit <= 0) return [];
  const real = skills.filter(s => !s.alias);
  const pool = (real.length ? real : skills).map(metaOf);

  const tier1 = pool.filter(m => m.optedIn).sort(compareCurated);
  const tier2 = pool.filter(m => !m.optedIn && m.gettingStarted).sort(compareCurated);
  const curated = [...tier1, ...tier2];
  if (curated.length >= limit) {
    return curated.slice(0, limit).map(m => m.skill);
  }

  const pickedIds = new Set(curated.map(m => m.skill.id));
  const remaining = pool.filter(m => !pickedIds.has(m.skill.id) && !m.optedOut && (!m.example || !!m.skill.favorite));

  const buckets = new Map<string, ParsedSkillMeta[]>();
  for (const cat of CATEGORY_ORDER) buckets.set(cat, []);
  const otherCategories: string[] = [];
  for (const meta of remaining) {
    const key = meta.category || "__other__";
    if (!buckets.has(key)) {
      buckets.set(key, []);
      if (key !== "__other__") otherCategories.push(key);
    }
    buckets.get(key)!.push(meta);
  }
  otherCategories.sort((a, b) => a.localeCompare(b));
  const order = [...CATEGORY_ORDER, ...otherCategories, ...(buckets.has("__other__") ? ["__other__"] : [])];
  for (const list of buckets.values()) list.sort(compareFallback);

  const out: SkillCommand[] = curated.map(m => m.skill);
  let progressed = true;
  while (out.length < limit && progressed) {
    progressed = false;
    for (const key of order) {
      const next = buckets.get(key)?.shift();
      if (!next) continue;
      out.push(next.skill);
      progressed = true;
      if (out.length >= limit) break;
    }
  }
  return out;
}
