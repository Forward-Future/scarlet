import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFfmpeg, resolveFfprobe } from "@scarlet/render";
import { createProject, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { DOWNLOADERS } from "./videoDownloader.js";
import { aboutWebVideo, captionLines, captionTrack, partTimeoutMs, saveWebVideoPart, searchWebVideos, webVideoCaptions, youtubeVideoOf } from "./webVideo.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

/**
 * A stand-in for yt-dlp that answers as it does: the page's reading for `-J`, a caption file for `--skip-download`, and
 * for a part a test picture of the length asked, drawn by ffmpeg. Every call's arguments go to calls.jsonl.
 */
const STAND_IN = `#!/usr/bin/env node
const { appendFileSync, chmodSync, existsSync, writeFileSync, readFileSync } = require("node:fs");
const { dirname } = require("node:path");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
const after = name => args[args.indexOf(name) + 1];
const url = args.at(-1);
if (args.includes("--flat-playlist") && args.includes("-J")) {
  if (url.includes("badsearch")) { console.log("{}"); process.exit(0); }
  if (url.includes("failsearch")) { console.error("ERROR: search temporarily unavailable"); process.exit(1); }
  if (url.includes("hung")) return setInterval(() => {}, 1000);
  console.log(JSON.stringify({
    _type: "playlist",
    entries: [
      { id: "LiveStream1", url: "https://www.youtube.com/watch?v=LiveStream1", title: "Live match stream", channel: "Live", live_status: "is_live", duration: 0 },
      { id: "JNrXgpSEEIE", url: "https://www.youtube.com/watch?v=JNrXgpSEEIE", title: "Move 37 match footage", channel: "Archive", duration: 152, view_count: 279110, upload_date: "20240115",
        thumbnails: [{ url: "https://i.ytimg.com/vi/JNrXgpSEEIE/hq720.jpg", width: 360, height: 202 }, { url: "https://i.ytimg.com/vi/JNrXgpSEEIE/max.jpg", width: 1280, height: 720 }] },
      { id: "AbCdEfGhIjK", title: "Bare id result", uploader: "Math Channel", duration: 420, thumbnails: [{ url: "https://i.ytimg.com/vi/AbCdEfGhIjK/hqdefault.jpg", width: 480, height: 270 }] },
      { id: "PrivateHost", url: "http://127.0.0.1:4317/local", title: "Should be skipped", duration: 30 },
    ],
  }));
} else if (args.includes("-J")) {
  if (url.includes("gone")) { console.error("ERROR: [youtube] gone: Video unavailable. This video is private"); process.exit(1); }
  if (url.includes("pyi-full")) { console.error("[PYI-22852:ERROR] Failed to extract entry: Cryptodome\\\\Cipher\\\\_raw_aes.pyd"); process.exit(1); }
  if (url.includes("enospc")) { console.error("ERROR: unable to write data: [Errno 28] No space left on device"); process.exit(1); }
  if (url.includes("hung-page")) return setInterval(() => {}, 1000);
  // Read again once its addresses stopped working, the page takes a moment.
  if (url.includes("expired") && readFileSync(process.env.CALLS, "utf8").split('"-J"').length > 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  if (url.includes("SameVideo01")) { console.log(JSON.stringify({ title: "Shared", webpage_url: "https://www.youtube.com/watch?v=SameVideo01", duration: 90 })); process.exit(0); }
  if (url.includes("list")) { console.log(JSON.stringify({ _type: "playlist", entries: [] })); process.exit(0); }
  if (url.includes("inside-sub")) { console.log(JSON.stringify({ title: "Inside sub", webpage_url: url, formats: [{ url: "https://example.com/video.mp4" }], subtitles: { en: [{ url: "http://127.0.0.1:4317/sub.vtt" }] } })); process.exit(0); }
  if (url.includes("inside")) { console.log(JSON.stringify({ title: "Inside", webpage_url: url, formats: [{ url: "http://192.168.1.20/video.mp4" }] })); process.exit(0); }
  console.log(JSON.stringify({ title: "Agents at work", channel: "The Ledger", duration: url.includes("long") ? 7200 : 90, upload_date: "20261102", license: "Creative Commons Attribution license (reuse allowed)",
    webpage_url: url.includes("slow") || url.includes("missing-track") ? url : "https://example.com/watch?v=agents", width: 1920, height: 1080, language: "en", is_live: url.includes("live"),
    chapters: [{ start_time: 0, end_time: 30, title: "Intro" }, { start_time: 30, end_time: 90, title: "The demo" }], description: "A demo of agents.",
    subtitles: url.includes("silent") ? {} : { en: [{ ext: "json3", url: "https://example.com/captions" }] }, formats: [{ url: "https://example.com/video.mp4" }] }));
} else if (args.includes("--skip-download")) {
  const info = JSON.parse(readFileSync(after("--load-info-json"), "utf8"));
  if (info.webpage_url.includes("missing-track")) process.exit(0);
  if (info.webpage_url.includes("slow-hung")) return setInterval(() => {}, 1000);
  if (info.webpage_url.includes("slow")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  writeFileSync(after("-o") + ".en.json3", JSON.stringify({ events: [{ tStartMs: 1200, segs: [{ utf8: "Here is the agent" }] }, { tStartMs: 1300, segs: [{ utf8: "\\n" }] },
    ...Array.from({ length: 2000 }, (_, i) => ({ tStartMs: 5000 + i * 1000, segs: [{ utf8: "running a task, line " + i }] }))] }));
} else if (args.includes("--download-sections")) {
  const [, from, to] = /^\\*([\\d.]+)-([\\d.]+)$/.exec(after("--download-sections"));
  if (from === "75") {
    execFileSync(process.env.FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "anullsrc", "-t", "1", after("-o").replace("%(ext)s", "wav")]);
    process.exit(0);
  }
  if (from === "70") {
    const info = JSON.parse(readFileSync(after("--load-info-json"), "utf8"));
    const prior = readFileSync(process.env.CALLS, "utf8").trim().split("\\n").filter(l => l.includes("\\"*70-")).length;
    if (prior === 1) {
      console.error("[https @ 0x1] HTTP error 403 Forbidden\\nError opening input files: Server returned 403 Forbidden (access denied)\\nERROR: ffmpeg exited with code 8");
      process.exit(1);
    }
    execFileSync(process.env.FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10", "-t", String(to - from), "-pix_fmt", "yuv420p",
      after("-o").replace("%(ext)s", "mp4")]);
    process.exit(0);
  }
  if (from === "71") {
    console.error("Error opening input files: Server returned 403 Forbidden (access denied)\\nERROR: ffmpeg exited with code 8");
    process.exit(1);
  }
  if (from === "72") {
    setInterval(() => {}, 1000);
    return;
  }
  if (from === "73" || from === "74") {
    const called = () => readFileSync(process.env.CALLS, "utf8").trim().split("\\n");
    if (called().filter(l => l.includes('"*' + from + "-")).length === 1) {
      // The second part's addresses fail while the page is being read again for the first.
      while (from === "74" && called().filter(l => l.includes('"-J"')).length < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      console.error("ERROR: ffmpeg exited with code 8");
      process.exit(1);
    }
    if (!existsSync(after("--load-info-json"))) { console.error("ERROR: the page's reading is gone"); process.exit(1); }
  }
  if (from === "80") {
    writeFileSync(after("-o").replace("%(ext)s", "mp4.part"), "");
    for (const file of [after("-o"), after("--load-info-json")]) chmodSync(dirname(file), 0o555);
    console.error("ERROR: unable to download video data: HTTP Error 403: Forbidden"); process.exit(1);
  }
  // One part is HD, all of one colour, and doesn't name the standard its colour is kept in.
  const picture = from === "60" ? ["color=c=0x45CC2B:size=1280x720:rate=10,format=gbrp,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=unknown:colorspace=unknown"]
    : ["testsrc=size=320x180:rate=10"];
  execFileSync(process.env.FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", ...picture, "-t", String(to - from), "-pix_fmt", "yuv420p",
    after("-o").replace("%(ext)s", "mp4")]);
}
`;

/**
 * yt-dlp as it comes packed: the file that is started unpacks the program into the temp folder, runs it, passes on the
 * signals it can catch and takes the folder away once the program ends. This one never finishes: the program works on,
 * deaf to interrupts where HOLDS is "interrupted", or the file is still unpacking it where HOLDS is "unpacking".
 */
const PACKED = `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const holds = () => { setInterval(() => {}, 1000); writeFileSync(process.env.CALLS, process.pid + "\\n"); };
if (process.env.UNPACKED) {
  if (process.env.HOLDS === "interrupted") process.on("SIGINT", () => {});
  holds();
} else {
  const folder = mkdtempSync(join(tmpdir(), "_MEI"));
  if (process.env.HOLDS === "unpacking") return holds();
  const program = spawn(process.execPath, [__filename], { stdio: "inherit", env: { ...process.env, UNPACKED: folder } });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => program.kill(signal));
  program.on("exit", () => { rmSync(folder, { recursive: true, force: true }); process.exit(1); });
}
`;

const auth = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
const api = (method: string, path: string, body?: unknown) =>
  workspace.app.request("/api" + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { ...auth(), ...(body !== undefined && { "Content-Type": "application/json" }) } });
