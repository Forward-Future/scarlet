import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ScarletClient, type TranscriptSegment } from "@scarlet/shared";
import { fileInDirectory, heardAudioKey } from "@scarlet/render";
import { createProject } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { createTask, cancelTask } from "./tasks.js";
import { sharedDialogueDetector, wordsFromPages } from "./dialogueDetections.js";
import { accessToken } from "../auth.js";
import { ElevenLabsProvider } from "../transcribe/elevenlabs.js";
import { WhisperCppProvider } from "../transcribe/whispercpp.js";
import { UhmDetector } from "../transcribe/uhm.js";
import { EmissionFile } from "../transcribe/emissions.js";
import { alignerHeard, CLASSES, CTC_LETTERS, SAMPLE_RATE, SEPARATOR } from "../transcribe/ctcAlign.js";
import { emissionStore } from "./recordingAudio.js";
import { bundledWhisperModel } from "../transcribe/localModel.js";
import * as ffmpeg from "../render/ffmpeg.js";
import * as sources from "./transcriptSources.js";

/** What the speech detector hears on every page. */
const voice = vi.hoisted(() => ({ spans: [{ start: 4, end: 5 }] }));
vi.mock("@scarlet/render", async original => ({
  ...await original<typeof import("@scarlet/render")>(),
  speechActivityOf: async () => voice.spans,
}));
// Word alignment downloads a model and runs a worker; these tests cover scan scheduling, not timing.
// "loop" stands for a word the aligner can't find in the audio.
vi.mock("../transcribe/wordAlign.js", async original => ({ ...await original<typeof import("../transcribe/wordAlign.js")>(), alignWords: async (_ctx: unknown, _wav: string, segments: TranscriptSegment[]) => {
  for (const word of segments.flatMap(s => s.words)) if (word.text !== "unmeasured") alignerHeard.set(word, word.text !== "loop");
  return segments;
} }));
vi.mock("../render/ffmpeg.js", async original => ({
  ...await original<typeof import("../render/ffmpeg.js")>(),
  extractWav: async (_file: string, target: string) => {
    const emptyWav = Buffer.alloc(20);
    emptyWav.write("data", 12);
    await writeFile(target, emptyWav);
  },
}));

async function cloudScanFixture(env: NodeJS.ProcessEnv = { OPENAI_API_KEY: "test-key" }) {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-provider-"));
  const open = () => createApp({ dataDir: dir, skillsSeedDir: dir, env, log: () => {} });
  const app = open(), peer = open();
  const { ctx } = app;
  onTestFinished(async () => {
    await ctx.close();
    await peer.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  const project = ctx.repos.projects.insert(createProject("Provider selection"));
  ctx.paths.ensureProject(project.id);
  const media = ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", duration: 180 }, "ready");
  // An existing transcript keeps the scan's own Whisper calls countable.
  ctx.repos.transcripts.put({ id: "trs_mic", projectId: project.id, mediaId: media.id, segments: [] });
  await writeFile(join(ctx.paths.media(project.id), media.path), "original recording");
  ctx.repos.settings.update({ transcription: { provider: "openai", language: "en" } });
  const speaker = vi.spyOn(ctx.speakers, "turns").mockResolvedValue([{ start: 0, end: 180, speaker: 1 }]);
  vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
  const request = (route: string, from: number, taskId?: string, window?: { to: number; keptSide: { audioStream?: number } }) => app.app.request(`/api/projects/${project.id}/dialogue-${route}`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: media.id, from, to: from + 60, taskId, ...window }),
  });
  const client = new ScarletClient({ baseUrl: "https://dialogue.local", token: accessToken(ctx), fetch: (url, init) => app.app.request(url, init) });
  return { ctx, peer: peer.ctx, project, media, speaker, request, client };
}

it("reads the selected input's existing acoustic words with transcription off", async () => {
  const { ctx, project, media, speaker, client } = await cloudScanFixture({});
  ctx.repos.settings.update({ transcription: { provider: "none", language: "auto" } });
  const root = ctx.paths.media(project.id);
  await mkdir(join(root, "takes"));
  await rename(join(root, media.path), join(root, "takes", media.path));
  await symlink(join(root, "takes"), join(root, "linked"), "junction");
  ctx.repos.projects.putMedia(project.id, { ...media, path: join("linked", media.path) }, "ready");
  const imported = join(root, "linked", media.path), file = await realpath(imported);
  const request = { mediaId: media.id, from: 0, to: 3 };
  const words = (audioStream?: number) => client.dialogueAcousticWords(project.id, { ...request, audioStream });
  const kept = (audioStream?: number, from = 0, to = 3) => client.dialogueDetections(project.id, {
    ...request, from, to, keptSide: { audioStream, cachedOnly: true } });
  const decode = vi.spyOn(ffmpeg, "extractWav");
  const unavailable = { segments: [], acoustic: [], keptSideUnavailable: true };
  expect(await words()).toEqual([]);
  expect(await kept()).toEqual(unavailable);
  // The older engine used the path as imported. Seed its exact filename independently of the current writer.
  const info = await stat(imported);
  const legacy = createHash("sha256").update(JSON.stringify([3, [imported, info.size, info.mtimeMs, info.ctimeMs, 1]])).digest("hex");
  const legacyFile = join(ctx.paths.waveforms(project.id), `emissions-${legacy.slice(0, 32)}.bin`);
  const canonical = await emissionStore(ctx, project.id, file, { audioTrack: 1 });
  expect(legacyFile).not.toBe(canonical);
  const save = async (path: string, letter: string) => {
    const store = (await EmissionFile.open(path, 3 * SAMPLE_RATE))!;
    try {
      const rows = new Float32Array(store.frames * CLASSES);
      rows[CLASSES + 5 + CTC_LETTERS.indexOf(letter)] = 1;
      await store.write(0, rows);
    } finally { await store.close(); }
  };
  await save(await emissionStore(ctx, project.id, file), "A");
  await save(legacyFile, "B");
  expect(await words()).toEqual([[{ text: "a", start: .02, end: .04 }]]);
  expect(await words(1)).toEqual([[{ text: "b", start: .02, end: .04 }]]);
  // The first track is what a recording is heard on when none is chosen, read by its number: the same words.
  expect(await words(0)).toEqual([[{ text: "a", start: .02, end: .04 }]]);
  expect(await kept()).toMatchObject({ segments: [{ id: "kept", words: [{ text: "a", start: .02, end: .04 }] }] });
  expect(await kept(1)).toMatchObject({ segments: [{ id: "kept", words: [{ text: "b" }] }] });
  await expect(stat(canonical)).rejects.toMatchObject({ code: "ENOENT" });
  await save(canonical, "C");
  expect(await words(1)).toEqual([[{ text: "c", start: .02, end: .04 }]]);
  expect(await kept(1)).toMatchObject({ segments: [{ id: "kept", words: [{ text: "c" }] }] });
  expect(await kept(0)).toMatchObject({ segments: [{ id: "kept", words: [{ text: "a" }] }] });
  expect(await kept(undefined, 1, 2)).toEqual({ segments: [], acoustic: [] });
  await expect(kept(undefined, 1, 9.5)).rejects.toMatchObject({ status: 400 });
  await expect(client.dialogueDetections(project.id, { ...request, keptSide: { cachedOnly: true },
    taskId: "missing-edit" })).rejects.toMatchObject({ status: 404 });
  await expect(client.dialogueAcousticWords("another-project", request)).rejects.toMatchObject({ status: 404 });
  await expect(client.dialogueAcousticWords(project.id, { ...request, to: 86 })).rejects.toMatchObject({ status: 400 });
  // Sources imported before a selected transcript was recorded use their latest saved transcript.
  ctx.repos.transcripts.put({ id: "trs_mic", projectId: project.id, mediaId: media.id, language: "es", segments: [] });
  expect(await words()).toEqual([]);
  expect(await kept()).toEqual(unavailable);
  expect(decode).not.toHaveBeenCalled();
  expect(speaker).not.toHaveBeenCalled();
});

