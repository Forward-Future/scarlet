import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { resolveCli } from "./runners/spawn.js";
import { workspaceEnv } from "./runners/types.js";
import { windowsLauncher, withWorkspaceTools } from "./workspaceTools.js";

const win = process.platform === "win32";
const launcher = win ? "ffmpeg.cmd" : "ffmpeg";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "scarlet-launchers-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "tasks-v2", "task");
  const bin = join(root, "trusted tools");
  await mkdir(cwd, { recursive: true });
  await mkdir(bin);
  const media = join(bin, win ? "media.exe" : "media");
  await writeFile(media, '#!/bin/sh\nprintf "%s" "$1"\n', { mode: 0o755 });
  return { root, cwd, bin, media, old: join(cwd, ".tools") };
}

it("ignores a redirected .tools on resume, keeps media available and removes each private directory", async () => {
  const { root, cwd, bin, media, old } = await fixture();
  const target = join(root, "outside");
  await mkdir(target);
  await symlink(target, old, win ? "junction" : "dir");
  await writeFile(join(target, launcher), "unchanged");
  const cli = win ? "codex.exe" : "codex";
  for (const dir of [target, bin]) await writeFile(join(dir, cli), "inert", { mode: 0o755 });
  const env = { PATH: [".tools", old, "", bin].join(delimiter), FFMPEG_PATH: media };
  const dirs = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const path = await withWorkspaceTools(cwd, true, env, async (host, workspace) => {
      const dir = workspace!.binDir!;
      expect(dirname(dir)).toBe(dirname(cwd));
      expect(workspace!.readDirs).toEqual(expect.arrayContaining([dir, bin]));
      expect(host.PATH).toBe(bin);
      const shell = workspaceEnv(host, workspace);
      expect(shell.PATH).toBe([dir, bin].join(delimiter));
      expect(await resolveCli("codex", undefined, shell)).toBe(join(bin, cli));
      if (win) expect(await readFile(join(dir, launcher), "utf8")).toBe(windowsLauncher(media));
      else expect(execFileSync("ffmpeg", ["two words"], { cwd, env: shell, encoding: "utf8" })).toBe("two words");
      return dir;
    });
    dirs.add(path);
    await expect(readdir(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(target, launcher), "utf8")).toBe("unchanged");
  }
  expect(dirs.size).toBe(2);
});

it("a Windows launcher reaches a folder with an accent or a percent sign", () => {
  expect(windowsLauncher("C:\\Scarlet\\ffmpeg.exe")).toBe('@"C:\\Scarlet\\ffmpeg.exe" %*\r\n');
  // cmd.exe reads the file in the console's code page, and takes a % for the start of a variable.
  expect(windowsLauncher("C:\\Users\\Jürgen\\100%\\ffmpeg.exe")).toBe(
    '@"%SystemRoot%\\System32\\chcp.com" 65001 >nul 2>nul\r\n@"C:\\Users\\Jürgen\\100%%\\ffmpeg.exe" %*\r\n');
});

it.skipIf(win)("ignores linked launcher files and PATH aliases into a task, including on a failed run", async () => {
  const { root, cwd, bin, old } = await fixture();
  await mkdir(old);
  const target = join(root, "sentinel");
  await writeFile(target, "unchanged", { mode: 0o755 });
  await symlink(target, join(old, "ffmpeg"));
  const alias = join(root, "alias");
  await symlink(old, alias);
  await writeFile(join(bin, "ffprobe"), "#!/bin/sh\n", { mode: 0o755 });
  const env = { PATH: [alias, ".", bin].join(delimiter), FFMPEG_PATH: join(old, "ffmpeg") };
  let path: string | undefined;
  await expect(withWorkspaceTools(cwd, true, env, async (host, workspace) => {
    path = workspace!.binDir!;
    expect(host.PATH).toBe(bin);
    expect(host.FFMPEG_PATH).toBeUndefined();
    expect(await readdir(path)).toEqual(["ffprobe"]);
    throw new Error("test runner failed");
  })).rejects.toThrow("test runner failed");
  await expect(readdir(path!)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(target, "utf8")).toBe("unchanged");
});
