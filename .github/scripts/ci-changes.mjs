/**
 * Maps pull-request changed files to the CI scopes that could be affected.
 * Fails open (every scope true) on non-PR runs, empty/unreadable diffs, root/CI config edits, or unknown paths.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCOPES = ["web", "render", "server", "rust", "python", "other", "macos"];

export function allTrue() {
  return Object.fromEntries(SCOPES.map(scope => [scope, true]));
}

export function allFalse() {
  return Object.fromEntries(SCOPES.map(scope => [scope, false]));
}

const DOC_ONLY_ROOT = new Set(["LICENSE", "CODE_OF_CONDUCT.md", ".gitignore", ".env.example"]);

/** Classify a list of repo-relative POSIX paths into CI scopes. */
export function classifyChanges(files) {
  if (!Array.isArray(files) || files.length === 0) return allTrue();
  const out = allFalse();

  for (const raw of files) {
    const file = String(raw).replaceAll("\\", "/").replace(/^\.\//, "").trim();
    if (!file) continue;

    if (file === "AGENTS.md" || file.startsWith("docs/design/")) {
      // apps/server/src/codingInstructions.test.ts checks AGENTS.md size and docs/design/ listing.
      out.server = true;
      continue;
    }

    if (file.startsWith("skills/")) {
      out.web = true; // apps/web/src/lib/mock/fixtures.ts globs skills/*/SKILL.md.
      out.server = true;
      out.other = true; // skills/*.md are bundled into @scarlet/server; other runs smoke-headless.mjs.
      continue;
    }

    if (file.endsWith(".md") || file.startsWith("docs/") || file.startsWith("changelog/") || DOC_ONLY_ROOT.has(file)) {
      continue;
    }

    if (file.startsWith("apps/web/")) {
      out.web = true;
    } else if (file.startsWith("apps/server/")) {
      out.server = true;
      out.other = true; // linux-other/windows-other run smoke-headless.mjs against @scarlet/server.
    } else if (file.startsWith("apps/agent/") || file.startsWith("packages/mcp/") || file.startsWith("apps/desktop/net/")) {
      out.server = true;
      out.other = true;
    } else if (file.startsWith("packages/render/")) {
      out.render = true;
      out.server = true;
      out.other = true;
    } else if (file.startsWith("packages/shared/")) {
      out.web = true;
      out.server = true;
      out.other = true;
    } else if (file.startsWith("packages/timeline/")) {
      out.web = true;
      out.render = true;
      out.server = true;
      out.other = true;
    } else if (file === "apps/desktop/src-tauri/tauri.conf.json") {
      out.rust = true;
      out.web = true; // apps/web/vite.config.ts imports tauri.conf.json for __SCARLET_VERSION__.
    } else if (file.startsWith("apps/desktop/src-tauri/")) {
      out.rust = true;
    } else if (file.startsWith("integrations/transcription/")) {
      out.python = true;
      out.other = true;
    } else if (file.startsWith("evals/")) {
      out.other = true;
    } else if (file.startsWith("assets/")) {
      out.web = true;
      out.rust = true;
    } else {
      // Unknown, root config, .github/, scripts/, test/, samples/, apps/desktop/scripts/: fail open.
      return allTrue();
    }
  }

  out.macos = out.web || out.render || out.server || out.rust || out.python || out.other;
  return out;
}

function changedFilesFromMergeCommit() {
  const output = execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD^2"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return output.split(/\r?\n/).filter(Boolean);
}

function main() {
  let scopes;
  const eventName = process.env.GITHUB_EVENT_NAME || "";
  if (eventName !== "pull_request") {
    scopes = allTrue();
    console.log(`Event "${eventName}" is not pull_request; running all CI scopes.`);
  } else {
    try {
      const files = changedFilesFromMergeCommit();
      scopes = classifyChanges(files);
      console.log(`Classified ${files.length} changed file(s):`, JSON.stringify(scopes));
    } catch (error) {
      scopes = allTrue();
      console.log(`Could not diff PR merge parents (${error.message}); failing open with all CI scopes.`);
    }
  }

  const lines = SCOPES.map(scope => `${scope}=${scopes[scope]}`).join("\n") + "\n";
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
  else process.stdout.write(lines);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