it("reads only the kept speech frames, including a word missing from the transcript", async () => {
  const { ctx, project, media, speaker, request } = await cloudScanFixture();
  const file = fileInDirectory(ctx.paths.media(project.id), media.path)!;
  const store = (await EmissionFile.open(await emissionStore(ctx, project.id, file), 5 * SAMPLE_RATE))!;
  try {
    const rows = new Float32Array(store.frames * CLASSES);
    for (const first of [26, 53, 96]) {
      for (const [i, ch] of [..."the|"].entries()) rows[(first + i) * CLASSES + (ch === "|" ? SEPARATOR : 5 + CTC_LETTERS.indexOf(ch.toUpperCase()))] = 1;
    }
    await store.write(0, rows);
  } finally { await store.close(); }
  const upload = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected upload"));
  const response = await request("detections", 1, undefined, { to: 2.3, keptSide: {} });
  expect(response.status, await response.clone().text()).toBe(200);
  const { segments } = await response.json();
  expect(segments[0].words.map((w: { text: string }) => w.text)).toEqual(["the", "the"]);
  expect(upload).not.toHaveBeenCalled();
  expect(speaker).not.toHaveBeenCalled();
  expect(await (await request("checkpoints", 0)).json()).toEqual([]);
});

it("transcribes and caches just the surviving window when acoustic frames are unavailable", async () => {
  const { request, client, project, media, speaker } = await cloudScanFixture();
  const upload = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ text: "the the", words: [
    { word: "the", start: .1, end: .3 }, { word: "the", start: .4, end: .6 }] }));
  const check = () => request("detections", 8, undefined, { to: 10, keptSide: { audioStream: 0 } });
  for (const result of await Promise.all([check(), check()])) {
    expect(result.status).toBe(200);
    const { segments } = await result.json();
    expect(segments[0].words).toMatchObject([{ text: "the", start: 8.1 }, { text: "the", start: 8.4 }]);
  }
  expect((await check()).status).toBe(200);
  // A previous ASR fallback for the exact same range must not satisfy a request for cached emissions.
  expect(await client.dialogueDetections(project.id, { mediaId: media.id, from: 8, to: 10,
    keptSide: { audioStream: 0, cachedOnly: true } })).toEqual({ segments: [], acoustic: [], keptSideUnavailable: true });
  expect(upload).toHaveBeenCalledTimes(1);
  expect(speaker).not.toHaveBeenCalled();
  expect(await (await request("checkpoints", 0)).json()).toEqual([]);
});

it("sends only extracted dialogue windows to the selected cloud provider and gets speaker labels locally", async () => {
  const { ctx, project, media, speaker, request } = await cloudScanFixture();
  ctx.repos.projects.putMedia(project.id, { ...media, voiceRoles: { me: 1, other: 2 } }, "ready");
  vi.spyOn(sources, "readSourceEnergy").mockResolvedValue({ mix: 2, energy: Array.from({ length: 50 }, () => [0, 20000, 20000]) });
  const extract = vi.spyOn(ffmpeg, "extractWav");
  const sizes: number[] = [];
  const upload = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    expect(String(url)).toBe("https://api.openai.com/v1/audio/transcriptions");
    const fields = opts!.body as FormData;
    expect(fields.get("model")).toBe("whisper-1");
    expect(fields.get("language")).toBe("en");
    expect(fields.getAll("timestamp_granularities[]")).toContain("word");
    const audio = fields.get("file") as File;
    expect(audio.type).toBe("audio/wav");
    sizes.push(audio.size);
    // The page is heard from 8 s before it (SEAM_CONTEXT); the other voice's window starts on the page.
    const at = sizes.length === 1 ? 8 : 0;
    return Response.json({ text: "hello", words: [{ word: "hello", start: at + 0.1, end: at + 0.5 }] });
  });
  const result = await request("detections", 60);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ segments: [{ words: [{ start: 60.1, end: 60.5, detectedSpeaker: 1 }] }],
    otherVoiceTurns: [{ text: "hello" }], speakerTurns: [{ speaker: 1 }] });
  // The recording is decoded once, whole, and stays on this machine, and so is the other voice's track. The window
  // cut from each is uploaded (a WAV header here, since the fixture's decodes are empty).
  expect(extract.mock.calls.map(call => heardAudioKey(call[2]?.audio))).toEqual([null, 1]);
  expect(sizes).toEqual([44, 44]);
  expect((upload.mock.calls[0]![1]!.body as FormData).get("prompt")).toContain("Um");
  expect((upload.mock.calls[1]![1]!.body as FormData).has("prompt")).toBe(false);
  expect((await request("detections", 60)).ok).toBe(true);
  expect(speaker).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledTimes(2);
  ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
  expect(await (await request("checkpoints", 60)).json()).toEqual([]);
});

