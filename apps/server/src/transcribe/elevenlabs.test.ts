import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELEVENLABS_CONNECTION_CHANGED } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import * as ffmpeg from "../render/ffmpeg.js";
import { recoverTasks } from "../services/taskRecovery.js";
import { startTranscription } from "../services/transcription.js";
import { ElevenLabsProvider } from "./elevenlabs.js";
import { disconnectElevenLabs } from "./elevenlabsSetup.js";
import { getTranscriptionProvider, type TranscribeInput, type TranscribeResult } from "./index.js";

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

  it.each(["timeout", "server error"])("waits for an explicit Retry after an ambiguous batch %s", async failure => {
    const { ctx } = await configuredRecording();
    ctx.repos.settings.update({ transcription: { provider: "elevenlabs", elevenLabs: { labelSpeakers: false } } });
    const project = ctx.repos.projects.insert(createProject("Interview"));
    const asset = ctx.repos.projects.putMedia(project.id, {
      id: "recording", name: "Interview", path: "interview.wav", kind: "audio", duration: 1,
    }, "ready");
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
    expect(ctx.repos.tasks.select("kind = 'transcribe'")).toHaveLength(1);
    expect(fetch).toHaveBeenCalledOnce();

    succeeded = true;
    const retry = startTranscription(ctx, project.id, asset);
    await expect(retry.done).resolves.toMatchObject({ provider: "elevenlabs" });
    expect(retry.task.id).not.toBe(failed.task.id);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
