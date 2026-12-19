import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capturePage, graphicCoverage, graphicOver, hasChrome, isPublicIp, readCaptureMeta, renderGraphic, renderGraphicStill, runCapture, startPublicWebProxy } from "./index.js";
import { resolveFfmpeg, spawnObserver, spawnStats } from "./exec.js";

let dir: string;

/** Twelve colours far apart, one for each 1,000-pixel band of a long page. */
const BANDS: Array<[number, number, number]> = [[255, 0, 0], [0, 160, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255],
  [128, 0, 0], [0, 64, 0], [0, 0, 128], [128, 128, 0], [0, 128, 128], [128, 0, 128]];

beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-graphic-edge-")); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

/** RGB of one pixel of a picture ffmpeg can read. */
async function pixel(file: string, x: number, y: number): Promise<[number, number, number]> {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vf", `crop=2:2:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

/** RGB of every pixel down one column of a picture ffmpeg can read, top to bottom. */
async function column(file: string, x: number, height: number): Promise<Array<[number, number, number]>> {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vf", `crop=1:${height}:${x}:0`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
  return Array.from({ length: height }, (_, y) => [stdout[y * 3]!, stdout[y * 3 + 1]!, stdout[y * 3 + 2]!]);
}

/** A one-second ProRes 4444 movie with alpha, as a graphic is written, of a colour at an opacity. */
async function alphaMovie(name: string, color: string): Promise<string> {
  const file = path.join(dir, name);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=64x64:d=1:r=10,format=yuva444p10le`,
    "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", file]);
  return file;
}

describe("reading a graphic back", () => {
  it("finds no drawn part in a frame that is wholly transparent", async () => {
    const movie = await alphaMovie("clear.mov", "black@0.0");
    expect(await graphicCoverage(movie, [0, 0.5], { width: 64, height: 64 })).toEqual([{ time: 0, box: null }, { time: 0.5, box: null }]);
    expect(await graphicCoverage(movie, [0], { width: 64, height: 64 }, { keepClear: [[10, 10, 90, 90]] }))
      .toEqual([{ time: 0, box: null, coveredPercent: [0] }]);
  });

  it("bounds simultaneous movie checks and keeps every sample in request order", async () => {
    const file = await alphaMovie("checks.mov", "red@0.5");
    const times = [0.6, 0.1, 0.4, 0.3, 0.5, 0.2, 0.1];
    const previous = spawnObserver.spawned;
    let active = 0, peak = 0;
    spawnObserver.spawned = child => {
      peak = Math.max(peak, ++active);
      child.once("close", () => { active--; });
    };
    try {
      const samples = await graphicCoverage(file, times, { width: 64, height: 64 });
      expect(samples.map(s => s.time)).toEqual(times);
      expect(samples.every(s => s.alphaShare && s.alphaShare > 0.45 && s.alphaShare < 0.55)).toBe(true);
      expect(peak).toBe(3);
      expect(active).toBe(0);
    } finally { spawnObserver.spawned = previous; }
  });

  it("finds the whole frame drawn in an opaque graphic, measured at no less than two pixels", async () => {
    const movie = await alphaMovie("solid.mov", "red");
    const full = { left: 0, top: 0, right: 1, bottom: 1 };
    expect(await graphicCoverage(movie, [0.2], { width: 4, height: 4 })).toEqual([{ time: 0.2, box: full, opaqueBox: full, opaqueShare: 1, alphaShare: 1 }]);
  });

  it("measures opaque pixels in each area, excluding shadows and a hole, with one decode for a still", async () => {
    const file = path.join(dir, "hollow.png");
    // A square in the middle half, with the middle quarter punched out and a translucent shadow beyond it.
    const rgba = Buffer.alloc(64 * 64 * 4);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
      const inside = (margin: number) => x >= margin && x < 64 - margin && y >= margin && y < 64 - margin;
      rgba[(y * 64 + x) * 4 + 3] = inside(24) ? 0 : inside(16) ? 220 : inside(8) ? 60 : 0;
    }
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "64x64", "-i", "pipe:0", "-frames:v", "1", file], { stdin: rgba });
    const keepClear = [
      [25, 25, 75, 75], [37.5, 37.5, 62.5, 62.5], [0, 0, 25, 100], [25, 25, 37.5, 75],
      [0, 0, 100, 100], [74, 25, 76, 75], [99, 99, 100, 100],
    ];
    const before = spawnStats.ffmpeg;
    const samples = await graphicCoverage(file, [0, 1.5, 3], { width: 64, height: 64 }, { keepClear });
    expect(spawnStats.ffmpeg - before).toBe(1);
    expect(samples.map(s => s.time)).toEqual([0, 1.5, 3]);
    for (const sample of samples) expect(sample).toMatchObject({
      box: { left: 0.125, top: 0.125, right: 0.875, bottom: 0.875 },
      opaqueBox: { left: 0.25, top: 0.25, right: 0.75, bottom: 0.75 },
      coveredPercent: [75, 0, 0, 100, 18.75, 50, 0],
    });
  });

  it("distinguishes translucent scrims from opaque full-frame graphics via opaqueShare", async () => {
    const movie = await alphaMovie("half.mov", "black@0.4");
    expect(await graphicCoverage(movie, [0.2], { width: 64, height: 64 })).toEqual([{ time: 0.2, box: { left: 0, top: 0, right: 1, bottom: 1 }, opaqueShare: 0, alphaShare: expect.closeTo(0.4, 2) }]);
  });

  it.each([
    { width: 128, height: 64, box: { left: 0.25, top: 0, right: 0.75, bottom: 1 }, margin: [0, 0, 25, 100] },
    { width: 64, height: 128, box: { left: 0, top: 0.25, right: 1, bottom: 0.75 }, margin: [0, 0, 100, 25] },
  ])("centers and fits a square card in a $width × $height video for both checks and playback comparisons", async ({ width, height, box, margin }) => {
    const movie = await alphaMovie(`square-${width}.mov`, "red");
    const size = { width, height };
    const keepClear = [margin, [25, 25, 75, 75], [0, 0, 100, 100]];
    const [sample] = await graphicCoverage(movie, [0.5], size, { keepClear });
    expect(sample).toMatchObject({ box, opaqueBox: box, coveredPercent: [0, 100, 50], opaqueShare: 0.5, alphaShare: 0.5 });
    const background = path.join(dir, `background-${width}.jpg`);
    const jpeg = path.join(dir, `composite-${width}.jpg`);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=c=blue:s=${width}x${height}`, "-frames:v", "1", background]);
    await fs.writeFile(jpeg, await graphicOver(movie, 0.5, await fs.readFile(background), size));
    expect((await pixel(jpeg, width / 2, height / 2))[0]).toBeGreaterThan(200);
    for (const pos of [0.125, 0.875]) {
      expect((await pixel(jpeg, width > height ? pos * width : width / 2, height > width ? pos * height : height / 2))[2]).toBeGreaterThan(200);
    }
  });

  it("lays a graphic over the edit's own picture when there is one", async () => {
    const movie = await alphaMovie("clear-over.mov", "black@0.0");
    const background = path.join(dir, "blue.jpg");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", background]);
    const jpeg = path.join(dir, "over-blue.jpg");
    await fs.writeFile(jpeg, await graphicOver(movie, 0.5, await fs.readFile(background), { width: 63, height: 63 }));
    const [r, g, b] = await pixel(jpeg, 30, 30);
    expect(b).toBeGreaterThan(200);
    expect(Math.max(r, g)).toBeLessThan(40);
    // Over mid grey when there is none.
    await fs.writeFile(jpeg, await graphicOver(movie, 0.5, null, { width: 64, height: 64 }));
    const grey = await pixel(jpeg, 30, 30);
    expect(Math.min(...grey)).toBeGreaterThan(70);
    expect(Math.max(...grey)).toBeLessThan(110);
  });
});