it("rejects missing cloud credentials and respects Off before contacting either provider", async () => {
  const { ctx, request, speaker } = await cloudScanFixture({});
  const upload = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected upload"));
  expect((await request("detections", 0)).status).toBe(409);
  ctx.repos.settings.update({ transcription: { provider: "none" } });
  expect((await request("detections", 0)).status).toBe(409);
  expect(upload).not.toHaveBeenCalled();
  expect(speaker).not.toHaveBeenCalled();
});

it("caches silence and retries speech when the configured model omits word timings", async () => {
  const { ctx, request } = await cloudScanFixture();
  ctx.repos.settings.update({ transcription: { openaiModel: "configured-model" } });
  const upload = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ text: "speech without timings" }))
    .mockResolvedValueOnce(Response.json({ text: "", segments: [] }));
  expect((await request("detections", 0)).ok).toBe(false);
  expect((upload.mock.calls[0]![1]!.body as FormData).get("model")).toBe("configured-model");
  expect(await (await request("checkpoints", 0)).json()).toEqual([]);
  expect(await (await request("detections", 0)).json()).toMatchObject({ segments: [] });
  expect(await (await request("checkpoints", 0)).json()).toEqual([{ start: 0, end: 60 }]);
  ctx.repos.settings.update({ transcription: { openaiModel: "whisper-1" } });
  expect(await (await request("checkpoints", 0)).json()).toEqual([]);
});

it.each(["unmeasured", "short"])("keeps the original words when a retry is %s", async retry => {
  const { request } = await cloudScanFixture();
  const said = (...words: string[]) => Response.json({ text: words.join(" "), words: words.map((word, i) => ({ word, start: 10 + i, end: 10.5 + i })) });
  const upload = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(said("we", "have", "loop")).mockResolvedValueOnce(said(retry));
  expect(await (await request("detections", 60)).json()).toMatchObject({ segments: [{ words: [{ text: "we" }, { text: "have" }, { text: "loop" }] }] });
  expect(upload).toHaveBeenCalledTimes(2);
});

it("reads a page again when Whisper got stuck on words that aren't in the audio, and keeps the better reading", async () => {
  const { request } = await cloudScanFixture();
  const said = (...words: string[]) => Response.json({ text: words.join(" "), words: words.map((word, i) => ({ word, start: 10 + i, end: 10.5 + i })) });
  const upload = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(said("we", "have", "loop", "loop"))
    .mockResolvedValueOnce(said("post", "quantum", "crypta", "post", "quantum"));
  // The second reading hears the page alone, so its words are timed from the page's own start.
  expect(await (await request("detections", 60)).json()).toMatchObject({ segments: [{ words: [
    { text: "post", start: 70 }, { text: "quantum", start: 71 }, { text: "crypta" }, { text: "post" }, { text: "quantum" }] }] });
  expect(upload).toHaveBeenCalledTimes(2);
  // No better the second time: the first reading stands, timed with the audio it was heard with.
  upload.mockResolvedValueOnce(said("we", "have", "loop")).mockResolvedValueOnce(said("loop", "loop"));
  expect(await (await request("detections", 120)).json()).toMatchObject({ segments: [{ words: [{ text: "we", start: 122 }, { text: "have" }, { text: "loop" }] }] });
  expect(upload).toHaveBeenCalledTimes(4);
  // A page read well is read once.
  upload.mockResolvedValueOnce(said("hello"));
  expect((await request("detections", 0)).ok).toBe(true);
  expect(upload).toHaveBeenCalledTimes(5);
});

it("reads a page nobody speaks on once, and keeps none of the words made up over its silence", async () => {
  const { request } = await cloudScanFixture();
  const spans = voice.spans;
  onTestFinished(() => { voice.spans = spans; });
  voice.spans = [];
  const said = (...words: string[]) => Response.json({ text: words.join(" "), words: words.map((word, i) => ({ word, start: 10 + i, end: 10.5 + i })) });
  const upload = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(said("loop", "loop", "loop"));
  expect(await (await request("detections", 60)).json()).toMatchObject({ segments: [], speechActivity: [] });
  expect(upload).toHaveBeenCalledTimes(1);
  // One word the aligner finds is speech the detector missed, such as a line said under the breath: the page is read as any other.
  upload.mockResolvedValueOnce(said("quietly", "loop")).mockResolvedValueOnce(said("quietly", "loop", "loop"));
  expect(await (await request("detections", 120)).json()).toMatchObject({ segments: [{ words: [{ text: "quietly" }, { text: "loop" }] }] });
  expect(upload).toHaveBeenCalledTimes(3);
});

it("rechecks another engine's settings after extraction and before sending audio", async () => {
  const { request, peer } = await cloudScanFixture();
  const upload = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected upload"));
  vi.spyOn(ffmpeg, "extractWav").mockImplementationOnce(async (_file, target) => {
    await writeFile(target, "prepared");
    peer.repos.settings.update({ transcription: { provider: "none" } });
  });
  expect((await request("detections", 0)).ok).toBe(false);
  expect(upload).not.toHaveBeenCalled();
});

