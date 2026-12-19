import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { evidencePath, scanPath, timelinePath } from "../src/case.ts";
import { againstBase, baseRow, classProblem, entryProblem, judge, partAt, runChecks, type BoardRow, type Entry } from "../src/ledger.ts";
import { flagsOf } from "../src/leftovers.ts";
import type { MediaEvidence } from "../src/metrics.ts";
import { caseDir, writeJson } from "../src/paths.ts";
import type { ReplayResult } from "../src/replay.ts";
import { ledgerPct } from "../src/scorecard.ts";
import { cut, lines, media } from "./fixtures.ts";

const M = "med_a";
const words = ["so", "the", "the", "plan", "works"].map((text, i) => ({ text, start: i, end: i + 0.8 }));
const evidence = new Map([[M, { mediaId: M, words } as unknown as MediaEvidence]]);

/** A replayed part that keeps the recording 0–5 s less `removed`, and stages `staged`. */
function part(removed: Array<[number, number]>, opts: { staged?: Array<[number, number]>; outcome?: ReplayResult["outcome"]; cut?: [number, number] } = {}): ReplayResult {
  const kept: Array<{ start: number; end: number }> = [];
  let at = 0;
  for (const [s, e] of [...removed].sort((a, b) => a[0] - b[0])) { if (s > at) kept.push({ start: at, end: s }); at = e; }
  if (at < 5) kept.push({ start: at, end: 5 });
  const cut = opts.cut ?? removed[0] ?? opts.staged?.[0];
  return {
    outcome: opts.outcome ?? "ready",
    left: { kept: { [M]: kept }, removed: { [M]: removed.map(([start, end]) => ({ start, end })) }, staged: (opts.staged ?? []).map(([start, end]) => ({ mediaId: M, start, end })) },
    cuts: cut ? [{ index: 0, mediaId: M, submitted: { start: cut[0], end: cut[1] }, replay: { tier: "applied", start: cut[0], end: cut[1] } }] : [],
  } as unknown as ReplayResult;
}

describe("judge", () => {
  const plays = { plays: "so the plan works", mediaId: M, start: 0, end: 5 };

  it("reads what the edit plays in the part that decides the spot", () => {
    expect(judge(plays, [part([[1, 2]])], evidence)).toMatchObject({ ok: true });
    expect(judge(plays, [part([[0, 2]])], evidence)).toEqual({ ok: false, detail: 'wrong; plays "the plan works"' });
  });

  it("takes the last part the code saves, leaving one it sends back to the model to the model", () => {
    const sentBack = part([[0, 2]], { outcome: "needsRevision" });
    expect(judge(plays, [part([[1, 2]]), sentBack], evidence).ok).toBe(true);
    expect(judge(plays, [sentBack], evidence)).toEqual({ ok: false, detail: "every request here goes back to the model: only a model pass can show what plays" });
    expect(partAt([part([[1, 2]]), part([[0, 1]])], { mediaId: M, start: 0, end: 5 })?.left.removed[M]).toEqual([{ start: 0, end: 1 }]);
  });

  it("accepts an ask only where it is allowed and approving it plays the right words", () => {
    const asked = [part([], { staged: [[1, 2]] })];
    expect(judge(plays, asked, evidence).ok).toBe(false);
    expect(judge({ ...plays, accept: ["right", "asked"] }, asked, evidence).ok).toBe(true);
    expect(judge({ ...plays, accept: ["right", "asked"] }, [part([], { staged: [[0, 2]] })], evidence).ok).toBe(false);
  });

  it("checks the first request that places an edge near the spot, or every one", () => {
    const edge = { edge: { mediaId: M, near: 2.1, min: 1.95, max: 2.12 } };
    const first = part([], { staged: [[2.05, 4]] }), later = part([[2.3, 4]]);
    expect(judge(edge, [first, later], evidence)).toEqual({ ok: true, detail: "edge at 2.05 staged" });
    expect(judge({ edge: { ...edge.edge, every: true } }, [first, later], evidence)).toEqual({ ok: false, detail: "edge at 2.30 applied (wanted 1.95–2.12)" });
    expect(judge(edge, [part([[3, 4]])], evidence)).toEqual({ ok: false, detail: "no edge placed within 0.3 s of 2.10" });
  });

  it("fails a stretch any part takes out without the editor", () => {
    const spot = { notApplied: { mediaId: M, start: 3, end: 4 } };
    expect(judge(spot, [part([[1, 2]]), part([], { staged: [[3, 4]] })], evidence)).toEqual({ ok: true, detail: "nothing applied there" });
    expect(judge(spot, [part([[3.5, 4.5]])], evidence)).toEqual({ ok: false, detail: "applied without the editor: 3.50–4.50" });
  });
});

