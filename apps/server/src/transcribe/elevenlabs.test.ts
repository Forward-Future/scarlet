import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELEVENLABS_CONNECTION_CHANGED } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import * as ffmpeg from "../render/ffmpeg.js";
import { ingestMedia } from "../services/ingest.js";
import { recoverTasks } from "../services/taskRecovery.js";
import { cancelTask } from "../services/tasks.js";
import { startTranscription, transcribeForDialogue } from "../services/transcription.js";
import { transcriptionIdentity } from "../services/transcriptionWork.js";
import { ElevenLabsProvider } from "./elevenlabs.js";
import { disconnectElevenLabs } from "./elevenlabsSetup.js";
import { getTranscriptionProvider, importTranscriptionPolicy, type TranscribeInput, type TranscribeResult } from "./index.js";

describe("ElevenLabs transcription", () => {
  let dir: string;
  let app: ScarletApp | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "scarlet-elevenlabs-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await app?.ctx.close();
    app = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  const provider = () => new ElevenLabsProvider({ apiKey: "test-key", model: "batch",
    language: "en", options: { inferSpeakerNames: true, keyterms: ["Garden"], secondaryLanguages: ["es"], numbersFormat: "digits" } });

  async function wav(path: string, samples = 16000) {
    const data = Buffer.alloc(44 + samples * 2);
    data.write("RIFF", 0);
    data.writeUInt32LE(data.length - 8, 4);
    data.write("WAVEfmt ", 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(1, 22);
    data.writeUInt32LE(16000, 24);
    data.writeUInt32LE(32000, 28);
    data.writeUInt16LE(2, 32);
    data.writeUInt16LE(16, 34);
    data.write("data", 36);
    data.writeUInt32LE(samples * 2, 40);
    await writeFile(path, data);
  }

  function endpoint(reply: object, status = 200) {
    const requests: FormData[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const request = new Request(url, { ...init, duplex: "half" } as RequestInit);
      expect(request.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
      expect(request.headers.get("xi-api-key")).toBe("test-key");
      requests.push(await request.formData());
      return Response.json(reply, { status });
    }));
    return requests;
  }

  async function configuredRecording() {
    app = createApp({ dataDir: join(dir, "library"), env: { ELEVENLABS_TRANSCRIPTION_MODEL: "recording" }, log: () => {} });
    const { ctx } = app;
    const credential = join(ctx.paths.root, "elevenlabs.env");
    await writeFile(credential, "ELEVENLABS_API_KEY=test-key\n");
    ctx.repos.settings.update({ transcription: { provider: "elevenlabs" } });
    const transcriber = getTranscriptionProvider(ctx)!;
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_src, out) => wav(out));
    const input = { path: "interview.mp4", tmpDir: dir };
    const save = vi.fn();
    const checkpoint = { through: 0, result: { segments: [] }, save };
    return { ctx, credential, transcriber, input, checkpoint, save };
  }

  it("uploads only the selected audio and saves spoken words, speakers and timed sounds separately", async () => {
    const requests = endpoint({
      language_code: "eng", language_probability: 1, text: "Hi Maya! (laughs) Hello.",
      speaker_names: { speaker_0: "Eli Brooks" },
      words: [
        { text: "Hi", start: 0, end: .1, type: "word", speaker_id: "speaker_0", logprob: -.1 },
        { text: " ", type: "spacing", logprob: 0 },
        { text: "Maya!", start: .2, end: .4, type: "word", speaker_id: "speaker_0", logprob: 0 },
        { text: "(laughs)", start: .41, end: .52, type: "audio_event", logprob: 0 },
        { text: "Hello.", start: .65, end: .95, type: "word", speaker_id: "speaker_1", logprob: -.1 },
      ],
    });
    const decode = vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_src, out) => wav(out));
    const save = vi.fn<NonNullable<TranscribeInput["checkpoint"]>["save"]>();
    const beforeUpload = vi.fn();
    const audio = { audioTrack: 1 as const, audioStreamCount: 2 };
    const result = await provider().transcribe({ path: "interview.mp4", audio, tmpDir: dir, beforeUpload,
      checkpoint: { through: 0, result: { segments: [] }, save } });

    expect(decode).toHaveBeenCalledWith("interview.mp4", expect.any(String), expect.objectContaining({ audio }));
    expect(beforeUpload).toHaveBeenCalledOnce();
    const request = requests[0]!;
    expect(Object.fromEntries(request)).toMatchObject({ model_id: "batch", language_code: "en",
      diarize: "true", infer_speaker_names: "true", tag_audio_events: "true", timestamps_granularity: "word",
      secondary_language_codes: "es", keyterms: "Garden", numbers_format: "digits", no_verbatim: "false" });
    expect(request.get("file")).toMatchObject({ name: "recording.wav", type: "audio/wav", size: 32044 });
    expect(result).toMatchObject({ language: "en", speakerSource: "provider",
      audioEvents: [{ text: "(laughs)", start: .41, end: .52 }],
      segments: [
        { speaker: "Eli Brooks", text: "Hi Maya!", words: [{ text: "Hi", start: 0, detectedSpeaker: 1 }, { text: "Maya!", end: .4 }] },
        { speaker: "Speaker 2", text: "Hello.", words: [{ text: "Hello.", start: .65, detectedSpeaker: 2 }] },
      ],
    });
    expect(save).toHaveBeenCalledWith(1, result, 1);
    expect(await readdir(dir)).toEqual([]);

    const saved = await provider().transcribe({ path: "missing.mp4", tmpDir: dir, checkpoint: { through: 1, result, save } });
    expect(saved).toEqual(result);
    expect(requests).toHaveLength(1);
  });

  it("uploads distinct additional languages beside the primary language for each recording", async () => {
    const requests = endpoint({ language_code: "eng", language_probability: 1, text: "", words: [] });
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_src, out) => wav(out));
    const transcriber = new ElevenLabsProvider({ apiKey: "test-key", model: "batch", language: "en",
      options: { secondaryLanguages: ["eng", "en", "spa", "es", "fra", "yue"] } });
    const input = { path: "interview.mp4", tmpDir: dir };
    await transcriber.transcribe(input);
    await transcriber.transcribe({ ...input, language: "es" });
    await transcriber.transcribe({ ...input, language: "auto" });

    expect(requests.map(form => [form.get("language_code"), form.getAll("secondary_language_codes")])).toEqual([
      ["en", ["spa", "fra", "yue"]],
      ["es", ["eng", "fra", "yue"]],
      [null, ["eng", "spa", "fra", "yue"]],
    ]);
  });

  it("saves the language by the two-letter code the local tools know it by, where it has one", async () => {
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_src, out) => wav(out));
    const saved: Record<string, string | undefined> = {};
    for (const code of ["deu", "jpn", "spa", "fil"]) {
      endpoint({ language_code: code, language_probability: 1, text: "", words: [] });
      saved[code] = (await provider().transcribe({ path: "interview.mp4", tmpDir: dir })).language;
    }
    expect(saved).toEqual({ deu: "de", jpn: "ja", spa: "es", fil: "fil" });
  });

  it("keeps sound tags and ignores returned speaker information when labeling is off", async () => {
    const requests = endpoint({
      language_code: "eng", language_probability: 1, text: "Hello. (laughs) Hi.",
      speaker_names: { speaker_0: "Eli", speaker_1: "Maya" },
      words: [
        { text: "Hello.", start: 0, end: .4, type: "word", speaker_id: "speaker_0", logprob: 0 },
        { text: "(laughs)", start: .41, end: .52, type: "audio_event", logprob: 0 },
        { text: " ", type: "spacing", logprob: 0 },
        { text: "Hi.", start: .6, end: .9, type: "word", speaker_id: "speaker_1", logprob: 0 },
      ],
    });
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_src, out) => wav(out));
    const transcriber = new ElevenLabsProvider({ apiKey: "test-key", model: "batch",
      options: { labelSpeakers: false, inferSpeakerNames: true } });
    const result = await transcriber.transcribe({ path: "interview.mp4", tmpDir: dir });

    expect(Object.fromEntries(requests[0]!)).toMatchObject({
      diarize: "false", infer_speaker_names: "false", tag_audio_events: "true", no_verbatim: "false",
    });
    expect(result).toMatchObject({ speakerSource: "disabled", audioEvents: [{ text: "(laughs)", start: .41, end: .52 }],
      segments: [{ text: "Hello. Hi.", speaker: undefined, words: [
        { text: "Hello.", speaker: undefined, detectedSpeaker: undefined },
        { text: "Hi.", speaker: undefined, detectedSpeaker: undefined },
      ] }],
    });
    expect(result.segments).toHaveLength(1);
  });

  it("keeps dialogue windows verbatim and skips recording-wide options", async () => {
    const requests = endpoint({ language_code: "en", language_probability: 1, text: "Um.", words: [
      { text: "Um.", start: .1, end: .5, type: "word", logprob: 0 },
    ] });
    const path = join(dir, "page.wav");
    await wav(path);
    const result: TranscribeResult = await provider().transcribe({ path, tmpDir: dir, dialogueWindow: {} });
    expect(result.segments[0]?.words[0]?.text).toBe("Um.");
    expect(Object.fromEntries(requests[0]!)).toMatchObject({ diarize: "false", infer_speaker_names: "false",
      tag_audio_events: "false", no_verbatim: "false" });
    expect(requests[0]?.has("numbers_format")).toBe(false);
    expect(await readdir(dir)).toEqual(["page.wav"]);
  });

  it("asks for browser sign-in only when Scarlet saved the credential", async () => {
    endpoint({ detail: { message: "private response" } }, 401);
    const path = join(dir, "page.wav");
    await wav(path);
    const input = { path, tmpDir: dir, dialogueWindow: {} };
    const browser = new ElevenLabsProvider({ apiKey: "test-key", browserSignIn: true, model: "batch" });
    await expect(browser.transcribe(input)).rejects.toMatchObject({ browserSignIn: true });
    await expect(provider().transcribe(input)).rejects.toThrow("Check the API key and its permissions.");
  });

  it("aborts a pending upload when the editor disconnects the selected workspace", async () => {
    const { ctx, transcriber, input, checkpoint, save } = await configuredRecording();
    const started = Promise.withResolvers<AbortSignal>();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      await new Request(url, { ...init, duplex: "half" } as RequestInit).formData();
      const signal = init.signal!;
      started.resolve(signal);
      return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }));

    const result = transcriber.transcribe({ ...input, checkpoint });
    const signal = await Promise.race([started.promise, result.then(() => { throw new Error("The request never reached the upload."); })]);
    await disconnectElevenLabs(ctx);
    expect(signal.aborted).toBe(true);
    await expect(result).rejects.toMatchObject({ code: ELEVENLABS_CONNECTION_CHANGED });
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["checkpointed", "uncheckpointed"])("discards a late %s result after another engine replaces the credential", async kind => {
    const { credential, transcriber, input, checkpoint, save } = await configuredRecording();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      await new Request(url, { ...init, duplex: "half" } as RequestInit).formData();
      // A different engine writes the shared library without emitting this engine's local signal.
      await writeFile(credential, "ELEVENLABS_API_KEY=replacement-test-key\n");
      return Response.json({ language_code: "en", language_probability: 1, text: "Hello.", words: [
        { text: "Hello.", start: .1, end: .5, type: "word", logprob: 0 },
      ] });
    }));

    await expect(transcriber.transcribe({ ...input, ...(kind === "checkpointed" && { checkpoint }) }))
      .rejects.toMatchObject({ code: ELEVENLABS_CONNECTION_CHANGED });
    expect(save).not.toHaveBeenCalled();
  });

  it("does not checkpoint a result after another engine changes the transcription provider", async () => {
    const { ctx, transcriber, input, checkpoint, save } = await configuredRecording();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      await new Request(url, { ...init, duplex: "half" } as RequestInit).formData();
      ctx.db.prepare("UPDATE settings SET json = json_set(json, '$.transcription.provider', 'whispercpp') WHERE id = 1").run();
      return Response.json({ language_code: "en", language_probability: 1, text: "", words: [] });
    }));

    await expect(transcriber.transcribe({ ...input, checkpoint })).rejects.toMatchObject({ code: "transcription_settings_changed" });
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps recording checkpoints valid when live dictation is the first and only ElevenLabs option", async () => {
    const { ctx, transcriber } = await configuredRecording();
    const media = { id: "recording", name: "Interview", path: "interview.wav", kind: "audio" as const };
    const initial = await transcriptionIdentity(ctx, media, undefined, transcriber);
    ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: true } } });
    expect(await transcriptionIdentity(ctx, media, undefined, getTranscriptionProvider(ctx)!)).toBe(initial);
  });

  async function batchRecording() {
    const { ctx, credential } = await configuredRecording();
    ctx.repos.settings.update({ transcription: { provider: "elevenlabs", elevenLabs: { labelSpeakers: false } } });
    const project = ctx.repos.projects.insert(createProject("Interview"));
    const asset = ctx.repos.projects.putMedia(project.id, {
      id: "recording", name: "Interview", path: "interview.wav", kind: "audio", duration: 1,
    }, "ready");
    return { ctx, project, asset, credential };
  }

  it.each(["accepted upload", "saved result"])("recovers a cold engine after a crash at %s without uploading again", async stoppedAt => {
    const dataDir = join(dir, "library");
    const recording = join(dir, "interview.wav");
    await wav(recording);
    const childFile = join(dir, "interrupted-transcription.mjs");
    await writeFile(childFile, `
      import { copyFile } from "node:fs/promises";
      import { join } from "node:path";
      import { createApp } from ${JSON.stringify(new URL("../app.ts", import.meta.url).href)};
      import { startTranscription } from ${JSON.stringify(new URL("../services/transcription.ts", import.meta.url).href)};
      import { ElevenLabsProvider } from ${JSON.stringify(new URL("./elevenlabs.ts", import.meta.url).href)};
      import { createProject } from "${new URL("../../../../packages/timeline/dist/index.js", import.meta.url).href}";
      const app = createApp({ dataDir: ${JSON.stringify(dataDir)}, skillsSeedDir: ${JSON.stringify(join(dir, "empty"))},
        env: { ELEVENLABS_API_KEY: "test-key", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" }, log: line => console.error(line) });
      const { ctx } = app;
      ctx.repos.settings.update({ transcription: { provider: "elevenlabs", elevenLabs: { labelSpeakers: false } } });
      const project = ctx.repos.projects.insert(createProject("Interview"));
      ctx.paths.ensureProject(project.id);
      await copyFile(${JSON.stringify(recording)}, join(ctx.paths.media(project.id), "interview.wav"));
      const asset = ctx.repos.projects.putMedia(project.id, {
        id: "recording", name: "Interview", path: "interview.wav", kind: "audio", duration: 1,
      }, "ready");
      let job;
      const ready = () => process.send({ projectId: project.id, mediaId: asset.id, taskId: job.task.id });
      globalThis.fetch = async (url, init) => {
        await new Request(url, { ...init, duplex: "half" }).formData();
        if (${JSON.stringify(stoppedAt)} === "accepted upload") {
          ready();
          return new Promise(() => {});
        }
        return Response.json({ language_code: "fr", language_probability: 1, text: "Bonjour", words: [
          { type: "word", text: "Bonjour", start: 0, end: 1, logprob: 0 },
        ] });
      };
      const transcribe = ElevenLabsProvider.prototype.transcribe;
      ElevenLabsProvider.prototype.transcribe = async function(input) {
        const result = await transcribe.call(this, input);
        ready();
        return new Promise(() => {});
      };
      job = startTranscription(ctx, project.id, asset);
      job.done.catch(error => { process.send({ error: error.message }); process.exitCode = 1; });
    `);
    const child = fork(childFile, [], { execArgv: ["--import", import.meta.resolve("tsx")], stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let output = "";
    child.stderr!.on("data", chunk => { output += chunk; });
    const exited = once(child, "exit");
    let saved: { projectId: string; mediaId: string; taskId: string };
    try {
      const [message] = await Promise.race([
        // A cold Windows child imports the engine and creates a private library before reporting.
        once(child, "message", { signal: AbortSignal.timeout(process.platform === "win32" ? 120_000 : 20_000) }),
        exited.then(() => { throw new Error(`Transcription child stopped early: ${output}`); }),
      ]);
      if (message.error) throw new Error(`${message.error}\n${output}`);
      saved = message as typeof saved;
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    const upload = vi.fn().mockResolvedValue(Response.json({ language_code: "fr", language_probability: 1, text: "Bonjour", words: [
      { type: "word", text: "Bonjour", start: 0, end: 1, logprob: 0 },
    ] }));
    vi.stubGlobal("fetch", upload);
    app = createApp({ dataDir, skillsSeedDir: join(dir, "empty"),
      env: { ELEVENLABS_API_KEY: "test-key", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" }, log: () => {} });
    const { ctx } = app;
    while (ctx.pending.size || ctx.transcriptions.size) {
      await Promise.allSettled([...ctx.pending, ...[...ctx.transcriptions.values()].map(worker => worker.done)]);
    }
    expect(upload).not.toHaveBeenCalled();
    const asset = ctx.repos.projects.getMedia(saved.mediaId)!;
    if (stoppedAt === "saved result") {
      expect(ctx.repos.transcripts.get(asset.transcriptId!)?.segments[0]?.text).toBe("Bonjour");
      expect(ctx.repos.tasks.count("kind = 'transcribe' AND state = 'done'")).toBe(1);
    } else {
      expect(ctx.repos.tasks.get(saved.taskId)).toMatchObject({ state: "failed", error: expect.stringMatching(/charged.*Retry/) });
      expect(ctx.repos.tasks.get(saved.taskId)?.interrupted).toBeUndefined();
      expect(transcribeForDialogue(ctx, saved.projectId, asset)).toBeNull();
      expect(ctx.repos.tasks.count("kind = 'transcribe'")).toBe(1);
      const retry = await app.app.request(`/api/media/${asset.id}/transcribe`, {
        method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(retry.status).toBe(202);
      while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
      expect(upload).toHaveBeenCalledOnce();
      expect(ctx.repos.tasks.count("kind = 'transcribe' AND state = 'done'")).toBe(1);
    }
  }, process.platform === "win32" ? 180_000 : 30_000);

  it("keeps an active paid upload and a delayed import running when live dictation is turned off", async () => {
    const { ctx, project, asset } = await batchRecording();
    ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: true } } });
    const policy = await importTranscriptionPolicy(ctx);
    const accepted = Promise.withResolvers<void>();
    const finishUpload = Promise.withResolvers<Response>();
    let requests = 0;
    const upload = vi.fn(async (url: string, init: RequestInit) => {
      await new Request(url, { ...init, duplex: "half" } as RequestInit).formData();
      if (++requests === 1) {
        accepted.resolve();
        return finishUpload.promise;
      }
      return Response.json({ language_code: "en", language_probability: 1, text: "", words: [] });
    });
    vi.stubGlobal("fetch", upload);
    const active = startTranscription(ctx, project.id, asset);
    ctx.track(active.done.catch(() => null), project.id);
    await accepted.promise;
    const probeStarted = Promise.withResolvers<void>();
    const probe = Promise.withResolvers<Awaited<ReturnType<typeof ctx.render.probeMedia>>>();
    vi.spyOn(ctx.render, "probeMedia").mockImplementation(() => {
      probeStarted.resolve();
      return probe.promise;
    });
    const source = join(dir, "queued.wav");
    await wav(source);
    const importing = ingestMedia(ctx, project, { type: "path", path: source }, { name: "Queued", transcription: policy });
    await probeStarted.promise;
    ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: false } } });
    finishUpload.resolve(Response.json({ language_code: "en", language_probability: 1, text: "", words: [] }));
    probe.resolve({ duration: 1, hasAudio: true, kind: "audio" });
    const queued = await importing;
    await active.done;
    while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
    expect(policy.signal.aborted).toBe(false);
    expect(ctx.repos.settings.transcriptionPolicy().revision).toBe(policy.revision);
    expect(queued.transcriptionOnImport).toBe("elevenlabs");
    expect(queued.transcriptionWorkspaceOnImport).toBe(policy.workspaceRevision);
    expect(ctx.repos.projects.getMedia(asset.id)?.transcriptId).toBeTruthy();
    expect(ctx.repos.projects.getMedia(queued.id)?.transcriptId).toBeTruthy();
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("holds a delayed import for explicit Retry when its authorized workspace changes during preparation", async () => {
    const { ctx, credential } = await configuredRecording();
    ctx.repos.settings.update({ transcription: { elevenLabs: { labelSpeakers: false } } });
    const project = ctx.repos.projects.insert(createProject("Interview"));
    const policy = await importTranscriptionPolicy(ctx);
    const started = Promise.withResolvers<void>();
    const probe = Promise.withResolvers<Awaited<ReturnType<typeof ctx.render.probeMedia>>>();
    vi.spyOn(ctx.render, "probeMedia").mockImplementation(() => {
      started.resolve();
      return probe.promise;
    });
    const upload = vi.fn(async (url: string, init: RequestInit) => {
      const request = new Request(url, { ...init, duplex: "half" } as RequestInit);
      expect(request.headers.get("xi-api-key")).toBe("new-workspace");
      await request.formData();
      return Response.json({ language_code: "en", language_probability: 1, text: "", words: [] });
    });
    vi.stubGlobal("fetch", upload);
    const source = join(dir, "queued.wav");
    await wav(source);
    const importing = ingestMedia(ctx, project, { type: "path", path: source }, { name: "Queued", transcription: policy });
    await started.promise;
    await writeFile(credential, "ELEVENLABS_API_KEY=new-workspace\n");
    probe.resolve({ duration: 1, hasAudio: true, kind: "audio" });
    const queued = await importing;
    while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
    expect(queued.transcriptionWorkspaceOnImport).toBe(policy.workspaceRevision);
    expect(ctx.repos.projects.getMedia(queued.id)?.transcriptId).toBeUndefined();
    expect(ctx.repos.tasks.count("kind = 'transcribe'")).toBe(0);
    expect(upload).not.toHaveBeenCalled();
    await startTranscription(ctx, project.id, queued).done;
    expect(upload).toHaveBeenCalledOnce();
    expect(ctx.repos.projects.getMedia(queued.id)?.transcriptId).toBeTruthy();
  });

  it.each(["pause", "lost worker", "cancellation"])("waits for the editor after a %s between upload and the first saved result", async stop => {
    const { ctx, project, asset } = await batchRecording();
    const sent = Promise.withResolvers<void>();
    const send = vi.fn(async (url: string, init: RequestInit) => {
      await new Request(url, { ...init, duplex: "half" } as RequestInit).formData();
      sent.resolve();
      return new Promise<Response>((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    });
    vi.stubGlobal("fetch", send);
    const job = startTranscription(ctx, project.id, asset);
    await Promise.race([sent.promise, job.done]);
    // Recovering an abandoned claim sees only the durable task, before the old engine can record an error.
    if (stop === "lost worker") recoverTasks(ctx, true, true);
    if (stop === "cancellation") cancelTask(ctx, ctx.repos.tasks.get(job.task.id)!);
    else ctx.transcriptions.get(job.task.id)!.controller.abort();
    await expect(job.done).rejects.toThrow();
    recoverTasks(ctx);
    const saved = ctx.repos.tasks.get(job.task.id)!;
    expect(saved.interrupted).toBeUndefined();
    if (stop === "cancellation") expect(saved.state).toBe("cancelled");
    else expect(saved.error).toMatch(/charged.*Retry/);
    expect(transcribeForDialogue(ctx, project.id, asset)).toBeNull();
    expect(ctx.repos.tasks.count("kind = 'transcribe'")).toBe(1);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["same workspace", "different workspace"])("resumes before upload only in the authorized workspace (%s)", async choice => {
    const { ctx, project, asset, credential } = await batchRecording();
    const requests = endpoint({ language_code: "en", language_probability: 1, text: "", words: [] });
    const job = startTranscription(ctx, project.id, asset);
    ctx.transcriptions.get(job.task.id)!.controller.abort();
    await expect(job.done).rejects.toThrow();
    expect(ctx.repos.tasks.get(job.task.id)?.interrupted).toBe(true);
    if (choice === "different workspace") await writeFile(credential, "ELEVENLABS_API_KEY=other-key\n");
    recoverTasks(ctx);
    await Promise.all([...ctx.transcriptions.values()].map(worker => worker.done));
    if (choice === "different workspace") {
      expect(ctx.repos.tasks.get(job.task.id)?.interrupted).toBeUndefined();
      expect(transcribeForDialogue(ctx, project.id, asset)).toBeNull();
      expect(ctx.repos.tasks.count("kind = 'transcribe'")).toBe(1);
      expect(requests).toHaveLength(0);
    } else {
      expect(ctx.repos.projects.getMedia(asset.id)?.transcriptId).toBeTruthy();
      expect(requests).toHaveLength(1);
    }
  });

  it.each(["unchanged", "invalidated", "live dictation toggled"])("never resends a recording when resuming a saved recognition checkpoint (%s)", async checkpoint => {
    const { ctx, project, asset } = await batchRecording();
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    vi.spyOn(ElevenLabsProvider.prototype, "transcribe").mockImplementationOnce(async input => {
      input.beforeUpload!();
      input.checkpoint!.save(1, { language: "fr", speakerSource: "disabled", segments: [
        { id: "segment", start: 0, end: 1, text: "Bonjour", words: [{ start: 0, end: 1, text: "Bonjour" }] },
      ] }, 1);
      ctx.transcriptions.get(job.task.id)!.controller.abort();
      input.signal!.throwIfAborted();
      throw new Error("The job did not stop");
    });
    const job = startTranscription(ctx, project.id, asset);
    await expect(job.done).rejects.toThrow();
    expect(ctx.repos.tasks.get(job.task.id)?.interrupted).toBe(true);
    if (checkpoint === "invalidated") ctx.repos.settings.update({ transcription: { language: "es" } });
    if (checkpoint === "live dictation toggled") ctx.repos.settings.update({ transcription: { elevenLabs: { liveDictation: true } } });
    recoverTasks(ctx);
    await Promise.allSettled([...ctx.transcriptions.values()].map(worker => worker.done));
    expect(send).not.toHaveBeenCalled();
    if (checkpoint === "invalidated") {
      expect(ctx.repos.tasks.count("kind = 'transcribe' AND state = 'done'")).toBe(0);
      expect(transcribeForDialogue(ctx, project.id, asset)).toBeNull();
    } else {
      const id = ctx.repos.projects.getMedia(asset.id)!.transcriptId!;
      expect(ctx.repos.transcripts.get(id)?.segments[0]?.text).toBe("Bonjour");
      expect(ffmpeg.extractWav).toHaveBeenCalledOnce();
    }
  });

  it.each(["timeout", "server error"])("waits for an explicit Retry after an ambiguous batch %s", async failure => {
    const { ctx, project, asset } = await batchRecording();
    let succeeded = false;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      await new Request(url, { ...init, duplex: "half" } as RequestInit).formData();
      if (succeeded) return Response.json({ language_code: "en", language_probability: 1, text: "", words: [] });
      if (failure === "timeout") throw new Error("fetch failed");
      return Response.json({ detail: "server error" }, { status: 503 });
    });
    vi.stubGlobal("fetch", fetch);

    const failed = startTranscription(ctx, project.id, asset);
    await expect(failed.done).rejects.toThrow(failure === "timeout" ? /timed out|fetch failed/ : /503/);
    const saved = ctx.repos.tasks.get(failed.task.id)!;
    expect(saved.state).toBe("failed");
    expect(saved.interrupted).toBeUndefined();
    expect(saved.retryAfter).toBeUndefined();
    recoverTasks(ctx);
    expect(transcribeForDialogue(ctx, project.id, asset)).toBeNull();
    const prepare = await app!.app.request(`/api/projects/${project.id}/media/${asset.id}/prepare`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "transcript" }),
    });
    expect(prepare.status).toBe(409);
    expect((await prepare.json()).error.message).toMatch(/Retry in Media/);
    expect(ctx.repos.tasks.select("kind = 'transcribe'")).toHaveLength(1);
    expect(fetch).toHaveBeenCalledOnce();

    succeeded = true;
    const retry = startTranscription(ctx, project.id, asset);
    await expect(retry.done).resolves.toMatchObject({ provider: "elevenlabs" });
    expect(retry.task.id).not.toBe(failed.task.id);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