describe.skipIf(!hasChrome() || process.platform === "win32")("when ffmpeg can't write the graphic", () => {
  const page = async (name: string, html: string) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, html);
    return file;
  };
  const fakeFfmpeg = async (name: string, script: string) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return file;
  };
  const moving = `<!doctype html><html><body style="margin:0;background:transparent">
    <div style="width:50%;height:50%;background:#f00;animation:a 1s linear both"></div>
    <style>@keyframes a{from{opacity:0}to{opacity:1}}</style></body></html>`;

  it("reports what ffmpeg said, and leaves no movie behind", async () => {
    const html = await page("fail.html", moving);
    const ffmpegPath = await fakeFfmpeg("ffmpeg-fails", `echo "first line" >&2\necho "Unknown encoder 'prores_ks'" >&2\nexit 3`);
    const output = path.join(dir, "fail.mov");
    await fs.writeFile(output, "stale");
    await expect(renderGraphic({ htmlFile: html, width: 64, height: 64, fps: 10, duration: 1, output, ffmpegPath, pages: 1 }))
      .rejects.toThrow(/ffmpeg couldn't write the graphic \(exit 3\): first line Unknown encoder 'prores_ks'/);
    await expect(fs.stat(output)).rejects.toThrow();
  });

  it("stops when ffmpeg ends before the frames are written", async () => {
    const html = await page("early.html", moving);
    const ffmpegPath = await fakeFfmpeg("ffmpeg-quits", "exit 0");
    const output = path.join(dir, "early.mov");
    await expect(renderGraphic({ htmlFile: html, width: 64, height: 64, fps: 30, duration: 2, output, ffmpegPath, pages: 1 }))
      .rejects.toThrow("ffmpeg stopped before the graphic was drawn.");
  });

  it("waits for a slow ffmpeg to take each frame, and stops writing once it has gone", async () => {
    // Noise doesn't compress, so one frame is more than the pipe holds and the writer has to wait for ffmpeg.
    const html = await page("noise.html", `<!doctype html><html><body style="margin:0"><canvas id="c" width="480" height="270"></canvas><script>
      const c = document.getElementById("c").getContext("2d"), img = c.createImageData(480, 270);
      window.scarletSeek = () => { for (let i = 0; i < img.data.length; i++) img.data[i] = Math.random() * 256; c.putImageData(img, 0, 0); };
    </script></body></html>`);
    // It goes slow once the first frame starts to arrive, not from its start: Chrome on a busy runner can take longer
    // than the sleep to draw that frame, and then nothing would have been written at all.
    const ffmpegPath = await fakeFfmpeg("ffmpeg-slow", `dd bs=1 count=1 of=/dev/null 2>/dev/null\nsleep 0.3\necho "slow and broken" >&2\nexit 2`);
    const output = path.join(dir, "noise.mov");
    const progress: number[] = [];
    await expect(renderGraphic({ htmlFile: html, width: 480, height: 270, fps: 10, duration: 1, output, ffmpegPath, pages: 1, onProgress: f => progress.push(f) }))
      .rejects.toThrow(/exit 2\): slow and broken/);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.length).toBeLessThan(10);
  });
});

