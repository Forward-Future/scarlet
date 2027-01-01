import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FEATURE_NAMES, featureForRequest } from "@scarlet/shared";

it.each([
  ["POST", "/projects", "project.create"],
  ["POST", "/projects/p1/backup", "project.backup"],
  ["POST", "/projects/restore", "project.open_backup"],
  ["DELETE", "/project-backups/j1", "project.cancel_backup"],
  ["PATCH", "/projects/p1", "project.update"],
  ["DELETE", "/projects/p1", "project.trash"],
  ["POST", "/projects/p1/versions/3/revert", "version.revert"],
  ["GET", "/projects/p1/versions/3/export.otio", "timeline.export_otio"],
  ["GET", "/projects/p1/versions/3/export.srt", "timeline.export_srt"],
  ["GET", "/projects/p1/versions/3/export.vtt", "timeline.export_vtt"],
  ["POST", "/projects/p1/versions/3/handoff", "timeline.export_handoff"],
  ["POST", "/changes/c1/approve", "change.approve"],
  ["POST", "/projects/p1/media", "media.upload"],
  ["POST", "/projects/p1/media/import", "media.import"],
  ["POST", "/projects/p1/media/m1/organize", "media.organize"],
  ["POST", "/projects/p1/references", "media.reference_add"],
  ["DELETE", "/projects/p1/references/a1", "media.reference_remove"],
  ["POST", "/projects/p1/watched-folders", "media.watch_folder"],
  ["DELETE", "/projects/p1/watched-folders/w1", "media.stop_watching"],
  ["POST", "/projects/p1/media-preferences", "settings.update"],
  ["POST", "/narration/connect", "narration.connect"],
  ["POST", "/narration/preferences", "narration.configure"],
  ["POST", "/narration/disconnect", "narration.disconnect"],
  ["POST", "/projects/p1/narration/generate", "narration.generate"],
  ["PUT", "/projects/p1/media/m1/relink", "media.relink"],
  ["POST", "/speech", "speech.dictate"],
  ["POST", "/speech/local/final", "speech.dictate"],
  ["PATCH", "/settings", "settings.update"],
  ["POST", "/skills", "skill.create"],
  ["POST", "/skills/from-change", "skill.from_change"],
  ["POST", "/skills/s1/edit", "skill.edit"],
  ["POST", "/skills/s1/conflict", "skill.settle_conflict"],
  ["POST", "/projects/p1/tasks/t1/skill", "skill.from_task"],
  ["POST", "/projects/p1/tasks/t1/skill-edit", "skill.edit_from_task"],
  ["POST", "/tasks/t1/cancel", "task.cancel"],
  ["POST", "/tasks/t1/continue-when-ready", "task.continue_when_ready"],
  ["POST", "/projects/sample", "project.create_sample"],
  ["POST", "/tasks/t1/hold", "task.hold"],
  ["POST", "/tasks/t1/start-now", "task.start_now"],
  ["POST", "/tasks/t1/reword", "task.reword"],
  ["POST", "/projects/p1/attachments", "message.attach"],
  ["POST", "/projects/p1/stop-editing", "editing.stop"],
  ["POST", "/projects/p1/resume-editing", "editing.resume"],
  ["POST", "/projects/p1/kept-edits", "edit.keep_confident"],
  ["POST", "/projects/p1/kept-edits/undo", "edit.keep_confident_undo"],
  ["POST", "/projects/p1/learnings/l1/approve", "learning.approve"],
  ["PATCH", "/projects/p1/learnings/l1", "learning.revise"],
  ["POST", "/projects/p1/learnings/l1/decline", "learning.decline"],
  ["POST", "/projects/p1/shots", "shot.save"],
  ["DELETE", "/projects/p1/media/m1", "media.remove"],
  ["DELETE", "/projects/p1/library-videos/m1", "media.remove"],
  ["POST", "/kits/import", "kit.import"],
  ["POST", "/kits/history/import1/undo", "kit.import_undo"],
  ["POST", "/style-guides", "style_guide.create"],
  ["POST", "/style-guides/import-file", "style_guide.import_file"],
  ["PUT", "/style-guides/g1", "style_guide.update"],
  ["POST", "/style-guides/g1/edit", "style_guide.edit"],
  ["DELETE", "/style-guides/g1", "style_guide.delete"],
  ["POST", "/style-guides/g1/assets", "style_guide.asset_add"],
  ["DELETE", "/style-guides/g1/assets/a1", "style_guide.asset_delete"],
  ["POST", "/style-guides/g1/preview-backdrop", "style_guide.preview_backdrop_set"],
  ["DELETE", "/style-guides/g1/preview-backdrop", "style_guide.preview_backdrop_clear"],
  ["POST", "/transitions/import", "transition.import"],
  ["DELETE", "/transitions/p1", "transition.delete"],
  ["PUT", "/settings/youtube/config", "youtube.configure"],
  ["POST", "/settings/youtube/connect", "youtube.connect"],
  ["POST", "/settings/youtube/disconnect", "youtube.disconnect"],
  ["POST", "/projects/p1/youtube/publish", "youtube.publish"],
  ["POST", "/youtube/uploads/u1/cancel", "youtube.cancel_upload"],
])("counts %s %s as %s", (method, path, feature) => {
  expect(featureForRequest(method, path)).toBe(feature);
});

