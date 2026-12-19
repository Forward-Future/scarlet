import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { outputFolder, prepareHeadlessOutput } from "./headlessOutput.js";

const windows = process.platform === "win32";

function tryFileSymlink(target: string, linkPath: string) {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (error) {
    if (windows && (error as NodeJS.ErrnoException)?.code === "EPERM" && !process.env.CI) return false;
    throw error;
  }
}

describe.runIf(["linux", "darwin", "win32"].includes(process.platform))("headless export", () => {
  let base: string, root: string, source: string, outside: string;
  let folder: ReturnType<typeof outputFolder>;
  const opened: Awaited<ReturnType<typeof prepareHeadlessOutput>>[] = [];
  async function prepare(name = "Film.mp4") {
    const output = await prepareHeadlessOutput(folder, name);
    opened.push(output);
    return output;
  }
  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-headless-output-")));
    root = join(base, "output");
    outside = join(base, "elsewhere");
    mkdirSync(root);
    mkdirSync(outside);
    folder = outputFolder(root);
    source = join(base, "cached.mp4");
    writeFileSync(source, "finished render");
  });
  afterEach(async () => {
    await Promise.all(opened.splice(0).map(output => output.close()));
    rmSync(base, { recursive: true, force: true });
  });

  it("checks the operator's folder before accepting exports", () => {
    expect(() => outputFolder("")).toThrow();
    expect(() => outputFolder(source)).toThrow(/not a folder/);
    expect(() => outputFolder(join(base, "missing"))).toThrow();
  });

  it("publishes only the completed MP4, independently of the render cache", async () => {
    const name = "Final cut 01.MP4";
    const output = await prepare(name);
    expect(readdirSync(root)).toEqual([]);
    await output.publish(source);
    writeFileSync(source, "different render");
    expect(readFileSync(join(root, name), "utf8")).toBe("finished render");
    expect(readdirSync(root)).toEqual([name]);
    await output.close();
    await expect(output.publish(source)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses absolute paths, traversal, subfolders and non-video names before rendering", async () => {
    symlinkSync(outside, join(root, "link"), windows ? "junction" : undefined);
    const bad = ["", ".mp4", "../out.mp4", "link/out.mp4", "./out.mp4", "sub\\out.mp4", "file.mp4\0", "film.mov",
      "film.mp4\n", join(outside, "out.mp4"), join(root, "out.mp4"), "é".repeat(128) + ".mp4",
      ...(windows ? ["CON.mp4", "nul.mp4", "com1.mp4", "LPT9.mp4", "con .mp4", "aux.foo.mp4", "bad*.mp4", "bad?.mp4", "bad<.mp4", "bad|.mp4"] : [])];
    for (const name of bad) {
      await expect(prepare(name)).rejects.toMatchObject({ status: 400 });
    }
    expect(readdirSync(outside)).toEqual([]);
  });

  it("protects existing files, directories, junctions and dangling symlinks", async () => {
    writeFileSync(join(root, "original.mp4"), "original");
    mkdirSync(join(root, "folder.mp4"));
    symlinkSync(outside, join(root, "junction.mp4"), "junction");
    const hasFileSymlink = tryFileSymlink(join(outside, "future"), join(root, "link.mp4"));
    const taken = ["original.mp4", "folder.mp4", "junction.mp4", ...(hasFileSymlink ? ["link.mp4"] : []), ...(windows ? ["ORIGINAL.MP4"] : [])];
    for (const name of taken) {
      await expect(prepare(name)).rejects.toMatchObject({ code: "output_exists" });
    }
    expect(readFileSync(join(root, "original.mp4"), "utf8")).toBe("original");
    expect(lstatSync(join(root, "junction.mp4")).isSymbolicLink()).toBe(true);
    if (hasFileSymlink) expect(lstatSync(join(root, "link.mp4")).isSymbolicLink()).toBe(true);
  });

  it("lets only one of two simultaneous exports claim a name", async () => {
    const second = join(base, "other.mp4");
    writeFileSync(second, "other render");
    const [a, b] = await Promise.all([prepare(), prepare()]);
    const results = await Promise.allSettled([a.publish(source), b.publish(second)]);
    expect(results.filter(r => r.status === "rejected")).toMatchObject([{ reason: { code: "output_exists" } }]);
    expect(readFileSync(join(root, "Film.mp4"), "utf8")).toBe(results[0].status === "fulfilled" ? "finished render" : "other render");
    expect(readdirSync(root)).toEqual(["Film.mp4"]);
  });

  it("refuses a link or junction added while rendering without writing through or replacing it", async () => {
    const junction = await prepare("Junction.mp4");
    symlinkSync(outside, join(root, "Junction.mp4"), "junction");
    await expect(junction.publish(source)).rejects.toMatchObject({ code: "output_exists" });
    expect(lstatSync(join(root, "Junction.mp4")).isSymbolicLink()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
    const expectedEntries = ["Junction.mp4"];
    if (tryFileSymlink(source, join(root, "probe-link.mp4"))) {
      rmSync(join(root, "probe-link.mp4"));
      const output = await prepare();
      symlinkSync(source, join(root, "Film.mp4"));
      await expect(output.publish(source)).rejects.toMatchObject({ code: "output_exists" });
      expect(lstatSync(join(root, "Film.mp4")).isSymbolicLink()).toBe(true);
      expect(readFileSync(source, "utf8")).toBe("finished render");
      expectedEntries.unshift("Film.mp4");
    }
    expect(readdirSync(root).sort()).toEqual(expectedEntries);
  });

  it.each(["folder", "link"])("rejects a replacement %s before and after preparing the export", async kind => {
    const output = await prepare();
    const moved = join(base, "moved");
    if (windows) {
      // Holding the directory without FILE_SHARE_DELETE stops another process from swapping it while prepared.
      expect(() => renameSync(root, moved)).toThrow();
      await output.close();
      renameSync(root, moved);
      if (kind === "folder") mkdirSync(root);
      else symlinkSync(outside, root, "junction");
      await expect(prepare()).rejects.toMatchObject({ status: 403 });
      for (const path of [outside, root, moved]) expect(readdirSync(path)).toEqual([]);
      return;
    }
    renameSync(root, moved);
    if (kind === "folder") mkdirSync(root);
    else symlinkSync(outside, root);
    await expect(prepare()).rejects.toMatchObject({ status: 403 });
    await expect(output.publish(source)).rejects.toMatchObject({ status: 403 });
    for (const path of [outside, root, moved]) expect(readdirSync(path)).toEqual([]);
  });

  it.each(windows ? ["cancel"] : ["redirect", "cancel"])("cleans up after a %s during the copy", async action => {
    writeFileSync(source, Buffer.alloc(4 * 1024 * 1024, 1));
    const output = await prepare();
    const controller = new AbortController();
    let finished = false;
    const publishing = output.publish(source, controller.signal).finally(() => { finished = true; });
    const rejected = expect(publishing).rejects.toMatchObject(action === "cancel" ? { name: "AbortError" } : { status: 403 });
    // Wait for the real copy to start, without relying on a timer or filling the disk.
    while (!finished && !readdirSync(root).some(name => name.endsWith(".partial"))) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const moved = action === "cancel" ? root : join(base, "moved");
    if (action === "cancel") {
      if (windows) expect(() => renameSync(root, join(base, "moved"))).toThrow();
      controller.abort();
    } else {
      renameSync(root, moved);
      symlinkSync(outside, root);
    }
    await rejected;
    expect(readdirSync(moved)).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("leaves no partial file when the output drive lacks room for the copy", async () => {
    const output = await prepareHeadlessOutput(folder, "Movie.mp4", { SCARLET_MIN_FREE_BYTES: "9999999999999999" });
    opened.push(output);
    await expect(output.publish(source)).rejects.toMatchObject({ code: "insufficient_space" });
    expect(readdirSync(root)).toEqual([]);
  });

  it("leaves no output after cancellation, an empty render, or a closed request", async () => {
    const output = await prepare();
    await expect(output.publish(source, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    writeFileSync(source, "");
    await expect((await prepare()).publish(source)).rejects.toMatchObject({ status: 500 });
    const closed = await prepare();
    await closed.close();
    await expect(closed.publish(source)).rejects.toMatchObject({ status: 409 });
    expect(readdirSync(root)).toEqual([]);
  });
});
