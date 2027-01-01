import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Change, Timeline } from "../../packages/timeline/src/index.ts";
import type { LoadedCase } from "../src/case.ts";
import { Engine } from "../src/engine.ts";
import type { Evaluation } from "../src/evaluate.ts";
import { readJson } from "../src/paths.ts";
import { runMarkdown, type TrialRow } from "../src/report.ts";
import { wordDigest } from "../../packages/mcp/src/transcript-digest.ts";
import { branchName, DEFAULT_CONFIG, positiveNumber, resolveConfigs, runByKey, runTrial, scorecardGap, selectTrialSkills, trialTranscripts, waitForTask } from "../src/run.ts";
import { cut, lines, media } from "./fixtures.ts";

// A trial waits 10 seconds between its status checks.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => undefined }));

it("defaults to Gemini 4 Neon at medium effort when --configs is omitted", () => {
  expect(DEFAULT_CONFIG).toBe("gemini:gemini-4-neon:medium");
  expect(resolveConfigs(undefined)).toEqual([{ agent: "gemini", model: "gemini-4-neon", effort: "medium" }]);
  expect(resolveConfigs(undefined, "fast")).toEqual([{ agent: "gemini", model: "gemini-4-neon", effort: "medium", serviceTier: "fast" }]);
  expect(resolveConfigs("codex:gpt-6.2-sol:medium,claude:sonnet:high")).toEqual([
    { agent: "codex", model: "gpt-6.2-sol", effort: "medium" },
    { agent: "claude", model: "sonnet", effort: "high" },
  ]);
  expect(resolveConfigs("")).toEqual([]);
});

it("gives repeated trials distinct branches even with long case and model names", () => {
  const caseId = "long-project-name-".repeat(5), stamp = "2026-11-15T10-30-00Z";
  const config = { agent: "codex", model: "long-model-name" };
  const name = branchName(caseId, config, 1, stamp);
  expect(name).toHaveLength(80);
  expect(name).not.toBe(branchName(caseId, config, 2, stamp));
  expect(name).not.toBe(branchName(caseId, { ...config, model: "another-model" }, 1, stamp));
});

it("binds a live trial to the ordered source words and their timing", () => {
  const a = { text: "again", start: 0.1, end: 0.4 };
  const b = { ...a, start: 0.5, end: 0.8 };
  expect(wordDigest([a, b])).not.toBe(wordDigest([b, a]));
  expect(wordDigest([a])).not.toBe(wordDigest([{ ...a, end: 0.41 }]));
  const sha256 = wordDigest([a, b]);
  const expected = [{ mediaId: "cam", count: 2, sha256, frozenSha256: sha256 }];
  const event = { type: "log", text: "", data: { kind: "eval_transcript", mediaId: "cam", count: 2, sha256 } };
  expect(trialTranscripts(expected, expected, [event]).mismatchedMedia).toEqual([]);
  expect(trialTranscripts(expected, expected, []).mismatchedMedia).toEqual(["cam"]);
  const changed = { ...event, data: { ...event.data, sha256: wordDigest([b, a]) } };
  expect(trialTranscripts(expected, expected, [event, changed, event]).mismatchedMedia).toEqual(["cam"]);
});

it("averages only the trials that finished, and still lists the ones that didn't", () => {
  const row = (trial: number, state: string, tokens: number, error?: string): TrialRow =>
    ({ caseId: "interview", config: "claude:default:high", trial, state, headline: { tokens }, error });
  // A trial cancelled for asking a question is scored from the untouched video: few tokens, no clipped words.
  const md = runMarkdown("Run", [row(1, "done", 1000), row(2, "done", 3000), row(3, "cancelled", 10, "ended cancelled")]);
  const cellsOf = (start: string) => md.split("\n").find(line => line.startsWith(start))!.split("|").map(cell => cell.trim());
  const cells = cellsOf("| interview");
  expect(cells[3]).toBe("3 (2)");
  expect(cells[cellsOf("| Case").indexOf("tokens")]).toBe("2000.0 ± 1414.2");
  expect(md).toContain("- interview · claude:default:high · trial 3: ended cancelled");
});

it("refuses a count or a time limit that isn't a positive number, rather than running none or waiting forever", () => {
  expect(positiveNumber("--trials", undefined, 3)).toBe(3);
  expect(positiveNumber("--timeout-min", "90", 120)).toBe(90);
  for (const bad of ["abc", "0", "-5", ""]) expect(() => positiveNumber("--timeout-min", bad, 120)).toThrow(/--timeout-min/);
});

