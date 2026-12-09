import assert from "node:assert/strict";
import test from "node:test";
import { changelogProblems, modelNames, modelPatterns, pullRequestProblems, toolCredits } from "./pr-rules.mjs";

// A made-up price list in the shape of the generated one: no real model is named in this file either.
const PRICES = `export const MODEL_PRICES_SNAPSHOT = {
  models: {
    "maker-family-4-5": {"rates":[1,2]},
    "maker-family-4-5-20260101": {"rates":[1,2]},
    "zeta-9.1-quick": {"rates":[1,2]},
    "q7": {"rates":[1,2]},
    "plain-words-latest": {"rates":[1,2]},
  },
};`;
const patterns = modelPatterns(PRICES);
const PRICE_LIST = "apps/server/src/repo/modelPrices.generated.ts";

test("finds a model by its id, its spoken name, another version, and its family alone", () => {
  assert.deepEqual(modelNames("Run it with maker-family-4-5 at medium effort", patterns), ["maker-family-4-5"]);
  assert.deepEqual(modelNames("Co-Authored-By: Maker Family 5.2 <noreply@example.com>", patterns), ["Maker Family 5.2"]);
  assert.deepEqual(modelNames("Tested on Zeta 12", patterns), ["Zeta 12"]);
  assert.deepEqual(modelNames("The Maker Family model said so", patterns), ["Maker Family"]);
  assert.deepEqual(modelNames("Scored with q7", patterns), ["q7"]);
});

test("leaves ordinary words alone", () => {
  for (const text of [
    "Fix the plain words latest check",
    "A maker of things and a family of four",
    "Zeta the cat",
    "Bump seq7 and q70",
    "Sign in with the makers' own plan",
  ]) assert.deepEqual(modelNames(text, patterns), [], text);
});

test("finds a line that credits a tool, and leaves a person's co-author line", () => {
  assert.deepEqual(toolCredits("Fix it\n\n🤖 Generated with [A Tool](https://example.com)\nCo-Authored-By: Helper <noreply@example.com>"),
    ["🤖 Generated with [A Tool](https://example.com)", "Co-Authored-By: Helper <noreply@example.com>"]);
  assert.deepEqual(toolCredits("Fix it\n\nCo-authored-by: A Person <123+person@users.noreply.github.com>\nCo-authored-by: B <b@example.com>"), []);
  assert.deepEqual(toolCredits("The thumbnails are generated with FFmpeg"), []);
});

test("holds the changelog to one new, named, readable file a change", () => {
  assert.deepEqual(changelogProblems([
    { status: "A", path: "changelog/2026-12-08-faster-export.md", content: "## December 8, 2026\n\n- Export is faster.\n" },
    { status: "A", path: "changelog/2026-12-08-no-heading.md", content: "- Export is faster.\n" },
    { status: "M", path: "changelog/README.md" },
    { status: "D", path: "changelog/2026-12-01-reverted.md" },
    { status: "M", path: "apps/web/src/lib/changelog.ts" },
  ]), []);
  const problems = changelogProblems([
    { status: "M", path: "CHANGELOG.md" },
    { status: "M", path: "changelog/2026-12-01-older.md" },
    { status: "A", path: "changelog/faster-export.md", content: "- Export is faster.\n" },
    { status: "A", path: "changelog/2026-13-40-bad-date.md", content: "- Export is faster.\n" },
    { status: "A", path: "changelog/2026-12-08-empty.md", content: "Export is faster.\n" },
  ]);
  assert.equal(problems.length, 5);
  assert.match(problems[0], /^CHANGELOG\.md is edited/);
  assert.match(problems[1], /already written/);
  assert.match(problems[2], /isn't named/);
  assert.match(problems[3], /isn't named/);
  assert.match(problems[4], /no "- " line/);
});

test("checks the branch, the title, the description and every commit", () => {
  const clean = { title: "Make export faster", body: "Renders only what changed.", branch: "fix/faster-export",
    commits: [{ sha: "a".repeat(40), message: "Make export faster\n\nRenders only what changed." }],
    changes: [{ status: "M", path: "apps/server/src/export.ts" }], patterns };
  assert.deepEqual(pullRequestProblems(clean), []);

  const problems = pullRequestProblems({ ...clean, title: "Make export faster with zeta-9", branch: "fix/maker-family-export",
    body: "Faster.\n\nGenerated with A Tool",
    commits: [{ sha: "b".repeat(40), message: "Faster\n\nCo-Authored-By: Maker Family 4.5 <noreply@example.com>" }] });
  assert.deepEqual(problems.map(problem => problem.split(" (")[0]), [
    "The branch name names a model", "The title names a model", "The description credits a tool",
    "Commit bbbbbbbbb names a model", "Commit bbbbbbbbb credits a tool",
  ]);
});

test("lets the price list's own refresh name the models it priced", () => {
  const refresh = { title: "Update model prices", body: "Added: maker-family-4-5", branch: "prices", commits: [], patterns };
  assert.deepEqual(pullRequestProblems({ ...refresh, changes: [{ status: "M", path: PRICE_LIST }] }), []);
  assert.equal(pullRequestProblems({ ...refresh, changes: [{ status: "M", path: PRICE_LIST }, { status: "M", path: "README.md" }] }).length, 1);
});
