import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it as vitestIt, vi } from "vitest";
import { partedIt } from "../../../test/parts";
import { createProject, makeMediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { capturePage, ChromeNotFound, chromeCandidates, findChrome, graphicCoverage, graphicOver, hasChrome, pdfPageCount, pdfPages, pngIsFullyOpaque, renderPdfDocument, probeMedia, renderGraphic, renderGraphicStill, renderTimelineFrame, runCapture, type GraphicImageSample, type GraphicLegibilitySample } from "./index.js";
import { renderLog, resolveFfmpeg, resolveFfprobe } from "./exec.js";
import { drawingBrowsers, frameRuns, GRAPHIC_CODEC_ARGS, leaveRun, takeRun } from "./graphic.js";
import { FrameEncoder, PictureMovie } from "./graphicEncoder.js";
import { PNG_SIGNATURE } from "./png.js";
import * as cdp from "./chromeCdp.js";

/** A full run spreads this file's tests over graphic.part*.test.ts. */
const it = partedIt(vitestIt);

const closed = cdp.Browser.prototype.close;
let dir: string;

beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-graphic-test-")); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

/** A red bar that slides in from the left over the first half second, then holds, in a font that isn't installed. */
const PAGE = `<!doctype html><html><head><style>
html,body{margin:0;width:100%;height:100%;background:transparent}
.bar{position:absolute;left:10%;top:60%;width:40%;height:20%;background:#ff0000;animation:in .5s linear both}
.word{position:absolute;left:5%;top:5%;color:#fff;font:20px "Scarlet Test Missing Face", sans-serif}
@keyframes in{from{transform:translateX(-200%)}to{transform:none}}
</style></head><body><div class="bar"></div><div class="word">Hi</div></body></html>`;

/** RGB of one pixel of a picture ffmpeg can read. */
async function pixel(file: string, x: number, y: number): Promise<[number, number, number]> {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vf", `crop=2:2:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

/** A font whose only letter, X, is a solid square as tall as its size. */
const SQUARE_FONT = "AAEAAAAKAIAAAwAgT1MvMl/VXGcAAACsAAAAYGNtYXAADACLAAABDAAAACxnbHlmA1sIDAAAATgAAAAkaGVhZGL/Qz0AAAFcAAAANmhoZWEHCgMjAAABlAAAACRobXR4BdwAAAAAAbgAAAAIbG9jYQASAAAAAAHAAAAABm1heHAABAAFAAAByAAAACBuYW1lBXkVpQAAAegAAABocG9zdAADAAAAAAJQAAAAIAADA+gBkAAFAAACigK8AAAAjAKKArwAAAHgADIA+gAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAABOT05FAEAAWABYAyD/OAAAAyAAyAAAAAEAAAAAAfQCvAAAACAAAQAAAAEAAwABAAAADAAEACAAAAAEAAQAAQAAAFj//wAAAFj///+pAAEAAAAAAAEAAP84A+gDIAADAAABAQEBAAAD6AAA/Bj/OAAAA+gAAAAAAAEAAAABAAAAAAAAXw889QADA+gAAAAAAAAAAAAAAAAAAAAAAAD/OAPoAyAAAAAIAAIAAAAAAAAAAQAAAyD/OAAAA+gAAAAAA+gAAQAAAAAAAAAAAAAAAAAAAAIB9AAAA+gAAAAAAAAAEgAAAAEAAAACAAQAAQAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAEADYAAwABBAkAAQAMAAAAAwABBAkAAgAOAAwAAwABBAkABAAMABoAAwABBAkABgAMACYAUwBxAHUAYQByAGUAUgBlAGcAdQBsAGEAcgBTAHEAdQBhAHIAZQBTAHEAdQBhAHIAZQADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/** Whether each frame of a movie is red, green or blue in the middle, such as "RRGGB". "-" is none of them, as where a picture is missing. */
async function colours(movie: string): Promise<string> {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", movie, "-vf", "crop=20:20,scale=1:1:flags=area,format=rgb24", "-f", "rawvideo", "pipe:1"]);
  return Array.from({ length: stdout.length / 3 }, (_, i) => {
    const rgb = [...stdout.subarray(i * 3, i * 3 + 3)], strongest = Math.max(...rgb);
    return strongest < 100 ? "-" : "RGB"[rgb.indexOf(strongest)];
  }).join("");
}

describe("finding Chrome", () => {
  it("names every place it looked when there is no browser", () => {
    expect(() => findChrome(path.join(os.tmpdir(), "no-such-chrome"))).toThrow(ChromeNotFound);
    expect(() => findChrome(undefined, { SCARLET_CHROME: "/nowhere/chrome" })).toThrow(/SCARLET_CHROME and \/nowhere\/chrome/);
    expect(chromeCandidates("darwin", { HOME: "/Users/editor" })[0]).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(chromeCandidates("win32", { PROGRAMFILES: "C:\\Program Files" })).toContain("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    expect(chromeCandidates("linux", { PATH: "/usr/bin" })).toContain("/usr/bin/chrome-headless-shell");
  });
});

describe("splitting a graphic's frames between tabs", () => {
  it("gives each tab one unbroken run, in order, covering every frame once", () => {
    expect(frameRuns(10, 4)).toEqual([{ start: 0, end: 2 }, { start: 2, end: 5 }, { start: 5, end: 7 }, { start: 7, end: 10 }]);
    expect(frameRuns(3, 4)).toEqual([{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 3 }]);
    expect(frameRuns(90, 1)).toEqual([{ start: 0, end: 90 }]);
  });

  it("gives a tab that has finished the later half of the longest run left, but not one too short to open a page for", () => {
    const runs = frameRuns(90, 2);
    const [first, second] = [takeRun(runs)!, takeRun(runs)!];
    expect([first, second]).toMatchObject([{ start: 0, at: 0, end: 45 }, { start: 45, at: 45, end: 90 }]);
    // The first held one picture all along. The second is drawing frame 50.
    first.at = 45;
    second.at = 50;
    expect(takeRun(runs)).toMatchObject({ start: 70, at: 70, end: 90 });
    expect(takeRun(runs)).toMatchObject({ start: 60, at: 60, end: 70 });
    expect(runs.map(r => [r.start, r.end])).toEqual([[0, 45], [45, 60], [60, 70], [70, 90]]);
    second.at = 53;
    for (const run of runs.slice(2)) Object.assign(run, { at: run.end });
    expect(takeRun(runs)).toBeUndefined();
  });

  it("leaves the rest of a run to the next tab that asks, in its place", () => {
    const runs = frameRuns(90, 2);
    const [first] = [takeRun(runs)!, takeRun(runs)!];
    first.at = 12;
    leaveRun(runs, first);
    expect(runs.map(r => [r.start, r.end])).toEqual([[0, 12], [12, 45], [45, 90]]);
    expect(takeRun(runs)).toMatchObject({ start: 12, at: 12, end: 45 });
  });
});

it("draws with as many browsers as there are cores and memory for, and with little of either with no fewer than before", () => {
  const GB = 1024 ** 3, fewest = Math.min(2, Math.max(1, Math.floor(os.availableParallelism() / 2)));
  expect(drawingBrowsers("mov", { cores: 28, memory: 20 * GB })).toBe(9);
  expect(drawingBrowsers("mov", { cores: 28, memory: 2 * GB })).toBe(4);
  expect(drawingBrowsers("mov", { cores: 64, memory: 60 * GB })).toBe(12);
  // An H.264 movie needs an encoder for each.
  expect(drawingBrowsers("mp4", { cores: 28, memory: 20 * GB })).toBe(4);
  expect(drawingBrowsers("mov", { cores: 28, memory: 0 })).toBe(fewest);
  expect(drawingBrowsers("mp4", { cores: 1, memory: 20 * GB })).toBe(fewest);
});

it("draws a graphic as finely as prores_ks would after searching for a quantiser, down to the pixel", async () => {
  const searching = GRAPHIC_CODEC_ARGS.filter((arg, i) => arg !== "-q:v" && GRAPHIC_CODEC_ARGS[i - 1] !== "-q:v");
  expect(searching).toHaveLength(GRAPHIC_CODEC_ARGS.length - 2);
  // Noise in the colours and the alpha is the most a picture can ask of the encoder.
  for (const source of ["testsrc2=s=640x360:r=5,format=yuva444p10le,noise=alls=100:allf=t", "mandelbrot=s=640x360:r=5,format=rgba,colorchannelmixer=aa=0.7"]) {
    const [finest, searched] = await Promise.all([GRAPHIC_CODEC_ARGS, searching].map(async (codecArgs, i) => {
      const output = path.join(dir, `quantiser-${i}.mov`);
      await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", source, "-frames:v", "3", ...codecArgs, output]);
      return (await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-f", "framemd5", "-"])).stdout.toString();
    }));
    expect(finest).toBe(searched);
  }
});

it("writes ProRes frames while Chrome is still drawing the start of a graphic", async () => {
  // A worker can be drawing 4K frames. A long probe or a queue per core delays the
  // first packet and keeps many full-size PNG and 10-bit alpha pictures in memory.
  const { stdout: png } = await runCapture(resolveFfmpeg(), [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=512x256,format=rgba", "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "-",
  ]);
  const output = path.join(dir, "streaming.mov");
  const encoder = new FrameEncoder(output, { fps: 30, codecArgs: [...GRAPHIC_CODEC_ARGS, "-flush_packets", "1"] });
  try {
    await encoder.write(png, 5);
    // Wait for actual video data, beyond the small MOV header, without closing stdin.
    await vi.waitFor(async () => expect((await fs.stat(output)).size).toBeGreaterThan(1024), { timeout: 5000 });
    await encoder.write(png, 2);
    await encoder.close();
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", output]);
    expect(stdout.toString().trim()).toBe("7");
  } finally {
    await encoder.abort();
  }
});

describe("a ProRes movie of pictures that come in any order", () => {
  const pictures = async (count: number, source = "testsrc2=s=320x180:r=30,format=rgba,colorchannelmixer=aa=0.7") => {
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-f", "lavfi", "-i", source, "-frames:v", String(count),
      "-c:v", "png", "-f", "image2pipe", "-",
    ]);
    const starts: number[] = [];
    for (let at = stdout.indexOf(PNG_SIGNATURE); at >= 0; at = stdout.indexOf(PNG_SIGNATURE, at + 1)) starts.push(at);
    return starts.map((at, i) => stdout.subarray(at, starts[i + 1]));
  };
  const frames = async (file: string) => {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-map", "0:v", "-f", "framemd5", "-"]);
    return stdout.toString().split("\n").filter(line => line && !line.startsWith("#")).map(line => line.split(/, */).slice(2).join(" "));
  };
  const options = { fps: 30000 / 1001, codecArgs: GRAPHIC_CODEC_ARGS };

  it("shows each picture for its number of frames, at the same times and pixels as encoding every frame, and stores it once", async () => {
    const [a, b, c] = await pictures(3);
    const plain = path.join(dir, "every-frame.mov");
    const encoder = new FrameEncoder(plain, options);
    for (const [png, count] of [[a!, 1], [b!, 40], [c!, 2], [a!, 3]] as const) await encoder.write(png, count);
    await encoder.close();

    const scratch = path.join(dir, "shared.pictures"), output = path.join(dir, "shared.mov");
    const movie = await PictureMovie.create(scratch, 2, options);
    try {
      const [third, first, second] = await Promise.all([movie.add(c!), movie.add(a!), movie.add(b!)]);
      await movie.finish(output, [
        { picture: first!, frames: 1 }, { picture: second!, frames: 40 }, { picture: third!, frames: 2 }, { picture: first!, frames: 3 },
      ]);
    } finally {
      await movie.discard();
    }
    expect(await frames(output)).toEqual(await frames(plain));
    expect((await fs.stat(output)).size).toBeLessThan((await fs.stat(plain)).size / 5);
    expect(await probeMedia(output)).toMatchObject({ hasAlpha: true, width: 320, height: 180, duration: expect.closeTo(46 * 1001 / 30000, 2) });
    await expect(fs.stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("takes many pictures smaller than ffmpeg reads at a time", async () => {
    const tiny = await pictures(12, "color=red:s=64x36:r=30,format=rgba,fade=in:0:12");
    expect(Math.max(...tiny.map(png => png.length))).toBeLessThan(300);
    const output = path.join(dir, "tiny.mov");
    const movie = await PictureMovie.create(path.join(dir, "tiny.pictures"), 1, options);
    try {
      const shown: Array<{ picture: number; frames: number }> = [];
      for (const png of tiny) shown.push({ picture: await movie.add(png), frames: 1 });
      await movie.finish(output, shown);
    } finally {
      await movie.discard();
    }
    expect(new Set(await frames(output)).size).toBe(12);
  });

  it("stops everyone waiting for an encoder when it is cancelled, and leaves nothing behind", async () => {
    const [png] = await pictures(1);
    const scratch = path.join(dir, "cancelled.pictures");
    const controller = new AbortController();
    const movie = await PictureMovie.create(scratch, 1, { ...options, signal: controller.signal });
    const adding = Promise.allSettled(Array.from({ length: 40 }, () => movie.add(png!)));
    controller.abort();
    expect((await adding).filter(r => r.status === "rejected").length).toBeGreaterThan(30);
    await expect(movie.finish(path.join(dir, "cancelled.mov"), [{ picture: 0, frames: 1 }])).rejects.toThrow(/abort/i);
    await movie.discard();
    await movie.discard();
    expect((await fs.readdir(dir)).filter(name => name.startsWith("cancelled."))).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps a finished graphic whose scratch file can't be removed, and says so", async () => {
    const [png] = await pictures(1);
    const locked = await fs.mkdtemp(path.join(dir, "locked-")), output = path.join(dir, "kept.mov"), lines: string[] = [];
    const movie = await PictureMovie.create(path.join(locked, "kept.pictures"), 1, options);
    const log = renderLog.log;
    renderLog.log = line => lines.push(line);
    try {
      await movie.finish(output, [{ picture: await movie.add(png!), frames: 5 }]);
      await fs.chmod(locked, 0o500);
      await movie.discard();
    } finally {
      renderLog.log = log;
      await fs.chmod(locked, 0o700);
    }
    expect(await frames(output)).toHaveLength(5);
    expect(lines).toEqual(["[render] couldn't remove kept.pictures: EACCES"]);
  });
});

describe.skipIf(process.platform === "win32")("a Chrome that never answers", () => {
  it("stops at once when cancelled while Chrome starts, and leaves no process or profile behind", async () => {
    const html = path.join(dir, "silent.html");
    await fs.writeFile(html, "<!doctype html><p>hi</p>");
    const seen = path.join(dir, "silent-chrome.txt");
    const chrome = path.join(dir, "silent-chrome");
    await fs.writeFile(chrome, `#!/bin/sh\nfor a; do case "$a" in --user-data-dir=*) echo "\${a#--user-data-dir=}" > "${seen}";; esac; done\necho $$ >> "${seen}"\nexec sleep 60\n`, { mode: 0o755 });
    const controller = new AbortController();
    const drawing = renderGraphicStill({ htmlFile: html, width: 64, height: 64, time: 0, chromePath: chrome, signal: controller.signal });
    drawing.catch(() => undefined);
    // Stopped once the browser is up and waiting to answer.
    for (let i = 0; i < 200 && (await fs.readFile(seen, "utf8").catch(() => "")).trim().split("\n").length < 2; i++) await new Promise(r => setTimeout(r, 25));
    const stopped = Date.now();
    controller.abort();
    await expect(drawing).rejects.toThrow(/abort/i);
    expect(Date.now() - stopped).toBeLessThan(5000);
    const [profile, pid] = (await fs.readFile(seen, "utf8")).trim().split("\n");
    await expect(fs.stat(profile!)).rejects.toThrow();
    expect(() => process.kill(Number(pid), 0)).toThrow();
  });
});

describe.skipIf(!hasChrome())("drawing a graphic", () => {
  it("scales the page clock without changing the output frame rate", async () => {
    const htmlFile = path.join(dir, "clock.html");
    await fs.writeFile(htmlFile, `<body style="margin:0"><style>
      @keyframes move {from {width:1px} to {width:60px}} div {height:20px;background:red;animation:move 1s linear both}
      </style><div></div><script>window.scarletSeek=t=>document.body.style.background=t<.5?"blue":"green"</script>`);
    const sample = async (clockScale: number, time: number) => {
      const output = path.join(dir, "clock.mov");
      const result = await renderGraphic({ htmlFile, output, width: 64, height: 64, fps: 10, duration: 1, clockScale }, () => [time], "preview");
      expect(result.frames).toBe(10);
      if (result.format !== "checks") throw new Error("Missing frame");
      return fs.readFile(result.output[0]!);
    };
    const stretched = await sample(.5, .6);
    expect(stretched.equals(await sample(1, .3))).toBe(true);
    expect(stretched.equals(await sample(1, .6))).toBe(false);
  }, 30000);

  it("writes a graphic's colours with the BT.709 matrix the footage uses, and shows them so laid over a picture", async () => {
    const html = path.join(dir, "red.html");
    await fs.writeFile(html, "<!doctype html><html><body style=\"margin:0;background:#ff0000\"></body></html>");
    const output = path.join(dir, "red.mov");
    await renderGraphic({ htmlFile: html, width: 64, height: 64, fps: 30, duration: 2 / 30, output });
    const { stdout: tags } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_space,color_primaries,color_transfer,color_range", "-of", "csv=p=0", output]);
    // Some ffmpeg builds don't write the range into a ProRes movie; unknown reads as limited range, as tv does.
    const [range, ...matrix] = tags.toString().trim().split(",");
    expect(["tv", "unknown"]).toContain(range);
    expect(matrix).toEqual(["bt709", "bt709", "bt709"]);
    // Read as BT.709 video, as the footage it is laid over is, the red is still red.
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "pipe:1"]);
    const [r, g, b] = [stdout[32 * 64 * 3 + 96]!, stdout[32 * 64 * 3 + 97]!, stdout[32 * 64 * 3 + 98]!];
    expect(r).toBeGreaterThan(245);
    expect(Math.max(g, b)).toBeLessThan(10);
    // The check picture over grey shows the same red.
    const jpeg = path.join(dir, "red-over.jpg");
    await fs.writeFile(jpeg, await graphicOver(output, 0, null, { width: 64, height: 64 }));
    const [jr, jg, jb] = await pixel(jpeg, 32, 32);
    expect(jr).toBeGreaterThan(235);
    expect(Math.max(jg, jb)).toBeLessThan(25);
    // A seek between frames must still put the first returned frame on the background.
    await fs.writeFile(jpeg, await graphicOver(output, 0.012, null, { width: 64, height: 64 }));
    const [offRed, offGreen, offBlue] = await pixel(jpeg, 32, 32);
    expect(offRed).toBeGreaterThan(235);
    expect(Math.max(offGreen, offBlue)).toBeLessThan(25);
  });

  const fade = (timing: string) => `<!doctype html><style>
    div{position:absolute;inset:0;background:red;animation:fade ${timing}}
    @keyframes fade{from{opacity:0}}
  </style><div></div>`;
  const alpha = async (file: string) => {
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", file, "-vf", "alphaextract,format=gray,crop=1:1:32:32", "-f", "rawvideo", "pipe:1",
    ]);
    return [...stdout];
  };

  it("starts a fade fully transparent on frame zero", async () => {
    const htmlFile = path.join(dir, "fade.html");
    await fs.writeFile(htmlFile, fade(".3s both"));
    const still = path.join(dir, "fade.png");
    await fs.writeFile(still, (await renderGraphicStill({ htmlFile, width: 64, height: 64, time: 0 })).png);
    expect(await alpha(still)).toEqual([0]);
  });

  it("keeps a short fade even when the page waits before capture", async () => {
    // With no fill, the animation disappears from getAnimations once it ends.
    // Let more than its whole duration pass after navigation, before each worker starts.
    const htmlFile = path.join(dir, "short-fade.html");
    await fs.writeFile(htmlFile, fade(".1s linear"));
    const open = cdp.openPage;
    const slow = vi.spyOn(cdp, "openPage").mockImplementation(async (...args) => {
      const loaded = await open(...args);
      await new Promise(resolve => setTimeout(resolve, 250));
      return loaded;
    });
    try {
      const result = await renderGraphic({ htmlFile, width: 64, height: 64, fps: 20, duration: 0.2, pages: 1, autoFormat: true, output: path.join(dir, "fade.mov") });
      expect(result.format).toBe("mov");
      const frames = await alpha(result.output);
      expect(frames).toEqual([0, expect.closeTo(128, -1), 255, 255]);
    } finally { slow.mockRestore(); }
  });

  /** Draw while Scarlet's own server for the page refuses Chrome's first `times` connections. `tries` is what Chrome answered each time it was asked for the page. */
  const refusing = async <T>(times: number, draw: () => Promise<T>, onRefused?: () => void) => {
    const listen = vi.spyOn(net.Server.prototype, "listen");
    const send = cdp.Browser.prototype.send;
    const tries: string[] = [];
    const asked = vi.spyOn(cdp.Browser.prototype, "send").mockImplementation(async function (this: cdp.Browser, method, ...rest) {
      if (method !== "Page.navigate") return send.call(this, method, ...rest);
      const server = listen.mock.contexts[0] as net.Server, { port } = server.address() as net.AddressInfo;
      const refused = tries.length < times;
      if (refused) server.close();
      const answer = await send.call(this, method, ...rest);
      if (refused) await new Promise<void>(resolve => { server.listen(port, "127.0.0.1", resolve); });
      tries.push(String(answer.errorText ?? "opened"));
      if (refused) onRefused?.();
      return answer;
    });
    try { return { drawn: await draw(), tries }; } finally { asked.mockRestore(); listen.mockRestore(); }
  };
  const REFUSED = "net::ERR_PROXY_CONNECTION_FAILED";

  it("draws a graphic whose page Chrome can't connect to at first just as one it can, and reports nothing", async () => {
    // Were its clock not held from the start on a later try too, this fade would be over before the first frame.
    const htmlFile = path.join(dir, "refused.html");
    await fs.writeFile(htmlFile, fade(".1s linear"));
    const { drawn, tries } = await refusing(2, () => renderGraphic({ htmlFile, width: 64, height: 64, fps: 20, duration: 0.2, pages: 1, autoFormat: true, output: path.join(dir, "refused.mov") }));
    expect(tries.slice(0, 3)).toEqual([REFUSED, REFUSED, "opened"]);
    expect(await alpha(drawn.output)).toEqual([0, expect.closeTo(128, -1), 255, 255]);
    expect(drawn.problems).toEqual([]);
  });

  it("gives up on a page it can't connect to after three tries, saying why, and at once when cancelled", async () => {
    const htmlFile = path.join(dir, "unreachable.html");
    await fs.writeFile(htmlFile, PAGE);
    const still = (signal?: AbortSignal) => renderGraphicStill({ htmlFile, width: 64, height: 64, time: 0, signal }).then(() => "drawn", String);
    expect(await refusing(9, () => still())).toEqual({ drawn: `Error: Chrome couldn't open the graphic's page: ${REFUSED}`, tries: [REFUSED, REFUSED, REFUSED] });
    const controller = new AbortController();
    try {
      expect(await refusing(9, () => still(controller.signal), () => {
        // The wait before the next try never ends by itself here, so only the cancel can end it.
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        setImmediate(() => controller.abort());
      })).toEqual({ drawn: "AbortError: aborted", tries: [REFUSED] });
    } finally { vi.useRealTimers(); }
  });

  it("tries only once a page that fails for a reason of its own, and one on the web it can't connect to", async () => {
    const htmlFile = path.join(dir, "refusing.html");
    await fs.writeFile(htmlFile, PAGE);
    const closed = net.createServer();
    await new Promise<void>(resolve => { closed.listen(0, "127.0.0.1", resolve); });
    const web = `http://127.0.0.1:${(closed.address() as net.AddressInfo).port}/`;
    await new Promise(resolve => { closed.close(resolve); });
    const send = cdp.Browser.prototype.send;
    const tries: unknown[] = [];
    const asked = vi.spyOn(cdp.Browser.prototype, "send").mockImplementation(async function (this: cdp.Browser, method, params, session) {
      if (method === "Page.navigate") tries.push(params?.url === web ? web : "graphic");
      // As Chrome answers a page it takes for a download.
      return tries.at(-1) === "graphic" && method === "Page.navigate" ? { errorText: "net::ERR_ABORTED" } : send.call(this, method, params, session);
    });
    try {
      await expect(renderGraphicStill({ htmlFile, width: 64, height: 64, time: 0 })).rejects.toThrow("Chrome couldn't open the graphic's page: net::ERR_ABORTED");
      await expect(capturePage({ url: web, width: 64, height: 64 })).rejects.toThrow("Chrome couldn't open the page: net::ERR_CONNECTION_REFUSED");
      expect(tries).toEqual(["graphic", web]);
    } finally { asked.mockRestore(); }
  });

  it("saves only the selected checks for a missing font, keeps their order and never starts the movie encoder", async () => {
    const htmlFile = path.join(dir, "font-check.html");
    const output = path.join(dir, "font-check.mov");
    await fs.writeFile(htmlFile, PAGE);
    const result = await renderGraphic({
      htmlFile, width: 320, height: 180, scale: 2, fps: 10, duration: 30, output, autoFormat: true,
      ffmpegPath: path.join(dir, "no-encoder"),
    }, () => [0.8, 0, 0.8, 0.25]);
    expect(result).toMatchObject({ format: "checks", frames: 300, missingFonts: [{ family: "Scarlet Test Missing Face", sample: "Hi" }] });
    expect(result.installedFonts.length).toBeGreaterThan(0);
    if (result.format !== "checks") throw new Error("Expected check pictures only");
    expect(result.output).toHaveLength(4);
    expect(new Set(result.output).size).toBe(3);
    expect(result.drawn).toBeLessThan(result.frames);
    expect(result.output[0]).toBe(result.output[2]);
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    const [settled, start, , moving] = result.output;
    expect(await probeMedia(settled!)).toMatchObject({ width: 640, height: 360, hasAlpha: true });
    const size = { width: 320, height: 180 };
    const right = async (file: string) => (await graphicCoverage(file, [0], size))[0]!.box!.right;
    expect(await right(settled!)).toBeCloseTo(0.5, 1);
    expect(await right(start!)).toBeLessThan(0.2);
    // The first movie frame at or after .25 s at 10 fps is .3 s.
    expect(await right(moving!)).toBeCloseTo(0.18, 1);
  });

  it("matches a scripted movie's intervening seeks and resets state between worker runs for missing-font checks", async () => {
    const htmlFile = path.join(dir, "font-script.html");
    await fs.writeFile(htmlFile, `<!doctype html><style>
      body{font:14px "Scarlet Test Missing Face",sans-serif}
      div{position:absolute;inset:0 0 0 50%;background:red;display:none}
      </style>Hi<div></div><script>
        window.scarletSeek = async t => {
          if (t === 0.1) document.querySelector("div").style.display = "block";
        };
      </script>`);
    const opts = { htmlFile, width: 160, height: 80, fps: 10, duration: 1, pages: 2, autoFormat: true, output: path.join(dir, "font-script.mov") };
    const times = [0.3, 0.6, 0];
    const clear = { keepClear: [[60, 20, 90, 80]] };
    const movie = await renderGraphic(opts);
    const expected = (await graphicCoverage(movie.output, times, opts, clear)).map(check => check.coveredPercent);
    // Frame 1 reveals the layer for good. A page that starts at frame 5 hasn't seen it, so one tab draws the whole movie.
    expect(expected).toEqual([[100], [100], [0]]);
    const checks = await renderGraphic({ ...opts, ffmpegPath: path.join(dir, "no-encoder") }, () => times);
    if (checks.format !== "checks") throw new Error("Expected check pictures only");
    const actual = await Promise.all(checks.output.map(async file => (await graphicCoverage(file, [0], opts, clear))[0]!.coveredPercent));
    expect(actual).toEqual(expected);
    expect(checks.output).toHaveLength(3);
  });

  it("lets each worker paint changed frames before later scripted checks", async () => {
    const htmlFile = path.join(dir, "font-transparent-opening.html");
    await fs.writeFile(htmlFile, `<!doctype html><style>
      body{font:14px "Scarlet Test Missing Face",sans-serif}
      div{position:absolute;inset:0 0 0 50%;background:red;display:none}
    </style>Hi<div></div><script>
      let painted = false;
      window.scarletSeek = t => {
        if (t === 0.1 || t === 0.6) {
          document.body.style.color = "blue";
          const wait = window.__scarletClock.waitPaint;
          window.__scarletClock.waitPaint = async () => { await wait(); painted = true; };
        }
        if ((t === 0.2 || t === 0.7) && painted) document.querySelector("div").style.display = "block";
      };
    </script>`);
    const opts = { htmlFile, width: 160, height: 80, fps: 10, duration: 1, pages: 2, autoFormat: true, output: path.join(dir, "transparent-opening.mov") };
    const movie = await renderGraphic(opts);
    const times = [0.3, 0.8];
    const sample = await renderGraphic(opts, () => times);
    if (sample.format !== "checks") throw new Error("Expected check pictures only");
    const clear = { keepClear: [[60, 20, 90, 80]] };
    for (const [i, time] of times.entries()) {
      for (const file of [movie.output, sample.output[i]!]) {
        expect((await graphicCoverage(file, [time], opts, clear))[0]!.coveredPercent).toEqual([100]);
      }
    }
  });

  it("deletes the samples when cancelled by the last progress update", async () => {
    const htmlFile = path.join(dir, "cancel-checks.html");
    await fs.writeFile(htmlFile, PAGE);
    const controller = new AbortController();
    await expect(renderGraphic({
      htmlFile, width: 160, height: 80, fps: 10, duration: 0.4, pages: 2,
      output: path.join(dir, "cancel-checks.mov"), signal: controller.signal,
      onProgress: fraction => { if (fraction === 1) controller.abort(); },
    }, () => [0, 0.3])).rejects.toThrow(/abort/i);
    expect((await fs.readdir(dir)).filter(f => f.startsWith("cancel-checks.check-"))).toEqual([]);
  });

  it("retains the no-motion diagnostic for a scripted title missing its font", async () => {
    const htmlFile = path.join(dir, "font-no-motion.html");
    await fs.writeFile(htmlFile, `<!doctype html><style>body{font:14px "Scarlet Test Missing Face",sans-serif}</style>
      Hi<script>window.scarletSeek = () => {};</script>`);
    const result = await renderGraphic({
      htmlFile, width: 160, height: 80, fps: 10, duration: 0.5, pages: 2, autoFormat: true,
      output: path.join(dir, "font-no-motion.mov"), ffmpegPath: path.join(dir, "no-encoder"),
    }, () => [0.1]);
    expect(result).toMatchObject({ format: "checks", hasAnimationHook: true, identicalFrames: true });
    expect(result.missingFonts).toHaveLength(1);
  });

  it("reads the part of a picture its page really shows, wherever the page places it in its box", async () => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=100x400", "-frames:v", "1", path.join(dir, "placed-page.png")]);
    const htmlFile = path.join(dir, "placed-page.html"), ways: Array<[css: string, top: number, bottom: number]> = [
      // A box 50 wide and 50 tall over a picture 50 × 200 once it covers: 50 of its 200 show, with 150 left over.
      ["object-fit:cover", 0.375, 0.625],
      ["object-fit:cover;object-position:top", 0, 0.25],
      ["object-fit:cover;object-position:50% 100%", 0.75, 1],
      ["object-fit:cover;object-position:50% 20%", 0.15, 0.4],
      ["object-fit:cover;object-position:0 -30px", 0.15, 0.4],
      ["object-fit:cover;object-position:left 0 bottom 10px", 0.8, 1],
      // Half as large on screen: its own pixels shrink with it.
      ["object-fit:cover;object-position:0 -30px;transform:scale(.5)", 0.15, 0.4],
      // At its own size, 400 tall, with 350 left over.
      ["object-fit:none;object-position:0 -100px", 0.25, 0.375],
      // A border takes 5 of the box at each side: 40 × 40 shows a picture 40 × 160.
      ["object-fit:cover;object-position:top;box-sizing:border-box;border:5px solid red", 0, 0.25],
      ["", 0, 1],
    ];
    await fs.writeFile(htmlFile, `<!doctype html><style>body{margin:0}img{position:absolute;width:50px;height:50px}</style>
      ${ways.map(([css], n) => `<img src="placed-page.png" style="left:${(n % 5) * 60}px;top:${Math.floor(n / 5) * 60}px;${css}">`).join("")}`);
    let parts: Array<[number, number]> = [];
    await renderGraphic({ htmlFile, width: 320, height: 120, fps: 10, duration: 0.3, pages: 1, output: path.join(dir, "placed-page.mov"),
      checkImages: images => { parts = images.map(({ sourceTop, sourceBottom }) => [sourceTop!, sourceBottom!]); } });
    expect(parts).toHaveLength(ways.length);
    for (const [n, [css, top, bottom]] of ways.entries()) {
      expect(parts[n]![0], css).toBeCloseTo(top, 4);
      expect(parts[n]![1], css).toBeCloseTo(bottom, 4);
    }
  });

  it("keeps image checks on every animation frame even when the page opens without an image", async () => {
    const htmlFile = path.join(dir, "no-initial-image.html");
    await fs.writeFile(htmlFile, PAGE);
    const checkImages = vi.fn();
    const progress: number[] = [];
    const result = await renderGraphic({
      htmlFile, width: 160, height: 80, fps: 10, duration: 0.5, pages: 2,
      output: path.join(dir, "no-initial-image.mov"), checkImages, onProgress: n => progress.push(n),
    }, () => [0.1]);
    expect(result).toMatchObject({ format: "checks", frames: 5, output: [expect.any(String)] });
    expect(checkImages).toHaveBeenCalledTimes(5);
    expect(progress.length).toBeGreaterThan(1);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
  });

  it("says where each picture sits, which part of it shows and when, and whether a mask fades it", async () => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=100x400", "-frames:v", "1", path.join(dir, "tall-page.png")]);
    const htmlFile = path.join(dir, "cropped-page.html");
    await fs.writeFile(htmlFile, `<!doctype html><style>body{margin:0}div{position:absolute;left:40px;top:10px;width:100px;height:40px;overflow:hidden}img{position:absolute;left:0;top:-100px}</style>
      <div><img src="tall-page.png"></div><div style="top:60px;height:20px;-webkit-mask-image:linear-gradient(#000,transparent)"><img src="tall-page.png"></div>
      <script>window.scarletSeek = t => { document.querySelector("img").style.top = t < 0.2 ? "-100px" : "-200px"; };</script>`);
    const seen: Array<{ at: number; parts: Array<Record<string, unknown>> }> = [];
    await renderGraphic({ htmlFile, width: 160, height: 80, fps: 10, duration: 0.5, pages: 1, output: path.join(dir, "cropped-page.mov"),
      checkImages: (images, at) => seen.push({ at, parts: images.map(({ x, y, width, height, sourceTop, sourceBottom, faded }) => ({ x, y, width, height, sourceTop, sourceBottom, ...(faded && { faded }) })) }) });
    const faded = { x: 40, y: 60, width: 100, height: 20, sourceTop: 0.25, sourceBottom: 0.3, faded: true };
    // The frames between are the same, so they aren't looked at again.
    expect(seen).toEqual([
      { at: 0, parts: [{ x: 40, y: 10, width: 100, height: 40, sourceTop: 0.25, sourceBottom: 0.35 }, faded] },
      { at: 0.2, parts: [{ x: 40, y: 10, width: 100, height: 40, sourceTop: 0.5, sourceBottom: 0.6 }, faded] }]);
  });

  it("goes straight to the pictures asked for once a slow page has taken its time over a missing font", async () => {
    const htmlFile = path.join(dir, "font-slow.html");
    // Opaque, so every changed frame would be drawn to be sure of it.
    await fs.writeFile(htmlFile, `<!doctype html><style>html{background:blue;font:14px "Scarlet Test Missing Face",sans-serif}</style>
      Hi<script>window.scarletSeek = t => { document.documentElement.style.background = t > 2 ? "red" : \`rgb(0,0,\${200 + Math.round(t * 20)})\`; };</script>`);
    const now = performance.now.bind(performance);
    let slow = 0, seeks = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + slow);
    try {
      const progress: number[] = [];
      const result = await renderGraphic({
        htmlFile, width: 160, height: 80, fps: 10, duration: 4, pages: 1, autoFormat: true, output: path.join(dir, "font-slow.mov"),
        checkImages: () => { if (++seeks === 8) slow = 30_000; }, onProgress: n => progress.push(n),
      }, () => [1, 3]);
      if (result.format !== "checks") throw new Error("Expected check pictures only");
      expect(result.missingFonts).toHaveLength(1);
      expect(result.output).toHaveLength(2);
      expect(new Set(await Promise.all(result.output.map(async file => (await fs.readFile(file)).toString("base64")))).size).toBe(2);
      expect(result.drawn).toBeLessThan(15);
      expect(seeks).toBeLessThan(15);
      expect(progress.at(-1)).toBe(1);
      // Frames nobody looked at aren't called the same.
      expect(result.identicalFrames).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it("still checks an image that appears between missing-font samples", async () => {
    const htmlFile = path.join(dir, "font-picture.html");
    await fs.writeFile(path.join(dir, "photo.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=", "base64",
    ));
    await fs.writeFile(htmlFile, `<!doctype html><style>
      body{font:14px "Scarlet Test Missing Face",sans-serif}
    </style>Hi<img width="40" height="40" src="photo.png">
    <script>
      window.scarletSeek = t => { document.images[0].style.width = t === 0.2 ? "120px" : "40px"; };
    </script>`);
    const output = path.join(dir, "font-picture.mov");
    await expect(renderGraphic({
      htmlFile, width: 160, height: 80, fps: 10, duration: 0.5, pages: 1, output,
      checkImages: images => { if (images.some(image => image.width >= 120)) throw new Error("image too large"); },
    }, () => [0, 0.4])).rejects.toThrow("image too large");
    await expect(fs.stat(path.join(dir, "font-picture.check-0.png"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the movie fallback for scripted opaque openings that can retry with alpha between probes", async () => {
    const htmlFile = path.join(dir, "font-opening.html");
    await fs.writeFile(htmlFile, `<!doctype html><style>
      html{background:blue;font:14px "Scarlet Test Missing Face",sans-serif}
      </style>Hi<script>
      let seen = false;
      window.scarletSeek = t => {
        if (t === 0) seen = true;
        document.documentElement.style.background = t === 0.1 ? "transparent" : seen ? "red" : "blue";
      };</script>`);
    const opts = { htmlFile, width: 160, height: 80, fps: 10, duration: 1, pages: 1, autoFormat: true, output: path.join(dir, "font-opening.mov") };
    const movie = await renderGraphic(opts);
    expect(movie.format).toBe("mov");
    const sample = await renderGraphic({ ...opts, output: path.join(dir, "retry.mov") }, () => [0.3]);
    expect(sample.missingFonts).toHaveLength(1);
    // Once the retry has selected the transparent path, its frame history is known.
    if (sample.format !== "checks") throw new Error("Expected checks on the alpha retry");
    const jpg = path.join(dir, "after-alpha-retry.jpg");
    await fs.writeFile(jpg, await graphicOver(movie.output, 0.3, null, opts));
    for (const file of [jpg, sample.output[0]!]) expect((await pixel(file, 80, 40))[0]).toBeGreaterThan(235);

    // A truly opaque movie can retain frame zero, so the worker begins at frame one.
    await fs.writeFile(htmlFile, (await fs.readFile(htmlFile, "utf8")).replace("t === 0.1", "false"));
    const opaque = await renderGraphic({ ...opts, output: path.join(dir, "stays-opaque.mov"), ffmpegPath: path.join(dir, "no-encoder") }, () => [0, 0.3]);
    if (opaque.format !== "checks") throw new Error("Expected check pictures only");
    expect((await pixel(opaque.output[0]!, 80, 40))[0]).toBeGreaterThan(235);
    expect((await pixel(opaque.output[1]!, 80, 40))[2]).toBeGreaterThan(235);
  });

  it("matches the movie on a check rounded to a frame boundary by the media reader", async () => {
    const htmlFile = path.join(dir, "seek-precision.html");
    await fs.writeFile(htmlFile, `<!doctype html><script>
      window.scarletSeek = t => { document.body.style.background = t > 0.125 ? "blue" : "red"; };
    </script>`);
    const opts = { htmlFile, width: 64, height: 64, duration: 0.5, fps: 24, output: path.join(dir, "seek-precision.mov") };
    const movie = await renderGraphic(opts);
    const times = [0.1250002, 0.126];
    const preview = await renderGraphic(opts, () => times, "preview");
    if (preview.format !== "checks") throw new Error("Expected check pictures");
    for (const [i, time] of times.entries()) {
      const jpg = path.join(dir, `seek-precision-${i}.jpg`);
      await fs.writeFile(jpg, await graphicOver(movie.output, time, null, opts));
      for (const file of [jpg, preview.output[i]!]) expect((await pixel(file, 32, 32))[i === 0 ? 0 : 2]).toBeGreaterThan(230);
    }
  });

  it("seeks straight to the requested moments for a long scripted layout preview", async () => {
    const htmlFile = path.join(dir, "long-preview.html");
    await fs.writeFile(htmlFile, `<!doctype html><style>body{margin:0}</style><script>
      window.scarletSeek = async t => {
        if (t !== 590) throw new Error("unexpected preview seek " + t);
        document.body.style.background = "red";
      };
    </script>`);
    const result = await renderGraphic({
      htmlFile, width: 64, height: 64, duration: 600, fps: 120, autoFormat: true,
      output: path.join(dir, "long-preview.mov"), ffmpegPath: path.join(dir, "no-encoder"),
    }, () => [590, 590], "preview");
    expect(result).toMatchObject({ format: "checks", frames: 72000, drawn: 1, problems: [] });
    expect((await pixel(result.output[0]!, 32, 32))[0]).toBeGreaterThan(235);
  });

  it("removes a partially drawn layout preview when the request is cancelled", async () => {
    const htmlFile = path.join(dir, "cancel-preview.html");
    await fs.writeFile(htmlFile, PAGE);
    const controller = new AbortController();
    await expect(renderGraphic({
      htmlFile, width: 160, height: 80, duration: 2, fps: 10, output: path.join(dir, "cancel-preview.mov"),
      signal: controller.signal, onProgress: () => controller.abort(),
    }, () => [0, 1], "preview")).rejects.toThrow(/abort/i);
    expect((await fs.readdir(dir)).filter(f => f.startsWith("cancel-preview.check-"))).toEqual([]);
  });

  it("checks layout at the chosen times with normal fonts and no encoder or finished movie", async () => {
    const htmlFile = path.join(dir, "layout.html");
    const output = path.join(dir, "layout.mov");
    await fs.writeFile(htmlFile, PAGE.replace('"Scarlet Test Missing Face", ', ""));
    const checkLegibility = vi.fn();
    const result = await renderGraphic({
      htmlFile, width: 320, height: 180, scale: 2, fps: 30, duration: 60, output, autoFormat: true,
      ffmpegPath: path.join(dir, "no-encoder"), checkLegibility,
    }, () => [0.8, 0, 0.8], "preview");
    expect(result).toMatchObject({ format: "checks", frames: 1800, drawn: 2, missingFonts: [] });
    expect(checkLegibility).toHaveBeenCalledTimes(2);
    expect(result.output[0]).toBe(result.output[2]);
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await probeMedia(result.output[0]!)).toMatchObject({ width: 640, height: 360, hasAlpha: true });
  });

  it("names the font of words the page writes only at a previewed moment", async () => {
    const htmlFile = path.join(dir, "late-font-preview.html");
    await fs.writeFile(htmlFile, `<!doctype html><style>body{margin:0;font:40px Arial}</style><div id="line"></div><script>
      window.scarletSeek = t => { line.innerHTML = t < 1 ? "" : '<span style="font-family:Scarlet Test Later Face">Later</span>'; };
    </script>`);
    const preview = (name: string, times: number[]) => renderGraphic({
      htmlFile, width: 160, height: 80, duration: 2, fps: 10, output: path.join(dir, `${name}.mov`), autoFormat: true,
    }, () => times, "preview");
    const { missingFonts, installedFonts } = await preview("late-font", [0, 1.5]);
    expect(missingFonts.map(f => f.family)).toEqual(["Scarlet Test Later Face"]);
    expect(installedFonts.length).toBeGreaterThan(0);
    expect((await preview("no-late-font", [0, 0.5])).missingFonts).toEqual([]);
  });

  it("leaves normal animation rendering alone when all fonts are present", async () => {
    const htmlFile = path.join(dir, "font-present.html");
    const output = path.join(dir, "font-present.mov");
    await fs.writeFile(htmlFile, PAGE.replace('"Scarlet Test Missing Face", ', ""));
    const plan = vi.fn(() => [0]);
    const result = await renderGraphic({ htmlFile, width: 320, height: 180, fps: 10, duration: 0.5, output, pages: 1 }, plan);
    expect(plan).not.toHaveBeenCalled();
    expect(result).toMatchObject({ format: "mov", frames: 5, drawn: 5, missingFonts: [] });
    expect(await probeMedia(output)).toMatchObject({ width: 320, height: 180, hasAlpha: true, fps: 10 });
  });

  it("writes every frame with alpha, steps CSS animations by the frame's time, and names a font it couldn't find", async () => {
    const html = path.join(dir, "bar.html");
    await fs.writeFile(html, PAGE);
    const output = path.join(dir, "bar.mov");
    const result = await renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 10, duration: 1, output });
    expect(result.frames).toBe(10);
    // A page with an animation is drawn at every frame.
    expect(result.drawn).toBe(10);
    expect(result.missingFonts).toEqual([{ family: "Scarlet Test Missing Face", sample: "Hi" }]);
    const probe = await probeMedia(output);
    expect(probe).toMatchObject({ hasAlpha: true, width: 320, height: 180, fps: 10 });
    expect(probe.duration).toBeCloseTo(1, 1);

    // Halfway through the slide the bar has moved half its run; once in, it sits at 10% to 50% of the width.
    const [early, settled] = await graphicCoverage(output, [0.25, 0.8], { width: 320, height: 180 });
    expect(settled!.box).toMatchObject({ left: expect.closeTo(0.025, 1), right: expect.closeTo(0.5, 1), bottom: expect.closeTo(0.8, 1) });
    expect(early!.box!.right).toBeLessThan(0.2);

    // Laid over a blue picture in the render graph, the bar is red and the rest of the frame stays blue.
    const blue = path.join(dir, "blue.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=2:r=10", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", blue]);
    const project: Project = createProject("Graphic", { width: 320, height: 180, fps: 10, aspect: "custom" });
    project.media.push(
      { id: "bg", kind: "video", name: "blue.mp4", path: "blue.mp4", duration: 2, fps: 10, width: 320, height: 180, hasAudio: false, hasAlpha: false },
      { id: "gfx", kind: "graphic", name: "bar.mov", path: "bar.mov", duration: 1, fps: 10, width: 320, height: 180, hasAudio: false, hasAlpha: true },
    );
    const timeline: Timeline = {
      version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [], captionStyle: {},
      tracks: [
        { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [makeMediaClip("bg", 0, 2, 0, { id: "c1" })] },
        { id: "v2", kind: "video", name: "V2", muted: false, hidden: false, clips: [makeMediaClip("gfx", 0, 1, 0.5, { id: "g1" })] },
      ],
    } as Timeline;
    const frame = path.join(dir, "frame.jpg");
    const jpeg = await renderTimelineFrame(project, timeline, { start: 1.3, end: 1.4 }, dir, undefined, 320);
    await fs.writeFile(frame, jpeg);
    const [r, g, b] = await pixel(frame, 96, 126);
    expect(r).toBeGreaterThan(200);
    expect(g + b).toBeLessThan(80);
    const [r2, , b2] = await pixel(frame, 250, 30);
    expect(b2).toBeGreaterThan(200);
    expect(r2).toBeLessThan(60);
  });

  it("writes every frame of a short still and reports progress before the four-frame hold optimization", async () => {
    const htmlFile = path.join(dir, "short-still.html");
    await fs.writeFile(htmlFile, '<!doctype html><style>body{background:rgba(255,0,0,.5)}</style>');
    const output = path.join(dir, "short-still.mov");
    const progress: number[] = [];
    const result = await renderGraphic({
      htmlFile, width: 64, height: 64, fps: 10, duration: 0.3, output, onProgress: fraction => progress.push(fraction),
    });
    expect(result).toMatchObject({ format: "mov", frames: 3, drawn: 2, identicalFrames: true });
    expect(result.holds).toBeUndefined();
    expect(progress).toEqual([1 / 3, 2 / 3, 1]);
    expect(await alpha(output)).toEqual(Array(3).fill(expect.closeTo(128, -1)));
  });

  it("removes a short still cancelled between frames", async () => {
    const htmlFile = path.join(dir, "cancel-still.html");
    await fs.writeFile(htmlFile, "<!doctype html><body>Still</body>");
    const output = path.join(dir, "cancel-still.mov");
    await fs.writeFile(output, "stale");
    const controller = new AbortController();
    const progress: number[] = [];
    await expect(renderGraphic({
      htmlFile, width: 64, height: 64, fps: 10, duration: 0.3, output, signal: controller.signal,
      onProgress: fraction => { progress.push(fraction); controller.abort(); },
    })).rejects.toThrow(/abort/i);
    expect(progress).toEqual([1 / 3]);
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("draws a page that doesn't change twice and holds it for its length, and draws one a script changes in full", async () => {
    const card = `<!doctype html><html><head><style>html,body{margin:0;background:transparent}
      .card{position:absolute;left:10%;top:20%;width:40%;height:60%;background:rgb(255,0,0)}</style></head><body><div class="card"></div></body></html>`;
    const html = path.join(dir, "card.html");
    await fs.writeFile(html, card);
    const output = path.join(dir, "card.mov");
    const result = await renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 10, duration: 3, output });
    expect(result).toMatchObject({ frames: 30, drawn: 2 });
    const probe = await probeMedia(output);
    expect(probe).toMatchObject({ hasAlpha: true, width: 320, height: 180, fps: 10 });
    expect(probe.duration).toBeCloseTo(3, 1);
    const [start, end] = await graphicCoverage(output, [0, 2.9], { width: 320, height: 180 });
    expect(start!.box).toMatchObject({ left: expect.closeTo(0.1, 1), right: expect.closeTo(0.5, 1), top: expect.closeTo(0.2, 1), bottom: expect.closeTo(0.8, 1) });
    expect(end!.box).toEqual(start!.box);

    // The same card moved by the page's own clock is not a still, though it has no CSS animation.
    const moved = path.join(dir, "moved.html");
    await fs.writeFile(moved, card.replace("</body>", `<script>window.scarletSeek = s => { document.querySelector(".card").style.left = (10 + s * 10) + "%"; };</script></body>`));
    const all = await renderGraphic({ htmlFile: moved, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "moved.mov") });
    expect(all).toMatchObject({ frames: 10, drawn: 10 });

    // A scarletSeek graphic that animates in, holds static, and animates out skips Chrome captures during the static hold
    // and reuses the encoded ProRes hold frame while preserving exact duration, alpha and motion.
    const gated = path.join(dir, "gated.html");
    await fs.writeFile(gated, card.replace("</body>", `<script>
      const box = document.querySelector(".card");
      window.scarletSeek = t => {
        const enter = Math.max(0, Math.min(1, t / 0.3));
        const exit = Math.max(0, Math.min(1, (3 - t) / 0.3));
        const g = Math.min(enter, exit);
        box.style.transform = "translate3d(" + ((1 - g) * 200).toFixed(2) + "px, 0px, 0px)";
      };
      window.scarletSeek(0);
    </script></body>`));
    const gatedOut = path.join(dir, "gated.mov");
    const gatedRes = await renderGraphic({ htmlFile: gated, width: 320, height: 180, fps: 10, duration: 3, output: gatedOut });
    expect(gatedRes.frames).toBe(30);
    expect(gatedRes.drawn).toBeLessThan(15);
    const gatedProbe = await probeMedia(gatedOut);
    expect(gatedProbe).toMatchObject({ hasAlpha: true, width: 320, height: 180, fps: 10 });
    expect(gatedProbe.duration).toBeCloseTo(3, 1);
    const [mid, late] = await graphicCoverage(gatedOut, [1.5, 2.85], { width: 320, height: 180 });
    expect(mid!.box).toMatchObject({ left: expect.closeTo(0.1, 1), right: expect.closeTo(0.5, 1) });
    expect(late!.box!.left).toBeGreaterThan(0.3);
  });

  describe("a graphic that moves without a change to its markup", () => {
    const drawing = (shapes: string) => `<svg viewBox="0 0 100 20" width="100" height="20" style="display:block">${shapes}</svg>`;
    const bar = `<rect width="10" height="20" fill="red"/>`;
    const at = Array.from({ length: 10 }, (_, i) => i);
    /** A page 100 wide with a red bar 10 wide. `script` sets \`go\`, which puts it at a place. */
    const render = async (body: string, script: string, seconds: number, seek = "t => go(Math.round(t * 10) * 10)") => {
      const htmlFile = path.join(dir, "unmarked.html");
      await fs.writeFile(htmlFile, `<!doctype html><style>body { margin: 0 } i { position: absolute; width: 10px; height: 20px; background: red }</style>${body}<script>let go; ${script}; window.scarletSeek = ${seek};</script>`);
      return renderGraphic({ htmlFile, width: 100, height: 20, fps: 10, duration: seconds, output: path.join(dir, "unmarked.mov"), pages: 1 });
    };

    it.each([
      ["a style sheet of its own", `<i></i>`, `const own = new CSSStyleSheet(); document.adoptedStyleSheets = [own]; go = x => own.replaceSync("i { left: " + x + "px }")`],
      ["style sheets it switches off", `${at.map(i => `<style class="at">i { left: ${i * 10}px }</style>`).join("")}<i></i>`, `const all = [...document.querySelectorAll(".at")]; go = x => all.forEach((style, i) => { style.sheet.disabled = i !== x / 10; })`],
      ["style sheets it gives another medium", `${at.map(i => `<style class="at">i { left: ${i * 10}px }</style>`).join("")}<i></i>`, `const all = [...document.querySelectorAll(".at")]; go = x => all.forEach((style, i) => { style.sheet.media.mediaText = i === x / 10 ? "all" : "print"; })`],
      ["a closed shadow root", `<div></div>`, `const root = document.querySelector("div").attachShadow({ mode: "closed" }); root.innerHTML = '<i style="position:absolute;width:10px;height:20px;background:red"></i>'; go = x => { root.firstChild.style.left = x + "px"; }`],
      ["highlighted words", `<style>p { margin: 0; font: 10px/20px monospace; letter-spacing: calc(10px - 1ch); color: transparent } ::highlight(said) { background: red }</style><p>abcdefghij</p>`, `const words = document.querySelector("p").firstChild; go = x => { const said = new Range(); said.setStart(words, x / 10); said.setEnd(words, x / 10 + 1); CSS.highlights.set("said", new Highlight(said)); }`],
      ["a shape's x", drawing(bar), `go = x => { document.querySelector("rect").x.baseVal.value = x; }`],
      ["a shape's transform", drawing(bar.replace("<rect", `<rect transform="translate(0)"`)), `go = x => document.querySelector("rect").transform.baseVal.getItem(0).setTranslate(x, 0)`],
      ["a shape's points", drawing(`<polygon points="0,0 10,0 10,20 0,20" fill="red"/>`), `go = x => [0, 10, 10, 0].forEach((side, i) => { document.querySelector("polygon").points.getItem(i).x = x + side; })`],
      ["the part of a drawing it shows", drawing(bar), `go = x => { document.querySelector("svg").viewBox.baseVal.x = -x; }`],
    ])("shows every frame when it moves by %s", async (_, body, script) => {
      const { output, drawn } = await render(body, script, 1);
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-vf", "alphaextract,scale=10:1:flags=area,format=gray", "-f", "rawvideo", "pipe:1"]);
      // Which tenth of the picture the bar is in, frame by frame.
      expect(at.map(frame => stdout.subarray(frame * 10, frame * 10 + 10).findIndex(alpha => alpha > 128))).toEqual(at);
      expect(drawn).toBe(10);
    });

    it("still holds one picture while it stands still", async () => {
      const { frames, drawn } = await render(`<i></i>${drawing(bar)}`, `const own = new CSSStyleSheet(); document.adoptedStyleSheets = [own];
        go = x => { own.replaceSync("i { left: " + x + "px }"); document.querySelector("rect").x.baseVal.value = x; }`, 3, "t => go(Math.min(3, Math.round(t * 10)) * 10)");
      expect(frames).toBe(30);
      expect(drawn).toBeLessThan(8);
    });
  });

  it("shows a clip at the moment the page seeks it to, whether or not the page waits for it", async () => {
    // One key frame, as in many screen recordings: a seek decodes everything before the moment asked for.
    const second = (colour: string) => ["-f", "lavfi", "-i", `color=${colour}:s=1280x720:d=1:r=30`];
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...second("red"), ...second("lime"), ...second("blue"),
      "-filter_complex", "[0][1][2]concat=n=3,noise=alls=30:allf=t", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "8M", "-g", "999", path.join(dir, "clip.webm")]);
    const draw = async (name: string, seek: string) => {
      const htmlFile = path.join(dir, `${name}.html`);
      await fs.writeFile(htmlFile, `<!doctype html><html><body style="margin:0;background:transparent"><video src="clip.webm" muted preload="auto" style="width:320px;height:180px"></video>
        <script>const clip = document.querySelector("video"); window.scarletSeek = ${seek};</script></body></html>`);
      const { output, problems } = await renderGraphic({ htmlFile, width: 320, height: 180, fps: 5, duration: 3, autoFormat: true, output: path.join(dir, `${name}.mov`) });
      expect(problems).toEqual([]);
      return colours(output);
    };
    expect(await draw("clip-waits", `t => new Promise(done => { clip.onseeked = done; clip.currentTime = t + 0.001; })`)).toBe("RRRRRGGGGGBBBBB");
    expect(await draw("clip-set", "t => { clip.currentTime = t; }")).toBe("RRRRRGGGGGBBBBB");
  });

  it("draws every scene with its own picture and lettering from its first frame, however late the page asks for them", async () => {
    for (const colour of ["red", "lime", "blue"]) {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=${colour}:s=64x64`, "-frames:v", "1", path.join(dir, `${colour}.png`)]);
      await fs.writeFile(path.join(dir, `${colour}.svg`), `<svg xmlns="http://www.w3.org/2000/svg"><rect id="icon" width="100%" height="100%" fill="${colour}"/></svg>`);
      // Large enough that Chrome puts off decoding it where the page allows that.
      await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=${colour}:s=7680x4320`, "-frames:v", "1", path.join(dir, `large-${colour}.png`)]);
    }
    await fs.writeFile(path.join(dir, "square.ttf"), Buffer.from(SQUARE_FONT, "base64"));
    // Three scenes of five frames each. `show` runs as the page moves to another, and brings in what nothing asked for before.
    const page = (body: string, show: string) => `<!doctype html><html><head><style>
        @font-face{font-family:Square;src:url(square.ttf)}
        body{margin:0;background:transparent}
        img,div,p,svg,object{position:absolute;inset:0;margin:0;width:160px;height:90px}
      </style></head><body>${body}<script>
        const colours = ["red", "lime", "blue"], show = ${show};
        let scene = 0;
        window.scarletSeek = t => { const next = Math.floor(t); if (next !== scene) show(scene = next); };
      </script></body></html>`;
    const each = (tag: (colour: string, later: string) => string) => ["red", "lime", "blue"].map((colour, i) => tag(colour, i ? " hidden" : "")).join("");
    const pages = {
      swapped: page(`<img src="red.png">`, `n => { document.images[0].src = colours[n] + ".png"; }`),
      "decoded late": page(`<img src="large-red.png" decoding="async">`, `n => { document.images[0].src = "large-" + colours[n] + ".png"; }`),
      written: page(`<img src="red.png">`, `n => { document.body.innerHTML = '<img src="' + colours[n] + '.png">'; }`),
      hidden: page(each((colour, later) => `<div style="background:url(${colour}.png)"${later}></div>`),
        `n => document.querySelectorAll("div").forEach((div, i) => { div.hidden = i !== n; })`),
      lettered: page(`<img src="red.png">`, `n => { document.body.innerHTML = '<p style="font:90px/1 Square;text-align:center;color:' + colours[n] + '">X</p>'; }`),
      lazy: page(each((colour, later) => `<img src="${colour}.png" loading="lazy"${later}>`),
        `n => [...document.images].forEach((img, i) => { img.hidden = i !== n; })`),
      icon: page(`<img src="red.png">`, `n => { document.body.innerHTML = '<svg><use href="' + colours[n] + '.svg#icon"/></svg>'; }`),
      object: page(`<img src="red.png">`, `n => { document.body.innerHTML = '<object data="' + colours[n] + '.svg"></object>'; }`),
    };
    // What the later scenes need arrives late, as large files do on a busy computer.
    const open = cdp.openPage;
    const slow = vi.spyOn(cdp, "openPage").mockImplementation((browser, url, size, signal, opts) => open(browser, url, size, signal, {
      ...opts,
      allowRequest: async file => {
        if (/lime|blue|square/.test(file)) await new Promise(resolve => setTimeout(resolve, 300));
        return opts!.allowRequest!(file);
      },
    }));
    const drawn: Record<string, string> = {};
    try {
      for (const [name, html] of Object.entries(pages)) {
        const htmlFile = path.join(dir, `scenes-${name}.html`);
        await fs.writeFile(htmlFile, html);
        drawn[name] = await renderGraphic({
          htmlFile, width: 160, height: 90, fps: 5, duration: 3, autoFormat: true, output: path.join(dir, `scenes-${name}.mov`), signal: AbortSignal.timeout(45_000),
        }).then(({ output }) => colours(output), String);
      }
    } finally { slow.mockRestore(); }
    const right = "RRRRRGGGGGBBBBB";
    expect(drawn).toEqual({ swapped: right, "decoded late": right, written: right, hidden: right, lettered: right, lazy: right, icon: right, object: right });
  });

  it("says what it stopped waiting for, and draws the graphic without it", async () => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=64x64:d=1:r=10", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", path.join(dir, "stalls.webm")]);
    const htmlFile = path.join(dir, "stalls.html");
    // The clip never finds its moment, on a clock that gets through the half minute at once. The picture never arrives.
    await fs.writeFile(htmlFile, `<!doctype html><video src="stalls.webm" muted preload="auto"></video><p>Hi</p><script>
      let now = 0;
      performance.now = () => now += 20_000;
      Object.defineProperty(document.querySelector("video"), "seeking", { value: true });
      window.scarletSeek = () => { document.querySelector("p").style.background = "url(never.png)"; };
    </script>`);
    const { openPage: open, filesArrive: arrive } = cdp;
    const held = vi.spyOn(cdp, "openPage").mockImplementation((browser, url, size, signal, opts) => open(browser, url, size, signal, {
      ...opts, allowRequest: file => file.endsWith("/never.png") ? new Promise<boolean>(() => {}) : opts!.allowRequest!(file),
    }));
    const short = vi.spyOn(cdp, "filesArrive").mockImplementation((browser, page) => arrive(browser, page, 200));
    try {
      const { problems } = await renderGraphic({
        htmlFile, width: 160, height: 90, fps: 5, duration: 1, autoFormat: true, output: path.join(dir, "stalls.mov"), signal: AbortSignal.timeout(45_000),
      });
      expect(problems).toEqual([
        "console.error: stalls.webm took too long to show the moment it was sought to, so it may show another",
        "never.png was still loading after 30 s, so the frames were drawn without waiting for it or for anything after it.",
      ]);
    } finally { held.mockRestore(); short.mockRestore(); }
  });

  it("names the missing font of words a page writes only as it plays", async () => {
    // Nothing on the page asks for the font until it is sought.
    const page = async (name: string, when: string) => {
      const htmlFile = path.join(dir, `${name}.html`);
      await fs.writeFile(htmlFile, `<!doctype html><p style="font:20px 'Scarlet Test Missing Face', sans-serif"></p>
        <script>window.scarletSeek = t => { document.querySelector("p").textContent = ${when} ? "Later" : ""; };</script>`);
      return { htmlFile, width: 160, height: 80 };
    };
    const movie = { fps: 10, duration: 2, autoFormat: true };
    // Known before the movie is drawn, so only the check pictures are.
    const checks = await renderGraphic({ ...await page("font-later", "true"), ...movie, output: path.join(dir, "font-later.mov") }, () => [0.5]);
    // Up for so short a time that only drawing every frame finds them.
    const brief = await renderGraphic({ ...await page("font-brief", "t > 0.05 && t < 0.35"), ...movie, output: path.join(dir, "font-brief.mov") });
    const still = await renderGraphicStill({ ...await page("font-still", "t > 0.5"), time: 1 });
    const missing = [{ family: "Scarlet Test Missing Face", sample: "Later" }];
    expect([checks.format, checks.missingFonts, brief.missingFonts, still.missingFonts]).toEqual(["checks", missing, missing, missing]);
  });

  it("counts a font whose file never arrives as missing, rather than waiting for it", async () => {
    const htmlFile = path.join(dir, "font-never.html");
    // The page's clock gets through the half minute at once.
    await fs.writeFile(htmlFile, `<!doctype html><style>@font-face { font-family: Never; src: url(never.ttf) }</style><p style="font:20px Never, sans-serif"></p><script>
      const wait = setTimeout;
      window.setTimeout = (run, ms) => wait(run, Math.min(ms, 200));
      window.scarletSeek = () => { document.querySelector("p").textContent = "Later"; };
    </script>`);
    const { openPage: open, filesArrive: arrive } = cdp;
    const held = vi.spyOn(cdp, "openPage").mockImplementation((browser, url, size, signal, opts) => open(browser, url, size, signal, {
      ...opts, allowRequest: file => file.endsWith("/never.ttf") ? new Promise<boolean>(() => {}) : opts!.allowRequest!(file),
    }));
    const short = vi.spyOn(cdp, "filesArrive").mockImplementation((browser, page) => arrive(browser, page, 200));
    try {
      const { missingFonts } = await renderGraphicStill({ htmlFile, width: 160, height: 80, time: 0, answerMs: 30_000 });
      expect(missingFonts).toEqual([{ family: "Never", sample: "Later" }]);
    } finally { held.mockRestore(); short.mockRestore(); }
  });

  it.each<[string, { script: string; says: RegExp; answerMs?: number; crashes?: "waiting" | "drawing" }]>([
    ["that waits for a picture that isn't there", { answerMs: 8000, says: /stopped answering at 0 s and was given up on after 8 s.*\n.*404.*nowhere\.png/,
      script: `window.scarletSeek = () => new Promise(done => { const img = new Image(); img.onload = done; img.src = "nowhere.png"; });` }],
    ["whose script never ends", { answerMs: 4000, says: /stopped answering at 0 s and was given up on after 4 s/, script: "window.scarletSeek = () => { for (;;); };" }],
    ["that crashes", { crashes: "waiting", says: /page crashed/, script: "window.scarletSeek = () => new Promise(() => {});" }],
    ["that crashes while its picture is taken", { crashes: "drawing", says: /page crashed/, script: "" }],
  ])("gives up on a page %s, and leaves none of its Chrome behind", async (_, { script, says, answerMs, crashes }) => {
    const htmlFile = path.join(dir, "stuck.html");
    await fs.writeFile(htmlFile, `<!doctype html><p>Hi</p><script>${script}</script>`);
    const started: { id: number; type: string }[] = [];
    const open = cdp.openPage;
    const watched = vi.spyOn(cdp, "openPage").mockImplementation(async (browser, ...rest) => {
      const page = await open(browser, ...rest);
      const { processInfo } = await browser.send("SystemInfo.getProcessInfo") as { processInfo: typeof started };
      started.push(...processInfo);
      const send = cdp.Browser.prototype.send.bind(browser);
      const crash = () => void send("Page.crash", {}, page.sessionId).catch(() => undefined);
      if (crashes === "waiting") setTimeout(crash, 1000);
      if (crashes === "drawing") vi.spyOn(browser, "send").mockImplementation((method, ...asked) => {
        if (method === "Page.captureScreenshot") crash();
        return send(method, ...asked);
      });
      return page;
    });
    try {
      // Stopped after a while, should the page be waited for without end.
      const failed = await renderGraphic({
        htmlFile, width: 160, height: 80, fps: 10, duration: 1, autoFormat: true, output: path.join(dir, "stuck.mov"), answerMs, signal: AbortSignal.timeout(45_000),
      }).then(() => undefined, (error: cdp.GraphicPageError) => error);
      // The page's own mistake, like a script that throws: whoever wrote it is told what it reported before.
      expect(failed).toMatchObject({ name: "GraphicPageError" });
      expect([failed!.message, ...failed!.problems].join("\n")).toMatch(says);
    } finally { watched.mockRestore(); }
    expect(started.length).toBeGreaterThan(1);
    const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    // Chrome's helpers end by themselves once it is gone. During all the tests on GitHub's Windows computers that took up to
    // 36 s (240 pages, 2026-12-19), and none stayed.
    await vi.waitFor(() => expect(started.filter(({ id }) => running(id)).map(({ id, type }) => `${type} ${id}`)).toEqual([]), { timeout: 120_000, interval: 200 });
  });

  it("gives up on a page while its second Chrome is still starting, and closes that one too", async () => {
    const htmlFile = path.join(dir, "second-chrome.html");
    await fs.writeFile(htmlFile, PAGE);
    // Both start together, and the first tab only looks the page over.
    const failing = vi.spyOn(cdp, "openPage").mockRejectedValue(new Error("no such page"));
    const launch = vi.spyOn(cdp.Browser, "launch");
    try {
      await expect(renderGraphic({ htmlFile, width: 160, height: 80, fps: 10, duration: 2, pages: 2, autoFormat: true, output: path.join(dir, "second-chrome.mov") }))
        .rejects.toThrow("no such page");
      expect(launch).toHaveBeenCalledTimes(2);
      // One that is stopped as it starts never becomes a browser to close.
      const browsers = (await Promise.allSettled(launch.mock.results.map(result => result.value as Promise<cdp.Browser>)))
        .flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      try {
        await vi.waitFor(() => expect(browsers.filter(b => b.isAlive())).toEqual([]), { timeout: 5000 });
      } finally { await Promise.all(browsers.map(b => b.close())); }
    } finally { failing.mockRestore(); launch.mockRestore(); }
  });

  it("closes a message box a page opens, and draws the page", async () => {
    const draw = async (name: string, script: string) => {
      const htmlFile = path.join(dir, `${name}.html`);
      await fs.writeFile(htmlFile, `<!doctype html><body style="margin:0;background:red"><script>${script}</script></body>`);
      return renderGraphic({ htmlFile, width: 160, height: 80, fps: 5, duration: 1, autoFormat: true, output: path.join(dir, `${name}.mov`), signal: AbortSignal.timeout(45_000) })
        .then(async ({ output, problems }) => [(await colours(output))[0], ...problems], String);
    };
    expect([
      await draw("box-loading", `alert("Loaded")`),
      await draw("box-playing", `window.scarletSeek = t => { if (t > 0.5) confirm("Go on?"); };`),
    ]).toEqual([
      ["R", "The page opened a message box, which was closed: Loaded"],
      ["R", "The page opened a message box, which was closed: Go on?"],
    ]);
  });

  it("draws one moment as a transparent PNG at the size asked", async () => {
    const html = path.join(dir, "still.html");
    await fs.writeFile(html, PAGE);
    const { png, missingFonts } = await renderGraphicStill({ htmlFile: html, width: 320, height: 180, time: 0.8, outputWidth: 160 });
    expect(missingFonts).toHaveLength(1);
    const file = path.join(dir, "still.png");
    await fs.writeFile(file, png);
    expect(png.readUInt32BE(16)).toBe(160);
    expect(png.readUInt32BE(20)).toBe(90);
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vf", "crop=1:1:150:10", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]);
    expect(stdout[3]).toBe(0);
  });

  it("draws the same frames on several tabs as on one, so slow motion doesn't shake", async () => {
    // A card that drifts and grows a little, as a lower third does: Chrome keeps such a layer's picture from frame to
    // frame, so tabs taking turns drew neighbouring frames from different histories and the card shook (2026-12-01).
    const html = path.join(dir, "drift.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;background:transparent">
      <div id="card" style="position:absolute;left:20px;top:20px;width:200px;padding:12px;background:rgba(16,16,16,.9);color:#fff;
        font:700 28px Helvetica, Arial, sans-serif;will-change:transform,opacity">SHA-256 backbone</div>
      <script>window.scarletSeek = t => { const card = document.getElementById("card");
        card.style.opacity = Math.min(1, t / 0.3).toFixed(4);
        card.style.transform = "translate3d(0," + (Math.sin(t * 1.4) * 5).toFixed(1) + "px,0) scale(" + (1 + t * 0.01).toFixed(4) + ")"; };
      window.scarletSeek(0);</script></body></html>`);
    // The browsers' pages draw it differently from the one that drew it from the start, so one tab draws the movie.
    const frames = async (pages: number) => {
      const { output } = await renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 30, duration: 1, output: path.join(dir, `drift-${pages}.mov`), pages });
      return (await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-f", "framemd5", "pipe:1"])).stdout.toString();
    };
    expect(await frames(4)).toBe(await frames(1));
  });

  it("draws every page once before its first jump, so how far Chrome had got by then changes no picture", async () => {
    const htmlFile = path.join(dir, "first-draw.html");
    await fs.writeFile(htmlFile, PAGE);
    const first = new Map<string, "drawn" | "moved">(), send = cdp.Browser.prototype.send;
    const spy = vi.spyOn(cdp.Browser.prototype, "send").mockImplementation(function (this: cdp.Browser, method, params, page) {
      const did = method === "Page.captureScreenshot" ? "drawn" : String(params?.expression).includes("__scarletFrame(") ? "moved" : undefined;
      if (page && did && !first.has(page)) first.set(page, did);
      return send.call(this, method, params, page);
    });
    try {
      // To find a graphic's format, one more page looks through it first. None of what it draws is kept.
      for (const [autoFormat, moved] of [[false, 0], [true, 1]] as const) {
        first.clear();
        await renderGraphic({ htmlFile, width: 160, height: 90, fps: 30, duration: 1, pages: 3, autoFormat, output: path.join(dir, "first-draw.mov") });
        expect(first.size).toBeGreaterThanOrEqual(3 + moved);
        expect([...first.values()].filter(did => did === "moved")).toHaveLength(moved);
      }
    } finally { spy.mockRestore(); }
  });

  /** A page whose card is painted by the first seek near the start, for good, and a moving dot. */
  const REMEMBERS = `<!doctype html><style>
      html,body{margin:0;background:transparent}
      #card{position:absolute;left:20px;top:60px;width:240px;height:60px;color:#fff;font:700 28px Helvetica,Arial,sans-serif}
      #dot{position:absolute;left:0;top:10px;width:14px;height:14px;background:#fff}
    </style><div id="card">Hello there</div><div id="dot"></div><script>
      let from;
      window.scarletSeek = t => {
        from ??= t;
        document.getElementById("card").style.background = from < 0.05 ? "#101010" : "LATER";
        document.getElementById("dot").style.left = t * 100 + "px";
      };
    </script>`;

  it("joins tabs whose pictures differ by less than anyone sees, and starts again on one tab only for more", async () => {
    const start = vi.spyOn(cdp.Browser, "launch");
    try {
      for (const [later, browsers] of [["#131313", 3], ["#181818", 4]] as const) {
        start.mockClear();
        const htmlFile = path.join(dir, `remembers-${browsers}.html`);
        await fs.writeFile(htmlFile, REMEMBERS.replace("LATER", later));
        await renderGraphic({ htmlFile, width: 320, height: 180, fps: 30, duration: 1, pages: 3, output: path.join(dir, `remembers-${browsers}.mov`) });
        expect(start).toHaveBeenCalledTimes(browsers);
      }
    } finally {
      start.mockRestore();
    }
  });

  it("draws a page that only works from the start on one tab, and says what failed when that fails too", async () => {
    // Its words come as it passes half a second, and move from then on.
    const page = (words: string) => `<!doctype html><style>p{position:absolute;color:#fff}</style><script>
      let words;
      window.scarletSeek = t => {
        if (t >= .5 && t < .6) words ??= ${words};
        if (t > .6) words.style.left = t * 100 + "px";
      };
    </script><body>`;
    const opts = { width: 160, height: 90, fps: 30, duration: 1, pages: 3 };
    const htmlFile = path.join(dir, "from-the-start.html"), output = path.join(dir, "from-the-start.mov");
    await fs.writeFile(htmlFile, page(`document.body.appendChild(Object.assign(document.createElement("p"), { textContent: "Hello" }))`));
    expect((await renderGraphic({ ...opts, htmlFile, output })).frames).toBe(30);
    // The words are measured first, by jumps through the page.
    const told: string[] = [], reportText = (issue: string) => told.push(issue), times = () => [0.25, 0.75];
    expect((await renderGraphic({ ...opts, htmlFile, output, reportText }, times)).frames).toBe(30);
    expect(new Set(told)).toEqual(new Set(["Text measurements unavailable"]));
    await fs.writeFile(htmlFile, page("undefined"));
    await expect(renderGraphic({ ...opts, htmlFile, output })).rejects.toThrow(/The graphic's page failed: TypeError/);
    await expect(renderGraphic({ ...opts, htmlFile, output, reportText }, times)).rejects.toThrow(/The graphic's page failed: TypeError/);
  });

  it("says nothing about the frames of a drawing that is thrown away", async () => {
    // Only a page that starts part-way shows the words with no card behind them.
    const htmlFile = path.join(dir, "late-card.html");
    await fs.writeFile(htmlFile, REMEMBERS.replace("LATER", "transparent"));
    const told: string[] = [];
    await renderGraphic({
      htmlFile, width: 320, height: 180, fps: 30, duration: 1, pages: 3, output: path.join(dir, "late-card.mov"),
      checkLegibility: (sample: GraphicLegibilitySample) => told.push(...sample.unbackedText.map(t => t.text)),
    });
    expect(told).toEqual([]);
  });

  it("leaves the drawing to fewer browsers once the editor needs the computer, and draws the same movie", async () => {
    const htmlFile = path.join(dir, "gives-way.html");
    await fs.writeFile(htmlFile, PAGE.replace(".5s", "3s"));
    const opts = { htmlFile, width: 160, height: 90, fps: 30, duration: 3 };
    const frames = async (file: string) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-f", "framemd5", "pipe:1"])).stdout.toString();
    const one = await renderGraphic({ ...opts, pages: 1, output: path.join(dir, "gives-way-1.mov") });

    const close = vi.spyOn(cdp.Browser.prototype, "close"), GB = 1024 ** 3;
    let progress = 0, busy = false;
    const left: number[] = [];
    close.mockImplementation(async function (this: cdp.Browser) {
      left.push(progress);
      return await closed.call(this);
    });
    try {
      const { output } = await renderGraphic({
        ...opts, output: path.join(dir, "gives-way.mov"),
        room: () => ({ cores: busy ? 1 : 12, memory: 64 * GB }),
        onProgress: fraction => { progress = fraction; busy ||= fraction > 0.05; },
      });
      expect(await frames(output)).toBe(await frames(one.output));
      const fewest = drawingBrowsers("mov", { cores: 1 });
      const closedEarly = left.filter(fraction => fraction < 1).length;
      expect(closedEarly).toBeGreaterThanOrEqual(1);
      expect(closedEarly).toBeLessThanOrEqual(4 - fewest);
    } finally {
      close.mockRestore();
    }
  });

  it("draws it all with the browsers that work, and doesn't wait for one that never answers", async () => {
    const htmlFile = path.join(dir, "few-browsers.html");
    await fs.writeFile(htmlFile, PAGE);
    const launch = cdp.Browser.launch.bind(cdp.Browser);
    let stopped = false;
    const start = vi.spyOn(cdp.Browser, "launch")
      .mockImplementationOnce(launch)
      .mockImplementationOnce((_chrome, signal) => new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => { stopped = true; reject(new Error("stopped")); });
      }))
      .mockRejectedValueOnce(new Error("Chrome didn't start."))
      // This one goes before it has loaded the page.
      .mockImplementationOnce(async (...args) => {
        const browser = await launch(...args);
        await browser.close();
        return browser;
      });
    try {
      const { output } = await renderGraphic({ htmlFile, width: 160, height: 90, fps: 30, duration: 1, pages: 4, output: path.join(dir, "few-browsers.mov") });
      expect((await probeMedia(output)).duration).toBeCloseTo(1, 1);
      expect(start).toHaveBeenCalledTimes(4);
      expect(stopped).toBe(true);
    } finally {
      start.mockRestore();
    }
  });

  it("draws the page at the scale asked, laid out at its own size", async () => {
    const html = path.join(dir, "sharp.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;background:transparent">
      <div style="position:absolute;left:0;top:0;width:50%;height:100%;background:#0f0;animation:a 1s linear both"></div>
      <style>@keyframes a{from{opacity:.5}to{opacity:1}}</style></body></html>`);
    const result = await renderGraphic({ htmlFile: html, width: 200, height: 100, scale: 2, fps: 10, duration: 0.5, output: path.join(dir, "sharp.mov"), pages: 2 });
    const probed = await probeMedia(result.output);
    expect([probed.width, probed.height]).toEqual([400, 200]);
    expect(result.frames).toBe(5);
    // The left half is the page's 50%, so the box was laid out at 200 pixels and drawn at 400.
    expect((await pixel(result.output, 190, 100))[1]).toBeGreaterThan(200);
    expect((await pixel(result.output, 210, 100))[1]).toBeLessThan(40);
  });

  it("calls the page's own seek, and reports a script error and a file the page couldn't load", async () => {
    const html = path.join(dir, "seek.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;background:transparent"><link rel="stylesheet" href="missing.css">
      <div id="box" style="position:absolute;top:0;height:100%;width:10%;background:#0f0"></div>
      <script>window.scarletSeek = async t => { document.getElementById("box").style.left = (t * 80) + "%"; };
      setTimeout(() => { throw new Error("boom"); }, 0);</script></body></html>`);
    const output = path.join(dir, "seek.mov");
    const result = await renderGraphic({ htmlFile: html, width: 200, height: 100, fps: 4, duration: 1, output, pages: 2 });
    expect(result.problems.join(" ")).toMatch(/boom/);
    expect(result.problems.join(" ")).toMatch(/missing\.css|ERR_FILE_NOT_FOUND|Failed to load/);
    const boxes = await graphicCoverage(output, [0, 0.5, 0.75], { width: 200, height: 100 });
    expect(boxes.map(b => b.box?.left)).toEqual([0, expect.closeTo(0.4, 1), expect.closeTo(0.6, 1)]);
  });

  it("says which files a page was waiting for when the page itself fails", async () => {
    await fs.writeFile(path.join(dir, "scan.png"), "not a picture");
    const html = path.join(dir, "waits.html");
    // One never arrives. The other does, but Chrome can't read it.
    await fs.writeFile(html, `<!doctype html><html><body><img src="missing-photo.png"><img src="scan.png">
      <script>window.scarletSeek = async () => { for (const img of document.images) await img.decode(); };</script></body></html>`);
    const failed = await renderGraphic({ htmlFile: html, width: 200, height: 100, fps: 4, duration: 1, output: path.join(dir, "waits.mov") }).catch((error: unknown) => error);
    expect(failed).toMatchObject({ name: "GraphicPageError", message: expect.stringMatching(/^The graphic's page failed: EncodingError/),
      problems: [expect.stringMatching(/404.*missing-photo\.png/), "scan.png couldn't be read as a picture, so its place is empty."] });
  });

  it("names each picture Chrome can't read once, and not one that never arrived or a placeholder", async () => {
    await fs.writeFile(path.join(dir, "Old scan (1).png"), "not a picture");
    await fs.writeFile(path.join(dir, "card.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#0f0"/></svg>');
    const html = path.join(dir, "unread.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;background:transparent"><img src="card.svg">
      <img src="Old scan (1).png"><img src="Old%20scan%20(1).png"><img src="gone.png"><img src="${"far".repeat(90)}.png">
      <img src="data:image/svg+xml;utf8,%3Csvg/%3E"><img src=""><img src="#"><img src="?"><img></body></html>`);
    const { problems } = await renderGraphicStill({ htmlFile: html, width: 200, height: 100, time: 0 });
    // A long address is cut short in Chrome's own line.
    expect(problems.toSorted()).toEqual([expect.stringMatching(/404.*farfar/), expect.stringMatching(/404.*gone\.png/), "Old scan (1).png couldn't be read as a picture, so its place is empty."]);
  });
  // One page built its picture's address in its script, the picture never loaded, and six graphics waited on it until the
  // edit ended (2026-12-15).
  it("gives up on a page that never answers, naming the moment and what it couldn't load", async () => {
    const html = path.join(dir, "stuck.html");
    const page = (seek: string) => `<!doctype html><html><body style="margin:0;background:transparent"><canvas id="c"></canvas><script>
      const FOLDER = "file:///nowhere/readings/";
      const picture = new Image();
      const ready = new Promise(done => { picture.onload = done; });
      picture.src = FOLDER + "banner.png";
      window.scarletSeek = async t => { ${seek} };</script></body></html>`;
    const drawing = { htmlFile: html, width: 200, height: 100, fps: 4, duration: 1, answerMs: 1500 };
    for (const autoFormat of [false, true]) {
      await fs.writeFile(html, page("await ready;"));
      const output = path.join(dir, `stuck-${autoFormat}.mov`);
      const started = Date.now();
      await expect(renderGraphic({ ...drawing, output, autoFormat })).rejects.toMatchObject({ name: "GraphicPageError",
        message: expect.stringMatching(/stopped answering at 0 s and was given up on after 2 s/), problems: expect.arrayContaining([expect.stringContaining("file:///nowhere/readings/banner.png")]) });
      // The probe before the drawing is told apart from a "no": the page isn't asked all over again.
      expect(Date.now() - started).toBeLessThan(12_000);
      await expect(fs.access(output)).rejects.toThrow();
    }
    // Stuck partway, in one of two tabs, and in a loop that never hands the page back.
    await fs.writeFile(html, page("if (t > 0.6) await ready;"));
    await expect(renderGraphic({ ...drawing, output: path.join(dir, "stuck-late.mov"), pages: 2 })).rejects.toThrow(/stopped answering at 0\.75 s/);
    await fs.writeFile(html, page("while (true);"));
    await expect(renderGraphicStill({ ...drawing, time: 0.5 })).rejects.toThrow(/stopped answering at 0\.5 s/);
  });

  it("draws a page on one tab when it waits for good wherever another begins part-way", async () => {
    const html = path.join(dir, "waits-part-way.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;background:#123"><div id="bar" style="height:50px;background:#fff"></div><script>
      let begin; const begun = new Promise(done => { begin = done; });
      window.scarletSeek = async t => { if (t === 0) begin(); await begun; bar.style.width = 20 + 100 * t + "px"; };</script></body></html>`);
    const drawn = await renderGraphic({ htmlFile: html, width: 200, height: 100, fps: 10, duration: 3, pages: 2, answerMs: 1500, output: path.join(dir, "waits-part-way.mov") });
    expect(drawn).toMatchObject({ format: "mov", frames: 30 });
  });

  it("tells its checks of every frame it drew when a page with a missing font takes too long to go through", async () => {
    // The first half is slow, so the second half is drawn and waiting to be told of when the time is up.
    const html = path.join(dir, "late-check.html");
    await fs.writeFile(html, `<!doctype html><html><body style="margin:0;font:14px 'Scarlet Test Missing Face',sans-serif">Hi<script>
      window.scarletSeek = async t => { if (t < 1) await new Promise(r => setTimeout(r, 120)); document.body.style.background = "rgb(0,0," + (100 + Math.round(t * 60)) + ")"; };</script></body></html>`);
    const now = performance.now.bind(performance), told: number[] = [];
    let passed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + passed);
    try {
      const drawn = await renderGraphic({ htmlFile: html, width: 200, height: 100, fps: 10, duration: 2, pages: 2, output: path.join(dir, "late-check.mov"),
        checkImages: (_samples, at) => { told.push(at); if (at >= 0.7) passed = 30_000; } }, () => [0.5, 1.5]);
      expect(drawn.missingFonts).toHaveLength(1);
      expect(told).toContain(1.5);
    } finally { clock.mockRestore(); }
  });

  it("gives the size a layout check's page sets itself, and no height where nothing on it does", async () => {
    const html = path.join(dir, "layout.html"), placed = `<div style="position:absolute;inset:0;background:#123"></div>`;
    const layout = async (root: string, body: string) => {
      await fs.writeFile(html, `<!doctype html><html style="${root}"><body style="margin:0;${body}">${placed}</body></html>`);
      const drawn = await renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "layout.mov") }, () => [0.5], "preview");
      return drawn.format === "checks" ? drawn.layout : undefined;
    };
    // Every part placed: the root is as tall as the words in its flow, none, and a layout check called that a wrong scale.
    expect(await layout("", "")).toEqual({ rootWidth: 320 });
    expect(await layout("width:160px;height:90px", "")).toEqual({ rootWidth: 160, rootHeight: 90 });
    expect(await layout("", "height:90px")).toEqual({ rootWidth: 320, rootHeight: 90 });
  });

  it("draws a PDF's pages for a model that can't open the file, and leaves out pages past its end", async () => {
    // Two pages, the first with a red heading.
    const page = (text: string, color: string) => `BT /F1 32 Tf ${color} rg 72 700 Td (${text}) Tj ET`;
    const stream = (body: string) => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
    const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
      ...[6, 7].map(contents => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents ${contents} 0 R >>`),
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>", stream(page("Brand guide", "0.87 0 0")), stream(page("Lower thirds", "0 0 0"))];
    let body = "%PDF-1.4\n";
    const offsets = objects.map((object, i) => {
      const at = body.length;
      body += `${i + 1} 0 obj\n${object}\nendobj\n`;
      return at;
    });
    const xref = offsets.map(at => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
    const pdf = path.join(dir, "guide.pdf");
    await fs.writeFile(pdf, `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`);
    expect(pdfPageCount(await fs.readFile(pdf))).toBe(2);
    const { pageCount, pages } = await renderPdfDocument(pdf, [3, 2, 1, 1], { width: 400 });
    expect(pageCount).toBe(2);
    expect(pages.map(p => p.page)).toEqual([2, 1, 1]);
    expect(pages[1]!.jpeg).toEqual(pages[2]!.jpeg);
    expect(await pdfPages(pdf, [3], { width: 400 })).toHaveLength(0);
    const first = path.join(dir, "page1.jpg");
    await fs.writeFile(first, pages[1]!.jpeg);
    // The heading's red is drawn on the first page.
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", first, "-vf", "format=rgb24", "-f", "rawvideo", "pipe:1"]);
    expect([...Array(stdout.length / 3).keys()].some(i => stdout[i * 3]! > 180 && stdout[i * 3 + 1]! < 80 && stdout[i * 3 + 2]! < 80)).toBe(true);
  });

  it("stops Chrome and leaves no movie when cancelled", async () => {
    const html = path.join(dir, "cancel.html");
    await fs.writeFile(html, PAGE);
    const output = path.join(dir, "cancel.mov");
    const controller = new AbortController();
    const rendering = renderGraphic({ htmlFile: html, width: 320, height: 180, fps: 30, duration: 20, output, signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    await expect(rendering).rejects.toThrow();
    await expect(fs.stat(output)).rejects.toThrow();
  });

  it("autoFormat writes lossless PNG with alpha for static graphics", async () => {
    const staticHtml = path.join(dir, "auto-still.html");
    await fs.writeFile(staticHtml, `<!doctype html><html><body style="margin:0;background:transparent">
      <div style="position:absolute;left:10%;top:20%;width:40%;height:60%;background:#ff0000"></div></body></html>`);
    const stillRes = await renderGraphic({ htmlFile: staticHtml, width: 320, height: 180, fps: 30, duration: 5, output: path.join(dir, "auto-still.mov"), autoFormat: true });
    expect(stillRes.format).toBe("png");
    expect(stillRes.output).toMatch(/\.png$/);
    const stillBuf = await fs.readFile(stillRes.output);
    expect(pngIsFullyOpaque(stillBuf)).toBe(false);
    expect(stillBuf.length).toBeLessThan(30_000);
    const stillCov = await graphicCoverage(stillRes.output, [0, 2.5, 4.9], { width: 320, height: 180 });
    expect(stillCov).toHaveLength(3);
    expect(stillCov[0]!.box).toMatchObject({ left: expect.closeTo(0.1, 1), right: expect.closeTo(0.5, 1) });
    expect(stillCov[2]!.box).toEqual(stillCov[0]!.box);
    const overPng = path.join(dir, "auto-still-over.jpg");
    await fs.writeFile(overPng, await graphicOver(stillRes.output, 2.5, null, { width: 320, height: 180 }));
    const [sr, sg, sb] = await pixel(overPng, 96, 90);
    expect(sr).toBeGreaterThan(230);
    expect(Math.max(sg, sb)).toBeLessThan(30);
  });

  it("autoFormat writes BT.709 crf-10 MP4 for full-screen opaque animations", async () => {
    const opaqueHtml = path.join(dir, "auto-opaque.html");
    await fs.writeFile(opaqueHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#ffffff;overflow:hidden}
      .bar{position:absolute;left:0;top:0;width:100%;height:50%;background:#ff0000;animation:scroll 1s linear both}
      @keyframes scroll{from{transform:translateY(0)}to{transform:translateY(100%)}}
    </style></head><body><div class="bar"></div></body></html>`);
    const opaqueRes = await renderGraphic({ htmlFile: opaqueHtml, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "auto-opaque.mov"), autoFormat: true });
    expect(opaqueRes.format).toBe("mp4");
    expect(opaqueRes.output).toMatch(/\.mp4$/);
    const opaqueProbe = await probeMedia(opaqueRes.output);
    expect(opaqueProbe).toMatchObject({ hasAlpha: false, width: 320, height: 180, fps: 10 });
    const opaqueCov = await graphicCoverage(opaqueRes.output, [0.5], { width: 320, height: 180 });
    const full = { left: 0, top: 0, right: 1, bottom: 1 };
    expect(opaqueCov[0]).toEqual({ time: 0.5, box: full, opaqueBox: full, opaqueShare: 1, alphaShare: 1 });

    // A full-viewport opaque child backdrop inside transparent html/body (as in saved editorial full-screen templates)
    // also qualifies for MP4, while a partial side-rail panel keeps alpha MOV.
    const stageOpaqueHtml = path.join(dir, "auto-stage-opaque.html");
    await fs.writeFile(stageOpaqueHtml, `<!doctype html><html><head><style>
      html,body,main{margin:0;width:320px;height:180px;background:transparent;overflow:hidden;position:relative}
      .paper{position:absolute;left:0;top:0;width:320px;height:180px;background:#101010}
      .bar{position:absolute;left:20px;top:40px;width:120px;height:20px;background:#fdf3ba;transform-origin:left}
    </style></head><body><main><div class="paper"><div class="bar" id="b"></div></div></main><script>
      window.scarletSeek = (t) => { document.getElementById("b").style.transform = "scaleX(" + Math.min(1, t) + ")"; };
      window.scarletSeek(0);
    </script></body></html>`);
    const stageRes = await renderGraphic({ htmlFile: stageOpaqueHtml, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "auto-stage-opaque.mov"), autoFormat: true });
    expect(stageRes.format).toBe("mp4");
    expect((await probeMedia(stageRes.output)).hasAlpha).toBe(false);
  });

  it("autoFormat keeps ProRes 4444 with alpha for transparent animations", async () => {
    const fadeHtml = path.join(dir, "auto-fade.html");
    await fs.writeFile(fadeHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:transparent}
      .veil{position:fixed;inset:0;background:#111;animation:fade 1s linear both}
      @keyframes fade{from{opacity:0}to{opacity:1}}
    </style></head><body><div class="veil"></div></body></html>`);
    const fadeRes = await renderGraphic({ htmlFile: fadeHtml, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "auto-fade.mov"), autoFormat: true });
    expect(fadeRes.format).toBe("mov");
    expect(fadeRes.output).toMatch(/\.mov$/);
    expect((await probeMedia(fadeRes.output)).hasAlpha).toBe(true);

    // graphicCoverage reports alphaShare so fade-outs on transparent overlays are measurable even before alpha hits 0.
    const cardFadeHtml = path.join(dir, "card-fade.html");
    await fs.writeFile(cardFadeHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:transparent}
      .card{position:absolute;left:10%;top:60%;width:40%;height:20%;background:#111;animation:out 1s linear both}
      @keyframes out{0%{opacity:1}50%{opacity:1}100%{opacity:0}}
    </style></head><body><div class="card"></div></body></html>`);
    const cardRes = await renderGraphic({ htmlFile: cardFadeHtml, width: 320, height: 180, fps: 10, duration: 1, output: path.join(dir, "card-fade.mov"), autoFormat: true });
    expect(cardRes.format).toBe("mov");
    const fadeCov = await graphicCoverage(cardRes.output, [0.5, 0.9], { width: 320, height: 180 });
    expect(fadeCov[0]!.alphaShare!).toBeCloseTo(0.08, 2);
    expect(fadeCov[1]!.alphaShare!).toBeLessThan(0.025);
  });

  it("isolates autoFormat probing from worker tabs and suppresses CSS transitions under window.scarletSeek", async () => {
    const readFramePixels = async (file: string, count: number, x: number, y: number, w = 64, h = 64) => {
      const { stdout } = await runCapture(resolveFfmpeg(), [
        "-v", "error", "-i", file,
        "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24",
        "-f", "rawvideo", "pipe:1",
      ]);
      const stride = w * h * 3;
      const offset = (y * w + x) * 3;
      return Array.from({ length: count }, (_, i) => [
        stdout[i * stride + offset]!,
        stdout[i * stride + offset + 1]!,
        stdout[i * stride + offset + 2]!,
      ] as [number, number, number]);
    };

    // 1. CSS transitions on beat panels toggled by scarletSeek must never bleed end-of-graphic state into
    // frame 0 or early frames drawn by worker 0 after the OPAQUE_ROOT probe.
    const transHtml = path.join(dir, "seek-transition.html");
    await fs.writeFile(transHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#000;overflow:hidden}
      .p{position:absolute;inset:0;opacity:0;transition:opacity 0.4s ease}
      .p.active{opacity:1}
      #p1{background:#00ff00}
      #p2{background:#ff0000}
    </style></head><body><div id="p1" class="p"></div><div id="p2" class="p"></div><script>
      window.scarletSeek = (t) => {
        document.getElementById("p1").classList.toggle("active", t < 0.5);
        document.getElementById("p2").classList.toggle("active", t >= 0.5);
      };
    </script></body></html>`);
    const transRes = await renderGraphic({ htmlFile: transHtml, width: 64, height: 64, fps: 10, duration: 1, output: path.join(dir, "seek-transition.mov"), autoFormat: true, pages: 4 });
    expect(transRes.format).toBe("mp4");
    expect(transRes.frames).toBe(10);
    const transFrames = await readFramePixels(transRes.output, 10, 32, 32);
    for (let i = 0; i < 5; i++) {
      const [r, g, b] = transFrames[i]!;
      expect(g, `frame ${i} green`).toBeGreaterThan(230);
      expect(Math.max(r, b), `frame ${i} red/blue bleed`).toBeLessThan(25);
    }
    for (let i = 5; i < 10; i++) {
      const [r, g, b] = transFrames[i]!;
      expect(r, `frame ${i} red`).toBeGreaterThan(230);
      expect(Math.max(g, b), `frame ${i} green/blue bleed`).toBeLessThan(25);
    }

    // 2. A probe tab that visited the end of the timeline must be replaced before rendering worker frames
    // so sticky JS state never leaks into frame 0 or worker 0's early frames (frames 0, 4).
    const probeLeakHtml = path.join(dir, "probe-leak.html");
    await fs.writeFile(probeLeakHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#0000ff}
    </style></head><body><script>
      let visitedLate = false;
      window.scarletSeek = (t) => {
        if (t >= 0.7) visitedLate = true;
        document.body.style.background = (t < 0.5 && visitedLate) ? "#ff0000" : (t >= 0.7 ? "#00ff00" : "#0000ff");
      };
    </script></body></html>`);
    const leakRes = await renderGraphic({ htmlFile: probeLeakHtml, width: 64, height: 64, fps: 10, duration: 1, output: path.join(dir, "probe-leak.mov"), autoFormat: true, pages: 4 });
    expect(leakRes.format).toBe("mp4");
    const leakFrames = await readFramePixels(leakRes.output, 10, 32, 32);
    for (let i = 0; i < 5; i++) {
      const [r, g, b] = leakFrames[i]!;
      expect(b, `frame ${i} blue`).toBeGreaterThan(230);
      expect(Math.max(r, g), `frame ${i} probe-state leak`).toBeLessThan(25);
    }

    // 3. A 2-frame graphic where frame 0 and the last frame are already prefetched by autoFormat must finish cleanly
    // even when pages > total frames.
    const twoFrameHtml = path.join(dir, "two-frame.html");
    await fs.writeFile(twoFrameHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#00ff00}
    </style></head><body><script>
      window.scarletSeek = (t) => { document.body.style.background = t < 0.05 ? "#00ff00" : "#ff0000"; };
    </script></body></html>`);
    const twoFrameRes = await renderGraphic({ htmlFile: twoFrameHtml, width: 64, height: 64, fps: 10, duration: 0.2, output: path.join(dir, "two-frame.mov"), autoFormat: true, pages: 4 });
    expect(twoFrameRes.format).toBe("mp4");
    expect(twoFrameRes.frames).toBe(2);
    const twoFrames = await readFramePixels(twoFrameRes.output, 2, 32, 32);
    expect(twoFrames[0]![1]).toBeGreaterThan(230);
    expect(twoFrames[1]![0]).toBeGreaterThan(230);
  });

  it("keeps a one-frame opening between opacity samples in the second worker", async () => {
    const htmlFile = path.join(dir, "brief-opening.html");
    await fs.writeFile(htmlFile, `<!doctype html><body style="margin:0">
      <canvas width="160" height="90" style="display:block"></canvas><script>
      const g = document.querySelector("canvas").getContext("2d");
      window.scarletSeek = t => {
        g.fillStyle = "red";
        g.fillRect(0, 0, 160, 90);
        if (Math.round(t * 10) === 6) g.clearRect(30, 30, 8, 8);
      };
      window.scarletSeek(0);
    </script></body>`);
    const previous = path.join(dir, "brief-opening.mp4");
    await fs.writeFile(previous, "previous render");
    const progress: number[] = [];
    const result = await renderGraphic({
      htmlFile, width: 160, height: 90, fps: 10, duration: 1, pages: 2,
      output: path.join(dir, "brief-opening.mov"), autoFormat: true, onProgress: p => progress.push(p),
    });
    expect(result.format).toBe("mov");
    expect(await alpha(result.output)).toEqual([255, 255, 255, 255, 255, 255, 0, 255, 255, 255]);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
    expect(await fs.readFile(previous, "utf8")).toBe("previous render");
    expect((await fs.readdir(dir)).filter(name => name.startsWith("brief-opening.")).sort()).toEqual([
      "brief-opening.html", "brief-opening.mov", "brief-opening.mp4",
    ]);
  });

  it("autoFormat detects full-screen gradient/SVG/canvas opaque graphics, compacts all-identical scripted graphics to PNG, and records static holds", async () => {
    // 1. Full-viewport linear-gradient with transparent background-color saves as opaque MP4.
    const gradHtml = path.join(dir, "auto-gradient.html");
    await fs.writeFile(gradHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:320px;height:180px;background:transparent;overflow:hidden}
      .bg{position:absolute;inset:0;background-image:linear-gradient(135deg,#101010,#222233)}
      .dot{position:absolute;left:10px;top:10px;width:40px;height:40px;background:#ff5033}
    </style></head><body><div class="bg"><div class="dot" id="d"></div></div><script>
      window.scarletSeek = (t) => { document.getElementById("d").style.transform = "translateX(" + (t < 0.4 ? Math.round(t * 200) : 80) + "px)"; };
      window.scarletSeek(0);
    </script></body></html>`);
    const gradRes = await renderGraphic({ htmlFile: gradHtml, width: 320, height: 180, fps: 10, duration: 1.2, output: path.join(dir, "auto-gradient.mov"), autoFormat: true, pages: 2 });
    expect(gradRes.format).toBe("mp4");
    expect((await probeMedia(gradRes.output)).hasAlpha).toBe(false);
    // Frames 4..11 (0.4s..1.2s) are identical across the worker boundary (frame 6).
    expect(gradRes.holds).toEqual([{ start: expect.closeTo(0.4, 3), end: expect.closeTo(1.2, 3) }]);

    // 2. Full-viewport <canvas> that leaves a transparent strip at 50% stays ProRes 4444 .mov.
    const canvasAlphaHtml = path.join(dir, "auto-canvas-alpha.html");
    await fs.writeFile(canvasAlphaHtml, `<!doctype html><html><body style="margin:0;background:transparent">
      <canvas id="c" width="160" height="90" style="display:block;width:160px;height:90px"></canvas><script>
      const g = document.getElementById("c").getContext("2d");
      window.scarletSeek = (t) => {
        g.clearRect(0, 0, 160, 90);
        g.fillStyle = "#101010";
        g.fillRect(0, 0, 160, Math.abs(t - 0.5) < 0.15 ? 45 : 90);
      };
      window.scarletSeek(0);
    </script></body></html>`);
    const canvasAlphaRes = await renderGraphic({ htmlFile: canvasAlphaHtml, width: 160, height: 90, fps: 10, duration: 1, output: path.join(dir, "auto-canvas-alpha.mov"), autoFormat: true, pages: 1 });
    expect(canvasAlphaRes.format).toBe("mov");
    expect((await probeMedia(canvasAlphaRes.output)).hasAlpha).toBe(true);

    // 3. Scripted graphic whose frames are all byte-identical compacts to lossless PNG while keeping identicalFrames=true.
    const frozenHtml = path.join(dir, "auto-frozen-script.html");
    await fs.writeFile(frozenHtml, `<!doctype html><html><body style="margin:0;width:160px;height:90px;background:#101010">
      <div style="width:40px;height:40px;background:#ff5033"></div>
      <script>window.scarletSeek = () => {};</script></body></html>`);
    const frozenRes = await renderGraphic({ htmlFile: frozenHtml, width: 160, height: 90, fps: 10, duration: 0.6, output: path.join(dir, "auto-frozen-script.mov"), autoFormat: true, pages: 2 });
    expect(frozenRes.format).toBe("png");
    expect(frozenRes.identicalFrames).toBe(true);
    expect(frozenRes.output).toMatch(/\.png$/);
  });

  it("freezes autonomous rAF/setInterval loops while keeping async scarletSeek rAF and CSS @keyframes working", async () => {
    const rafHtml = path.join(dir, "seek-raf.html");
    await fs.writeFile(rafHtml, `<!doctype html><html><head><style>
      html,body{margin:0;width:100%;height:100%;background:#0000ff;overflow:hidden}
      .bar{position:absolute;left:0;top:0;width:50%;height:20%;background:#ffff00;animation:slide 1s linear both}
      @keyframes slide{from{transform:translateX(0)}to{transform:translateX(100%)}}
    </style></head><body><div class="bar"></div><script>
      window.scarletSeek = async (t) => {
        document.body.style.background = t < 0.5 ? "#0000ff" : "#00ff00";
        await new Promise(r => requestAnimationFrame(r));
      };
      // Autonomous live-preview loops that would overwrite the sought frame with red if not frozen.
      const tick = () => { document.body.style.background = "#ff0000"; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      setInterval(() => { document.body.style.background = "#ff0000"; }, 5);
    </script></body></html>`);

    // Still capture must reflect scarletSeek(0.2) (blue), not red from rAF/setInterval.
    const still = await renderGraphicStill({ htmlFile: rafHtml, width: 64, height: 64, time: 0.2 });
    const stillFile = path.join(dir, "seek-raf-still.png");
    await fs.writeFile(stillFile, still.png);
    const [sr, sg, sb] = await pixel(stillFile, 32, 48);
    expect(sb).toBeGreaterThan(230);
    expect(Math.max(sr, sg)).toBeLessThan(25);

    // Full render must keep every frame matching scarletSeek AND still step the CSS @keyframes bar.
    const out = path.join(dir, "seek-raf.mov");
    const res = await renderGraphic({ htmlFile: rafHtml, width: 64, height: 64, fps: 10, duration: 0.6, output: out, autoFormat: true, pages: 2 });
    expect(res.format).toBe("mp4");
    const { stdout } = await runCapture(resolveFfmpeg(), [
      "-v", "error", "-i", res.output,
      "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24",
      "-f", "rawvideo", "pipe:1",
    ]);
    const px = (frame: number, x: number, y: number): [number, number, number] => {
      const i = (frame * 64 * 64 + y * 64 + x) * 3;
      return [stdout[i]!, stdout[i + 1]!, stdout[i + 2]!];
    };
    // Background at y=48: frames 0..4 blue, frame 5 green (never red from rAF/setInterval).
    for (let f = 0; f < 5; f++) {
      const [r, g, b] = px(f, 32, 48);
      expect(b, `frame ${f} bg blue`).toBeGreaterThan(230);
      expect(Math.max(r, g), `frame ${f} rAF red bleed`).toBeLessThan(25);
    }
    const [r5, g5, b5] = px(5, 32, 48);
    expect(g5).toBeGreaterThan(230);
    expect(Math.max(r5, b5)).toBeLessThan(25);
    // Yellow CSS @keyframes bar at y=4: at frame 0 it sits on the left (x=8 yellow, x=56 blue);
    // at frame 5 (0.5s, translateX(50%) of its 32px width -> x=16..48) x=8 is uncovered (green) and x=40 is yellow.
    const [b0r, b0g, b0b] = px(0, 8, 4);
    expect(b0r).toBeGreaterThan(220);
    expect(b0g).toBeGreaterThan(220);
    expect(b0b).toBeLessThan(35);
    const [b5r, b5g, b5b] = px(5, 8, 4);
    expect(b5g).toBeGreaterThan(220);
    expect(Math.max(b5r, b5b)).toBeLessThan(35);
    const [m5r, m5g, m5b] = px(5, 40, 4);
    expect(m5r).toBeGreaterThan(220);
    expect(m5g).toBeGreaterThan(220);
    expect(m5b).toBeLessThan(35);
  });

  it("keeps scrolling background text rows painted on every frame across parallel 4K workers", async () => {
    // Multi-row translate3d scrolling text inside an opacity layer rendered at 4K used to drop the bottom rows on
    // random frames in chrome-headless-shell when multiple tabs shared one browser and captured before paint committed (2026-12-02).
    const html = path.join(dir, "scroll-rows.html");
    await fs.writeFile(html, `<!doctype html><html><head><style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{width:1920px;height:1080px;overflow:hidden;background:#101010;font-family:sans-serif}
      .grid{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:space-around;padding:24px 0;opacity:0.14;overflow:hidden}
      .row{white-space:nowrap;font-family:monospace;font-size:30px;font-weight:700;letter-spacing:0.18em;color:#FAF8F7}
      .card{position:absolute;left:50%;top:50%;width:1200px;height:520px;background:#FAF8F7;box-shadow:0 36px 90px rgba(0,0,0,0.6)}
    </style></head><body><div class="grid" id="grid"></div><div class="card" id="card"></div><script>
      const grid = document.getElementById("grid"), card = document.getElementById("card"), rows = [];
      for (let i = 0; i < 10; i++) {
        const d = document.createElement("div");
        d.className = "row";
        d.textContent = "SCARLET // CONTINUOUS SCROLLING BACKDROP // ".repeat(10);
        grid.appendChild(d);
        rows.push({ el: d, dir: i % 2 === 0 ? -1 : 1, spd: 20 + (i % 3) * 6 });
      }
      window.scarletSeek = (t) => {
        card.style.transform = "translate3d(-50%,-50%,0) scale(" + (1 + t * 0.005).toFixed(4) + ")";
        for (const r of rows) {
          const x = ((r.dir * t * r.spd) % 640) - 640;
          r.el.style.transform = "translate3d(" + x.toFixed(1) + "px,0,0)";
        }
      };
      window.scarletSeek(0);
    </script></body></html>`);
    const res = await renderGraphic({
      htmlFile: html, width: 1920, height: 1080, scale: 2, fps: 30, duration: 2,
      output: path.join(dir, "scroll-rows.mov"), autoFormat: true, pages: 2,
    });
    expect(res.format).toBe("mp4");
    expect(res.frames).toBe(60);
    const bandMax = async (y: number) => {
      const w = 256, h = 216;
      const { stdout } = await runCapture(resolveFfmpeg(), [
        "-v", "error", "-i", res.output,
        "-vf", `crop=${w}:${h}:0:${y},scale=in_color_matrix=bt709:in_range=tv,format=gray`,
        "-f", "rawvideo", "pipe:1",
      ]);
      const frameBytes = w * h;
      expect(stdout.length).toBe(res.frames * frameBytes);
      return Array.from({ length: res.frames }, (_, f) => {
        let peak = 0;
        const base = f * frameBytes;
        for (let i = 0; i < frameBytes; i++) {
          const v = stdout[base + i]!;
          if (v > peak) peak = v;
        }
        return peak;
      });
    };
    const [topPeaks, bottomPeaks] = await Promise.all([bandMax(0), bandMax(1944)]);
    for (let f = 0; f < res.frames; f++) {
      expect(topPeaks[f], `frame ${f} top scrolling row missing`).toBeGreaterThan(38);
      expect(bottomPeaks[f], `frame ${f} bottom scrolling row missing`).toBeGreaterThan(38);
    }
    // 60 frames at 4K take 34 to 50 s on a CI Mac, and longer on a busy one.
  }, 180_000);

  // Each example starts a real renderer. Give independent groups their own test deadline.
  const inspect = async (name: string, html: string) => {
    const file = path.join(dir, `${name}.html`);
    await fs.writeFile(file, html);
    const seen: GraphicLegibilitySample[] = [];
    await renderGraphic({
      htmlFile: file, width: 320, height: 180, fps: 5, duration: 0.4,
      output: path.join(dir, `${name}.mov`), autoFormat: true, pages: 1,
      checkLegibility: s => seen.push(s),
    });
    return {
      unbackedText: seen.flatMap(s => s.unbackedText),
      unbackedImageStrips: seen.flatMap(s => s.unbackedImageStrips),
      skinnyImageCrops: seen.flatMap(s => s.skinnyImageCrops),
      invisibleHighlights: seen.flatMap(s => s.invisibleHighlights),
      plainTextCards: seen.flatMap(s => s.plainTextCards),
    };
  };

  it("measures how much of a line its own box has room for, and what shows before the dots", async () => {
    const file = path.join(dir, "boxed-text.html");
    const line = "position:absolute;left:10px;color:#fff;background:#111;font:400 14px/20px monospace;overflow:hidden;";
    await fs.writeFile(file, `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="${line}top:10px;width:150px;white-space:nowrap;text-overflow:ellipsis">words.example.com · Dec 2, 2026</div>
      <div style="${line}top:40px;width:290px;white-space:nowrap;text-overflow:ellipsis">example.com · Dec 2, 2026</div>
      <div id="nearly" style="${line}top:95px;left:170px;white-space:nowrap;text-overflow:ellipsis">Dec 2, 2026</div>
      <div style="${line}top:70px;width:150px;height:40px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2">Four lines of words in a box that holds only two of them</div>
      <div style="${line}top:120px;width:150px">These words wrap as they please</div>
      <div style="position:absolute;left:170px;top:120px;color:#fff"><span>Keys</span><b>12 GB</b> <i style="opacity:0">not yet</i><i>a month</i></div>
      <div id="opening" style="${line}top:150px;width:40px;white-space:nowrap">Opening wide</div>
      <script>const nearly = document.getElementById("nearly"); nearly.style.width = nearly.getBoundingClientRect().width - 0.3 + "px";
        window.scarletSeek = t => { document.getElementById("opening").style.width = 40 + 600 * t + "px"; };</script>
    </body></html>`);
    const seen: GraphicLegibilitySample[] = [];
    await renderGraphic({ htmlFile: file, width: 320, height: 180, fps: 5, duration: 0.6, output: path.join(dir, "boxed-text.mov"), autoFormat: true, pages: 1, checkLegibility: s => seen.push(s) });
    // All of its words in one, however many elements a line of them is: a label beside its value was named by neither (2026-12-15).
    expect(new Set(seen.map(s => s.ownText))).toEqual(new Set([
      "words.example.com · Dec 2, 2026 example.com · Dec 2, 2026 Dec 2, 2026 Four lines of words in a box that holds only two of them These words wrap as they please Keys 12 GB a month Opening wide"]));
    // A third of a pixel over, and its last characters are dots: a card's date went out as "Dec 2, 20…" by 2 px (2026-12-15).
    const shown = new Map(seen.flatMap(s => s.boxedText ?? []).map(t => [t.text, t.shown]));
    expect(shown.get("Dec 2, 2026")).toMatch(/^Dec 2, 20?2?$/);
    expect(shown.get("words.example.com · Dec 2, 2026")).toMatch(/^words\.example/);
    expect(shown.get("example.com · Dec 2, 2026")).toBeUndefined();
    const most = new Map<string, number>();
    for (const { text, room } of seen.flatMap(s => s.boxedText ?? [])) most.set(text, Math.max(room, most.get(text) ?? 0));
    expect(most.get("words.example.com · Dec 2, 2026")).toBeGreaterThan(0.4);
    expect(most.get("words.example.com · Dec 2, 2026")).toBeLessThan(0.7);
    expect(most.get("example.com · Dec 2, 2026")).toBe(1);
    expect(most.get("Dec 2, 2026")).toBeLessThan(1);
    expect(most.get("Four lines of words in a box that holds only two of them")).toBeLessThan(0.8);
    expect(most.has("These words wrap as they please")).toBe(false);
    // Its box opens as it comes in: too narrow at first, and whole after.
    expect(most.get("Opening wide")).toBe(1);
    expect(seen.flatMap(s => s.boxedText ?? []).some(t => t.text === "Opening wide" && t.room < 1)).toBe(true);
  });

  it("says where each highlight lies on the picture under it, as fractions of the whole picture, frame by frame", async () => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xfaf8f7:s=800x1600:d=1", "-frames:v", "1", path.join(dir, "marked page.png")]);
    const file = path.join(dir, "marks.html");
    // The page at half its size, its left 50 px and top 200 px off the card: a tenth of it is 40 px across and 80 px down.
    await fs.writeFile(file, `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:20px;top:10px;width:280px;height:160px;overflow:hidden;background:#fff">
        <img src="marked page.png" style="position:absolute;left:-50px;top:-200px;width:400px;height:800px">
        <div id="wipes" style="position:absolute;left:30px;top:40px;width:120px;height:16px;background:#dcc4ff;mix-blend-mode:multiply;transform-origin:left"></div>
        <div style="position:absolute;left:30px;top:80px;width:80px;height:16px;background:rgba(255,240,120,0.4)"></div>
        <svg style="position:absolute;left:0;top:0;width:280px;height:160px"><rect x="150" y="80" width="80" height="16" fill="#fff078" fill-opacity="0.4"/></svg>
        <div style="position:absolute;left:230px;top:120px;width:90px;height:16px;background:rgba(255,240,120,0.4)"></div>
        <div style="position:absolute;left:30px;top:120px;width:80px;height:16px;background:#fff"></div>
        <div style="position:absolute;left:130px;top:120px;width:80px;height:16px;background:rgba(0,0,0,0.5);color:#fff;font:10px Helvetica">Said</div>
        <div style="position:absolute;left:130px;top:140px;width:80px;height:16px;background:rgba(255,240,120,0.4);opacity:0.2"></div>
      </div>
      <script>window.scarletSeek = t => { document.getElementById("wipes").style.transform = "scaleX(" + Math.min(1, 0.5 + t) + ")"; };</script>
    </body></html>`);
    const seen = new Map<number, NonNullable<GraphicLegibilitySample["marks"]>>();
    await renderGraphic({ htmlFile: file, width: 320, height: 180, fps: 4, duration: 1, output: path.join(dir, "marks.mov"), autoFormat: true, pages: 1, checkLegibility: (s, at) => { seen.set(at, s.marks ?? []); } });
    expect([...seen.keys()].sort((a, b) => a - b).slice(0, 3)).toEqual([0, 0.25, 0.5]);
    const boxes = (at: number) => seen.get(at)!.map(m => m.box.map(n => Number(n.toFixed(4))));
    // What covers the page, holds words of its own or can hardly be seen is no highlight; one past the card's edge is told as it is laid.
    expect(boxes(0.5)).toEqual([[0.2, 0.3, 0.5, 0.32], [0.2, 0.35, 0.4, 0.37], [0.5, 0.35, 0.7, 0.37], [0.7, 0.4, 0.925, 0.42]]);
    expect(boxes(0)[0]).toEqual([0.2, 0.3, 0.35, 0.32]);
    expect(seen.get(0)![0]).toMatchObject({ path: expect.stringMatching(/marked%20page\.png$/), width: 800, height: 1600 });
  });

  it("says which of a page's pictures a highlight is on, where the same one is there twice", async () => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xfaf8f7:s=800x1600:d=1", "-frames:v", "1", path.join(dir, "twice.png")]);
    const file = path.join(dir, "twice.html"), pictures: Array<GraphicImageSample[]> = [], marks: Array<NonNullable<GraphicLegibilitySample["marks"]>> = [];
    await fs.writeFile(file, `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <img src="twice.png" style="position:absolute;left:0;top:0;width:320px;height:640px;filter:blur(8px)">
      <div style="position:absolute;left:60px;top:20px;width:200px;height:140px;overflow:hidden"><img src="twice.png" style="width:200px;height:400px"><i style="position:absolute;left:20px;top:40px;width:80px;height:16px;background:rgba(255,240,120,0.4)"></i></div>
    </body></html>`);
    await renderGraphic({ htmlFile: file, width: 320, height: 180, fps: 2, duration: 0.5, output: path.join(dir, "twice.mov"), autoFormat: true, pages: 1, checkImages: s => { pictures.push(s); }, checkLegibility: s => { marks.push(s.marks ?? []); } });
    expect(pictures[0]!.map(p => [p.image, p.width])).toEqual([[0, 320], [1, 200]]);
    expect(marks[0]!.map(m => m.image)).toEqual([1]);
  });

  it("takes no mark on words the page sets, on a panel over the picture or on a card that lies turned for one on the picture's", async () => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xfaf8f7:s=800x1600:d=1", "-frames:v", "1", path.join(dir, "under.png")]);
    const mark = (style: string) => `<i style="position:absolute;height:16px;background:rgba(255,240,120,0.4);${style}"></i>`;
    const look = async (name: string, body: string) => {
      const file = path.join(dir, `${name}.html`), marks: unknown[] = [], turned: Array<true | undefined> = [];
      await fs.writeFile(file, `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">${body}</body></html>`);
      await renderGraphic({ htmlFile: file, width: 320, height: 180, fps: 2, duration: 0.5, output: path.join(dir, `${name}.mov`), autoFormat: true, pages: 1,
        checkImages: s => { turned.push(...s.map(i => i.turned as true | undefined)); }, checkLegibility: s => { marks.push(...s.marks ?? []); } });
      return { marks: marks.length, turned: turned.some(Boolean) };
    };
    const picture = `<img src="under.png" style="position:absolute;left:0;top:0;width:320px;height:640px">`;
    const card = (transform: string, inside = "") => `<div style="position:absolute;left:20px;top:20px;width:280px;height:140px;overflow:hidden;transform:${transform}"><img src="under.png" style="width:280px;height:560px">${inside}${mark("left:40px;top:40px;width:90px")}</div>`;
    expect(await look("mark-plain", `${picture}${mark("left:40px;top:40px;width:90px")}`)).toEqual({ marks: 1, turned: false });
    expect(await look("mark-own-words", `${picture}<p style="position:absolute;left:30px;top:36px;margin:0;font:16px/24px Helvetica">The attack took <span style="position:relative">${mark("left:-2px;right:-2px;top:2px")}<b style="position:relative">eleven days</b></span></p>`)).toEqual({ marks: 0, turned: false });
    expect(await look("mark-on-panel", `${picture}<div style="position:absolute;left:20px;top:20px;width:200px;height:80px;background:#fff"></div>${mark("left:40px;top:40px;width:90px")}`)).toEqual({ marks: 0, turned: false });
    // One with a word of the page's beside it, and a wash over the picture, still is.
    expect(await look("mark-beside", `${picture}<div style="position:absolute;inset:0;background:rgba(0,0,0,0.2)"></div><b style="position:absolute;left:140px;top:40px">NSA</b>${mark("left:40px;top:40px;width:90px")}`)).toEqual({ marks: 1, turned: false });
    for (const flat of ["none", "scale(1.1) translate(4px,2px)", "perspective(900px) rotateY(0deg)"]) expect(await look("mark-flat", card(flat)), flat).toEqual({ marks: 1, turned: false });
    for (const lean of ["rotate(-1.5deg)", "perspective(900px) rotateY(12deg)", "skewX(2deg)"]) expect(await look("mark-turned", card(lean)), lean).toEqual({ marks: 0, turned: true });
    expect(await look("mark-rotate", card("none; rotate: 2deg"))).toEqual({ marks: 0, turned: true });
    expect(await look("mark-svg", `${picture}<svg style="position:absolute;left:0;top:0;width:320px;height:180px"><g transform="rotate(3)"><rect x="60" y="60" width="90" height="16" fill="#fff078" fill-opacity="0.4"/></g></svg>`)).toEqual({ marks: 0, turned: false });
  });

  it("reports bare transparent text, detached unbacked split crops, and invisible highlights while passing backed cards and visible highlights", async () => {
    const darkPng = path.join(dir, "dark-page.png");
    const lightPng = path.join(dir, "light-page.png");
    await Promise.all([
      runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x181818:s=320x180:d=1", "-frames:v", "1", darkPng]),
      runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xfaf8f7:s=320x180:d=1", "-frames:v", "1", lightPng]),
    ]);

    // 1. Bare transparent text with no backing surface -> flagged.
    const bare = await inspect("bare-text", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:24px;top:40px;color:#fff;font:700 20px Helvetica,Arial,sans-serif">NSA Advises</div>
    </body></html>`);
    expect(bare.unbackedText).toContainEqual({ text: "NSA Advises" });

    // 2. Text on a barely-there 15% tint -> still flagged.
    const faintBg = await inspect("faint-bg", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:24px;top:40px;padding:6px 10px;background:rgba(16,16,16,0.15);color:#fff;font:700 20px Helvetica,Arial,sans-serif">Too faint</div>
    </body></html>`);
    expect(faintBg.unbackedText).toContainEqual({ text: "Too faint" });

    // 3. Compact single-line badge on a frosted charcoal surface -> clean.
    const backed = await inspect("backed-card", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:24px;top:40px;padding:8px 12px;background:rgba(16,16,16,0.86);color:#fff;font:700 20px Helvetica,Arial,sans-serif">Readable card</div>
    </body></html>`);
    expect(backed).toEqual({ unbackedText: [], unbackedImageStrips: [], skinnyImageCrops: [], invisibleHighlights: [], plainTextCards: [] });

    // 4. Detached multi-strip dark screenshot crops floating over transparent + multiply highlight over dark -> both caught!
    const brokenFloat = await inspect("broken-float", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:120px;top:24px;width:180px;height:36px;overflow:hidden">
        <img src="dark-page.png" style="position:absolute;left:-20px;top:-10px;width:320px;height:180px">
        <div style="position:absolute;left:10px;top:4px;width:120px;height:28px;background:#dcc4ff;mix-blend-mode:multiply"></div>
      </div>
      <div style="position:absolute;left:120px;top:76px;width:180px;height:36px;overflow:hidden">
        <img src="dark-page.png" style="position:absolute;left:-20px;top:-60px;width:320px;height:180px">
      </div>
    </body></html>`);
    expect(brokenFloat.unbackedImageStrips).toContainEqual(expect.objectContaining({ count: 2 }));
    expect(brokenFloat.invisibleHighlights).toContainEqual(expect.objectContaining({ reason: "multiply-on-dark" }));

    // 5. Same split crops anchored across an overlapping side-rail panel (even while sliding in from the right edge inside a viewport-clipped stage) + screen highlight on dark -> clean!
    const fixedRail = await inspect("fixed-rail", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <main style="position:relative;width:320px;height:180px;overflow:hidden">
        <div id="rail" style="position:absolute;left:220px;top:0;width:100px;height:180px;background:#101010">
          <div id="card" style="position:absolute;left:-40px;top:24px;width:130px;height:110px">
            <div style="position:absolute;left:0;top:0;width:130px;height:36px;overflow:hidden">
              <img src="dark-page.png" style="position:absolute;left:-20px;top:-10px;width:320px;height:180px">
              <div style="position:absolute;left:10px;top:4px;width:90px;height:28px;background:#fdf3ba55;mix-blend-mode:screen"></div>
            </div>
            <div style="position:absolute;left:0;top:52px;width:130px;height:36px;overflow:hidden">
              <img src="dark-page.png" style="position:absolute;left:-20px;top:-60px;width:320px;height:180px">
            </div>
          </div>
        </div>
      </main>
      <script>
        window.scarletSeek = (t) => {
          const p = Math.min(1, t / 0.2);
          document.getElementById("rail").style.transform = "translate3d(" + ((1 - p) * 100).toFixed(1) + "px,0,0)";
          document.getElementById("card").style.transform = "translate3d(" + ((1 - p) * 20).toFixed(1) + "px,0,0)";
        };
        window.scarletSeek(0);
      </script>
    </body></html>`);
    expect(fixedRail).toEqual({ unbackedText: [], unbackedImageStrips: [], skinnyImageCrops: [], invisibleHighlights: [], plainTextCards: [] });

    // 6. Multiply highlight over a light page -> clean!
    const lightHighlight = await inspect("light-hl", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:80px;top:30px;width:180px;height:110px;overflow:hidden">
        <img src="light-page.png" style="position:absolute;left:0;top:0;width:320px;height:180px">
        <div style="position:absolute;left:10px;top:20px;width:140px;height:24px;background:#dcc4ff;mix-blend-mode:multiply"></div>
      </div>
    </body></html>`);
    expect(lightHighlight).toEqual({ unbackedText: [], unbackedImageStrips: [], skinnyImageCrops: [], invisibleHighlights: [], plainTextCards: [] });

    // Heavy type fills most of the highlight's box. On a light page the highlight shows around it; on a dark one nothing does.
    const heavyType = async (name: string, page: string, type: string) => {
      const strokes = Array.from({ length: 11 }, (_, i) => `drawbox=x=${94 + i * 12}:y=53:w=10:h=18:color=${type}:t=fill`).join(",");
      await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${page}:s=320x180:d=1,format=rgb24,${strokes}`, "-frames:v", "1", path.join(dir, `${name}.png`)]);
      return inspect(name, `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
        <div style="position:absolute;left:0;top:0;width:320px;height:180px;overflow:hidden">
          <img src="${name}.png" style="position:absolute;left:0;top:0;width:320px;height:180px">
          <div style="position:absolute;left:90px;top:50px;width:136px;height:24px;background:#ffe24a;mix-blend-mode:multiply"></div>
        </div>
      </body></html>`);
    };
    expect((await heavyType("headline-on-light", "0xfaf8f7", "0x050505")).invisibleHighlights).toEqual([]);
    expect((await heavyType("headline-on-dark", "0x181818", "0xf5f5f5")).invisibleHighlights).toContainEqual(expect.objectContaining({ reason: "multiply-on-dark" }));

    // 7. Barely-visible faint <mark> over a dark card -> caught as low-contrast!
    const faintMark = await inspect("faint-mark", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:#101010">
      <div style="position:absolute;left:24px;top:40px;color:#fff;font:700 20px Helvetica,Arial,sans-serif">
        <mark style="background:rgba(204,165,255,0.08);color:#cca5ff;padding:2px 6px">Barely highlighted</mark>
      </div>
    </body></html>`);
    expect(faintMark.invisibleHighlights).toContainEqual(expect.objectContaining({ reason: "low-contrast" }));

    // 8. Skinny headline-only horizontal strip sliced from a full webpage screenshot -> caught!
    const skinnyStrip = await inspect("skinny-strip", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:160px;top:72px;width:140px;height:24px;overflow:hidden">
        <img src="dark-page.png" style="position:absolute;left:-60px;top:-40px;width:320px;height:180px">
      </div>
    </body></html>`);
    expect(skinnyStrip.skinnyImageCrops).toContainEqual(expect.objectContaining({ width: 140, height: 24 }));

    // 9. Uncropped wide banner logo (full source height shown) -> clean!
    const bannerPng = path.join(dir, "wide-banner.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x222222:s=200x30:d=1", "-frames:v", "1", bannerPng]);
    const uncroppedBanner = await inspect("uncropped-banner", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <img src="wide-banner.png" style="position:absolute;left:100px;top:70px;width:160px;height:24px">
    </body></html>`);
    expect(uncroppedBanner.skinnyImageCrops).toEqual([]);
  });

  it("distinguishes flat cards from illustrated and animated market graphics", async () => {
    const inspectCraft = async (name: string, html: string) => {
      const file = path.join(dir, `${name}.html`);
      await fs.writeFile(file, html);
      const seen: GraphicLegibilitySample[] = [];
      const res = await renderGraphic({
        htmlFile: file, width: 320, height: 180, fps: 5, duration: 0.6,
        output: path.join(dir, `${name}.mov`), autoFormat: true, pages: 1,
        checkLegibility: s => seen.push(s),
      });
      return {
        res,
        bareArrowTextCards: seen.flatMap(s => s.bareArrowTextCards),
        flatDarkCards: seen.flatMap(s => s.flatDarkCards),
        plainTextCards: seen.flatMap(s => s.plainTextCards),
      };
    };

    // 10. Bare text-and-arrow flat dark box (like "Bitcoin ↓ / Cloudflare ↑") with broken scarletSeek -> caught on all signals!
    const bareArrows = await inspectCraft("bare-arrows", `<!doctype html><html><head><style>
      body{margin:0;width:320px;height:180px;background:transparent}
      article{position:absolute;right:5%;top:50%;transform:translateY(-50%);width:34%;background:#101010;color:#faf8f7;padding:3%;border-radius:14px;font:600 12px Helvetica,Arial,sans-serif}
    </style></head><body><article>Bitcoin ↓<br>Cloudflare ↑</article><script>
      window.scarletSeek = t => document.querySelectorAll('div').forEach(e => e.style.opacity = String(Math.min(1, Math.max(0, t - 13))));
    </script></body></html>`);
    expect(bareArrows.bareArrowTextCards.length).toBeGreaterThan(0);
    expect(bareArrows.flatDarkCards.length).toBeGreaterThan(0);
    expect(bareArrows.plainTextCards).toContainEqual(expect.objectContaining({ reason: "arrow-box" }));
    expect(bareArrows.res.hasAnimationHook).toBe(true);
    expect(bareArrows.res.identicalFrames).toBe(true);

    // 11. Flat unseparated dark text rectangle without arrows -> caught by flatDarkCards and plainTextCards.
    const flatDark = await inspectCraft("flat-dark", `<!doctype html><html><head><style>
      body{margin:0;width:320px;height:180px;background:transparent}
      article{position:absolute;right:5%;top:50%;transform:translateY(-50%);width:34%;background:#101010;color:#faf8f7;padding:4%;border-radius:14px;font:600 12px Helvetica,Arial,sans-serif}
    </style></head><body><article>Bitcoin dropped<br>Cloudflare jumped</article></body></html>`);
    expect(flatDark.bareArrowTextCards).toEqual([]);
    expect(flatDark.flatDarkCards.length).toBeGreaterThan(0);
    expect(flatDark.plainTextCards).toContainEqual(expect.objectContaining({ reason: "text-only-card" }));

    // 12. Crafted two-row market card with inline SVG sparklines, 1px rim, soft shadow, edge scrim, and working animation -> clean!
    const crafted = await inspectCraft("crafted-markets", `<!doctype html><html><head><style>
      body{margin:0;width:320px;height:180px;background:transparent;font-family:Helvetica,Arial,sans-serif}
      .scrim{position:absolute;inset:0;background:linear-gradient(90deg,rgba(8,8,10,0) 50%,rgba(8,8,10,0.8) 100%)}
      .card{position:absolute;right:16px;top:40px;width:128px;padding:10px 12px;border-radius:10px;background:rgba(16,16,18,0.92);border:1px solid rgba(255,255,255,0.14);box-shadow:0 10px 24px rgba(0,0,0,0.55);color:#faf8f7}
      .row{display:flex;align-items:center;justify-content:space-between;font-size:11px;font-weight:600;margin:4px 0}
    </style></head><body>
      <div class="scrim"></div>
      <div class="card" id="card">
        <div class="row" id="r1"><span>Bitcoin</span><svg width="28" height="16" viewBox="0 0 28 16"><polyline points="2,4 12,8 26,14" fill="none" stroke="#ff5033" stroke-width="2"/></svg></div>
        <div class="row" id="r2"><span>Cloudflare</span><svg width="28" height="16" viewBox="0 0 28 16"><polyline points="2,14 14,9 26,3" fill="none" stroke="#4ade80" stroke-width="2"/></svg></div>
      </div>
      <script>
        window.scarletSeek = t => {
          document.getElementById("r1").style.opacity = String(Math.min(1, t / 0.2));
          document.getElementById("r2").style.opacity = String(Math.min(1, Math.max(0, (t - 0.2) / 0.2)));
        };
      </script>
    </body></html>`);
    expect(crafted.bareArrowTextCards).toEqual([]);
    expect(crafted.flatDarkCards).toEqual([]);
    expect(crafted.plainTextCards).toEqual([]);
    expect(crafted.res.hasAnimationHook).toBe(true);
    expect(crafted.res.identicalFrames).toBe(false);
  });

  it("flags plain floating text cards while allowing titles, lower thirds and illustrations", async () => {
    // 13. Floating dark quote box with typed-out text and no screenshot/picture -> caught as quote-box!
    const quoteBox = await inspect("quote-box", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <article style="position:absolute;right:5%;top:50%;transform:translateY(-50%);width:42%;background:#101010;color:#faf8f7;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);box-shadow:0 8px 20px rgba(0,0,0,0.6);font:600 11px Helvetica,Arial,sans-serif">
        Elon Musk
        <section style="font:400 8px Helvetica,Arial,sans-serif;margin-top:6px">“I’ve heard this from a few people.”</section>
      </article>
    </body></html>`);
    expect(quoteBox.plainTextCards).toContainEqual(expect.objectContaining({ reason: "quote-box" }));

    // 14. Floating plain text summary box with no visual media -> caught as text-only-card!
    const textOnlyBox = await inspect("text-only-box", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <article style="position:absolute;right:5%;top:50%;transform:translateY(-50%);width:42%;background:#101010;color:#faf8f7;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);box-shadow:0 8px 20px rgba(0,0,0,0.6);font:600 11px Helvetica,Arial,sans-serif">
        RSA-2048
        <section style="font:400 8px Helvetica,Arial,sans-serif;margin-top:6px">Rumor of an Anthropic breakthrough</section>
      </article>
    </body></html>`);
    expect(textOnlyBox.plainTextCards).toContainEqual(expect.objectContaining({ reason: "text-only-card" }));

    // 15. Bottom lower third (name + role) -> clean!
    const lowerThird = await inspect("lower-third", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:16px;bottom:14px;padding:6px 10px;background:#101010;color:#faf8f7;border-radius:6px;font:600 10px Helvetica,Arial,sans-serif">
        <div>Daniel Chen</div>
        <div style="font:400 8px Helvetica,Arial,sans-serif;opacity:.75">Chief Scientist</div>
      </div>
    </body></html>`);
    expect(lowerThird.plainTextCards).toEqual([]);

    // 16. Single big hero number callout -> clean!
    const heroStat = await inspect("hero-stat", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;right:16px;top:52px;padding:10px 14px;background:#101010;color:#faf8f7;border-radius:8px;font-family:Helvetica,Arial,sans-serif">
        <div style="font-size:20px;font-weight:700;line-height:1">$4.2B</div>
        <div style="font-size:8px;margin-top:4px;opacity:.8">Annual revenue</div>
      </div>
    </body></html>`);
    expect(heroStat.plainTextCards).toEqual([]);

    // 17. Floating card with a drawn SVG illustration (even while fading in on a later beat) -> clean!
    const svgDiagram = await inspect("svg-diagram", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <main style="position:absolute;right:14px;top:28px;width:120px;padding:10px;background:#101010;color:#faf8f7;border-radius:8px;font:600 10px Helvetica,Arial,sans-serif">
        <div>How encryption works</div>
        <svg id="icon" viewBox="0 0 100 120" style="width:36px;height:42px;margin-top:6px;opacity:0">
          <path d="M24 50V34a26 26 0 0 1 52 0v16" fill="none" stroke="#fff" stroke-width="8"/>
          <rect x="6" y="46" width="88" height="67" rx="11" fill="#ff5033"/>
        </svg>
      </main>
      <script>window.scarletSeek = (t) => { document.getElementById("icon").style.opacity = t >= 0.2 ? "1" : "0"; };</script>
    </body></html>`);
    expect(svgDiagram.plainTextCards).toEqual([]);

    // 18. Full-screen opaque chapter card -> clean!
    const fullScreenTitle = await inspect("fullscreen-title", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:#101010;display:flex;align-items:center;justify-content:center;color:#faf8f7;font:700 14px Helvetica,Arial,sans-serif">
      <div>Chapter 2<div style="font:400 10px Helvetica,Arial,sans-serif;margin-top:4px">How the rumor spread</div></div>
    </body></html>`);
    expect(fullScreenTitle.plainTextCards).toEqual([]);

    // 19. SVG backdrop-only text wrapper with no real illustration -> still caught!
    const svgTextOnly = await inspect("svg-text-only", `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <svg style="position:absolute;right:12px;top:44px;width:140px;height:72px" viewBox="0 0 140 72">
        <rect x="0" y="0" width="140" height="72" rx="8" fill="#101010"/>
        <text x="12" y="24" fill="#fff" font-family="Helvetica,Arial,sans-serif" font-size="11" font-weight="700">Elon Musk</text>
        <text x="12" y="44" fill="#ddd" font-family="Helvetica,Arial,sans-serif" font-size="8">“I’ve heard this from people.”</text>
      </svg>
    </body></html>`);
    expect(svgTextOnly.plainTextCards).toContainEqual(expect.objectContaining({ reason: "quote-box" }));
  });

  it("flags screenshots with unreadably small text while allowing readable crops and photos", async () => {
    // 20. Wide desktop article screenshot squeezed into a small floating card -> caught by smallTextImages!
    // Same screenshot shown full-screen, or a photo, stays clean.
    const pressHtml = path.join(dir, "press-source.html");
    const pressPng = path.join(dir, "press-wide.png");
    await fs.writeFile(pressHtml, `<!doctype html><html><body style="margin:0;padding-top:240px;box-sizing:border-box;width:1920px;height:1080px;background:#141414;color:#d0d0d0;font-family:Helvetica,Arial,sans-serif">
      <div style="width:1180px;margin:0 auto">
        <div style="text-align:center;font-size:13px;letter-spacing:0.04em;color:#b8b8b8">PRESS RELEASE | Dec. 2, 2026</div>
        <h1 style="text-align:center;font-size:34px;line-height:1.2;margin:10px 0 18px;color:#eee">NSA Advises Immediate Transition to Post-Quantum Cryptography to Protect National Security Systems</h1>
        <p style="font-size:16px;line-height:1.5;margin:0 0 18px">FORT MEADE, Md. — NSA advises National Security Systems owners, operators, and vendors to immediately accelerate the transition to post-quantum cryptography. Delaying modernization exposes sensitive information, increases costs, and disrupts critical mission systems.</p>
        <p style="font-size:16px;line-height:1.5;margin:0">Frontier AI companies have engaged with the government to responsibly disclose recent discoveries that impact the security of some cryptographic systems currently in use. This threat alongside quantum computing presents a significant threat to sensitive systems.</p>
      </div>
    </body></html>`);
    const pressShot = await renderGraphicStill({ htmlFile: pressHtml, width: 1920, height: 1080, time: 0, outputWidth: 3840 });
    await fs.writeFile(pressPng, pressShot.png);

    const inspectSmall = async (name: string, html: string) => {
      const file = path.join(dir, `${name}.html`);
      await fs.writeFile(file, html);
      const seen: GraphicLegibilitySample[] = [];
      await renderGraphic({
        htmlFile: file, width: 1920, height: 1080, fps: 5, duration: 0.2,
        output: path.join(dir, `${name}.mov`), autoFormat: true, pages: 1,
        checkLegibility: s => seen.push(s),
      });
      return seen.flatMap(s => s.smallTextImages ?? []);
    };

    const tinyFloat = await inspectSmall("tiny-press-float", `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
      <div style="position:absolute;left:1084px;top:350px;width:780px;height:290px;overflow:hidden;border-radius:12px">
        <img src="press-wide.png" style="position:absolute;left:-240px;top:-150px;width:1260px;height:709px">
      </div>
    </body></html>`);
    expect(tinyFloat.length).toBeGreaterThan(0);
    expect(tinyFloat[0]!.medianLinePx).toBeLessThanOrEqual(14);

    const readableFull = await inspectSmall("readable-press-full", `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#101010">
      <div style="position:absolute;left:128px;top:210px;width:1664px;height:620px;overflow:hidden;border-radius:12px">
        <img src="press-wide.png" style="position:absolute;left:-512px;top:-320px;width:2688px;height:1512px">
      </div>
    </body></html>`);
    expect(readableFull).toEqual([]);

    const photoPng = path.join(dir, "natural-photo.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=800x800", "-frames:v", "1", photoPng]);
    const photoFloat = await inspectSmall("photo-float", `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
      <div style="position:absolute;left:1100px;top:140px;width:760px;height:760px;overflow:hidden;border-radius:12px">
        <img src="natural-photo.png" style="width:760px;height:760px">
      </div>
    </body></html>`);
    expect(photoFloat).toEqual([]);
  });
});
