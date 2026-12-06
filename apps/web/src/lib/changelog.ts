import source from "../../../../CHANGELOG.md?raw";

const fragmentModules = import.meta.glob("../../../../changelog/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** One day of the changelog: its heading as written ("November 14, 2026") and its lines, newest first. */
export interface ChangelogDay { date: string; changes: string[] }

/** Format a YYYY-MM-DD prefix from a fragment filename as "December 5, 2026", or null if not dated. */
export function dateFromChangelogFilename(path: string): string | null {
  const base = path.split(/[/\\]/).pop() ?? path;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[-_.].*)?\.md$/i.exec(base);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}

/** The days of a CHANGELOG.md, newest first. A `## ` heading starts a day and each `- ` line under it is one change. */
export function parseChangelog(text: string, fallbackDate: string | null = null): ChangelogDay[] {
  const days: ChangelogDay[] = [];
  let current: ChangelogDay | null = null;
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

function dateSortKey(dateHeading: string): number | null {
  const ts = Date.parse(dateHeading);
  return Number.isNaN(ts) ? null : ts;
}

/** Merge CHANGELOG.md with per-PR fragment files from changelog/, newest dates first and deduplicated. */
export function combineChangelog(baseText: string, fragments: Record<string, string> = {}): ChangelogDay[] {
  const byDate = new Map<string, { date: string; changes: string[]; seen: Set<string>; order: number }>();
  const order: Array<{ date: string; changes: string[]; seen: Set<string>; order: number }> = [];
  const ensureDay = (date: string) => {
    let day = byDate.get(date);
    if (!day) {
      day = { date, changes: [], seen: new Set(), order: order.length };
      byDate.set(date, day);
      order.push(day);
    }
    return day;
  };

  const entries = Object.entries(fragments)
    .filter(([path]) => (path.split(/[/\\]/).pop() ?? path).toLowerCase() !== "readme.md")
    .sort(([a], [b]) => (b.split(/[/\\]/).pop() ?? b).localeCompare(a.split(/[/\\]/).pop() ?? a));

  for (const [path, content] of entries) {
    const fallbackDate = dateFromChangelogFilename(path);
    for (const day of parseChangelog(content, fallbackDate)) {
      const target = ensureDay(day.date);
      for (const change of day.changes) {
        if (!target.seen.has(change)) {
          target.seen.add(change);
          target.changes.push(change);
        }
      }
    }
  }

  for (const day of parseChangelog(baseText)) {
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

/** What this build of Scarlet says changed, up to and including itself. */
export const CHANGELOG: ChangelogDay[] = combineChangelog(source, fragmentModules);

/** The changes a newer build's changelog lists that this build's doesn't, newest first. */
export function changesSince(next: ChangelogDay[], current: ChangelogDay[] = CHANGELOG): string[] {
  const known = new Set(current.flatMap(day => day.changes));
  return next.flatMap(day => day.changes).filter(change => !known.has(change));
}

/** A changelog line with its `code` spans and **bold** marks dropped, for plain text. */
export function plainChange(change: string): string {
  return change.replace(/\*\*(.+?)\*\*|`(.+?)`/g, (_, bold, code) => bold ?? code);
}