const calls = () => existsSync(join(directory, "calls.jsonl"))
  ? readFileSync(join(directory, "calls.jsonl"), "utf8").trim().split("\n").map((line: string) => JSON.parse(line) as string[]) : [];

const TINY_THUMB_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08,
  0x00, 0x05, 0x00, 0x04, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9,
]);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-web-video-test-"));
  const standIn = join(directory, "yt-dlp-stand-in");
  writeFileSync(standIn, STAND_IN);
  chmodSync(standIn, 0o755);
  workspace = createApp({ dataDir: join(directory, "data"), skillsSeedDir: join(directory, "empty-seed"),
    env: process.env.SCARLET_TEST_WEB_VIDEO ? {} : { YT_DLP_PATH: standIn, CALLS: join(directory, "calls.jsonl"), FFMPEG: resolveFfmpeg() },
    webSearch: process.env.SCARLET_TEST_WEB_VIDEO ? undefined : { fetchPublic: async (url) => ({ url, status: 200, contentType: "image/jpeg", body: TINY_THUMB_JPEG }) },
    log: () => {} });
  project = workspace.ctx.repos.projects.insert(createProject("B-roll", { width: 320, height: 180, fps: 10, aspect: "custom" }));
});
afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("captions", () => {
  it("reads YouTube's JSON and WebVTT into lines with the second each starts on", () => {
    expect(captionLines("captions.en.json3", JSON.stringify({ events: [{ tStartMs: 1200, segs: [{ utf8: "All right, so here we are,\nin front of the " }, { utf8: "elephants" }] },
      { tStartMs: 3000, segs: [{ utf8: "\n" }] }, { tStartMs: 5318, segs: [{ utf8: "they have really long trunks" }] }, {}] })))
      .toEqual([{ start: 1.2, text: "All right, so here we are, in front of the elephants" }, { start: 5.3, text: "they have really long trunks" }]);
    expect(captionLines("captions.en.vtt", "WEBVTT\nKind: captions\n\n1\n00:00:01.200 --> 00:00:03.000 align:start\nHere is <c>the</c> agent &amp; its task\n\n00:00:03.000 --> 00:00:05.000\nHere is the agent & its task\n\n01:02:03,500 --> 01:02:05.000\nan hour in\n"))
      .toEqual([{ start: 1.2, text: "Here is the agent & its task" }, { start: 3723.5, text: "an hour in" }]);
  });

  it("takes the uploader's captions in the video's language before the site's automatic ones", () => {
    expect(captionTrack({ language: "de", subtitles: { en: [], "de-DE": [], live_chat: [] }, automatic_captions: { de: [] } })).toEqual({ language: "de-DE", automatic: false });
    expect(captionTrack({ language: "de", subtitles: {}, automatic_captions: { fr: [], "de-orig": [], de: [] } })).toEqual({ language: "de-orig", automatic: true });
    expect(captionTrack({ subtitles: { ja: [] }, automatic_captions: { fr: [], en: [] } })).toEqual({ language: "en", automatic: true });
    expect(captionTrack({ subtitles: { ja: [] }, automatic_captions: { fr: [] } })).toEqual({ language: "ja", automatic: false });
    expect(captionTrack({ subtitles: { live_chat: [] }, automatic_captions: { fr: [] } })).toBeUndefined();
    expect(captionTrack({ subtitles: { "--exec": [], "-en": [], "../escape": [], "en.*": [] }, automatic_captions: {} })).toBeUndefined();
  });
});

