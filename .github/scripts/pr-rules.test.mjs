import assert from "node:assert/strict";
import test from "node:test";
import { changelogProblems, codenameFingerprint, looksEarlyAccess, mentionsPrivateModel, pullRequestProblems, toolCredits } from "./pr-rules.mjs";

const fingerprints = new Set([codenameFingerprint("fictional")]);

test("protects known private names across case and version variations, without matching other words", () => {
  for (const text of ["Fictional", "maker-FICTIONAL-alpha", "fictional2", "client_fictional_1.2", "useFictionalProvider", "FictionalClient"]) {
    assert.equal(mentionsPrivateModel(text, fingerprints), true, text);
  }
  for (const text of ["nonfictional", "fictionally", "Maker Family 5.2", "zeta-9"]) {
    assert.equal(mentionsPrivateModel(text, fingerprints), false, text);
  }
});

test("finds ids shaped like early-access models without a private list", () => {
  // Joined here, so this file passes the check it tests.
  const id = ["fictional", "alpha"].join("-"), eap = ["maker-fictional", "eap"].join("-");
  for (const text of [`model: "${id}"`, `['${eap}[1m]']`, `\`${id}\``]) assert.equal(looksEarlyAccess(text, { code: true }), true, text);
  for (const text of ['className="is-alpha"', '"anthropic-beta"', "// premultiplied-alpha", '"sample-model"', "early-access"]) {
    assert.equal(looksEarlyAccess(text, { code: true }), false, text);
  }
  assert.equal(looksEarlyAccess(`Measured with ${id} at high`), true);
  assert.equal(looksEarlyAccess("Fix the early-access update channel"), false);
  assert.deepEqual(pullRequestProblems({ title: `Try ${id}`, addedLines: `+const model = "${id}";` }),
    ["The diff mentions an early-access model.", "The title mentions an early-access model."]);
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

test("allows public names in code and pull requests, including price refreshes", () => {
  const request = { title: "Support Maker Family 4.5", branch: "fix/maker-family-4-5", body: "Added zeta-9.",
    commits: [{ sha: "a".repeat(40), message: "Add zeta-9" }], addedLines: "+Maker Family 4.5", fingerprints };
  for (const path of ["apps/server/src/repo/modelPrices.generated.ts", "apps/web/src/settings.ts"]) {
    assert.deepEqual(pullRequestProblems({ ...request, changes: [{ status: "M", path }] }), []);
  }
});

test("lets a change remove a private name", () => {
  assert.deepEqual(pullRequestProblems({ changes: [{ status: "D", path: "fictional.md" }], fingerprints }), []);
});

test("checks private names in paths, added lines, PR text and every commit without echoing them", () => {
  const problems = pullRequestProblems({ title: "Support Fictional 9", branch: "fix/fictional-alpha",
    body: "Generated with Fictional", addedLines: "+const label = 'Fictional';",
    changes: [{ status: "A", path: "changelog/fictional.md" }],
    commits: [{ sha: "a".repeat(40), message: "First change" },
      { sha: "b".repeat(40), message: "Co-Authored-By: Fictional <noreply@example.com>" }], fingerprints });
  assert.deepEqual(problems, [
    "A file name mentions an early-access model.",
    "The diff mentions an early-access model.",
    "The branch name mentions an early-access model.",
    "The title mentions an early-access model.",
    "The description mentions an early-access model.",
    "The description credits a tool. Remove the credit.",
    "Commit bbbbbbbbb mentions an early-access model.",
    "Commit bbbbbbbbb credits a tool. Remove the credit.",
  ]);
});