describe("the scoreboard", () => {
  const entry = (id: string, status: Entry["status"]): Entry => ({ id, reported: "2026-11-18", said: "…", cause: "placement", status, check: { kind: "none", why: "" } });
  const row = (commit: string, results: Record<string, BoardRow["results"][string]["verdict"]>, dirty: string[] = []): BoardRow => ({
    schema: 1, at: "2026-11-18T10:00:00Z", commit, dirty, results: Object.fromEntries(Object.entries(results).map(([id, verdict]) => [id, { verdict, detail: "" }])),
    passes: { c: { removals: 10, applied: 8, review: 1, notCut: 1, moved: 2, appliedEdges: 16, appliedOnSpeech: 1 } },
  });

  it("compares against the latest clean run this checkout builds on", () => {
    const rows = [row("aaa", {}), row("bbb", {}), row("ccc", {}, ["packages/mcp/src/x.ts"]), row("zzz", {})];
    expect(baseRow(rows, c => c !== "zzz")?.commit).toBe("bbb");
  });

  it("compares a command with its supporting check after moving a report to trials", () => {
    const result = { id: "a", verdict: "model" as const, detail: "awaiting trials", ms: 1 };
    const base = row("abc", { a: "pass" });
    const entries = [{ ...entry("a", "fixed"), cause: "model" as const, check: { kind: "trials" as const } }];
    const compare = (verdict: "pass" | "fail") => againstBase(entries, [{ ...result, diagnostic: { verdict, detail: "" } }], {}, base);
    expect(compare("pass")).toContain("- broke: none");
    expect(compare("fail")).toContain("- broke: a (diagnostic)");
  });

  it("says which entries broke, which now pass, and how far each whole pass moved", () => {
    const lines = againstBase([entry("a", "fixed"), entry("b", "open"), entry("c", "fixed")],
      [{ id: "a", verdict: "fail", detail: "", ms: 0 }, { id: "b", verdict: "pass", detail: "", ms: 0 }, { id: "c", verdict: "pass", detail: "", ms: 0 }],
      { c: { removals: 10, applied: 9, review: 0, notCut: 1, moved: 2, appliedEdges: 18, appliedOnSpeech: 1 } },
      row("abcdef12", { a: "pass", b: "fail" }));
    expect(lines).toEqual([
      "Fixed before and failing now: a.",
      "Against abcdef12 (2026-11-18T10:00):",
      "- broke: a",
      "- now pass: b",
      "- new entries: c",
      "- whole pass c: applied 8→9, review 1→0, appliedEdges 16→18",
    ]);
  });
});

describe("an entry's class", () => {
  const entry = (extra: Partial<Entry>): Entry => ({ id: "x", reported: "2026-11-21", said: "it", cause: "model", status: "open", check: { kind: "none", why: "-" }, ...extra });

  it("is required on a dialogue report from the day classes began, and says what's missing", () => {
    expect(classProblem(entry({}), "dialogue")).toContain("name the kind of mistake");
    expect(classProblem(entry({ reported: "2026-11-20" }), "dialogue")).toBeUndefined();
    expect(classProblem(entry({}), "picture")).toBeUndefined();
    expect(classProblem(entry({ class: { family: "restart", before: { count: 166, perTenMin: 11.6, at: "2026-11-21" } } }), "dialogue")).toBeUndefined();
    expect(classProblem(entry({ class: { family: "restart" } as never }), "dialogue")).toContain("needs its count when reported");
    expect(classProblem(entry({ class: { family: "none", noSweep: "" } }), "dialogue")).toContain("noSweep");
    expect(classProblem(entry({ class: { family: "none", noSweep: "an editor note reads like any line" } }), "dialogue")).toBeUndefined();
    expect(classProblem(entry({ class: { family: "pacing" } as never }), "dialogue")).toContain("not a family");
  });
});