it("can run a renamed custom guide alone on a case that originally used a different guide", () => {
  const available = [{ id: "original", name: "dialogue-pass", version: 4 }, { id: "personal", name: "renamed-guide", version: 7 }];
  const wanted = { instruction: "First cut", skillIds: ["original"], skillNames: ["dialogue-pass"] };
  expect(selectTrialSkills(available, wanted, { exact: ["renamed-guide"], add: [] })).toEqual([available[1]]);
  expect(selectTrialSkills(available, { ...wanted, skillIds: ["personal"], skillNames: ["old-name"] }, { add: [] })).toEqual([available[1]]);
  expect(() => selectTrialSkills([{ ...available[1]!, enabled: false }], wanted, { exact: ["renamed-guide"], add: [] })).toThrow("unavailable");
});

it("keeps the original guide after a rename even if a new guide reuses its old name", () => {
  const renamed = { id: "original", name: "my-cut", version: 2 };
  const replacement = { id: "new", name: "dialogue-pass", version: 1 };
  const wanted = { instruction: "First cut", skillIds: ["original"], skillNames: ["dialogue-pass"] };
  expect(selectTrialSkills([renamed, replacement], wanted, { add: [] })).toEqual([renamed]);
  expect(selectTrialSkills([replacement], wanted, { add: [] })).toEqual([replacement]);
  expect(() => selectTrialSkills([{ ...renamed, enabled: false }, replacement], wanted, { add: [] })).toThrow("disabled");
  expect(() => selectTrialSkills([renamed], { ...wanted, skillIds: ["original", "missing"],
    skillNames: ["dialogue-pass", "cutaway"] }, { add: [] })).toThrow("cutaway");
});

it("refuses to spend tokens on a case whose scorecard would come back mostly empty", () => {
  const carbon = { id: "carbon", media: [media(), { ...media("med_b"), name: "sound check.mov" }], dialogueMedia: ["med_mic"] };
  expect(scorecardGap(carbon)).toMatch(/no published video attached.*2 of 15 lines.*--partial-score/);
  expect(scorecardGap({ ...carbon, reference: { label: "editor", version: "v1" } })).toMatch(/no published video/);
  const published = { rate: 1, finishedWords: 1, matchedWords: 1, addedPassages: 0, addedSeconds: 0, reordered: 0, kept: { med_mic: [{ start: 0, end: 8 }] }, played: [], pieces: [] };
  const reference = { label: "published", published };
  expect(scorecardGap({ ...carbon, reference })).toBeUndefined();
  // Heard in the case, and the published video plays nothing of it.
  expect(scorecardGap({ ...carbon, dialogueMedia: ["med_mic", "med_b"], reference })).toMatch(/plays nothing of.*sound check\.mov.*--partial-score/);
});

