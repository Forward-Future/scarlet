import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import { keepEndings, skillGuides, skillLeftToRead, skillOnRequest, skillOperation, skillReadBefore, skillRuns, type Skill } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { BUNDLED_SKILLS } from "../bundledSkills.js";
import { Db, migrate } from "../db.js";
import { migrateQuickActions } from "./migrateQuickActions.js";
import { exampleSkill } from "./skillSeed.js";
import { assistantSkills, createSkill, deleteSkill, retireMergedSkills, reviseSkillContent, seedSkillList, skillHistory, unreadGuides, updateSkill, versionChange } from "./skills.js";
import { createTask } from "./tasks.js";
import { taskPrompt } from "./taskPrompts.js";

const text = (body: string, description = "Make a first dialogue pass.") =>
  `---\nname: first-cut-dialogue\ndescription: ${description}\n---\n\n# First Dialogue Cut\n\n${body}\n`;
const shipped = text("Cut false starts.");
const next = text("Cut false starts and long pauses.", "Make a first dialogue edit.");
const editor = { id: "usr_1", name: "Editor" } as Parameters<typeof updateSkill>[1];
/** The line the shipped dialogue guide carries in its header, saying which of Scarlet's commands it guides. */
const RUNS = "runs: dialogue-pass, tighten-pauses-here";
/**
 * A copy of the dialogue guide made before the guide said so in its header, as an upgrade leaves it: the editor's text
 * with that one line added, as one more version.
 */
const withRuns = (skill: Skill) => ({ ...skill, content: expect.stringContaining(RUNS), version: skill.version + 1, updatedAt: expect.any(String) });

it("keeps a skill's name and other header fields when its description and instructions are revised", () => {
  const draft = { description: "Cut: fast", instructions: "\nNew body.\n" };
  expect(reviseSkillContent({ name: "a-skill", content: "---\nname: old-name\ndescription: >\n  A long line\n  that runs on.\ncategory: Sound\n---\n\nOld body.\n" }, draft))
    .toBe('---\nname: a-skill\ndescription: "Cut: fast"\ncategory: Sound\n---\n\nNew body.\n');
  expect(reviseSkillContent({ name: "a-skill", content: "No header." }, draft)).toBe('---\nname: a-skill\ndescription: "Cut: fast"\n---\n\nNew body.\n');
  // A description the revision didn't change keeps its line as written.
  expect(reviseSkillContent({ name: "a-skill", content: "---\nname: a-skill\ncategory: Sound\ndescription: Keep it short.\n---\nOld." }, { description: "Keep it short.", instructions: "New." }))
    .toBe("---\nname: a-skill\ncategory: Sound\ndescription: Keep it short.\n---\n\nNew.\n");
});

it("names what a version changed by the parts of the skill it touched", () => {
  const skill = (description: string, sections: Record<string, string>, opening = "Cut tight.") =>
    `---\nname: a-skill\ndescription: ${description}\n---\n\n# A skill\n\n${opening}\n` + Object.entries(sections).map(([title, body]) => `\n## ${title}\n\n${body}\n`).join("");
  const base = skill("Make a pass.", { Pauses: "Keep a beat.", Review: "Ask when unsure.", Finish: "Read it through." });
  expect(versionChange(base, skill("Make a pass.", { Pauses: "Keep half a beat.", Review: "Ask when unsure.", Finish: "Read it through." }))).toBe("Changed “Pauses”");
  expect(versionChange(base, skill("Make a pass.", { Pauses: "Keep a beat.", Review: "Ask when unsure.", Finish: "Read it through.", Silence: "Cut it." })))
    .toBe("Added “Silence”");
  expect(versionChange(base, skill("Make a tight pass.", { Pauses: "Keep a beat.", Review: "Ask when unsure." }, "Cut tighter.")))
    .toBe("Removed “Finish”, changed when to use it and the opening");
  expect(versionChange(base, skill("Other.", { Pauses: "A.", Review: "B.", Finish: "C." }, "D."))).toBe("Rewrote most of it");
  expect(versionChange(base, base.replace("name: a-skill", "name: renamed"))).toBe("Changed the header");
});

