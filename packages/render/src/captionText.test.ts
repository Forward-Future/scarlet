import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, planTransitions, type CaptionClip, type Timeline, type Track } from "@scarlet/timeline";
import { captionFaces, collectVisibleCaptions, hasVisibleCaptions } from "./index.js";
import { captionCues } from "./captionCues.js";
import { segmentInfo, type CaptionFonts } from "./segmentKey.js";
import { buildCaptionDrawtexts, wrapText } from "./graphCaptions.js";
import { resolveFontFile, resolveWebFontFile, type CaptionFontWeight } from "./fonts.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("wraps a caption written without spaces between characters, never inside one, and counts wide characters double", () => {
  const cjk = "这是一个很长的字幕用来测试换行功能是否正常工作以及画面边缘";
  const lines = wrapText(cjk, 20).split("\n");
  // Twenty half-em units is ten Chinese characters a line.
  expect(lines.map(l => [...l].length)).toEqual([10, 10, 9]);
  expect(lines.join("")).toBe(cjk);
  // An emoji is one character: it is never split, and its width is a full em.
  const party = wrapText("Great job 🎉🎉🎉", 11).split("\n");
  expect(party).toEqual(["Great job", "🎉🎉🎉"]);
  expect(party.every(l => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(l))).toBe(true);
  // Latin text wraps by words as before.
  expect(wrapText("one two three four", 9)).toBe("one two\nthree\nfour");
});

it("picks a font with Chinese, Japanese, Korean or Thai glyphs for such a caption when its family isn't installed", () => {
  // Font files come back by their real path: on a Mac the temporary folder is /var, a link to /private/var.
  const fonts = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-fonts-")));
  dirs.push(fonts);
  writeFileSync(join(fonts, "arial.ttf"), "");
  writeFileSync(join(fonts, "msyh.ttc"), "");
  const opts = { fontDirs: [fonts] };
  expect(resolveFontFile("No Such Family", opts, true)).toEqual({ file: join(fonts, "msyh.ttc"), exact: false });
  expect(resolveFontFile("No Such Family", opts, false)).toEqual({ file: join(fonts, "arial.ttf"), exact: false });
});

it("finds a style's own font by its file name when the style names it by its path on another computer", () => {
  const lib = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-sg-fonts-")));
  dirs.push(lib);
  const folder = join(lib, "sg_1", "assets", "sga_1"), opts = { fontDirs: [lib] };
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "Brand Sans.ttf"), "");
  for (const there of ["/Users/studio/Library/Application Support/Scarlet/style-guides/sg_1/assets/sga_1/Brand Sans.ttf",
    String.raw`C:\Users\studio\AppData\Roaming\Scarlet\style-guides\sg_1\assets\sga_1\Brand Sans.ttf`]) {
    expect(resolveFontFile(there, opts)).toEqual({ file: join(folder, "Brand Sans.ttf"), exact: true });
    expect(resolveWebFontFile(there, opts)).toBe(join(folder, "Brand Sans.ttf"));
  }
});