it.each([
  ["GET", "/projects"],
  ["POST", "/speech/local/preview"],
  ["GET", "/projects/p1"],
  ["GET", "/settings"],
  ["GET", "/projects/p1/watched-folders"],
  ["POST", "/narration/options"],
  ["POST", "/projects/p1/narration/options"],
  ["POST", "/settings/elevenlabs/connect"],
  ["POST", "/settings/elevenlabs/disconnect"],
  ["POST", "/projects/p1/tasks"],
  ["POST", "/projects/p1/tasks/t1/learning-question"],
  ["POST", "/tasks/t1/complete"],
  ["POST", "/projects/p1/renders"],
  ["POST", "/projects/p1/renders/priority"],
  ["POST", "/projects/p1/headless-export"],
  ["POST", "/hosts/register"],
  ["POST", "/devices/install-server"],
  ["POST", "/devices/server/computer1"],
  ["GET", "/devices/server/computer1"],
  ["PUT", "/devices/tailnet-peers"],
  ["POST", "/devices/receive"],
  ["PUT", "/devices/receive/computer1/transfer1"],
  ["DELETE", "/devices/receive/computer1/transfer1"],
  ["POST", "/projects/p1/media/import-frame"],
  ["POST", "/projects/p1/media/m1/prepare"],
  ["POST", "/projects/p1/picture-activity"],
  ["POST", "/projects/p1/graphics/preview"],
  ["POST", "/projects/p1/mix-loudness"],
  ["POST", "/skills/s1/stock"],
  ["PUT", "/projects/p1"],
  ["GET", "/changes/c1/approve"],
])("leaves %s %s out", (method, path) => {
  expect(featureForRequest(method, path)).toBeUndefined();
});

it("matches whole paths only", () => {
  expect(featureForRequest("POST", "/projects/")).toBeUndefined();
  expect(featureForRequest("POST", "/api/projects")).toBeUndefined();
  expect(featureForRequest("PATCH", "/projects/a/b")).toBeUndefined();
  expect(featureForRequest("GET", "/projects/p1/versions/3/exportXotio")).toBeUndefined();
});

it("counts both paths to the same action as one feature", () => {
  for (const action of ["cancel", "retry", "continue-when-ready", "start-now", "reword"]) {
    expect(featureForRequest("POST", `/projects/p1/tasks/t1/${action}`)).toBe(featureForRequest("POST", `/tasks/t1/${action}`));
  }
  expect(featureForRequest("PATCH", "/notes/n1")).toBe("note.update");
  expect(featureForRequest("PATCH", "/projects/p1/notes/n1")).toBe("note.update");
  expect(featureForRequest("PUT", "/changes/c1/cut-choices")).toBe("change.cut_choices");
  expect(featureForRequest("PUT", "/projects/p1/changes/c1/cut-choices")).toBe("change.cut_choices");
  expect(featureForRequest("POST", "/changes/c1/staged-cuts/2")).toBe("change.revise_cut");
  expect(featureForRequest("POST", "/projects/p1/changes/c1/staged-cuts/2")).toBe("change.revise_cut");
});

