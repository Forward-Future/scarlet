import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Ctx, ProjectWork } from "../context.js";
import { editorFirst } from "./editorFirst.js";
import { faceSamples } from "./faces.js";
import { lipSync, lipSyncStretches, mouthOf, talkingStretches, type LipSyncStretch } from "./lipSync.js";

const saved = vi.hoisted(() => [] as string[]);
vi.mock("../util.js", async importOriginal => {
  let saves = 0;
  return { ...await importOriginal<typeof import("../util.js")>(),
    // The first save lands last, as writes queued on a busy disk can.
    atomicWriteFile: vi.fn(async (_path: string, data: string) => {
      await new Promise(resolve => setTimeout(resolve, saves++ === 0 ? 50 : 0));
      saved.push(data);
    }) };
});
// No face in any stretch: each is answered, and kept, as soon as its faces are read.
vi.mock("./faces.js", () => ({ faceSamples: vi.fn(async () => ({ done: true, samples: [] })) }));

describe("lipSyncStretches", () => {
  it("spreads the stretches evenly across a long recording", () => {
    expect(lipSyncStretches(0, 600, 3, 30)).toEqual([{ from: 85, to: 115 }, { from: 285, to: 315 }, { from: 485, to: 515 }]);
  });

  it("splits a range shorter than all the stretches into stretches that cover it", () => {
    expect(lipSyncStretches(10, 70, 6, 30)).toEqual([{ from: 10, to: 40 }, { from: 40, to: 70 }]);
    expect(lipSyncStretches(0, 12, 6, 30)).toEqual([{ from: 0, to: 12 }]);
    expect(lipSyncStretches(5, 5)).toEqual([]);
  });

  it("shifts stretches off silent band midpoints onto active speech when transcript words exist", () => {
    // 3 bands of 200 s each across 0..600 s; speech sits at the start of band 0 (10..55 s), middle of band 1 (285..315 s), and end of band 2 (555..595 s).
    const words = [
      ...Array.from({ length: 45 }, (_, i) => ({ start: 10 + i, end: 10.8 + i })),
      ...Array.from({ length: 30 }, (_, i) => ({ start: 285 + i, end: 285.8 + i })),
      ...Array.from({ length: 40 }, (_, i) => ({ start: 555 + i, end: 555.8 + i })),
    ];
    const picked = talkingStretches(0, 600, words, 3, 30);
    expect(picked[0]!.from).toBeGreaterThanOrEqual(8);
    expect(picked[0]!.to).toBeLessThanOrEqual(56);
    expect(picked[1]).toEqual({ from: 285, to: 315 });
    expect(picked[2]!.from).toBeGreaterThanOrEqual(550);
    expect(picked[2]!.to).toBeLessThanOrEqual(600);

    // If a band already has a valid measured stretch before the transcript arrived, reuse it instead of re-measuring.
    const reused = talkingStretches(0, 600, words, 3, 30, (bandStart, bandEnd, mid) =>
      bandStart === 0 && bandEnd === 200 ? mid : undefined,
    );
    expect(reused[0]).toEqual({ from: 85, to: 115 });
  });
});

describe("mouthOf", () => {
  type Box = [number, number, number, number];
  const frames = (from: number, to: number, ...faces: Array<{ box: Box; yaw?: number }>) =>
    Array.from({ length: (to - from) * 2 }, (_, i) => ({ at: from + i / 2,
      faces: faces.map(f => [...f.box, 0.9, f.yaw ?? 0, 0.5, 0.3] as [number, number, number, number, number, number, number, number]) }));

  it("measures the face in frame most often, at the lower third of its usual box", () => {
    const face = mouthOf([
      ...frames(0, 20, { box: [0.4, 0.2, 0.6, 0.6] }, { box: [0.05, 0.05, 0.1, 0.1] }),
      ...frames(20, 30, { box: [0.42, 0.2, 0.62, 0.6], yaw: 20 }),
    ], 0, 30)!;
    expect(face.seconds).toBe(30);
    expect(face.yaw).toBe(0);
    expect(face.mouth).toEqual([0.43, 0.448, 0.57, 0.632]);
  });

  it("counts only the frames inside the stretch, and finds nothing without a face", () => {
    const face = mouthOf([...frames(0, 50, { box: [0.4, 0.2, 0.6, 0.6] }), ...frames(50, 100)], 40, 70)!;
    expect(face.seconds).toBe(10);
    expect(mouthOf(frames(0, 30), 0, 30)).toBeUndefined();
  });
});

