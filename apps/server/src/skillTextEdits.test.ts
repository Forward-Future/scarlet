import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { withStandaloneTools } from "@scarlet/mcp/cli";
import { ScarletClient, skillGuides, skillLeadTasks, type WsEvent } from "@scarlet/shared";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";

let dir: string, workspace: ScarletApp, api: ScarletClient;
const external = new Client({ name: "skill-test", version: "1" });
const inApp = new Client({ name: "editor-test", version: "1" });
const manage = (skillId: string, args: Record<string, unknown>) =>
  external.callTool({ name: "skill_manage", arguments: { skillId, ...args } });
const said = (result: Awaited<ReturnType<typeof manage>>) => (result.content as { text: string }[])[0]!.text;
const json = (result: Awaited<ReturnType<typeof manage>>) => {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return JSON.parse(said(result));
};
/** A request in Scarlet changing a skill, as it does when the editor asks to save something into one. */
const ask = (skillId: string, args: Record<string, unknown>) =>
  inApp.callTool({ name: "skill_manage", arguments: { skillId, ...args } });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-skill-edits-"));
  workspace = createApp({ dataDir: dir, env: {}, log: () => {} });
  const fetch: typeof globalThis.fetch = (input, init) => Promise.resolve(workspace.app.request(input, init));
  api = new ScarletClient({ baseUrl: "https://fixture.test", token: accessToken(workspace.ctx), fetch });
  const projectId = (await api.createProject({ name: "Current" })).project.id;
  for (const client of [external, inApp]) {
    const server = createScarletMcpServer(api, { projectId, allowProjectSwitch: client === external, author: { type: "agent", name: "Fixture" }, fetch });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
  }
});