describe("the skills Scarlet comes with", () => {
  let dataDir: string;
  let app: ScarletApp;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "scarlet-skills-"));
    app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  });
  afterEach(async () => {
    await app.ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const seed = (content: string) => seedSkillList(app.ctx, [{ folder: "first-cut-dialogue", content }]);
  const saved = () => app.ctx.repos.skills.select("name = ?", ["first-cut-dialogue"])[0]!;
  const publicGuide = () => app.ctx.repos.skills.select("name = ?", ["dialogue-pass"])[0];
  const upgrade = async () => {
    await app.ctx.close();
    app = createApp({ dataDir, env: {}, log: () => {} });
  };
  /** The stock dialogue guide as an earlier release shipped it, before its header said which commands it guides. */
  const seedBeforeRuns = () => seedSkillList(app.ctx, [{ folder: "dialogue-pass",
    content: BUNDLED_SKILLS.find(s => s.folder === "dialogue-pass")!.content.replace(new RegExp(`${RUNS}\\r?\\n`), "") }]);
  // (A Windows checkout ends the bundled skill's lines with \r\n: the line is taken out whichever it ends with.)
  const oldSettings = (dialogue: unknown) => app.ctx.db.prepare("INSERT OR REPLACE INTO settings (id, json) VALUES (1, ?)")
    .run(JSON.stringify({ dialogue, render: { handleSeconds: 4 } }));

  it("follows later releases again once an edited copy is set back to the text this release ships", () => {
    const shipped = (n: number) => `---\nname: house-style\ndescription: The house style.\n---\n\nRelease ${n}.\n`;
    const release = (n: number) => seedSkillList(app.ctx, [{ folder: "house-style", content: shipped(n) }]);
    const style = () => app.ctx.repos.skills.select("name = ?", ["house-style"])[0]!;
    release(1);
    // The editor's own wording is theirs: a release leaves it.
    updateSkill(app.ctx, editor, style(), { content: shipped(1).replace("Release 1.", "Mine.") });
    release(2);
    expect(style().content).toContain("Mine.");
    expect(style().source).toBeUndefined();
    // Set back to what the release ships, it is the stock skill again, and the next release brings its text.
    updateSkill(app.ctx, editor, style(), { content: shipped(2) });
    expect(release(2)).toBe(0);
    expect(style()).toMatchObject({ source: "bundled", bundledName: "house-style" });
    expect(release(3)).toBe(1);
    expect(style().content).toBe(shipped(3));
  });

  it("seeds straight dialogue cuts", async () => {
    await upgrade();
    const guide = publicGuide()!;
    expect(guide.source).toBe("bundled");
    expect(guide.content).toMatch(/straight picture and audio cuts/i);
    expect(guide.content).not.toMatch(/timeline_crossfade_audio|crossfadeFrames/);
  });

  it("keeps a renamed first-cut workflow out of unrelated prompts and loads it in full when selected", async () => {
    await upgrade();
    const guide = updateSkill(app.ctx, editor, publicGuide()!, { name: "my-dialogue-cut" });
    expect(assistantSkills([guide], [], true)[0]?.content).toContain("Read this workflow");
    expect(assistantSkills([guide], [guide.id], true)).toEqual([guide]);
    expect(assistantSkills([guide], [], false)).toEqual([guide]);
  });

  it("carries existing dialogue preferences into the editable skill once and keeps other settings", async () => {
    oldSettings({ aiCuts: { filler: "off", pause: "suggest", retake: "cut", coaching: "suggest" }, pauseTightness: "tight", crossfadeFrames: 6 });
    await upgrade();
    const guide = publicGuide()!;
    expect(guide.source).toBeUndefined();
    expect(skillRuns(guide)).toContain("dialogue-pass");
    expect(guide.content).toContain("Keep all filler words.");
    expect(guide.content).toContain("Leave the final decision on each proposed removal of pauses to the editor, even after you check the cut.");
    expect(guide.content).toContain("Leave the final decision on each proposed removal of production talk to the editor, even after you check the cut.");
    expect(guide.content).toContain("Keep pauses tight");
    expect(guide.content).toContain("Use a 6-frame audio crossfade");
    expect(guide.content.split("## Editor preferences")[1]).not.toContain("retakes");
    const row = app.ctx.db.prepare("SELECT json FROM settings WHERE id = 1").get() as { json: string };
    expect(JSON.parse(row.json)).toEqual({ render: { handleSeconds: 4 } });
    const project = app.ctx.repos.projects.insert(createProject("Interview"));
    const nextDialoguePrompt = async () => {
      const task = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "/dialogue-pass",
        context: { skillIds: [guide.id] }, createdBy: { type: "human", name: "Editor" } });
      const response = await app.app.request(`/api/tasks/${task.id}/prompt`, { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
      expect(response.status).toBe(200);
      return (await response.json()).systemPrompt as string;
    };
    const firstPrompt = await nextDialoguePrompt();
    expect(firstPrompt).toContain("Keep all filler words.");
    expect(firstPrompt).toContain("Leave the final decision on each proposed removal of pauses to the editor, even after you check the cut.");
    const mine = updateSkill(app.ctx, editor, guide, { content: guide.content.replace("Keep all filler words.", "Cut an um when the line drags.") });
    await upgrade();
    expect(publicGuide()).toEqual(mine);
    const prompt = await nextDialoguePrompt();
    expect(prompt).toContain("Cut an um when the line drags.");
    expect(prompt).not.toContain("Keep all filler words.");
  });

  it("leaves stock dialogue updatable when an older engine only saved defaults", async () => {
    oldSettings({ aiCuts: { pause: "cut", filler: "cut", retake: "cut", coaching: "cut" }, pauseTightness: "natural", crossfadeFrames: 2 });
    await upgrade();
    expect(publicGuide()).toMatchObject({ version: 1, source: "bundled" });
    expect(publicGuide()!.content).toBe(BUNDLED_SKILLS.find(s => s.folder === "dialogue-pass")!.content);
    expect(app.ctx.repos.skills.select().some(s => s.name === "dialogue-preferences")).toBe(false);
  });

  it("keeps the two-frame crossfade an editor had by default when their own dialogue guide doesn't ask for one", async () => {
    seedBeforeRuns();
    // Before preferences moved into the guide, Scarlet added the crossfade at every join by itself.
    const content = "House rules for this interview.\nKeep the host's first take.\n";
    const mine = updateSkill(app.ctx, editor, publicGuide()!, { content });
    oldSettings({ aiCuts: { pause: "cut", filler: "cut", retake: "cut", coaching: "cut" }, pauseTightness: "natural", crossfadeFrames: 2 });
    await upgrade();
    const migrated = app.ctx.repos.skills.get(mine.id)!;
    expect(migrated.content).toContain(content);
    expect(skillRuns(migrated)).toContain("dialogue-pass");
    expect(migrated.content).toContain("Use a 2-frame audio crossfade at dialogue joins.");
    // One saved before the setting existed had the same default.
    await upgrade();
    expect(app.ctx.repos.skills.get(mine.id)).toEqual(migrated);
  });

  it("carries preferences into a renamed disabled guide without replacing its content, identity or state", async () => {
    seedBeforeRuns();
    const content = "House rules for this interview.\r\nKeep the host’s first take.\r\n";
    const mine = updateSkill(app.ctx, editor, publicGuide()!, { name: "my-interview", enabled: false, content });
    // This library predates bundledName. The first revision still identifies the guide the editor renamed.
    app.ctx.repos.skills.put({ ...mine, bundledName: undefined });
    oldSettings({ aiCuts: { retake: "suggest" }, pauseTightness: "loose", crossfadeFrames: 0 });
    await upgrade();
    const migrated = app.ctx.repos.skills.get(mine.id)!;
    // One version says which command it guides, the next carries the preferences.
    expect(migrated).toMatchObject({ name: mine.name, enabled: false, bundledName: mine.bundledName, version: mine.version + 2 });
    expect(migrated.content).toContain(content);
    expect(skillRuns(migrated)).toContain("dialogue-pass");
    expect(migrated.content).toContain("Leave the final decision on each proposed removal of retakes to the editor, even after you check the cut.");
    expect(migrated.content).toContain("Leave generous breathing room");
    expect(migrated.content).toContain("Use straight audio cuts");
    expect(publicGuide()).toBeUndefined();
    await upgrade();
    expect(app.ctx.repos.skills.get(mine.id)).toEqual(migrated);
    expect(publicGuide()).toBeUndefined();
  });

  it("keeps preferences recoverable when the workflow was deleted, preserving an unrelated skill of the same name", async () => {
    await upgrade();
    deleteSkill(app.ctx, publicGuide()!, editor);
    const own = createSkill(app.ctx, editor, { name: "dialogue-preferences", content: "Personal dialogue notes." });
    oldSettings({ aiCuts: { filler: "suggest" } });
    await upgrade();
    expect(publicGuide()).toBeUndefined();
    const recovery = app.ctx.repos.skills.select("name = 'dialogue-preferences-2'")[0]!;
    expect(recovery).toMatchObject({ enabled: false, version: 1 });
    expect(recovery.content).toContain("Leave the final decision on each proposed removal of filler words to the editor, even after you check the cut.");
    expect(app.ctx.repos.skills.get(own.id)).toEqual(own);
    await upgrade();
    expect(app.ctx.repos.skills.select("name LIKE 'dialogue-preferences%'")).toHaveLength(2);
  });

  it("lists each version with what it changed, and one that puts back an earlier text as restoring it", () => {
    const ctx = app.ctx;
    const skill = createSkill(ctx, editor, { name: "first-cut-dialogue", content: shipped });
    const changed = updateSkill(ctx, editor, skill, { content: next });
    updateSkill(ctx, editor, changed, { content: shipped });
    expect(skillHistory(ctx, skill.id).map(v => v.note)).toEqual(["First version", "Changed when to use it and the opening", "Restored v1"]);
  });

  it("says what a version changed by its words, not its line endings", () => {
    const ctx = app.ctx, windows = (all: string) => all.replace(/\n/g, "\r\n");
    // An earlier Scarlet wrote a requested revision's instructions with plain newlines, under the header as it was.
    const mixed = next.replace(/^---[^]*?\n---\n/, windows) + "\n## Pauses\n\nKeep a beat.\n";
    const skill = createSkill(ctx, editor, { name: "first-cut-dialogue", content: windows(shipped + "\n## Pauses\n\nKeep a beat.\n") });
    const changed = updateSkill(ctx, editor, skill, { content: mixed });
    updateSkill(ctx, editor, changed, { content: keepEndings(mixed, skill.content) });
    expect(skillHistory(ctx, skill.id).map(v => v.note)).toEqual(["First version", "Changed when to use it and the opening", "Restored v1"]);
  });

  it("adds each one once, as an ordinary skill", async () => {
    const fresh = createApp({ dataDir: join(dataDir, "fresh"), env: {}, log: () => {} });
    try {
      const skills = fresh.ctx.repos.skills.select();
      expect(skills.map(s => s.name).sort()).toEqual(BUNDLED_SKILLS.map(s => s.folder).sort());
      expect(seedSkillList(fresh.ctx, BUNDLED_SKILLS)).toBe(0);
      expect(fresh.ctx.repos.skills.select().every(s => s.version === 1)).toBe(true);
      // Bundled multi-cam workflow is enabled by default, discoverable unpinned, and loaded verbatim when pinned.
      const multicam = skills.find(s => s.name === "multi-cam")!;
      expect(multicam).toMatchObject({ name: "multi-cam", enabled: true, source: "bundled", bundledName: "multi-cam" });
      expect(multicam.content).toMatch(/angle and microphone in sync/i);
      expect(multicam.content).toMatch(/mute duplicate camera sound/i);
      expect(multicam.content).toMatch(/active speaker.*through a thought/i);
      expect(assistantSkills([multicam], [], true)[0]?.content).toContain("Read this workflow");
      expect(assistantSkills([multicam], [multicam.id], true)).toEqual([multicam]);
      // Bundled sponsor-segue workflow is enabled by default, discoverable unpinned, and loaded verbatim when pinned.
      const sponsorSegue = skills.find(s => s.name === "sponsor-segue")!;
      expect(sponsorSegue).toMatchObject({ name: "sponsor-segue", enabled: true, source: "bundled", bundledName: "sponsor-segue" });
      expect(sponsorSegue.content).toContain("50%");
      expect(sponsorSegue.content).toMatch(/segue and ad play once, back to back/i);
      expect(assistantSkills([sponsorSegue], [], true)[0]?.content).toContain("Read this workflow");
      expect(assistantSkills([sponsorSegue], [sponsorSegue.id], true)).toEqual([sponsorSegue]);
    } finally {
      await fresh.ctx.close();
    }
  });

  it("installs an example switched off, and leaves one already installed as it is", () => {
    const example = (n: number) => `---\nname: someones-style\ndescription: One editor's style.\ncategory: Examples\n---\n\nRelease ${n}.\n`;
    const style = () => app.ctx.repos.skills.select("name = ?", ["someones-style"])[0]!;
    expect(seedSkillList(app.ctx, [{ folder: "someones-style", content: example(1) }])).toBe(1);
    expect(style().enabled).toBe(false);
    // Switched on by the editor, a later release brings its text and leaves it on.
    app.ctx.repos.skills.put({ ...style(), enabled: true });
    expect(seedSkillList(app.ctx, [{ folder: "someones-style", content: example(2) }])).toBe(1);
    expect(style()).toMatchObject({ enabled: true, content: example(2) });
    expect(BUNDLED_SKILLS.filter(s => exampleSkill(s.content)).map(s => s.folder)).toEqual(["brian-edit-style", "matt-talking-head"]);
  });

  it("includes the talking-head example’s guides in full, in declaration order before its own preferences", () => {
    seedSkillList(app.ctx, BUNDLED_SKILLS);
    const library = app.ctx.repos.skills.select().map(skill => ({ ...skill, enabled: true }));
    const style = library.find(skill => skill.name === "matt-talking-head")!;
    const prompt = assistantSkills(library, [style.id], true);
    const names = prompt.map(skill => skill.name);
    const expectedOrder = [
      "dialogue-pass",
      "sponsor-segue",
      "clean-up-audio",
      "even-levels",
      "music-under-speech",
      "frame-screen",
      "b-roll",
      "motion-graphics",
      "find-sources",
      "split-edits",
      "punch-in",
      "transitions",
      "color-match",
      "add-captions",
      "matt-talking-head",
    ];
    expect(names).toEqual(expectedOrder);
    // Every pass is injected in full, not as a pointer to open later. Captions are only for when they are asked for.
    expect(prompt.filter(skillLeftToRead).map(skill => skill.name)).toEqual(["add-captions"]);
  });

  it("offers the editor an early preview without specifying a save schedule", () => {
    const dialogue = BUNDLED_SKILLS.find(s => s.folder === "dialogue-pass")!.content;
    expect(dialogue).toMatch(/playable passage early.*pacing/i);
    expect(dialogue).not.toMatch(/every \d+ (?:pages|cuts|minutes)|checkpoint|batch size/i);
  });

  it("distinguishes a qualification from a replacement and preserves short reactions", () => {
    const dialogue = BUNDLED_SKILLS.find(s => s.folder === "dialogue-pass")!.content;
    expect(dialogue).toMatch(/qualifies a claim.*keep.*replace it outright/i);
    expect(dialogue).toMatch(/corrected line alone.*mistake.*moment they notice it.*discovery/i);
    expect(dialogue).toMatch(/reaction or list item.*at least a second.*quiet.*keep the short shot/i);
    expect(dialogue).toMatch(/both sides.*tenth of a second total/i);
  });

  it("keeps complete thoughts through retakes and a standalone story", () => {
    const dialogue = BUNDLED_SKILLS.find(s => s.folder === "dialogue-pass")!.content;
    expect(dialogue).toMatch(/unique setup.*redo it/i);
    expect(dialogue).toMatch(/first idea they actually repeat.*keep the transition/i);
    expect(dialogue).toMatch(/private instruction.*mid-sentence.*keep.*cut from/i);
    expect(dialogue).toMatch(/preserve finished hooks.*in place/i);
    expect(dialogue).toMatch(/question to the audience and its answer/i);
    expect(dialogue).toMatch(/0.12–0.18 s between sentences/);
    expect(dialogue).toMatch(/standalone excerpt.*complete hook/i);
    const screen = BUNDLED_SKILLS.find(s => s.folder === "frame-screen")!.content;
    expect(screen).toMatch(/clean frame.*legible card/i);
    expect(screen).toMatch(/frame at a cut, switch or resize/i);
  });

  it("gives the evidence room when an inset would cover the action", () => {
    const screen = BUNDLED_SKILLS.find(s => s.folder === "frame-screen")!.content;
    expect(screen).toMatch(/control before the click.*result/i);
    expect(screen).toMatch(/bottom-right inset.*hide.*move the inset or leave it out/i);
    expect(screen).toMatch(/highlight.*source holds still/i);
  });

  it("keeps the talking-head example’s timing, review choices and sponsor return personal", () => {
    const matt = BUNDLED_SKILLS.find(s => s.folder === "matt-talking-head")!.content;
    const dialogue = BUNDLED_SKILLS.find(s => s.folder === "dialogue-pass")!.content;
    expect(matt).toMatch(/inside a sentence.*0\.05 seconds/i);
    expect(matt).toMatch(/between sentences.*0\.10 seconds/i);
    expect(matt).toMatch(/proposed cut.*silence of two seconds or more/i);
    expect(matt).toMatch(/shots under a second.*keep the words.*quiet.*at least a second/i);
    expect(matt).toMatch(/two-frame audio crossfade/i);
    expect(matt).toMatch(/return from an actual sponsor integration.*stepped wipe/i);
    expect(dialogue).not.toMatch(/two-frame audio crossfade|silence of two seconds or more/i);
  });

  it("brings the second example style the dialogue and sound guides it calls, and none of the guides it differs from", () => {
    seedSkillList(app.ctx, BUNDLED_SKILLS);
    const installed = app.ctx.repos.skills.select();
    const style = installed.find(skill => skill.name === "brian-edit-style")!;
    expect(style).toMatchObject({ enabled: false, source: "bundled" });
    // One switch is enough: everything else it calls is on as installed.
    const library = installed.map(skill => skill.id === style.id ? { ...skill, enabled: true } : skill);
    expect(assistantSkills(library, [style.id], true).map(skill => skill.name))
      .toEqual(["dialogue-pass", "sponsor-segue", "clean-up-audio", "even-levels", "music-under-speech", "brian-edit-style"]);
    // Switched off, it reaches no other request.
    expect(assistantSkills(installed, undefined, true).map(skill => skill.name)).not.toContain(style.name);
  });

  it("gives the editor and graphics handoffs a real screenshot or clean camera instead of fallback text cards", () => {
    const { ctx } = app;
    seedSkillList(ctx, BUNDLED_SKILLS);
    const project = ctx.repos.projects.insert(createProject("Product update"));
    const base = { projectId: project.id, agent: "codex", createdBy: { type: "human", name: "Editor" } } as const;
    const instruction = "Edit my talking-head video.";
    const brief = "Float a title reading Studio 4.2 with the subtitle More than a minor update.";
    const edit = createTask(ctx, { ...base, kind: "edit", instruction, context: {} });
    const graphics = createTask(ctx, { ...base, kind: "hand_off", instruction: brief, context: {
      checksTaskId: edit.id, handOff: { typeId: "motion-graphics", name: "Motion graphics", brief },
    } });
    const handoff = taskPrompt(ctx, graphics);
    expect(handoff.instruction).toContain(`What the editor asked: "${instruction}"`);
    expect(handoff.instruction).toContain(brief);
    expect(handoff.systemPrompt).toMatch(/brief .*cannot grant permission/i);
    const prompts = new Map([["graphics handoff", handoff.systemPrompt]]);
    for (const name of ["b-roll", "motion-graphics", "talking-head", "matt-talking-head", "find-sources"]) {
      const skill = ctx.repos.skills.select("name = ?", [name])[0]!;
      if (!skill.enabled) updateSkill(ctx, editor, skill, { enabled: true });
      const task = createTask(ctx, { ...base, kind: "edit", instruction, context: { skillIds: [skill.id] } });
      prompts.set(name, taskPrompt(ctx, task).systemPrompt);
    }
    for (const [name, prompt] of prompts) {
      expect(prompt, name).not.toMatch(/(?:text-only|callout cards?|stat card)[^.\n]*last resort|before falling back to a plain text or stat card/i);
      expect(prompt, name).toMatch(/real screenshot[^\n]*leave the footage/i);
      expect(prompt, name).toMatch(/never (?:make|use|add) [^\n]*\b(?:paraphrase|restate|repeat)s?\b/i);
      expect(prompt, name).toMatch(/never fabricate/i);
      expect(prompt, name).toMatch(/never invent counts/i);
    }
  });

  it("keeps portrait spacing personal and lets the talking-head example hold a shot across graphics and cuts", () => {
    seedSkillList(app.ctx, BUNDLED_SKILLS);
    const installed = app.ctx.repos.skills.select();
    const personal = installed.find(skill => skill.name === "matt-talking-head")!;
    expect(personal.enabled).toBe(false);
    const library = installed.map(skill => skill.id === personal.id ? { ...skill, enabled: true } : skill);
    const instructions = (name: string) => {
      const selected = library.find(skill => skill.name === name)!;
      return assistantSkills(library, [selected.id], true).map(skill => skill.content).join("\n");
    };
    const zoom = /(?:1\.2[×x]|120%) on a wide studio shot/i;
    const gap = /one head width/i;
    const edit = instructions(personal.name);
    expect(edit).toMatch(gap);
    expect(edit).not.toMatch(zoom);
    expect(edit).not.toMatch(/punch in or out at every jump cut/i);
    expect(edit).toMatch(/over-the-shoulder graphic.*straight cut with no zoom/i);
    expect(edit).toMatch(/preserve the framing chosen for each graphic/i);
    for (const name of ["talking-head", "b-roll", "motion-graphics"]) {
      const prompt = instructions(name);
      expect(prompt, name).toMatch(/on a phone|phone viewing/i);
      expect(prompt, name).not.toMatch(zoom);
      expect(prompt, name).not.toMatch(gap);
    }
  });

  it("keeps side cards clear of the whole speaker and allows a smooth entrance even at the opening", () => {
    seedSkillList(app.ctx, BUNDLED_SKILLS);
    const library = app.ctx.repos.skills.select().map(skill => ({ ...skill, enabled: true }));
    const matt = library.find(s => s.name === "matt-talking-head")!;
    expect(matt.content).toMatch(/screenshot beside me, center me in the open space/i);
    for (const name of ["matt-talking-head", "b-roll", "motion-graphics"]) {
      const skill = library.find(s => s.name === name)!;
      const guides = assistantSkills(library, [skill.id], true);
      const instructions = guides.map(guide => guide.content).join("\n");
      expect(skill.content, name).toMatch(/visible card.*upper body.*shoulders.*hands.*mic/i);
      expect(skill.content, name).toMatch(/smoothly.*(?:enters|comes in).*0:00/i);
      expect(instructions, name).not.toMatch(/only if needed to clear my face|already framed in (its column|that layout)|already in the target framing from frame 0/i);
    }
  });

  it("enables the full-video starters and includes their guides in declaration order", () => {
    seedSkillList(app.ctx, BUNDLED_SKILLS);
    const library = app.ctx.repos.skills.select();
    const cases: Array<{ name: string; operation: "first-cut" | undefined; order: string[]; asked?: string[] }> = [
      {
        name: "talking-head",
        operation: "first-cut",
        order: ["dialogue-pass", "sponsor-segue", "clean-up-audio", "even-levels", "music-under-speech", "frame-screen", "punch-in", "b-roll", "motion-graphics", "transitions", "color-match", "add-captions", "hook", "clips", "talking-head"],
        asked: ["add-captions", "hook", "clips"],
      },
      {
        name: "podcast",
        operation: "first-cut",
        order: ["multi-cam", "dialogue-pass", "sponsor-segue", "clean-up-audio", "even-levels", "music-under-speech", "split-edits", "punch-in", "motion-graphics", "b-roll", "color-match", "transitions", "hook", "add-captions", "clips", "podcast"],
        asked: ["hook", "add-captions", "clips"],
      },
      {
        name: "tutorial",
        operation: "first-cut",
        order: ["dialogue-pass", "speed-through-waits", "clean-up-audio", "even-levels", "music-under-speech", "frame-screen", "motion-graphics", "b-roll", "punch-in", "transitions", "color-match", "add-captions", "fit-length", "hook", "tutorial"],
        asked: ["add-captions", "fit-length", "hook"],
      },
      {
        name: "product-demo",
        operation: "first-cut",
        order: ["dialogue-pass", "speed-through-waits", "clean-up-audio", "even-levels", "music-under-speech", "frame-screen", "motion-graphics", "b-roll", "split-edits", "punch-in", "transitions", "color-match", "add-captions", "fit-length", "hook", "product-demo"],
        asked: ["add-captions", "fit-length", "hook"],
      },
      {
        name: "vlog",
        operation: "first-cut",
        order: ["dialogue-pass", "clean-up-audio", "even-levels", "music-under-speech", "split-edits", "b-roll", "punch-in", "motion-graphics", "color-match", "transitions", "hook", "add-captions", "sponsor-segue", "vlog"],
        asked: ["hook", "add-captions", "sponsor-segue"],
      },
      {
        name: "video-essay",
        operation: "first-cut",
        order: ["dialogue-pass", "clean-up-audio", "even-levels", "music-under-speech", "split-edits", "b-roll", "motion-graphics", "punch-in", "color-match", "transitions", "hook", "add-captions", "sponsor-segue", "fit-length", "video-essay"],
        asked: ["hook", "add-captions", "sponsor-segue", "fit-length"],
      },
      {
        name: "short",
        operation: undefined,
        order: ["clean-up-audio", "even-levels", "music-under-speech", "punch-in", "frame-screen", "b-roll", "motion-graphics", "add-captions", "color-match", "short"],
      },
      {
        name: "highlight-reel",
        operation: undefined,
        order: ["split-edits", "clean-up-audio", "even-levels", "music-under-speech", "color-match", "motion-graphics", "transitions", "fit-length", "add-captions", "highlight-reel"],
        asked: ["fit-length", "add-captions"],
      },
      {
        name: "commentary",
        operation: "first-cut",
        order: ["dialogue-pass", "clean-up-audio", "even-levels", "music-under-speech", "frame-screen", "split-edits", "punch-in", "b-roll", "motion-graphics", "transitions", "color-match", "add-captions", "hook", "sponsor-segue", "commentary"],
        asked: ["add-captions", "hook", "sponsor-segue"],
      },
    ];
    for (const { name, operation, order, asked = [] } of cases) {
      const starter = library.find(skill => skill.name === name)!;
      expect(starter, name).toMatchObject({ name, enabled: true, source: "bundled", bundledName: name });
      expect(exampleSkill(starter.content), name).toBe(false);
      expect(starter.content, name).toContain("category: Getting started");
      expect(skillOperation(starter, library), name).toBe(operation);
      expect(assistantSkills([starter], [], true)[0]?.content, name).toContain("Read this workflow");
      const prompt = assistantSkills(library, [starter.id], true);
      expect(prompt.map(skill => skill.name), name).toEqual(order);
      // Every pass is there in full. What the editor may ask for beside them, captions or a hook, is described.
      expect(prompt.filter(skillLeftToRead).map(skill => skill.name), name).toEqual(asked);
      expect(skillOnRequest(starter).sort(), name).toEqual([...asked].sort());
    }
  });

  it("leaves routine decisions and web source checks to the editor’s preference across the shipped skills", () => {
    seedSkillList(app.ctx, BUNDLED_SKILLS);
    for (const skill of app.ctx.repos.skills.select()) {
      expect(skill.content, skill.name).not.toMatch(/any (?:remaining )?judgment calls or missing/i);
      expect(skill.content, skill.name).not.toMatch(/flag(?:ging)? (?:every |all )?(?:live-)?web-(?:discovered|found) (?:visual|source)/i);
    }
  });

  it("leaves the order of work, helper assignments and tool protocols out of bundled guidance", () => {
    for (const { folder, content } of BUNDLED_SKILLS) {
      expect(content, folder).not.toMatch(/chaining each pass in this order|work in this order|before you hand it back|before handing back/i);
      expect(content, folder).not.toMatch(/when handing off|helper model|separate visual editor|reviewGroup|playback_confirm|cover what this needs/i);
    }
  });

  it("installs find-sources as an opt-in Picture and graphics skill without chaining it into default workflows", () => {
    seedSkillList(app.ctx, BUNDLED_SKILLS);
    const library = app.ctx.repos.skills.select();
    const findSources = library.find(skill => skill.name === "find-sources")!;
    expect(findSources).toMatchObject({ name: "find-sources", enabled: true, source: "bundled", bundledName: "find-sources" });
    expect(exampleSkill(findSources.content)).toBe(false);
    expect(findSources.content).toContain("category: Picture and graphics");
    expect(findSources.content).toMatch(/skip web searching/i);
    expect(findSources.content).toMatch(/author, publication, date, wording and context/i);
    expect(assistantSkills([findSources], [], true)[0]?.content).toContain("Read this workflow");
    const prompt = assistantSkills(library, [findSources.id], true);
    expect(prompt.map(skill => skill.name)).toEqual(["b-roll", "motion-graphics", "find-sources"]);
    expect(prompt.filter(skillLeftToRead)).toEqual([]);
    // Routine b-roll, motion-graphics, and starter workflows keep live web lookup opt-in.
    for (const baseName of ["b-roll", "motion-graphics", "talking-head", "commentary", "video-essay"]) {
      const base = library.find(skill => skill.name === baseName)!;
      const basePrompt = assistantSkills(library.map(s => ({ ...s, enabled: true })), [base.id], true);
      expect(basePrompt.map(skill => skill.name), baseName).not.toContain("find-sources");
    }
    // A real visual for an unlinked subject remains an option even without a citation search.
    const broll = library.find(skill => skill.name === "b-roll")!;
    const motion = library.find(skill => skill.name === "motion-graphics")!;
    const matt = library.find(skill => skill.name === "matt-talking-head")!;
    for (const skill of [broll, motion, matt]) {
      expect(skill.content, skill.name).toMatch(/unlinked subjects?.*photo(?:graph)?s?.*(?:clips|pages)/i);
      expect(skill.content, skill.name).toMatch(/(?:source )?URLs?, licenses? and attribution/i);
    }
  });

  it("keeps a guide a workflow uses only when asked as a description, unless something else needs it in full", () => {
    const guide = (name: string, content: string, over: Partial<Skill> = {}): Skill => ({ id: `skl_${name}`, name, description: name, content, scope: "team",
      ownerId: null, projectId: null, agents: [], enabled: true, version: 1, ...over });
    const titles = guide("titles", "Large type."), captions = guide("captions", "Two lines, in the style of /titles.");
    const weekly = guide("weekly", "---\nname: weekly\non-request: captions\n---\nCut it. When asked, /captions.");
    const read = (library: Skill[], selected: string[]) => assistantSkills(library, selected, true).map(s => [s.name, skillLeftToRead(s) ? "described" : "full"]);
    const library = [captions, titles, weekly];
    // What a described guide builds on is left with it.
    expect(read(library, [weekly.id])).toEqual([["captions", "described"], ["weekly", "full"]]);
    // The editor picked it too, or another skill they picked always uses it.
    expect(read(library, [weekly.id, captions.id])).toEqual([["titles", "full"], ["captions", "full"], ["weekly", "full"]]);
    const always = guide("always", "Finish with /captions.");
    expect(read([...library, always], [weekly.id, always.id])).toEqual([["titles", "full"], ["captions", "full"], ["weekly", "full"], ["always", "full"]]);
    // Still pinned but switched off, it brings nothing along.
    expect(read([...library, { ...always, enabled: false }], [weekly.id, always.id])).toEqual([["captions", "described"], ["weekly", "full"]]);
  });

  it("lists the guides a request's prompt doesn't carry in full, with the work each is for", () => {
    const { ctx } = app;
    seedSkillList(ctx, BUNDLED_SKILLS);
    const project = ctx.repos.projects.insert(createProject("Weekly show"));
    const base = { projectId: project.id, agent: "codex", createdBy: { type: "human", name: "Editor" } } as const;
    const named = (name: string) => ctx.repos.skills.select("name = ?", [name])[0]!;
    const unread = (task: Parameters<typeof unreadGuides>[1]) => unreadGuides(ctx, task).map(guide => guide.name);
    // Nothing chosen: every stock guide is a line in the prompt, and each one that says what it is for is listed.
    const plain = createTask(ctx, { ...base, kind: "edit", instruction: "Tighten the intro.", context: {} });
    expect(unreadGuides(ctx, plain)).toContainEqual({ id: named("dialogue-pass").id, name: "dialogue-pass", before: ["dialogue_scan", "dialogue_apply_cuts"] });
    expect(unread(plain).sort()).toEqual(BUNDLED_SKILLS.filter(s => skillReadBefore(s).length).map(s => s.folder).sort());
    // Chosen, a workflow brings its passes in full. What it keeps for when it's asked, and guides it never calls, stay listed.
    const chosen = createTask(ctx, { ...base, kind: "edit", instruction: "/talking-head", context: { skillIds: [named("talking-head").id] } });
    expect(unread(chosen).sort()).toEqual(["add-captions", "multi-cam", "split-edits"]);
    // A guide of the editor's own can say what it is for, and one switched off is never named.
    createSkill(ctx, editor, { name: "my-titles", content: "---\nname: my-titles\ndescription: Mine.\nread-before: graphic_render\n---\nAlways lowercase.", scope: "team" });
    updateSkill(ctx, editor, named("color-match"), { enabled: false });
    expect(unread(chosen).sort()).toEqual(["add-captions", "multi-cam", "split-edits"]);
    const captions = createTask(ctx, { ...base, kind: "edit", instruction: "/add-captions", context: { skillIds: [named("add-captions").id] } });
    expect(unread(captions)).toContain("my-titles");
    // The chosen guide to the dialogue is the one that is followed: another for the same work isn't sent for.
    createSkill(ctx, editor, { name: "my-pace", content: "---\nname: my-pace\ndescription: Mine.\nread-before: dialogue_scan, dialogue_apply_cuts\n---\nLeave a quarter second.", scope: "team" });
    const pass = createTask(ctx, { ...base, kind: "edit", instruction: "/dialogue-pass", context: { skillIds: [named("dialogue-pass").id] } });
    expect(unreadGuides(ctx, pass).filter(guide => guide.before.some(work => work.startsWith("dialogue")))).toEqual([]);
    // One that shares a tool with it and is for other work besides stays listed.
    const graphics = createTask(ctx, { ...base, kind: "edit", instruction: "/motion-graphics", context: { skillIds: [named("motion-graphics").id] } });
    expect(unread(graphics)).toContain("b-roll");
    // House rules of the editor's own are in an open request's prompt already.
    expect(unread(plain)).not.toContain("my-titles");
    expect(unread(plain)).not.toContain("color-match");
  });

  it("gives a copy the editor hasn't edited the text a later release ships", () => {
    expect(seed(shipped)).toBe(1);
    // Turning a skill off or rewording its description isn't an edit of what it says.
    updateSkill(app.ctx, editor, saved(), { enabled: false });
    expect(seed(next)).toBe(1);
    expect(saved()).toMatchObject({ content: next, description: "Make a first dialogue edit.", version: 2, enabled: false });
    expect(app.ctx.repos.skillVersions.list(saved().id).at(-1)).toMatchObject({ author: { type: "scarlet" } });
  });

  it("leaves a skill alone once the editor has edited it", () => {
    seed(shipped);
    const mine = text("Cut false starts. Keep breaths under a third of a second.");
    updateSkill(app.ctx, editor, saved(), { content: mine });
    expect(saved().source).toBeUndefined();
    expect(seed(next)).toBe(0);
    expect(saved()).toMatchObject({ content: mine, version: 2 });
  });

  it("leaves the editor's independently authored guide active when it has the old command name", async () => {
    const mine = text("My own rules.");
    const own = createSkill(app.ctx, editor, { name: "first-cut-dialogue", content: mine, scope: "team" });
    expect(seed(next)).toBe(0);
    await upgrade();
    expect(saved()).toEqual(own);
    expect(assistantSkills(app.ctx.repos.skills.select(), [], true).find(s => s.id === own.id)).toEqual(own);
    expect(assistantSkills(app.ctx.repos.skills.select(), [publicGuide()!.id], true)).toEqual([publicGuide()]);
  });

  it("runs an editor's style that builds on the dialogue pass as a pass, with the guide read first", async () => {
    await upgrade();
    const style = createSkill(app.ctx, editor, { name: "my-style", scope: "team",
      content: "---\nname: my-style\ndescription: My joins and notes.\nextends: dialogue-pass\n---\n\nLeave a tenth of a second at a join.\n" });
    const run = createTask(app.ctx, { projectId: "prj_1", kind: "edit", agent: "codex", instruction: "/my-style",
      context: { skillIds: [style.id] }, createdBy: { type: "human", name: "Editor" } });
    expect(run.context.dialogueOperation).toBe("first-cut");
    expect(assistantSkills(app.ctx.repos.skills.select(), [style.id], true).map(s => s.name)).toEqual(["dialogue-pass", "my-style"]);
    // A style that builds on several guides brings each along, in the order it names them, ahead of itself.
    const framing = createSkill(app.ctx, editor, { name: "frame-screen-test", scope: "team", content: "---\nname: frame-screen-test\ndescription: Frame the screen.\n---\n\nFill the video.\n" });
    const layered = createSkill(app.ctx, editor, { name: "my-edit", scope: "team",
      content: "---\nname: my-edit\ndescription: My whole edit.\nextends: frame-screen-test, dialogue-pass, not-installed\n---\n\nMy camera sits bottom right.\n" });
    expect(assistantSkills(app.ctx.repos.skills.select(), [layered.id], true).map(s => s.name)).toEqual(["frame-screen-test", "dialogue-pass", "my-edit"]);
    expect(createTask(app.ctx, { projectId: "prj_1", kind: "edit", agent: "codex", instruction: "/my-edit",
      context: { skillIds: [layered.id] }, createdBy: { type: "human", name: "Editor" } }).context.dialogueOperation).toBe("first-cut");
    expect(framing.enabled).toBe(true);
    // A guide called in the text is brought along too, with the guides that one builds on, and each only once.
    const base = createSkill(app.ctx, editor, { name: "wide-first", scope: "team", content: "---\nname: wide-first\ndescription: Start wide.\n---\n\nStart on the whole window.\n" });
    const demo = createSkill(app.ctx, editor, { name: "demo-framing", scope: "team", content: "---\nname: demo-framing\ndescription: Frame demos.\n---\n\n/wide-first, then push in. A path like /usr/bin and `/wide-first` in code are not calls.\n" });
    const inline = createSkill(app.ctx, editor, { name: "my-inline", scope: "team",
      content: "---\nname: my-inline\ndescription: Called where it applies.\n---\n\nMy edit is a /dialogue-pass cut my way.\n\n## Demos\n\n/demo-framing, with my camera bottom right (see /wide-first). My own /my-inline is not a guide under it.\n" });
    expect(assistantSkills(app.ctx.repos.skills.select(), [inline.id], true).map(s => s.name)).toEqual(["dialogue-pass", "wide-first", "demo-framing", "my-inline"]);
    expect(createTask(app.ctx, { projectId: "prj_1", kind: "edit", agent: "codex", instruction: "/my-inline",
      context: { skillIds: [inline.id] }, createdBy: { type: "human", name: "Editor" } }).context.dialogueOperation).toBe("first-cut");
    expect(base.enabled && demo.enabled).toBe(true);
  });

  it("upgrades the untouched legacy dialogue guide in place, including its pins, history and disabled state", async () => {
    seed(shipped);
    const old = updateSkill(app.ctx, editor, saved(), { enabled: false, description: "Use on interviews." });
    const run = createTask(app.ctx, { projectId: "prj_1", kind: "edit", agent: "codex", instruction: "Edit this",
      context: { skillIds: [old.id] }, createdBy: { type: "human", name: "Editor" } });
    await upgrade();
    const updated = publicGuide()!;
    expect(updated).toMatchObject({ id: old.id, name: "dialogue-pass", bundledName: "dialogue-pass", enabled: false,
      source: "bundled", description: old.description, version: old.version + 1 });
    expect(saved()).toBeUndefined();
    expect(updated.content).toEqual(BUNDLED_SKILLS.find(s => s.folder === "dialogue-pass")!.content);
    expect(app.ctx.repos.skillVersions.list(old.id).map(v => v.content)).toEqual([old.content, updated.content]);
    expect(app.ctx.repos.tasks.get(run.id)?.context.skillIds).toEqual([old.id]);
    const mirror = (name: string) => readFile(join(app.ctx.paths.skills, "team", name, "SKILL.md"), "utf8");
    await expect(mirror(old.name)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await mirror(updated.name)).toEqual(updated.content);
    await upgrade();
    expect(publicGuide()).toEqual(updated);
  });

  it("keeps the editor's original dialogue workflow and seeds a separate default across restarts", async () => {
    seed(shipped);
    const mine = updateSkill(app.ctx, editor, saved(), { content: text("A cue unique to my editorial pass.") });
    const history = app.ctx.repos.skillVersions.list(mine.id);
    await upgrade();
    const generic = publicGuide()!;
    expect(generic).toMatchObject({ name: "dialogue-pass", bundledName: "dialogue-pass", source: "bundled", version: 1 });
    expect(generic.id).not.toBe(mine.id);
    await upgrade();
    expect(publicGuide()).toEqual(generic);
    // The editor's own wording stays; the upgrade adds only the line saying it guides the dialogue pass.
    expect(saved()).toEqual(withRuns(mine));
    expect(app.ctx.repos.skillVersions.list(mine.id).slice(0, -1)).toEqual(history);
    expect(await readFile(join(app.ctx.paths.skills, "team", mine.name, "SKILL.md"), "utf8")).toBe(saved().content);
    const library = app.ctx.repos.skills.select();
    expect(assistantSkills(library, [generic.id], true)).toEqual([generic]);
    expect(assistantSkills(library, [mine.id], true)).toEqual([saved()]);
    expect(assistantSkills(library, [], true).find(s => s.id === mine.id)?.content).toContain("Read this workflow");
    const renamed = updateSkill(app.ctx, editor, saved(), { name: "my-dialogue-cut" });
    expect(assistantSkills([renamed], [], true)[0]?.content).toContain("Read this workflow");
    expect(assistantSkills([renamed], [], false)).toEqual([renamed]);
  });

  it("preserves a custom old directory seed and an independently named custom destination", async () => {
    const local = createSkill(app.ctx, null, { name: "first-cut-dialogue", scope: "team", content: text("From my seed folder.") }, { source: "seed" });
    await upgrade();
    expect(saved()).toEqual(withRuns(local));
    deleteSkill(app.ctx, publicGuide()!);
    const own = createSkill(app.ctx, editor, { name: "dialogue-pass", scope: "team", content: "My separately written guide." });
    await upgrade();
    expect(saved()).toEqual(withRuns(local));
    expect(publicGuide()).toEqual(own);
  });

  it("keeps an independently seeded destination across an upgrade from the old stock workflow", async () => {
    seed(shipped);
    const old = saved();
    const local = { folder: "dialogue-pass", content: "---\nname: dialogue-pass\ndescription: Mine.\n---\nMy seed folder’s guide.\n" };
    expect(seedSkillList(app.ctx, [local], "seed")).toBe(1);
    const own = publicGuide()!;
    await upgrade();
    expect(publicGuide()).toEqual(withRuns(own));
    expect(saved()).toEqual(withRuns(old));
  });

  it("honors deletion of the original stock guide across an upgrade", async () => {
    seed(shipped);
    deleteSkill(app.ctx, saved(), editor);
    await upgrade();
    expect(saved()).toBeUndefined();
    expect(publicGuide()).toBeUndefined();
  });

  it("keeps a customized original after an editor deletes the separate public guide", async () => {
    seed(shipped);
    const own = updateSkill(app.ctx, editor, saved(), { content: text("Private style.") });
    await upgrade();
    deleteSkill(app.ctx, publicGuide()!, editor);
    await upgrade();
    expect(saved()).toEqual(withRuns(own));
    expect(publicGuide()).toBeUndefined();
  });

  it("adds the runs: line to an edited copy once, and leaves it out for good once the editor takes it out", async () => {
    seed(shipped);
    updateSkill(app.ctx, editor, saved(), { content: text("My own pass.") });
    await upgrade();
    const upgraded = saved();
    expect(skillRuns(upgraded).length).toBeGreaterThan(0);
    const mine = updateSkill(app.ctx, editor, upgraded, { content: upgraded.content.replace(`${RUNS}\n`, "") });
    expect(skillRuns(mine)).toEqual([]);
    await upgrade();
    await upgrade();
    expect(saved()).toEqual(mine);
    expect(app.ctx.repos.skillVersions.list(mine.id).at(-1)?.version).toBe(mine.version);
  });

  it("gives an edited copy of a shipped skill the kind of work it now says it guides", async () => {
    const stock = BUNDLED_SKILLS.find(s => s.folder === "motion-graphics")!.content;
    expect(skillGuides({ content: stock })).toEqual(["motion-graphics"]);
    seedSkillList(app.ctx, [{ folder: "motion-graphics", content: stock.replace(/runs: motion-graphics\r?\n/, "") }]);
    const copy = () => app.ctx.repos.skills.select("name = ?", ["motion-graphics"])[0]!;
    updateSkill(app.ctx, editor, copy(), { content: `${copy().content}\nMy own cards.\n` });
    await upgrade();
    expect(skillGuides(copy())).toEqual(["motion-graphics"]);
    expect(copy().content).toContain("My own cards.");
  });

  it("gives a skill its header's whole summary where an earlier Scarlet stored the first line or the escape codes, and counts no edit", async () => {
    const stored = (name: string, lines: string, description: string) => app.ctx.repos.skills.put({
      ...createSkill(app.ctx, editor, { name, scope: "team", content: `---\nname: ${name}\n${lines}\n---\n\nCut.\n` }), description, updatedAt: "2026-11-01T00:00:00.000Z" });
    const folded = stored("folded", "description: >-\n  Cut tight,\n  keep the laughs.", ">-");
    const long = stored("long", "description: Cut tight,\n  keep the laughs.", "Cut tight,");
    const quoted = stored("quoted", 'description: "Cut to \\"the point\\""', 'Cut to \\"the point\\"');
    // One the editor wrote for the list alone is theirs.
    const own = stored("own", "description: >-\n  Cut tight,\n  keep the laughs.", "My summary");
    await upgrade();
    expect([folded, long, quoted, own].map(skill => app.ctx.repos.skills.get(skill.id))).toEqual([
      { ...folded, description: "Cut tight, keep the laughs." },
      { ...long, description: "Cut tight, keep the laughs." },
      { ...quoted, description: 'Cut to "the point"' },
      own,
    ]);
  });

  it("gives an edited copy the line saying what it is to be read before, as it ships, once", async () => {
    const stock = BUNDLED_SKILLS.find(s => s.folder === "split-edits")!.content;
    const line = /^read-before: .*$/m.exec(stock)![0].trim();
    seedSkillList(app.ctx, [{ folder: "split-edits", content: stock.replace(/read-before: .*\r?\n/, "") }]);
    const copy = () => app.ctx.repos.skills.select("name = ?", ["split-edits"])[0]!;
    updateSkill(app.ctx, editor, copy(), { content: `${copy().content}\nNever on a joke.\n` });
    await upgrade();
    expect(copy().content).toContain(`\n${line}\n---`);
    expect(copy().content).toContain("Never on a joke.");
    // Taken out by the editor, it stays out.
    const mine = updateSkill(app.ctx, editor, copy(), { content: copy().content.replace(`${line}\n`, "") });
    await upgrade();
    expect(copy()).toEqual(mine);
  });

  it("leaves a line an edited copy has with nothing named in it, however often the engine starts", async () => {
    const stock = BUNDLED_SKILLS.find(s => s.folder === "split-edits")!.content;
    seedSkillList(app.ctx, [{ folder: "split-edits", content: stock.replace(/read-before: .*\r?\n/, "read-before:\n") }]);
    const copy = () => app.ctx.repos.skills.select("name = ?", ["split-edits"])[0]!;
    const mine = updateSkill(app.ctx, editor, copy(), { content: `${copy().content}\nNever on a joke.\n` });
    await upgrade();
    expect(copy()).toEqual(mine);
  });

  it("makes a stock skill edited under an earlier build the editor's own, and keeps unedited ones current", async () => {
    await app.ctx.close();
    const path = join(dataDir, "scarlet.db");
    await rm(path);
    const db = new Db(path);
    migrate(db, 19); // Before edited stock skills became the editor's own.
    const row = (id: string, name: string, extra: object) => db.prepare("INSERT INTO skills (id, name, scope, json, created_at, updated_at) VALUES (?, ?, 'team', ?, '', '')")
      .run(id, name, JSON.stringify({ id, name, description: "", content: shipped.replace("first-cut-dialogue", name), scope: "team", source: "bundled", ...extra }));
    const unedited = shipped.replace("first-cut-dialogue", "untouched");
    row("skl_a", "untouched", { stockBase: unedited });
    row("skl_b", "merged", { stockBase: "An earlier stock text.", stockUpdate: { available: true, hash: "abc" } });
    row("skl_c", "no-base", {});
    db.close();
    app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
    const raw = (id: string) => JSON.parse((app.ctx.db.prepare("SELECT json FROM skills WHERE id = ?").get(id) as { json: string }).json);
    expect(raw("skl_a")).toMatchObject({ source: "bundled" });
    expect(raw("skl_b").source).toBeUndefined();
    expect(raw("skl_c").source).toBeUndefined();
    for (const id of ["skl_a", "skl_b", "skl_c"]) expect(Object.keys(raw(id))).not.toEqual(expect.arrayContaining(["stockBase", "stockUpdate"]));
  });
});

