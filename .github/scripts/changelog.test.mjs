import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { combineChangelogDays, combineChangelogMarkdown, dateFromFilename, readCombinedChangelog } from "./changelog.mjs";

test("infers a readable date heading from YYYY-MM-DD fragment filenames", () => {
  assert.equal(dateFromFilename("2026-12-05-fast-merges.md"), "December 5, 2026");
  assert.equal(dateFromFilename("changelog/2026-01-19-fix.md"), "January 19, 2026");
  assert.equal(dateFromFilename("README.md"), null);
});

test("merges fragment files with CHANGELOG.md newest-first, deduplicated, and skipping README", () => {
  const base = "# Changelog\n\nIntro line.\n\n## December 5, 2026\n\n- Existing change.\n\n## December 4, 2026\n\n- Older change.\n";
  const fragments = [
    { name: "README.md", content: "## December 9, 2026\n\n- Should be ignored.\n" },
    { name: "2026-12-05-b-second.md", content: "- Second fragment change.\n- Existing change.\n" },
    { name: "2026-12-06-next-day.md", content: "## December 6, 2026\n\n- Newer day change.\n" },
  ];
  const days = combineChangelogDays(base, fragments);
  assert.deepEqual(days, [
    { date: "December 6, 2026", changes: ["Newer day change."] },
    { date: "December 5, 2026", changes: ["Second fragment change.", "Existing change."] },
    { date: "December 4, 2026", changes: ["Older change."] },
  ]);

  const markdown = combineChangelogMarkdown(base, fragments);
  assert.match(markdown, /^# Changelog\n\nIntro line\.\n\n## December 6, 2026\n\n- Newer day change\./);
  assert.doesNotMatch(markdown, /Should be ignored/);
});

test("readCombinedChangelog reads CHANGELOG.md and changelog/*.md from disk", t => {
  const root = mkdtempSync(join(tmpdir(), "scarlet-changelog-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## December 4, 2026\n\n- Base item.\n");
  mkdirSync(join(root, "changelog"));
  writeFileSync(join(root, "changelog", "README.md"), "# Ignore me\n- Not a change.\n");
  writeFileSync(join(root, "changelog", "2026-12-05-new-feature.md"), "- Fragment item.\n");
  const combined = readCombinedChangelog(root);
  assert.match(combined, /## December 5, 2026\n\n- Fragment item\./);
  assert.match(combined, /## December 4, 2026\n\n- Base item\./);
  assert.doesNotMatch(combined, /Not a change/);
});