afterAll(async () => {
  await Promise.all([external.close(), inApp.close()]);
  await workspace?.ctx.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("patches original passages literally in a single version, leaving the header, flags and earlier text intact", async () => {
  const header = "---\nname: clean-up\ndescription: Pace\n---\n\n";
  const content = header + "Drop breaths.\nKeep pauses.\n";
  const { skill } = await api.createSkill({ name: "clean-up", content, enabled: false, favorite: true });
  const read = json(await external.callTool({ name: "skills_list", arguments: { skillId: skill.id, includeDisabled: true, includeVersion: true } }));
  expect(read).toMatchObject({ content, version: 1 });
  const saved = json(await manage(skill.name, { action: "patch", baseVersion: read.version, edits: [
    { oldText: "Keep", newText: "Drop" },
    { oldText: "Drop", newText: "Keep $&" },
  ] }));
  expect(saved.skill).toMatchObject({ id: skill.id, version: 2 });
  const latest = await api.skill(skill.id);
  expect(latest.skill).toMatchObject({ content: header + "Keep $& breaths.\nDrop pauses.\n", enabled: false, favorite: true });
  expect(latest.versions).toHaveLength(2);
  expect(latest.versions).toContainEqual(expect.objectContaining({ version: 1, content }));
});

it("patches a passage of several lines in a skill with Windows line endings, and leaves those as they are", async () => {
  const windows = (text: string) => text.replace(/\n/g, "\r\n");
  // The second skill's opening went through an earlier revision, which writes plain newlines.
  for (const [name, opening] of [["windows", windows], ["mixed", (text: string) => text]] as const) {
    const { skill } = await api.createSkill({ name: `${name}-endings`, content: opening("# Pace\n\nDrop breaths.\n") + windows("Keep pauses.\n\nNo music.\n") });
    json(await manage(skill.id, { action: "patch", edits: [
      { oldText: "\n\nNo music.", newText: "" },
      { oldText: "Drop breaths.\nKeep pauses.", newText: "Keep breaths.\nDrop pauses." },
    ] }));
    expect((await api.skill(skill.id)).skill.content, name).toBe(opening("# Pace\n\n") + windows("Keep breaths.\nDrop pauses.\n"));
  }
});

it("leaves the Windows line endings of a skill saved whole with plain ones, as its page and a model write them", async () => {
  const windows = (text: string) => text.replace(/\n/g, "\r\n");
  const text = (rule: string) => `---\nname: whole-endings\ndescription: Pace\n---\n\nDrop breaths.\n${rule}\n`;
  const { skill } = await api.createSkill({ name: "whole-endings", content: windows(text("Keep pauses.")) });
  const save = () => api.updateSkill(skill.id, { content: text("Drop pauses."), baseVersion: 1 });
  expect((await save()).skill).toMatchObject({ version: 2, content: windows(text("Drop pauses.")) });
  // Sent again after its answer was lost, it finds its own text there.
  expect((await save()).skill.version).toBe(2);
});

it("rejects the entire batch for missing, ambiguous, overlapping or empty passages", async () => {
  const { skill } = await api.createSkill({ name: "unambiguous", content: "Keep aaa intact." });
  const first = { oldText: "Keep", newText: "Leave" };
  for (const oldText of ["missing", "aa", "Keep aaa", "", "Leave"]) {
    const result = await manage(skill.id, { action: "patch", edits: [first, { oldText, newText: "B" }] });
    expect(result.isError, oldText).toBe(true);
  }
  const latest = await api.skill(skill.id);
  expect(latest.skill).toEqual(skill);
  expect(latest.versions).toHaveLength(1);
});

it("appends below the chosen section, ignoring code examples and retaining subsections and line endings", async () => {
  const start = "# Pace\r\n\r\n~~~md\r\n## Tips\r\n~~~\r\n\r\n## Tips\r\nKeep.\r\n### More\r\nHere.\r\n\r\n";
  const end = "## Outro\r\nDone.";
  const { skill } = await api.createSkill({ name: "pacing", content: start + end });
  const saved = json(await manage(skill.id, { action: "append", afterHeading: "Tips", text: "One.\nTwo." }));
  expect(saved.skill.version).toBe(2);
  expect((await api.skill(skill.id)).skill.content).toEqual(start + "One.\r\nTwo.\r\n\r\n" + end);
  const last = json(await manage(skill.id, { action: "append", text: "Final." }));
  expect(last.skill.version).toBe(3);
  expect((await api.skill(skill.id)).skill.content).toMatch(/Done\.\r\n\r\nFinal\./);
});

it("never falls back to appending elsewhere or silently ignores a partial edit", async () => {
  const { skill } = await api.createSkill({ name: "tips", content: "## Tips\nOne.\n## Tips\nTwo." });
  for (const args of [
    { action: "append", text: "More", afterHeading: "## Tips" },
    { action: "append", text: "More", afterHeading: "Tip" },
    { action: "append", text: "  " },
    { action: "append", text: "More", edits: [{ oldText: "One", newText: "Two" }] },
    { action: "update", content: "Overwrite", baseVersion: 42 },
  ]) expect((await manage(skill.id, args)).isError).toBe(true);
  expect((await api.skill(skill.id)).skill).toEqual(skill);
});

it("allows only one save against a shared version and preserves concurrent unguarded additions", async () => {
  const { skill } = await api.createSkill({ name: "guarded", content: "First." });
  const results = await Promise.all([
    manage(skill.id, { action: "append", baseVersion: 1, text: "Second." }),
    manage(skill.id, { action: "patch", baseVersion: 1, edits: [{ oldText: "First.", newText: "Changed." }] }),
  ]);
  expect(results.filter(r => !r.isError)).toHaveLength(1);
  expect(JSON.stringify(results.find(r => r.isError)?.content)).toContain("version 2");
  await Promise.all(["Alpha", "Beta"].map(text => manage(skill.id, { action: "append", text })));
  const latest = await api.skill(skill.id);
  expect(latest.versions).toHaveLength(4);
  for (const text of ["Alpha", "Beta"]) expect(latest.skill.content).toContain(text);
});

it("keeps partial changes and versioned reads out of in-app requests", async () => {
  const { tools } = await inApp.listTools();
  const fields = (name: string) => tools.find(t => t.name === name)!.inputSchema.properties!;
  expect(fields("skill_manage").action).toMatchObject({ enum: ["create", "update", "toggle", "delete", "edit_with_agent", "from_change"] });
  expect(fields("skill_manage")).not.toHaveProperty("baseVersion");
  expect(fields("skills_list")).not.toHaveProperty("includeVersion");
});

it("keeps the lines of a skill's header that a request's text leaves out, until it takes one away by name", async () => {
  const header = (...lines: string[]) => `---\n${lines.join("\n")}\n---\n\n`;
  const own = ["runs: dialogue-pass", "extends: captions", "category: Mine", "lead-task: dialogue", "tags:", "  - interviews"];
  const { skill } = await api.createSkill({ name: "house-cuts", content: header("name: house-cuts", "description: House cuts", ...own) + "Cut tight.\n" });
  const saved = async () => (await api.skill(skill.id)).skill;
  await inApp.callTool({ name: "skills_list", arguments: { skillId: skill.name } });
  expect(json(await ask(skill.id, { action: "update", content: "Cut tight.\n\nKeep the first laugh." }))).not.toHaveProperty("kept");
  expect(await saved()).toMatchObject({ description: "House cuts",
    content: header("name: house-cuts", "description: House cuts", ...own) + "Cut tight.\n\nKeep the first laugh.\n" });
  // Its name and summary change where they are written, and the rest of the header stays.
  json(await ask(skill.id, { action: "update", name: "our-cuts", description: "Our cuts", content: "Cut tight." }));
  expect(await saved()).toMatchObject({ name: "our-cuts", description: "Our cuts", content: header("name: our-cuts", "description: Our cuts", ...own) + "Cut tight.\n" });
  // A header it writes says what it says, summary included. The lines it leaves out stay, and it hears which.
  const short = json(await ask(skill.id, { action: "update", content: header("name: our-cuts", "description: Every cut", "category: Cutting") + "Cut tight.\n" }));
  const left = ["runs: dialogue-pass", "extends: captions", "lead-task: dialogue", "tags:", "  - interviews"];
  expect(short.kept).toEqual(left);
  expect(await saved()).toMatchObject({ description: "Every cut",
    content: header("name: our-cuts", "description: Every cut", "category: Cutting", ...left) + "Cut tight.\n" });
  // A key it writes with nothing after it takes that away, and with every key written the text goes in as it is.
  const whole = header("name: our-cuts", "description: Every cut", "category: Cutting", "runs:", "extends: hook", "lead-task:", "tags:") + "Cut tight.\n";
  expect(json(await ask(skill.id, { action: "update", content: whole }))).not.toHaveProperty("kept");
  expect((await saved()).content).toBe(whole);
  expect([skillGuides(await saved()), skillLeadTasks(await saved())]).toEqual([[], []]);
});

it("refuses a whole save made on an earlier version, and takes one sent again after its answer was lost", async () => {
  const { skill } = await api.createSkill({ name: "open-page", content: "First." });
  json(await manage(skill.id, { action: "append", text: "From a chat." }));
  const page = { name: skill.name, description: skill.description, content: "First, as typed on the page.", enabled: true };
  await expect(api.updateSkill(skill.id, { ...page, baseVersion: 1 })).rejects.toMatchObject({ status: 409, code: "skill_changed" });
  expect((await api.skill(skill.id)).skill).toMatchObject({ version: 2, content: expect.stringContaining("From a chat.") });
  for (let sent = 0; sent < 2; sent++) expect((await api.updateSkill(skill.id, { ...page, baseVersion: 2 })).skill).toMatchObject({ version: 3, content: page.content });
  // One that names no version saves as it always has: an earlier Scarlet on a linked computer sends none.
  expect((await api.updateSkill(skill.id, { content: "First again." })).skill.version).toBe(4);
});

it("sends a request back to the skill as it stands when it was saved again since the request read it", async () => {
  const { skill } = await api.createSkill({ name: "read-first", content: "---\nname: read-first\ndescription: Mine\n---\n\nCut tight.\n" });
  const saved = async () => (await api.skill(skill.id)).skill;
  await inApp.callTool({ name: "skills_list", arguments: { skillId: skill.name } });
  // The editor saves the skill's page while Scarlet writes.
  await api.updateSkill(skill.id, { content: `${skill.content}Never cut a laugh.\n` });
  const refused = await ask(skill.name, { action: "update", content: "Cut tight.\n\nKeep the cold open." });
  expect(refused.isError).toBe(true);
  expect(said(refused)).toContain("Cut tight.\nNever cut a laugh.");
  expect((await saved()).version).toBe(2);
  // Made on the text it was handed, it goes in, and so does its next change to what it saved.
  json(await ask(skill.name, { action: "update", content: "Cut tight.\nNever cut a laugh.\n\nKeep the cold open." }));
  json(await ask(skill.name, { action: "update", content: "Cut tight.\nNever cut a laugh.\n\nKeep the cold open.\n\nEnd on the logo." }));
  expect(await saved()).toMatchObject({ version: 4, content: expect.stringContaining("Never cut a laugh.\n\nKeep the cold open.\n\nEnd on the logo.") });
});

it("hands a request the skill before it saves whole over one it hasn't read, which may have changed since it last did", async () => {
  // A request that goes on after the editor's answer has tools that start afresh, and still remembers what it read before.
  const { skill } = await api.createSkill({ name: "asked-first", content: "---\nname: asked-first\ndescription: Mine\n---\n\nCut tight.\n" });
  await api.updateSkill(skill.id, { content: `${skill.content}Never cut a laugh.\n` });
  const refused = await ask(skill.name, { action: "update", content: "Cut tight.\n\nKeep the cold open.", enabled: false });
  expect(refused.isError).toBe(true);
  expect(said(refused)).toContain("Cut tight.\nNever cut a laugh.");
  expect((await api.skill(skill.id)).skill).toMatchObject({ version: 2, enabled: true });
  json(await ask(skill.name, { action: "update", content: "Cut tight.\nNever cut a laugh.\n\nKeep the cold open." }));
  expect((await api.skill(skill.id)).skill).toMatchObject({ version: 3, content: expect.stringContaining("Never cut a laugh.\n\nKeep the cold open.") });
  // What isn't the skill's text needs no reading.
  const { skill: other } = await api.createSkill({ name: "unread", content: "Start." });
  json(await ask(other.id, { action: "update", description: "Not read", favorite: true }));
  expect((await api.skill(other.id)).skill).toMatchObject({ version: 1, description: "Not read", favorite: true });
});

it("takes a script's whole save, and holds an outside tool to what it read in another project too", async () => {
  const { skill } = await api.createSkill({ name: "from-outside", content: "Start." });
  const { project } = await api.createProject({ name: "Next" });
  // Each tool call a script makes is a session of its own, which has read nothing.
  json(await withStandaloneTools(api, project.id, client => client.callTool({ name: "skill_manage", arguments: { action: "update", skillId: skill.id, content: "From a script." } })));
  expect((await api.skill(skill.id)).skill).toMatchObject({ version: 2, content: expect.stringContaining("From a script.") });

  await external.callTool({ name: "skills_list", arguments: { skillId: skill.id } });
  await api.updateSkill(skill.id, { content: "From the page." });
  json(await external.callTool({ name: "project_select", arguments: { projectId: project.id } }));
  const refused = await manage(skill.id, { action: "update", content: "From a script, longer." });
  expect(refused.isError).toBe(true);
  expect(said(refused)).toContain("From the page.");
});

it("tells every window that a skill is gone when a request deletes it", async () => {
  const { skill } = await api.createSkill({ name: "short-lived", content: "Gone soon." });
  const heard: WsEvent[] = [];
  const hear = (event: WsEvent) => { heard.push(event); };
  workspace.ctx.bus.on("ws", hear);
  onTestFinished(() => { workspace.ctx.bus.off("ws", hear); });
  json(await ask(skill.id, { action: "delete" }));
  expect(heard).toContainEqual({ type: "skill.deleted", skillId: skill.id });
});

it("keeps the skill summary in sync with a patched header unless it was customized separately", async () => {
  const { skill } = await api.createSkill({ name: "summary", content: "---\nname: summary\ndescription: Pace\n---\n\nStart." });
  const patch = (oldText: string, newText: string) => manage(skill.id, { action: "patch", edits: [{ oldText, newText }] });
  json(await patch("Pace", "Timing"));
  expect((await api.skill(skill.id)).skill.description).toBe("Timing");
  await api.updateSkill(skill.id, { description: "Custom" });
  json(await patch("Timing", "Tempo"));
  expect((await api.skill(skill.id)).skill.description).toBe("Custom");
});

it("keeps the skill summary in sync with text saved whole without one, as an earlier Scarlet on a linked computer saves it", async () => {
  const text = (header: string) => `---\nname: whole\n${header}\n---\n\nStart.`;
  const { skill } = await api.createSkill({ name: "whole", content: text("description: Pace") });
  const summaryAfter = async (content: string) => (await api.updateSkill(skill.id, { content })).skill.description;
  expect(await summaryAfter(text("description: Timing"))).toBe("Timing");
  expect(await summaryAfter(text("category: Mine"))).toBe("Timing");
  await api.updateSkill(skill.id, { content: text("description: Timing"), description: "Custom" });
  expect(await summaryAfter(text("description: Tempo"))).toBe("Custom");
});

it("reads a quoted summary as it was typed, and keeps one an earlier Scarlet saved with its escape codes in sync", async () => {
  const { skill } = await api.createSkill({ name: "quoted", content: `---\nname: quoted\ndescription: ${JSON.stringify('Say "cut" here')}\n---\n\nStart.` });
  expect(skill.description).toBe('Say "cut" here');
  const patch = (oldText: string, newText: string) => manage(skill.id, { action: "patch", edits: [{ oldText, newText }] });
  json(await patch("here", "only for cuts"));
  expect((await api.skill(skill.id)).skill.description).toBe('Say "cut" only for cuts');
  await api.updateSkill(skill.id, { description: 'Say \\"cut\\" only for cuts' });
  json(await patch("only for", "for real"));
  expect((await api.skill(skill.id)).skill.description).toBe('Say "cut" for real cuts');
});

it("reads a summary written over several lines, and keeps one an earlier Scarlet saved from its first line in sync", async () => {
  const { skill } = await api.createSkill({ name: "folded", content: "---\nname: folded\ndescription: >-\n  Cut long pauses\n  in interviews.\n---\n\nStart." });
  expect(skill.description).toBe("Cut long pauses in interviews.");
  const patch = (oldText: string, newText: string) => manage(skill.id, { action: "patch", edits: [{ oldText, newText }] });
  json(await patch("interviews", "podcasts"));
  expect((await api.skill(skill.id)).skill.description).toBe("Cut long pauses in podcasts.");
  await api.updateSkill(skill.id, { description: ">-" });
  json(await patch("podcasts", "talks"));
  expect((await api.skill(skill.id)).skill).toMatchObject({
    description: "Cut long pauses in talks.", content: expect.stringContaining("description: >-\n  Cut long pauses\n  in talks.\n---"),
  });
});