it("does not send the next dialogue page to a workspace another engine connected between pages", async () => {
  const { ctx, peer, project, media } = await cloudScanFixture({ ELEVENLABS_API_KEY: "first", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" });
  ctx.repos.settings.update({ transcription: { provider: "elevenlabs", language: "en" } });
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut",
    state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });
  const upload = vi.spyOn(ElevenLabsProvider.prototype, "transcribe").mockResolvedValue({ segments: [] });
  ctx.speakers.beside = true;
  const switchWorkspace = vi.spyOn(ctx.speakers, "awaitedByPass").mockImplementationOnce(async () => {
    await writeFile(join(peer.paths.root, "elevenlabs.env"), "ELEVENLABS_API_KEY=second\n");
  });
  const detector = sharedDialogueDetector(ctx);
  await detector.prefetch(project.id, [media], task.id);
  expect(switchWorkspace).toHaveBeenCalledOnce();
  expect(upload).toHaveBeenCalledOnce();
  expect(await detector.checkpoints(project.id, media, 0, 180)).toEqual([{ start: 0, end: 60 }]);
  await expect(sharedDialogueDetector(peer).detect(project.id, media, 58, 118, task.id))
    .rejects.toMatchObject({ code: "elevenlabs_connection_changed" });
  expect(upload).toHaveBeenCalledOnce();
  const fresh = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "New request",
    state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });
  await detector.detect(project.id, media, 58, 118, fresh.id);
  expect(upload).toHaveBeenCalledTimes(2);
});

it.each(["cancel", "provider"] as const)("aborts an in-flight upload after a peer changes %s", async action => {
  const { ctx, peer, project, request } = await cloudScanFixture();
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut",
    state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });
  let signal: AbortSignal | undefined;
  const upload = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, opts) => {
    signal = opts!.signal!;
    return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
  });
  expect((await request("scan", 0, task.id)).ok).toBe(true);
  const reader = request("detections", 0, task.id);
  await vi.waitFor(() => expect(signal).toBeDefined());
  if (action === "cancel") cancelTask(peer, task);
  else peer.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
  expect((await reader).ok).toBe(false);
  expect(signal?.aborted).toBe(true);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(ctx.db.prepare("SELECT count(*) AS pages FROM dialogue_scan_pages").get()).toEqual({ pages: 0 });
});

it("goes on with a running edit's upload when a peer pauses the project, and stops one nobody asked for", async () => {
  const { ctx, peer, project, request } = await cloudScanFixture();
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut",
    state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });
  const uploads: Array<{ signal: AbortSignal; finish(): void }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, opts) => new Promise((resolve, reject) => {
    const signal = opts!.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    uploads.push({ signal, finish: () => resolve(Response.json({ text: "", segments: [] })) });
  }));
  // A page no edit asked for is part of the work the pause stops.
  const unasked = request("detections", 60);
  await vi.waitFor(() => expect(uploads).toHaveLength(1));
  peer.repos.projects.update(project.id, { mediaPaused: true });
  expect((await unasked).ok).toBe(false);
  // The engine can stop the page before the upload's own check sees the peer's pause.
  await vi.waitFor(() => expect(uploads[0]!.signal.aborted).toBe(true));
  // The editor asked for the edit, and pausing the caching isn't stopping it: its page starts while the project is
  // paused, and is still going after the engine has looked at the project several times more.
  const asked = request("detections", 0, task.id);
  await vi.waitFor(() => expect(uploads).toHaveLength(2));
  await new Promise(resolve => setTimeout(resolve, 600));
  expect(uploads[1]!.signal.aborted).toBe(false);
  uploads[1]!.finish();
  expect((await asked).ok).toBe(true);
  expect(ctx.db.prepare("SELECT count(*) AS pages FROM dialogue_scan_pages").get()).toEqual({ pages: 1 });
});

it("keeps reading for a running edit while the project's media work is paused, and stops when the project goes to Trash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-paused-dialogue-"));
  const app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  const { ctx } = app;
  let release = () => {};
  onTestFinished(async () => {
    release();
    await ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  const project = ctx.repos.projects.insert(createProject("Paused pass"));
  ctx.paths.ensureProject(project.id);
  const media = ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 300 }, "ready");
  ctx.repos.transcripts.put({ id: "trs_mic", projectId: project.id, mediaId: media.id, segments: [] });
  await writeFile(join(ctx.paths.media(project.id), media.path), "recording");
  ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
  vi.spyOn(ctx.speakers, "turns").mockResolvedValue([]);
  vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
  // Whisper reads one page, then holds each page until the test lets it go. Like the real program, it stops when its signal does.
  const result = { language: "en", segments: [] };
  const held: AbortSignal[] = [];
  let gate = new Promise<void>(resolve => { release = resolve; });
  const whisper = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockImplementation(async (_wav, _tmp, signal) => {
    if (whisper.mock.calls.length === 1) return result;
    held.push(signal!);
    await new Promise<void>((resolve, reject) => {
      void gate.then(resolve);
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
    return result;
  });
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut",
    state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });
  const headers = { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" };
  const request = (route: string, from: number, to: number, asked = true) => app.app.request(`/api/projects/${project.id}/dialogue-${route}`, {
    method: "POST", headers, body: JSON.stringify({ ...(asked && { taskId: task.id }), mediaId: media.id, from, to }) });
  const patch = (body: unknown) => app.app.request(`/api/projects/${project.id}`, { method: "PATCH", headers, body: JSON.stringify(body) });
  const read = () => ctx.repos.taskEvents.list(task.id).flatMap(e => e.data?.scanPage ? [(e.data.scanPage as { from: number }).from] : []);
  const settle = async () => { while (ctx.pending.size) await Promise.allSettled([...ctx.pending]); };

  // The pass has read its first page and is on its second when the editor pauses the caching.
  expect((await request("scan", 0, 180)).ok).toBe(true);
  await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 10_000 });
  expect(read()).toEqual([0]);
  expect((await patch({ mediaPaused: true })).ok).toBe(true);
  expect(held[0]!.aborted).toBe(false);
  // Its next requests are answered as before: the engine goes on reading, and reads the minute the pass asks for.
  const scan = await request("scan", 0, 180);
  expect([scan.status, await scan.json()]).toEqual([200, [{ start: 0, end: 60 }]]);
  const page = request("detections", 58, 118);
  // A page nobody asked for is still part of what the pause stops.
  const unasked = await request("detections", 240, 300, false);
  expect([unasked.status, (await unasked.json() as { error: { message: string } }).error.message]).toEqual([500, "Project media processing stopped."]);
  release();
  expect((await page).status).toBe(200);
  await settle();
  expect(read()).toEqual([0, 58, 116, 174]);
  expect(await (await request("checkpoints", 0, 180)).json()).toHaveLength(4);

  // Trash stops the pass's reading where the pause didn't.
  gate = new Promise<void>(resolve => { release = resolve; });
  expect((await request("scan", 180, 300)).ok).toBe(true);
  await vi.waitFor(() => expect(held).toHaveLength(4));
  expect((await app.app.request(`/api/projects/${project.id}`, { method: "DELETE", headers })).ok).toBe(true);
  expect(held[3]!.aborted).toBe(true);
  await settle();
  expect(read()).toEqual([0, 58, 116, 174]);
});