it("names each feature once, as area.action", () => {
  expect(new Set(FEATURE_NAMES).size).toBe(FEATURE_NAMES.length);
  for (const name of FEATURE_NAMES) expect(name).toMatch(/^[a-z_]+\.[a-z_]+$/);
});

/**
 * Requests left out on purpose: agent tooling, host housekeeping, playback and preview work, private account or
 * permission choices, and requests with an event of their own (tasks, renders, edit reviews).
 */
const NOT_FEATURES = new Set([
  "POST /hosts/register", "POST /hosts/:x/heartbeat", "POST /hosts/:x/claim", "POST /hosts/quota/refresh", "POST /hosts/refresh",
  "POST /projects/:x/tasks", "POST /tasks/:x/complete", "POST /projects/:x/renders", "DELETE /renders/:x/owners/:x",
  "POST /projects/:x/renders/priority",
  // A headless script gets a streaming response before its file is saved. Do not count it as an editor action.
  "POST /projects/:x/headless-export",
  "POST /usage-checkpoints", "POST /projects/:x/edit-reviews", "POST /projects/:x/thread-edits",
  // Local imports record media.added. Keep permission choices and grant revocations private.
  "POST /projects/:x/media/find-local", "POST /projects/:x/media/import-match",
  "POST /projects/:x/media/import-local", "POST /media-import-access/requests/:x", "DELETE /media-import-access/grants/:x",
  // Cancelling a web download takes back an import that is already counted.
  "DELETE /projects/:x/media/import/:x",
  // Looking up voice and dictionary options only reads the catalog.
  "POST /narration/options", "POST /projects/:x/narration/options",
  "POST /media/expand-paths", "POST /kits/inspect", "POST /projects/:x/media/import-frame", "POST /projects/:x/media/:x/prepare",
  "POST /speech/warm", "POST /speech/local/preview",
  // Keep speech transcription account actions on this computer.
  "POST /settings/elevenlabs/connect", "POST /settings/elevenlabs/disconnect",
  "POST /projects/:x/versions/:x/cut-playback-file", "POST /projects/:x/versions/:x/prepare-playback",
  "POST /projects/:x/hand-off", "POST /projects/:x/independent-review", "POST /projects/:x/tasks/:x/learnings", "POST /projects/:x/tasks/:x/learning-question",
  "POST /projects/:x/tasks/:x/style-guide-edit",
  "POST /projects/:x/tasks/:x/style-guide-preview-backdrop",
  "POST /projects/:x/tasks/:x/learn-draft", "POST /projects/:x/tasks/:x/learn-watch", "POST /projects/:x/tasks/:x/learn-listen",
  "POST /projects/:x/tasks/:x/repeat-audit", "POST /projects/:x/tasks/:x/tool-diagnostic",
  "POST /projects/:x/contact-sheet", "POST /projects/:x/timeline-pictures", "POST /projects/:x/timeline-text", "POST /projects/:x/timeline-edges", "POST /projects/:x/picture-text", "POST /projects/:x/picture-activity",
  "POST /projects/:x/review-cut", "POST /projects/:x/sound-picture", "POST /projects/:x/source-audio",
  "POST /projects/:x/edit-audio", "POST /projects/:x/mix-loudness", "POST /projects/:x/watch-clip", "POST /projects/:x/watch",
  "POST /projects/:x/listen", "POST /projects/:x/generate-image", "POST /projects/:x/generated-images/:x/result", "POST /projects/:x/documents/read", "POST /projects/:x/edit-flags",
  "POST /projects/:x/edits/action",
  "POST /projects/:x/dialogue-acoustic-words", "POST /projects/:x/dialogue-checkpoints",
  "POST /projects/:x/dialogue-detections", "POST /projects/:x/dialogue-scan", "POST /projects/:x/dialogue-verbatim",
  "POST /projects/:x/transcripts/fix", "POST /projects/:x/media/:x/mouth-activity",
  "POST /projects/:x/media/:x/other-input", "POST /projects/:x/media/:x/show-area",
  "POST /projects/:x/media/:x/show-area/ask", "POST /projects/:x/media/from-style-sound", "POST /projects/:x/media/from-style-media",
  "POST /projects/:x/graphics", "POST /projects/:x/graphics/preview",
  "PUT /projects/:x/style-guide", "DELETE /projects/:x/style-guide", "POST /projects/:x/web-captures",
  "POST /projects/:x/web-search", "POST /projects/:x/web-images/search", "POST /projects/:x/web-images/download", "POST /projects/:x/web-sounds",
  "POST /projects/:x/web-videos/search", "POST /projects/:x/web-videos", "POST /style-guides/:x/assets/:x/read", "POST /style-guides/:x/preview",
  "POST /learn/:x/preview",
  "POST /settings/youtube/cancel", "POST /changes/:x/cut-review", "POST /projects/:x/changes/:x/cut-review",
  "POST /changes/:x/cut-assessments", "POST /projects/:x/changes/:x/cut-assessments", "POST /notes/:x/reply",
  "POST /projects/:x/notes/:x/reply", "POST /tasks/:x/question", "POST /projects/:x/tasks/:x/question",
  "POST /tasks/:x/events", "POST /projects/:x/tasks/:x/events", "POST /tasks/:x/usage", "POST /projects/:x/tasks/:x/usage",
  // Your other computers (routes/devices.ts): signing in and out, reconnecting, staying awake for them, the link's own
  // plumbing, and moves and file transfers in either direction.
  "POST /sign-in", "POST /sign-out", "POST /reconnect", "PUT /stay-awake", "PUT /tailnet-peers", "DELETE /peers/:x", "POST /exports/:x", "DELETE /handoffs/:x", "POST /moves", "DELETE /moves/:x/:x",
  "POST /sends", "PUT /sends/:x", "DELETE /sends/:x",
  "POST /receive", "PUT /receive/:x/:x", "DELETE /receive/:x/:x",
  "POST /install-server",
  // Updating your other computers: each app reporting its ready update, and asking the others to restart into theirs.
  "PUT /app-update", "POST /updates/check", "POST /updates/restart", "POST /provider-updates/start",
]);

