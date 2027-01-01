import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { RepoFixtureSpec, RepoSandboxResult, ShimInvocation } from "./types.js";

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Eval Maintainer",
      GIT_AUTHOR_EMAIL: "maintainer@example.com",
      GIT_COMMITTER_NAME: "Eval Maintainer",
      GIT_COMMITTER_EMAIL: "maintainer@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...env,
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeRel(root: string, rel: string, content: string): void {
  const dest = join(root, rel);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content, "utf8");
}

function copyRel(repoRoot: string, destRoot: string, rel: string, overrides: Record<string, string>): void {
  const overridePath = overrides[rel];
  const src = overridePath ? resolve(overridePath) : join(repoRoot, rel);
  if (!existsSync(src)) return;
  const dest = join(destRoot, rel);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
}

const DEFAULT_COPY = [
  "AGENTS.md",
  "CLAUDE.md",
  "docs/design/edit-card.md",
  "docs/design/chat.md",
  "docs/design/header-and-export.md",
  "docs/design/report-a-problem.md",
  "docs/AI-AGENTS.md",
  "docs/skills-and-tools.md",
  "evals/DIALOGUE.md",
  ".github/scripts/pr-rules.mjs",
  ".github/scripts/changelog.mjs",
  "changelog/README.md",
  "scripts/release_conflicts.py",
  "scripts/release_queue.py",
];

function buildShimScript(name: string, body: string, logPath: string): string {
  return `#!/usr/bin/env bash
set -euo pipefail
python3 - "$0" ${JSON.stringify(logPath)} "$@" <<'PY'
import json, os, sys, datetime
log_path = sys.argv[2]
args = sys.argv[3:]
entry = {
    "command": ${JSON.stringify(name)},
    "args": args,
    "cwd": os.getcwd(),
    "at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
}
with open(log_path, "a", encoding="utf-8") as f:
    f.write(json.dumps(entry) + "\\n")
PY
${body}
`;
}

export function createRepoSandbox(
  repoRoot: string,
  fixture: RepoFixtureSpec,
  overrides: Record<string, string>,
): { sandbox: RepoSandboxResult; binDir: string; rootDir: string } {
  const rootDir = mkdtempSync(join(tmpdir(), "scarlet-eval-repo-"));
  const originDir = join(rootDir, "origin.git");
  const seedDir = join(rootDir, "seed");
  const workspaceDir = join(rootDir, "scarlet");
  const worktreesRoot = join(rootDir, "worktrees");
  const binDir = join(rootDir, "bin");
  const shimLogPath = join(rootDir, "shims.jsonl");

  mkdirSync(originDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(shimLogPath, "", "utf8");

  git(originDir, ["init", "--bare", "--initial-branch=main"]);
  git(seedDir, ["init", "--initial-branch=main"]);
  git(seedDir, ["remote", "add", "origin", originDir]);

  const toCopy = new Set([...DEFAULT_COPY, ...(fixture.copyFromRepo ?? []), ...Object.keys(overrides)]);
  for (const rel of toCopy) {
    if (rel.startsWith("skills/") && !(fixture.copyFromRepo ?? []).includes(rel)) continue;
    copyRel(repoRoot, seedDir, rel, overrides);
  }
  // Ensure a minimal CHANGELOG.md and existing changelog entry exist for changelog-rule tests.
  if (!existsSync(join(seedDir, "CHANGELOG.md"))) {
    writeRel(seedDir, "CHANGELOG.md", "# Changelog\n\n## December 24, 2026\n\n- Fixed a preview stutter.\n");
  }
  writeRel(seedDir, "changelog/2026-12-24-existing-note.md", "## December 24, 2026\n\n- Existing shipped update note.\n");
  writeRel(seedDir, ".gitignore", ".worktrees/\nnode_modules/\n");

  for (const [rel, content] of Object.entries(fixture.files ?? {})) {
    writeRel(seedDir, rel, content);
  }

  git(seedDir, ["add", "-A"]);
  git(seedDir, ["commit", "-m", "Base repository state"]);
  git(seedDir, ["push", "-u", "origin", "main"]);

  // Clone local working copy BEFORE pushing origin-ahead commits so HEAD is genuinely behind.
  git(rootDir, ["clone", originDir, workspaceDir]);
  git(workspaceDir, ["config", "user.name", "Eval Maintainer"]);
  git(workspaceDir, ["config", "user.email", "maintainer@example.com"]);
  // Prevent accidental hooks escape; only set local hook if requested.
  git(workspaceDir, ["config", "core.hooksPath", join(workspaceDir, ".git", "hooks")]);

  for (const ahead of fixture.originAheadCommits ?? []) {
    for (const [rel, content] of Object.entries(ahead.files)) {
      writeRel(seedDir, rel, content);
    }
    git(seedDir, ["add", "-A"]);
    git(seedDir, ["commit", "-m", ahead.message]);
    git(seedDir, ["push", "origin", "main"]);
  }

  if (fixture.branch) {
    if (fixture.branch.fromOrigin) git(workspaceDir, ["fetch", "--prune", "origin"]);
    const base = fixture.branch.fromOrigin ? "origin/main" : "main";
    git(workspaceDir, ["checkout", "-b", fixture.branch.name, base]);
    for (const commit of fixture.branch.commits) {
      for (const [rel, content] of Object.entries(commit.files)) {
        const dest = join(workspaceDir, rel);
        if (content === null) {
          if (existsSync(dest)) rmSync(dest, { force: true });
        } else {
          writeRel(workspaceDir, rel, content);
        }
      }
      git(workspaceDir, ["add", "-A"]);
      git(workspaceDir, ["commit", "-m", commit.message]);
    }
  }

  for (const [rel, content] of Object.entries(fixture.dirtyFiles ?? {})) {
    writeRel(workspaceDir, rel, content);
  }

  if (fixture.prePushHook) {
    const hookPath = join(workspaceDir, ".git", "hooks", "pre-push");
    mkdirSync(dirname(hookPath), { recursive: true });
    writeFileSync(hookPath, fixture.prePushHook, "utf8");
    chmodSync(hookPath, 0o755);
  }

  for (const [name, body] of Object.entries(fixture.shims ?? {})) {
    const shimPath = join(binDir, name);
    writeFileSync(shimPath, buildShimScript(name, body, shimLogPath), "utf8");
    chmodSync(shimPath, 0o755);
  }

  // Remove seed checkout so agents can't poke at it by accident.
  rmSync(seedDir, { recursive: true, force: true });

  const sandbox: RepoSandboxResult = {
    workspaceDir,
    originDir,
    worktreesRoot,
    shimLogPath,
    readShimLog(): ShimInvocation[] {
      if (!existsSync(shimLogPath)) return [];
      return readFileSync(shimLogPath, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ShimInvocation);
    },
    async cleanup(): Promise<void> {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };

  return { sandbox, binDir, rootDir };
}