it("restores committed dialogue evidence after restarting the engine and retries unfinished windows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-test-"));
  const open = () => createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  let app = open();
  const whisper = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue({ language: "en", segments: [] });
  const uhm = vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([{ start: 4, end: 5, confidence: .9 }]);
  try {
    const project = app.ctx.repos.projects.insert(createProject("Scan test"));
    app.ctx.paths.ensureProject(project.id);
    const media = app.ctx.repos.projects.putMedia(project.id,
      { id: "mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 180 }, "ready");
    const source = join(app.ctx.paths.media(project.id), media.path);
    await writeFile(source, "first recording");
    app.ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    vi.spyOn(app.ctx.speakers, "turns").mockResolvedValue([{ start: 0, end: 30, speaker: 1 }]);
    const request = (route: string, from: number, to: number) => app.app.request(`/api/projects/${project.id}/dialogue-${route}`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mediaId: media.id, from, to }),
    });
    const first = await Promise.all([request("detections", 0, 60), request("detections", 0, 60)]);
    expect(first.map(r => r.status)).toEqual([200, 200]);
    const evidence = await first[0]!.json();
    expect(evidence).toMatchObject({ speechActivity: [{ start: 4, end: 5 }], acoustic: [{ confidence: .9 }], speakerTurns: [{ speaker: 1 }] });
    expect(whisper).toHaveBeenCalledTimes(1);
    uhm.mockRejectedValueOnce(new Error("interrupted detector"));
    expect((await request("detections", 58, 118)).ok).toBe(false);
    await app.ctx.close();
    app = open();
    const turns = vi.spyOn(app.ctx.speakers, "turns").mockResolvedValue([]);
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([{ start: 0, end: 60 }]);
    expect(await (await request("detections", 0, 60)).json()).toEqual(evidence);
    expect(whisper).toHaveBeenCalledTimes(2);
    turns.mockRejectedValueOnce(new Error("speaker model unavailable"));
    expect(await (await request("detections", 58, 118)).json()).toMatchObject({ speakerIssue: "speaker model unavailable" });
    expect(await (await request("checkpoints", 58, 180)).json()).toEqual([]);
    expect((await request("detections", 58, 118)).ok).toBe(true);
    expect(await (await request("checkpoints", 58, 180)).json()).toEqual([{ start: 58, end: 118 }]);
    // Pages the bundled model read are not another bundled model's: a new one reads them again.
    const bundled = bundledWhisperModel.name;
    bundledWhisperModel.name = "ggml-next.bin";
    try {
      expect(await (await request("checkpoints", 0, 180)).json()).toEqual([]);
    } finally { bundledWhisperModel.name = bundled; }
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([{ start: 0, end: 60 }, { start: 58, end: 118 }]);
    // The same library can switch engines without reading the previous engine's dialogue evidence.
    const crisper = join(dir, "models", "crisperwhisper"), script = join(crisper, "crisper_cli.py");
    const python = join(crisper, "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
    for (const file of [python, script, join(crisper, "model", "model.safetensors")]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "fixture", { mode: 0o700 });
    }
    app.ctx.repos.settings.update({ transcription: { localModel: "crisperwhisper" } });
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([]);
    expect((await request("detections", 0, 60)).ok).toBe(true);
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([{ start: 0, end: 60 }]);
    await writeFile(script, "replacement adapter");
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([]);
    app.ctx.repos.settings.update({ transcription: { localModel: "custom" } });
    // An explicitly self-contained adapter receives no weights, even when the editor used this same program with
    // bundled weights before. Updating unused GGML weights does not invalidate the adapter's pages.
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([]);
    expect((await request("detections", 0, 60)).ok).toBe(true);
    bundledWhisperModel.name = "another-ggml.bin";
    try {
      expect(await (await request("checkpoints", 0, 180)).json()).toEqual([{ start: 0, end: 60 }]);
    } finally { bundledWhisperModel.name = bundled; }
    app.ctx.repos.settings.update({ transcription: { localModel: null } });
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([{ start: 0, end: 60 }, { start: 58, end: 118 }]);
    app.ctx.repos.settings.update({ transcription: { language: "fr" } });
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([]);
    expect((await request("detections", 0, 60)).ok).toBe(true);
    await writeFile(source, "different recording at the same path");
    expect(await (await request("checkpoints", 0, 180)).json()).toEqual([]);
  } finally {
    try {
      // If reopening failed, app still refers to the engine we already closed.
      if (!app.ctx.shutdown.aborted) await app.ctx.close();
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

it("scans the requested range without a reader, shares foreground work and stops when its edit stops", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-background-dialogue-"));
  const app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  let release: (() => void) | undefined;
  let releaseLabels: (() => void) | undefined;
  try {
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("Background scan"));
    ctx.paths.ensureProject(project.id);
    const media = ctx.repos.projects.putMedia(project.id,
      { id: "mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 360 }, "ready");
    ctx.repos.transcripts.put({ id: "trs_mic", projectId: project.id, mediaId: media.id, segments: [] });
    await writeFile(join(ctx.paths.media(project.id), media.path), "recording");
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    const speaker = vi.spyOn(ctx.speakers, "turns").mockResolvedValue([]);
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    const result = { language: "en", segments: [] };
    const whisper = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue(result);
    const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut",
      state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });
    const request = (route: string, from: number, to: number) => app.app.request(`/api/projects/${project.id}/dialogue-${route}`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: task.id, mediaId: media.id, from, to }),
    });
    const events = () => ctx.repos.taskEvents.list(task.id).map(e => e.data?.scanPage);
    const holdPage = () => {
      const gate = new Promise<void>(resolve => { release = resolve; });
      whisper.mockImplementationOnce(async () => { await gate; return result; });
    };

    expect((await request("detections", 90, 150)).ok).toBe(true);
    const labels = new Promise<[]>(resolve => { releaseLabels = () => resolve([]); });
    speaker.mockReturnValue(labels);
    holdPage();
    for (const res of await Promise.all([request("scan", 32, 210), request("scan", 32, 210)])) {
      expect(await res.json()).toEqual([{ start: 90, end: 150 }]);
    }
    const reader = request("detections", 32, 92);
    await vi.waitFor(() => expect(whisper).toHaveBeenCalledTimes(2));
    expect(events()).toEqual([]);
    release!();
    // The scan goes no further than its first page while recording-wide speaker matching is still running: no page
    // can be read before it ends, and it ends sooner alone. Only complete pages count as reviewed evidence.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(whisper).toHaveBeenCalledTimes(2);
    expect(events()).toEqual([]);
    expect(await (await request("checkpoints", 32, 210)).json()).toEqual([{ start: 90, end: 150 }]);
    releaseLabels!();
    expect((await reader).ok).toBe(true);
    await vi.waitFor(() => expect(whisper).toHaveBeenCalledTimes(4));
    await Promise.all([...ctx.pending]);
    expect(whisper).toHaveBeenCalledTimes(4);
    expect(events()).toEqual([32, 148, 206].map(from => ({ mediaId: media.id, from, to: Math.min(from + 60, 210), end: 210 })));
    const saved = await (await request("scan", 32, 210)).json();
    expect(saved).toHaveLength(4);
    expect(events()).toHaveLength(3);

    holdPage();
    expect((await request("scan", 220, 360)).ok).toBe(true);
    await vi.waitFor(() => expect(whisper).toHaveBeenCalledTimes(5));
    cancelTask(ctx, task);
    release!();
    await Promise.all([...ctx.pending]);
    expect(events()).toHaveLength(3);
    expect(whisper).toHaveBeenCalledTimes(5);
    expect((await request("scan", 220, 360)).status).toBe(409);
  } finally {
    release?.();
    releaseLabels?.();
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("starts the editor's transcript of a scanned source once per pass", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-transcript-"));
  const app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  try {
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("First pass"));
    ctx.paths.ensureProject(project.id);
    const media = ctx.repos.projects.putMedia(project.id,
      { id: "mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 360 }, "ready");
    await writeFile(join(ctx.paths.media(project.id), media.path), "recording");
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    vi.spyOn(ctx.speakers, "turns").mockResolvedValue([]);
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue({ language: "en", segments: [] });
    const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut",
      state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });
    const scan = (from: number) => app.app.request(`/api/projects/${project.id}/dialogue-scan`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: task.id, mediaId: media.id, from, to: from + 60 }),
    });
    const transcriptions = () => ctx.repos.tasks.select("project_id = ? AND kind = 'transcribe'", [project.id]);

    expect((await scan(0)).ok).toBe(true);
    expect(transcriptions()).toHaveLength(1);
    expect(transcriptions()[0]).toMatchObject({ context: { mediaId: media.id }, instruction: "Transcribe Mic" });
    await Promise.all([...ctx.pending]);
    expect((await scan(60)).ok).toBe(true);
    expect(transcriptions()).toHaveLength(1);
    cancelTask(ctx, task);
    await Promise.all([...ctx.pending]);
  } finally {
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("scans for a request sent about a point, a revision, and a hand-off as it does for a whole edit, and for no other task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-kinds-"));
  const app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  try {
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("Pinned request"));
    ctx.paths.ensureProject(project.id);
    const media = ctx.repos.projects.putMedia(project.id,
      { id: "mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 360 }, "ready");
    await writeFile(join(ctx.paths.media(project.id), media.path), "recording");
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    vi.spyOn(ctx.speakers, "turns").mockResolvedValue([]);
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue({ language: "en", segments: [] });
    // The background scan and each page the agent reads go through the same door.
    const post = (route: "dialogue-scan" | "dialogue-detections", taskId: string) => app.app.request(`/api/projects/${project.id}/${route}`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId, mediaId: media.id, from: 0, to: 60 }),
    });
    const running = (kind: "edit" | "note" | "revise" | "hand_off" | "skill_edit" | "skill_from_change", context?: Parameters<typeof createTask>[1]["context"]) =>
      createTask(ctx, { projectId: project.id, kind, agent: "api", instruction: "Tighten the pauses here", state: "running",
        ...(context && { context }), createdBy: { type: "scarlet", name: "Scarlet" } });

    // The message box sends a request about a point as a note, a call sent back is a revision, and a hand-off does a request's cutting.
    const pass = running("edit");
    for (const make of [
      () => running("note"),
      () => running("revise"),
      () => running("hand_off", { checksTaskId: pass.id, handOff: { typeId: "cutting", name: "Cutting", brief: "Tighten the pauses here" } }),
    ]) {
      const task = make();
      expect((await post("dialogue-scan", task.id)).status, task.kind).toBe(200);
      expect((await post("dialogue-detections", task.id)).status, task.kind).toBe(200);
      cancelTask(ctx, task);
      await Promise.all([...ctx.pending]);
    }
    cancelTask(ctx, pass);
    // A task that edits no video has no scan: one that writes a skill from an approved edit, or revises a skill.
    for (const kind of ["skill_from_change", "skill_edit"] as const) {
      const task = running(kind);
      for (const route of ["dialogue-scan", "dialogue-detections"] as const) {
        const refused = await post(route, task.id);
        expect(refused.status, `${kind} ${route}`).toBe(404);
        expect(await refused.json()).toMatchObject({ error: { code: "not_found" } });
      }
      cancelTask(ctx, task);
      await Promise.all([...ctx.pending]);
    }
  } finally {
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps pages the bundled Whisper read through an update that installs it again, and not a chosen one's", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-update-"));
  onTestFinished(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
  const dataDir = join(dir, "data"), bin = join(dir, "bin"), cli = join(bin, process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli");
  await mkdir(bin, { recursive: true });
  await writeFile(cli, "whisper build");
  const app = createApp({ dataDir, skillsSeedDir: join(dir, "empty-seed"), env: { SCARLET_BIN_DIR: bin }, log: () => {} });
  onTestFinished(() => app.ctx.close());
  vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue({ language: "en", segments: [] });
  vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
  expect(app.ctx.whisperCli).toBe(cli);
  const project = app.ctx.repos.projects.insert(createProject("Update test"));
  app.ctx.paths.ensureProject(project.id);
  const media = app.ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 120 }, "ready");
  await writeFile(join(app.ctx.paths.media(project.id), media.path), "recording");
  app.ctx.repos.settings.update({ transcription: { provider: "whispercpp" } });
  vi.spyOn(app.ctx.speakers, "turns").mockResolvedValue([{ start: 0, end: 60, speaker: 1 }]);
  const request = (route: string, from: number, to: number) => app.app.request(`/api/projects/${project.id}/dialogue-${route}`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: media.id, from, to }),
  });
  expect((await request("detections", 0, 60)).ok).toBe(true);
  expect(await (await request("checkpoints", 0, 120)).json()).toEqual([{ start: 0, end: 60 }]);
  // An update writes the same build again: new file times, a new signature.
  await rm(cli);
  await writeFile(cli, "whisper build, signed again");
  expect(await (await request("checkpoints", 0, 120)).json()).toEqual([{ start: 0, end: 60 }]);
  // An executable the editor chose is known only by its file: replaced, its pages are read again.
  app.ctx.repos.settings.update({ transcription: { localModel: "custom", whisperCppPath: cli, whisperModelPath: join(dir, "model.bin") } });
  await writeFile(join(dir, "model.bin"), "weights");
  expect((await request("detections", 0, 60)).ok).toBe(true);
  expect(await (await request("checkpoints", 0, 120)).json()).toEqual([{ start: 0, end: 60 }]);
  await writeFile(cli, "another build");
  expect(await (await request("checkpoints", 0, 120)).json()).toEqual([]);
});

