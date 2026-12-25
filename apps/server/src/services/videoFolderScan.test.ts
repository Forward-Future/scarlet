import type { Dirent } from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAX_ENTRIES_PER_FOLDER, scanVideoFolder } from "./videoFolderScan.js";

vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return { ...fs, readdir: vi.fn(fs.readdir), stat: vi.fn(fs.stat) };
});
const disk = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let sandbox: string;
let root: string;
let library: string;

beforeEach(() => {
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-video-scan-test-")));
  root = join(sandbox, "folder");
  library = join(sandbox, "library");
  mkdirSync(root, { recursive: true });
  mkdirSync(library, { recursive: true });
});

afterEach(() => {
  vi.mocked(readdir).mockReset().mockImplementation(disk.readdir);
  vi.mocked(stat).mockReset().mockImplementation(disk.stat);
  rmSync(sandbox, { recursive: true, force: true });
});

async function collect(matchName?: (name: string) => boolean) {
  const items: Array<{ name: string; realPath: string }> = [];
  for await (const item of scanVideoFolder(root, library, undefined, undefined, matchName)) {
    items.push({ name: item.name, realPath: item.realPath });
  }
  return items;
}

const isMp4 = (name: string) => name.toLowerCase().endsWith(".mp4");

it("skips stat on non-matching regular files while still counting them toward MAX_ENTRIES_PER_FOLDER", async () => {
  writeFileSync(join(root, "at-limit.mp4"), "video");
  writeFileSync(join(root, "after-limit.mp4"), "video");

  const fakeFile = (name: string) => ({
    name,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  }) as Dirent;

  const entries: Dirent[] = [];
  for (let i = 0; i < MAX_ENTRIES_PER_FOLDER - 1; i++) {
    entries.push(fakeFile(`skip-${i}.txt`));
  }
  entries.push(fakeFile("at-limit.mp4"));
  entries.push(fakeFile("after-limit.mp4"));
  vi.mocked(readdir).mockResolvedValueOnce(entries as unknown as Awaited<ReturnType<typeof disk.readdir>>);

  const found = await collect(isMp4);
  expect(found.map(f => f.name)).toEqual(["at-limit.mp4"]);
  expect(vi.mocked(stat).mock.calls.map(([target]) => basename(String(target)))).toEqual(["at-limit.mp4"]);
});

it("still follows extensionless symlinks to files and subdirectories and traverses regular directories when matchName is set", async () => {
  const hidden = join(root, ".targets");
  const nestedTarget = join(hidden, "nested");
  const regularSub = join(root, "notes.txt");
  mkdirSync(nestedTarget, { recursive: true });
  mkdirSync(regularSub, { recursive: true });

  const linkedClip = join(hidden, "real.mp4");
  const linkedNestedClip = join(nestedTarget, "inside.mp4");
  const subClip = join(regularSub, "take.mp4");
  writeFileSync(linkedClip, "a");
  writeFileSync(linkedNestedClip, "b");
  writeFileSync(subClip, "c");
  writeFileSync(join(root, "readme.pdf"), "skip");
  symlinkSync(linkedClip, join(root, "clip"));
  symlinkSync(nestedTarget, join(root, "reel"), "junction");

  const found = await collect(isMp4);
  expect(found.map(f => f.name).sort()).toEqual(["clip", "inside.mp4", "take.mp4"]);
  const statted = new Set(vi.mocked(stat).mock.calls.map(([target]) => basename(String(target))));
  expect(statted).not.toContain("readme.pdf");
});

it("yields non-video regular files when matchName is omitted", async () => {
  writeFileSync(join(root, "voice.wav"), "audio");
  writeFileSync(join(root, "notes.txt"), "text");
  writeFileSync(join(root, "clip.mp4"), "video");

  const found = await collect();
  expect(found.map(f => f.name).sort()).toEqual(["clip.mp4", "notes.txt", "voice.wav"]);
});

it("does not invoke matchName on entries with unknown file type", async () => {
  const unknown = {
    name: "mystery.txt",
    isFile: () => false,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  } as Dirent;
  vi.mocked(readdir).mockResolvedValueOnce([unknown] as unknown as Awaited<ReturnType<typeof disk.readdir>>);
  const matchName = vi.fn(() => false);

  expect(await collect(matchName)).toEqual([]);
  expect(matchName).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
});
