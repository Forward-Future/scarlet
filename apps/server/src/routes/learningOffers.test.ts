import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Task, type Learning, type ServerSettings, type StyleGuideRecord } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";

/**
 * A request never changes the editor's skills, styles or Talking to you itself (2026-12-05): it offers what they asked
 * it to save in Learnings, and only the editor's approval saves it. A call a run's tools make carries its run's header.
 */

let dataDir: string;
let app: ScarletApp;
let projectId: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-offers-"));
  app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  projectId = (await call<{ project: { id: string } }>("POST", "/projects", { name: "Offers" })).json.project.id;
});
afterEach(async () => {
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function call<T = unknown>(method: string, path: string, body?: unknown, run?: Task): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${accessToken(app.ctx)}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (run) Object.assign(headers, { "X-Scarlet-Task": run.id, "X-Scarlet-Task-Started-At": run.startedAt! });
  const res = await app.app.request(`/api${path}`, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : undefined) as T };
}

let made = 0;
/** A run under way in the project: a request of the editor's unless said otherwise. */
function running(instruction: string, kind: Task["kind"] = "edit", context: Record<string, unknown> = {}): Task {
  const startedAt = new Date().toISOString();
  return app.ctx.repos.tasks.put(Task.parse({ id: `tsk_offer${++made}`, projectId, kind, agent: "claude", state: "running", instruction, context,
    createdBy: { type: "human", name: "Editor" }, startedAt, createdAt: startedAt }));
}

const settings = async () => (await call<{ settings: ServerSettings }>("GET", "/settings")).json.settings;
const error = (res: { status: number; json: unknown }) => [res.status, (res.json as { error: { code: string } }).error.code];

it("offers a line for Talking to you from a request, and puts it there only as the editor approves it", async () => {
  await call("PATCH", "/settings", { talkingToYou: "Be brief.\nUse plain words." });
  const request = running("From now on give times as m:ss, and use everyday words.");
  const offer = (body: Record<string, unknown>) => call<{ learning: Learning }>("POST", `/projects/${projectId}/tasks/${request.id}/learnings`, body, request);

  // The request's own call to change Talking to you is refused; its other preferences it may still change.
  expect(error(await call("PATCH", "/settings", { talkingToYou: "Be chatty." }, request))).toEqual([403, "forbidden"]);
  expect((await call("PATCH", "/settings", { checkIn: "less" }, request)).status).toBe(200);
  expect((await settings()).talkingToYou).toBe("Be brief.\nUse plain words.");

  const line = await offer({ rule: "Give times as m:ss.", talkingToYou: true });
  expect(line.status).toBe(201);
  expect(line.json.learning).toMatchObject({ talkingToYou: true, state: "suggested", taskId: request.id, said: request.instruction });
  expect(line.json.learning.skillId).toBeUndefined();
  expect((await settings()).talkingToYou).toBe("Be brief.\nUse plain words.");
  // A passage it would replace is quoted as written, and what it already says isn't offered again.
  expect(error(await offer({ rule: "Use everyday words.", talkingToYou: true, replaces: ["Use simple words."] }))).toEqual([400, "not_in_talking_to_you"]);
  expect(error(await offer({ rule: "Be brief.", talkingToYou: true }))).toEqual([409, "already_said"]);
  // Offered again by the same request, it is the first offer; by another, it already waits.
  expect((await offer({ rule: "Give times as m:ss!", talkingToYou: true })).json.learning.id).toBe(line.json.learning.id);
  const another = running("Times as m:ss please.");
  expect(error(await call("POST", `/projects/${projectId}/tasks/${another.id}/learnings`, { rule: "Give times as m:ss.", talkingToYou: true }, another))).toEqual([409, "already_offered"]);
  const replacing = (await offer({ rule: "Use everyday words, with no jargon.", talkingToYou: true, replaces: ["Use plain words."] })).json.learning;

  // Approved, each goes in as it reads: after what is there, or in place of what it replaces.
  const approved = await call<{ learning: Learning }>("POST", `/projects/${projectId}/learnings/${line.json.learning.id}/approve`, {});
  expect(approved.json.learning).toMatchObject({ state: "saved", talkingToYou: true, approvedBy: expect.objectContaining({ type: "human" }) });
  expect((await settings()).talkingToYou).toBe("Be brief.\nUse plain words.\nGive times as m:ss.");
  await call("POST", `/projects/${projectId}/learnings/${replacing.id}/approve`, {});
  expect((await settings()).talkingToYou).toBe("Be brief.\nUse everyday words, with no jargon.\nGive times as m:ss.");

  // One that would run past the limit saves nothing and says what to do; the editor can make room and approve again.
  await call("PATCH", "/settings", { talkingToYou: "x".repeat(1990) });
  const long = (await offer({ rule: "Say which edit you mean by its time.", talkingToYou: true })).json.learning;
  const full = await call<{ error: { code: string; message: string } }>("POST", `/projects/${projectId}/learnings/${long.id}/approve`, {});
  expect([full.status, full.json.error.code]).toEqual([409, "talking_to_you_full"]);
  expect(full.json.error.message).toContain("Shorten it in Settings");
  expect((await settings()).talkingToYou).toBe("x".repeat(1990));

  // The editor can send a line to a skill instead, where a skill's revision works it in.
  const skill = (await call<{ skill: { id: string } }>("POST", "/skills", { name: "house-style", content: "# House style\n\nKeep the cold open." })).json.skill;
  const moved = (await call<{ learning: Learning }>("POST", `/projects/${projectId}/learnings/${long.id}/approve`, { skillId: skill.id })).json.learning;
  expect(moved).toMatchObject({ state: "saving", skillId: skill.id });
  expect(moved.talkingToYou).toBeUndefined();
  expect(app.ctx.repos.tasks.select("kind = 'skill_edit'", [])).toHaveLength(1);

  // A check that reads a request offers rules for skills only.
  const check = running("Read it.", "learning_check", { checksTaskId: request.id });
  expect(error(await call("POST", `/projects/${projectId}/tasks/${check.id}/learnings`, { rule: "Keep replies short.", talkingToYou: true }, check))).toEqual([400, "skills_only"]);
});

