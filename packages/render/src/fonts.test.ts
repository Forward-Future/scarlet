import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, type CaptionClip } from "@scarlet/timeline";
import { collectVisibleCaptions } from "./chromeCaptions.js";
import * as fonts from "./fonts.js";
import { resolveFontFile, resolveWebFontFile } from "./fonts.js";
import { buildCaptionDrawtexts } from "./graphCaptions.js";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("custom font directory reuse", () => {
  it("discovers a font added inside an existing nested subdirectory on the very next call", () => {
    const root = tempDir("scarlet-font-nested-");
    const nested = join(root, "sg_1", "assets", "sga_1");
    mkdirSync(nested, { recursive: true });
    const rootMtime = statSync(root).mtimeMs;
    const opts = { fontDirs: [root] };

    expect(resolveFontFile("FreshNested", opts)?.exact).not.toBe(true);
    expect(resolveWebFontFile("FreshNested", opts)).toBeUndefined();

    const ttf = join(nested, "FreshNested-Regular.ttf");
    const woff2 = join(nested, "FreshNested-Regular.woff2");
    writeFileSync(ttf, "ttf");
    writeFileSync(woff2, "woff2");
    expect(statSync(root).mtimeMs).toBe(rootMtime);

    expect(resolveFontFile("FreshNested", opts)).toEqual({ file: ttf, exact: true });
    expect(resolveWebFontFile("FreshNested", opts)).toBe(woff2);
  });

  it("walks each custom directory only once within a single missing-font lookup", () => {
    const root = tempDir("scarlet-font-once-");
    for (let i = 0; i < 3; i++) mkdirSync(join(root, `sg_${i}`, "assets", "a1"), { recursive: true });
    // root + 3 sg_* + 3 assets + 3 a1 = 10 directories.
    const expectedWalk = 10;
    const opts = { fontDirs: [root, root] };
    const readdir = vi.spyOn(fs, "readdirSync");
    const customReads = () => readdir.mock.calls.filter(([p]) => String(p).startsWith(root)).length;

    resolveFontFile("DefinitelyMissing.ttf", opts, true, "bold");
    expect(customReads()).toBe(expectedWalk);

    readdir.mockClear();
    expect(resolveWebFontFile("DefinitelyMissing.woff2", opts, "bold")).toBeUndefined();
    expect(customReads()).toBe(expectedWalk);
  });
});

describe("per-call caption font memoization", () => {
  it("memoizes resolveWebFontFile and embeddedFont in collectVisibleCaptions without colliding on colons", () => {
    const root = tempDir("scarlet-chrome-memo-");
    const nested = join(root, "sg_1", "assets", "a1");
    mkdirSync(nested, { recursive: true });
    const woff2 = join(nested, "Foo-Bold.woff2");
    writeFileSync(woff2, "woff2-data");

    const project = createProject("ChromeMemo", { width: 1280, height: 720, fps: 30, aspect: "16:9" });
    const timeline = emptyTimeline(project.id);
    const clips: CaptionClip[] = [
      ...Array.from({ length: 20 }, (_, i): CaptionClip => ({
        id: `c_${i}`, kind: "caption", enabled: true, timelineIn: i, timelineOut: i + 0.5, text: `Line ${i}`,
      })),
      // Would collide with ("Foo", "bold") if keyed with ":".
      { id: "colon", kind: "caption", enabled: true, timelineIn: 20, timelineOut: 20.5, text: "Colon", style: { fontFamily: "Foo:bold" } },
      ...Array.from({ length: 5 }, (_, i): CaptionClip => ({
        id: `m_${i}`, kind: "caption", enabled: true, timelineIn: 21 + i, timelineOut: 21.5 + i, text: `Miss ${i}`, style: { fontFamily: "Missing" },
      })),
    ];
    timeline.tracks.push({
      id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false,
      captionStyle: { fontFamily: "Foo", fontWeight: "bold" },
      clips,
    });

    const resolveSpy = vi.spyOn(fonts, "resolveWebFontFile");
    const statSpy = vi.spyOn(fs, "statSync");
    syncBuiltinESMExports();

    const visible = collectVisibleCaptions({
      timeline, range: { start: 0, end: 30 }, width: 1280, height: 720, fps: 30, sampleRate: 48000,
      fontOpts: { fontDirs: [root] },
    });

    expect(visible).toHaveLength(26);
    expect(resolveSpy).toHaveBeenCalledTimes(3);
    // 1 stat inside fileInDirectory + 1 stat inside embeddedFont (not 20x).
    const fontStats = statSpy.mock.calls.filter(([p]) => String(p) === woff2).length;
    expect(fontStats).toBe(2);
    expect(visible[0]?.font?.key).toBeTruthy();
    expect(visible[19]?.font).toBe(visible[0]?.font);
    expect(visible[20]?.font).toBeUndefined();
    expect(visible[25]?.font).toBeUndefined();
  });

  it("memoizes resolveFontFile with wide in buildCaptionDrawtexts and writes caption files in bounded batches preserving order", async () => {
    const root = tempDir("scarlet-graph-memo-");
    const tmp = tempDir("scarlet-graph-tmp-");
    writeFileSync(join(root, "arial.ttf"), "latin");
    writeFileSync(join(root, "msyh.ttc"), "wide");

    const project = createProject("GraphMemo", { width: 1280, height: 720, fps: 30, aspect: "16:9" });
    const timeline = emptyTimeline(project.id);
    const total = 60;
    const clips: CaptionClip[] = Array.from({ length: total }, (_, i) => ({
      id: `g_${i}`, kind: "caption", enabled: true, timelineIn: i, timelineOut: i + 0.5,
      text: i % 2 === 0 ? `Hello ${i}` : `你好 ${i}`,
    }));
    timeline.tracks.push({
      id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false,
      captionStyle: { fontFamily: "NoSuchFamily", fontWeight: "normal" },
      clips,
    });

    const resolveSpy = vi.spyOn(fonts, "resolveFontFile");
    const origWrite = fsp.writeFile.bind(fsp);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(fsp, "writeFile").mockImplementation((async (...args: Parameters<typeof fsp.writeFile>) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise<void>(resolve => setImmediate(resolve));
      try {
        return await origWrite(...args);
      } finally {
        inFlight--;
      }
    }) as typeof fsp.writeFile);

    const drawtexts = await buildCaptionDrawtexts({
      timeline, range: { start: 0, end: total }, settings: project.settings,
      width: 1280, height: 720, fps: 30, sampleRate: 48000, tmp,
      fontOpts: { fontDirs: [root] }, warn: () => {},
    });

    // Only twice: once for wide=false and once for wide=true.
    expect(resolveSpy).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(24);
    expect(drawtexts).toHaveLength(total);
    for (let i = 0; i < total; i++) {
      expect(drawtexts[i]).toContain(`caption-${i}.txt`);
      expect(drawtexts[i]).toContain(i % 2 === 0 ? "arial.ttf" : "msyh.ttc");
      expect(readFileSync(join(tmp, `caption-${i}.txt`), "utf8")).toBe(i % 2 === 0 ? `Hello ${i}` : `你好 ${i}`);
    }
  });
});
