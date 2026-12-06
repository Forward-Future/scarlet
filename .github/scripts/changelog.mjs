import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** Format a YYYY-MM-DD prefix from a fragment filename as "December 5, 2026", or null if not dated. */
export function dateFromFilename(filename) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[-_.].*)?\.md$/i.exec(basename(filename));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}

/** Parse a changelog or fragment markdown document into dated sections. */
export function parseChangelog(text, fallbackDate = null) {
  const days = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const date = /^##\s+(.+?)\s*$/.exec(line)?.[1];
    if (date) {
      current = { date, changes: [] };
      days.push(current);
      continue;
    }
    const change = /^[-*]\s+(.+?)\s*$/.exec(line)?.[1];
    if (!change) continue;
    if (!current && fallbackDate) {
      current = { date: fallbackDate, changes: [] };
      days.push(current);
    }
    current?.changes.push(change);
  }
  return days.filter(day => day.changes.length);
}

function dateSortKey(dateHeading) {
  const ts = Date.parse(dateHeading);
  return Number.isNaN(ts) ? null : ts;
}

/** Merge base changelog days with per-PR fragment documents, newest dates first and deduplicated. */
export function combineChangelogDays(baseText, fragments = []) {
  const baseDays = parseChangelog(baseText);
  const byDate = new Map();
  const order = [];
  const ensureDay = date => {
    let day = byDate.get(date);
    if (!day) {
      day = { date, changes: [], seen: new Set(), order: order.length };
      byDate.set(date, day);
      order.push(day);
    }
    return day;
  };

  // Fragments are ordered descending by filename so newer dated slugs sit at the top of their day.
  const sortedFragments = [...fragments]
    .filter(f => basename(f.name).toLowerCase() !== "readme.md")
    .sort((a, b) => basename(b.name).localeCompare(basename(a.name)));

  for (const fragment of sortedFragments) {
    const fallbackDate = dateFromFilename(fragment.name);
    for (const day of parseChangelog(fragment.content, fallbackDate)) {
      const target = ensureDay(day.date);
      for (const change of day.changes) {
        if (!target.seen.has(change)) {
          target.seen.add(change);
          target.changes.push(change);
        }
      }
    }
  }

  for (const day of baseDays) {
    const target = ensureDay(day.date);
    for (const change of day.changes) {
      if (!target.seen.has(change)) {
        target.seen.add(change);
        target.changes.push(change);
      }
    }
  }

  return order
    .filter(day => day.changes.length > 0)
    .sort((a, b) => {
      const ta = dateSortKey(a.date);
      const tb = dateSortKey(b.date);
      if (ta !== null && tb !== null && ta !== tb) return tb - ta;
      if (ta === null && tb !== null) return -1;
      if (ta !== null && tb === null) return 1;
      return a.order - b.order;
    })
    .map(({ date, changes }) => ({ date, changes }));
}

function extractHeader(baseText) {
  const match = /^([\s\S]*?)(?=^##\s+)/m.exec(baseText);
  const header = (match ? match[1] : baseText).trimEnd();
  return header || "# Changelog";
}

/** Combine CHANGELOG.md text and fragment entries into one standard CHANGELOG.md markdown string. */
export function combineChangelogMarkdown(baseText, fragments = []) {
  const days = combineChangelogDays(baseText, fragments);
  const header = extractHeader(baseText);
  if (days.length === 0) return `${header}\n`;
  const sections = days.map(day => `## ${day.date}\n\n${day.changes.map(c => `- ${c}`).join("\n")}`);
  return `${header}\n\n${sections.join("\n\n")}\n`;
}

/** Read CHANGELOG.md + changelog/*.md from a repository root and return the combined markdown. */
export function readCombinedChangelog(repoRoot) {
  const basePath = join(repoRoot, "CHANGELOG.md");
  const baseText = existsSync(basePath) ? readFileSync(basePath, "utf8") : "# Changelog\n";
  const dir = join(repoRoot, "changelog");
  const fragments = [];
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir)) {
      if (!entry.toLowerCase().endsWith(".md") || entry.toLowerCase() === "readme.md") continue;
      fragments.push({ name: entry, content: readFileSync(join(dir, entry), "utf8") });
    }
  }
  return combineChangelogMarkdown(baseText, fragments);
}