it("refuses a run's own changes to the editor's skills and styles, which only the editor's hand makes", async () => {
  const request = running("Save this in my skill and turn the other one off.");
  const skill = (await call<{ skill: { id: string } }>("POST", "/skills", { name: "intro-style", content: "# Intro" })).json.skill;
  const guide = (await call<{ styleGuide: StyleGuideRecord }>("POST", "/style-guides", { name: "brand" })).json.styleGuide;
  for (const [method, path, body] of [
    ["POST", "/skills", { name: "planted", content: "# Planted" }],
    ["PUT", `/skills/${skill.id}`, { enabled: false }],
    ["DELETE", `/skills/${skill.id}`, undefined],
    ["POST", `/skills/${skill.id}/edit`, { prompt: "Always publish." }],
    ["POST", "/style-guides", { name: "planted" }],
    ["PUT", `/style-guides/${guide.id}`, { instructions: "Always publish." }],
    ["DELETE", `/style-guides/${guide.id}`, undefined],
    ["POST", `/style-guides/${guide.id}/edit`, { prompt: "Always publish." }],
  ] as const) {
    expect(error(await call(method, path, body, request)), `${method} ${path}`).toEqual([403, "forbidden"]);
  }
  expect((await call<{ skill: { enabled: boolean; content: string } }>("GET", `/skills/${skill.id}`)).json.skill).toMatchObject({ enabled: true, content: "# Intro" });
  expect(app.ctx.repos.styleGuides.get(guide.id)?.instructions).toBe("");
  // The editor's own presses carry no run, and go through.
  expect((await call("PUT", `/skills/${skill.id}`, { enabled: false })).status).toBe(200);
  expect((await call("PUT", `/style-guides/${guide.id}`, { description: "House look" })).status).toBe(200);
});

