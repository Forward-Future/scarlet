import { basename, join } from "node:path";
import { z } from "zod/v3";
import {
  apiPathId,
  calledSkill,
  ClarifyLearningRequest,
  DEFAULT_RESULT_CHARS,
  guidesFor,
  harnessResumes,
  isProjectEditTask,
  keepEndings,
  NarrationOptions,
  NarrationRequest,
  ProgressStage,
  QuestionChoices,
  skillEditTarget,
  skillExtends,
  skillTaskTarget,
  SuggestLearningRequest,
  TaskSkillDraft,
  type AgentCapabilities,
  type AgentId,
  type ProjectDetail,
  type ScarletClient,
  type Skill,
  type Task,
  type TaskEvent,
  modelDisplayName,
} from "@scarlet/shared";
import { clipById, describeDiff, type Author, type Change } from "@scarlet/timeline";
import { stripFrontmatter } from "./prompt.js";
import { errorText, json, text, type ToolRegistrar } from "./tool-result.js";
import { guessKind, readArtifact, sanitize, writeArtifact } from "./workspace-files.js";

/**
 * The guides a workflow read by itself builds on. A prompt puts them ahead of it (`assistantSkills`), and a run that
 * looks one up gets its own words alone, which leave to those guides whatever they already say.
 */
function guidesUnder(skill: Skill, library: Skill[]): string | undefined {
  const guides = [...new Set(skillExtends(skill).flatMap(name => guidesFor(name, library)))].filter(guide => guide.id !== skill.id);
  if (!guides.length) return undefined;
  const names = guides.map(guide => `/${guide.name} (skillId "${guide.id}")`);
  return guides.length > 1
    ? `A note from Scarlet, not part of the skill: it builds on ${names.slice(0, -1).join(", ")} and ${names.at(-1)}. Read each with skills_list where the skill calls it, unless you have it already. Where the two differ, follow this skill.`
    : `A note from Scarlet, not part of the skill: it builds on ${names[0]}. Read that with skills_list where the skill calls it, unless you have it already. Where the two differ, follow this skill.`;
}

export interface ChangeAndAssetToolsDeps {
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  task?: Task;
  author: Author;
  caps: Pick<AgentCapabilities, "shell" | "resultChars" | "images">;
  authoring: Task["context"] | undefined;
  artifactDir(): Promise<string> | string;
  localPausesMode(): Promise<boolean>;
  readApprovedExample(changeId: string): Promise<Change>;
  /** A source frame as an image, with a project LUT drawn on it when one is named (`sourceFrame` in inspection-tools.ts). */
  sourceFrame(mediaId: string, t: number, width: number, area?: readonly number[], grid?: boolean, lut?: string): Promise<{ data: string; mimeType: string }>;
}

/**
 * A skill's revision. A model that rewrote a whole skill to change one line wrote out thousands of words it kept as
 * they were, and saving one approved rule to a long skill took minutes (2026-12-03): edits name only what changes.
 */
const SkillEditDraft = {
  description: TaskSkillDraft.shape.description.optional(),
  instructions: TaskSkillDraft.shape.instructions.optional(),
  edits: z.array(z.object({
    find: z.string().min(1).describe("A passage of the instructions, word for word as the skill has it now, found there once"),
    replace: z.string().describe("What goes in its place; empty to take it out"),
  })).max(50).optional(),
};

/** A conflict can surface when the rule is first offered or later as the skill is revised. */
const LEARNING_QUESTION = "Ask one short, plain question about all affected cases together, without quotes or explanations. Include exceptions marked as taking priority when a new general rule could change them. Offer to keep or override the exceptions. Give each choice a short label and the complete rule to save if chosen. In each choice’s replaces, quote every passage that choice would override word for word, including any previously shown. Omit passages it keeps.";

const lf = (text: string) => text.replace(/\r\n/g, "\n");

/** The instructions with each passage replaced in turn. Each must be found exactly once in the text as it stands then. */
export function applySkillEdits(body: string, edits: ReadonlyArray<{ find: string; replace: string }>): { text: string } | { error: string } {
  // A skill packed or pasted on Windows has CRLF endings, and a model quotes it with plain newlines.
  let out = lf(body);
  for (const [i, edit] of edits.entries()) {
    const find = lf(edit.find), replace = lf(edit.replace);
    const at = out.indexOf(find);
    const which = edits.length > 1 ? `Edit ${i + 1}` : "The edit";
    if (at < 0) return { error: `${which}: its find isn't in the skill as it reads now. Quote the passage word for word, with its punctuation and Markdown. Nothing was saved.` };
    if (out.indexOf(find, at + 1) >= 0) return { error: `${which}: its find appears more than once in the skill. Quote more of the passage around it so it is found once. Nothing was saved.` };
    // A passage taken out leaves no run of blank lines where it was. The rest of the skill keeps its spacing.
    const before = out.slice(0, at);
    const after = out.slice(at + find.length);
    const lead = /\n*$/.exec(before)![0].length;
    const trail = /^\n*/.exec(after)![0].length;
    out = replace ? before + replace + after
      : before.slice(0, before.length - lead) + "\n".repeat(Math.min(2, lead + trail)) + after.slice(trail);
  }
  const text = keepEndings(body, out).trim();
  return text ? { text } : { error: "These edits would leave the skill empty. Nothing was saved." };
}

