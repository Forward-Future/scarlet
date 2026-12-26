import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpeakerProgress } from "@scarlet/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { printsModel, random, recording, windowsModel, type Recording } from "./speakerCrew.fixture.js";
import { canShareSpeakers, scratchModels, SpeakerCrew, withQuietFrame } from "./speakerCrew.js";
import { cosine, groupPrints, unit, type GroupedTurn } from "./speakerGrouping.js";
import { runSpeakerWorker } from "./speakerWorker.js";

const require = createRequire(createRequire(import.meta.url).resolve("sherpa-onnx-node"));
const name = `sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
const addon = require(name);

let dir: string;
const file = (path: string) => join(dir, path);
const prints = { plain: {}, coarse: { coarse: true }, gaps: { gaps: true } };
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-speaker-crew-"));
  await writeFile(file("windows.onnx"), windowsModel());
  await writeFile(file("ringing.onnx"), windowsModel({ ringing: true }));
  for (const [kind, options] of Object.entries(prints)) await writeFile(file(`${kind}.onnx`), printsModel(options));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

/** What the installed library itself makes of a recording. */
function library(samples: Float32Array, kind: string, minDurationOn: number, windows = "windows"): GroupedTurn[] {
  const session = { numThreads: 1, provider: "cpu" };
  return addon.offlineSpeakerDiarizationProcess(addon.createOfflineSpeakerDiarization({
    segmentation: { pyannote: { model: file(`${windows}.onnx`), windowShiftRatio: .25 }, ...session }, embedding: { model: file(`${kind}.onnx`), ...session },
    clustering: { numClusters: -1, threshold: .55 }, minDurationOn, minDurationOff: .3,
  }), samples);
}

const crews: SpeakerCrew[] = [];
function crew(samples: Float32Array, kind: string, windows = "windows", sessions = 2) {
  const made = new SpeakerCrew({ addonPath: require.resolve(name), segmentation: file(`${windows}.onnx`), embedding: file(`${kind}.onnx`), samples, sessions, threads: 1, scratch: file(`crew-${crews.length}`) });
  crews.push(made);
  return made;
}
const threads = (made: SpeakerCrew) => (made as unknown as { crew: Array<{ ready: boolean; job?: unknown; worker: { terminate(): Promise<number> } }> }).crew;
/** Stopping a thread inside the library takes this process down, so each has to be at rest first. */
const atRest = (made: SpeakerCrew, session = threads(made)) => vi.waitFor(() => expect(session.every(s => s.ready && !s.job)).toBe(true), { timeout: 30_000, interval: 5 });
const shared = async (samples: Float32Array, kind: string, minDurationOn: number, windows?: string) => {
  const made = crew(samples, kind, windows);
  try { return await made.turns(.55, minDurationOn, .3, () => {}); }
  finally {
    await made.close();
    await Promise.all(threads(made).map(s => s.worker.terminate()));
  }
};

/** 16-bit mono sound at 16 kHz, whose middle samples still say each frame's class. */
function wav(samples: Float32Array) {
  const bytes = Buffer.alloc(44 + samples.length * 2);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + samples.length * 2, 4); bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((x, i) => bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x)) * 32767), 44 + i * 2));
  return bytes;
}

it("shares speaker analysis only with the build of the library it was compared with", () => {
  const compared = { version: "2.0.1", gitSha1: "af2d8d81", onnxruntimeVersion: "1.28.2" };
  expect(canShareSpeakers(compared, "darwin-arm64")).toBe(true);
  for (const system of ["darwin-x64", "win32-x64", "linux-x64", "linux-arm64"]) expect(canShareSpeakers(compared, system)).toBe(false);
  for (const other of [{ version: "2.0.2" }, { gitSha1: "0" }, { onnxruntimeVersion: "1.29.0" }]) expect(canShareSpeakers({ ...compared, ...other }, "darwin-arm64")).toBe(false);
  // An update of the library turns sharing off by itself. Compare it again (this file, and real recordings) before naming the new build.
  if (process.platform === "darwin" && process.arch === "arm64") expect(canShareSpeakers(addon)).toBe(true);
  else expect(canShareSpeakers(addon)).toBe(false);
});

it("refuses a windows model that doesn't end as the one it knows does", () => {
  expect(() => withQuietFrame(Buffer.from("no model"))).toThrow("isn't the one");
  expect(() => withQuietFrame(Buffer.concat([windowsModel(), windowsModel()]))).toThrow("isn't the one");
});

it("joins prints in groups as they come nearer than the threshold, and numbers the groups as they appear", () => {
  const print = (...at: Array<[number, number]>) => { const p = new Float32Array(16); for (const [i, x] of at) p[i] = x; return p; };
  expect(groupPrints([print([3, 2]), print([1, 5]), print([3, 1], [4, .1]), print([1, .5], [2, .1]), print([7, 1])], .55)).toEqual([0, 1, 0, 1, 2]);
  expect(groupPrints([], .55)).toEqual([]);
  expect(groupPrints([print([0, 1])], .55)).toEqual([0]);
  expect(() => groupPrints([new Float32Array(5), new Float32Array(5)], .55)).toThrow("weren't compared");
  // No sound at all has no direction, and is as far from everything as can be.
  expect(cosine(unit(new Float32Array(16)), unit(print([1, 1])), new Float32Array(16))).toBe(0);
});

// These run sherpa-onnx itself, on tiny models made here. Elsewhere sharing is off and there is nothing to compare.
describe.runIf(process.platform === "darwin" && process.arch === "arm64")("the shared work beside the library's own", () => {
  const cases: Array<[string, Partial<Recording>, string?, number?]> = [
    ["one speaker", { people: 1, overlap: 0 }],
    ["two speakers", { people: 2 }],
    ["many speakers", { people: 9, longest: 4 }],
    ["people talking over each other", { people: 4, overlap: .9, silence: 0 }],
    ["hardly any speech", { people: 2, silence: .95, longest: 1 }],
    ["silence", { people: 0, flicker: 0 }],
    ["noise that sounds like voices", { people: 3, flicker: .5 }],
    ["voices equally far apart", { people: 7, longest: 2 }, "coarse"],
    ["voices equally far apart, talked over", { people: 9, overlap: .8, longest: 3 }, "coarse"],
    ["prints that are no numbers", { people: 6 }, "gaps"],
    ["a sample more than one window", { people: 2, samples: 160_001 }],
    ["a sample less than two windows", { people: 2, samples: 199_999 }],
    ["exactly two windows", { people: 2, samples: 200_000 }],
    ["an end on a window", { people: 3, samples: 1_160_000 }],
    ["speech up to the end, and on into the silence after it", { people: 2, silence: 0, ringing: true }],
    ["the same a little past a window", { people: 2, silence: 0, ringing: true, samples: 1_160_498 }],
    ["the same on a window", { people: 2, silence: 0, ringing: true, samples: 1_160_000 }],
    ["no voice long enough to print", { people: 1, silence: .97, longest: .05, flicker: 0 }],
    ["only longer turns kept", { people: 3 }, "plain", 1],
  ];
  it.each(cases)("gives the same turns to the last digit: %s", async (_, options, kind = "plain", minDurationOn = .25) => {
    let turns = 0;
    for (let seed = 1; seed <= 3; seed++) {
      const samples = recording({ samples: 900_000 + Math.floor(random(seed)() * 600_000), people: 2, seed, ...options });
      const windows = options.ringing ? "ringing" : "windows", own = library(samples, kind, minDurationOn, windows);
      expect(await shared(samples, kind, minDurationOn, windows)).toEqual(own);
      turns += own.length;
    }
    if (options.people && options.longest !== .05) expect(turns).toBeGreaterThan(0);
  }, 60_000);

  it("gives the worker the same answer and the same progress, and leaves no files behind", async () => {
    await writeFile(file("talk.wav"), wav(recording({ samples: 1_500_000, people: 4, seed: 5 })));
    const run = async (sessions: number) => {
      const progress: SpeakerProgress[] = [];
      let limited = false;
      const turns = await runSpeakerWorker(file("talk.wav"), file("windows.onnx"), file("plain.onnx"), p => progress.push(p), true, .25,
        { sessions, onLimit: limit => { limited = true; limit(1); limit(sessions); } });
      return { turns, limited, phases: [...new Set(progress.map(p => p.phase))], last: progress.at(-1) };
    };
    const own = await run(1), split = await run(3);
    expect(own.turns.length).toBeGreaterThan(5);
    expect([own.limited, split.limited]).toEqual([false, true]);
    expect(split.turns).toEqual(own.turns);
    // On a busy computer the library's own word that it is grouping can come after the next step has begun, and is left out.
    const steps = ["segmenting", "identifying", "grouping", "matching"];
    expect(split.phases).toEqual(steps);
    expect(own.phases).toEqual(steps.filter(step => step !== "grouping" || own.phases.includes("grouping")));
    expect(await readdir(dir)).not.toContain("talk.wav.windows.onnx");
  }, 60_000);

  it("leaves a short recording to the library", async () => {
    await writeFile(file("short.wav"), wav(recording({ samples: 150_000, people: 2, seed: 3 })));
    let limited = false;
    const own = await runSpeakerWorker(file("short.wav"), file("windows.onnx"), file("plain.onnx"), () => {}, true);
    expect(await runSpeakerWorker(file("short.wav"), file("windows.onnx"), file("plain.onnx"), () => {}, true, .25, { sessions: 4, onLimit: () => { limited = true; } })).toEqual(own);
    expect(limited).toBe(false);
  }, 60_000);

  it("gives up when a session stops, and gives no answer afterwards", async () => {
    const samples = recording({ samples: 4_000_000, people: 3, seed: 8 }), made = crew(samples, "plain");
    await atRest(made);
    // The first has all the work, so the other is at rest when it stops.
    made.limit(1);
    const turns = made.turns(.55, .25, .3, () => {});
    expect(threads(made).map(s => !!s.job)).toEqual([true, false]);
    void threads(made)[1]!.worker.terminate();
    await expect(turns).rejects.toThrow("A speaker session stopped.");
    await expect(made.prints([[0, 16000]], () => {})).rejects.toThrow("A speaker session stopped.");
    expect(await readdir(dir)).not.toEqual(expect.arrayContaining(scratchModels(`crew-${crews.length - 1}`)));
    await made.close();
    await atRest(made, [threads(made)[0]!]);
    await threads(made)[0]!.worker.terminate();
  }, 60_000);

  it("closes only when every session is at rest, one still loading too", async () => {
    const made = crew(recording({ samples: 400_000, people: 2, seed: 4 }), "plain");
    expect(threads(made).some(s => s.ready)).toBe(false);
    await made.close();
    expect(threads(made).every(s => s.ready && !s.job)).toBe(true);
    await Promise.all(threads(made).map(s => s.worker.terminate()));
  }, 60_000);
});