it("classifies every request that changes something", () => {
  const routes = new Set<string>();
  const dir = join(import.meta.dirname, "..", "routes");
  for (const file of readdirSync(dir).filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
    const source = readFileSync(join(dir, file), "utf8");
    for (const [, method, path] of source.matchAll(/\b\w+\.(post|put|patch|delete)\(\s*"([^"]+)"/g)) routes.add(`${method!.toUpperCase()} ${path}`);
    for (const [, method, paths] of source.matchAll(/\b\w+\.on\(\s*"(POST|PUT|PATCH|DELETE)",\s*\[([^\]]+)\]/g)) {
      for (const [, path] of paths!.matchAll(/"([^"]+)"/g)) routes.add(`${method} ${path}`);
    }
  }
  expect(routes.size).toBeGreaterThan(50);
  const normal = (route: string) => route.replace(/:[A-Za-z]+/g, ":x");
  const uncounted = [...routes].filter(route => {
    const [method, path] = route.split(" ") as [string, string];
    return !featureForRequest(method, path.replace(/:[A-Za-z]+/g, "x1")) && !NOT_FEATURES.has(normal(route));
  });
  expect(uncounted).toEqual([]);
  const stale = [...NOT_FEATURES].filter(route => ![...routes].some(r => normal(r) === route));
  expect(stale).toEqual([]);
});