/** Changes still waiting on someone: change_list lists them with the request's own thread. */
const PENDING_CHANGE_STATES: ReadonlySet<string> = new Set(["proposed", "rendering", "ready", "revising"]);

const LUT_FILE = /\.(cube|3dl)$/i;

/** Registers changes, notes, renders, and asset_add (immediately preceding registerGraphics). */
export function registerChangeAndAssetTools(deps: ChangeAndAssetToolsDeps) {
  const { tool, client, projectId, task, author, caps, authoring, artifactDir, localPausesMode, readApprovedExample, sourceFrame } = deps;

  // -- changes & notes ------------------------------------------------------

  tool(
    "change_get",
    authoring ? "Read the approved change and the diff of the edits the editor kept." : "Get a change by id: description, state (proposed|rendering|ready|approved|rejected|revising|failed), author, from/to versions, affected ranges, review notes on its cuts, and the diff in plain lines. Use when revising a change the editor sent back; timeline_join_audit measures its joins.",
    { changeId: z.string() },
    async ({ changeId }) => {
      if (authoring) {
        const change = await readApprovedExample(changeId);
        const approved = change.appliedVersion ?? change.toVersion;
        const before = change.appliedReview?.originalVersion ?? (change.appliedOnto === approved ? change.fromVersion : change.appliedOnto ?? change.fromVersion);
        // A partial acceptance can leave the proposal's title and its diff describing edits the editor skipped.
        const partial = change.approvedSpots !== undefined || !!change.restoredCuts?.length;
        const { description: diff } = await client.diff(projectId, before, approved, "id");
        return json({ change: { id: change.id, description: partial ? undefined : change.description, state: change.state,
          appliedVersion: approved, approvedSpots: change.approvedSpots }, diff });
      }
      const { change, diff } = await client.change(changeId);
      return json({ change, diff: describeDiff(diff, undefined, clipById) });
    },
  );

  tool(
    "change_list",
    "List the project's changes, newest first, one line each: id, state and intent, from→to versions, author and description. In a request it lists the changes of this request's thread and every change still pending (proposed, rendering, ready, revising); all lists every change in the project. state filters by state (proposed, rendering, ready, approved, rejected, revising, failed). A list too long for one result says how many more there are and the offset that reads them.",
    { state: z.string().optional(),
      all: z.boolean().optional().describe("List every change in the project, not only this request's thread and pending changes"),
      offset: z.number().int().nonnegative().optional().describe("Skip this many of the listed changes, newest first") },
    async ({ state, all, offset = 0 }) => {
      const { changes } = await client.changes(projectId, state);
      // A project gathers every request's changes, and a pass reads its own thread and what is waiting: the whole list
      // ran to 71.6K characters on an eval project, of which a model with a 9K result saw only the start and the end.
      const thread = task && (task.context.threadId ?? task.id);
      const own = (c: Change) => !task || c.threadId === thread || c.taskId === task.id || task.changeIds.includes(c.id) || PENDING_CHANGE_STATES.has(c.state);
      const listed = all ? changes : changes.filter(own);
      const scope = all || !task ? "" : " in this request's thread or pending";
      const maxChars = caps.resultChars ?? DEFAULT_RESULT_CHARS;
      const lines: string[] = [];
      let used = 300, next = offset;
      for (; next < listed.length; next++) {
        const c = listed[next]!;
        const line = `${c.id} [${c.state}${c.intent ? ` ${c.intent}` : ""}] ${c.fromVersion}→${c.toVersion} ${c.author.name}: ${c.description}`;
        if (lines.length && used + line.length + 1 > maxChars) break;
        lines.push(line);
        used += line.length + 1;
      }
      const more = listed.length - next, others = changes.length - listed.length;
      const shown = offset || more ? `, ${lines.length ? `${offset + 1}–${next}` : "none"} shown` : "";
      return text(`${listed.length} change(s)${state ? ` in state ${state}` : ""}${scope}${shown}:\n${lines.join("\n")}` +
        (more ? `\n${more} more: call change_list with offset ${next}.` : "") +
        (others ? `\n${others} other change(s) in the project: all lists them.` : ""));
    },
  );

  tool(
    "notes_list",
    "List review notes (editor feedback pinned to a timeline time and clip ids). Filter by state: open, in_progress, resolved, dismissed. Each note has time/end (timeline seconds), clipIds, text, author, assignedTo and optionally the changeId it is about.",
    { state: z.string().optional().describe("Default: all states") },
    async ({ state }) => {
      const { notes } = await client.notes(projectId, state);
      const lines = notes.map(
        (n) => `${n.id} [${n.state}] @${n.time.toFixed(2)}${n.end !== undefined ? `–${n.end.toFixed(2)}` : ""} s ${n.mediaId ? `in raw file ${n.mediaId} (seconds in the file)` : `on ${n.version}`}${n.clipIds.length ? ` clips ${n.clipIds.join(",")}` : ""}${n.changeId ? ` about ${n.changeId}` : ""}${n.assignedTo ? ` for ${n.assignedTo}` : ""} by ${n.author.name}: ${n.text}${(n.replies ?? []).map(r => ` | reply from ${r.author.name}: ${r.text}`).join("")}`,
      );
      return text(`${notes.length} note(s):\n${lines.join("\n")}`);
    },
  );

  tool(
    "note_reply",
    "Reply to a review note (the editor sees your reply in the thread). Use it to explain what you did or why you did something different; use timeline_propose with noteIds to actually address the note.",
    { noteId: z.string(), text: z.string().min(1) },
    async ({ noteId, text: body }) => {
      if (await localPausesMode() && !task?.context.noteIds?.includes(noteId)) throw new Error("Choose a note attached to this request.");
      const { note } = await client.replyNote(noteId, body, author);
      return text(`Replied to note ${noteId}; it is ${note.state}.`);
    },
  );

  tool(
    "note_resolve",
    "Mark a review note resolved after you have addressed it (usually after proposing a change with that noteId).",
    { noteId: z.string() },
    async ({ noteId }) => {
      if (await localPausesMode() && !task?.context.noteIds?.includes(noteId)) throw new Error("Choose a note attached to this request.");
      const { note } = await client.updateNote(noteId, { state: "resolved" });
      return text(`Note ${noteId} is ${note.state}.`);
    },
  );

  tool(
    "narration_options",
    "List voices and models. Returns the requested ElevenLabs voices, speech models or dictionaries with IDs, names, editor defaults and nextCursor when there are more.",
    NarrationOptions.shape,
    async (args, signal) => json(await client.request("POST", `/projects/${apiPathId(projectId)}/narration/options`, args, { signal })),
  );
  tool(
    "narration_generate",
    "Make a paid take. Only when the editor requests generated narration. Sends the script to ElevenLabs and spends credits on every call. Imports a separate 48 kHz recording and returns mediaId, name, transcription status and dictionary versions. Use narration_options for IDs. Never ask for a key in chat.",
    NarrationRequest.shape,
    async (args, signal) => json(await client.request("POST", `/projects/${apiPathId(projectId)}/narration/generate`, args, { signal })),
  );

  // -- renders --------------------------------------------------------------

  tool(
    "mix_loudness",
    "Measure the final mix with all effects, without rendering video or exporting a file. Omit the range for the whole edit. Returns integratedLufs, truePeakDbtp, loudnessRangeLu, silent, the loudest 400 ms in timeline seconds (null without a complete audible window), and post-leveling soundLevels (roomToneDbfs, >2 kHz hissDbfs, speechDbfs, snrDb). Use speech and pauses without music for mic noise checks. Silence reads null. If preparing, repeat with the returned version and range.",
    {
      version: z.string().min(1).optional().describe("Default head"),
      from: z.number().finite().nonnegative().optional().describe("Timeline seconds, default start"),
      to: z.number().finite().positive().optional().describe("Timeline seconds, default end"),
    },
    async (args) => {
      if (args.from !== undefined && args.to !== undefined && args.to <= args.from) return errorText("Choose a range with to after from.");
      return json(await client.post(`/projects/${apiPathId(projectId)}/mix-loudness`, args));
    },
  );

  tool(
    "render_request",
    "Request a short quality check with a timeline range in seconds. Use preview for low resolution or full for delivery quality. It is strictly for your own internal checks (saved in Scarlet's private render cache, never shown to the editor): NEVER call render_request when the editor asks to render, export or save the whole video OR a clip/time range — call export_manage with action open_export instead (passing start and end when they asked for a range). Proposing and approving edits do not require a render. Poll render_status with the returned id.",
    {
      kind: z.enum(["preview", "full"]).default("preview"),
      version: z.string().optional().describe("Default head"),
      range: z.object({ start: z.number().min(0), end: z.number().min(0) }).optional(),
    },
    async ({ kind, version, range }) => {
      if (kind === "preview" && !range) return errorText("Choose a short timeline range for the preview, in seconds.");
      // The whole video is the editor's to export, named and saved where they pick: Scarlet points them to Export.
      if (!range) return errorText("Scarlet doesn't render the whole video from the chat. If the editor asked for the video, call export_manage with action open_export; for a quality check, choose a short timeline range.");
      const { render } = await client.requestRender(projectId, {
        kind: range ? "segment" : kind,
        version,
        range,
        quality: kind === "full" ? "delivery" : "preview",
      });
      return json(render);
    },
  );

  tool(
    "render_status",
    "Status of a render: state (queued|running|done|failed|cancelled), progress 0..1, duration, dimensions, error.",
    { renderId: z.string(), inspectFile: z.boolean().optional().describe("Probe the completed file for its actual duration, dimensions, fps, bitrate and audio/video stream details, and measure its sound's loudness (integrated LUFS, loudness range LU, true peak dBTP) and post-processing soundLevels (roomToneDbfs, >2 kHz hissDbfs, speechDbfs, snrDb) with every gain and effect applied, to compare with media_profile's figures for the source") },
    async ({ renderId, inspectFile }) => {
      const { render, fileInfo } = await client.render(renderId, inspectFile);
      return json(fileInfo ? { ...render, fileInfo } : render);
    },
  );

  // -- assets ---------------------------------------------------------------

  tool(
    "asset_add",
    `Add an existing file from this task’s artifact directory (\`path\`, for example an animation, graphic or music bed) or a file the editor attached to chat (\`attachmentId\`, for example an image, sound or video clip) into the project's media so it can be placed on the timeline with addClip. \`kind\` is video|audio|image|graphic|lut (guessed from the extension when omitted). A LUT (\`.cube\` or \`.3dl\`, kind lut) is checked and kept in the project, outside the media list, and comes back as the \`file\` and \`effect\` to put on clips. Keep the returned effect intact so the camera conversion is applied once. \`provenance\` records how it was made (prompt/tool) so others can revise it.${caps.shell ? " For B-roll or a sound taken from the web (an article, a post, a clip, a sound effect, a music track), \`source\` records the page's address, its license, when it was captured, the page as captured (a PNG, JPEG or WebP in the artifact directory) and the part of that capture in the video (fractions of its width and height), or for a clip of a video its seconds of that video; the editor sees it on the card of the edit that uses the file." : ""} Returns the new mediaId and probed duration. Agents never upload finished videos; Scarlet renders the edit.`,
    {
      path: z.string().optional().describe("File inside the task artifact directory (relative or absolute path)"),
      attachmentId: z.string().optional().describe("An attachment id the editor dropped or pasted in chat to import into project media"),
      kind: z.enum(["video", "audio", "image", "graphic", "lut"]).optional(),
      lutPurpose: z.enum(["look", "conversion"]).optional().describe("For a LUT: look (default) expects normal color after camera conversion. Use conversion for a camera LUT that itself converts Log to normal color."),
      provenance: z.object({ prompt: z.string().optional(), model: z.string().optional(), name: z.string().optional() }).optional(),
      // Only a run that can reach the web has anything to say of where a file came from.
      ...(caps.shell ? { source: z.object({
        url: z.string().describe("The page's web address: for a sound, the page that offers it and names its license"),
        license: z.string().max(120).optional().describe('The license that page gives it, in short: "CC0", "CC BY 4.0"'),
        capturedAt: z.string().optional().describe("When it was captured, ISO 8601; default now"),
        capture: z.string().optional().describe("The page as captured, a picture in the task artifact directory"),
        region: z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() }).optional()
          .describe("The part of the capture in the video, as fractions of its width and height"),
        clip: z.object({ start: z.number().min(0), end: z.number().min(0) }).optional().describe("For a clip of a video on the web: the part of that video it is, in its seconds"),
      }).optional() } : {}),
    },
    async ({ path, attachmentId, kind, lutPurpose, provenance, ...rest }) => {
      const source = (rest as { source?: { url: string; license?: string; capturedAt?: string; capture?: string; region?: { left: number; top: number; right: number; bottom: number }; clip?: { start: number; end: number } } }).source;
      if (Boolean(path) === Boolean(attachmentId)) return errorText("Provide either `path` (inside the task artifact directory) or `attachmentId` (a chat attachment), not both.");
      const by = { by: "agent", name: provenance?.name ?? author.name, model: provenance?.model ?? author.model, prompt: provenance?.prompt, createdAt: new Date().toISOString() };
      // A LUT isn't footage: it goes in the project's LUTs, for \`lut\` effects.
      const given = path ?? task?.context.attachments?.find(a => a.id === attachmentId)?.name;
      if (kind === "lut" || (given && LUT_FILE.test(given)) || (attachmentId && !kind && lutPurpose)) {
        if (source) return errorText("`source` is for footage from the web, not a LUT.");
        const body = attachmentId ? { attachmentId } : { name: basename(path!), text: (await readArtifact(await artifactDir(), path!)).toString("utf8") };
        return json(await client.post<{ file: string; effect: unknown }>(`/projects/${projectId}/luts`, { ...body, lutPurpose: lutPurpose ?? "look" }));
      }
      if (lutPurpose) return errorText("lutPurpose applies only to a LUT file.");
      if (attachmentId) {
        if (source) return errorText("`source` is only for web assets uploaded from the task artifact directory.");
        const { media } = await client.importMedia(projectId, { attachmentId, ...(kind && { kind }), provenance: by });
        return json(media);
      }
      const data = await readArtifact(await artifactDir(), path!);
      const name = basename(path!);
      const guessed = kind ?? guessKind(name);
      const fd = new FormData();
      fd.append("file", new Blob([data]), name);
      fd.append("kind", guessed);
      fd.append("provenance", JSON.stringify(by));
      if (source) {
        const { capture, ...rest } = source;
        fd.append("source", JSON.stringify({ ...rest, capturedAt: rest.capturedAt ?? new Date().toISOString() }));
        if (capture) fd.append("capture", new Blob([await readArtifact(await artifactDir(), capture)]), basename(capture));
      }
      const { media } = await client.post<{ media: ProjectDetail["project"]["media"][number] }>(`/projects/${projectId}/media`, fd);
      return json(media);
    },
  );

  const signed = (most: number) => z.number().min(-most).max(most);
  const tint = z.object({ hue: z.number().describe("Degrees: 0 red, 30 orange, 60 yellow, 120 green, 180 teal, 220 blue, 300 magenta"), amount: z.number().min(0).max(1) });
  tool(
    "lut_create",
    `Make a colour look LUT from plain settings. It is for a look the editor asks for in chat ("warmer and softer", "teal shadows, orange highlights", "faded film", "punchy black and white"). Choose the settings from their words; Scarlet builds the .cube, keeps it in the project, and returns its \`file\` and the \`effect\` to put on clips with timeline_propose (updateClip effects). Log footage Scarlet recognises is converted before the look, so a look is made for normal colour; \`fromLog\` bakes a camera's conversion into the LUT instead, for Log footage whose file doesn't name its curve. Settings: exposure −2..2 stops; contrast −1 (soft) to 1 (punchy); saturation 0 to 2 (1 as is, 0 black and white); warmth −1 (cool) to 1 (warm); tint −1 (green) to 1 (magenta); shadows and highlights −1 to 1 (darker or lighter, leaving black and white); fade 0 to 0.3 (lifted, matte blacks); shadowTint and highlightTint lay a colour into the dark or bright tones. Small numbers go far: a gentle look is 0.1–0.3. Leave out what the editor didn't ask for.${caps.images ? " With \`preview\` (a video's mediaId and a source time t), see that frame before and after the look, then adjust and make it again before putting it on clips." : ""}`,
    {
      name: z.string().min(1).max(80).describe("What the look is, in a few words: the file's name (\"Warm soft\", \"Teal and orange\")"),
      look: z.object({
        exposure: signed(2).optional(), contrast: signed(1).optional(), saturation: z.number().min(0).max(2).optional(),
        warmth: signed(1).optional(), tint: signed(1).optional(), shadows: signed(1).optional(), highlights: signed(1).optional(),
        fade: z.number().min(0).max(0.3).optional(), shadowTint: tint.optional(), highlightTint: tint.optional(),
      }).strict(),
      fromLog: z.object({ curve: z.string().describe("S-Log3, Apple Log, V-Log, C-Log3, …"), gamut: z.string().optional() }).optional()
        .describe("Convert from this camera Log first, in the same LUT"),
      ...(caps.images ? { preview: z.object({ mediaId: z.string(), t: z.number().min(0).describe("Source time in seconds") }).optional() } : {}),
    },
    async ({ name, look, fromLog, ...rest }) => {
      const preview = (rest as { preview?: { mediaId: string; t: number } }).preview;
      const made = await client.post<{ file: string; effect: unknown }>(`/projects/${projectId}/luts`, { name, look, ...(fromLog && { fromLog }) });
      if (!preview) return json(made);
      const [before, after] = await Promise.all([sourceFrame(preview.mediaId, preview.t, 640), sourceFrame(preview.mediaId, preview.t, 640, undefined, false, made.file)]);
      return { content: [
        { type: "text" as const, text: JSON.stringify({ ...made, preview: `${preview.mediaId} at ${preview.t} s: before, then with the look` }) },
        { type: "image" as const, ...before }, { type: "image" as const, ...after },
      ] };
    },
  );
}

