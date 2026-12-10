import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { ScarletClient } from "@scarlet/shared";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";

let dir: string, workspace: ScarletApp, api: ScarletClient;
const external = new Client({ name: "skill-test", version: "1" });
const inApp = new Client({ name: "editor-test", version: "1" });
const manage = (skillId: string, args: Record<string, unknown>) =>
  external.callTool({ name: "skill_manage", arguments: { skillId, ...args } });
const json = (result: Awaited<ReturnType<typeof manage>>) => {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return JSON.parse((result.content as { text: string }[])[0]!.text);
};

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

it("keeps the skill summary in sync with a patched header unless it was customized separately", async () => {
  const { skill } = await api.createSkill({ name: "summary", content: "---\nname: summary\ndescription: Pace\n---\n\nStart." });
  const patch = (oldText: string, newText: string) => manage(skill.id, { action: "patch", edits: [{ oldText, newText }] });
  json(await patch("Pace", "Timing"));
  expect((await api.skill(skill.id)).skill.description).toBe("Timing");
  await api.updateSkill(skill.id, { description: "Custom" });
  json(await patch("Timing", "Tempo"));
  expect((await api.skill(skill.id)).skill.description).toBe("Custom");
});