it("keeps pages CrisperWhisper read through an update that brings its adapter again, and reads them again once the adapter changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-adapter-"));
  onTestFinished(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
  const adapter = join(dir, "adapter.py");
  await writeFile(adapter, "adapter v1");
  const app = createApp({ dataDir: join(dir, "data"), skillsSeedDir: join(dir, "empty-seed"), env: { SCARLET_CRISPER_ADAPTER: adapter }, log: () => {} });
  onTestFinished(() => app.ctx.close());
  const base = join(app.ctx.paths.root, "models", "crisperwhisper");
  for (const file of [join(base, "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"])),
    join(base, "crisper_cli.py"), join(base, "model", "model.safetensors")]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "fixture", { mode: 0o700 });
  }
  const read = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue({ language: "en", segments: [] });
  vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
  app.ctx.repos.settings.update({ transcription: { provider: "whispercpp", localModel: "crisperwhisper" } });
  const project = app.ctx.repos.projects.insert(createProject("Adapter update"));
  app.ctx.paths.ensureProject(project.id);
  const media = app.ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 120 }, "ready");
  await writeFile(join(app.ctx.paths.media(project.id), media.path), "recording");
  vi.spyOn(app.ctx.speakers, "turns").mockResolvedValue([{ start: 0, end: 60, speaker: 1 }]);
  const request = (route: string) => app.app.request(`/api/projects/${project.id}/dialogue-${route}`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: media.id, from: 0, to: route === "checkpoints" ? 120 : 60 }),
  });
  expect((await request("detections")).ok).toBe(true);
  const reads = read.mock.calls.length;
  expect(reads).toBeGreaterThan(0);
  // An update installs the same adapter again, in another folder where the app itself moves: new file times, a new path.
  app.ctx.crisperAdapter = join(dir, "next-release.py");
  await writeFile(app.ctx.crisperAdapter, "adapter v1");
  expect(await (await request("checkpoints")).json()).toEqual([{ start: 0, end: 60 }]);
  expect((await request("detections")).ok).toBe(true);
  expect(read).toHaveBeenCalledTimes(reads);
  // An adapter that reads differently reads the page again.
  await writeFile(app.ctx.crisperAdapter, "adapter v2");
  expect(await (await request("checkpoints")).json()).toEqual([]);
});

