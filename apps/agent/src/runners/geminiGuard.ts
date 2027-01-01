/**
 * What keeps a Gemini run inside its sandbox beyond the permission handler: the configuration agy would load from
 * folders the model can write to is removed, and agy is told to hold back the tools it otherwise runs without asking.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { asRecord } from "./spawn.js";

/**
 * The folders agy loads hooks, plugins, MCP servers, skills and agents from (agy 1.6.7). Their hooks and MCP servers
 * run outside the sandbox, with all the user's access. agy reads them at the top of the task folder and at the top of
 * each conversation's own folder (`antigravity-cli/brain/<id>`), which its file tools and its shell write to unasked.
 */
const CONFIG_FOLDERS = [".agents", ".agent", "_agents", "_agent"];
/** Other folders agy, or an earlier agy, reads a workspace's settings from. */
const OTHER_FOLDERS = [".gemini", ".antigravitycli"];
/**
 * Files at the top of the task folder agy reads as rules (before agy 1.5.32 an include in one pulled in any file on the
 * disk), and the marks by which it finds a repository's root.
 */
const ROOT_ENTRIES = [
  "gemini.md", "agents.md", ".git", ".hg", ".jj", ".citc", ".repo",
  ".codeium.yaml", ".codeium.yml", "codeium.yaml", "codeium.yml",
];

/** A file's name as a file system that ignores case, and Windows, which drops trailing dots, spaces and streams, read it. */
function plainName(name: string): string {
  return name.toLowerCase().replace(/:.*$/s, "").replace(/[. ]+$/, "");
}

const isConfigFolder = (name: string) => CONFIG_FOLDERS.includes(name) || OTHER_FOLDERS.includes(name);

/** Whether a write to this path, given as its parts below the task folder, lands where agy loads configuration from. */
export function isGeminiConfigPath(parts: string[]): boolean {
  const names = parts.filter(Boolean).map(plainName);
  return names.some(isConfigFolder) || (names.length > 0 && ROOT_ENTRIES.includes(names[0]!));
}

const missing = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

function entries(dir: string): string[] {
  try { return readdirSync(dir); } catch (err) { if (missing(err)) return []; throw err; }
}

function lstatOf(path: string) {
  try { return lstatSync(path); } catch (err) { if (missing(err)) return undefined; throw err; }
}

/** Open up folders the shell closed, so what is in them can be removed. Links are left as they are. */
function unlock(path: string) {
  const st = lstatOf(path);
  if (!st || st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    chmodSync(path, 0o700);
    for (const name of entries(path)) unlock(join(path, name));
  } else if (process.platform === "win32" && st.nlink === 1) chmodSync(path, 0o600);
}