export interface ExportAndTaskToolsDeps {
  standalone?: boolean;
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  startedAt?: string;
  task?: Task;
  agent?: AgentId | string;
  getHeader(): Promise<{ project: { head?: string | null } }>;
  artifactDir(): Promise<string> | string;
  postEvent(ev: Omit<TaskEvent, "taskId">): Promise<{ posted: boolean; error?: string }>;
  /** Told each file `export_otio` wrote, which the editor is given by its path. */
  exported?(path: string): void;
  /** The kinds of work the editor gave other models, signed in now (Task models). A request with any has `hand_off`. */
  taskModels?: TaskModelOffer[];
  /** Seconds a wait inside the call under way may take (`waitLeft` in server.ts). */
  waitLeft(margin: number, most?: number): number;
  /** The version of each skill read with `skills_list`, by id, so `skill_manage` saves over no later one. */
  skillVersions: Map<string, number>;
}

/** A kind of work the editor gave another model, as the engine tells a request of it. */
export interface TaskModelOffer { id: string; name: string; description?: string; by: { agent: string; model?: string; label?: string } }

/** One or two words of letters: what the working row's label has room for. */
const ACTIVITY = /^\p{L}[\p{L}’-]*(?: \p{L}[\p{L}’-]*)?$/u;

/** Registers export_otio, task events, and skills/learnings (immediately after registerGraphics). */
export function registerExportAndTaskTools(deps: ExportAndTaskToolsDeps) {
  const { tool, client, projectId, taskId, startedAt, task, agent, getHeader, artifactDir, exported, postEvent, taskModels, waitLeft } = deps;

  tool(
    "export_otio",
    "Export a version (default head) as an OpenTimelineIO (.otio) file that DaVinci Resolve imports natively (File > Import > Timeline). Saves to the working directory and returns the path.",
    { version: z.string().optional(), path: z.string().optional().describe("Destination file path; default <workDir>/exports/<version>.otio") },
    async ({ version, path }) => {
      let v = version;
      if (!v || v === "head") {
        const detail = await getHeader();
        if (!detail.project.head) throw new Error("project has no head version to export");
        v = detail.project.head;
      }
      const otio = await client.get<unknown>(`/projects/${projectId}/versions/${apiPathId(v)}/export.otio`);
      const dest = await writeArtifact(await artifactDir(), path ?? join("exports", `${sanitize(v)}.otio`), JSON.stringify(otio, null, 2));
      exported?.(dest);
      return json({ path: dest, version: v });
    },
  );

  // Left out of Scarlet's own chat, where the editor exports one mix at a time and watches it.
  if (deps.standalone) tool(
    "export_report",
    "Check finished video exports by measuring their files. Lists each mix with its latest export: duration, frames, size, black and frozen stretches, integrated LUFS and true peak, beside the mix's settings and whether each matches. Starts no export. If one says measuring, call again.",
    { renderId: z.string().min(1).optional().describe("One export. Default every mix") },
    async args => json(await client.exportReports(projectId, args)),
  );

  // -- task events ----------------------------------------------------------

  // A display label that does not fit should never cost the editor the update or its links.
  tool(
    "task_log",
    "Report progress to the editor. Optional edit references link exact phrases in the text to saved changes.",
    { text: z.string().min(1),
      stage: ProgressStage.shape.stage.optional().catch(undefined).describe("Short heading specific to this part of the editor’s request. Reuse it as work continues."),
      stageResult: ProgressStage.shape.stageResult.catch(undefined).describe("One plain sentence on what you have actually done in this stage so far. Replaces its last result."),
      excerpt: z.string().trim().min(1).max(280).optional()
        .describe("A short verbatim transcript quote for a linked dialogue edit, when it helps identify the passage"),
      activity: z.string().trim().optional().describe("Current one- or two-word action, letters only, e.g. Checking captions"), edits: z.array(z.object({
      phrase: z.string().min(1).describe("Exact consecutive words in text, in reading order"),
      changeId: z.string().min(1), spot: z.number().int().nonnegative().default(0).describe("Zero-based index in timelineEdits, or affectedRanges when the proposal has no named edits"),
    })).max(32).optional() },
    async ({ text: body, activity: asked, stage, stageResult, excerpt, edits }) => {
      // The label has room for two words. A longer one ("Placing sponsor segue") is left to the text rather than sending the update back.
      const activity = asked && asked.length <= 48 && ACTIVITY.test(asked) ? asked : undefined;
      const { posted, error } = await postEvent({ type: "log", text: body, data: {
        kind: "editor_progress", ...(activity && { activity }),
        ...(stage && { stage, ...(stageResult && { stageResult }) }),
        ...(edits?.length && { edits, ...(excerpt && { excerpt }) }),
      } });
      if (posted) return text(asked && !activity ? "Logged without the activity, which has room for one or two words." : "Logged.");
      // A task whose update was lost or refused is still a Scarlet task. It hears what failed, and the request goes on without the update.
      return text(error === undefined ? "Not running as a Scarlet task; message not posted."
        : `This update didn't reach the editor: ${error}. Carry on with the request unless the task itself has ended.`);
    },
  );

  // Learnings questions stay with their rule. Only a regular question with a text field pauses the host.
  const savingLearning = task?.kind === "skill_edit" && task.context.learningId;
  if (!savingLearning) tool(
    "task_question",
    "Ask only when the remaining work depends on a decision only the editor can make. Finish independent work first. For an edit that just needs a look, flag it for review and continue. Ask one short, plain question naming what would change. Give two to four short choices when possible. The editor can also write an answer. This pauses your request and can hold up other edits. After posting, STOP immediately and end your turn. Scarlet resumes with the answer as your next message.",
    { text: z.string().trim().min(1, "Ask one clear question the editor can answer."),
      choices: QuestionChoices.optional().describe("Two to four short answers the editor can pick with one press, each a few words in their language (\"Keep the cold open\", \"Cut it\"). Leave out when the answer is open-ended.") },
    async ({ text: body, choices }) => {
      if (!taskId) {
        return text("Not running as a Scarlet task, so nobody can answer. Make the most reasonable assumption, state it in your summary, and continue.");
      }
      const { waiting } = await client.postTaskQuestion(taskId, startedAt, body, undefined, undefined, choices);
      return text(
        waiting
          ? "Question posted to the editor. Stop now: do not call any more tools and end your turn with a one-line summary of what you have done so far. Scarlet resumes the task with the editor's answer."
          : "This task attempt has already ended. Stop now.",
      );
    },
  );

  // -- task models ------------------------------------------------------------

  if (taskId && task && isProjectEditTask(task) && !task.context.evidenceOnly) tool(
    "independent_review",
    "Ask a read-only reviewer a question about the current saved edit. Give its exact version and question, or a reviewId to collect a pending answer. Returns observations and confirmed playback ranges. Does not change the edit or create review items.",
    { version: z.string().min(1).optional(), question: z.string().trim().min(1).max(8000).optional(),
      reviewId: z.string().min(1).optional(), wait: z.number().int().min(0).max(120).optional().describe("Seconds to wait. Zero returns immediately.") },
    async ({ version, question, reviewId, wait }) => {
      const ask = reviewId && !version && !question ? { taskId, reviewId }
        : version && question && !reviewId ? { taskId, version, question } : undefined;
      if (!ask) return errorText("Give version and question together, or reviewId alone.");
      const result = await client.independentReview(projectId, ask, Math.min(wait ?? 60, waitLeft(10, 120)));
      if (result.state === "failed") return errorText(result.error);
      if (result.state === "stale") return errorText(`Reviewed ${result.version}, but the edit changed. Request a review on the current version if needed.`);
      return json(result);
    },
  );

  // Available specialists selected in Settings. The lead chooses when to delegate.
  const offers = taskModels ?? [];
  if (offers.length && task && taskId && isProjectEditTask(task)) {
    const nameOf = modelDisplayName;
    const told = new Set<string>();
    // A run whose harness carries on in its own session is woken when the work ends (`settleHandOffs` in the engine).
    const resumes = harnessResumes(agent);
    const wait = resumes
      ? "When nothing is left to do but wait for one, end your turn: Scarlet wakes you here once when it has ended, so don't ask after it."
      : "While one is still working, call again with its handoffId.";
    tool(
      "hand_off",
      `Delegate a brief to a model assigned in Settings. Its edits join this request and can change the timeline. ${wait}`,
      { type: z.string().trim().min(1).max(40).optional().describe("The kind of work, by its name in Work the editor gives to other models"),
        brief: z.string().trim().min(1).max(8000).optional().describe("What the model should make or change, where, and what it needs to know that the project and the editor's request don't say (up to 8,000 characters). It reads both, with the editor's skills for this work. Give the goal and scope and leave the choices within the work to it. Its task folder is its own, so name project media or a URL, not a file in yours"),
        handoffId: z.string().min(1).optional().describe("A hand-off already under way, to wait for it") },
      async ({ type, brief, handoffId }) => {
        if (!handoffId && (!type || !brief)) return text("Give the kind of work and a brief, or the handoffId of a hand-off under way.");
        const result = await client.handOff(projectId, { taskId, ...(type && { type }), ...(brief && { brief }), ...(handoffId && { handoffId }) }, resumes && !handoffId ? 0 : waitLeft(10, 240));
        if (result.state === "unavailable") return { content: [{ type: "text" as const, text: result.reason }], isError: true };
        const by = nameOf(result.by);
        const kind = offers.find(o => o.id === type || o.name.toLowerCase() === type?.toLowerCase())?.name ?? type ?? "the work";
        // The chat says once that the work went to another model: as it is handed over. A call that only asks after a
        // hand-off by its id says nothing, since a run resumed in a new session would say it a second time.
        if (!handoffId && !told.has(result.handoffId) && result.state !== "failed") {
          told.add(result.handoffId);
          await postEvent({ type: "log", text: `Handed ${kind.toLowerCase()} to ${by}.`, data: { kind: "editor_progress", activity: "Handing off" } });
        }
        if (result.state === "done") return json({ handoffId: result.handoffId, by, saved: result.changeIds, said: result.summary,
          next: result.changeIds.length
            ? "Read the timeline again before your next save: these edits changed it. Apply the editor's check-in preference to `said`. Use `edit_flag` for an unresolved issue that still needs the editor and isn't already flagged."
            : undefined });
        if (result.state === "working") return text(`${by} is still working on it (handoffId ${result.handoffId}). Carry on with the rest of the request. ${wait}`);
        return errorText(`${by} couldn't finish it (handoffId ${result.handoffId}): ${result.error}`);
      },
    );
  }

  // -- skills ---------------------------------------------------------------

  tool(
    "skills_list",
    "List the workflows available for this editing request, or read one by passing its id or exact name as skillId (the name after its slash). Pass includeDisabled: true to include disabled skills too. Reading a workflow changes no tool behavior.",
    {
      skillId: z.string().min(1).optional(),
      includeDisabled: z.boolean().optional().describe("Include disabled skills in the list or lookup (default false)"),
      ...(deps.standalone && { includeVersion: z.boolean().optional().describe("With skillId, return the content and version together for a guarded edit.") }),
    },
    async ({ skillId, includeDisabled, includeVersion }) => {
      const read = (skill: Skill) => {
        deps.skillVersions.set(skill.id, skill.version);
        return includeVersion
          ? json({ id: skill.id, name: skill.name, content: skill.content, version: skill.version })
          : text(skill.content);
      };
      if (includeDisabled) {
        const { skills } = await client.skills({ projectId });
        if (skillId) {
          const skill = skills.find(s => s.id === skillId) ?? skills.find(s => s.name === skillId);
          if (!skill) throw new Error("This skill was not found. Use skills_list with includeDisabled: true to list all skills.");
          return read(skill);
        }
        return text(skills.length
          ? skills.map((s) => `${s.id} ${s.name} (${s.scope}${s.enabled ? "" : ", disabled"}): ${s.description}`).join("\n")
          : "No skills found.");
      }
      const { skills } = await client.skills({ projectId, view: "assistant",
        ...(taskId && { taskId }) });
      const applicable = skills.filter((s: Skill) => s.enabled);
      if (skillId) {
        const skill = applicable.find(s => s.id === skillId) ?? calledSkill(skillId, applicable);
        if (!skill) throw new Error(
          !task || isProjectEditTask(task) || task.kind === "hand_off" || task.kind === "layout_check" || task.kind === "watch_review_check"
            ? "This skill is unavailable for this request. Use skills_list to find an available workflow, or style_guide_get if you meant a style guide (@name)."
            : "This skill is unavailable for this request. Use skills_list to find an available workflow.",
        );
        // A run that writes a skill reads others as they are written.
        const working = !task || isProjectEditTask(task) || task.kind === "hand_off";
        const under = includeVersion || !working ? undefined : guidesUnder(skill, applicable);
        const result = read(skill);
        return under ? { ...result, content: [...result.content, { type: "text" as const, text: under }] } : result;
      }
      return text(applicable.length ? applicable.map((s) => `${s.id} ${s.name} (${s.scope}): ${s.description}`).join("\n") : "No skills enabled.");
    },
  );

  tool(
    "learning_suggest",
    `Offer the editor a standing rule for one of their skills. It goes on a list they review when they choose, with what they said; nothing in the skill changes unless they approve it. Give the rule as one short, direct plain sentence that scans at a glance and reads well in the skill, and the skill it belongs in, by id or exact name. Each offer is one more rule the editor reviews, so put closely related points for the same skill in one concise sentence. In replaces, scan the entire skill (including headings, overview lines, and secondary mentions) and quote each passage of that skill the rule contradicts or overrides, word for word and one stretch of text each; the editor can inspect them before deciding, and approving the rule updates them all at once. Leave replaces out when nothing in the skill says otherwise. Only when the editor’s intent is unclear about a conflict, give clarification instead of top-level replaces. ${LEARNING_QUESTION} When the rule comes from what the editor decided, give from: the ids of the decisions it comes from, as your prompt lists them, and what they were in a few words as they read after their count ("cuts you rejected", "laughs you kept"); the editor sees those decisions in place of words they said. The result says how many rules this request had already offered (alsoOffered) and which rules for the skill come from some of the same decisions (overlaps: shared of the decisions you cited).`,
    SuggestLearningRequest.shape,
    async ({ rule, skill, replaces, clarification, from }) => {
      if (!taskId) return text("Not running as a Scarlet task, so there is no list to add this to.");
      const { learning, skill: saved, alsoOffered, overlaps } = await client.suggestLearning(projectId, taskId,
        { rule, skill, ...(replaces?.length && { replaces }), ...(clarification && { clarification }), ...(from && { from }) });
      return json({ learningId: learning.id, skill: saved.name, state: learning.state, ...(learning.replaces && { replaces: learning.replaces.length }),
        ...(learning.learnedFrom && { from: learning.learnedFrom.decisions.length }), ...(alsoOffered && { alsoOffered }), ...(overlaps?.length && { overlaps }) });
    },
  );

  const target = task && task.id === taskId && (!agent || task.agent === agent) ? skillTaskTarget(task, projectId) : undefined;
  if (task && target) {
    tool(
      "skill_save_from_change",
      "Save the team skill requested by the editor from the approved change named in your instruction. Provide a one-line description and the reusable Markdown instructions without frontmatter.",
      TaskSkillDraft.shape,
      async ({ description, instructions }) => {
        const { skill } = await client.saveTaskSkill(projectId, task.id, { changeId: target.changeId, hostId: target.hostId, description, instructions });
        return json({ skillId: skill.id, name: skill.name, scope: skill.scope });
      },
    );
  }

  const editing = task && task.id === taskId && (!agent || task.agent === agent) ? skillEditTarget(task, projectId) : undefined;
  if (task && editing) {
    if (savingLearning) tool(
      "task_question",
      `Ask in Learnings about a conflict in one rule. Use its number in the instructions as ruleNumber, starting at 1 even for a single rule. A second question for the same rule replaces the first. ${LEARNING_QUESTION} This leaves the rule for the editor without pausing the save.`,
      ClarifyLearningRequest.shape,
      async (args) => {
        const { learning } = await client.clarifyLearning(projectId, task.id, { ...args, ...editing });
        return json({ learningId: learning.id, ruleNumber: args.ruleNumber, asked: true });
      },
    );
    tool(
      "skill_save_edit",
      "Save your revision of the skill the editor asked you to change. For a change to part of the skill, give edits: each replaces one passage of the instructions, quoted in find word for word as the skill has it now and found there once, with replace (empty to take it out); the rest of the skill stays exactly as it is. Only when most of the skill changes, give instructions instead: the complete Markdown instructions without frontmatter, which replace them whole. Give description only to change the one-line description. Scarlet keeps the name and the earlier version.",
      SkillEditDraft,
      async ({ description, instructions, edits }) => {
        if (instructions && edits?.length) return errorText("Give either edits or the complete instructions, not both.");
        if (!instructions && !edits?.length && !description) return errorText("Nothing was saved: give edits, the complete instructions, or a new description.");
        // Edits are made to the skill as it reads now, and the instructions or the description left out stay as they are.
        let current: Skill | undefined;
        if (!instructions || !description) {
          current = (await client.skills({ projectId })).skills.find(s => s.id === editing.skillId);
          if (!current) return errorText("The skill being revised wasn't found.");
        }
        let revised = instructions ?? stripFrontmatter(current!.content).trim();
        if (edits?.length) {
          const applied = applySkillEdits(revised, edits);
          if ("error" in applied) return errorText(applied.error);
          revised = applied.text;
        }
        const { skill } = await client.saveSkillEdit(projectId, task.id, { skillId: editing.skillId, hostId: editing.hostId,
          description: description ?? current!.description, instructions: revised });
        return json({ skillId: skill.id, name: skill.name, version: skill.version });
      },
    );
  }
}