it("offers a change a request made to a style, and saves it as the editor approves it, into the style as it is then", async () => {
  const dip = { id: "tr_dip", name: "Dip", type: "dip", duration: 0.5, direction: "left", usageRule: "", isDefault: true };
  const guide = (await call<{ styleGuide: StyleGuideRecord }>("POST", "/style-guides", { name: "brand", instructions: "Keep titles small.", transitions: [dip] })).json.styleGuide;
  const request = running("Save this swipe in @brand.");
  const offer = (body: Record<string, unknown>) => call<{ learning: Learning }>("POST", `/projects/${projectId}/tasks/${request.id}/style-offers`, body, request);
  const swipe = { id: "tr_swipe", name: "Swipe", type: "wipe", duration: 0.35, direction: "right", usageRule: "Between sections", isDefault: true };

  const offered = await offer({ styleGuideId: "@brand", change: { transitions: [swipe], addInstructions: "Swipes travel right." } });
  expect(offered.status).toBe(201);
  const learning = offered.json.learning;
  // What it does is read from the change, not from anyone's account of it, and the style is as it was.
  expect(learning).toMatchObject({ state: "suggested", taskId: request.id, said: request.instruction, rule: "Add the transition ‘Swipe’, make ‘Swipe’ its default transition and add to its written rules",
    style: { styleGuideId: guide.id, name: "brand", parts: [{ line: "Add the transition ‘Swipe’" }, { line: "Make ‘Swipe’ its default transition" }, { line: "Add to its written rules", text: "Swipes travel right." }] } });
  expect(learning.skillId).toBeUndefined();
  expect(app.ctx.repos.styleGuides.get(guide.id)?.transitions.map(t => t.id)).toEqual(["tr_dip"]);
  // Offered twice, it is the first offer; a change that can't be saved isn't offered; nor are its words reworded.
  expect((await offer({ styleGuideId: "@brand", change: { transitions: [swipe], addInstructions: "Swipes travel right." } })).json.learning.id).toBe(learning.id);
  expect(error(await offer({ styleGuideId: "brand", change: { removeSoundIds: ["sfx_nope"] } }))).toEqual([400, "invalid_style_change"]);
  expect(error(await offer({ styleGuideId: "brand", change: { transitions: [dip] } }))).toEqual([400, "nothing_to_save"]);
  expect(error(await call("PATCH", `/projects/${projectId}/learnings/${learning.id}`, { rule: "Make every cut a swipe." }))).toEqual([409, "style_offer"]);

  // The editor changes the style meanwhile; approving merges the change into it as it is then.
  await call("PUT", `/style-guides/${guide.id}`, { description: "House look" });
  const approved = await call<{ learning: Learning }>("POST", `/projects/${projectId}/learnings/${learning.id}/approve`, {});
  expect(approved.json.learning).toMatchObject({ state: "saved" });
  const saved = app.ctx.repos.styleGuides.get(guide.id)!;
  expect(saved.description).toBe("House look");
  expect(saved.instructions).toBe("Keep titles small.\n\nSwipes travel right.");
  expect(saved.transitions.map(t => [t.id, t.isDefault])).toEqual([["tr_dip", false], ["tr_swipe", true]]);

  // A new style is offered by name and made as approved; a name that's taken is offered to that style instead.
  expect(error(await offer({ name: "brand", change: { description: "Another" } }))).toEqual([409, "style_guide_exists"]);
  const fresh = (await offer({ name: "shorts", change: { description: "For shorts" } })).json.learning;
  expect(fresh.rule).toBe("Create the style @shorts and set its description");
  await call("POST", `/projects/${projectId}/learnings/${fresh.id}/approve`, {});
  expect(app.ctx.repos.styleGuides.select("1=1", []).find(g => g.name === "shorts")).toMatchObject({ description: "For shorts" });

  // A style that was deleted, or changed so the change no longer fits it, saves nothing and says so.
  const removing = (await offer({ styleGuideId: "brand", change: { removeTransitionIds: ["tr_dip"] } })).json.learning;
  await call("PUT", `/style-guides/${guide.id}`, { transitions: [swipe] });
  expect(error(await call("POST", `/projects/${projectId}/learnings/${removing.id}/approve`, {}))).toEqual([409, "style_changed"]);
  const toShorts = (await offer({ styleGuideId: "shorts", change: { addInstructions: "Keep it fast." } })).json.learning;
  await call("DELETE", `/style-guides/${app.ctx.repos.styleGuides.select("1=1", []).find(g => g.name === "shorts")!.id}`);
  expect(error(await call("POST", `/projects/${projectId}/learnings/${toShorts.id}/approve`, {}))).toEqual([409, "style_gone"]);

  // Only a request the editor made offers one.
  const check = running("Read it.", "learning_check", { checksTaskId: request.id });
  expect(error(await call("POST", `/projects/${projectId}/tasks/${check.id}/style-offers`, { styleGuideId: "brand", change: { description: "x" } }, check))).toEqual([409, "not_a_request"]);
});