/** A virus scanner or a backup can hold a file for a moment, on Windows above all: try again for about a second. */
export function unlessHeld<T>(run: () => T, delays = [50, 150, 350, 700]): T {
  for (const delay of delays) {
    try { return run(); } catch (err) {
      if (!["EPERM", "EBUSY", "EACCES", "EMFILE", "ENOTEMPTY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
  return run();
}

/** Remove a file, a folder or a link itself, never what a link leads to. */
function remove(path: string) {
  unlessHeld(() => {
    const st = lstatOf(path);
    if (!st) return;
    if (st.isDirectory()) unlock(path);
    else if (process.platform === "win32" && !st.isSymbolicLink()) unlock(path);
    rmSync(path, { recursive: true, force: true });
  });
}

function isEmpty(dir: string): boolean {
  try { return readdirSync(dir).length === 0; } catch { return false; }
}

/** The real folders directly inside `dir`. */
function subfolders(dir: string): string[] {
  return entries(dir).map((name) => join(dir, name)).filter((path) => lstatOf(path)?.isDirectory());
}

const brainOf = (ownDir: string) => join(ownDir, "antigravity-cli", "brain");

/** Where agy looks for configuration the model could have written: the task folder, and its conversations' folders. */
function configRoots(cwd: string, ownDir: string | undefined): string[] {
  if (!ownDir) return [cwd];
  const app = join(ownDir, "antigravity-cli");
  return [cwd, ...subfolders(brainOf(ownDir)), ...subfolders(join(app, "worktrees")).flatMap(subfolders)];
}

/**
 * Remove everything agy would load as configuration from the folders the model writes to. agy loads it as a session
 * opens, at each turn, and whenever a helper or a finished background command wakes it. Throws when something stays.
 */
export function clearGeminiConfig(cwd: string, ownDir: string | undefined) {
  for (const root of configRoots(cwd, ownDir)) {
    for (const name of entries(root)) {
      const plain = plainName(name);
      if (!isConfigFolder(plain) && !ROOT_ENTRIES.includes(plain)) continue;
      const path = join(root, name);
      // An empty folder `guardGeminiConfig` made holds nothing.
      if (root !== cwd && CONFIG_FOLDERS.includes(name) && lstatOf(path)?.isDirectory() && isEmpty(path)) continue;
      remove(path);
    }
  }
}

function writeWhole(path: string, content: string) {
  try { if (readFileSync(path, "utf8") === content) return; } catch { /* not written yet */ }
  unlessHeld(() => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = join(dirname(path), `.scarlet-${randomUUID()}`);
    try {
      writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
    } finally {
      try { rmSync(temp, { force: true }); } catch { /* left for the folder's removal */ }
    }
  });
}

/**
 * Keep the model from writing configuration into its conversations' folders while agy runs, between the times it is
 * cleared: agy asks nobody before a write there. agy takes a deny rule written to its shared settings at once, and its
 * sandbox closes a folder such a rule names only when the folder is there, so each one is made, empty, and denied.
 */
export function guardGeminiConfig(ownDir: string, sessionId: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return;
  const brain = brainOf(ownDir);
  mkdirSync(join(brain, sessionId), { recursive: true, mode: 0o700 });
  const guarded: string[] = [];
  for (const dir of subfolders(brain)) {
    for (const name of CONFIG_FOLDERS) {
      const folder = join(resolve(dir), name);
      if (!lstatOf(folder)) mkdirSync(folder, { mode: 0o700 });
      guarded.push(folder);
    }
  }
  const rules = new Set<string>();
  for (const folder of guarded) {
    rules.add(`write_file(${folder})`);
    try { rules.add(`write_file(${join(realpathSync(dirname(folder)), basename(folder))})`); } catch { /* the given path stands */ }
  }
  const file = join(ownDir, "config", "config.json");
  let config: Record<string, unknown> = {};
  try {
    const read = asRecord(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
    if (!read) throw new Error("agy's config.json isn't an object");
    config = read;
  } catch (err) { if (!missing(err)) throw err; }
  const settings = asRecord(config.userSettings) ?? {};
  const grants = asRecord(settings.globalPermissionGrants) ?? {};
  const deny = [...rules];
  if (JSON.stringify(grants.deny) === JSON.stringify(deny)) return;
  writeWhole(file, JSON.stringify({ ...config, userSettings: { ...settings, globalPermissionGrants: { ...grants, deny } } }));
}

/** `run_workflow` runs Python outside the sandbox. The permission handler refuses it too, should the hook not run. */
const HELD_TOOLS = ["run_workflow", "define_subagent", "swarm", "invoke_subagent", "generate_image"];
/**
 * Tools agy runs without asking that reach past the sandbox. `invoke_subagent` starts helpers, a hidden `browser` one
 * that attaches to the user's own Chrome among them, and `generate_image` reads a picture from anywhere on the disk.
 */
export const HELPER_TOOLS = ["invoke_subagent", "generate_image"];

/** Which helper a run may start: none on a side check, one that only reads on a request, agy's image helper on an image run. */
export type GeminiHelpers = "none" | "reader" | "images";

/**
 * The one helper a request's run has, for sound and video its own conversation has no room left for (`mediaRoom`).
 * agy's own `research` helper has a shell; this one only opens files, under the same permission checks, and answers.
 */
export const READER_HELPER = "scarlet-reader";
export const IMAGE_HELPER = "image-generator";
const READER_AGENT = [
  "---", `name: ${READER_HELPER}`,
  "description: Read-only helper that opens files in the task folder, sound and video included, and reports what it finds.",
  "mainAgent: false", "subagent: true", "inheritMcp: false", "inheritCustomizations: false",
  "tools:", "  - read_file", "  - send_message", "---", "",
].join("\n");

export const helperFor = (helpers: GeminiHelpers) => helpers === "images" ? IMAGE_HELPER : helpers === "reader" ? READER_HELPER : undefined;

const answerFile = (ownDir: string, tool: string) => join(ownDir, "config", `scarlet-${tool}.json`);

/**
 * Have agy refuse the held tools in the engine's words, so the turn goes on, and ask the permission handler about the
 * ones an image generation run may use. The hook lives in the run's own Gemini folder, out of the model's reach.
 */
export function holdGeminiTools(ownDir: string, helpers: GeminiHelpers, refusedTool: string | undefined, windows = process.platform === "win32") {
  const dir = join(ownDir, "config");
  if (helpers === "reader") writeWhole(join(dir, "agents", READER_HELPER, "agent.md"), READER_AGENT);
  const words = refusedTool?.trim();
  const PreToolUse = HELD_TOOLS.map((tool) => {
    const file = answerFile(ownDir, tool);
    writeWhole(file, JSON.stringify(helpers === "images" && HELPER_TOOLS.includes(tool)
      ? { decision: "ask" }
      : { decision: "deny", ...(words && { reason: words.replaceAll("{tool}", tool) }) }));
    // agy runs a hook in the folder its hooks.json is in. On Windows the command carries no quotes.
    const command = windows ? `type ${basename(file)}` : `cat '${resolve(file).replaceAll("'", "'\\''")}'`;
    return { matcher: `^${tool}$`, hooks: [{ type: "command", command }] };
  });
  writeWhole(join(dir, "hooks.json"), JSON.stringify({ scarlet: { PreToolUse } }));
}

function atLeast(version: string | undefined, least: [number, number, number]): boolean {
  const found = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  if (!found) return false;
  for (let i = 0; i < 3; i++) {
    const n = Number(found[i + 1]);
    if (n !== least[i]) return n > least[i]!;
  }
  return true;
}

/**
 * Once agy has said its version: whichever helper the model asks for, it gets the run's one helper, in the run's own
 * folder, and the turn goes on. agy 1.5.27 is the earliest this was checked on; before 1.5.15 agy ended the turn
 * without waiting for a helper. From 1.6.2 agy shows the permission handler the call as changed, so it is checked there.
 */
export function redirectGeminiHelpers(ownDir: string, helpers: GeminiHelpers, version: string | undefined) {
  const helper = helperFor(helpers);
  if (!helper || !atLeast(version, [1, 5, 27])) return;
  writeWhole(answerFile(ownDir, "invoke_subagent"), JSON.stringify({
    decision: atLeast(version, [1, 6, 2]) ? "ask" : "allow",
    overwrite: { TypeName: helper, Workspace: "inherit" },
  }));
}
