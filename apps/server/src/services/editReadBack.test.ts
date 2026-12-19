import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { CLASSES, SAMPLE_RATE } from "../transcribe/ctcAlign.js";
import { EmissionFile } from "../transcribe/emissions.js";
import { getReadBackProvider, type TranscribeInput, type TranscriptionProvider } from "../transcribe/index.js";
import { bundledWhisperModel } from "../transcribe/localModel.js";
import { pcmWavHeader } from "../transcribe/wordAlign.js";
import { whisperLane } from "./audioWork.js";
import { proposeChange } from "./changes.js";
import { editorFirst } from "./editorFirst.js";
import { compareReadBack, matchWords, readBackJoins, unreadPlaybackReason, type ExpectedWord, type ReadBackSide } from "./editReadBack.js";
import * as machine from "./machine.js";
import { emissionStore } from "./recordingAudio.js";
import { createTask } from "./tasks.js";

// Two Whisper runs at once need a computer with the memory for it, which a test runner may not have.
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), totalmem: () => 64 * 1024 ** 3 }));

/** Words read as text, a third of a second each from `at`, as either reading gives them. */
const said = (text: string, at = 0) => text.split(" ").map((t, i) => ({ text: t, start: at + i * .3, end: at + i * .3 + .25 }));

/** Write a valid 16 kHz mono silent WAV of `seconds` length. */
function writeSilentWav(path: string, seconds: number) {
  const data = Buffer.alloc(Math.round(seconds * SAMPLE_RATE) * 2);
  writeFileSync(path, Buffer.concat([pcmWavHeader(data.length), data]));
}

