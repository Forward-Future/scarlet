import { access, constants, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { privateDirectory } from "./private-files.js";
import type { Workspace } from "./runners/types.js";

/** Never let a PATH component be interpreted relative to the writable task folder after the CLI changes directory. */
async function launchEnv(cwd: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const root = await realpath(dirname(cwd));
  const outside = (base: string, file: string) => {
    const rel = relative(base, file);
    return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
  };
  // Exclude both spellings of the task tree: a previous run may have left a link pointing out, or a PATH alias in.
  const trusted = async (file: string) => {
    if (!isAbsolute(file) || !outside(dirname(cwd), file)) return false;
    const actual = await realpath(file).catch(() => undefined);
    return actual !== undefined && outside(root, actual);
  };
  const out = { ...env };
  for (const [key, value] of Object.entries(out)) {
    if (value === undefined) continue;
    if (key.toUpperCase() === "PATH") {
      const entries = value.split(delimiter);
      const allowed = await Promise.all(entries.map(trusted));
      const path = entries.filter((_, i) => allowed[i]).join(delimiter);
      if (path) out[key] = path;
      else delete out[key]; // An empty PATH searches the current directory in a POSIX shell.
    } else if (/^FF(?:MPEG|PROBE)_PATH$/i.test(key) && !await trusted(value)) {
      delete out[key];
    }
  }
  if (process.platform === "win32") out.NoDefaultCurrentDirectoryInExePath = "1";
  return out;
}

const runnable = (path: string) => access(path, constants.X_OK).then(() => true, () => false);

/** The first runnable file of that name on the PATH. */
async function onPath(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const path = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const names = process.platform === "win32" ? [`${name}.exe`, name] : [name];
  for (const dir of path.split(delimiter).filter(Boolean)) {
    for (const file of names) if (await runnable(join(dir, file))) return join(dir, file);
  }
}

/**
 * Where the certificates the machine's own settings point TLS at are kept (`SSL_CERT_FILE`, `CURL_CA_BUNDLE` and the
 * like), so a shell that reads only its folder can still check a site's certificate: on one machine `curl` pointed at a
 * Python package's bundle, and failed every https address in Codex's sandbox (2026-11-21).
 */
async function certificateFolders(env: NodeJS.ProcessEnv): Promise<string[]> {
  const folders: string[] = [];
  for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"]) {
    const set = Object.entries(env).find(([k]) => k.toUpperCase() === key)?.[1]?.trim();
    if (!set || !isAbsolute(set)) continue;
    const st = await stat(set).catch(() => undefined);
    if (st) folders.push(st.isDirectory() ? set : dirname(set));
  }
  return folders;
}

/** A launcher for one program, by its full path. */
function launcher(target: string): string {
  return `#!/bin/sh\nexec '${target.replaceAll("'", "'\\''")}' "$@"\n`;
}

/**
 * The same for cmd.exe. It takes a % for the start of a variable, and reads the file in the console's code page: a path
 * outside ASCII has it switched to UTF-8 first.
 */
export function windowsLauncher(target: string): string {
  const utf8 = /^[\x20-\x7e]*$/.test(target) ? "" : '@"%SystemRoot%\\System32\\chcp.com" 65001 >nul 2>nul\r\n';
  return `${utf8}@"${target.replaceAll("%", "%%")}" %*\r\n`;
}

/** The folder a program needs to read to run: its whole app bundle on a Mac, else the folder it sits in. */
function programFolder(path: string): string {
  const app = path.indexOf(".app/");
  return app >= 0 ? path.slice(0, app + 4) : dirname(path);
}

/**
 * A request may resume in a folder full of agent-created files and links. Keep launchers in a fresh, host-owned
 * sibling for this attempt, readable by the shell but outside its writable root. Old .tools entries are never used.
 */
export async function withWorkspaceTools<T>(
  cwd: string, enabled: boolean, hostEnv: NodeJS.ProcessEnv,
  run: (env: NodeJS.ProcessEnv, workspace?: Workspace) => Promise<T>,
): Promise<T> {
  const env = await launchEnv(cwd, hostEnv);
  if (!enabled) return run(env);
  const find = async (set: string | undefined, name: string) => set && isAbsolute(set) && await runnable(set) ? set : onPath(name, env);
  const programs = Object.entries({
    ffmpeg: await find(env.FFMPEG_PATH, "ffmpeg"),
    ffprobe: await find(env.FFPROBE_PATH, "ffprobe"),
  }).filter((entry): entry is [string, string] => !!entry[1]);
  const readDirs = [...new Set([...programs.map(([, target]) => programFolder(target)), ...await certificateFolders(env)])];
  if (!programs.length) return run(env, { readDirs });
  const parent = dirname(resolve(cwd));
  if (parent.includes(delimiter)) throw new Error("Cannot put the media launchers on PATH in this folder.");
  const binDir = await mkdtemp(join(parent, ".tools-"));
  try {
    await privateDirectory(binDir);
    for (const [name, target] of programs) {
      if (process.platform === "win32") await writeFile(join(binDir, `${name}.cmd`), windowsLauncher(target), { flag: "wx" });
      else await writeFile(join(binDir, name), launcher(target), { flag: "wx", mode: 0o755 });
    }
    return await run(env, { binDir, readDirs: [binDir, ...readDirs] });
  } finally {
    // A locked file mustn't turn a completed edit into a failure. The normal task-directory prune also covers these.
    await rm(binDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