describe.skipIf(!hasChrome())("taking a page's picture", () => {
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/moved") { res.writeHead(302, { location: "/article" }); res.end(); return; }
      if (req.url?.startsWith("/large.png")) { res.writeHead(200, { "content-type": "image/png" }); createReadStream(path.join(dir, "large.png")).pipe(res); return; }
      res.writeHead(200, { "content-type": "text/html" });
      if (req.url === "/long") { res.end(`<!doctype html><html><body style="margin:0"><div style="height:9000px;background:#eee"></div></body></html>`); return; }
      if (req.url === "/pictures") {
        res.end(`<!doctype html><body style="margin:0">${[1, 2, 3].map(i => `<img src="/large.png?${i}" decoding="async" style="display:block;width:400px;height:1000px">`).join("")}</body>`);
        return;
      }
      if (req.url === "/asks") { res.end(`<!doctype html><script>alert("Subscribe?")</script><h1>Still here</h1>`); return; }
      if (req.url === "/endless") { res.end(`<!doctype html><h1>Busy</h1><script>onload = () => setTimeout(() => { for (;;); }, 200);</script>`); return; }
      if (req.url === "/bands") {
        res.end(`<!doctype html><html><body style="margin:0">${BANDS.map(([r, g, b], i) =>
          `<h2 style="margin:0;height:1000px;background:rgb(${r},${g},${b})">Band ${i}</h2>`).join("")}</body></html>`);
        return;
      }
      if (req.url === "/carousel") {
        res.end(`<!doctype html><style>a { display:block; opacity:0 }</style>
          <a href="https://x.com/Author/status/1234567890123456789?ref=track"><span>@author</span> My hands-on review</a>
          <a href="https://x.com/else/status/2">@someone A different author</a>
          <a href="https://x.com/wrong/status/3">@wrongHandle Partial match</a>
          <a href="https://x.com/name/status/4">Read more</a>
          <a href="https://x.com/name/status/5" style="visibility:hidden">@name Hidden</a>
          <div aria-hidden="true"><a href="https://x.com/name/status/6">@name Hidden too</a></div>
          <div hidden><a href="https://x.com/name/status/7">@name No layout</a></div>
          <a href="https://x.com/name/status/8" style="height:0">@name Collapsed</a>`);
        return;
      }
      if (req.url === "/posts") {
        res.write(`<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src 'none'"><body>
          <a href="https://twitter.com/author/status/1234567890123456789?tracking=discard">Tuesday</a>
          <a href="https://x.com/author/status/1234567890123456789/video/1#info">Another link</a>
          <iframe src="https://platform.twitter.com/embed/Tweet.html?theme=dark&amp;id=2345678901234567890"></iframe>
          <a href="https://x.com.example.org/name/status/4">Wrong host</a>
          <a href="https://user@x.com/author/status/5">Credentials</a>
          <a href="https://x.com/user/status/123abc">Malformed</a>
          <a href="https://x.com/user">Profile</a>
          <a href="https://platform.twitter.com/embed/Tweet.html?id=10&amp;id=11">Ambiguous</a>
          <span hidden><a href="https://x.com/user/status/6">Hidden</a></span>
          <a style="opacity:0" href="https://x.com/user/status/7">Invisible</a>
          <a href="https://b.example/?q=https://x.com/person/status/8">Not a post</a>`);
        res.end();
        return;
      }
      if (req.url === "/quote") {
        res.end(`<!doctype html><meta charset="utf-8"><body style="margin:0;font:20px/30px monospace">
          <div style="display:none">Only these words</div>
          <div style="position:absolute;opacity:0">Only these words</div>
          <div style="position:absolute;top:180px;height:30px;overflow:hidden">Preview<br><span>Collapsed words</span></div>
          <div style="position:absolute;top:215px;white-space:nowrap;overflow:hidden;width:4ch;text-overflow:ellipsis">Long caption</div>
          <div style="margin-left:40px;width:12ch">Only <b>these</b> words matter.</div>
          <div style="margin-left:60px">These words &amp; $5.00</div>
          <div style="margin-top:450px">Still below</div><p>Price<br>changed</p></body>`);
        return;
      }
      if (req.url === "/scheme") {
        res.end(`<!doctype html><html><head><style>body{margin:0;width:200px;height:120px;background:#fff}@media (prefers-color-scheme: dark){body{background:#111}}</style></head><body><script>document.title=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';</script></body></html>`);
        return;
      }
      res.end(`<!doctype html><html><head><title>Field notes</title></head><body style="margin:0;font:16px sans-serif">
        <h1 style="margin:0;height:100px">Opening</h1><p>Words a reader sees.</p>
        <div style="height:1500px"></div><h2 style="height:50px">Far down</h2><h3></h3></body></html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

  it("finds a fading post card by its own author while ignoring invisible unrelated links", async () => {
    const capture = await capturePage({ url: base + "/carousel", width: 760, height: 600 });
    expect(capture.postLinks).toEqual(["https://x.com/Author/status/1234567890123456789"]);
  });

  it("reports linked and embedded post IDs without tracking data, duplicates or guesses", async () => {
    const capture = await capturePage({ url: base + "/posts", width: 760, height: 600 });
    expect(capture.text).toContain("Tuesday");
    expect(capture.text).not.toContain("1234567890123456789");
    expect(capture.postLinks).toEqual([
      "https://x.com/author/status/1234567890123456789",
      "https://platform.twitter.com/embed/Tweet.html?id=2345678901234567890",
    ]);
  });

  it("takes the whole page down to the height allowed, after any redirect, with its words and headings", async () => {
    const capture = await capturePage({ url: `${base}/moved`, width: 400, height: 300, fullPage: true, maxHeight: 1000 });
    expect(capture).toMatchObject({ title: "Field notes", url: `${base}/article`, width: 400, height: 1000, cssWidth: 400 });
    expect(capture.typography?.headingFontPx).toBeGreaterThanOrEqual(24);
    expect(capture.text).toContain("Words a reader sees.");
    expect(capture.postLinks).toBeUndefined();
    expect(capture.quotes).toBeUndefined();
    expect(capture.png.readUInt32BE(16)).toBe(400);
    expect(capture.png.readUInt32BE(20)).toBe(1000);
    // Embedded capture metadata preserves layout width, scale, typography, and text block positions.
    const meta = readCaptureMeta(capture.png);
    expect(meta).toMatchObject({ cssWidth: 400, scale: 1 });
    expect(meta?.headingFontPx).toBeGreaterThanOrEqual(24);
    expect(meta?.blocks?.length).toBeGreaterThanOrEqual(1);
    // The heading past the picture's foot and the empty one are left out.
    expect(capture.headings).toEqual([{ text: "Opening", box: { left: 0, top: 0, right: 1, bottom: 0.1 } }]);
  }, process.platform === "win32" ? 180_000 : 30_000);

  it("emulates light or dark prefers-color-scheme before loading the page when colorScheme is set", async () => {
    const light = await capturePage({ url: `${base}/scheme`, width: 200, height: 120, colorScheme: "light" });
    const dark = await capturePage({ url: `${base}/scheme`, width: 200, height: 120, colorScheme: "dark" });
    expect(light.title).toBe("light");
    expect(dark.title).toBe("dark");
    expect(light.png.equals(dark.png)).toBe(false);
  }, process.platform === "win32" ? 180_000 : 30_000);

  it("draws an 8K picture of a 1080p window at scale 4, its words laid out as at 1080p", async () => {
    const capture = await capturePage({ url: `${base}/article`, width: 1920, height: 1080, scale: 4 });
    expect([capture.width, capture.height, capture.scale]).toEqual([7680, 4320, 4]);
    expect([capture.png.readUInt32BE(16), capture.png.readUInt32BE(20)]).toEqual([7680, 4320]);
    // Headings stay fractions of the picture, whatever its density.
    expect(capture.headings[0]).toMatchObject({ text: "Opening", box: { left: 0, top: 0, right: 1 } });
  }, process.platform === "win32" ? 180_000 : 60_000);

  it("locates only the quoted words on each line of the actual capture, including inline markup and repeated phrases", async () => {
    const opts = { url: `${base}/quote`, width: 400, height: 300, scale: 2,
      locate: ["ONLY  these words", "these words", "$5.00", "Still below", "absent", "Price changed", "Collapsed words", "Long caption"] };
    const shot = await capturePage(opts);
    const [wrapped, repeated, price, below, absent] = shot.quotes!;
    expect(wrapped!.matches).toHaveLength(1);
    const [first, second] = wrapped!.matches[0]!;
    expect(wrapped!.matches[0]).toHaveLength(2);
    expect(first!.left).toBeCloseTo(0.1, 3);
    expect(first!.right).toBeLessThan(0.45);
    expect(second!.top).toBeGreaterThan(first!.bottom);
    expect(second!.right).toBeLessThan(first!.right);
    expect(repeated!.matches).toHaveLength(2);
    expect(repeated!.matches[0]![0]!.left).toBeGreaterThan(first!.left);
    expect(repeated!.matches[1]![0]!.left).toBeCloseTo(0.15, 3);
    expect(price!.matches[0]![0]!.left).toBeGreaterThan(0.5);
    expect(below!.matches).toEqual([]);
    expect(absent!.matches).toEqual([]);
    expect(shot.quotes!.slice(6).map(q => q.matches)).toEqual([[], []]);
    const full = await capturePage({ ...opts, fullPage: true, scale: 1 });
    expect(full.quotes![3]!.matches[0]![0]!.top).toBeGreaterThan(0.75);
    expect(full.quotes![5]!.matches[0]).toHaveLength(2);
    expect(full.quotes![0]!.matches[0]![0]!.left).toBeCloseTo(first!.left, 3);
    expect(full.quotes![0]!.matches[0]![1]!.top * full.height).toBeCloseTo(second!.top * shot.height / 2, 1);
  }, process.platform === "win32" ? 180_000 : 30_000);

  it("keeps a long page drawn sharp to what one picture holds, and refuses a window too large for one", async () => {
    const capture = await capturePage({ url: `${base}/article`, width: 400, height: 300, scale: 2, fullPage: true, maxHeight: 1000 });
    expect([capture.width, capture.height]).toEqual([800, 2000]);
    await expect(capturePage({ url: `${base}/article`, width: 3840, height: 4000, scale: 4 })).rejects.toThrow(/too large for one picture/);
    await expect(capturePage({ url: `${base}/article`, width: 400, height: 300, scale: 5 })).rejects.toThrow(/scale from 1 to 4/);
  }, process.platform === "win32" ? 180_000 : 30_000);

  it("draws a whole long page a little less sharp to fit it, when left to fit, and cuts it at full sharpness otherwise", async () => {
    const fitted = await capturePage({ url: `${base}/long`, width: 1920, height: 1080, scale: 4, fitScale: true, fullPage: true });
    // 9,000 CSS pixels at 1920 wide fit one picture at 3×, not 4×.
    expect([fitted.scale, fitted.width, fitted.height]).toEqual([3, 5760, 27000]);
    const cut = await capturePage({ url: `${base}/long`, width: 1920, height: 1080, scale: 4, fullPage: true });
    expect([cut.scale, cut.width, cut.height]).toEqual([4, 7680, 5208 * 4]);
  }, process.platform === "win32" ? 180_000 : 60_000);

  it("draws every part of a whole page taller than Chrome draws in one go, each where it is on the page", async () => {
    // 12,000 CSS pixels at 1920 wide fit one picture at 2.5×: 30,000 pixels tall, past the 16,384 Chrome draws at once.
    const capture = await capturePage({ url: `${base}/bands`, width: 1920, height: 1080, scale: 4, fitScale: true, fullPage: true });
    expect([capture.scale, capture.width, capture.height]).toEqual([2.5, 4800, 30000]);
    expect([capture.png.readUInt32BE(16), capture.png.readUInt32BE(20)]).toEqual([4800, 30000]);
    // Which band each sampled row shows: the middle of each band, and just inside both its edges, away from its words.
    const bandAt = async (png: Buffer, x: number, height: number, rows: number[]) => {
      const file = path.join(dir, "bands.png");
      await fs.writeFile(file, png);
      const pixels = await column(file, x, height);
      return rows.map(y => {
        const [r, g, b] = pixels[y]!;
        const near = BANDS.map(([R, G, B]) => (R - r) ** 2 + (G - g) ** 2 + (B - b) ** 2);
        return near.indexOf(Math.min(...near));
      });
    };
    const rows = BANDS.flatMap((_, i) => [i * 2500 + 4, i * 2500 + 1250, i * 2500 + 2494]);
    expect(await bandAt(capture.png, 4700, 30000, rows)).toEqual(BANDS.flatMap((_, i) => [i, i, i]));
    // Each heading's box is where its band is in the picture.
    expect(capture.headings.map(h => h.text)).toEqual(BANDS.map((_, i) => `Band ${i}`));
    for (const [i, h] of capture.headings.entries()) expect(h.box.top).toBeCloseTo(i / 12, 4);
    // A tall window is taken in pieces too: 3,000 CSS pixels at 4× is 12,000 pixels.
    const window = await capturePage({ url: `${base}/bands`, width: 400, height: 3000, scale: 4 });
    expect([window.width, window.height]).toEqual([1600, 12000]);
    expect(await bandAt(window.png, 1500, 12000, [4, 3995, 4004, 7995, 8004, 8192, 11995])).toEqual([0, 0, 1, 1, 2, 2, 2]);
  }, process.platform === "win32" ? 300_000 : 120_000);

  it("shows every picture of a whole page, also those the page lets Chrome decode later", async () => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=7680x4320", "-frames:v", "1", path.join(dir, "large.png")]);
    const { png } = await capturePage({ url: `${base}/pictures`, width: 400, height: 300, fullPage: true });
    const file = path.join(dir, "pictures.png");
    await fs.writeFile(file, png);
    const pixels = await column(file, 200, 3000);
    expect([500, 1500, 2500].map(y => pixels[y]![0] > 200 && pixels[y]![1] < 50)).toEqual([true, true, true]);
  });

  it("closes a message box a page opens, and gives up on a page whose script never ends", async () => {
    const shoot = (page: string, stepMs?: number) => capturePage({ url: base + page, width: 320, height: 200, stepMs, signal: AbortSignal.timeout(45_000) })
      .then(({ text }) => text, String);
    expect([await shoot("/asks"), await shoot("/endless", 4000)]).toEqual(["Still here", "Error: The page stopped responding while its picture was taken."]);
  });

  it("says the page, not the graphic, couldn't be opened", async () => {
    const closed = http.createServer();
    await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>(resolve => closed.close(() => resolve()));
    const failure = capturePage({ url: `http://127.0.0.1:${port}/`, width: 200, height: 100 });
    await expect(failure).rejects.toThrow(/Chrome couldn't open the page: net::ERR_CONNECTION_REFUSED/);
    await expect(failure).rejects.not.toThrow(/graphic/);
  });

  it("draws one moment at the page's own size when no width is asked", async () => {
    const html = path.join(dir, "plain.html");
    await fs.writeFile(html, "<!doctype html><html><body style=\"margin:0;background:#00f\"></body></html>");
    const { png, missingFonts, problems } = await renderGraphicStill({ htmlFile: html, width: 120, height: 60, time: 0 });
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([120, 60]);
    expect(missingFonts).toEqual([]);
    expect(problems).toEqual([]);
  });

  it("isolates graphic HTML from parent files, file:// URLs, and other loopback HTTP services", async () => {
    const secretFile = path.join(dir, "top-secret.txt");
    await fs.writeFile(secretFile, "SCARLET_SECRET_VALUE");
    const gfxDir = path.join(dir, "isolated-gfx");
    await fs.mkdir(gfxDir, { recursive: true });
    await fs.writeFile(path.join(gfxDir, "allowed.txt"), "ALLOWED_ASSET");
    let localServerHits = 0;
    const localApi = http.createServer((_req, res) => {
      localServerHits++;
      res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
      res.end("LOCAL_API_SECRET");
    });
    await new Promise<void>(resolve => localApi.listen(0, "127.0.0.1", resolve));
    const apiPort = (localApi.address() as AddressInfo).port;
    try {
      const html = path.join(gfxDir, "probe.html");
      // Draws green ONLY if allowed.txt loaded AND all three isolation probes (file://, ../secret, local HTTP) were blocked.
      await fs.writeFile(html, `<!doctype html><html><body style="margin:0;width:64px;height:64px;background:#ff0000"><script>
        window.scarletSeek = async () => {
          const okOwn = await fetch("allowed.txt").then(r => r.ok ? r.text() : "").catch(() => "");
          const fileRead = await fetch(${JSON.stringify(pathToFileURL(secretFile).href)}).then(r => r.text()).catch(() => "BLOCKED");
          const parentRead = await fetch("../top-secret.txt").then(r => r.ok ? r.text() : "BLOCKED").catch(() => "BLOCKED");
          const localRead = await fetch("http://127.0.0.1:${apiPort}/secret").then(r => r.ok ? r.text() : "BLOCKED").catch(() => "BLOCKED");
          // What another account on this computer could ask the same port for: the file without this render's own folder name.
          const unnamed = await fetch(location.origin + "/allowed.txt").then(r => r.ok ? r.text() : "BLOCKED").catch(() => "BLOCKED");
          const safe = okOwn === "ALLOWED_ASSET" && unnamed === "BLOCKED"
            && !fileRead.includes("SCARLET_SECRET_VALUE")
            && !parentRead.includes("SCARLET_SECRET_VALUE")
            && !localRead.includes("LOCAL_API_SECRET");
          document.body.style.background = safe ? "#00ff00" : "#ff0000";
        };
      </script></body></html>`);
      const { png } = await renderGraphicStill({ htmlFile: html, width: 64, height: 64, time: 0 });
      const out = path.join(dir, "isolated-probe.png");
      await fs.writeFile(out, png);
      const [r, g, b] = await pixel(out, 32, 32);
      expect(g).toBeGreaterThan(230);
      expect(Math.max(r, b)).toBeLessThan(25);
      expect(localServerHits).toBe(0);
    } finally {
      await new Promise<void>(resolve => localApi.close(() => resolve()));
    }
  });

  it("blocks private, loopback, Tailscale CGNAT, and file:// targets when publicOnly is enabled", async () => {
    await expect(capturePage({ url: `${base}/article`, width: 200, height: 100, publicOnly: true })).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
    await expect(capturePage({ url: "file:///etc/hosts", width: 200, height: 100, publicOnly: true })).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
    expect(isPublicIp("127.0.0.1")).toBe(false);
    expect(isPublicIp("100.64.0.1")).toBe(false);
    expect(isPublicIp("169.254.169.254")).toBe(false);
    expect(isPublicIp("::1")).toBe(false);
    expect(isPublicIp("::ffff:127.0.0.1")).toBe(false);
    expect(isPublicIp("64:ff9b::127.0.0.1")).toBe(false);
    expect(isPublicIp("2002:7f00:1::1")).toBe(false);
    expect(isPublicIp("93.184.216.34")).toBe(true);
    expect(isPublicIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);

    const proxy = await startPublicWebProxy();
    try {
      for (const blockedUrl of [`${base}/article`, "http://100.64.0.1:43872/hello", "http://169.254.169.254/latest/meta-data/"]) {
        const status = await new Promise<number>((resolve, reject) => {
          const req = http.request({ host: "127.0.0.1", port: proxy.port, method: "GET", path: blockedUrl }, res => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          req.on("error", reject);
          req.end();
        });
        expect(status, blockedUrl).toBe(403);
      }
    } finally {
      await proxy.close();
    }
  });
});