describe("a font installed while Scarlet is open", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  /** The folder this system installs an account's own fonts in, in a home of its own. */
  const accountFonts = () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-font-home-")));
    dirs.push(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("LOCALAPPDATA", home);
    const fonts = join(home, process.platform === "darwin" ? "Library/Fonts" : process.platform === "win32" ? "Microsoft/Windows/Fonts" : ".local/share/fonts");
    mkdirSync(join(fonts, "Brand"), { recursive: true });
    return fonts;
  };
  let installed = 0;
  const install = (file: string) => {
    writeFileSync(file, "");
    // Fonts are installed seconds apart. Within a few milliseconds some file systems give a folder the same time.
    fs.utimesSync(dirname(file), ++installed, installed);
    return { file, exact: true };
  };

  it("is found at once, and so is a better cut of one that was there", () => {
    const fonts = accountFonts();
    expect(resolveFontFile("Rest Seventeen")?.exact).not.toBe(true);
    for (const name of ["RestSeventeen.ttf", "RestSeventeen-Bold.ttf"]) {
      const added = install(join(fonts, name));
      expect(resolveFontFile("Rest Seventeen", {}, false, "bold")).toEqual(added);
    }
  });

  it("is found in a folder that was there within seconds, without the folders being listed for every caption", () => {
    const fonts = accountFonts();
    let now = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    expect(resolveFontFile("Rest Eighteen")?.exact).not.toBe(true);
    const added = install(join(fonts, "Brand", "Rest Eighteen.ttf"));
    const listed = vi.spyOn(fs, "readdirSync");
    for (let i = 0; i < 100; i++) resolveFontFile("Rest Eighteen");
    expect(listed).not.toHaveBeenCalled();
    now += 5_000;
    expect(resolveFontFile("Rest Eighteen")).toEqual(added);
  });

  it("has the parts Chrome drew without it drawn again, and no others", () => {
    const fonts = accountFonts();
    const project = createProject("Captions", { width: 320, height: 180, fps: 30, aspect: "16:9" });
    const name = (fontFamily: string, fontWeight: CaptionFontWeight, before?: { previousClipSound?: true; previousSectionColor?: true }, lookup?: CaptionFonts) => {
      const timeline = emptyTimeline(project.id);
      timeline.captionStyle = { fontFamily, fontWeight };
      timeline.tracks.push({ id: "captions", name: "Captions", kind: "caption", hidden: false, muted: false,
        clips: [{ id: "cue", kind: "caption", text: "Hello", enabled: true, timelineIn: 0, timelineOut: 1, words: [] }] });
      return segmentInfo(project, timeline, { start: 0, end: 1 }, fonts, { quality: "preview", captionRenderer: "chrome", ...before },
        fonts, new Map(), planTransitions(timeline, new Map(), 30), [], lookup).key;
    };
    install(join(fonts, "Rest Twenty.ttf"));
    // A font that's there isn't said, so what was drawn in it keeps its name.
    expect(name("Rest Twenty", "bold")).toBe(name("Rest Twenty", "bold", {}, () => undefined));
    const names = () => [name("Rest Nineteen", "normal"), name("Rest Nineteen", "bold"), name("Rest Nineteen Black", "bold"), name("Rest Twenty", "bold")];
    const queued = () => [name("Rest Nineteen", "bold", { previousSectionColor: true }), name("Rest Nineteen", "bold", { previousClipSound: true })];
    const waiting = queued();
    let last = names();
    const redrawn = (font: string) => {
      const before = last;
      install(join(fonts, font));
      return (last = names()).map((key, i) => key !== before[i]);
    };
    expect(redrawn("RestNineteenMono-Bold.ttf")).toEqual([false, false, false, false]);
    // One file for every weight. Then the regular one, which Chrome also makes a bold from while it has none.
    expect(redrawn("RestNineteen-VariableFont_opsz,wght.ttf")).toEqual([true, true, false, false]);
    expect(redrawn("RestNineteen-Regular.ttf")).toEqual([true, true, false, false]);
    expect(redrawn("RestNineteen-Bold.ttf")).toEqual([false, true, false, false]);
    expect(redrawn("RestNineteenBlack-Regular.ttf")).toEqual([false, false, true, false]);
    // An export that an update interrupted is still checked by the name it was queued with.
    expect(queued()).toEqual(waiting);
  });
});

it("resolves nested style guide custom font files and matches requested caption font weights without stale cache", async () => {
  const lib = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-sg-fonts-")));
  dirs.push(lib);
  const opts = { fontDirs: [lib] };

  // Initially empty: no match for our custom family.
  expect(resolveFontFile("BrandSans", opts, false, "bold").exact).toBe(false);

  // Add regular and bold fonts inside a style guide asset folder (3 levels deep: <sgId>/assets/<assetId>/<font>.ttf).
  const assetRegular = join(lib, "sg_1", "assets", "sga_reg");
  const assetBold = join(lib, "sg_1", "assets", "sga_bold");
  mkdirSync(assetRegular, { recursive: true });
  mkdirSync(assetBold, { recursive: true });
  const regularPath = join(assetRegular, "BrandSans-Regular.ttf");
  const boldPath = join(assetBold, "BrandSans-Bold.ttf");
  writeFileSync(regularPath, "");
  writeFileSync(boldPath, "");

  // Freshly added files resolve immediately (no stale cache) and honor fontWeight.
  expect(resolveFontFile("BrandSans", opts, false, "bold")).toEqual({ file: boldPath, exact: true });
  expect(resolveFontFile("BrandSans", opts, false, "normal")).toEqual({ file: regularPath, exact: true });
  expect(resolveFontFile("BrandSans Bold", opts, false)).toEqual({ file: boldPath, exact: true });
  expect(resolveFontFile("BrandSans-Bold.ttf", opts, false)).toEqual({ file: boldPath, exact: true });

  // Caption drawtext generation wires the resolved custom font file into FFmpeg drawtext without needing system drawtext.
  const project = createProject("Captions", { width: 1920, height: 1080, fps: 30, aspect: "16:9" });
  const tl = emptyTimeline(project.id);
  tl.tracks.push({
    id: "cap1",
    kind: "caption",
    name: "Captions",
    muted: false,
    hidden: false,
    captionStyle: { fontFamily: "BrandSans", fontWeight: "bold", color: "#FFFFFF", backgroundColor: "#000000CC", y: 0.85 },
    clips: [{ id: "c1", kind: "caption", timelineIn: 0, timelineOut: 2, text: "Hello world", words: [], enabled: true }],
  });
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-cap-tmp-")));
  dirs.push(tmp);
  const warnings: string[] = [];
  const drawtexts = await buildCaptionDrawtexts({
    timeline: tl,
    range: { start: 0, end: 2 },
    settings: project.settings,
    width: 1920,
    height: 1080,
    fps: 30,
    sampleRate: 48000,
    tmp,
    fontOpts: { fontDirs: [lib] },
    warn: m => warnings.push(m),
  });
  expect(drawtexts).toHaveLength(1);
  expect(drawtexts[0]).toContain("BrandSans-Bold.ttf");
  expect(warnings).toEqual([]);
});

