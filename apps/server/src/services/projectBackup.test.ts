import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { createProject } from "@scarlet/timeline";
import { expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { digest } from "../devices/files.js";
import { backUpProject, restoreProjectBackup } from "./projectBackup.js";

// Windows and Linux find a file by the exact letters of its name. A Mac takes an accent in one piece or two for the same.
const exact = vi.hoisted(() => ({ folder: "" }));
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  async function spelled(path: string) {
    if (!exact.folder || !path.startsWith(exact.folder + sep)) return;
    let at = exact.folder;
    for (const part of relative(at, path).split(sep)) {
      if (!(await fs.readdir(at)).includes(part)) throw Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: "ENOENT" });
      at = join(at, part);
    }
  }
  return { ...fs,
    open: async (...args: Parameters<typeof fs.open>) => { await spelled(String(args[0])); return fs.open(...args); },
    lstat: async (...args: Parameters<typeof fs.lstat>) => { await spelled(String(args[0])); return fs.lstat(...args); },
  };
});

it.each(["Überblick.png", "デザイン.pdf"])("opens a backup of %s from a drive on which a Mac wrote the name's accents its own way", async named => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-letters-"));
  const { ctx } = createApp({ dataDir: join(dir, "library"), env: {}, log() {} });
  try {
    const { id } = ctx.repos.projects.insert(createProject("Interview"));
    ctx.paths.ensureProject(id);
    // The Finder gives a file its accents apart from their letters.
    const attachment = { id: "att_plan", name: named.normalize("NFD"), size: 4 };
    const file = join(ctx.paths.attachments(id), attachment.id, attachment.name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "plan");
    ctx.repos.projects.update(id, { referenceFiles: [attachment] });
    const progress = () => ({ copied: 0, total: 0 }), going = new AbortController().signal;
    const { folder } = await backUpProject(ctx, id, dir, false, progress(), going);
    // An exFAT drive gets them together. So does a backup, but the index of an earlier build's has them as the Finder gave them.
    expect(await readdir(join(folder, "Files", "attachments", attachment.id))).toEqual([named.normalize("NFC")]);
    const index = join(folder, "project.scarlet"), body = (await readFile(index, "utf8")).slice(65);
    expect(body).toContain(named.normalize("NFC"));
    const earlier = body.replaceAll(named.normalize("NFC"), attachment.name);
    await writeFile(index, digest(earlier) + "\n" + earlier);
    exact.folder = await realpath(folder);
    const { projectId } = await restoreProjectBackup(ctx, folder, progress(), going);
    const copy = join(ctx.paths.attachments(projectId), attachment.id);
    expect(await readdir(copy)).toEqual([attachment.name]);
    expect(await readFile(join(copy, attachment.name), "utf8")).toBe("plan");
  } finally {
    exact.folder = "";
    await ctx.close();
    await rm(dir, { recursive: true, force: true });
  }
});
