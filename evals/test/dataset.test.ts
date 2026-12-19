import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Change, Timeline } from "../../packages/timeline/src/index.ts";
import { buildCase } from "../src/dataset.ts";
import type { Engine } from "../src/engine.ts";
import { cut, lines, media } from "./fixtures.ts";

it("labels the cuts of every part a pass saved, each from the version that part started on", async () => {
  const root = mkdtempSync(join(tmpdir(), "eval-dataset-"));
  vi.stubEnv("SCARLET_EVAL_DATA", join(root, "evals"));
  vi.stubEnv("SCARLET_APP_SUPPORT", root);
  try {
    const MIC = "med_mic";
    // Line 2 came out first. Line 8 came out next, at 14–16 s of what the first part left.
    const timelines: Record<string, Timeline> = { S: cut("S", MIC, [[0, 20]]), A: cut("A", MIC, [[0, 4], [6, 20]]), B: cut("B", MIC, [[0, 4], [6, 16], [18, 20]]) };
    const part = (id: string, fromVersion: string, toVersion: string, start: number, createdAt: string) => ({ id, taskId: "task", intent: "requested", state: "approved",
      fromVersion, toVersion, createdAt, ranges: [], noteIds: [], renders: [], cutReasons: [{ start, end: start + 2, reason: "An earlier take." }] }) as unknown as Change;
    const changes = [part("first", "S", "A", 4, "2026-12-01T10:00:00Z"), part("second", "A", "B", 14, "2026-12-01T10:05:00Z")];
    const task = { id: "task", projectId: "prj_test", kind: "edit", state: "done", instruction: "/dialogue-pass", context: { version: "S", skillIds: [] }, changeIds: changes.map(c => c.id) };
    const engine = {
      project: async () => ({ id: "prj_test", media: [media(MIC)], settings: { fps: 30 } }), skills: async () => [], task: async () => ({ task, events: [] }), taskUsage: async () => null,
      change: async (id: string) => changes.find(c => c.id === id), timeline: async (_: string, version: string) => timelines[version],
      transcript: async () => ({ segments: [{ words: lines(MIC, 10).words }] }), waveform: async () => ({ from: 0, to: 20, peaks: [], rms: [] }),
    } as unknown as Engine;
    const { file } = await buildCase(engine, { projectId: "prj_test", fromTask: "task", referenceDecisions: true, id: "two-parts" });
    expect(file.reference!.labels).toEqual([
      { mediaId: MIC, start: 4, end: 6, label: "cut", origin: "applied#0" },
      { mediaId: MIC, start: 16, end: 18, label: "cut", origin: "applied.2#0" },
    ]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
