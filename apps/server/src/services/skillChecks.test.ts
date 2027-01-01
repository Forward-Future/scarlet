import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runGemini } from "@scarlet/agent";
import { runFfmpeg } from "@scarlet/render";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { createSkill, skillDiskPath, updateSkill } from "./skills.js";
import { checkPictures, Decisions, samplePictures } from "./skillPictures.js";
import { checkPinnedText, SkillChecks } from "./skillChecks.js";

vi.mock("@scarlet/agent", async importOriginal => ({
  ...await importOriginal<typeof import("@scarlet/agent")>(), runGemini: vi.fn(),
}));

let app: ScarletApp, root: string, dir: string, id: string;
const label = "Leave the dial visible.";
const config = SkillChecks.parse({
  version: 1, model: "sample-model", preserve: ["Keep the dial."],
  cases: [{ request: "Frame the instrument.", layers: [
    { file: "base.mp4", visible: [{ label, area: [0.21, 0, 0.75, 0.6], minWidth: 0.2 }] },
    { file: "detail.mp4", visible: [{ label: "Keep the detail.", area: [0.1, 0.1, 0.9, 0.9] }] },
  ] }],
});
const full = [0, 0, 1, 1];
const good = [{ crop: full, box: full }, { crop: full, box: [0.7, 0.7, 1, 1] }];
const tight = { crop: [0.3, 0.15, 0.7, 0.7], box: full };
const draft = "Keep the dial. Show detail.";
const model = vi.mocked(runGemini);
function put(body: object, target = id, method = "PUT") {
  return app.app.request("/api/skills/" + target, {
    method, headers: { Authorization: "Bearer " + accessToken(app.ctx), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  model.mockReset();
  root = mkdtempSync(join(tmpdir(), "trial-"));
  app = createApp({ dataDir: root, env: {}, skillsSeedDir: join(root, "empty"), log: () => {} });
  id = createSkill(app.ctx, null, { name: "instruments", content: "Keep the dial." }).id;
  dir = join(root, "skill-checks", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "suite.json"), JSON.stringify(config));
  for (const file of ["base.mp4", "detail.mp4"]) writeFileSync(join(dir, file), "");
});

async function clips() {
  for (const [file, pattern] of [["base", "testsrc2"], ["detail", "smptebars"]] as const) {
    await runFfmpeg(["-y", "-f", "lavfi", "-i", pattern + "=size=960x540:rate=12:duration=2",
      "-an", "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", join(dir, file + ".mp4")]);
  }
}

afterEach(async () => {
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("keeps checks outside the skill and skips other skills, retries and preferences", async () => {
  const other = createSkill(app.ctx, null, { name: "other", content: "Other" });
  expect((await put({ content: "Updated" }, other.id)).status).toBe(200);
  expect((await put({ favorite: true })).status).toBe(200);
  expect((await put({ content: "Keep the dial." })).status).toBe(200);
  expect((await put({ content: "Drop it." })).status).toBe(409);
  expect((await put({ action: "patch", edits: [{ oldText: "Keep", newText: "Drop" }] }, id, "PATCH")).status).toBe(409);
  expect(model).not.toHaveBeenCalled();
  expect(JSON.stringify(app.ctx.repos.skills.get(id))).not.toContain(label);
  expect(app.ctx.repos.skillVersions.list(id)).toHaveLength(1);
});

it("accepts alternate wording for a protected passage without losing the other rules", () => {
  const skill = app.ctx.repos.skills.get(id)!;
  writeFileSync(join(dir, "suite.json"), JSON.stringify({ ...config,
    preserve: [["Keep the dial.", "Show the whole dial."], "Use blue."],
  }));
  expect(() => checkPinnedText(app.ctx, skill, "Show the whole\ndial. Use blue.")).not.toThrow();
  expect(() => checkPinnedText(app.ctx, skill, "Show the whole dial.")).toThrow(/protected/);
  expect(() => checkPinnedText(app.ctx, skill, "Use blue.")).toThrow(/protected/);
  expect(model).not.toHaveBeenCalled();
});

it("fails closed on missing footage, a malformed suite or an unsafe source", async () => {
  rmSync(join(dir, "base.mp4"));
  expect((await put({ content: draft })).status).toBe(409);
  writeFileSync(join(dir, "suite.json"), "{");
  expect((await put({ content: draft })).status).toBe(409);
  expect(SkillChecks.safeParse(JSON.parse(JSON.stringify(config).replace("base.mp4", "../outside.mp4"))).success).toBe(false);
  expect(model).not.toHaveBeenCalled();
});

it("grades the new edit before saving, keeps failed trials out of history and removes temporary work", async () => {
  await clips();
  const mirror = skillDiskPath(app.ctx, app.ctx.repos.skills.get(id)!);
  model.mockResolvedValueOnce({ ok: true, summary: JSON.stringify([[tight, good[1]]]) });
  const failure = await put({ content: draft });
  expect(failure.status).toBe(409);
  expect(await failure.text()).toContain(label);
  expect(readFileSync(mirror, "utf8")).toBe("Keep the dial.");
  expect(app.ctx.repos.skillVersions.list(id)).toHaveLength(1);
  const call = model.mock.calls[0]![0];
  expect(call.mcp).toBeNull();
  expect(call.promptJpeg).toBeTruthy();
  expect(call.instruction).toContain(draft);
  expect(call.instruction).not.toContain(label);
  expect(call.instruction).not.toContain(dir);
  model.mockResolvedValueOnce({ ok: true, summary: "[]" });
  expect((await put({ content: draft })).status).toBe(409);
  model.mockResolvedValueOnce({ ok: true, summary: JSON.stringify([good]) });
  const response = await put({ content: draft });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(readFileSync(mirror, "utf8")).toBe(draft);
  expect(app.ctx.repos.skillVersions.list(id)).toHaveLength(2);
  expect(readdirSync(app.ctx.paths.tmp).filter(p => p.startsWith("skill-trial-"))).toEqual([]);
});

it("checks the fitted layer aspect in pixels only for a skill that requested it", async () => {
  await clips();
  const signal = app.ctx.shutdown;
  const layer = { file: "base.mp4", visible: [{ label, area: [0.4, 0.2, 0.6, 0.8] }] };
  const suite = (limit: boolean) => SkillChecks.parse({ ...config, cases: [{
    request: "Frame the instrument.", layers: [
      { ...layer, ...(limit && { minAspect: { ratio: 1.5, label: "Landscape" } }) },
    ],
  }] }).cases;
  const { rows } = await samplePictures(dir, suite(true), signal);
  const check = (crop: number[], box: number[], limit = true) =>
    checkPictures(dir, suite(limit), rows, Decisions.parse([[{ crop, box }]]), signal);
  const narrow = [0.25, 0, 0.75, 1];
  expect(await check(narrow, full)).toEqual(["Landscape"]);
  expect(await check(narrow, full, false)).toEqual([]);
  // A landscape crop stays landscape even inside a tall destination.
  expect(await check([0, 0, 0.84375, 1], [0.25, 0, 0.75, 1])).toEqual([]);
});

it("checks for covered areas and a mismatch between actual pixels and the source", async () => {
  await clips();
  const signal = app.ctx.shutdown;
  const { rows } = await samplePictures(dir, config.cases, signal);
  const covering = Decisions.parse([[good[0], { crop: full, box: [0.2, 0.3, 0.5, 0.6] }]]);
  expect(await checkPictures(dir, config.cases, rows, covering, signal)).toContain(label);
  rows[0]!.fill(0);
  expect(await checkPictures(dir, config.cases, rows, Decisions.parse([good]), signal)).toContain(label);
});

it("discards a passing result when the original changes during a trial", async () => {
  await clips();
  model.mockImplementationOnce(async () => {
    updateSkill(app.ctx, null, app.ctx.repos.skills.get(id)!, { content: "Keep the dial. Newer." });
    return { ok: true, summary: JSON.stringify([good]) };
  });
  expect((await put({ content: draft })).status).toBe(409);
  expect(app.ctx.repos.skills.get(id)?.content).toBe("Keep the dial. Newer.");
});