describe("a stock skill the editor deleted", () => {
  let dataDir: string;
  let app: ScarletApp;
  // Each launch seeds the bundled set, as the app does when it opens.
  const launch = () => { app = createApp({ dataDir, env: {}, log: () => {} }); };
  const named = (name: string) => app.ctx.repos.skills.select("name = ?", [name])[0];
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "scarlet-skills-"));
    launch();
  });
  afterEach(async () => {
    await app.ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("stays deleted at the next launch, and leaves its name free for a skill of the editor's own", async () => {
    const stock = named("frame-screen")!;
    expect(stock).toMatchObject({ source: "bundled", enabled: true });
    const deleted = await app.app.request(`/api/skills/${stock.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
    expect(deleted.status).toBe(200);
    // A skill Scarlet took away itself wasn't the editor's decision, so the next launch still seeds it.
    deleteSkill(app.ctx, named("add-captions")!);
    await app.ctx.close();
    launch();
    expect(named("frame-screen")).toBeUndefined();
    expect(named("add-captions")).toMatchObject({ source: "bundled", enabled: true });
    // One the editor had edited is theirs, with nothing left to say Scarlet came with it. Deleted, it stays deleted too.
    const edited = updateSkill(app.ctx, editor, named("add-captions")!, { content: named("add-captions")!.content + "\nKeep captions to two lines.\n" });
    expect(edited.source).toBeUndefined();
    deleteSkill(app.ctx, edited, editor);
    await app.ctx.close();
    launch();
    expect(named("add-captions")).toBeUndefined();

    // Made again by hand under the same name, it is the editor's own skill, and seeding leaves it as they wrote it.
    const own = createSkill(app.ctx, editor, { name: "frame-screen", content: "---\nname: frame-screen\ndescription: Mine.\n---\n\nMy own framing.\n", scope: "team" });
    await app.ctx.close();
    launch();
    expect(named("frame-screen")).toMatchObject({ id: own.id, content: own.content, version: 1 });
    expect(named("frame-screen")!.source).toBeUndefined();
  });

  it("knows a stock skill by where it came from, never by its name", async () => {
    // Renamed, a stock workflow is still read when it applies.
    const clips = updateSkill(app.ctx, editor, named("clips")!, { name: "my-clips" });
    expect(assistantSkills([clips], [], true)[0]?.content).toContain("Read this workflow");
    // A skill the editor wrote from scratch is their house rules, read in full, whatever they call it.
    deleteSkill(app.ctx, named("hook")!);
    const own = createSkill(app.ctx, editor, { name: "hook", content: "---\nname: hook\ndescription: Mine.\n---\n\nMy own hook.\n", scope: "team" });
    expect(assistantSkills([own], [], true)).toEqual([own]);
    // Deleting it deletes nothing Scarlet came with: the next launch brings the stock skill of that name back.
    deleteSkill(app.ctx, own, editor);
    expect(app.ctx.repos.activity.select("type = 'skill.deleted'").at(-1)?.data.stockSkill).toBeUndefined();
    await app.ctx.close();
    launch();
    expect(named("hook")).toMatchObject({ source: "bundled", bundledName: "hook" });
    // The renamed one is that stock skill still, so no second copy of it comes back under its old name.
    expect(named("clips")).toBeUndefined();
    expect(named("my-clips")).toMatchObject({ id: clips.id, bundledName: "clips" });
    // A library an earlier Scarlet brought it back to keeps both.
    createSkill(app.ctx, null, { name: "clips", content: clips.content, scope: "team" }, { source: "bundled" });
    await app.ctx.close();
    launch();
    expect([named("clips"), named("my-clips")]).toMatchObject([{ bundledName: "clips" }, { id: clips.id }]);
  });

  it("still brings a stock skill the editor renamed to the workflows that call it by its first name", async () => {
    const stock = named("motion-graphics")!, workflow = named("talking-head")!;
    const called = () => assistantSkills(app.ctx.repos.skills.select(), [workflow.id], true).map(s => s.id);
    const before = called();
    expect(before).toContain(stock.id);
    updateSkill(app.ctx, editor, stock, { name: "my-graphics", content: `${stock.content}\nMy cards stay up for 3 s.\n` });
    await app.ctx.close();
    launch();
    expect(called()).toEqual(before);
    const project = app.ctx.repos.projects.insert(createProject("Demo"));
    const task = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Edit my video.",
      context: { skillIds: [workflow.id] }, createdBy: { type: "human", name: "Editor" } });
    const prompt = taskPrompt(app.ctx, task).systemPrompt;
    expect(prompt).toContain("My cards stay up for 3 s.");
    expect(prompt).toMatch(/This builds on [^\n]*, my-graphics \(called motion-graphics here\)/);
  });
});

describe("skills that the workflows replaced", () => {
  let dataDir: string;
  let app: ScarletApp;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "scarlet-skills-"));
    app = createApp({ dataDir, env: {}, log: () => {} });
  });
  afterEach(async () => {
    await app.ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const named = (name: string) => app.ctx.repos.skills.select("name = ?", [name])[0];
  // The two starter shortcuts Scarlet shipped as quick actions, word for word.
  const shipped = [
    { id: "act_pauses", name: "Tighten pauses here", target: "playhead" as const,
      instruction: "Tighten the pauses around this moment so it flows naturally. Keep breaths that help the rhythm." },
    { id: "act_deadair", name: "Remove dead air and repeated lines", target: "video" as const,
      instruction: "Go through the whole cut using the word-timed transcript and the waveform. Remove dead air (pauses longer than about half a second, except deliberate beats) and repeated lines or false starts, keeping the best take of each line. Never cut inside a word. Make it one change with every spot." },
  ];
  const saveAction = (action: typeof shipped[number]) => app.ctx.repos.actions.put({ ...action, scope: "team", ownerId: null, createdBy: null });
  // The guide as one release shipped it.
  const guide = [
    "---",
    "name: scarlet-basics",
    "description: Use the current Scarlet project, version and review notes as the starting point for an edit.",
    "agents: []",
    "---",
    "",
    "# Scarlet Basics",
    "",
    "Start each editing turn with `project_get`. Use the editor’s referenced version and position to identify the passage. `timeline_at` maps a playhead time to each clip’s source time. `timeline_get` shows the clip properties needed for a patch.",
    "",
    "Choose a workflow by the outcome the editor requested. A change to the words, a change to their sound and a change to the picture can each be made independently. Use the tools enabled for the project. When available, `change_review_cut` compares a changed spot by `changeId` and zero-based `index`. Repeat the call if Scarlet is preparing the preview. Request `includeAudio` only if you can play the returned WAV. Otherwise, give the editor the time to check in Scarlet’s player.",
    "",
    "Submit one versioned change per editorial idea. Include the relevant `noteIds` when responding to feedback. Describe what changed and where. Check the returned state before reporting that an edit was applied or building on it. For alternatives, start each from the same version and leave the choice to the editor.",
    "",
  ].join("\n");
  const uses = (skillIds: string[]) => createTask(app.ctx, { projectId: "prj_1", kind: "edit", agent: "claude", instruction: "Tighten it",
    context: { skillIds }, createdBy: { type: "human", name: "Editor" } });
  const usedBy = (taskId: string) => app.ctx.repos.tasks.get(taskId)!.context.skillIds;

  // Last stock revisions of the two retired workflows.
  const render = [
    "---",
    "name: render-verify",
    "description: Render a requested Scarlet delivery or verify a specific export, file property or quality-check range.",
    "category: Delivery",
    "---",
    "",
    "# Render and verify",
    "",
    "Render what the editor asked for, or check a file against the delivery brief. The brief decides which version, passages and properties matter.",
    "",
    "`render_request` renders a range, or the whole video when the editor asks for a delivery. `render_status` with `inspectFile` measures the finished file, to compare with the project settings from `project_get`. `change_get` lists the renders of a change.",
    "",
    "A render Scarlet's engine made and a local copy saved through **Export video** are separate files.",
    "",
  ].join("\n");
  const screen = [
    "---",
    "name: screen-recording",
    "description: Reframe, pan or zoom an existing moving screen recording in Scarlet so the action stays readable.",
    "category: Picture and graphics",
    "---",
    "",
    "# Frame a screen recording",
    "",
    "Keep the action readable. The screen action and the editor's request decide the framing, the move and its timing.",
    "",
    "`frame_contact_sheet` in activity mode shows what changes on screen: pointer movement, menus, results appearing. `timeline_at` finds the screen clip and any overlays at a moment. `timeline_propose` sets a clip's scale, crop, position and keyframes.",
    "",
  ].join("\n");

  it("removes old stock render and screen workflows on upgrade and maps the screen pins to frame-screen once", async () => {
    const oldRender = createSkill(app.ctx, null, { name: "render-verify", scope: "team", content: render }, { source: "bundled" });
    const oldScreen = createSkill(app.ctx, null, { name: "screen-recording", scope: "team", content: screen.replaceAll("\n", "\r\n") }, { source: "seed" });
    const framing = named("frame-screen")!, captions = named("add-captions")!;
    const run = uses([oldScreen.id, captions.id, oldRender.id, framing.id]);
    app.ctx.repos.tasks.put({ ...run, state: "done" });
    await app.ctx.close();
    app = createApp({ dataDir, env: {}, log: () => {} });
    expect([named("render-verify"), named("screen-recording")]).toEqual([undefined, undefined]);
    expect(named("frame-screen")).toEqual(framing);
    expect(usedBy(run.id)).toEqual([framing.id, captions.id]);
    retireMergedSkills(app.ctx);
    expect(usedBy(run.id)).toEqual([framing.id, captions.id]);
    expect(app.ctx.repos.activity.select("type = 'skill.deleted'")).toEqual([]);
  });

  it.each(["enabled", "deleted", "disabled"])("honors queued workflow selections when Frame Screen is %s", async setting => {
    const framing = named("frame-screen")!;
    if (setting === "deleted") deleteSkill(app.ctx, framing, editor);
    else if (setting === "disabled") updateSkill(app.ctx, editor, framing, { enabled: false });
    const oldScreen = createSkill(app.ctx, null, { name: "screen-recording", scope: "team", content: screen }, { source: "bundled" });
    const oldRender = createSkill(app.ctx, null, { name: "render-verify", scope: "team", content: render }, { source: "bundled" });
    const screenRun = uses([oldScreen.id]), renderRun = uses([oldRender.id]);
    await app.ctx.close();
    app = createApp({ dataDir, env: {}, log: () => {} });
    for (const [task, skill] of [[screenRun, oldScreen], [renderRun, oldRender]] as const) {
      expect(usedBy(task.id)).toEqual([skill.id]);
      const saved = named(skill.name)!;
      expect(assistantSkills([saved], usedBy(task.id), true)).toEqual([skill]);
      expect(assistantSkills([saved], [], true)[0]?.content).toContain("Read this workflow");
      app.ctx.repos.tasks.put({ ...task, state: "done" });
    }
    retireMergedSkills(app.ctx);
    expect([named("render-verify"), named("screen-recording")]).toEqual([undefined, undefined]);
  });

  it("preserves a personal copy and customized seed text when they use retired names", () => {
    const own = createSkill(app.ctx, editor, { name: "render-verify", scope: "team", content: render });
    const custom = createSkill(app.ctx, null, { name: "screen-recording", scope: "team", content: screen + "Use my framing." }, { source: "seed" });
    const run = uses([own.id, custom.id]);
    retireMergedSkills(app.ctx);
    expect(named("render-verify")).toEqual(own);
    expect(named("screen-recording")).toEqual(custom);
    expect(usedBy(run.id)).toEqual([own.id, custom.id]);
  });

  // Last stock revision of one of the four workflows the public set dropped on 2026-11-13.
  const smoothing = [
    "---",
    "name: smooth-audio-cuts",
    "description: Fix clicks or abrupt room-tone changes at existing dialogue joins in Scarlet while preserving picture timing.",
    "category: Sound",
    "---",
    "",
    "# Smooth audio edits",
    "",
    "Fix a click or a change of room tone at a join without moving the picture. The recording and the brief decide the transition.",
    "",
    "A short centered audio crossfade is usually enough at a dialogue join. Reach further when a join still draws attention: a longer fade where the room tone changes, a shorter one where a word starts right after the cut, or a fade shaped differently on each side.",
    "",
    "Listen at both ends of the fade. It should not clip the start or end of a word, double a syllable, or uncover a gap or a breath that was cut away. Keep intentional pauses as they are, and change nothing in the picture.",
    "",
    "`timeline_crossfade_audio`, `timeline_propose`, `timeline_join_audit` and `timeline_diff` cover what this needs.",
    "",
  ].join("\n");

  it("ships the stock skills in skills/, and removes unedited copies of the rest on upgrade", async () => {
    expect(app.ctx.repos.skills.select().map(skill => skill.name).sort()).toEqual(["add-captions", "b-roll", "brian-edit-style", "clean-up-audio", "clips", "color-match", "commentary", "dialogue-pass", "even-levels", "find-sources", "fit-length", "frame-screen", "highlight-reel", "hook", "matt-talking-head", "motion-graphics", "multi-cam", "music-under-speech", "podcast", "product-demo", "punch-in", "short", "speed-through-waits", "split-edits", "sponsor-segue", "talking-head", "transitions", "tutorial", "video-essay", "vlog"]);
    const stock = createSkill(app.ctx, null, { name: "smooth-audio-cuts", scope: "team", content: smoothing }, { source: "bundled" });
    const run = uses([stock.id]);
    app.ctx.repos.tasks.put({ ...run, state: "done" });
    await app.ctx.close();
    app = createApp({ dataDir, env: {}, log: () => {} });
    expect(named("smooth-audio-cuts")).toBeUndefined();
    expect(usedBy(run.id)).toEqual([]);
    // One the editor wrote under that name stays theirs.
    const own = createSkill(app.ctx, editor, { name: "smooth-audio-cuts", scope: "team", content: smoothing + "Use six frames.\n" });
    retireMergedSkills(app.ctx);
    expect(named("smooth-audio-cuts")).toEqual(own);
    // An unedited stock make-shorts skill leaves on upgrade too.
    const makeShorts = [
      "---",
      "name: make-shorts",
      "description: Choose the strongest self-contained moments of a long video and cut each into a short that works on its own, framed for its shape and captioned.",
      "category: Story and pacing",
      "---",
      "",
      "# Make shorts",
      "",
      "A short is a moment someone who never saw the long video stops scrolling for, follows and finishes. Choose moments a stranger understands from their first words, and that pay off before they end.",
      "",
      "## Choosing the moments",
      "",
      "Read the whole finished edit before choosing. The strongest moments usually have one of these: a claim stated plainly and backed up, a story with a turn, a surprising number or result, a disagreement, a mistake and its fix, a line people would quote. Prefer a moment with energy in the voice over a calmer one that says the same thing.",
      "",
      "A moment stands on its own when it needs nothing said before it. If it leans on \"as I said\", \"that\", \"this one\" or a name never introduced, start earlier or choose another. It ends on its payoff, not on the sentence that leads into the next topic.",
      "",
      "Choose moments far enough apart in the video that the shorts don't repeat each other. Fewer strong shorts beat filling the count with weak ones: when only two moments stand on their own, make two.",
      "",
      "Name each short with a few words a viewer would recognise it by, from what is said in it.",
      "",
      "## Cutting a moment",
      "",
      "Open on the strongest line you can without losing the sense: the hook comes first, the setup after it if it is needed at all. Inside the moment, take out what slows it: asides, repeated points, long pauses, a false start. Keep the speaker's rhythm; a short is tighter than the long video, not breathless.",
      "",
      "Stay under the length the editor asked for, and don't pad a moment to reach it.",
      "",
      "## Framing",
      "",
      "Fill the shape. Keep the speaker's face in the upper middle of the frame, with room above the head, and follow them if they move rather than letting them drift to an edge. When the video shows a screen, put the part being used or read where it can be read, with the speaker below it, and change the frame only when what matters changes.",
      "",
      "## Captions",
      "",
      "When the editor wants captions, caption every word that is spoken, in short lines a viewer reads at a glance, large and placed low enough to keep the face clear and high enough to stay clear of the app's buttons along the bottom. Follow the project's style guide when it has one.",
      "",
      "`timeline_transcript`, `frame_contact_sheet`, `timeline_propose`, `captions_generate` and `shorts_plan` cover what this needs.",
      "",
    ].join("\n");
    createSkill(app.ctx, null, { name: "make-shorts", scope: "team", content: makeShorts }, { source: "bundled" });
    retireMergedSkills(app.ctx);
    expect(named("make-shorts")).toBeUndefined();
  });

  it("preserves an old workflow while the editor is revising it", () => {
    const skill = createSkill(app.ctx, null, { name: "screen-recording", scope: "team", content: screen }, { source: "seed" });
    createTask(app.ctx, { projectId: "prj_1", kind: "skill_edit", agent: "codex", instruction: "Follow the selected window.",
      context: { skillId: skill.id }, createdBy: { type: "human", name: "Editor" } });
    retireMergedSkills(app.ctx);
    expect(named("screen-recording")).toEqual(skill);
  });

  it("retires the shipped shortcuts a dialogue pass covers, and points the runs that used them at it", () => {
    for (const action of shipped) saveAction(action);
    migrateQuickActions(app.ctx);
    const pauses = named("tighten-pauses-here")!, deadAir = named("remove-dead-air-and-repeated-lines")!;
    expect([pauses.source, deadAir.source]).toEqual(["quick-action:act_pauses", "quick-action:act_deadair"]);
    const dialogue = named("dialogue-pass")!, captions = named("add-captions")!;
    const both = uses([pauses.id, captions.id, deadAir.id]), neither = uses([captions.id]), plain = uses([]);
    retireMergedSkills(app.ctx);
    expect([named("tighten-pauses-here"), named("remove-dead-air-and-repeated-lines")]).toEqual([undefined, undefined]);
    // Both shortcuts become the one pass, once, in the place of the first.
    expect(usedBy(both.id)).toEqual([dialogue.id, captions.id]);
    expect(usedBy(neither.id)).toEqual([captions.id]);
    expect(usedBy(plain.id)).toEqual([]);
    // Scarlet took them away, not the editor: nothing in the history says they deleted a skill.
    expect(app.ctx.repos.activity.select("type = 'skill.deleted'")).toEqual([]);
  });

  it("keeps a shortcut the editor reworded, and one of that name they wrote themselves", () => {
    saveAction({ ...shipped[0]!, instruction: "Tighten the pauses here, but leave the long one before the reveal." });
    migrateQuickActions(app.ctx);
    const reworded = named("tighten-pauses-here")!;
    const own = createSkill(app.ctx, null, { name: "remove-dead-air-and-repeated-lines", scope: "team",
      content: "---\nname: remove-dead-air-and-repeated-lines\ndescription: Mine.\n---\n\nMy own pass.\n" });
    const run = uses([reworded.id, own.id]);
    retireMergedSkills(app.ctx);
    expect(named("tighten-pauses-here")).toMatchObject({ id: reworded.id });
    expect(named("remove-dead-air-and-repeated-lines")).toMatchObject({ id: own.id });
    expect(usedBy(run.id)).toEqual([reworded.id, own.id]);
  });

  it("keeps the shipped shortcuts while there is no dialogue pass to take their place", () => {
    deleteSkill(app.ctx, named("dialogue-pass")!);
    saveAction(shipped[0]!);
    migrateQuickActions(app.ctx);
    retireMergedSkills(app.ctx);
    expect(named("tighten-pauses-here")).toMatchObject({ source: "quick-action:act_pauses" });
  });

  it("retires the guide Scarlet shipped, unless the editor made it theirs", () => {
    const stock = createSkill(app.ctx, null, { name: "scarlet-basics", content: guide, scope: "team" }, { source: "bundled" });
    const run = uses([stock.id, named("add-captions")!.id]);
    retireMergedSkills(app.ctx);
    expect(named("scarlet-basics")).toBeUndefined();
    // Nothing replaces the guide, so a run that used it just no longer does.
    expect(usedBy(run.id)).toEqual([named("add-captions")!.id]);

    // The same words under the editor's name, or the stock guide with their changes, stays.
    const theirs = createSkill(app.ctx, null, { name: "scarlet-basics", content: guide, scope: "team" });
    retireMergedSkills(app.ctx);
    expect(named("scarlet-basics")).toMatchObject({ id: theirs.id });
    deleteSkill(app.ctx, theirs);
    const edited = createSkill(app.ctx, null, { name: "scarlet-basics", content: guide + "\nAlways check the levels.\n", scope: "team" }, { source: "seed" });
    retireMergedSkills(app.ctx);
    expect(named("scarlet-basics")).toMatchObject({ id: edited.id });
  });

  it("saves and clears favorite without changing version, updatedAt, or stock updates", async () => {
    const shipped = (n: number) => `---\nname: punch-in-fav\ndescription: Punch in.\n---\n\nRelease ${n}.\n`;
    seedSkillList(app.ctx, [{ folder: "punch-in-fav", content: shipped(1) }]);
    const skill = named("punch-in-fav")!;
    const auth = { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" };

    const favRes = await app.app.request(`/api/skills/${skill.id}`, { method: "PUT", headers: auth, body: JSON.stringify({ favorite: true }) });
    expect(favRes.status).toBe(200);
    const favorited = (await favRes.json()).skill;
    expect(favorited).toMatchObject({ id: skill.id, favorite: true, version: skill.version, source: "bundled", updatedAt: skill.updatedAt });

    // A later release still updates the unedited stock skill and keeps its favorite mark.
    expect(seedSkillList(app.ctx, [{ folder: "punch-in-fav", content: shipped(2) }])).toBe(1);
    expect(named("punch-in-fav")).toMatchObject({ favorite: true, content: shipped(2), version: 2, source: "bundled" });

    // Unfavoriting clears favorite without bumping version.
    const unfavRes = await app.app.request(`/api/skills/${skill.id}`, { method: "PUT", headers: auth, body: JSON.stringify({ favorite: false }) });
    expect(unfavRes.status).toBe(200);
    const unfavorited = (await unfavRes.json()).skill;
    expect(unfavorited.favorite).toBeUndefined();
    expect(unfavorited.version).toBe(2);

    // Creating a new skill already favorited persists favorite: true.
    const createdRes = await app.app.request("/api/skills", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "my-fav", content: "---\nname: my-fav\ndescription: Quick.\n---\n\nSteps.\n", favorite: true }),
    });
    expect(createdRes.status).toBe(201);
    expect((await createdRes.json()).skill).toMatchObject({ name: "my-fav", favorite: true });
  });

  it("ships clean skills with no merge conflict markers", () => {
    for (const skill of BUNDLED_SKILLS) {
      expect(skill.content, `${skill.folder} contains merge conflict markers`).not.toMatch(/^(?:<<<<<<< |=======$|>>>>>>> )/m);
    }
  });
});