it("keeps every stretch it answered on disk, however its saves land", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-lip-sync-"));
  try {
    writeFileSync(join(dir, "cam.mp4"), "");
    const ctx = { paths: { media: () => dir, waveforms: () => dir }, track: <T>(p: T) => p,
      projectSignal: () => new AbortController().signal, log: () => {} } as unknown as Ctx;
    const media = { id: "med_lipsave", projectId: "prj_1", kind: "video", path: "cam.mp4", duration: 90, width: 1920, height: 1080, fps: 30 } as Parameters<typeof lipSync>[1];
    const result = await lipSync(ctx, media, { count: 3 });
    expect(result.stretches.map(s => s.unmeasured)).toEqual(Array(3).fill("No face is in frame."));
    await vi.waitFor(() => expect(saved.length).toBeGreaterThanOrEqual(3));
    await new Promise(resolve => setTimeout(resolve, 100));
    const onDisk = JSON.parse(saved.at(-1)!) as { stretches: Record<string, LipSyncStretch> };
    expect(Object.keys(onDisk.stretches).sort()).toEqual(["0-30", "30-60", "60-90"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("measuring ahead of any request", () => {
  /** A 10-minute recording, with the signal that stops its project's media work. */
  function setup(id: string) {
    const dir = mkdtempSync(join(tmpdir(), "scarlet-lip-sync-ahead-")), paused = new AbortController();
    writeFileSync(join(dir, "cam.mp4"), "");
    const ctx = { paths: { media: () => dir, waveforms: () => dir }, track: <T>(p: T) => p, log: () => {},
      projectSignal: () => new AbortController().signal } as unknown as Ctx;
    const media = { id, projectId: "prj_1", kind: "video", path: "cam.mp4", duration: 600, width: 1920, height: 1080, fps: 30 } as Parameters<typeof lipSync>[1];
    return { ctx, media, paused, done: () => { vi.mocked(faceSamples).mockReset().mockResolvedValue({ done: true, samples: [] }); rmSync(dir, { recursive: true, force: true }); } };
  }

  it("measures one stretch at a time, giving way to the editor, and a request finds them all measured", async () => {
    const { ctx, media, paused, done } = setup("med_ahead");
    try {
      const read: Array<{ ahead?: boolean; background?: boolean }> = [];
      let now = 0, most = 0;
      vi.mocked(faceSamples).mockImplementation(async (_ctx, _media, _range, opts) => {
        read.push({ ahead: opts?.ahead, background: editorFirst.current()?.() });
        most = Math.max(most, ++now);
        await new Promise(resolve => setTimeout(resolve, 1));
        now--;
        return { done: true, samples: [] };
      });
      const ahead = await lipSync(ctx, media, {}, { ahead: true, signal: paused.signal });
      expect(ahead).toMatchObject({ done: true, stretches: Array(6).fill({ unmeasured: "No face is in frame." }) });
      expect(read).toEqual(Array(6).fill({ ahead: true, background: true }));
      expect(most).toBe(1);
      expect(await lipSync(ctx, media, {})).toEqual(ahead);
      expect(read).toHaveLength(6);
    } finally { done(); }
  });

  it("answers one told to stop once the recording has been let go, and measures no more of it", async () => {
    const { ctx, media, done } = setup("med_stopped"), stop = new AbortController();
    try {
      let letGo = false;
      vi.mocked(faceSamples).mockImplementation(async (_ctx, _media, _range, opts) => {
        // A decoder takes a moment to close the file.
        await new Promise<void>(resolve => opts!.signal!.addEventListener("abort", () => setTimeout(resolve, 20)));
        letGo = true;
        return { done: false, samples: [] };
      });
      const ahead = lipSync(ctx, media, {}, { ahead: true, signal: stop.signal });
      await vi.waitFor(() => expect(faceSamples).toHaveBeenCalledTimes(1));
      stop.abort();
      await ahead;
      expect(letGo).toBe(true);
      expect(faceSamples).toHaveBeenCalledTimes(1);
    } finally { done(); }
  });

  it("keeps its project busy only once a request waits for what it is measuring", async () => {
    const { ctx, media, paused, done } = setup("med_quiet"), tracked: Array<ProjectWork | (() => ProjectWork) | undefined> = [];
    const kinds = () => tracked.map(kind => typeof kind === "function" ? kind() : kind);
    try {
      let answer!: () => void;
      const finding = new Promise<void>(resolve => { answer = resolve; });
      vi.mocked(faceSamples).mockImplementation(async () => { await finding; return { done: true, samples: [] }; });
      ctx.track = (work, _project, kind) => { tracked.push(kind); return work; };
      const ahead = lipSync(ctx, media, { count: 1 }, { ahead: true, signal: paused.signal });
      await vi.waitFor(() => expect(faceSamples).toHaveBeenCalledTimes(1));
      expect(kinds()).toEqual(["unasked"]);
      const request = lipSync(ctx, media, { count: 1 });
      await vi.waitFor(() => expect(kinds()).toEqual(["work"]));
      answer();
      await Promise.all([ahead, request]);
    } finally { done(); }
  });

  it("leaves what a request is measuring to it", async () => {
    const { ctx, media, done } = setup("med_shared"), stop = new AbortController();
    try {
      let answer!: () => void;
      const finding = new Promise<void>(resolve => { answer = resolve; });
      vi.mocked(faceSamples).mockImplementation(async () => { await finding; return { done: true, samples: [] }; });
      const request = lipSync(ctx, media, {});
      await vi.waitFor(() => expect(faceSamples).toHaveBeenCalledTimes(6));
      // Told to stop, it would otherwise hold up a deletion until the request's measuring ends.
      await lipSync(ctx, media, {}, { ahead: true, signal: stop.signal });
      expect(faceSamples).toHaveBeenCalledTimes(6);
      answer();
      expect(await request).toMatchObject({ done: true });
    } finally { done(); }
  });

  it("measures for a request the stretch a pause stopped", async () => {
    const { ctx, media, paused, done } = setup("med_paused");
    try {
      const asked: string[] = [];
      vi.mocked(faceSamples).mockImplementation(async (_ctx, _media, range, opts) => {
        if (!opts?.ahead) { asked.push(`${range.from}-${range.to}`); return { done: true, samples: [] }; }
        await new Promise<void>(resolve => paused.signal.addEventListener("abort", () => resolve()));
        return { done: false, samples: [] };
      });
      const ahead = lipSync(ctx, media, {}, { ahead: true, signal: paused.signal });
      await vi.waitFor(() => expect(faceSamples).toHaveBeenCalledTimes(1));
      // It joins the first stretch, whose faces are now asked for, and measures the others.
      const requests = [lipSync(ctx, media, {}), lipSync(ctx, media, {})];
      await vi.waitFor(() => expect(asked).toEqual(["35-65", "135-165", "235-265", "335-365", "435-465", "535-565"]));
      paused.abort();
      for (const answer of await Promise.all(requests)) expect(answer).toMatchObject({ done: true, stretches: Array(6).fill({ unmeasured: "No face is in frame." }) });
      expect(asked.slice(6)).toEqual(["35-65"]);
      await ahead;
    } finally { done(); }
  });
});
