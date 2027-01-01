import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Learning, Skill } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import {
  hasEnabledSkill,
  learningCheckContext,
  requireApprovedLearningEdit,
  startDecisionCheck,
  startLearningCheck,
  suggestLearning,
} from "./learnings.js";

const body = (lines: string[]) => lines.map(line => `- ${line}`).join("\n");
const skill = (lines: string[]) => ({ name: "house-rules", description: "House rules", content: `---\nname: house-rules\ndescription: House rules\n---\n\n${body(lines)}\n` }) as Skill;
const rule = (id: string, rule: string, replaces?: string[]) => ({ id, rule, ...(replaces && { replaces }) }) as Learning;
/** The rules a save of `lines` carries, by id. */
const carried = (saved: Skill, lines: string[], approved: Learning[]) =>
  requireApprovedLearningEdit(saved, { description: saved.description, instructions: body(lines) }, approved).map(l => l.id);

it("turns down a save of ten rules about as fast as it takes one", () => {
  const sounds = ["laughs", "sighs", "breaths", "restarts", "countdowns", "greetings", "stumbles", "asides", "coughs", "applause"];
  const passage = (sound: string) => `Cut all ${sound} as soon as they start.`;
  // The skill uses every word of the rules already, as a long one does.
  const said = ["Always handle a pause the way the last video did.", ...sounds.map(passage),
    ...Array.from({ length: 40 }, (_, i) => `Leave ${i + 1} tenths after the speaker makes point ${i + 1} of the list.`)];
  const added = sounds.map(sound => rule(sound, `Always handle ${sound} the way the last video did.`));
  const replacing = sounds.map((sound, i) => ({ ...added[i]!, replaces: [passage(sound)] }));
  const saves = [
    { lines: [...said, ...added.map(l => l.rule)], rules: added },
    { lines: said.map(line => replacing.find(l => l.replaces[0] === line)?.rule ?? line), rules: replacing },
  ];
  for (const { lines, rules } of saves) {
    expect(carried(skill(said), lines, rules)).toEqual(sounds);
    // The engine has one thread: everything the editor does waits while it reads the save. Counted in the work it
    // takes, since the clock also counts what else the computer is busy with.
    const before = process.cpuUsage();
    expect(() => carried(skill(said), lines.map(line => line.replace("Leave 40", "Give 40")), rules)).toThrow("Save the approved wording");
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1_000_000).toBeLessThan(0.5);
  }
});

it("takes a rule the skill already said, one another rule holds, and one left by trimming a passage", () => {
  const said = ["Keep the first laugh.", "Cut every pause, sigh and breath over a second."];
  // Already there, it is left where the skill has it.
  expect(carried(skill(said), [...said, "Never cut a laugh."], [rule("known", "Keep the first laugh."), rule("new", "Never cut a laugh.")])).toEqual(["known", "new"]);
  // A longer rule holds a shorter one, whichever was approved first.
  const short = rule("short", "never cut a laugh"), long = rule("long", "Never cut a laugh or a sigh.");
  for (const approved of [[short, long], [long, short]]) expect(carried(skill(said), [...said, long.rule], approved)).toEqual(approved.map(l => l.id));
  // The passage reads as the rule once the rest of it is taken out.
  expect(carried(skill(said), [said[0]!, "Cut every pause over a second."], [rule("trim", "Cut every pause over a second.", [said[1]!])])).toEqual(["trim"]);
});

