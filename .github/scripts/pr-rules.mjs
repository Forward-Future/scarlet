/**
 * Checks a pull request against the rules of AGENTS.md that a tool can decide, so they don't rest on whoever opens
 * or lands it remembering to look:
 *
 * - Keep private early-access codenames out of the diff and pull request. Public model names are fine. The private list
 *   stays on the maintainer's computers. Everywhere else an id shaped like an early-access one is caught.
 * - No tool credits in the branch name, commit messages, pull request title or description.
 * - CHANGELOG.md isn't edited in a pull request: a change adds its own file in changelog/, named
 *   `YYYY-MM-DD-short-slug.md`, with a line an editor can read. A file already there keeps its words.
 *
 * In CI the pull request's own values arrive by environment (pr-rules.yml). Run by hand before pushing, with no
 * environment, it checks this branch against origin/main: `node .github/scripts/pr-rules.mjs`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dateFromFilename, parseChangelog } from "./changelog.mjs";

// Even a public hash of a short codename would let someone verify guesses.
// Keep this list in the maintainer's private checkout, away from untrusted PR jobs.
function localFingerprints(git) {
  try {
    return new Set(git("config", "--local", "--get-all", "scarlet.earlyAccessFingerprint").trim().split(/\s+/));
  } catch (error) {
    if (error.status === 1) return new Set(); // No private list on this checkout.
    throw error;
  }
}

export function codenameFingerprint(word) {
  return createHash("sha256").update("scarlet:early-access:" + word.toLowerCase()).digest("hex");
}

export function mentionsPrivateModel(text, fingerprints) {
  if (!fingerprints?.size) return false;
  const words = new Set(text.match(/[a-z]+/gi));
  for (const word of words) {
    if (fingerprints.has(codenameFingerprint(word))) return true;
    // Source identifiers also join words in camelCase and PascalCase.
    for (const part of word.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) {
      if (part !== word && fingerprints.has(codenameFingerprint(part))) return true;
    }
  }
  return false;
}

const EARLY_ACCESS_ID = String.raw`(?!is-)[a-z][a-z0-9.]*(?:-[a-z0-9.]+)*-(?:alpha|eap)(?:\[1m\])?`;
const QUOTED_EARLY_ACCESS_ID = new RegExp(`(["'\`])${EARLY_ACCESS_ID}\\1`, "i");
const BARE_EARLY_ACCESS_ID = new RegExp(`(?<![\\w.-])${EARLY_ACCESS_ID}(?![\\w-])`, "i");

/**
 * Whether text holds a model id shaped like an early-access one: a name ending in alpha or eap. It needs no private
 * list, so it also covers a computer that has none. In code only a whole quoted string counts, never prose or a color.
 */
export function looksEarlyAccess(text, { code = false } = {}) {
  return (code ? QUOTED_EARLY_ACCESS_ID : BARE_EARLY_ACCESS_ID).test(text);
}

/** Lines that credit a tool for the work: a "Generated with" line, or a co-author who is nobody's own address. */
export function toolCredits(text) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(line =>
    /^(?:\p{Extended_Pictographic}\s*)?generated (?:with|by)\b/iu.test(line) ||
    (/^co-authored-by:/i.test(line) && /<[^<>@]*\bnoreply@(?!users\.noreply\.github\.com>)[^<>]+>/i.test(line)));
}

/** What a changed file breaks of the changelog's rules. `changes` are `{ status, path, content }` from the diff. */
export function changelogProblems(changes) {
  const problems = [];
  for (const { status, path, content } of changes) {
    if (path === "CHANGELOG.md") {
      problems.push("CHANGELOG.md is edited. Add a file in changelog/ instead (changelog/README.md), so two pull requests never collide there.");
      continue;
    }
    const name = /^changelog\/([^/]+)$/.exec(path)?.[1];
    if (!name || name === "README.md") continue;
    if (status === "M") {
      problems.push(`${path} changes a line that was already written. The updater tells what an update brings by its lines, so they keep their words: add a new file.`);
    } else if (status === "A") {
      if (!/^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(name) || !dateFromFilename(name)) {
        problems.push(`${path} isn't named YYYY-MM-DD-short-slug.md.`);
      } else if (!parseChangelog(content ?? "", dateFromFilename(name)).length) {
        problems.push(`${path} has no "- " line saying what changed.`);
      }
    }
  }
  return problems;
}

/** Do not repeat a private name in a diagnostic, even if it appears in a path or tool credit. */
export function pullRequestProblems({ title = "", body = "", branch = "", commits = [], changes = [], addedLines = "", fingerprints }) {
  const problems = [];
  const safePaths = changes.filter(change => change.status === "D" || !mentionsPrivateModel(change.path, fingerprints));
  if (safePaths.length !== changes.length) problems.push("A file name mentions an early-access model.");
  problems.push(...changelogProblems(safePaths));
  if (mentionsPrivateModel(addedLines, fingerprints) || looksEarlyAccess(addedLines, { code: true })) problems.push("The diff mentions an early-access model.");
  const places = [
    ["The branch name", branch],
    ["The title", title],
    ["The description", body],
    ...commits.map(({ sha, message }) => [`Commit ${sha.slice(0, 9)}`, message]),
  ];
  for (const [place, text] of places) {
    if (mentionsPrivateModel(text, fingerprints) || looksEarlyAccess(text)) problems.push(`${place} mentions an early-access model.`);
    if (toolCredits(text).length) problems.push(`${place} credits a tool. Remove the credit.`);
  }
  return problems;
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const base = process.env.PR_BASE_SHA || "origin/main";
  const head = process.env.PR_HEAD_SHA || "HEAD";
  const branch = process.env.PR_BRANCH ?? git("rev-parse", "--abbrev-ref", "HEAD").trim();

  const changes = git("diff", "--name-status", "--no-renames", `${base}...${head}`).split("\n").filter(Boolean).map(line => {
    const [status, path] = line.split("\t");
    const content = status === "A" && path.startsWith("changelog/") ? git("show", `${head}:${path}`) : undefined;
    return { status, path, content };
  });
  const commits = git("log", "--no-merges", "--format=%H%x00%B%x01", `${base}..${head}`).split("\x01")
    .map(entry => entry.trim()).filter(Boolean).map(entry => {
      const [sha, message] = entry.split("\x00");
      return { sha, message };
    });
  const fingerprints = localFingerprints(git);
  const addedLines = git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", `${base}...${head}`)
    .split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++ ")).join("\n");
  const problems = pullRequestProblems({
    title: process.env.PR_TITLE, body: process.env.PR_BODY, branch: branch === "HEAD" ? "" : branch, commits, changes, addedLines, fingerprints,
  });

  if (!fingerprints.size) console.log("No private list configured: only names shaped like early-access models were checked. Review the rest by hand.");
  if (!problems.length) {
    console.log(`Pull request rules: nothing to fix (${commits.length} commit(s), ${changes.length} changed file(s)).`);
    return;
  }
  console.error(`Pull request rules: ${problems.length} to fix (AGENTS.md says why).\n`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