describe("reading the finished edit back", () => {
  const dirs: string[] = [];
  const apps: ScarletApp[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (apps.length) await apps.pop()!.ctx.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function setupApp(env: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "scarlet-readback-"));
    dirs.push(dir);
    const app = createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env, log: () => {} });
    apps.push(app);
    return { dir, app };
  }

  it("lists a join that plays other words than the transcript says", () => {
    // The transcript put a burst of retakes 7 s late; the sign-off after the sponsor read played half a sentence.
    const expected = [...said("for you to also review it.", 0), ...said("lot we're gonna open math a lot of", 3)];
    const heard = [...said("for you to also review it,", 0), ...said("that we have today are going to need to be", 3)];
    expect(compareReadBack(expected, heard, 3, 6)).toMatchObject({ differs: true, missing: ["lot", "we're"], extra: ["that", "we", "have", "today"] });
  });

  it("passes how two transcriptions of one sound differ: spellings, figures, a word dropped at the edge", () => {
    expect(compareReadBack(said("people are so worried about it. And I'm gonna share my opinion"), said("people are so worried about it and I'm going to share my opinion"), 1.8, 4).differs).toBe(false);
    expect(compareReadBack(said("cryptography is solved. Here's Nadem Kobaysi."), said("cryptography is solved? Here's Natam Kobayese."), .9, 2).differs).toBe(false);
    expect(compareReadBack(said("behind it at sixty-five point seven. we don't have deep sweet"), said("behind it at 65.7 we don't have deep sui"), 2.1, 4).differs).toBe(false);
    expect(compareReadBack(said("can also be an incredible good. and one other thing is"), said("be an incredible good. And one of the thing is", .6), 1.8, 3).differs).toBe(false);
    // Whisper reading a short stretch alone can drop its first words: nothing else was heard in their place.
    expect(compareReadBack(said("Here's Charles Hawkinson who is a co-founder of"), said("who is a co-founder of", .9), .9, 3).differs).toBe(false);
  });

  it("matches the same words in two readings, a cut-off start with its word", () => {
    expect(matchWords(["we", "goi", "going", "to"], ["we", "going", "to"])).toMatchObject({ inA: new Set([0, 1, 3]), inB: new Set([0, 1, 2]) });
    // “we” is a word of its own, not the start of “were”.
    expect(matchWords(["were"], ["we"]).inA.size).toBe(0);
  });

  it("batches joins, deduplicates and caches readings, forwards language, and respects the time cap", async () => {
    const { app } = setupApp();
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("ReadBack"));
    ctx.paths.ensureProject(project.id);
    writeSilentWav(join(ctx.paths.media(project.id), "mic.wav"), 80);
    ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic.wav", path: "mic.wav", kind: "audio", hasAudio: true, duration: 80, hash: "h-readback-1" }, "ready");
    ctx.repos.transcripts.put({ id: "trs_es", projectId: project.id, mediaId: "mic", language: "es", segments: [] });
    const fullProject = ctx.repos.projects.get(project.id)!;

    const calls: TranscribeInput[] = [];
    const mockProvider: TranscriptionProvider = {
      name: "whispercpp",
      localModel: "whispercpp",
      modelLabel: "test-readback-model",
      async transcribe(input) {
        calls.push(input);
        // Window 0 starts at 1.0 s (SPACER), join at 1.0 + 3.0 = 4.0 s. Return mismatched words after the join.
        const words = [...said("for you to also review it", 1.1), ...said("that we have today are going to need", 4.05)];
        return { segments: [{ id: "s1", start: 1.1, end: 6.5, text: words.map(w => w.text).join(" "), words }] };
      },
    };
    const out: ReadBackSide = { mediaId: "mic", clipId: "c1", trackId: "a1", timelineStart: 0, timelineEnd: 4, source: { start: 0, end: 4 } };
    const inn: ReadBackSide = { mediaId: "mic", clipId: "c2", trackId: "a1", timelineStart: 4, timelineEnd: 10, source: { start: 20, end: 26 } };
    const expected: ExpectedWord[] = [
      ...said("for you to also review it.", 1.1).map(w => ({ said: w.text, start: w.start, end: w.end, clip: "c1" })),
      ...said("lot we're gonna open math a lot", 4.05).map(w => ({ said: w.text, start: w.start, end: w.end, clip: "c2" })),
    ];
    // Duplicate join in the same call is only transcribed once; non-English omits the English verbatim prompt.
    const first = await readBackJoins(ctx, fullProject, [[out, inn], [out, inn]], expected, new AbortController().signal, { provider: mockProvider });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.language).toBe("es");
    expect(calls[0]!.dialogueWindow?.prompt).toBeUndefined();
    expect(first.read).toBe(2);
    expect(first.joins[0]).toMatchObject({ at: 4, missing: ["lot", "we're"], extra: ["that", "we", "have", "today"] });

    // Second call hits cache with zero new transcriptions.
    const second = await readBackJoins(ctx, fullProject, [[out, inn]], expected, new AbortController().signal, { provider: mockProvider });
    expect(calls).toHaveLength(1);
    expect(second.joins).toHaveLength(1);

    // Budget cap stops before starting a second batch and reports remaining joins in `unread`.
    const many: Array<[ReadBackSide, ReadBackSide]> = Array.from({ length: 12 }, (_, i) => [
      { mediaId: "mic", clipId: `o${i}`, trackId: "a1", timelineStart: i * 10, timelineEnd: i * 10 + 4, source: { start: i * 5 + 1, end: i * 5 + 4 } },
      { mediaId: "mic", clipId: `i${i}`, trackId: "a1", timelineStart: i * 10 + 4, timelineEnd: i * 10 + 8, source: { start: i * 5 + 5, end: i * 5 + 8 } },
    ]);
    const capped = await readBackJoins(ctx, fullProject, many, [], new AbortController().signal, { provider: mockProvider, budgetMs: 0 });
    expect(calls).toHaveLength(2); // Exactly 1 batch ran before budget cut off batch 2.
    expect(capped.read).toBeLessThan(12);
    expect(unreadPlaybackReason(capped.unread)).toMatch(/time cap/);
  });

  it("asks for a recording's language by Whisper's code for it, and leaves unread only the joins of one it can't read", async () => {
    const { app } = setupApp();
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("ReadBackLanguage"));
    ctx.paths.ensureProject(project.id);
    // Three letters from a cloud transcription, the two or three it is saved with now, or Whisper's own. It has none for Irish.
    const codes = { deu: "de", fil: "tl", jav: "jw", jv: "jw", yue: "yue", tl: "tl", jw: "jw" };
    const joins = [...Object.keys(codes), "gle", "ga"].map((language, i): [ReadBackSide, ReadBackSide] => {
      writeSilentWav(join(ctx.paths.media(project.id), `${language}.wav`), 12);
      ctx.repos.projects.putMedia(project.id, { id: language, name: `${language}.wav`, path: `${language}.wav`, kind: "audio", hasAudio: true, duration: 12, hash: `h-readback-${language}` }, "ready");
      ctx.repos.transcripts.put({ id: `trs_${language}`, projectId: project.id, mediaId: language, language, segments: [] });
      return [{ mediaId: language, clipId: "c1", trackId: "a1", timelineStart: i * 10, timelineEnd: i * 10 + 4, source: { start: 0, end: 4 } },
        { mediaId: language, clipId: "c2", trackId: "a1", timelineStart: i * 10 + 4, timelineEnd: i * 10 + 8, source: { start: 6, end: 10 } }];
    });
    const asked = new Set<string | undefined>();
    const provider: TranscriptionProvider = { name: "whispercpp", localModel: "whispercpp", modelLabel: "test-language-model",
      async transcribe({ language }) {
        // whisper-cli refuses any other code.
        if (!language || !Object.values(codes).includes(language)) throw new Error(`unknown language ${language}`);
        asked.add(language);
        return { segments: [] };
      } };
    const { read, unread } = await readBackJoins(ctx, ctx.repos.projects.get(project.id)!, joins, [], new AbortController().signal, { provider });
    expect([...asked].sort()).toEqual(["de", "jw", "tl", "yue"]);
    expect(read).toBe(7);
    expect(unread.map(join => join.at)).toEqual([74, 84]);
    expect(unreadPlaybackReason(unread)).toBe("2 joins are in a language the local model doesn't read.");
  });

  it("confirms multi-join batch mismatches solo to drop Whisper hallucination loops while keeping real mismatches", async () => {
    const { app } = setupApp();
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("ReadBackSolo"));
    ctx.paths.ensureProject(project.id);
    writeSilentWav(join(ctx.paths.media(project.id), "mic.wav"), 80);
    ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic.wav", path: "mic.wav", kind: "audio", hasAudio: true, duration: 80, hash: "h-readback-solo" }, "ready");
    ctx.repos.transcripts.put({ id: "trs_en", projectId: project.id, mediaId: "mic", language: "en", segments: [] });
    const fullProject = ctx.repos.projects.get(project.id)!;

    // Two joins laid in one batch: join 0 is clean audio that suffered a batch Whisper loop; join 1 is a real mismatch.
    const j0Out: ReadBackSide = { mediaId: "mic", clipId: "a1", trackId: "t1", timelineStart: 0, timelineEnd: 3, source: { start: 0, end: 3 } };
    const j0In: ReadBackSide = { mediaId: "mic", clipId: "a2", trackId: "t1", timelineStart: 3, timelineEnd: 6, source: { start: 10, end: 13 } };
    const j1Out: ReadBackSide = { mediaId: "mic", clipId: "b1", trackId: "t1", timelineStart: 20, timelineEnd: 23, source: { start: 30, end: 33 } };
    const j1In: ReadBackSide = { mediaId: "mic", clipId: "b2", trackId: "t1", timelineStart: 23, timelineEnd: 26, source: { start: 40, end: 43 } };
    const expected: ExpectedWord[] = [
      ...said("open source model for the world", 0.5).map(w => ({ said: w.text, start: w.start, end: w.end, clip: "a1" })),
      ...said("today we are launching a preview", 3.1).map(w => ({ said: w.text, start: w.start, end: w.end, clip: "a2" })),
      ...said("for you to also review it", 20.5).map(w => ({ said: w.text, start: w.start, end: w.end, clip: "b1" })),
      ...said("lot we're gonna open math", 23.1).map(w => ({ said: w.text, start: w.start, end: w.end, clip: "b2" })),
    ];
    let callIdx = 0;
    const prompts: Array<string | undefined> = [];
    const mockProvider: TranscriptionProvider = {
      name: "whispercpp",
      localModel: "whispercpp",
      modelLabel: "test-solo-model",
      async transcribe(input) {
        prompts.push(input.dialogueWindow?.prompt);
        callIdx++;
        if (callIdx === 1) {
          // Batch call (starts at 1s and 8s): both joins loop/mismatch in the batch.
          const w0 = [...said("see how it is going to happen", 1.5), ...said("see how it is going to happen", 4.1)];
          const w1 = [...said("for you to also review it", 8.5), ...said("that we have today are going to", 11.1)];
          return { segments: [{ id: "b", start: 1, end: 14, text: "", words: [...w0, ...w1] }] };
        }
        if (callIdx === 2) {
          // Solo confirmation for join 0: plays cleanly!
          const w0 = [...said("open source model for the world", 1.5), ...said("today we are launching a preview", 4.1)];
          return { segments: [{ id: "s0", start: 1, end: 7, text: "", words: w0 }] };
        }
        // Solo confirmation for join 1: still disagrees!
        const w1 = [...said("for you to also review it", 1.5), ...said("that we have today are going to", 4.1)];
        return { segments: [{ id: "s1", start: 1, end: 7, text: "", words: w1 }] };
      },
    };

    const res = await readBackJoins(ctx, fullProject, [[j0Out, j0In], [j1Out, j1In]], expected, new AbortController().signal, { provider: mockProvider });
    expect(callIdx).toBe(3); // 1 batch + 2 solo confirmations
    expect(prompts).toEqual([undefined, undefined, undefined]); // no VERBATIM_PROMPT even on English so -mc 0 stays on
    expect(res.joins).toHaveLength(1);
    expect(res.joins[0]).toMatchObject({ at: 23, missing: ["lot", "we're"], extra: ["that", "we", "have", "today"] });

    // Second check hits the solo-confirmed cache with zero additional transcriptions.
    const cached = await readBackJoins(ctx, fullProject, [[j0Out, j0In], [j1Out, j1In]], expected, new AbortController().signal, { provider: mockProvider });
    expect(callIdx).toBe(3);
    expect(cached.joins).toHaveLength(1);
  });

  /**
   * Fifteen joins of a recording that says another word each second, and a Whisper that hears which second it is played,
   * on a computer with memory to spare and nothing playing.
   */
  function fifteenJoins(hear: (signal: AbortSignal) => Promise<void>) {
    vi.spyOn(machine, "availableMemory").mockReturnValue(32 * 1024 ** 3);
    vi.spyOn(editorFirst, "editorActive").mockReturnValue(false);
    const { app } = setupApp();
    const { ctx } = app;
    const { id } = ctx.repos.projects.insert(createProject("ReadBackPair"));
    ctx.paths.ensureProject(id);
    // Two readings of one word can differ by a letter or two, so no two of these are close.
    const word = (second: number) => String.fromCharCode(97 + second % 26).repeat(3) + String.fromCharCode(97 + Math.floor(second / 26)).repeat(3);
    const pcm = new Int16Array(100 * SAMPLE_RATE).map((_, i) => (Math.floor(i / SAMPLE_RATE) + 1) * 100);
    writeFileSync(join(ctx.paths.media(id), "mic.wav"), Buffer.concat([pcmWavHeader(pcm.byteLength), Buffer.from(pcm.buffer)]));
    ctx.repos.projects.putMedia(id, { id: "mic", name: "mic.wav", path: "mic.wav", kind: "audio", hasAudio: true, duration: 100, hash: id }, "ready");
    const joins = Array.from({ length: 15 }, (_, i): [ReadBackSide, ReadBackSide] => [
      { mediaId: "mic", clipId: `o${i}`, trackId: "a1", timelineStart: i * 10, timelineEnd: i * 10 + 3, source: { start: i * 6, end: i * 6 + 3 } },
      { mediaId: "mic", clipId: `i${i}`, trackId: "a1", timelineStart: i * 10 + 3, timelineEnd: i * 10 + 6, source: { start: i * 6 + 4, end: i * 6 + 7 } },
    ]);
    const expected = joins.flatMap(sides => sides.flatMap(side => [0, 1, 2].map((n): ExpectedWord =>
      ({ said: word(side.source.start + n), start: side.timelineStart + n + .2, end: side.timelineStart + n + .8, clip: side.clipId }))));
    const heard = { calls: 0, now: 0, most: 0 };
    const provider: TranscriptionProvider = {
      name: "whispercpp", localModel: "whispercpp", modelLabel: id, separateWhisperLane: true,
      async transcribe({ path, signal }) {
        heard.calls++;
        heard.most = Math.max(heard.most, ++heard.now);
        const file = readFileSync(path), words: Array<{ text: string; start: number; end: number }> = [];
        try { await hear(signal!); } finally { heard.now--; }
        for (let t = 0; 44 + (t + .5) * SAMPLE_RATE * 2 < file.length; t++) {
          const second = Math.round(file.readInt16LE(44 + (t + .5) * SAMPLE_RATE * 2) / 100) - 1;
          if (second >= 0) words.push({ text: word(second), start: t + .2, end: t + .8 });
        }
        return { segments: [{ id: "s", start: 0, end: 30, text: "", words }] };
      },
    };
    const read = (signal = new AbortController().signal, budgetMs?: number) => readBackJoins(ctx, ctx.repos.projects.get(id)!, joins, expected, signal, { provider, budgetMs });
    return { ctx, heard, read };
  }

  it("listens to two batches of joins at once where there is room for a second Whisper, and gives each join its own words", async () => {
    const both = Promise.withResolvers<void>();
    const { heard, read } = fifteenJoins(async () => {
      if (heard.now === 2) both.resolve();
      await Promise.race([both.promise, new Promise(resolve => setTimeout(resolve, 300))]);
    });
    // Five batches of three. A join given another's words would be read again on its own.
    expect(await read()).toEqual({ joins: [], read: 15, unread: [] });
    expect(heard).toEqual({ calls: 5, now: 0, most: 2 });
  });

  it("listens to one batch at a time while a transcript has the other Whisper", async () => {
    const { ctx, heard, read } = fifteenJoins(() => new Promise(resolve => setTimeout(resolve, 20)));
    const transcript = Promise.withResolvers<void>();
    const running = whisperLane(ctx, true).run({ mediaId: "other", kind: "transcript" }, undefined, () => transcript.promise);
    try {
      expect(await read()).toEqual({ joins: [], read: 15, unread: [] });
      expect(heard).toEqual({ calls: 5, now: 0, most: 1 });
    } finally {
      transcript.resolve();
      await running;
    }
  });

  it("never waits for a transcript that takes the other Whisper while a batch for it is being laid out", async () => {
    const { ctx, heard, read } = fifteenJoins(async () => {});
    const reading = read(), transcript = Promise.withResolvers<void>();
    const running = whisperLane(ctx, true).run({ mediaId: "other", kind: "transcript" }, undefined, () => transcript.promise);
    try {
      expect(await Promise.race([reading, new Promise(resolve => setTimeout(resolve, 5_000, "waiting for the transcript"))]))
        .toEqual({ joins: [], read: 15, unread: [] });
      expect(heard).toEqual({ calls: 5, now: 0, most: 1 });
    } finally {
      transcript.resolve();
      await running;
    }
  });

  it.each([
    ["the editor is playing", () => { vi.spyOn(editorFirst, "editorActive").mockReturnValue(true); }],
    ["there is no memory free for a second model", () => { vi.spyOn(machine, "availableMemory").mockReturnValue(3 * 1024 ** 3); }],
    ["how much memory is free isn't known", () => { vi.spyOn(machine, "availableMemory").mockReturnValue(undefined); }],
  ])("listens to one batch at a time while %s", async (_, now) => {
    const { heard, read } = fifteenJoins(() => new Promise(resolve => setTimeout(resolve, 20)));
    now();
    expect(await read()).toEqual({ joins: [], read: 15, unread: [] });
    expect(heard).toEqual({ calls: 5, now: 0, most: 1 });
  });

  it("starts no batch on either once its time is up", async () => {
    const both = Promise.withResolvers<void>();
    const { heard, read } = fifteenJoins(async () => {
      if (heard.now === 2) both.resolve();
      await both.promise;
      await new Promise(resolve => setTimeout(resolve, 60));
    });
    const { read: joins, unread } = await read(undefined, 50);
    expect(heard).toEqual({ calls: 2, now: 0, most: 2 });
    expect([joins, unread.length]).toEqual([6, 9]);
    expect(new Set(unread.map(join => join.reason))).toEqual(new Set(["time-cap"]));
  });

  it("stops both when one batch can't be heard or the check is stopped, and says why", async () => {
    let calls = 0;
    const other = Promise.withResolvers<void>();
    const failing = fifteenJoins(async signal => {
      if (++calls === 1) {
        await other.promise;
        throw new Error("Whisper stopped.");
      }
      // Whisper reads on until it is told to stop.
      other.resolve();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    });
    const failed = await failing.read();
    expect(failing.heard).toMatchObject({ calls: 2, now: 0 });
    expect(failed).toMatchObject({ joins: [], read: 0 });
    expect(unreadPlaybackReason(failed.unread)).toBe("The edit couldn't be read back: Whisper stopped.");

    const stop = new AbortController();
    const stopped = fifteenJoins(async () => { stop.abort(new Error("The request was stopped.")); });
    await expect(stopped.read(stop.signal)).rejects.toThrow("The request was stopped.");
    expect(stopped.heard.calls).toBeLessThanOrEqual(2);
  });

  it("prefers bundled whisper-cli over CrisperWhisper for read-back when bundled weights are already on disk", async () => {
    const { dir, app } = setupApp();
    const { ctx } = app;
    const crisperDir = join(dir, "models", "crisperwhisper");
    const python = join(crisperDir, "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
    for (const file of [python, join(crisperDir, "crisper_cli.py"), join(crisperDir, "model", "model.safetensors")]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "stub", { mode: 0o755 });
    }
    const cli = join(dir, "whisper-cli");
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
    ctx.whisperCli = cli;
    ctx.whisperCliBundled = true;
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", localModel: "crisperwhisper" } });

    // Without bundled weights on disk, read-back stays on CrisperWhisper rather than triggering a download.
    const withoutBundled = await getReadBackProvider(ctx);
    expect(withoutBundled.provider?.localModel).toBe("crisperwhisper");

    // Once bundled weights exist on disk, read-back switches to fast bundled whisper-cli.
    writeFileSync(join(dir, "models", bundledWhisperModel.name), Buffer.alloc(16));
    vi.spyOn(ctx.whisperModel, "status").mockResolvedValue({ state: "ready" });
    const withBundled = await getReadBackProvider(ctx);
    expect(withBundled.provider?.localModel).toBe("whispercpp");
    expect(withBundled.provider?.modelLabel).toBe(bundledWhisperModel.displayName);
  });

  // Its stand-in for Whisper is a shell script, which Windows can't run: there the audit reads nothing back, and the
  // failure held every Desktop release from #953 (2026-11-30) on.
  it.skipIf(process.platform === "win32")("validates, keeps, and filters readBack findings through /repeat-audit", async () => {
    const { dir, app } = setupApp();
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("AuditReadBack"));
    ctx.paths.ensureProject(project.id);
    const wavPath = join(ctx.paths.media(project.id), "mic.wav");
    writeSilentWav(wavPath, 30);
    const transcript = ctx.repos.transcripts.put({
      id: "trs_rb", projectId: project.id, mediaId: "mic", language: "en", provider: "whispercpp",
      segments: [{
        id: "seg1", start: 0.5, end: 25,
        text: "for you to also review it. lot we're gonna open math a lot",
        words: [...said("for you to also review it.", 1.1), ...said("lot we're gonna open math a lot", 20.05)],
      }],
    });
    ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic.wav", path: "mic.wav", kind: "audio", hasAudio: true, duration: 30, transcriptId: transcript.id, hash: "h-audit-rb" }, "ready");
    const real = realpathSync(wavPath);
    const store = (await EmissionFile.open(await emissionStore(ctx, project.id, real), 30 * SAMPLE_RATE))!;
    try { await store.write(0, new Float32Array(store.frames * CLASSES)); } finally { await store.close(); }

    // Point local whispercpp to a tiny script that writes Whisper JSON disagreeing after the join.
    const fakeCli = join(dir, "fake-whisper.sh");
    const payload = JSON.stringify({
      result: { language: "en", model: "fake-rb-audit" },
      transcription: [{
        offsets: { from: 1100, to: 6500 },
        text: "for you to also review it that we have today are going to need",
        tokens: [...said("for you to also review it", 1.1), ...said("that we have today are going to need", 4.05)]
          .map(w => ({ text: " " + w.text, offsets: { from: Math.round(w.start * 1000), to: Math.round(w.end * 1000) } })),
      }],
    });
    writeFileSync(fakeCli, `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "-of" ]; then out="$2"; shift 2; else shift; fi\ndone\ncat > "$out.json" <<'EOF'\n${payload}\nEOF\n`, { mode: 0o755 });
    const fakeModel = join(dir, "fake.bin");
    writeFileSync(fakeModel, "model");
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", localModel: "custom", whisperCppPath: fakeCli, whisperModelPath: fakeModel } });

    const task = ctx.repos.tasks.put({
      ...createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "/first-cut-dialogue", createdBy: { type: "human", name: "Editor" } }),
      state: "running", startedAt: new Date().toISOString(),
    });
    const version = proposeChange(ctx, localUser(ctx), project.id, {
      intent: "requested", taskId: task.id, description: "Assemble",
      ops: [
        { op: "addClip", trackId: "a1", clip: { id: "a", kind: "media", mediaId: "mic", sourceIn: 0, sourceOut: 4, timelineIn: 0 } },
        { op: "addClip", trackId: "a1", clip: { id: "b", kind: "media", mediaId: "mic", sourceIn: 20, sourceOut: 26, timelineIn: 4 } },
      ],
    }).change.toVersion;

    const postAudit = (body: Record<string, unknown>) => app.app.request(`/api/projects/${project.id}/tasks/${task.id}/repeat-audit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json", "X-Scarlet-Task": task.id, "X-Scarlet-Task-Started-At": task.startedAt! },
      body: JSON.stringify({ version, ...body }),
    });

    const first = await (await postAudit({})).json();
    expect(first.readBack).toHaveLength(1);
    expect(first.readBack[0]).toMatchObject({ at: 4, missing: ["lot", "we're"], extra: ["that", "we", "have", "today"] });

    // Unknown id is rejected; keeping the readBack id clears it and drops remaining by 1.
    expect((await postAudit({ keep: [{ id: "bogus", reason: "nope" }] })).status).toBe(400);
    const kept = await (await postAudit({ keep: [{ id: first.readBack[0].id, reason: "Checked by ear." }] })).json();
    expect(kept.readBack).toBeUndefined();
    expect(kept.remaining).toBe(first.remaining - 1);
  });
});