it("uses the same visible cues and inherited fonts for both renderers and the segment cache", async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-cap-plan-")));
  dirs.push(tmp);
  const project = createProject("Captions", { width: 320, height: 180, fps: 30, aspect: "16:9" });
  const { width, height, fps, sampleRate } = project.settings;
  const timeline = emptyTimeline(project.id);
  const cue = (text: string, timelineIn: number, timelineOut: number): CaptionClip =>
    ({ id: text, text, kind: "caption", enabled: true, timelineIn, timelineOut });
  const track = (name: string, clips: CaptionClip[]): Track =>
    ({ id: name, name, kind: "caption", hidden: false, muted: false, clips });
  timeline.captionStyle = { fontFamily: "Default", uppercase: true };
  timeline.tracks.push(
    { ...track("hidden", [cue("hidden", 0, 3)]), hidden: true },
    track("empty here", [{ ...cue("off", 1, 2), enabled: false }, cue("before", 0, 1), cue("between frames", 1.003, 1.011)]),
    { ...track("visible", [
      cue("first", 0.5, 1.01), // Less than half a frame, but present at the first frame.
      { ...cue("東a", 1.2, 1.5), style: { fontFamily: "Override", uppercase: false } },
      cue("last", 1.5, 2),
    ]), captionStyle: { fontWeight: "bold" } },
  );
  const range = { start: 1, end: 2 };
  const opts = { timeline, range, settings: project.settings, width, height, fps, sampleRate, tmp, fontOpts: { fontDirs: [tmp] }, warn: () => {} };
  const segment = () => segmentInfo(project, timeline, range, tmp, { quality: "preview", captionRenderer: "chrome" },
    tmp, new Map(), planTransitions(timeline, new Map(), fps), [], () => undefined);
  expect(hasVisibleCaptions(timeline, range, fps, sampleRate)).toBe(true);
  expect(collectVisibleCaptions(opts).map(c => [c.trackIndex, c.clip.text, c.style.fontFamily])).toEqual([
    [1, "first", "Default"], [1, "東a", "Override"], [1, "last", "Default"],
  ]);
  const filters = await buildCaptionDrawtexts(opts);
  expect(filters.map((_, i) => readFileSync(join(tmp, `caption-${i}.txt`), "utf8"))).toEqual(["FIRST", "東a", "LAST"]);
  expect(captionFaces(timeline, range, project.settings)).toEqual([
    { fontFamily: "Default", fontWeight: "bold", wide: false },
    { fontFamily: "Override", fontWeight: "bold", wide: true },
  ]);
  expect(segment().drawtext).toBeDefined();

  timeline.tracks.pop();
  expect(hasVisibleCaptions(timeline, range, fps, sampleRate)).toBe(false);
  expect(collectVisibleCaptions(opts)).toEqual([]);
  expect(await buildCaptionDrawtexts(opts)).toEqual([]);
  expect(captionFaces(timeline, range, project.settings)).toEqual([]);
  expect(segment().drawtext).toBeUndefined();
});

it("draws nothing for a caption with no text, and leaves it out of the key of a section that holds one", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-cap-blank-")));
  dirs.push(tmp);
  const project = createProject("Captions", { width: 320, height: 180, fps: 30, aspect: "16:9" });
  const { fps, sampleRate } = project.settings;
  const cue = (text: string, timelineIn: number, timelineOut: number): CaptionClip =>
    ({ id: `at ${timelineIn}`, text, kind: "caption", enabled: true, timelineIn, timelineOut, words: [] });
  const captioned = (...clips: CaptionClip[]) => {
    const timeline = emptyTimeline(project.id);
    timeline.captionStyle = { backgroundColor: "#000000" };
    timeline.tracks.push({ id: "captions", name: "Captions", kind: "caption", hidden: false, muted: false, clips });
    return timeline;
  };
  // What cuts used to leave of a caption's reading time after its last word.
  const saved = captioned(cue("One line", 0.2, 0.8), cue("", 0.8, 1.4), cue(" \n", 1.4, 1.6)), without = captioned(cue("One line", 0.2, 0.8));
  const cues = (start: number, end: number) => [...captionCues({ timeline: saved, range: { start, end }, fps, sampleRate })].map(c => c.text);
  expect(cues(0, 2)).toEqual(["One line"]);
  expect(hasVisibleCaptions(saved, { start: 1, end: 2 }, fps, sampleRate)).toBe(false);
  for (const captionRenderer of ["chrome", "drawtext"] as const) for (const start of [0, 1]) {
    const key = (timeline: Timeline, before?: { previousGraphicHold?: true; previousClipSound?: true }) => segmentInfo(project, timeline, { start, end: start + 1 }, tmp,
      { quality: "preview", pictureOnly: true, captionRenderer, ...before }, tmp, new Map(), planTransitions(timeline, new Map(), fps), [], () => undefined).key;
    expect(key(saved)).toBe(key(without));
    // An export that an update interrupted is still checked by the key it was queued with, which had them.
    for (const before of [{ previousClipSound: true }, { previousGraphicHold: true, previousClipSound: true }] as const)
      expect(key(saved, before)).not.toBe(key(without, before));
  }
});