describe("learning check lookups", () => {
  const editor = { type: "human" as const, id: "usr_1", name: "Editor" };
  const agent = { type: "agent" as const, name: "Scarlet" };
  const iso = (sec: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();

  let dataDir: string;
  let app: ScarletApp;
  let projectId: string;

  const putSkill = (id: string, name: string, enabled: boolean) =>
    app.ctx.repos.skills.put({
      id, name, description: `${name} desc`, content: `---\nname: ${name}\ndescription: ${name} desc\n---\n\n- Rule\n`,
      scope: "team", ownerId: null, projectId: null, agents: [], enabled, version: 1,
    });

  const putTask = (id: string, overrides: Record<string, unknown>, atSec: number, pid = projectId) =>
    app.ctx.repos.tasks.put({
      id, projectId: pid, kind: "edit", agent: "claude", state: "done", hostId: null,
      instruction: `Task ${id}`, context: {}, createdBy: editor, createdAt: iso(atSec), updatedAt: iso(atSec),
      ...overrides,
    } as never);

  const putChange = (id: string, overrides: Record<string, unknown>, atSec: number, pid = projectId) =>
    app.ctx.repos.changes.put({
      id, projectId: pid, fromVersion: "v1", toVersion: "v2", description: `Change ${id}`, author: agent,
      noteIds: [], timelineEdits: [], ranges: [], state: "approved", renders: [], createdAt: iso(atSec), updatedAt: iso(atSec),
      ...overrides,
    } as never);

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "scarlet-learnings-"));
    app = createApp({ dataDir, env: {}, log: () => {} });
    projectId = app.ctx.repos.projects.insert(createProject("Learnings fixture")).id;
    app.ctx.db.exec("DELETE FROM skills");
  });

  afterEach(async () => {
    await app.ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("loads skills once, skips skills.get, and keeps disabled skill names", () => {
    const { ctx } = app;
    putSkill("skl_on", "active-skill", true);
    putSkill("skl_off", "retired-skill", false);

    putTask("tsk_root", { instruction: "/active-skill", context: { skillIds: ["skl_on", "skl_off"] } }, 10);
    putChange("chg_pass", {
      taskId: "tsk_root",
      cutChoices: [
        { index: 0, start: 1, end: 2, choice: "cut" },
        { index: 1, start: 3, end: 4, choice: "keep" },
      ],
    }, 20);
    putTask("tsk_asked", {
      kind: "revise",
      instruction: "Leave a beat",
      context: { changeId: "chg_pass", cutIndex: 0, time: 5, message: "Leave a beat", skillIds: ["skl_off"] },
    }, 30);
    const check = putTask("tsk_check", {
      kind: "learning_check", state: "queued", instruction: "Leave a beat", context: { checksTaskId: "tsk_asked" },
    }, 31);
    ctx.repos.learnings.put({
      id: "lrn_off", projectId, rule: "Keep breaths", said: "Keep breaths", taskId: "tsk_asked",
      skillId: "skl_off", state: "saved", createdAt: iso(25),
    });
    ctx.repos.learnings.put({
      id: "lrn_gone", projectId, rule: "Old rule", said: "Old rule", taskId: "tsk_asked",
      skillId: "skl_missing", state: "declined", createdAt: iso(26),
    });

    const skillsSelect = vi.spyOn(ctx.repos.skills, "select");
    const skillsGet = vi.spyOn(ctx.repos.skills, "get");

    const seen = learningCheckContext(ctx, check);

    expect(skillsSelect).toHaveBeenCalledTimes(1);
    expect(skillsGet).toHaveBeenCalledTimes(0);
    expect(seen.skills.map(s => s.id)).toEqual(["skl_on"]);
    expect(seen.usedSkills).toEqual(["retired-skill"]);
    expect(seen.about).toBe("They said it about one cut Scarlet made with active-skill, retired-skill at 0:05.");
    expect(seen.rules).toEqual([
      { rule: "Keep breaths", skill: "retired-skill", state: "saved" },
      { rule: "Old rule", skill: "a skill since deleted", state: "declined" },
    ]);
    expect(seen.decided?.every(d => d.madeBy?.join(",") === "active-skill,retired-skill")).toBe(true);
  });

  it("memoizes repeated change/task/skillsBehind lookups including null misses", () => {
    const { ctx } = app;
    putSkill("skl_a", "pacing", true);

    // 3-hop chain ending at a task naming `skl_a`.
    ctx.db.transaction(() => {
      putTask("tsk_root", { context: { skillIds: ["skl_a"] } }, 10);
      putTask("tsk_hop1", { context: { threadId: "tsk_root" } }, 11);
      putTask("tsk_hop2", { resumeRootId: "tsk_hop1" }, 12);
      // Push chain rows past the 36-row `earlierTasks` window so only memoization prevents re-reads.
      for (let i = 0; i < 40; i++) {
        putTask(`tsk_pad_${i}`, { instruction: `Pad ${i}` }, 20 + i);
      }
      // Unlisted target change (neither kept, reject, nor cutChoices) referenced many times.
      putChange("chg_target", { taskId: "tsk_hop2", description: "Target edit", timelineEdits: [{ label: "Zoom", range: { start: 0, end: 1 } }] }, 70);
      // Kept pass with multiple calls referencing the same chain (seeded from kept + cutChoices).
      putChange("chg_pass", {
        taskId: "tsk_hop2",
        timelineEdits: [{ label: "Cut 0", range: { start: 1, end: 2 }, check: "Check" }],
        kept: [{ spot: 0, threadId: "tsk_root", at: iso(200), check: "Check" }],
        cutChoices: Array.from({ length: 10 }, (_, i) => ({ index: i, start: i, end: i + 1, choice: "cut" })),
      }, 100);
      // Multiple rejections & revisions pointing at `chg_target` and a missing change id.
      for (let i = 0; i < 4; i++) {
        putChange(`chg_rej_hit_${i}`, {
          rejects: true,
          timelineEdits: [{ label: "Undo", range: { start: 0, end: 1 }, replaces: { changeId: "chg_target", spot: 0 } }],
        }, 110 + i);
        putChange(`chg_rej_miss_${i}`, {
          rejects: true,
          timelineEdits: [{ label: "Undo missing", range: { start: 0, end: 1 }, replaces: { changeId: "chg_missing", spot: 0 } }],
        }, 120 + i);
        putTask(`tsk_rev_miss_${i}`, {
          kind: "revise",
          instruction: `Rev ${i}`,
          context: { changeId: "chg_missing", cutIndex: 0, message: `Rev ${i}` },
        }, 150 + i);
      }
      putTask("tsk_asked", {
        kind: "revise",
        instruction: "Keep pacing steady",
        context: { changeId: "chg_missing", cutIndex: 0, message: "Keep pacing steady" },
      }, 300);
    })();
    const check = putTask("tsk_check", {
      kind: "learning_check", state: "running", instruction: "Keep pacing steady", context: { checksTaskId: "tsk_asked" },
    }, 301);

    const changesGet = vi.spyOn(ctx.repos.changes, "get");
    const tasksGet = vi.spyOn(ctx.repos.tasks, "get");

    const seen = learningCheckContext(ctx, check);
    expect(seen.decided?.length).toBeGreaterThan(10);
    // Only `chg_target` and `chg_missing` (once each; null miss cached). `chg_pass` and `chg_rej_*` were seeded.
    expect(changesGet.mock.calls.map(([id]) => id).sort()).toEqual(["chg_missing", "chg_target"]);
    // `tsk_asked` plus each hop of the chain once (no repeat across the 10+ decisions or earlier revisions).
    expect(tasksGet.mock.calls.map(([id]) => id).sort()).toEqual(["tsk_asked", "tsk_hop1", "tsk_hop2", "tsk_root"]);

    // `citedDecisions` (via `suggestLearning`) also shares an internal `changes` memo including null misses.
    changesGet.mockClear();
    const firstCallId = seen.decided!.find(d => d.id.startsWith("call:"))!.id;
    const suggested = suggestLearning(ctx, check, {
      skill: "skl_a",
      rule: "Keep pacing steady",
      from: { what: "Repeated cuts", decisions: [firstCallId] },
    });
    expect(suggested.learning.learnedFrom?.decisions.map(d => d.id)).toEqual([firstCallId]);
    expect(changesGet.mock.calls.map(([id]) => id).sort()).toEqual(["chg_missing", "chg_target"]);
  });

  it("places a dual-matching change in both buckets and preserves tie, dedup, and 40-row cap order", () => {
    const { ctx } = app;
    const tieAt = 500;
    ctx.db.transaction(() => {
      // Seed 42 older rejects and 42 older approved passes so the combined scan hits the 40-per-bucket cap early.
      for (let i = 0; i < 42; i++) {
        putChange(`chg_old_rej_${i}`, {
          rejects: true,
          timelineEdits: [{ label: `Old rej ${i}`, range: { start: 0, end: 1 }, replaces: { changeId: `orig_${i}`, spot: 0 } }],
        }, 100 + i);
        putChange(`chg_old_pass_${i}`, {
          cutChoices: [{ index: 0, start: 0, end: 1, choice: "cut" }],
        }, 100 + i);
      }
      // Same `updatedAt` timestamp: higher rowid wins `ORDER BY updatedAt DESC, rowid DESC`, so `newer` wins dedup.
      putChange("chg_dup_older", {
        rejects: true,
        timelineEdits: [{ label: "Older label", range: { start: 0, end: 1 }, replaces: { changeId: "chg_shared", spot: 0 } }],
      }, tieAt);
      putChange("chg_dup_newer", {
        rejects: true,
        timelineEdits: [{ label: "Newer label", range: { start: 0, end: 1 }, replaces: { changeId: "chg_shared", spot: 0 } }],
      }, tieAt);
      // Matches BOTH `rejects = 1` and `state = 'approved' AND cutChoices IS NOT NULL`.
      putChange("chg_both", {
        rejects: true,
        timelineEdits: [{ label: "Rejected cut", range: { start: 2, end: 3 }, replaces: { changeId: "chg_other", spot: 1 } }],
        cutChoices: [{ index: 7, start: 4, end: 5, choice: "keep" }],
      }, tieAt);
      // Tied `at` across kept -> rejection -> pass -> revision to verify bucket ordering.
      putChange("chg_kept", {
        timelineEdits: [{ label: "Kept edit", range: { start: 0, end: 1 }, check: "Check kept" }],
        kept: [{ spot: 0, threadId: "tsk_rev", at: iso(tieAt), check: "Check kept" }],
      }, tieAt);
      putTask("tsk_rev", {
        kind: "revise",
        instruction: "Tied revision",
        context: { changeId: "chg_kept", editIndex: 0, message: "Tied revision" },
      }, tieAt);
    })();

    const asked = putTask("tsk_asked", { instruction: "Check order" }, 600);
    const check = putTask("tsk_check", { kind: "learning_check", state: "running", instruction: "Check order", context: { checksTaskId: asked.id } }, 601);

    // Calling twice confirms early exit from `Statement.iterate()` resets the cached statement cleanly.
    const first = learningCheckContext(ctx, check);
    const second = learningCheckContext(ctx, check);
    expect(second).toEqual(first);

    const ids = (first.decided ?? []).map(d => d.id);
    expect(ids).toContain("rejected:chg_other:1");
    expect(ids).toContain("call:chg_both:7");
    const deduped = first.decided!.filter(d => d.id === "rejected:chg_shared:0");
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.label).toBe("Newer label");

    // `learningCheckContext` reverses newest-first into oldest-first, so tied `at` reads in reverse bucket order:
    // revision -> pass (chg_both) -> rejections (chg_dup_newer, chg_both) -> kept.
    expect(ids.slice(-5)).toEqual([
      "revised:tsk_rev",
      "call:chg_both:7",
      "rejected:chg_shared:0",
      "rejected:chg_other:1",
      "kept:chg_kept:0",
    ]);

    // 42 old + 3 newer rejects = 45: `chg_old_rej_4` is dropped by the 40-change cap, while `chg_old_rej_5` stays citable.
    // 42 old + 1 newer pass = 43: `chg_old_pass_2` is dropped, while `chg_old_pass_3` stays citable.
    putSkill("skl_on", "pacing", true);
    expect(() =>
      suggestLearning(ctx, check, { skill: "skl_on", rule: "r1", from: { what: "w", decisions: ["rejected:orig_4:0"] } }),
    ).toThrow("isn’t one of the editor’s decisions");
    expect(() =>
      suggestLearning(ctx, check, { skill: "skl_on", rule: "r2", from: { what: "w", decisions: ["call:chg_old_pass_2:0"] } }),
    ).toThrow("isn’t one of the editor’s decisions");
    expect(() =>
      suggestLearning(ctx, check, { skill: "skl_on", rule: "r3", from: { what: "w", decisions: ["rejected:orig_5:0", "call:chg_old_pass_3:0"] } }),
    ).not.toThrow();
  });

  it("checks hasEnabledSkill without parsing skills, including legacy rows omitting enabled", () => {
    const { ctx } = app;
    expect(hasEnabledSkill(ctx)).toBe(false);

    putSkill("skl_off", "disabled-skill", false);
    expect(hasEnabledSkill(ctx)).toBe(false);

    const asked = putTask("tsk_asked", { instruction: "Always tighten intros" }, 100);
    const skillsSelect = vi.spyOn(ctx.repos.skills, "select");
    expect(startLearningCheck(ctx, asked)).toBeUndefined();
    expect(startDecisionCheck(ctx, projectId, asked.id)).toBeUndefined();
    expect(skillsSelect).toHaveBeenCalledTimes(0);

    // Insert a legacy row whose JSON omits `enabled` (schema defaults it to `true`).
    const legacy = {
      id: "skl_legacy", name: "legacy-skill", description: "Legacy", content: "# Legacy",
      scope: "team", ownerId: null, projectId: null, agents: [], version: 1,
    };
    ctx.db.prepare(
      "INSERT INTO skills (id, name, scope, owner_id, project_id, json, created_at, updated_at) VALUES (?, ?, 'team', NULL, NULL, ?, ?, ?)",
    ).run(legacy.id, legacy.name, JSON.stringify(legacy), iso(10), iso(10));

    expect(hasEnabledSkill(ctx)).toBe(true);
    const started = startLearningCheck(ctx, asked);
    expect(started?.kind).toBe("learning_check");
    ctx.repos.tasks.remove(started!.id);
    expect(startDecisionCheck(ctx, projectId, asked.id)?.kind).toBe("learning_check");
    expect(skillsSelect).toHaveBeenCalledTimes(0);

    // Mark the legacy skill explicitly disabled and ensure it flips back to false.
    ctx.db.prepare("UPDATE skills SET json = json_set(json, '$.enabled', json('false')) WHERE id = ?").run(legacy.id);
    expect(hasEnabledSkill(ctx)).toBe(false);
    expect(skillsSelect).toHaveBeenCalledTimes(0);
  });
});