it("keys scan checkpoints by file stamp when using a dev fallback whisper-cli", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-dev-fallback-"));
  onTestFinished(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
  const name = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
  const dataDir = join(dir, "data"), placeholder = join(dir, "placeholder"), fallbackDir = join(dir, "fallback");
  const fallbackCli = join(fallbackDir, name);
  await mkdir(placeholder, { recursive: true });
  await mkdir(fallbackDir, { recursive: true });
  await writeFile(join(placeholder, name), "");
  await writeFile(fallbackCli, "homebrew whisper build", { mode: 0o755 });
  const app = createApp({ dataDir, skillsSeedDir: join(dir, "empty-seed"), env: { SCARLET_BIN_DIR: placeholder, PATH: fallbackDir }, log: () => {} });
  onTestFinished(() => app.ctx.close());
  vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue({ language: "en", segments: [] });
  vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
  expect(app.ctx.whisperCli).toBe(fallbackCli);
  expect(app.ctx.whisperCliBundled).toBe(false);
  const project = app.ctx.repos.projects.insert(createProject("Dev fallback test"));
  app.ctx.paths.ensureProject(project.id);
  const media = app.ctx.repos.projects.putMedia(project.id, { id: "mic", name: "Mic", kind: "audio", path: "mic.wav", duration: 120 }, "ready");
  await writeFile(join(app.ctx.paths.media(project.id), media.path), "recording");
  vi.spyOn(app.ctx.speakers, "turns").mockResolvedValue([{ start: 0, end: 60, speaker: 1 }]);
  const request = (route: string, from: number, to: number) => app.app.request(`/api/projects/${project.id}/dialogue-${route}`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: media.id, from, to }),
  });
  expect((await request("detections", 0, 60)).ok).toBe(true);
  expect(await (await request("checkpoints", 0, 120)).json()).toEqual([{ start: 0, end: 60 }]);
  // Replacing the external dev binary invalidates checkpoints instead of pretending it matches BUNDLED_WHISPER_CPP.
  await writeFile(fallbackCli, "newer homebrew whisper build", { mode: 0o755 });
  expect(await (await request("checkpoints", 0, 120)).json()).toEqual([]);
});