describe("an entry's check", () => {
  const entry = (extra: Partial<Entry>): Entry => ({ id: "x", reported: "2026-11-21", said: "it", cause: "placement", status: "open", check: { kind: "none", why: "-" }, ...extra });
  const replay = { kind: "replay" as const, case: "c", expect: [{ notApplied: { mediaId: "m", start: 0, end: 1 } }] };

  it("checks a model's mistake with model passes, never by replaying its requests through Scarlet's code", () => {
    expect(entryProblem(entry({ cause: "model", check: replay }))).toContain("checked by trials");
    expect(entryProblem(entry({ cause: "model", check: { kind: "command", run: "true" } }))).toContain("checked by trials");
    expect(entryProblem(entry({ cause: "model", check: { kind: "trials" } }))).toBeUndefined();
    expect(entryProblem(entry({ cause: "placement", check: replay }))).toBeUndefined();
  });

  it("reports supporting checks separately and flags a broken one without grading a model", async () => {
    const probe = (id: string, run: string) => entry({ id, cause: "model", status: "fixed",
      check: { kind: "trials", last: "Awaiting a trial", diagnostic: { kind: "command", run } } });
    const cases = [probe("ok", "exit 0"), probe("broken", "exit 1")];
    expect(entryProblem(probe("empty", "  "))).toContain("command");
    const { results } = await runChecks(cases);
    expect(results).toMatchObject([
      { id: "ok", verdict: "model", detail: "Awaiting a trial", diagnostic: { verdict: "pass" } },
      { id: "broken", verdict: "model", detail: "Awaiting a trial", diagnostic: { verdict: "fail" } },
    ]);
    expect(againstBase(cases, results, {}, undefined)[0]).toContain("broken");
  });

  it("retires an entry only with a reason, and keeps a retired replay of a model's mistake as history", () => {
    expect(entryProblem(entry({ status: "retired" }))).toContain("says why");
    expect(entryProblem(entry({ status: "retired", retired: "rule taken out; Sol Medium passes without it" }))).toBeUndefined();
    expect(entryProblem(entry({ cause: "model", check: replay, status: "retired", retired: "the block it checked is gone" }))).toBeUndefined();
    expect(entryProblem(entry({ status: "closed" as never }))).toContain("fixed, open or retired");
  });

  it("never runs a retired entry's check, so the scorecard's past mistakes don't count it as failing", async () => {
    const { results } = await runChecks([entry({ id: "kept", status: "fixed", check: { kind: "command", run: "exit 0" } }),
      entry({ id: "gone", status: "retired", retired: "the rule was taken out", check: { kind: "command", run: "exit 1" } })]);
    expect(results.map(r => r.id)).toEqual(["kept"]);
    expect(ledgerPct(results)).toEqual({ pct: 100, pass: 1, checked: 1 });
  });

  it("says a cut isn't applied where the code refuses it, and can't say so where the request was never replayed", async () => {
    const root = mkdtempSync(join(tmpdir(), "ledger-cases-"));
    vi.stubEnv("SCARLET_EVAL_DATA", root);
    try {
      const source = cut("source", "mic", [[0, 8]]);
      source.tracks = source.tracks.filter(t => t.id === "cam");
      /** An entry on a stored pass whose one request takes out the pause between two lines, 1.5–2.5 s. */
      const pass = (id: string, plan: { version?: string; range?: { start: number; end: number } }): Entry => {
        const dir = caseDir(id), input = { version: "source", cuts: [{ kind: "pause", start: 1.6, end: 2.4, decision: "cut", reason: "Dead air." }], ...plan };
        writeJson(join(dir, "case.json"), { schema: 1, id, suite: "regression", createdAt: "", projectId: source.projectId, fps: 30, sourceVersion: "source",
          media: [media("mic", 8)], dialogueMedia: ["mic"], request: { instruction: "/dialogue-pass", skillIds: [], skillNames: [] }, origin: { taskId: "task" } });
        writeJson(join(dir, "origin", "task.json"), {
          task: { id: "task", projectId: source.projectId, kind: "edit", state: "done", changeIds: [], instruction: "/dialogue-pass", context: { version: "source" } },
          events: [{ type: "tool", text: "", data: { tool: "scarlet.dialogue_apply_cuts", input } }] });
        writeJson(join(dir, "origin", "changes.json"), []);
        writeJson(timelinePath(dir, "source"), source);
        writeJson(evidencePath(dir, "mic"), lines("mic", 4));
        writeJson(scanPath(dir, "mic"), { scans: [{ mediaId: "mic", fingerprint: "test", source: "engine", coverage: 1, audioStream: 0, pages: [] }], waveforms: {} });
        return entry({ id, status: "fixed", check: { kind: "replay", case: id, expect: [{ notApplied: { mediaId: "mic", start: 1.7, end: 2.3 } }] } });
      };
      const { results } = await runChecks([pass("applied", {}), pass("refused", { range: { start: 4, end: 8 } }), pass("not-stored", { version: "gone" })]);
      expect(results.map(r => [r.id, r.verdict, r.detail])).toEqual([
        ["applied", "fail", expect.stringContaining("applied without the editor")],
        ["refused", "pass", "nothing applied there"],
        ["not-stored", "error", expect.stringContaining("no timeline for gone")],
      ]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the sweep of an edit", () => {
  const M = "med_s";
  // One word a second, 0.6 s long; "realistic." ends a sentence.
  const said = "so perfect so perfectly realistic. everything looks good and the cube is solved now we start".split(" ");
  const words = new Map([[M, said.map((text, i) => ({ text, start: i, end: i + 0.6, endsSentence: text.endsWith(".") }))]]);
  const clip = (sourceIn: number, sourceOut: number, timelineIn: number) => ({ mediaId: M, sourceIn, sourceOut, timelineIn });

  it("flags each kind of mistake where the edit plays it", () => {
    // Plays 0-6.8 ("so perfect so perfectly realistic everything"), then 9.9-16.7 ("cube is solved now we start" from mid "the").
    const { flags } = flagsOf([{ kind: "audio", clips: [clip(0, 6.8, 0), clip(9.9, 16.7, 6.8)] }], words);
    const kinds = new Set(flags.map(f => f.family));
    expect(flags.find(f => f.family === "restart")).toMatchObject({ cutOffOnly: true, at: 0 });
    // 0.2 s after "everything" ends at 6.6: not late. The next piece starts 0.1 s before "cube".
    expect(kinds.has("lateCut")).toBe(false);
    expect(kinds.has("brokenSentence")).toBe(true);
  });

  it("flags a cut that starts late, a voice that comes in late, an edge inside a word and dead air", () => {
    // "looks" ends 0.35 s before the first join; "cube" starts 0.35 s after it; the second join ends inside "solved";
    // the last piece starts 2.65 s after the second piece ends, with no word between.
    const { flags } = flagsOf([{ kind: "audio", clips: [clip(0, 6.95, 0), clip(9.65, 12.3, 6.95), clip(13.5, 15, 11.5)] }], words);
    const at = (family: string) => flags.filter(f => f.family === family).map(f => f.at);
    expect(at("lateCut")).toEqual([6.95]);
    expect(at("lateVoice")).toEqual([6.95]);
    expect(at("edgeInWord")).toEqual([]);
    expect(at("deadAir")).toHaveLength(1);
    // Touching pieces: the edge inside "solved" is a join.
    expect(flagsOf([{ kind: "audio", clips: [clip(9.65, 12.3, 0), clip(13.5, 15, 2.65)] }], words).flags.filter(f => f.family === "edgeInWord").map(f => f.at)).toEqual([2.65]);
  });

  // An interview's clips carried their dialogue in the picture's clip, and the sweep read them as edits with no
  // dialogue (2026-11-30).
  it("reads the dialogue a picture's own sound plays, and not a picture whose sound is off", () => {
    const pieces = [clip(0, 6.8, 0), clip(9.9, 16.7, 6.8)];
    const onTrack = flagsOf([{ kind: "audio", clips: pieces }], words);
    expect(flagsOf([{ kind: "video", clips: pieces }], words)).toEqual(onTrack);
    // Long-form edits play the picture silent beside its dialogue track: the words count once.
    expect(flagsOf([{ kind: "video", clips: pieces.map(c => ({ ...c, volume: 0 })) }, { kind: "audio", clips: pieces }], words)).toEqual(onTrack);
    expect(flagsOf([{ kind: "video", clips: pieces.map(c => ({ ...c, volume: 0 })) }], words)).toEqual({ flags: [], minutes: 0 });
  });

  it("hears a passage each time it plays, and one a camera and a microphone play together once", () => {
    const dead = (tracks: Parameters<typeof flagsOf>[0]) => flagsOf(tracks, words).flags.filter(f => f.family === "deadAir");
    // “everything looks good and” opens the video, then the whole recording plays with it in its place.
    const opened = [clip(4.9, 8.9, 0), clip(0, 16.7, 4)];
    expect(dead([{ kind: "audio", clips: opened }])).toEqual([]);
    // “good” is taken out of the recording the second time, and 2 s of quiet put in its place.
    expect(dead([{ kind: "audio", clips: [clip(4.9, 8.9, 0), clip(0, 6.8, 4), clip(7.9, 16.7, 12.8)] }]).map(f => f.at)).toEqual([10]);
    const once = flagsOf([{ kind: "audio", clips: opened }], words).flags.filter(f => f.family === "restart");
    expect(flagsOf([{ kind: "video", clips: opened }, { kind: "audio", clips: opened }], words).flags.filter(f => f.family === "restart")).toEqual(once);
  });
});