describe("a trial waiting for its task", () => {
  // What each request to the engine meets, the last of them over and over: a task in that state, one whose run was cut
  // short and that Scarlet goes on with as another, an engine that is down, or one that takes the request and never answers.
  let answers: string[] = [], cancels = 0;
  const wait = async (...meets: string[]) => {
    answers = meets;
    cancels = 0;
    return (await waitForTask(new Engine("http://127.0.0.1:4700", "test"), "tsk_1", 60_000, () => {})).state;
  };
  beforeEach(() => {
    vi.stubGlobal("fetch", async (url: string, { signal }: RequestInit) => {
      const state = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (state === "down") throw new TypeError("fetch failed");
      if (state === "silent") await new Promise((_, reject) => { signal?.addEventListener("abort", () => reject(signal.reason)); });
      if (url.endsWith("/cancel")) { cancels++; if (state !== "cut short") answers = ["cancelled"]; }
      return Response.json({ task: { id: "tsk_1", ...(state === "cut short" ? { state: "failed", retryTaskId: "tsk_2" } : { state }) }, events: [] });
    });
    // The time a request may take is over at once.
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const limit = new AbortController();
      setTimeout(() => limit.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
      return limit.signal;
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("puts up with status checks the engine misses, and cancels the task before it gives up on one", async () => {
    expect(await wait("running", "down", "running", "down", "silent", "done")).toBe("done");
    expect(cancels).toBe(0);
    // Six checks in a row, and the first tries at the cancel too.
    for (const missed of ["down", "silent"]) {
      expect(await wait("running", ...Array<string>(8).fill(missed), "running")).toBe("cancelled");
      expect(cancels).toBe(1);
    }
    // Never back: nothing more can be done for the task, and the trial says why it ended.
    await expect(wait("running", "down")).rejects.toThrow("fetch failed");
  });

  it("cancels what Scarlet goes on with by itself when the task's run is cut short", async () => {
    expect(await wait("running", "cut short")).toBe("failed");
    expect(cancels).toBe(1);
    // The engine was restarted, which cuts a run short as well: within the checks a trial puts up with, and after them.
    expect(await wait("running", "down", "cut short", "down", "cut short")).toBe("failed");
    expect(cancels).toBe(1);
    expect(await wait("running", ...Array<string>(7).fill("down"), "cut short")).toBe("failed");
    expect(cancels).toBe(1);
  });
});

it("saves the cut a pass left playing, with the cuts it settled as it finished, for its picture to be scored later", async () => {
  const root = mkdtempSync(join(tmpdir(), "eval-run-"));
  vi.stubEnv("SCARLET_EVAL_DATA", root);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const MIC = "med_mic", words = lines(MIC, 10).words!;
    // The pass cut line 2 and staged line 5's cut. Scarlet put that in as the pass finished, which left F playing.
    const timelines: Record<string, Timeline> = { S: cut("S", MIC, [[0, 20]]), A: cut("A", MIC, [[0, 4], [6, 20]]),
      R: cut("R", MIC, [[0, 4], [6, 10], [12, 20]]), F: cut("F", MIC, [[0, 4], [6, 10], [12, 20]]) };
    const change = (c: Partial<Change>) => ({ taskId: "task", state: "approved", ranges: [], noteIds: [], renders: [], ...c }) as Change;
    const changes = [
      change({ id: "saved", intent: "requested", fromVersion: "S", toVersion: "A", cutReasons: [{ start: 4, end: 6, reason: "An earlier take." }] }),
      change({ id: "settled", intent: "suggestion", fromVersion: "A", toVersion: "R", appliedOnto: "A", appliedVersion: "F", ops: [{} as never] }),
    ];
    const project = { id: "prj_test", branch: "main", head: "S", media: [media(MIC)], settings: { fps: 30 } };
    const task = { id: "task", projectId: project.id, kind: "edit", state: "done", instruction: "/dialogue-pass", context: { version: "S" }, changeIds: changes.map(c => c.id) };
    const events = [{ type: "log", text: "", data: { kind: "eval_transcript", mediaId: MIC, count: words.length, sha256: wordDigest(words) } }];
    const engine = {
      tasks: async () => [], project: async () => project, skills: async () => [], transcript: async () => ({ segments: [{ words }] }),
      switchBranch: async () => project, createTask: async () => task, task: async () => ({ task, events }), taskUsage: async () => null,
      change: async (id: string) => changes.find(c => c.id === id), timeline: async (_: string, version: string) => timelines[version],
      reviewDecisions: async () => ({ projectId: project.id, changes: [] }),
    } as unknown as Engine;
    const loaded: LoadedCase = { dir: join(root, "cases", "talk"), evidence: new Map([[MIC, lines(MIC, 10)]]), timeline: () => undefined, scans: () => undefined, origin: () => undefined,
      file: { schema: 1, id: "talk", suite: "capability", createdAt: "", projectId: project.id, fps: 30, media: [media(MIC)], sourceVersion: "S", dialogueMedia: [MIC],
        request: { instruction: "/dialogue-pass", skillIds: [], skillNames: [] } } };
    const dir = join(root, "trial-1");
    const row = await runTrial(engine, loaded, { agent: "sample", model: "sample-model" }, 1, "run", dir, 1000, { add: [] });
    expect(row.error).toBeUndefined();
    expect(readJson<Evaluation>(join(dir, "evaluation.json")).score.versions).toMatchObject({ applied: "A", final: "F" });
    expect(readJson<Timeline>(join(dir, "applied-timeline.json")).version).toBe("F");
  } finally {
    vi.unstubAllEnvs();
    log.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it("runs distinct projects concurrently up to the limit while serializing trials on the same project", async () => {
  const items = [
    { project: "p1", id: "p1-1" },
    { project: "p1", id: "p1-2" },
    { project: "p2", id: "p2-1" },
    { project: "p2", id: "p2-2" },
    { project: "p3", id: "p3-1" },
  ];
  const activeByProject = new Map<string, number>();
  const startedOrder: string[] = [];
  let inFlight = 0, maxInFlight = 0;
  const gates = new Map<string, () => void>();
  const wait = (id: string) => new Promise<void>(resolve => { gates.set(id, resolve); });
  const promise = runByKey(items, {
    key: x => x.project,
    concurrency: 2,
    run: async x => {
      const n = (activeByProject.get(x.project) ?? 0) + 1;
      expect(n, `${x.project} overlapped`).toBe(1);
      activeByProject.set(x.project, n);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      startedOrder.push(x.id);
      await wait(x.id);
      inFlight--;
      activeByProject.set(x.project, 0);
      return x.id;
    },
    shouldStopKey: id => id === "p1-1",
  });
  await Promise.resolve();
  expect(startedOrder).toEqual(["p1-1", "p2-1"]);
  gates.get("p1-1")!();
  for (let i = 0; i < 4; i++) await Promise.resolve();
  // p1 stopped after p1-1, so p3-1 starts next instead of p1-2.
  expect(startedOrder).toEqual(["p1-1", "p2-1", "p3-1"]);
  gates.get("p2-1")!();
  gates.get("p3-1")!();
  for (let i = 0; i < 4; i++) await Promise.resolve();
  gates.get("p2-2")!();
  expect(await promise).toEqual(["p1-1", "p2-1", "p2-2", "p3-1"]);
  expect(maxInFlight).toBe(2);
});
