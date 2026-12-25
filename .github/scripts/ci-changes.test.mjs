import assert from "node:assert/strict";
import test from "node:test";
import { allFalse, allTrue, classifyChanges } from "./ci-changes.mjs";

test("fails open on empty input, root config, workflow edits, and unknown files", () => {
  for (const files of [[], ["package.json"], ["pnpm-lock.yaml"], [".github/workflows/ci.yml"], ["scripts/foo.py"], ["test/parts.ts"], ["apps/desktop/scripts/build-net.mjs"], ["samples/first-project/a.json"], ["unknown/file.ts"]]) {
    assert.deepEqual(classifyChanges(files), allTrue(), JSON.stringify(files));
  }
});

test("docs, changelog, and markdown-only edits skip all heavy CI scopes except AGENTS.md and docs/design/", () => {
  assert.deepEqual(classifyChanges(["README.md", "docs/development.md", "changelog/2026-12-25-foo.md"]), allFalse());
  assert.deepEqual(classifyChanges(["AGENTS.md"]), { ...allFalse(), server: true, macos: true });
  assert.deepEqual(classifyChanges(["docs/design/chat.md"]), { ...allFalse(), server: true, macos: true });
});

test("web-only edit runs only web and macOS", () => {
  assert.deepEqual(classifyChanges(["apps/web/src/App.tsx", "changelog/2026-12-25-ui.md"]), {
    ...allFalse(), web: true, macos: true,
  });
});

test("rust-only edit skips JS suites except tauri.conf.json which also affects web", () => {
  assert.deepEqual(classifyChanges(["apps/desktop/src-tauri/src/lib.rs"]), {
    ...allFalse(), rust: true, macos: true,
  });
  assert.deepEqual(classifyChanges(["apps/desktop/src-tauri/tauri.conf.json"]), {
    ...allFalse(), rust: true, web: true, macos: true,
  });
});

test("server, skills, render, shared, timeline, python, and evals map to the right dependents", () => {
  assert.deepEqual(classifyChanges(["skills/edit/SKILL.md"]), {
    ...allFalse(), web: true, server: true, other: true, macos: true,
  });
  assert.deepEqual(classifyChanges(["packages/render/src/graphic.ts"]), {
    ...allFalse(), render: true, server: true, other: true, macos: true,
  });
  assert.deepEqual(classifyChanges(["packages/shared/src/index.ts"]), {
    ...allFalse(), web: true, server: true, other: true, macos: true,
  });
  assert.deepEqual(classifyChanges(["packages/timeline/src/index.ts"]), {
    ...allFalse(), web: true, render: true, server: true, other: true, macos: true,
  });
  assert.deepEqual(classifyChanges(["integrations/transcription/crisperwhisper/install.py"]), {
    ...allFalse(), python: true, other: true, macos: true,
  });
  assert.deepEqual(classifyChanges(["evals/test/score.test.ts"]), {
    ...allFalse(), other: true, macos: true,
  });
});