describe("the downloader", () => {
  it("is pinned by size and checksum for every machine Scarlet runs on", () => {
    expect(Object.keys(DOWNLOADERS).sort()).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
    for (const pinned of Object.values(DOWNLOADERS)) {
      expect(pinned.url).toMatch(/^https:\/\/github\.com\/yt-dlp\/yt-dlp\/releases\/download\/\d{4}\.\d{2}\.\d{2}\/yt-dlp/);
      expect([pinned.sha256.length, pinned.size > 1e7]).toEqual([64, true]);
    }
  });
});

describe("videos from the web", () => {
  it("reads only public addresses, never a file or the machine's own network", async () => {
    for (const url of ["file:///etc/passwd", "http://localhost:4317/video", "http://127.0.0.1:9", "http://192.168.1.20/clip.mp4", "ytsearch5:agents", "not a url", "http://nas.local/a.mp4"]) {
      const res = await api("POST", `/projects/${project.id}/web-videos`, { url, from: 0, to: 5 });
      expect([res.status, (await res.json() as { error: { code: string } }).error.code], url).toEqual([400, "bad_url"]);
    }
    expect(calls()).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("says what a video is and what is said in it, and downloads nothing", async () => {
    const res = await api("POST", `/projects/${project.id}/web-videos`, { url: "https://example.com/watch?v=agents" });
    expect(res.status).toBe(200);
    const { video, captions } = await res.json() as { video: Record<string, unknown>; captions: { language: string; automatic: boolean; text: string; next?: number } };
    expect(video).toEqual({ url: "https://example.com/watch?v=agents", title: "Agents at work", channel: "The Ledger", duration: 90, uploaded: "2026-11-02",
      license: "Creative Commons Attribution license (reuse allowed)", width: 1920, height: 1080,
      chapters: [{ start: 0, end: 30, title: "Intro" }, { start: 30, end: 90, title: "The demo" }], description: "A demo of agents." });
    expect([captions.language, captions.automatic, captions.text.split("\n").slice(0, 2), captions.text.length <= 20_000])
      .toEqual(["en", false, ["1.2 Here is the agent", "5 running a task, line 0"], true]);
    // The rest is read from where this call stopped, with no second reading of the page or the captions.
    const more = await (await api("POST", `/projects/${project.id}/web-videos`, { url: "https://example.com/watch?v=agents", captionsFrom: captions.next })).json() as { captions: { text: string; next?: number } };
    expect(more.captions.text.startsWith(`${captions.next} running a task, line ${captions.next! - 5}`)).toBe(true);
    expect(calls().map(args => args.includes("-J") ? "read" : args.includes("--skip-download") ? "captions" : "part")).toEqual(["read", "captions"]);
    expect(calls()[0]).toEqual(expect.arrayContaining(["--ignore-config", "--no-playlist", "--proxy", expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), "--", "https://example.com/watch?v=agents"]));

    const silent = await (await api("POST", `/projects/${project.id}/web-videos`, { url: "https://example.com/watch?v=silent" })).json() as { video: { title: string }; captions?: unknown };
    expect([silent.video.title, silent.captions]).toEqual(["Agents at work", undefined]);
  });

  it("knows a YouTube video by any of its links, and no other link", () => {
    for (const link of ["https://youtu.be/SameVideo01?si=abc", "https://www.youtube.com/watch?v=SameVideo01&t=42s", "https://m.youtube.com/watch?v=SameVideo01",
      "https://youtube.com/shorts/SameVideo01", "https://www.youtube.com/embed/SameVideo01/"]) expect(youtubeVideoOf(link), link).toBe("SameVideo01");
    for (const link of ["https://www.youtube.com/clip/SameVideo01", "https://example.com/watch?v=SameVideo01", "https://notyoutube.com/watch?v=SameVideo01",
      "https://www.youtube.com/watch?v=short", "not a link"]) expect(youtubeVideoOf(link), link).toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("finds a shared link's reading under the video's own address, and forgets both together", async () => {
    const signal = new AbortController().signal, shared = "https://youtu.be/SameVideo01?si=abc";
    const reads = () => calls().filter(args => args.includes("-J")).map(args => args.at(-1));
    const { url } = await aboutWebVideo(workspace.ctx, shared, signal);
    expect(url).toBe("https://www.youtube.com/watch?v=SameVideo01");
    await aboutWebVideo(workspace.ctx, url, signal);
    expect(reads()).toEqual([shared]);
    await saveWebVideoPart(workspace.ctx, project.id, url, { from: 70, to: 72, height: 360 }, signal);
    expect(reads()).toEqual([shared, url]);
    await aboutWebVideo(workspace.ctx, shared, signal);
    expect(reads()).toEqual([shared, url, shared]);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("distinguishes failed web video results from missing captions and empty searches", async () => {
    const route = `/projects/${project.id}/web-videos`;
    const url = "https://example.com/watch?v=missing-track";
    for (let i = 0; i < 2; i++) {
      const read = await api("POST", route, { url });
      expect(await read.json()).toMatchObject({ captions: { warning: expect.stringContaining("no readable lines") } });
    }
    expect(calls().filter(args => args.includes("--skip-download"))).toHaveLength(2);
    const audio = await api("POST", route, { url, from: 75, to: 76 });
    expect(audio.status).toBe(502);
    expect(await audio.json()).toMatchObject({ error: { message: expect.stringContaining("no readable video track") } });
    expect((await api("POST", route + "/search", { query: "badsearch" })).status).toBe(502);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("saves one part, cut on the seconds asked, and hands it over once", async () => {
    const waiting = () => readdirSync(tmpdir()).filter(name => name.startsWith("scarlet-web-video-part-")).length;
    const before = waiting();
    const res = await api("POST", `/projects/${project.id}/web-videos`, { url: "https://example.com/watch?v=agents", from: 30.5, to: 33 });
    expect(res.status).toBe(201);
    expect(waiting()).toBe(before + 1);
    const { video, part } = await res.json() as { video: { title: string }; part: { id: string; from: number; to: number; duration: number; width: number; height: number; size: number; poster?: string } };
    expect([video.title, part.from, part.to, part.duration, part.width, part.height]).toEqual(["Agents at work", 30.5, 33, 2.5, 320, 180]);
    expect(Buffer.from(part.poster!, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    const cut = calls().find(args => args.includes("--download-sections"))!;
    expect(cut).toEqual(expect.arrayContaining(["--socket-timeout", "15", "--downloader-args", "ffmpeg_i:-rw_timeout 20000000 -reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 5", "--download-sections", "*30.5-33", "--force-keyframes-at-cuts", "--merge-output-format", "mp4", "-S", "res:1080,vcodec:h264,acodec:aac"]));

    expect((await api("GET", `/projects/${workspace.ctx.repos.projects.insert(createProject("Other")).id}/web-videos/${part.id}`)).status).toBe(404);
    const file = await api("GET", `/projects/${project.id}/web-videos/${part.id}`);
    expect([file.status, file.headers.get("Content-Type"), (await file.arrayBuffer()).byteLength]).toEqual([200, "application/octet-stream", part.size]);
    expect((await api("GET", `/projects/${project.id}/web-videos/${part.id}`)).status).toBe(404);
    expect(waiting()).toBe(before);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("shows an HD part in its own colours when its file names none", async () => {
    const { part } = await (await api("POST", `/projects/${project.id}/web-videos`, { url: "https://example.com/watch?v=agents", from: 60, to: 61 })).json() as { part: { poster: string } };
    const poster = join(directory, "poster.jpg");
    writeFileSync(poster, Buffer.from(part.poster, "base64"));
    const pixel = [...execFileSync(resolveFfmpeg(), ["-v", "error", "-i", poster, "-vf", "crop=16:16,scale=1:1:flags=area,format=rgb24", "-f", "rawvideo", "-"])];
    expect(Math.max(...[0x45, 0xcc, 0x2b].map((v, i) => Math.abs(v - pixel[i]!))), pixel.join()).toBeLessThanOrEqual(6);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("retries once with a fresh reading after ffmpeg code 8 / 403, reports the underlying cause, and times out stalled downloads", async () => {
    expect(partTimeoutMs(14)).toBe(60_000);
    expect(partTimeoutMs(40)).toBe(85_000);
    expect(partTimeoutMs(600)).toBe(150_000);

    // Transient ffmpeg exit code 8 (403) recovers on a fresh reading.
    const url = "https://example.com/watch?v=flaky";
    const ok = await saveWebVideoPart(workspace.ctx, project.id, url, { from: 70, to: 71, height: 720 }, new AbortController().signal);
    expect([ok.part.width, ok.part.height]).toEqual([320, 180]);
    expect(calls().filter(args => args.includes("-J"))).toHaveLength(2);
    expect(calls().filter(args => args.includes("*70-71"))).toHaveLength(2);

    // Persistent ffmpeg exit code 8 includes the underlying 403 reason instead of a bare code.
    const fail = await api("POST", `/projects/${project.id}/web-videos`, { url: "https://example.com/watch?v=forbidden", from: 71, to: 72 });
    expect(fail.status).toBe(502);
    expect((await fail.json() as { error: { message: string } }).error.message).toContain("ffmpeg exited with code 8 (Server returned 403 Forbidden (access denied))");

    // A stalled download is cancelled and returns 504 video_timeout.
    const before = readdirSync(tmpdir()).filter(name => name.startsWith("scarlet-web-video-part-")).length;
    await expect(saveWebVideoPart(workspace.ctx, project.id, "https://example.com/watch?v=stalled", { from: 72, to: 73, height: 720 }, new AbortController().signal, { timeoutMs: 250 }))
      .rejects.toMatchObject({ status: 504, code: "video_timeout" });
    expect(readdirSync(tmpdir()).filter(name => name.startsWith("scarlet-web-video-part-")).length).toBe(before);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("leaves a part the page it read again when another part of the same video fails on the page before it", async () => {
    const url = "https://example.com/watch?v=expired", signal = new AbortController().signal;
    await aboutWebVideo(workspace.ctx, url, signal);
    const saved = await Promise.allSettled([73, 74].map(from => saveWebVideoPart(workspace.ctx, project.id, url, { from, to: from + 1, height: 720 }, signal)));
    expect(saved.map(part => part.status === "rejected" ? String(part.reason) : part.value.part.from)).toEqual([73, 74]);
    // Both use the one new reading.
    expect(calls().filter(args => args.includes("-J"))).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("stops waiting for a page, captions or a search that never comes, and says so", async () => {
    const captioned = "https://example.com/watch?v=slow-hung";
    await aboutWebVideo(workspace.ctx, captioned, new AbortController().signal);
    const real = AbortSignal.timeout.bind(AbortSignal);
    const caller = real(6_000);
    const limits = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => real(ms / 100));
    try {
      const failed = (running: Promise<unknown>) => running.then(() => "answered", (error: Error & { status?: number; code?: string }) => [error.status, error.code, error.message]);
      const page = "https://example.com/watch?v=hung-page";
      expect(await Promise.all([
        failed(aboutWebVideo(workspace.ctx, page, caller)),
        failed(saveWebVideoPart(workspace.ctx, project.id, page, { from: 1, to: 2, height: 720 }, caller)),
        failed(webVideoCaptions(workspace.ctx, captioned, 0, caller)),
        failed(searchWebVideos(workspace.ctx, { query: "hung" }, caller)),
      ])).toEqual([
        [504, "video_timeout", "Couldn't read that video: it timed out after 120 s."],
        [504, "video_timeout", "Couldn't read that video: it timed out after 120 s."],
        [504, "video_timeout", "Couldn't read that video's captions: it timed out after 120 s."],
        [504, "video_timeout", "Couldn't search videos: it timed out after 120 s."],
      ]);
      // The two that wanted the same page waited for it once.
      expect(calls().filter(args => args.at(-1) === page)).toHaveLength(1);
    } finally {
      limits.mockRestore();
    }
  }, 20_000);

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("takes a caller that went away for a cancellation, not a fault", async () => {
    const lines = vi.spyOn(workspace.ctx, "log"), caller = new AbortController();
    const answer = workspace.app.request(`/api/projects/${project.id}/web-videos/search`, { method: "POST", signal: caller.signal,
      body: JSON.stringify({ query: "hung" }), headers: { ...auth(), "Content-Type": "application/json" } });
    await vi.waitFor(() => expect(calls()).toHaveLength(1), { timeout: 5_000 });
    caller.abort();
    expect((await answer).status).toBe(499);
    expect(lines.mock.calls.map(([line]) => line).filter(line => line.startsWith("[error]"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("says why a part failed, and carries on, when its folders can't be removed", async () => {
    const folders = () => readdirSync(tmpdir()).filter(name => name.startsWith("scarlet-web-video-"));
    const before = new Set(folders());
    const uncaught = vi.fn();
    process.on("unhandledRejection", uncaught);
    try {
      const res = await api("POST", `/projects/${project.id}/web-videos`, { url: "https://example.com/watch?v=agents", from: 80, to: 82 });
      expect([res.status, (await res.json() as { error: { message: string } }).error.message]).toEqual([502, "Couldn't download that part: unable to download video data: HTTP Error 403: Forbidden"]);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", uncaught);
      for (const name of folders().filter(name => !before.has(name))) {
        chmodSync(join(tmpdir(), name), 0o755);
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      }
    }
  });

  // A scanner or a sync client can hold a file as Scarlet removes it, which Windows refuses.
  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("hands a part over, and lets one nobody came for go, when its folder can't be removed", async () => {
    const waiting = () => readdirSync(tmpdir()).filter(name => name.startsWith("scarlet-web-video-part-"));
    const uncaught = vi.fn();
    const held: string[] = [];
    process.on("unhandledRejection", uncaught);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const save = async () => {
      const before = new Set(waiting());
      const { part } = await (await api("POST", `/projects/${project.id}/web-videos`, { url: "https://example.com/watch?v=agents", from: 1, to: 2 })).json() as { part: { id: string; size: number } };
      const folder = join(tmpdir(), waiting().find(name => !before.has(name))!);
      chmodSync(folder, 0o555);
      held.push(folder);
      return part;
    };
    try {
      const [read, left] = [await save(), await save()];
      const file = await api("GET", `/projects/${project.id}/web-videos/${read.id}`);
      expect([file.status, (await file.arrayBuffer()).byteLength]).toEqual([200, read.size]);
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      vi.useRealTimers();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect((await api("GET", `/projects/${project.id}/web-videos/${left.id}`)).status).toBe(404);
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", uncaught);
      for (const folder of held) { chmodSync(folder, 0o755); rmSync(folder, { recursive: true, force: true }); }
    }
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("refuses what it can't use and says why in the site's words", async () => {
    const said = async (body: Record<string, unknown>) => {
      const res = await api("POST", `/projects/${project.id}/web-videos`, body);
      const { error } = await res.json() as { error: { code: string; message: string } };
      return [res.status, error.code, error.message];
    };
    expect(await said({ url: "https://example.com/watch?v=gone" })).toEqual([502, "video_failed", "Couldn't read that video: Video unavailable. This video is private"]);
    expect((await said({ url: "https://example.com/watch?v=enospc" })).slice(0, 2)).toEqual([507, "insufficient_space"]);
    expect(await said({ url: "https://example.com/list" })).toEqual([400, "bad_url", "That address is a list of videos. Give the address of one video."]);
    expect(await said({ url: "https://example.com/live" })).toEqual([400, "bad_url", "That video is live. Only a finished video can be used."]);
    expect((await said({ url: "https://example.com/inside" })).slice(0, 2)).toEqual([400, "bad_url"]);
    expect((await said({ url: "https://example.com/inside-sub" })).slice(0, 2)).toEqual([400, "bad_url"]);
    expect(await said({ url: "https://example.com/watch?v=agents", from: 100, to: 120 })).toEqual([400, "bad_range", "That part is past the video's end: it is 90 seconds long."]);
    expect(await said({ url: "https://example.com/watch?v=agents", from: 10 })).toEqual([400, "bad_range", "Give both `from` and `to`, in seconds of the video."]);
    expect(await said({ url: "https://example.com/watch?v=long", from: 0, to: 700 })).toEqual([400, "bad_range", "One call saves up to 10 minutes. Ask for a shorter part, or for the parts one at a time."]);
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("reports HTTP 507 insufficient_space when the temp drive is too full to read a web video", async () => {
    const lowDiskDir = mkdtempSync(join(tmpdir(), "scarlet-web-video-lowdisk-"));
    const standIn = join(directory, "yt-dlp-stand-in");
    const lowDisk = createApp({
      dataDir: join(lowDiskDir, "data"),
      skillsSeedDir: join(lowDiskDir, "empty-seed"),
      env: { YT_DLP_PATH: standIn, CALLS: join(directory, "calls.jsonl"), FFMPEG: resolveFfmpeg(), SCARLET_MIN_FREE_BYTES: "9999999999999999" },
      log: () => {},
    });
    try {
      const p = lowDisk.ctx.repos.projects.insert(createProject("LowDisk"));
      const res = await lowDisk.app.request(`/api/projects/${p.id}/web-videos`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken(lowDisk.ctx)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/watch?v=pyi-full" }),
      });
      expect(res.status).toBe(507);
      expect(await res.json()).toMatchObject({ error: { code: "insufficient_space" } });
    } finally {
      await lowDisk.ctx.close();
      rmSync(lowDiskDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("reads the captions for one caller when another who asked at the same time gives up", async () => {
    const url = "https://example.com/watch?v=slow";
    await aboutWebVideo(workspace.ctx, url, new AbortController().signal);
    const quitter = new AbortController();
    const first = webVideoCaptions(workspace.ctx, url, 0, quitter.signal);
    first.catch(() => {});
    // The first caller's read of the captions is under way, and the second joins it.
    await vi.waitFor(() => expect(calls().some(args => args.includes("--skip-download"))).toBe(true), { timeout: 5000 });
    const second = webVideoCaptions(workspace.ctx, url, 0, new AbortController().signal);
    await new Promise(resolve => setTimeout(resolve, 50));
    quitter.abort();
    await expect(first).rejects.toThrow();
    expect((await second)?.text.split("\n")[0]).toBe("1.2 Here is the agent");
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO).each([
    ["while it works", ""], ["when an interrupt doesn't end it", "interrupted"], ["while it is still unpacking", "unpacking"],
  ])("ends yt-dlp and what it started %s, and leaves nothing on the disk", async (_when, HOLDS) => {
    const packed = join(directory, "yt-dlp-packed"), temp = join(directory, "temp"), running = join(directory, "running");
    writeFileSync(packed, PACKED);
    chmodSync(packed, 0o755);
    mkdirSync(temp);
    vi.stubEnv("TMPDIR", temp);
    Object.assign(workspace.ctx.options.env!, { YT_DLP_PATH: packed, CALLS: running, HOLDS });
    const stop = new AbortController();
    const search = searchWebVideos(workspace.ctx, { query: "harbour at dawn" }, stop.signal).then(() => "answered", () => "stopped");
    await vi.waitFor(() => expect(readFileSync(running, "utf8")).toMatch(/\n$/), { timeout: 20_000 });
    const pid = Number(readFileSync(running, "utf8"));
    const runs = () => { try { return process.kill(pid, 0); } catch { return false; } };
    try {
      stop.abort();
      const call = await Promise.race([search, new Promise(resolve => setTimeout(resolve, 10_000, "still waiting"))]);
      expect({ call, runs: runs(), left: readdirSync(temp) }).toEqual({ call: "stopped", runs: false, left: [] });
    } finally {
      vi.unstubAllEnvs();
      if (runs()) process.kill(pid, "SIGKILL");
      await search;
    }
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("reads several videos at once when ffmpeg goes by another name", async () => {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    symlinkSync(resolveFfmpeg(), join(bin, "ffmpeg-test"));
    symlinkSync(resolveFfprobe(), join(bin, "ffprobe-test"));
    const before = { SCARLET_FFMPEG: process.env.SCARLET_FFMPEG, SCARLET_FFPROBE: process.env.SCARLET_FFPROBE };
    process.env.SCARLET_FFMPEG = join(bin, "ffmpeg-test");
    process.env.SCARLET_FFPROBE = join(bin, "ffprobe-test");
    try {
      const read = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
        aboutWebVideo(workspace.ctx, `https://example.com/watch?v=agents${i}`, new AbortController().signal)));
      expect(read.map(r => r.status === "rejected" ? String(r.reason) : r.status)).toEqual(Array(6).fill("fulfilled"));
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it.skipIf(process.platform === "win32" || !!process.env.SCARLET_TEST_WEB_VIDEO)("searches public videos with flat-playlist, filters live/private entries, and returns preview thumbnails", async () => {
    const res = await api("POST", `/projects/${project.id}/web-videos/search`, { query: "Move 37", limit: 4 });
    expect(res.status).toBe(200);
    const body = await res.json() as { query: string; results: Array<Record<string, unknown>> };
    expect(body.query).toBe("Move 37");
    expect(body.results).toEqual([
      {
        index: 1,
        url: "https://www.youtube.com/watch?v=JNrXgpSEEIE",
        title: "Move 37 match footage",
        channel: "Archive",
        duration: 152,
        views: 279110,
        uploaded: "2024-01-15",
        thumbnailUrl: "https://i.ytimg.com/vi/JNrXgpSEEIE/hq720.jpg",
        thumbnail: { mimeType: "image/jpeg", data: TINY_THUMB_JPEG.toString("base64") },
      },
      {
        index: 2,
        url: "https://www.youtube.com/watch?v=AbCdEfGhIjK",
        title: "Bare id result",
        channel: "Math Channel",
        duration: 420,
        thumbnailUrl: "https://i.ytimg.com/vi/AbCdEfGhIjK/hqdefault.jpg",
        thumbnail: { mimeType: "image/jpeg", data: TINY_THUMB_JPEG.toString("base64") },
      },
    ]);
    const searchCall = calls().find(args => args.includes("--flat-playlist"))!;
    expect(searchCall).toEqual(expect.arrayContaining(["--ignore-config", "--flat-playlist", "-J", "--", "ytsearch7:Move 37"]));
    expect(searchCall).not.toContain("--no-playlist");

    const noThumb = await api("POST", `/projects/${project.id}/web-videos/search`, { query: "Move 37", limit: 1, thumbnails: false });
    expect(noThumb.status).toBe(200);
    const noThumbBody = await noThumb.json() as { results: Array<Record<string, unknown>> };
    expect(noThumbBody.results).toHaveLength(1);
    expect(noThumbBody.results[0]!.thumbnail).toBeUndefined();

    const failed = await api("POST", `/projects/${project.id}/web-videos/search`, { query: "failsearch" });
    expect(failed.status).toBe(502);
  });

  it.skipIf(!process.env.SCARLET_TEST_WEB_VIDEO)("takes ten seconds of a real video with the real downloader", async () => {
    const url = "https://www.youtube.com/watch?v=aqz-KE-bpKQ";
    const about = await (await api("POST", `/projects/${project.id}/web-videos`, { url })).json() as { video: { title: string; duration: number } };
    expect([about.video.title.startsWith("Big Buck Bunny"), about.video.duration]).toEqual([true, 635]);
    const res = await api("POST", `/projects/${project.id}/web-videos`, { url, from: 60, to: 70, height: 720 });
    const { part } = await res.json() as { part: { id: string; duration: number; height: number; size: number } };
    expect([res.status, part.duration, part.height]).toEqual([201, 10, 720]);
    expect((await (await api("GET", `/projects/${project.id}/web-videos/${part.id}`)).arrayBuffer()).byteLength).toBe(part.size);
  }, 300_000);
});