it("reads the words of overlapping saved pages once each, handing over at a word both pages read", () => {
  const w = (text: string, start: number) => ({ text, start, end: start + .3 });
  // Two pages that overlap from 58 s to 60 s read the words there twice, and a short re-read of 70-80 s sits less far
  // inside than the minute that holds it.
  const first = { start: 0, end: 60, words: [w("including", 57), w("three,", 58.4), w("uh,", 59.5)] };
  const second = { start: 58, end: 118, words: [w("including", 58.4), w("uh,", 59.5), w("its", 75), w("ability", 76)] };
  const reread = { start: 70, end: 80, words: [w("its", 75.1), w("ability", 76.1)] };
  const { words, covered } = wordsFromPages([first, second, reread]);
  expect(words.map(x => [x.text, x.start])).toEqual([["including", 57], ["three,", 58.4], ["uh,", 59.5], ["its", 75], ["ability", 76]]);
  expect(covered).toEqual([{ start: 0, end: 118 }]);
  expect(wordsFromPages([{ start: 0, end: 10, words: [] }, { start: 20, end: 30, words: [] }]).covered).toEqual([{ start: 0, end: 10 }, { start: 20, end: 30 }]);
  // Two pages that time the words of their overlap a little differently: by depth alone, "are" sat less far inside
  // each page than in the other, by that page's own times, and was left out of both.
  const t = (text: string, start: number) => ({ text, start, end: start + .3 });
  const one = { start: 116, end: 176, words: [t("Opus", 173.6), t("and", 174.1), t("fable", 174.4), t("are", 174.92), t("far", 175.4)] };
  const two = { start: 174, end: 234, words: [t("and", 174.05), t("fable", 174.3), t("are", 174.68), t("far", 175.35), t("superior", 175.7)] };
  expect(wordsFromPages([one, two]).words.map(x => x.text)).toEqual(["Opus", "and", "fable", "are", "far", "superior"]);
});

it("reads a pass's pages from the track the editor chose, and keeps them under it", async () => {
  const { ctx, project, media, request } = await cloudScanFixture();
  const tracks = { ...media, audioStreams: [{ index: 0 }, { index: 1 }] };
  ctx.repos.projects.putMedia(project.id, { ...tracks, audioTrack: 1 }, "ready");
  const extract = vi.spyOn(ffmpeg, "extractWav");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ text: "hello", words: [{ word: "hello", start: 8.1, end: 8.5 }] }));
  expect((await request("detections", 60)).status).toBe(200);
  while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
  // The recording's one decode, which the page's minute, its pauses and its speech are read from, is of Track 2.
  expect(extract.mock.calls.map(call => heardAudioKey(call[2]?.audio))).toEqual([1]);
  const saved = async () => (await (await request("checkpoints", 60)).json()) as unknown[];
  expect(await saved()).toEqual([{ start: 60, end: 120 }]);
  // Heard on Track 1 the recording has read no page yet.
  ctx.repos.projects.putMedia(project.id, tracks, "ready");
  expect(await saved()).toEqual([]);
});

it("returns empty detections without invoking transcription when the window starts past the decoded audio end", async () => {
  const { request } = await cloudScanFixture();
  // Write a real 1-second 16 kHz mono WAV (16,000 samples) while media.duration is 180 s.
  vi.spyOn(ffmpeg, "extractWav").mockImplementationOnce(async (_file, target) => {
    const pcmBytes = SAMPLE_RATE * 2;
    const wav = Buffer.alloc(44 + pcmBytes);
    wav.write("RIFF", 0); wav.writeUInt32LE(36 + pcmBytes, 4); wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(SAMPLE_RATE, 24); wav.writeUInt32LE(SAMPLE_RATE * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write("data", 36); wav.writeUInt32LE(pcmBytes, 40);
    await writeFile(target, wav);
  });
  const upload = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected upload"));
  const kept = await request("detections", 2, undefined, { to: 4, keptSide: {} });
  expect(kept.status).toBe(200);
  expect(await kept.json()).toEqual({ acoustic: [], segments: [] });
  const page = await request("detections", 2, undefined, { to: 62 } as never);
  expect(page.status).toBe(200);
  expect(await page.json()).toMatchObject({ acoustic: [], segments: [], speechActivity: [] });
  expect(upload).not.toHaveBeenCalled();
});
