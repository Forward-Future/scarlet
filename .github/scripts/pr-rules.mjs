/**
 * Checks a pull request against the rules of AGENTS.md that a tool can decide, so they don't rest on whoever opens
 * or lands it remembering to look:
 *
 * - No AI model is named or credited in the branch name, the commit messages, or the pull request's title and text.
 *   The names come from the price list Scarlet ships (modelPrices.generated.ts), so this file names none itself and
 *   a new model is covered once it is priced.
 * - CHANGELOG.md isn't edited in a pull request: a change adds its own file in changelog/, named
 *   `YYYY-MM-DD-short-slug.md`, with a line an editor can read. A file already there keeps its words.
 *
 * In CI the pull request's own values arrive by environment (pr-rules.yml). Run by hand before pushing, with no
 * environment, it checks this branch against origin/main: `node .github/scripts/pr-rules.mjs`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dateFromFilename, parseChangelog } from "./changelog.mjs";

const PRICE_LIST = "apps/server/src/repo/modelPrices.generated.ts";
const BETWEEN = "[-._ ]?";
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What a model can be called, from the ids in the price list. An id is a name and then a version
 * (`maker-family-4-5-20260101`): any version of that name counts, written with dashes, dots or spaces, and so does
 * the name alone when it is more than one word. An id with no number in it is ordinary words and is left out.
 */
export function modelPatterns(priceListSource) {
  const sources = new Set();
  for (const [, id] of priceListSource.matchAll(/^\s*"([^"]+)":\s*\{/gm)) {
    if (!/\d/.test(id)) continue;
    const parts = id.toLowerCase().split(/[-.]/);
    const version = parts.findIndex(part => /^\d/.test(part));
    if (version === 0) continue;
    if (version < 0) {
      // No version of its own (a letter and a number as one word): only the id as written.
      sources.add(parts.map(escape).join(BETWEEN));
      continue;
    }
    const name = parts.slice(0, version).map(escape);
    sources.add(`${name.join(BETWEEN)}${BETWEEN}\\d[\\d.]*(?:[-. ]\\d+)*`);
    if (name.length > 1) sources.add(name.join("[-._ ]"));
  }
  return [...sources].sort().map(source => new RegExp(`(?<![a-z0-9])${source}(?![a-z0-9])`, "i"));
}

/** The model names a text holds, as written there. */
export function modelNames(text, patterns) {
  const found = new Set();
  for (const line of text.split(/\r?\n/)) {
    for (const pattern of patterns) {
      const match = pattern.exec(line)?.[0];
      if (match) found.add(match.trim());
    }
  }
  // A longer name already says the shorter one inside it.
  return [...found].filter(name => ![...found].some(other => other !== name && other.includes(name)));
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

/**
 * Everything the pull request breaks. `changes` are its changed files, `commits` its own commits (`{ sha, message }`).
 * A pull request that only refreshes the generated price list lists the models it priced, and is let through for it.
 */
export function pullRequestProblems({ title = "", body = "", branch = "", commits = [], changes = [], patterns }) {
  const problems = changelogProblems(changes);
  if (changes.length && changes.every(change => change.path === PRICE_LIST)) return problems;
  const places = [
    ["The branch name", branch],
    ["The title", title],
    ["The description", body],
    ...commits.map(({ sha, message }) => [`Commit ${sha.slice(0, 9)}`, message]),
  ];
  for (const [place, text] of places) {
    const names = modelNames(text, patterns);
    if (names.length) problems.push(`${place} names a model (${names.map(name => `“${name}”`).join(", ")}). Models aren't named in a pull request.`);
    for (const line of toolCredits(text)) problems.push(`${place} credits a tool (“${line}”). Take the line out.`);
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
  const patterns = modelPatterns(readFileSync(join(root, PRICE_LIST), "utf8"));
  const problems = pullRequestProblems({
    title: process.env.PR_TITLE, body: process.env.PR_BODY, branch: branch === "HEAD" ? "" : branch, commits, changes, patterns,
  });

  if (!problems.length) {
    console.log(`Pull request rules: nothing to fix (${commits.length} commit(s), ${changes.length} changed file(s)).`);
    return;
  }
  console.error(`Pull request rules: ${problems.length} to fix (AGENTS.md says why).\n`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
