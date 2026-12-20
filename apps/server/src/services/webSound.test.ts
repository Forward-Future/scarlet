import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { PublicFetch } from "./publicWeb.js";
import { readSoundPage, soundType } from "./webSound.js";

const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(61)]);
const PAGE = `<html><head><title>Swoosh &amp; whoosh</title><meta property="og:audio" content="https://cdn.sounds.example/previews/60/60026-hq.mp3"></head>
<body><a href="/people/q/sounds/60026/download/swoosh.flac">Download</a><a href="/people/q/sounds/60026/">Again</a>
<a rel="license" href="http://creativecommons.org/publicdomain/zero/1.0/">Creative Commons 0</a>
<p>This work is offered under the <b>Creative Commons 0</b> License.</p><script>const license = "in a script"</script></body></html>`;

describe("what a public page offers", () => {
  it("lists the sound files it links to, the ones it plays first, and what it says of their license", () => {
    expect(readSoundPage(PAGE, "https://sounds.example/people/q/sounds/60026/")).toEqual({
      page: "https://sounds.example/people/q/sounds/60026/", title: "Swoosh & whoosh",
      files: ["https://cdn.sounds.example/previews/60/60026-hq.mp3", "https://sounds.example/people/q/sounds/60026/download/swoosh.flac"],
      licenses: ["http://creativecommons.org/publicdomain/zero/1.0/"],
      licenseText: [expect.stringContaining("Creative Commons 0 License.")],
    });
  });

  it("reads a sound library's JSON, leaves out the page itself, and says how many more there are", () => {
    const results = Array.from({ length: 34 }, (_, i) => ({ url: `https:\\/\\/cdn.sounds.example\\/${i}.ogg?x=1&y=2`, license: "by" }));
    const read = readSoundPage(JSON.stringify({ results }).replace(/\\\\/g, "\\"), "https://api.sounds.example/v1/calm.ogg");
    expect([read.files.length, read.more, read.files[0]]).toEqual([30, 4, "https://cdn.sounds.example/0.ogg?x=1&y=2"]);
    expect(readSoundPage('<a href="/wiki/calm.ogg">', "https://wiki.example/wiki/calm.ogg").files).toEqual([]);
  });
});

it("knows a sound by its first bytes, whatever the server calls it", () => {
  const type = (bytes: string | number[], contentType = "") => soundType(typeof bytes === "string" ? Buffer.from(bytes, "latin1") : Buffer.from(bytes), contentType)?.ext;
  expect([type("ID3\x04"), type([0xff, 0xfb, 0x90, 0]), type("RIFF\0\0\0\0WAVE"), type("fLaC"), type("OggS\0\x01vorbis"), type("FORM\0\0\0\0AIFF"),
    type("\0\0\0\x20ftypM4A "), type([0xff, 0xf1, 0x50])]).toEqual([".mp3", ".mp3", ".wav", ".flac", ".ogg", ".aiff", ".m4a", ".aac"]);
  // A video, a page, UTF-16 text and nothing at all are no sound.
  expect([type("\0\0\0\x20ftypisom", "video/mp4"), type("OggS\0\x80theora"), type("<html>", "audio/mpeg"), type([0xff, 0xfe, 0x3c, 0]), type("")]).toEqual(Array(5).fill(undefined));
});

describe("getting a sound from the web", () => {
  let directory: string;
  let built: ReturnType<typeof createApp>;
  let projectId: string;
  const fetchPublic: PublicFetch = async (url) => ({
    url, status: url.includes("gone") ? 404 : 200, contentType: url.endsWith(".mp3") ? "application/octet-stream" : url.endsWith(".zip") ? "application/zip" : "text/html",
    body: url.endsWith(".mp3") ? MP3 : Buffer.from(PAGE),
  });
  const get = async (app: typeof built, id: string, url: string) => {
    const res = await app.app.request(`/api/projects/${id}/web-sounds`, { method: "POST", body: JSON.stringify({ url }),
      headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" } });
    return { status: res.status, body: await res.json() as Record<string, unknown> & { error?: { code: string } } };
  };
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "scarlet-web-sound-"));
    built = createApp({ dataDir: join(directory, "data"), skillsSeedDir: join(directory, "none"), log: () => {}, webSearch: { fetchPublic } });
    projectId = built.ctx.repos.projects.insert(createProject("Sounds")).id;
  });
  afterAll(async () => { await built.ctx.close(); await rm(directory, { recursive: true, force: true }); });

  it("returns a sound file, or what a page links to", async () => {
    expect((await get(built, projectId, "https://cdn.sounds.example/a.mp3")).body).toEqual({
      url: "https://cdn.sounds.example/a.mp3", mimeType: "audio/mpeg", ext: ".mp3", size: MP3.length, data: MP3.toString("base64") });
    expect((await get(built, projectId, "https://sounds.example/60026/")).body).toMatchObject({ page: "https://sounds.example/60026/", files: { length: 2 } });
  });

  it("says what is wrong with an address that is neither", async () => {
    expect(await get(built, projectId, "https://sounds.example/pack.zip")).toMatchObject({ status: 400, body: { error: { code: "not_a_sound" } } });
    expect(await get(built, projectId, "https://sounds.example/gone")).toMatchObject({ status: 502, body: { error: { code: "sound_download_failed" } } });
  });

  it("reaches no address on this computer or its network", async () => {
    const strict = createApp({ dataDir: join(directory, "strict"), skillsSeedDir: join(directory, "none"), log: () => {} });
    try {
      const { id } = strict.ctx.repos.projects.insert(createProject("Strict"));
      for (const url of ["file:///etc/passwd", "http://localhost:4317/a.mp3", "http://127.0.0.1/a.mp3", "http://192.168.1.5/a.mp3", "http://nas.local/a.mp3"]) {
        expect(await get(strict, id, url), url).toMatchObject({ status: 400, body: { error: { code: "bad_url" } } });
      }
    } finally { await strict.ctx.close(); }
  });
});
