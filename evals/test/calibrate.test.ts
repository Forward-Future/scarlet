import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { anchorWord, buildSheet, clockOf, endBetweenWords, playedAround, publishedAt, scoreAnswers, type Spot } from "../src/calibrate.ts";
import { evidencePath, timelinePath } from "../src/case.ts";
import { cutDetail } from "../src/cutDetail.ts";
import { caseDir, readJson, writeJson } from "../src/paths.ts";
import { RUBRIC, type Score } from "../src/score.ts";
import { mistakes } from "../src/scorecard.ts";
import { cut, media, recording } from "./fixtures.ts";

describe("calibrate", () => {
  it("finds what a cut plays either side of a source second, across its joins", () => {
    // The cut plays 0–10 and 20–30 of the recording.
    const kept = [{ start: 0, end: 10 }, { start: 20, end: 30 }];
    expect(playedAround(kept, 10)).toEqual([{ start: 6, end: 10 }, { start: 20, end: 24 }]);
    // A second the cut took out plays as the start of the next piece.
    expect(playedAround(kept, 15, 2, 2)).toEqual([{ start: 8, end: 10 }, { start: 20, end: 22 }]);
  });

  it("finds the published second that plays a source second", () => {
    const pieces = [{ mediaId: "m", finalStart: 0, finalEnd: 10, sourceStart: 100, sourceEnd: 110, rate: 1 },
      { mediaId: "m", finalStart: 10, finalEnd: 15, sourceStart: 130, sourceEnd: 135, rate: 1 }];
    expect(publishedAt(pieces, "m", 105)).toBe(5);
    expect(publishedAt(pieces, "m", 120)).toBe(10);
    expect(publishedAt(pieces, "x", 105)).toBeUndefined();
  });

  it("says how many spots of each kind the listener called real, leaving unsure ones out of the share", () => {
    const spot = (id: string, kind: Spot["kind"]): Spot => ({ id, kind, caseId: "c", mediaId: "m", at: 0, end: 0, text: "", scarlet: "" });
    const spots = [spot("a", "midword"), spot("b", "midword"), spot("c", "midword"), spot("d", "control")];
    const result = scoreAnswers(spots, { a: "real", b: "fine", c: "unsure", d: "fine" });
    expect(result.midword).toMatchObject({ spots: 3, real: 1, fine: 1, unsure: 1, realShare: 50 });
    expect(result.control).toMatchObject({ real: 0, realShare: 0 });
    expect(result.wrong!.realShare).toBeNull();
  });

  it("starts both clips on the last word both cuts play before the spot, and ends them between words", () => {
    const words = ["so", "today", "we", "look", "at", "carbon"].map((text, i) => ({ text, start: i, end: i + 0.8 }));
    // Scarlet plays 0–3.9 and 5–6; the editor plays 0–2.9 and 5–6. The spot is Scarlet's join at 3.9.
    const scarlet = [{ start: 0, end: 3.9 }, { start: 5, end: 6 }], editor = [{ start: 0, end: 2.9 }, { start: 5, end: 6 }];
    expect(anchorWord(words, scarlet, editor, 3.9, () => true)!.text).toBe("we");
    expect(anchorWord(words, scarlet, editor, 3.9, t => t < 1)!.text).toBe("so");
    expect(clockOf(scarlet, 5.5)).toBeCloseTo(4.4, 6);
    expect(endBetweenWords([{ start: 1, end: 3.5 }], words)).toEqual([{ start: 1, end: 3.88 }]);
    expect(endBetweenWords([{ start: 1, end: 3.9 }], words)).toEqual([{ start: 1, end: 3.9 }]);
  });

  it("asks about the lines the scorecard counts as cut, not one that still plays from its other take", () => {
    const root = mkdtempSync(join(tmpdir(), "listening-sheet-"));
    vi.stubEnv("SCARLET_EVAL_DATA", root);
    try {
      const said: Array<[number, string]> = [[0.5, "Good morning and thanks for joining us."], [4, "The garden needs water every single day."],
        [8, "The garden needs water every single day."], [12, "Plant the seeds in early spring."], [16, "Never prune them in winter though."], [20, "See you all again next week."]];
      const evidence = recording("mic", 24, said.flatMap(([at, line]) => line.split(" ").map((w, i): [string, number, number] => [w, at + i * 0.4, at + i * 0.4 + 0.35])));
      // Scarlet kept the first saying of the garden line and the editor the second. Scarlet also cut a line said once.
      const scarlet = [{ start: 0, end: 7.5 }, { start: 11.5, end: 15.5 }, { start: 19.5, end: 24 }], editor = [{ start: 0, end: 3.5 }, { start: 7.5, end: 24 }];
      const dir = caseDir("garden"), source = cut("source", "mic", [[0, 24]]);
      writeJson(join(dir, "case.json"), { schema: 1, id: "garden", suite: "regression", createdAt: "", projectId: source.projectId, fps: 30, sourceVersion: "source",
        media: [media("mic", 24)], dialogueMedia: ["mic"], request: { instruction: "", skillIds: [], skillNames: [] },
        reference: { label: "published", published: { rate: 1, finishedWords: 1, matchedWords: 1, addedPassages: 0, addedSeconds: 0, reordered: 0, kept: { mic: editor }, played: [], pieces: [] } } });
      writeJson(timelinePath(dir, "source"), source);
      writeJson(evidencePath(dir, "mic"), evidence);
      mkdirSync(join(root, "media"));
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=24", "-c:a", "aac", join(root, "media", "mic.mp4")]);
      const left = { seconds: 16, kept: { mic: scarlet }, edges: { total: 4, unknown: 0, clippedOnSound: 0 }, detail: cutDetail(evidence.words!, [{ start: 0, end: 24 }], scarlet, editor) };
      const score = { rubric: RUBRIC, trace: { state: "done" }, versions: { source: "source" }, playable: { automatic: left, recommended: left } } as unknown as Score;
      writeJson(join(root, "results", "garden", "evaluation.json"), { caseId: "garden", taskId: "task", score });
      buildSheet([join(root, "results")], join(root, "sheet"), { roots: [root], perVideo: 5, seed: 1 });
      const asked = readJson<Spot[]>(join(root, "sheet", "spots.json")).filter(s => s.kind === "wrong");
      expect(asked.map(s => s.text)).toEqual(["Never prune them in winter though."]);
      expect(asked).toHaveLength(mistakes(score)!.wronglyCut);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
