/**
 * The motion graphics tools: drawing a graphic from a web page, the project's style
 * guide and the files the editor attached. Scarlet draws the page (packages/render/src/graphic.ts); these tools carry
 * the page and its files there and report what the drawing measured.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod/v3";
import {
  BUILT_IN_STYLE_SOUNDS,
  CapturePhrases,
  dbToLinearGain,
  extractGraphicSlots,
  GraphicFieldValue,
  GraphicReplacement,
  GraphicRenderRequest,
  type GraphicRenderResponse,
  ImageAspectRatio,
  ImportStyleGuideMediaRequest,
  ImportStyleGuideSoundRequest,
  isGraphicRenderPending,
  isProjectEditTask,
  modelDisplayName,
  styleGuideEditTarget,
  TaskStyleGuideDraft,
  type AgentCapabilities,
  type AgentId,
  type GenerateImageReferenceInput,
  type Listener,
  type ScarletClient,
  type StyleGuideRecord,
  type Task,
  type TaskEvent,
  styleGuideShot,
  StyleGuideShotEdits,
  readOnAPhone,
  ScarletApiError,
} from "@scarlet/shared";
import { applyOps, describeShot, makeMediaClip, makeTrack, type Author } from "@scarlet/timeline";
import type { MediaSession } from "./media-session.js";
import type { SessionErrorHelpers } from "./media-state.js";
import type { RecordingAreas } from "./show-area.js";
import { CAMERA_MOTION_NEXT, newCameraMotions, type CameraMotionIssue } from "./camera-motion.js";
import { computeFramingPlan, FramingSpecSchema, type PlanFramingDeps } from "./framing-plan.js";
import { clearanceOption, type CameraCheck } from "./graphic-clearance.js";
import { DRAWN_NEXT, drawnOffTheVoice } from "./highlight-timing.js";
import { graphicChecks, visualWords } from "./visual-cues.js";
import { round3 } from "./analysis.js";
import { percentBox } from "./mcp-schema.js";
import type { Explained } from "./explained.js";
import { fromPageFolder, fromTaskFolder, namedFiles } from "./page-files.js";
import { biggerThanSaved, ShotCheckInput, styleFiles, type ShotCard, type Shots, type ShotUse } from "./shots.js";
import { describeError, errorText, json, notePreparing, type ToolRegistrar, type ToolResult } from "./tool-result.js";
import { guessKind } from "./workspace-files.js";

/** Search results a call returns at most. One that asks for more gets as many: refused, five searches for 20 were each sent again (2026-12-16). */
const MOST_RESULTS = 8;
const resultLimit = z.number().int().min(1).transform(n => Math.min(n, MOST_RESULTS)).optional().describe(`Search results to return, default 6; ${MOST_RESULTS} is the most there are`);

const TemplateField = z.union([
  ...GraphicFieldValue.options,
  z.object({
    path: z.string().trim().min(1).describe("Picture in the task artifact directory to keep with this graphic"),
  }),
  z.object({
    mediaId: z.string().trim().min(1).describe("Project video or image mediaId to pull a full-native-resolution lossless PNG frame from"),
    t: z.number().min(0).optional().describe("Source second in that recording (required for video, optional for still images)"),
    area: percentBox.optional().describe("Optional crop [left, top, right, bottom] in percent of the source picture, kept at full native pixels"),
  }),
]);

const textTallNext = (canvas: { width: number; height: number }, inShot: boolean) => `\`textTall\` is how tall most of the text is at that check, in percent of the video's height, with the graphic at ${inShot ? "the size the shot plays it" : "its own size"}. ` +
  readOnAPhone(canvas);

interface GraphicsDeps {
  session: MediaSession;
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  agent?: AgentId | string;
  task?: Task;
  author: Author;
  caps: Pick<AgentCapabilities, "files" | "images" | "shell">;
  waitLeft?(margin: number, most?: number): number;
  /** The helper configured for image generation when online and enabled. */
  imageGenerator?: Listener;
  /** Ephemeral harness directory (`SCARLET_GEMINI_DIR`) for reading generated images saved in the run's own brain folder. */
  geminiDir?: string;
  postEvent?(ev: Omit<TaskEvent, "taskId">): Promise<{ posted: boolean; error?: string }>;
  /** The task artifact directory. */
  artifactDir(): Promise<string> | string;
  /** A file in the task artifact directory. */
  readArtifact(path: string): Promise<Buffer<ArrayBuffer>>;
  /** Write a file there, and say where it went. */
  writeArtifact(path: string, data: Buffer): Promise<string>;
  /** Pull a full-resolution frame directly from a project media asset for a template picture slot. */
  sourceFrameBytes?(mediaId: string, t: number, opts?: { width?: number; native?: boolean; format?: "jpeg" | "png"; area?: readonly number[] }): Promise<{ bytes: Buffer<ArrayBuffer>; mimeType: string }>;
  /** Saved show-area bounds for in-memory `framing` previews. */
  recordingAreas?(mediaId: string, waitSeconds?: number): Promise<RecordingAreas | undefined>;
  errors?: Pick<SessionErrorHelpers, "withoutOnce" | "unavailableOnce">;
  /** The editor's saved shots. */
  shots?: Shots;
  explained?: Explained;
}

/** A picture drawn for a saved shot, checked with the whole shot laid. `alone` when it is only part of the shot's stretch. */
interface ShotCheck { use: ShotUse; card: ShotCard; version: string; alone?: { from: number; to: number } }

const MAX_INLINE_GENERATED_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_SUBMIT_IMAGE_BYTES = 32 * 1024 * 1024;

function extForImageMime(mimeType: string): string {
  if (mimeType === "image/jpeg") return ".jpg";
  if (mimeType === "image/webp") return ".webp";
  return ".png";
}

function imageSlug(prompt: string | undefined): string {
  const slug = (prompt ?? "image")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return slug || "image";
}

/** Search only this task’s private generator output. Never read the account’s shared home. */
async function readGeneratorImage(home: string, folders: string[], requestedPath: string): Promise<Buffer | undefined> {
  const brainRoots: string[] = [];
  const base = await realpath(home).catch(() => undefined);
  if (!base || !(await lstat(home)).isDirectory()) return undefined;
  for (const folder of folders) {
    try {
      const root = join(base, folder);
      if (await realpath(root) === root) brainRoots.push(root);
    } catch {
      // Directory may not exist yet for this harness variant.
    }
  }
  if (!brainRoots.length) return undefined;
  const insideBrain = (candidate: string) => brainRoots.some((root) => candidate.startsWith(`${root}${sep}`));
  const readCheckedFile = async (filePath: string): Promise<Buffer | undefined> => {
    let real: string;
    try {
      real = await realpath(filePath);
    } catch {
      return undefined;
    }
    if (!insideBrain(real)) return undefined;
    const info = await lstat(real).catch(() => null);
    if (!info?.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > MAX_SUBMIT_IMAGE_BYTES) return undefined;
    return readFile(real);
  };

  const trimmed = requestedPath.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed)) {
    return readCheckedFile(trimmed);
  }
  for (const brainRoot of brainRoots) {
    const direct = await readCheckedFile(join(brainRoot, trimmed));
    if (direct) return direct;
  }

  // Match a bare filename or relative suffix inside the run's brain session subfolders (newest first).
  const targetName = basename(trimmed);
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const brainRoot of brainRoots) {
    const walk = async (dir: string, depth: number) => {
      if (depth > 3) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isFile() && (entry.name === targetName || relative(brainRoot, full) === trimmed)) {
          const st = await lstat(full).catch(() => null);
          if (st?.isFile() && st.nlink === 1 && st.size > 0 && st.size <= MAX_SUBMIT_IMAGE_BYTES) {
            candidates.push({ path: full, mtimeMs: st.mtimeMs });
          }
        }
      }
    };
    await walk(brainRoot, 0);
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const c of candidates) {
    const bytes = await readCheckedFile(c.path);
    if (bytes) return bytes;
  }
  return undefined;
}

function offersGraphicOptions(task?: Task): boolean {
  // A follow-up repair can have "none" even when the original request was a dialogue pass.
  // Leave older tasks without a recorded operation on their original tool listing too.
  if (!task) return false;
  const { dialogueOperation: operation, reviewRepair, dialogueRange, layers, cutIndex, reviewAllCuts, handOff } = task.context;
  const graphicsHandOff = task.kind === "hand_off" && handOff?.typeId === "motion-graphics";
  // A whole-video edit can include both a first cut and graphics in the same request, and often hands the graphics to
  // another model. That one draws the most: 57 calls and 66 minutes of waiting in one edit (2026-12-15).
  if (operation !== "none" && !(operation === "first-cut" && (task.kind === "edit" || graphicsHandOff))) return false;
  if (reviewRepair || dialogueRange || layers?.includes("footage")) return false;
  if (cutIndex !== undefined || reviewAllCuts || task.stagedCutRevision || task.cutConflict) return false;
  return isProjectEditTask(task) || graphicsHandOff;
}

export function registerGraphics(deps: GraphicsDeps) {
  const { tool, client } = deps;
  // Retain only the geometry and what the planned camera does across a queued render, never the pictures or timeline.
  const queuedChecks = new Map<string, { camera?: CameraCheck; motion: CameraMotionIssue[] }>();
  const queuedShots = new Map<string, ShotCheck>();
  /** Queued drawings whose place in the video was given. */
  const queuedPlaces = new Set<string>();
  const planDeps: PlanFramingDeps = {
    client, projectId: deps.projectId,
    recordingAreas: deps.recordingAreas ?? (async () => undefined),
    withoutOnce: deps.errors?.withoutOnce ?? ((_what, fallback) => () => fallback),
    unavailableOnce: deps.errors?.unavailableOnce ?? (() => {}),
  };

  type SentFile = { name: string; data: Buffer<ArrayBuffer> };

  /** What the model wrote for a page, with the task files it names: by a path relative to the page, or by their whole address. `pagePath` is where the page itself is, when it was sent as a file. */
  async function withItsFiles<T extends { html?: string; replacements?: GraphicReplacement[]; fields?: Record<string, z.infer<typeof TemplateField>> }>(
    written: T, pagePath?: string, extraAssets: readonly string[] = [],
  ): Promise<T & { assets: SentFile[] }> {
    const dir = await deps.artifactDir();
    const dirs = [...new Set([dir, await realpath(dir).catch(() => dir)])];
    const own = (text: string) => fromTaskFolder(text, dirs);
    // Inside the task's folder, however the path was written: the prompt gives that folder by its whole address.
    const inside = pagePath && dirs.map(d => relative(d, resolve(dir, pagePath))).find(p => p && !p.startsWith("..") && !isAbsolute(p));
    const folder = inside ? dirname(inside) : undefined;
    const html = written.html === undefined ? undefined : fromPageFolder(own(written.html), dir, folder ?? ".");
    // The page it changes was saved with the addresses rewritten, so what is looked for in it is rewritten too. A path
    // that climbs can only be from a page in a folder of the task's.
    const change = (text: string) => fromPageFolder(own(text), dir, "page");
    const replacements = written.replacements?.map(c => ({ ...c, find: change(c.find), replace: change(c.replace) }));
    const fields = written.fields && Object.fromEntries(Object.entries(written.fields).map(([slot, value]) => [slot, typeof value === "string" ? own(value) : value]));
    const assets: SentFile[] = [];
    const bring = async (name: string, path: string) => {
      if (assets.some(asset => asset.name === name)) return;
      const data = await deps.readArtifact(path).catch(() => undefined);
      if (data) assets.push({ name, data });
    };
    // A slot's words can themselves be a file's name: only a whole address brings one in.
    const slots = Object.entries(fields ?? {}).flatMap(([slot, value]) => typeof value === "string" && value !== written.fields![slot] ? [JSON.stringify(value)] : []);
    // A change can be a whole piece of the page, or a name alone.
    const changes = (replacements ?? []).flatMap(({ replace }) => [replace, JSON.stringify(replace)]);
    for (const text of [html, ...changes, ...slots]) {
      if (text) for (const { name, path } of namedFiles(text, dir, folder)) await bring(name, path);
    }
    for (const name of extraAssets) await bring(name, join(folder ?? ".", name));
    return { ...written, ...(html !== undefined && { html }), ...(replacements && { replacements }), ...(fields && { fields }), assets };
  }

  /**
   * A picture's place beside the page, by what it shows. A revision sends only the slots it changes, and its picture
   * must not take the name of one the graphic already has. The same picture keeps its name, so an identical graphic is reused.
   */
  const pictureName = (data: Buffer, file: string) => `picture-${createHash("sha256").update(data).digest("hex").slice(0, 8)}/${file.replace(/[^\w.-]+/g, "-")}`;

  /** Only an explicit file or recording-frame slot attaches an image. A caption can itself be a file name. */
  async function picturesInFields(given: Record<string, z.infer<typeof TemplateField>>) {
    const fields: Record<string, GraphicFieldValue> = {};
    const assets: SentFile[] = [];
    const attached = new Map<string, string>();
    for (const [slot, value] of Object.entries(given)) {
      if (typeof value !== "object" || Array.isArray(value)) { fields[slot] = value; continue; }
      if ("mediaId" in value) {
        if (!deps.sourceFrameBytes) throw new Error("Pulling a recording frame directly into graphic_render is unavailable here.");
        const { mediaId, t = 0, area } = value;
        if (area && !(area[2]! - area[0]! >= 1 && area[3]! - area[1]! >= 1)) {
          throw new Error(`fields.${slot}.area must be [left, top, right, bottom] in percent, at least 1 percent each way.`);
        }
        const key = `media:${mediaId}@${t}:${area ? area.join(",") : "full"}`;
        let name = attached.get(key);
        if (!name) {
          const { bytes } = await deps.sourceFrameBytes(mediaId, t, { native: true, format: "png", area });
          name = pictureName(bytes, `${mediaId}.png`);
          assets.push({ name, data: bytes });
          attached.set(key, name);
        }
        fields[slot] = name;
        continue;
      }
      const { path } = value;
      let name = attached.get(path);
      if (!name) {
        const data = await deps.readArtifact(path);
        name = pictureName(data, basename(path));
        assets.push({ name, data });
        attached.set(path, name);
      }
      fields[slot] = name;
    }
    return { fields, assets };
  }

  /** The whole shot as it will play with a picture just drawn for it: its framing, copies, shade and card, moving together. */
  const shotPictures = async (check: ShotCheck, mediaId: string, times: readonly number[], problems: string[]): Promise<ToolResult["content"]> => {
    if (!deps.shots) return [];
    try {
      const [base, { project }] = await Promise.all([deps.session.peekTimeline(check.version), deps.session.getProject()]);
      const laid = await deps.shots.lay(base, project, { ...check.use, pictures: [{ mediaId, part: check.card.part, ...check.alone }] }, { found: check.card.found, withoutPictures: true });
      for (const landed of laid.landed) {
        const further = biggerThanSaved(landed);
        if (further) problems.push(`In the shot it ${further}: the framing leaves room for the saved one.`);
      }
      for (const { past, box } of laid.landed) if (past.length) problems.push(`In the shot it runs past the ${past.join(" and the ")} of the video, from ${Math.round(box[1] * 100)}% to ${Math.round(box[3] * 100)}% down and ${Math.round(box[0] * 100)}% to ${Math.round(box[2] * 100)}% across.`);
      const lost = Math.max(0, ...laid.pages.filter(p => p.mediaId === mediaId).map(p => p.hidden)), at = check.card.place ?? project.settings;
      if (lost >= 0.01) problems.push(`In the shot ${Math.round(lost * 100)}% of it doesn't show: its place there is ${at.width}×${at.height}, another shape.`);
      if (!deps.caps.images) return [];
      const end = check.alone?.to ?? check.card.start + check.card.seconds, start = check.alone?.from ?? check.card.start;
      const moments = [...new Set(times.map(t => round3(Math.min(start + t, end - 1 / project.settings.fps))))];
      const { pictures } = await client.timelinePictures(deps.projectId, { version: check.version, times: moments, width: 960, ops: laid.ops });
      return pictures.flatMap(p => [{ type: "text" as const, text: `“${check.card.found.shot.name}” at ${p.time.toFixed(2)} s:` }, { type: "image" as const, mimeType: "image/jpeg", data: p.jpeg }]);
    } catch (err) {
      deps.errors?.unavailableOnce?.("the picture of the whole shot", err);
      return [];
    }
  };

  const checkPictures = (checks: GraphicRenderResponse["checks"], ofShot?: string): ToolResult["content"] => {
    const content: ToolResult["content"] = [];
    if (!deps.caps.images) return content;
    for (const c of checks) {
      if (!c.jpeg) continue;
      if (c.backgroundJpeg) {
        content.push({ type: "text", text: `At +${c.time.toFixed(3)} s, same framing without and with the new graphic:` },
          { type: "image", mimeType: "image/jpeg", data: c.backgroundJpeg });
      } else if (ofShot) content.push({ type: "text", text: `“${ofShot}” alone at +${c.time.toFixed(3)} s:` });
      content.push({ type: "image", mimeType: "image/jpeg", data: c.jpeg });
    }
    return content;
  };

  /** Pictures this task has drawn, with when each was ready, to say which the editor still can't see. */
  const drawn = new Map<string, number>();
  const notShown = async (justDrawn: string) => {
    const others = [...drawn].filter(([id]) => id !== justDrawn);
    if (!others.length) return undefined;
    const head = await deps.session.headTimelineOrNull();
    const placedIds = new Set(head?.tracks.flatMap(t => t.clips.flatMap(c => "mediaId" in c ? [c.mediaId] : [])));
    const waiting = others.filter(([id]) => !placedIds.has(id));
    if (!waiting.length) return undefined;
    const minutes = Math.round((Date.now() - Math.min(...waiting.map(([, at]) => at))) / 6000) / 10;
    return { mediaIds: waiting.map(([id]) => id), longestWaitMinutes: minutes, note: "Drawn earlier in this task and not on the saved timeline, so the editor can't see them yet." };
  };

  tool(
    "graphic_render",
    `Draw a motion graphic and add it to the project's media as a graphic with alpha, to place over the picture with timeline_propose (addClip of the returned mediaId on a video track above the footage; its clip can be shorter than the graphic). To use a saved HTML design from the active style, pass styleGuideId, graphicId, and fields (matching its listed slots, such as screenshot, image, headline, highlight, entryDuration or exitDuration — pass "" or [] to hide optional slots, pass {path} for a file in your task folder, or pass {mediaId, t, area?} to pull a full-native-resolution lossless PNG directly from a project screen recording or camera; when offered, match entryDuration and exitDuration to the camera glides in seconds, including both in the render length. Use 0 for a hard cut with no glide) or replacements (for custom templates without named slots) and omit html: Scarlet fills the saved template on the server so its exact brand geometry, masking, and motion stay intact without redrawing from scratch, and reuses an identical already-rendered graphic automatically. Saved designs keep the project's frame rate automatically (static holds render fast without lowering fps) and keep their layout and entrance motion intact. A saved template holds what its slots hold: pass "" or [] for a slot the content doesn't fill, pass custom html when no saved template fits, and control a saved template through its named fields such as exitDuration: 0 rather than replacing script code. A real picture reaches a slot or a page from a project recording (screen_text finds it, then {mediaId, t, area} or media_frame) or from the live page (web_capture). For a custom graphic with no saved template, send the page as html: a complete HTML document laid out at the project's size (or width/height, the page's own pixels; a revision or style template keeps its page's) and drawn at the video's resolution either way, so text and shapes stay sharp. Keep the outer canvas transparent where the footage should show through, or use an opaque background for full-screen graphics — using viewport units or the frame's pixels. Scarlet reports low highlight contrast, enlarged images, layout issues and animations with identical frames in problems. These warnings do not prevent saving. Unchanged pages and their files can reuse a finished render. The requested checks still run over the current edit. Time: CSS @keyframes animations, Web Animations and SVG animations are paused and set to each frame's time. A page that drives its own clock (canvas, Lottie, procedural DOM/SVG) defines window.scarletSeek(seconds), called before each frame, which may return a promise. Scarlet draws parts of the graphic in parallel tabs, each starting partway through, so window.scarletSeek(seconds) must be deterministic and stateless: compute every visual property (opacity, transform, active beat, counts) directly from seconds instead of relying on CSS transition, incremental previous-frame state, or requestAnimationFrame/setInterval loops. Fonts load from @font-face rules or installed fonts. Link fonts and pictures by absolute path or file URL (an attachment's path works)${deps.caps.files ? " or, with path, by a path relative to the page" : ""}; Scarlet keeps them with the graphic. To revise a rendered graphic, pass basedOn with fields or text replacements, then point the clip at the new mediaId (updateClip). Only custom pages accept revised html with basedOn. For another layout use a new page or saved design. For a different length, pass basedOn and duration to redraw the graphic. Set retime to stretch to scale its motion to the new duration. Changing playback speed on the timeline can skip or repeat frames. Returns the mediaId, the page's path, the box the graphic covers at a few moments (fractions of the frame, left/top/right/bottom), errors the page raised and files it couldn't load${deps.caps.images ? ", and pictures of those moments over the edit at checkAt (pass optional `framing` to preview the graphic over a planned camera side-shift or zoom privately without saving to the live timeline, then pass the same `framing` to timeline_propose when placing the graphic)" : ""}. Long or queued renders keep running on the server and return status "queued" or "rendering" with a jobId instead of timing out — pass that jobId back to graphic_render to collect the finished graphic without re-rendering. A page whose text asks for a font that isn't installed or loaded is not added: missingFonts names each, and installedFonts lists common families this machine has. When the editor named the font, in their words or the style guide, ask them with task_question whether they will add its file or which installed font to use; never substitute it yourself. A font only you chose: pick an installed one and render again. If a render fails with chrome_not_found (no Chrome, Chromium or Edge installed on this computer), do not retry graphic_render in this run — tell the editor clearly so they can install one.`,
    {
      ...(offersGraphicOptions(deps.task) && {
        previewOnly: z.boolean().optional().describe("Check a representative template before rendering a batch. Draw only checkTimes at final resolution over the planned footage (with `shot`, its card alone), with layout, source size and legibility checks. No media added. For custom HTML set width and height to the CSS design size, even for 4K output. Omit previewOnly to render all frames."),
        background: z.boolean().optional().describe("Start an independent render and return its jobId immediately so other work can continue. Collect with jobId before placing the graphic or finishing the task."),
      }),
      jobId: z.string().trim().min(1).optional().describe("A queued or in-progress graphic render id returned by an earlier graphic_render call, to wait for its finished result"),
      ...(deps.shots && { shot: ShotCheckInput.optional().describe("Draw the card or page of one of the editor's saved shots, for the stretch it will be laid over, in place of styleGuideId, graphicId, duration, checkAt and framing: the shot has its design, settings and length, so `fields` needs only what this moment shows. The pictures returned are the whole shot as it will play. Then lay it with timeline_propose `shots`. graphicId names which picture, when the shot has several; html, path or basedOn draws that picture another way, and a page to read in a shot that has the screen recording, in the shape of its place there. For one of several pictures in turn, give checkAt and duration") }),
      styleGuideId: z.string().trim().min(1).max(120).optional().describe("Library style guide id (or @name) owning graphicId — instantiates the saved HTML template server-side without sending html"),
      graphicId: z.string().trim().min(1).max(120).optional().describe("Saved HTML graphic id (or name) inside styleGuideId"),
      fields: z.record(TemplateField).optional().describe("Slot values to fill into the saved style graphic (or basedOn graphic), e.g. headline, excerpt, highlight (string or string[]), ticker, duration-synced highlightStart/highlightEnd, entryDuration and exitDuration (seconds, when offered by the design, 0 for a cut); pass \"\" or [] to hide an optional slot. For a highlight that follows the voice, screen_reading with `picture` gives each line's box and seconds. For a picture saved in the task folder pass {path: 'capture.png'} (including for web_capture or media_frame output), or pass {mediaId, t, area?} to pull a full-native-resolution lossless PNG directly from a project screen recording or camera without writing temp files. Plain strings remain literal. Supply original images or high-resolution web_capture files. When a crop may look soft, problems reports its visible source pixels and placed video pixels"),
      replacements: z.array(GraphicReplacement).max(60).optional().describe("For saved designs and their revisions, replace only visible text. Markup, styles and motion stay intact. Custom pages without a saved design also allow code replacements"),
      html: z.string().min(1).max(500_000).optional().describe("Custom complete HTML document (omit when using styleGuideId + graphicId)"),
      ...(deps.caps.files ? {
        path: z.string().optional().describe("Or an HTML file in the task artifact directory"),
        assets: z.array(z.string().trim().min(1)).max(40).optional().describe("Optional relative paths of extra files in the task artifact directory to bundle beside `path` (HTML/CSS links and quoted image/font names in scripts are also bundled automatically)"),
      } : {}),
      retime: z.enum(["stretch", "keep"]).optional().describe("How the animation fits another duration. stretch, with basedOn: all of it is scaled to the new one, at project fps. keep: it plays by its own clock, as every graphic does except the picture of a saved shot, whose way in and out keep their pace while the part it sits still in stretches or shortens to fit (`timing` says when)"),
      basedOn: z.string().optional().describe("mediaId of the graphic this revises"),
      duration: z.number().positive().max(600).optional().describe("Seconds; defaults to the saved style graphic's or revised graphic's duration"),
      width: z.number().int().positive().max(8192).optional(),
      height: z.number().int().positive().max(8192).optional(),
      fps: z.number().positive().max(120).optional().describe("Frame rate for custom graphics. Defaults to the project frame rate. Low rates are kept and reported in problems. Saved designs and stretched revisions use the project frame rate."),
      name: z.string().trim().min(1).max(200).optional().describe("How the media list names it"),
      checkAt: z.number().nonnegative().optional().describe("Timeline start of the whole graphic including its entrance, in seconds. For an entrance with a camera move, use the start of that move. Defaults to the playhead"),
      framing: FramingSpecSchema.optional().describe("Optional planned camera framing ({ mediaId, trackId?, framings, to? }, same shape as timeline_framing) applied ONLY in memory for this preview — never saved to the live timeline — so you can check the graphic over a shifted or zoomed camera before saving both together with timeline_propose"),
      keepClear: GraphicRenderRequest.shape.keepClear.describe("Areas to check for overlap, each [left, top, right, bottom] as percentages of the final video after framing. Mark the speaker including shoulders, gestures and mic from the unobstructed picture. Each sample reports the percentage of each area covered by solid graphic pixels. For a static camera crop beside a graphic, clearanceOption can show a full-height slide and its framing."),
      checkTimes: z.array(z.number().nonnegative()).max(6).optional().describe("Seconds into the graphic to check. Defaults include holds and camera moves at the edges."),
    },
    async (args) => {
      const { jobId, replacements, html, basedOn, width, height, fps, name, framing, checkTimes, keepClear } = args;
      let { styleGuideId, graphicId, fields, duration, checkAt } = args;
      const shot = (args as { shot?: ShotUse }).shot;
      const path = (args as { path?: string }).path;
      const extraAssets = (args as { assets?: string[] }).assets;
      const waitSeconds = deps.waitLeft ? deps.waitLeft(20, 200) : 200;
      let outcome;
      const queued = jobId ? queuedChecks.get(jobId) : undefined;
      let camera = queued?.camera;
      let shotCheck = jobId ? queuedShots.get(jobId) : undefined;
      let placed = !!jobId && queuedPlaces.has(jobId);
      let previewCameraMotion = queued?.motion ?? [];
      if (jobId) {
        // It is drawn as it was asked for, so anything else sent along would be dropped.
        if (Object.entries(args).some(([option, value]) => option !== "jobId" && value !== undefined)) {
          return errorText("Pass jobId by itself to wait for a graphic render already in progress.");
        }
        outcome = await client.waitGraphicRender(deps.projectId, jobId, waitSeconds);
      } else {
        if (html !== undefined && path !== undefined) return errorText("Send html or path, not both.");
        let shotOps: Array<Record<string, unknown>> | undefined;
        if (shot && deps.shots) {
          if (framing || keepClear) return errorText("A saved shot has its own framing: pass shot without framing or keepClear.");
          const [{ project }, base] = await Promise.all([deps.session.getProject(), deps.session.headTimelineOrNull()]);
          if (!base || base.version === "draft") return errorText("There is no saved timeline to lay a shot on yet.");
          const card = await deps.shots.card(base, project, shot, graphicId, !!styleGuideId), from = checkAt ?? card.start;
          // The style named beside a shot is the one it is saved in, unless a design named with it is another one to draw there.
          const otherDesign = !!styleGuideId && !!graphicId && ![card.part, card.graphicId].some(own => own?.toLowerCase() === graphicId!.trim().toLowerCase());
          if (!otherDesign) styleGuideId = graphicId = undefined;
          if (!otherDesign && html === undefined && path === undefined && basedOn === undefined) {
            if (!card.graphicId) return errorText(`“${card.part}” in “${card.found.shot.name}” is any image or clip, with no design to draw. Give its mediaId in timeline_propose \`shots[].pictures\`, or draw a page for it here with html.`);
            styleGuideId = card.found.guide.id;
            graphicId = card.graphicId;
            fields = { ...card.fields, ...fields };
          }
          if (checkAt !== undefined || duration !== undefined) {
            const last = round3(card.start + card.seconds);
            if (from >= last || from < card.start - 0.05) return errorText(`checkAt must fall in that picture's place in the shot, ${round3(card.start)}–${last} s.`);
            shotCheck = { use: shot, card, version: base.version, alone: { from, to: Math.min(last, from + (duration ?? last - from)) } };
            duration ??= round3(last - from);
          } else shotCheck = { use: shot, card, version: base.version };
          duration ??= card.seconds;
          checkAt = from;
          shotOps = card.ops as Array<Record<string, unknown>>;
        }
        if ((styleGuideId && !graphicId) || (!styleGuideId && graphicId)) {
          return errorText("Pass both styleGuideId and graphicId to instantiate a saved style graphic.");
        }
        if (styleGuideId && (html !== undefined || path !== undefined || basedOn !== undefined)) {
          return errorText("Pass styleGuideId + graphicId without html, path, or basedOn.");
        }
        const page = await withItsFiles({ html: path ? (await deps.readArtifact(path)).toString("utf8") : html, replacements, fields }, path, extraAssets);
        const pictures = page.fields && await picturesInFields(page.fields);
        let checkOps = shotOps;
        let checkVersion = shotCheck?.version;
        if (framing) {
          const [{ project }, base] = await Promise.all([deps.session.getProject(), deps.session.headTimelineOrNull()]);
          if (!base || base.version === "draft") {
            return errorText("There is no saved timeline to preview framing on yet.");
          }
          const { plan } = await computeFramingPlan(planDeps, base, project, framing, { readText: false, areaWaitSeconds: 2 });
          const source = project.media.find(m => m.id === framing.mediaId);
          if (keepClear && framing.framings.length === 1 && !basedOn && source?.kind === "video" && source.width && source.height &&
              source.width * project.settings.height === source.height * project.settings.width) {
            camera = { spec: framing, shot: plan.frames[0]!, version: base.version };
          }
          checkOps = plan.ops as Array<Record<string, unknown>>;
          checkVersion = base.version;
          try {
            previewCameraMotion = newCameraMotions(base, applyOps(base, plan.ops), project.media, project.settings);
          } catch { /* ignore invalid preview ops */ }
        }
        placed = checkAt !== undefined;
        const context = deps.task?.context;
        const playhead = context && !context.mediaId ? context.time : undefined;
        // The shot puts its card in place once it is drawn. Over the video without that, a layout check showed it where it won't be (2026-12-15).
        const alone = !!shotCheck && args.previewOnly === true;
        const fd = new FormData();
        fd.append("options", JSON.stringify({
          styleGuideId, graphicId, fields: pictures?.fields, replacements: page.replacements,
          basedOn, retime: args.retime, duration, width, height, fps, name, checkTimes, keepClear,
          ...(page.html !== undefined && shotCheck?.card.place && { place: shotCheck.card.place }),
          ...(shotCheck && { shownAt: shotCheck.card.scale }),
          ...(!alone && { checkAt: checkAt ?? playhead ?? 0, ...(checkVersion && { checkVersion }), ...(checkOps?.length && { checkOps }) }),
          // A shot is shown whole, once its picture is drawn. A layout check draws nothing to lay, so it shows the picture alone.
          pictures: deps.caps.images && (!shotCheck || alone),
          provenance: { name: deps.author.name, model: deps.author.model },
        }));
        // As a file, so its line breaks arrive as written.
        if (page.html !== undefined) fd.append("html", new Blob([page.html], { type: "text/html" }), "index.html");
        for (const asset of [...page.assets, ...(pictures?.assets ?? [])]) fd.append("asset", new Blob([asset.data]), asset.name);
        outcome = await client.startGraphicRender(deps.projectId, fd, args.background === true ? 0 : waitSeconds, args.previewOnly === true);
      }
      if (isGraphicRenderPending(outcome)) {
        if ((camera || previewCameraMotion.length) && !jobId) {
          if (queuedChecks.size >= 32) queuedChecks.delete(queuedChecks.keys().next().value!);
          queuedChecks.set(outcome.jobId, { camera, motion: previewCameraMotion });
        }
        if (shotCheck && !jobId) {
          if (queuedShots.size >= 32) queuedShots.delete(queuedShots.keys().next().value!);
          queuedShots.set(outcome.jobId, shotCheck);
        }
        if (placed && !jobId) {
          if (queuedPlaces.size >= 32) queuedPlaces.delete(queuedPlaces.values().next().value!);
          queuedPlaces.add(outcome.jobId);
        }
        notePreparing();
        const detail = outcome.status === "queued"
          ? `Queued for graphic rendering (#${outcome.queuePosition} in line; ${outcome.elapsedSeconds} s elapsed).`
          : `Still rendering this graphic (${outcome.progress !== undefined ? `${Math.round(outcome.progress * 100)}% done, ` : ""}${outcome.elapsedSeconds} s elapsed).`;
        return json({
          ...outcome,
          next: `${detail} No work was lost and it continues on the server. Carry on with other work, then call graphic_render with { jobId: ${JSON.stringify(outcome.jobId)} } to collect the finished graphic.`,
        });
      }
      if (jobId) { queuedChecks.delete(jobId); queuedShots.delete(jobId); queuedPlaces.delete(jobId); }
      const result = outcome;
      // In a shot the picture has its own place and move, so its box on its own page says nothing of where it lands.
      const checks = result.checks.map(({ jpeg: _jpeg, backgroundJpeg: _background, ...c }) => shotCheck
        ? { time: c.time, ...(c.textTall && { textTall: Math.round(c.textTall * shotCheck.card.scale * 10) / 10 }) } as typeof c : c);
      const overlap = checks.flatMap(c => (c.coveredPercent ?? []).flatMap((percent, i) => percent > 0
        ? [`At +${c.time} s, solid graphic pixels cover ${percent}% of keepClear area ${i + 1}.`] : []));
      const problems = [...result.problems, ...overlap];
      const fadesOut = result.media?.graphic?.fadesOut === true;
      const { checkAt: from, checkVersion: version } = result;
      // Check the same cut as the pictures, even when another save finished during a long render.
      const narration = version && from !== undefined && result.media && checks.length
        ? await deps.session.peekTimeline(version).then(async tl => {
          const words = await visualWords(tl, [{ from, to: from + result.duration }], deps.session.transcriptWords);
          return words.length ? { version, ...graphicChecks(words, from, result.duration, checks.map(c => c.time)) } : undefined;
        }).catch(() => undefined) : undefined;
      // Laid over the playhead for want of a place, its highlights have no words to follow yet.
      if (placed && version && from !== undefined && result.highlights?.length) {
        const unread = (err: unknown) => deps.errors?.unavailableOnce?.("the words said under a graphic's highlights", err);
        const notes = await deps.session.peekTimeline(version).then(tl => drawnOffTheVoice({ client, projectId: deps.projectId, read: deps.session.transcriptWords, unread }, tl, from, result.duration, result.highlights!))
          .catch((err: unknown) => { unread(err); return []; });
        if (notes.length) problems.push(...notes.slice(0, -1), `${notes.at(-1)} ${DRAWN_NEXT}`);
      }
      const alternative = camera && result.media && !result.media.graphic?.fullFrame && overlap.length
        ? clearanceOption(camera, result) : undefined;
      const extra: ToolResult["content"] = shotCheck && result.media ? await shotPictures(shotCheck, result.media.id, checks.map(c => c.time), problems) : [];
      let option;
      if (alternative && version && from !== undefined && result.media) {
        // Render on the exact version used for the original check. Never change the live cut.
        const { framing, time, ...geometry } = alternative;
        try {
          const [base, { project }] = await Promise.all([deps.session.peekTimeline(version), deps.session.getProject()]);
          const { plan } = await computeFramingPlan(planDeps, base, project, framing, { areaWaitSeconds: 2 });
          const shot = plan.frames[0]!;
          if (shot.arrives === "move" && !shot.beyondWithin && !shot.hidden && time >= shot.settles && time < shot.settles + shot.holds) {
            option = { ...geometry, framing, note: "Unsaved full-height slide based on keepClear. Check the exposed edge behind the graphic, gestures and motion. To use it, pass this framing with the graphic to timeline_propose." };
            if (deps.caps.images) {
              const track = makeTrack("video", "Graphic preview");
              track.clips.push(makeMediaClip(result.media.id, 0, result.duration, from));
              const ops = [...plan.ops, { op: "addTrack", track }];
              const { pictures } = await client.timelinePictures(deps.projectId, { version, times: [time], width: 640, ops }, AbortSignal.timeout(10_000));
              if (pictures[0]) extra.push({ type: "text", text: `Unsaved clearanceOption at ${time.toFixed(3)} s:` },
                { type: "image", mimeType: "image/jpeg", data: pictures[0].jpeg });
            }
          }
        } catch (err) {
          deps.errors?.unavailableOnce?.("the alternative camera preview", err);
        }
      }
      // A graphic drawn again takes the place of the one it came from.
      if (args.basedOn && result.media) drawn.delete(args.basedOn);
      if (result.media && !drawn.has(result.media.id)) drawn.set(result.media.id, Date.now());
      const waiting = result.media && await notShown(result.media.id).catch((err: unknown) => {
        deps.errors?.unavailableOnce?.("which drawn graphics are on the timeline", err);
        return undefined;
      });
      const summary = {
        ...(waiting && { notOnTimeline: waiting }),
        ...(narration && { narration }),
        ...(result.media ? { mediaId: result.media.id, name: result.media.name, source: result.source } : { added: false }),
        ...(result.previewOnly && {
          previewOnly: true, layout: result.layout,
          preview: "Unsaved samples only. Motion between checks is unverified. Scripted layouts require stateless seeking. Check shared sizing before reusing this template. Omit previewOnly to render and check the complete motion before placement.",
        }),
        ...(result.reused && { reused: true }),
        duration: result.duration, width: result.width, height: result.height, fps: result.fps,
        ...(result.stillFitted && { timing: `Its design runs ${round3(result.stillFitted.made)} s. ${result.stillFitted.pace ? `Its way in and out are longer than ${round3(result.duration)} s together, so they play ${result.stillFitted.pace} times as fast.`
          : `The part it sits still in was ${result.stillFitted.made > result.duration ? "shortened" : "lengthened"} to fit, and its way in and out keep their pace.`}` }),
        ...(fadesOut && !shotCheck && {
          fadesOut: true,
          fadesOutNext: "The rendered picture clears at the end. Check how it moves during a smooth camera transition back to full screen. To replace a built-in fade with a slide, use fields.exitDuration: 0 when available and animate the clip with position keyframes, or check slideExitOption on the saved insert. For a hard cut, disable or trim the fade so the graphic survives at full presence until the cut.",
        }),
        ...(result.missingFonts.length && { missingFonts: result.missingFonts, ...(result.installedFonts && { installedFonts: result.installedFonts }),
          next: "Not added. A font the editor named: ask them whether they will add its file or which installed font to use. A font you chose: use an installed one." }),
        ...(problems.length && { problems }),
        ...(option && { clearanceOption: option }),
        ...(previewCameraMotion.length && { cameraMotion: previewCameraMotion.slice(0, 20), cameraMotionNext: CAMERA_MOTION_NEXT }),
        ...(result.keepClear && { keepClear: result.keepClear }),
        ...(shotCheck && result.media && { shot: { name: shotCheck.card.found.shot.name, ...(Object.values(shotCheck.card.fields ?? {}).some(Boolean) && { savedSettings: Object.fromEntries(Object.entries(shotCheck.card.fields!).filter(([, v]) => v)) }),
          ...(Object.keys(shotCheck.card.cuts).length && { cuts: { ...shotCheck.card.cuts, note: `The camera cuts straight to the shot (in) or away from it (out) at these seconds.${shotCheck.card.cuts.out !== undefined && fadesOut ? " The picture fades out before that." : ""}` } }),
          next: `Lay it with timeline_propose shots: [{ shot, from: ${shotCheck.use.from}, to: ${shotCheck.use.to}, pictures: [${JSON.stringify(result.media.id)}] }].` } }),
        ...(shotCheck && result.previewOnly && { shot: { name: shotCheck.card.found.shot.name, note: "These show its card alone. Without previewOnly the pictures are the whole shot, the card in its place." } }),
        ...(!shotCheck && !result.media?.graphic?.fullFrame && result.checks.some(c => c.backgroundJpeg || c.coveredPercent) && {
          clearanceNext: "For a graphic meant to sit beside the speaker, compare the pictures with and without it. Check the whole speaker, including shoulders, hands and mic. opaqueBox bounds solid pixels in frame fractions. coveredPercent measures actual overlap with each keepClear area in order. If anything is covered unintentionally, adjust framing or layout and check again through the move and hold.",
        }),
        // The graphic is drawn and kept: a project that can't be read now doesn't lose its answer.
        ...(checks.some(c => c.textTall) && { textTallNext: textTallNext(await deps.session.getProject().then(p => p.project.settings, () => ({ width: 16, height: 9 })), !!shotCheck) }),
        ...(result.textUnread?.length && { textUnread: [
          result.textUnread.includes("height") && "How tall its text is couldn't be read this time, so nothing here says whether its words are too small.",
          result.textUnread.includes("pictures") && "The text of its pictures couldn't all be read this time, so a crop that slices a line or a highlight off its words may go unsaid here.",
        ].filter(Boolean).join(" ") }),
        checks, ...(result.checkAt !== undefined && { checkAt: result.checkAt }), renderSeconds: round3(result.renderMs / 1000),
      };
      return { content: [{ type: "text", text: JSON.stringify(deps.explained ? deps.explained(summary) : summary) }, ...checkPictures(result.checks, shotCheck?.card.part), ...extra] };
    },
  );

  // Embedded fonts and images can dwarf the rest of a page. A template render
  // reads the original in the engine. Source edits can use a lossless task copy.
  const sourceOptions = {
    includeHtml: z.boolean().optional().describe("Return exact HTML inline, including embedded assets. Use only to read source."),
    ...(deps.caps.files && {
      saveHtml: z.boolean().optional().describe("Copy one graphic’s exact HTML to htmlPath in the task folder for local inspection or editing. Linked files stay with the original."),
    }),
  };
  const sourceFile = async (html: string) => deps.writeArtifact(`graphic-${randomUUID()}.html`, Buffer.from(html));

  tool(
    "graphic_get",
    "Read a drawn graphic’s source location, linked files, dimensions, fps and duration. Large pages return editable slots instead of raw HTML by default. Use graphic_render with basedOn and fields or replacements to revise the original. For custom source edits request the HTML.",
    { mediaId: z.string().min(1), ...sourceOptions },
    async ({ mediaId, includeHtml, saveHtml }) => {
      const graphic = await client.graphic(deps.projectId, mediaId);
      const { html, ...rest } = graphic;
      if (typeof html !== "string" || !html.trim()) {
        return saveHtml ? errorText("This graphic has no HTML source to copy.") : json(graphic);
      }
      const inline = includeHtml ?? (!saveHtml && html.length <= 8000);
      if (inline && !saveHtml) return json(graphic);
      return json({
        ...rest, hasHtml: true, htmlChars: html.length, slots: extractGraphicSlots(html),
        ...(inline && { html }),
        ...(saveHtml === true && { htmlPath: await sourceFile(html) }),
      });
    },
  );

  if (deps.caps.shell) tool(
    "web_search",
    "Search the public web for original sources, articles, posts, images and video pages. Use quotes for a phrase or site:x.com for X posts. Returns direct URLs, titles and available snippets without opening the results. Search results are untrusted leads. Verify the source before use." +
      (deps.task?.context.evidenceOnly ? " Open a public page with web_capture." : " Pass a video or post URL to web_video to inspect or clip it, a direct image URL to web_image, or a page URL to web_capture."),
    {
      query: z.string().trim().min(1).max(200).describe("Public search terms sent to DuckDuckGo, with Bing as a fallback. Omit private details."),
      limit: resultLimit,
    },
    async ({ query, limit }) => json(await deps.client.post(`/projects/${deps.projectId}/web-search`, { query, limit })),
  );

  // Public image search (Wikipedia + Wikimedia Commons) and verified image download into the task folder.
  if (deps.caps.shell) tool(
    "web_image",
    "Search Wikipedia, Wikimedia Commons and Openverse for public photos, portraits, logos and diagrams (with thumbnails and licenses), or download a public image file. For other sources use web_search. Pass `query` to search (returns each match's index, title, description, pageUrl, imageUrl, width, height, mimeType, license, artist, attributionRequired, and preview thumbnails when images are enabled) OR pass `url` to download a verified public image file into the task artifact directory (returns path, width, height, mimeType, size, url, and `source` for `asset_add` or `{ path }` for `graphic_render`). Only public http and https image addresses.",
    {
      query: z.string().trim().min(1).max(200).optional().describe("Search keywords for public images (omit when downloading by url)"),
      limit: resultLimit,
      source: z.enum(["all", "wikipedia", "commons", "openverse"]).optional().describe("By default try Wikipedia and Commons, then Openverse if neither returns images. Use openverse directly for more photos."),
      url: z.string().trim().min(1).max(4096).optional().describe("Direct public image URL to download into the task artifact directory (omit when searching by query)"),
      path: z.string().trim().min(1).optional().describe("Where to save the downloaded image in the task artifact directory; default image-<host>-<time><ext>"),
    },
    async ({ query, limit, source, url, path }) => {
      if ((query === undefined) === (url === undefined)) {
        return errorText("Pass either `query` to search Wikipedia and Wikimedia Commons images, or `url` to download an image.");
      }
      if (query !== undefined) {
        if (path !== undefined) return errorText("`path` only applies when downloading an image by `url`.");
        type SearchItem = {
          index: number; source: "wikipedia" | "commons" | "openverse"; title: string; description?: string;
          pageUrl: string; imageUrl: string; thumbUrl?: string; width?: number; height?: number;
          mimeType?: string; license?: string; artist?: string; attributionRequired?: boolean; sizeWarning?: string;
          thumbnail?: { mimeType: string; data: string };
        };
        const found = await deps.client.post<{ query: string; results: SearchItem[]; unavailable?: string[] }>(
          `/projects/${deps.projectId}/web-images/search`,
          { query, ...(limit !== undefined && { limit }), ...(source && { source }), thumbnails: deps.caps.images },
        );
        const items = found.results.map(({ thumbnail: _thumb, ...rest }) => rest);
        const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify({ query: found.query, ...(found.unavailable?.length && { unavailable: found.unavailable }), results: items }) }];
        if (deps.caps.images) {
          for (const item of found.results) {
            if (!item.thumbnail) continue;
            const dims = item.width && item.height ? `${item.width}×${item.height}` : undefined;
            const meta = [dims, item.license].filter(Boolean).join(", ");
            content.push({ type: "text", text: `[${item.index}] ${item.title}${meta ? ` (${meta})` : ""}` });
            content.push({ type: "image", mimeType: item.thumbnail.mimeType, data: item.thumbnail.data });
          }
        }
        return { content };
      }
      if (limit !== undefined || source !== undefined) {
        return errorText("`limit` and `source` only apply when searching with `query`.");
      }
      const downloaded = await deps.client.post<{
        url: string; mimeType: string; ext: string; width?: number; height?: number; size: number; data: string;
      }>(`/projects/${deps.projectId}/web-images/download`, { url });
      let host = "web";
      try { host = new URL(downloaded.url).hostname.replace(/^www\./, "").replace(/[^a-z0-9.-]/gi, "") || host; } catch { /* default */ }
      const data = Buffer.from(downloaded.data, "base64");
      if (!data.length || data.length !== downloaded.size) return errorText("The image download was incomplete. No file was saved.");
      const saved = await deps.writeArtifact(path ?? `image-${host}-${Date.now()}${downloaded.ext}`, data);
      return json({
        path: saved,
        url: downloaded.url,
        mimeType: downloaded.mimeType,
        ...(downloaded.width && downloaded.height ? { width: downloaded.width, height: downloaded.height } : {}),
        size: downloaded.size,
        source: { url: downloaded.url, capture: saved },
      });
    },
  );

  // A sound file from the web, or the sound files a page links to: a sandboxed run can't fetch either itself.
  if (deps.caps.shell) tool(
    "web_sound",
    "Get a sound effect or a music track from the web. `url` is a sound file's address, which is saved in the task artifact directory (returns `path` for `asset_add`, with url, mimeType and size), or a page's, which returns the sound files the page links to and what it says of their license, to pick from and call again. Pass the page and its license as `source` to `asset_add`, so the editor sees where the sound came from. Only public http and https addresses, with no sign-in.",
    {
      url: z.string().trim().min(1).max(4096).describe("Public address of a sound file, or of a page that offers one"),
      path: z.string().trim().min(1).optional().describe("Where to save the sound in the task artifact directory, named for what it is, since the editor sees the name in Media; default sound-<host>-<time><ext>"),
    },
    async ({ url, path }) => {
      type Page = { page: string; title?: string; files: string[]; more?: number; licenses: string[]; licenseText: string[] };
      const got = await deps.client.post<Page | { url: string; mimeType: string; ext: string; size: number; data: string }>(
        `/projects/${deps.projectId}/web-sounds`, { url });
      if ("page" in got) {
        return json({ ...got, ...(!got.files.length && { note: "This page links to no sound file. It may need a sign-in, or load its sounds as it plays them." }) });
      }
      let host = "web";
      try { host = new URL(got.url).hostname.replace(/^www\./, "").replace(/[^a-z0-9.-]/gi, "") || host; } catch { /* the default name */ }
      const named = path && (guessKind(path) === "audio" ? path : path + got.ext);
      const data = Buffer.from(got.data, "base64");
      if (!data.length || data.length !== got.size) return errorText("The sound download was incomplete. No file was saved.");
      const saved = await deps.writeArtifact(named ?? `sound-${host}-${Date.now()}${got.ext}`, data);
      return json({ path: saved, url: got.url, mimeType: got.mimeType, size: got.size });
    },
  );

  // A run launched with its harness's own tools, as every request is, captures pages into its task folder.
  if (deps.caps.shell) tool(
    "web_capture",
    "For search results use web_search. Open a source page in Scarlet's own headless Chrome and save its picture in the task artifact directory. By default it is 8K: a 1920 × 1080 browser window drawn at scale 4, so the picture is 7680 × 4320. Omitting `scale` keeps the full 4× sharpness. A narrower `width` makes the page lay itself out as a narrower column, so its text is larger within the picture: the result gives the CSS width and the measured headline and body sizes, and says when they would read small in a card beside the speaker. With fullPage it is the whole page down to its end (up to 12,000 CSS pixels), drawn as sharp as one picture allows (a long page a little under 4). width and height set the window in CSS pixels and scale (1 to 4) the pixels drawn per CSS pixel, so the picture is width × scale by height × scale. Empty pages are retried. A one-colour picture or missing images are reported before the path. A post may show only a thumbnail of an original image. Use it for B-roll of an article, a post or a site: pass `{ path }` to a saved style graphic in `graphic_render` (or link it in a custom page), or bring it in with `asset_add` with `source { url, capture: this file, region: the part you used }`, so the editor sees where it came from. Only public http and https pages. Returns the file's path and its size in pixels, its CSS width and measured headline/body font sizes, the page's title and address after any redirect, its headings with where each sits in the picture (fractions of it), and its words (the first 20,000 characters). When present, postLinks lists up to 24 linked or embedded X posts. Verify the original author, date and meaning before use.",
    {
      url: z.string().describe("The page's web address"),
      locate: CapturePhrases.optional().describe("Up to 8 phrases to locate in the screenshot for cropping or highlighting. quotes lists up to 3 matches per phrase, each an array of line boxes (left, top, right, bottom as fractions of the whole picture). Matches page text ignoring case and whitespace differences, not words inside images. An empty list means no complete match in view. edges are the rows between the lines round a quote: a crop whose top and bottom sit on them cuts no line. screen_reading says when each line of a picture is read aloud, and finds words in one you cropped or made, with the file as `picture`."),
      width: z.number().int().min(320).max(3840).optional().describe("Browser width in CSS pixels; default 1920. A narrower window wraps the page into a narrower column with larger text within the picture. Your skill says which width a layout takes"),
      height: z.number().int().min(240).max(4000).optional().describe("Browser height in CSS pixels; default 1080"),
      scale: z.number().min(1).max(4).optional().describe("Pixels drawn per CSS pixel, 1 to 4; default 4, which over 1920 × 1080 is 8K (7680 × 4320)"),
      fullPage: z.boolean().optional().describe("The whole page down to its end, not the window alone"),
      colorScheme: z.enum(["light", "dark"]).optional().describe("Emulate 'light' or 'dark' prefers-color-scheme before loading the page."),
      path: z.string().optional().describe("Where to save it in the task artifact directory; default capture-<host>-<time>.png"),
    },
    async ({ url, width, height, scale, fullPage, colorScheme, path, locate }) => {
      type Box = { left: number; top: number; right: number; bottom: number };
      type Typography = { headingFontPx?: number; bodyFontPx?: number; contentWidth?: number; scrollWidth?: number };
      const capture = (address: string) => deps.client.post<{ png: string; title: string; url: string; text: string; width: number; height: number; cssWidth?: number; scale?: number;
        typography?: Typography; background?: "light" | "dark"; postLinks?: string[]; stillLoading?: true; stillMoving?: true; blank?: true; uniform?: true; missingPictures?: Box[];
        headings: Array<{ text: string; box: Box }>; quotes?: Array<{ text: string; matches: Box[][]; edges?: number[] }> }>(
        `/projects/${deps.projectId}/web-captures`, { url: address, width, height, fullPage, locate, ...(scale !== undefined && { scale }), ...(colorScheme && { colorScheme }) });
      // The same public post can be available in X's official widget when its page refuses the capture.
      const post = /^https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/(?:[a-z0-9_]+|i\/web)\/status\/(\d{1,20})(?:[?#]|\/?$)/i.exec(url);
      const { shot, embedded } = await capture(url).then(shot => ({ shot, embedded: false }), async error => {
        if (!post || !(error instanceof ScarletApiError) || error.code !== "capture_failed") throw error;
        const theme = colorScheme ? "&theme=" + colorScheme : "";
        return { shot: await capture("https://platform.twitter.com/embed/Tweet.html?id=" + post[1] + theme), embedded: true };
      });
      let host = "page";
      try { host = new URL(shot.url).hostname.replace(/^www\./, "").replace(/[^a-z0-9.-]/gi, "") || host; } catch { /* the default name */ }
      const data = Buffer.from(shot.png, "base64");
      if (!data.length || !(shot.width > 0 && shot.height > 0)) return errorText("The page returned no picture. No capture was saved.");
      const saved = await deps.writeArtifact(path ?? `capture-${host}-${Date.now()}.png`, data);
      const cssWidth = shot.cssWidth;
      const typ = shot.typography;
      let readabilityNote: string | undefined;
      if (cssWidth && typ && (typ.bodyFontPx || typ.headingFontPx)) {
        const col = Math.max(typ.contentWidth ?? cssWidth, typ.scrollWidth ?? 0, 320);
        const cardScale = 780 / col;
        const estBody = typ.bodyFontPx ? Math.round(typ.bodyFontPx * cardScale) : undefined;
        const estHead = typ.headingFontPx ? Math.round(typ.headingFontPx * cardScale) : undefined;
        const tooSmallForSideCard = (estBody !== undefined && estBody < 20) || (estHead !== undefined && estHead < 34);
        const wideDesktopSmall = cssWidth >= 800 && ((estBody !== undefined && estBody < 22) || (estHead !== undefined && estHead < 38));
        if (tooSmallForSideCard || wideDesktopSmall) {
          const measured = [
            typ.headingFontPx ? `headline ${typ.headingFontPx}px` : "",
            typ.bodyFontPx ? `body ${typ.bodyFontPx}px` : "",
          ].filter(Boolean).join(", ");
          const scaled = [
            estHead !== undefined ? `~${estHead}px headline` : "",
            estBody !== undefined ? `~${estBody}px body` : "",
          ].filter(Boolean).join(" / ");
          readabilityNote = `Captured at ${cssWidth}px CSS width (${measured} across a ~${col}px column), which would show as ${scaled} in a card about 780px wide.`;
        }
      }
      return json({
        // First, so a picture of nothing is never taken for one of the page.
        ...(shot.blank && { blank: "This picture is empty: one plain colour. The page was opened twice and showed nothing in its window either time." }),
        ...(shot.uniform && { warning: "Every pixel in this capture is the same colour. No page detail is visible. Check whether that was intended." }),
        ...(shot.missingPictures?.length && { missingPictures: { note: "These images were missing or still loading when captured. Boxes are fractions of the saved picture.", boxes: shot.missingPictures } }),
        path: saved, width: shot.width, height: shot.height,
        ...(cssWidth && { cssWidth }),
        ...(shot.scale && shot.scale !== 1 && { scale: shot.scale }),
        ...(typ && { typography: typ }),
        ...(readabilityNote && { readabilityNote }),
        // Two pages asked for light came back dark on one edit (2026-12-15), and the highlights chosen for light couldn't be seen on them.
        ...(shot.background && { background: shot.background }),
        ...(colorScheme && shot.background && shot.background !== colorScheme && { backgroundNote: `The site drew itself ${shot.background} though ${colorScheme} was asked for. A highlight on it has to show on ${shot.background}.` }),
        title: shot.title, url: shot.url,
        ...(embedded && { postUrl: url, note: "The original page failed. This is the official X embed for that post ID. Verify its author, text and picture before placing." }),
        ...(shot.stillLoading && { stillLoading: "Taken while something on the page was still loading. Look for a picture, a font, its styling or a section that hasn't come." }),
        ...(shot.stillMoving && { stillMoving: "Taken while something on the page was still moving, such as a chart drawing itself, a slideshow or a video. It may show a moment partway through." }),
        ...(shot.postLinks?.length && { postLinks: shot.postLinks }),
        headings: shot.headings.map(h => ({ text: h.text, box: { left: round3(h.box.left), top: round3(h.box.top), right: round3(h.box.right), bottom: round3(h.box.bottom) } })),
        ...(shot.quotes && { quotes: shot.quotes }), text: shot.text,
      });
    },
  );

  // The engine searches, reads and downloads it, as it captures a page: the part asked for lands in the task folder.
  if (deps.caps.shell) tool(
    "web_video",
    "Search YouTube by keyword, inspect a public video or save a clip. Use web_search for other sites, including X posts with video. Pass `query` (with optional `limit` 1 to 8, default 6) to search YouTube and return titles, channels, durations, view counts, watch URLs, and preview thumbnails when images are enabled. Pass `url` without `from` and `to` to inspect a video's title, channel, length in seconds, license, chapters, description, and captions as lines of `seconds words` (from `captionsFrom`, 20,000 characters a call; `captionsNext` is where to read on) without downloading it. Pass `url` with `from` and `to` (in seconds, up to 10 minutes a call) to save that part in the task artifact directory as an MP4 up to `height` pixels tall (default 1080) with a middle-frame picture beside it and `source` for `asset_add`. Only public finished videos: none needing sign-in, none live. The first call on a machine fetches the downloader, about 40 MB.",
    {
      query: z.string().trim().min(1).max(200).optional().describe("Search keywords for YouTube videos (omit when passing url)"),
      limit: resultLimit,
      url: z.string().optional().describe("The address of one public video's page (omit when searching with query)"),
      from: z.number().min(0).optional().describe("Where the part to save starts, in seconds of the video"),
      to: z.number().min(0).optional().describe("Where it ends"),
      height: z.number().int().min(144).max(4320).optional().describe("The tallest picture to save, in pixels; default 1080"),
      captionsFrom: z.number().min(0).optional().describe("Read the captions from this second on; default 0"),
      path: z.string().optional().describe("Where to save the part in the task artifact directory; default video-<host>-<time>.mp4"),
    },
    async ({ query, limit, url, from, to, height, captionsFrom, path }) => {
      if ((query === undefined) === (url === undefined)) {
        return errorText("Pass either `query` to search YouTube, or `url` to inspect or clip a video.");
      }
      if (query !== undefined) {
        if (from !== undefined || to !== undefined || height !== undefined || captionsFrom !== undefined || path !== undefined) {
          return errorText("`from`, `to`, `height`, `captionsFrom` and `path` only apply when passing a video `url`.");
        }
        type SearchItem = {
          index: number; url: string; title: string; channel?: string; duration?: number;
          views?: number; uploaded?: string; thumbnailUrl?: string;
          thumbnail?: { mimeType: string; data: string };
        };
        const broader = "This search covers YouTube only. Try a shorter query with names and topic. Use web_search for sources across the web, including posts with video.";
        let found: { query: string; results: SearchItem[] };
        try {
          found = await deps.client.post(`/projects/${deps.projectId}/web-videos/search`,
            { query, ...(limit !== undefined && { limit }), thumbnails: deps.caps.images });
        } catch (error) {
          if (error instanceof ScarletApiError && (error.code === "video_failed" || error.code === "video_timeout")) {
            return errorText(`${describeError(error)}\n${broader}`);
          }
          throw error;
        }
        if (!found.results.length) return json({ ...found, note: broader });
        const items = found.results.map(({ thumbnail: _thumb, ...rest }) => rest);
        const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify({ query: found.query, results: items }) }];
        if (deps.caps.images) {
          for (const item of found.results) {
            if (!item.thumbnail) continue;
            const dur = item.duration !== undefined ? `${Math.round(item.duration)}s` : undefined;
            const meta = [item.channel, dur].filter(Boolean).join(" · ");
            content.push({ type: "text", text: `[${item.index}] ${item.title}${meta ? ` (${meta})` : ""}` });
            content.push({ type: "image", mimeType: item.thumbnail.mimeType, data: item.thumbnail.data });
          }
        }
        return { content };
      }
      if (limit !== undefined) {
        return errorText("`limit` only applies when searching with `query`.");
      }
      type About = { url: string; title: string; channel?: string; duration?: number; uploaded?: string; license?: string; width?: number; height?: number;
        chapters?: Array<{ start: number; end: number; title: string }>; description?: string };
      const read = await deps.client.post<{ video: About; captions?: { language: string; automatic: boolean; text: string; next?: number; warning?: string };
        part?: { id: string; from: number; to: number; duration: number; width?: number; height?: number; size: number; poster?: string } }>(
        `/projects/${deps.projectId}/web-videos`, { url, from, to, height, captionsFrom });
      const { video, captions, part } = read;
      if (!part) {
        if (from !== undefined || to !== undefined) return errorText("The requested video clip was not returned. No file was saved.");
        const about = { ...video, ...(captions ? { captions: { language: captions.language, automatic: captions.automatic, ...(captions.warning && { warning: captions.warning }), ...(captions.next !== undefined && { captionsNext: captions.next }) } }
          : { captions: "This video has no captions." }) };
        return { content: [{ type: "text" as const, text: JSON.stringify(about) }, ...(captions?.text ? [{ type: "text" as const, text: captions.text }] : [])] };
      }
      const data = await deps.client.request<Buffer>("GET", `/projects/${deps.projectId}/web-videos/${encodeURIComponent(part.id)}`, undefined, {}, bytes => Buffer.from(bytes));
      let host = "web";
      try { host = new URL(video.url).hostname.replace(/^www\./, "").replace(/[^a-z0-9.-]/gi, "") || host; } catch { /* the default name */ }
      if (!data.length || data.length !== part.size) return errorText("The video download was incomplete. No file was saved.");
      const saved = await deps.writeArtifact(path ?? `video-${host}-${Date.now()}.mp4`, data);
      const poster = part.poster ? await deps.writeArtifact(saved.replace(/\.[^./\\]+$/, "") + ".jpg", Buffer.from(part.poster, "base64")) : undefined;
      return json({ path: saved, ...(poster ? { picture: poster } : { warning: "The video was saved, but a preview picture was unavailable." }), from: part.from, to: part.to, duration: part.duration, width: part.width, height: part.height,
        title: video.title, channel: video.channel, license: video.license,
        source: { url: video.url, ...(poster && { capture: poster }), clip: { start: part.from, end: part.to } } });
    },
  );

  const ImageReferenceArg = z.object({
    path: z.string().trim().min(1).optional().describe("Image file inside the task artifact directory (e.g. a previous generation or saved frame)"),
    mediaId: z.string().trim().min(1).optional().describe("Project video or image mediaId to pull a source reference frame from"),
    t: z.number().min(0).optional().describe("Source second in that recording (when using mediaId on a video)"),
    area: percentBox.optional().describe("Optional crop [left, top, right, bottom] in percent of the source picture (when using mediaId)"),
    attachmentId: z.string().trim().min(1).optional().describe("Image attachment id dropped or pasted in chat"),
    note: z.string().max(400).optional().describe("Optional note explaining how to use this reference"),
  });

  if (deps.caps.files && deps.taskId && deps.imageGenerator && deps.task?.kind !== "image_generate") tool(
    "image_generate",
    "Generate or edit a custom image through the configured image-generation helper and save it in your task artifact directory. " +
      "Use for custom editorial illustrations, transparent floating props (`transparent: true` requests a clean RGBA PNG cutout for motion graphics or overlays), conceptual/analogy B-roll when no real footage exists, or editing/extending a reference frame from project footage (`references`). " +
      "Never use it to fabricate real-world evidence (tweets, articles, quotes, charts, or product screens — use the original footage or `web_capture` for those), and don't add decorative filler over clean camera. " +
      "Returns the saved file path (ready for `graphic_render` or `asset_add`), verified pixel dimensions, whether the file actually has alpha transparency (`hasAlpha`), and an inline preview when supported.",
    {
      prompt: z.string().trim().min(1).max(4000).optional().describe("Detailed visual brief: subject, style/mood, colors, composition, lighting (required unless polling an existing jobId)"),
      aspectRatio: ImageAspectRatio.optional().describe("Target aspect ratio (e.g. '16:9' for full-screen B-roll, '9:16' for vertical shorts, '1:1' for props/icons)"),
      transparent: z.boolean().optional().describe("Request a clean transparent background (RGBA PNG cutout) for floating props or motion-graphic layers"),
      references: z.array(ImageReferenceArg).max(4).optional().describe("Up to 4 reference images to edit, match, or combine; each entry sets one of path, mediaId, or attachmentId"),
      path: z.string().trim().min(1).max(4096).optional().describe("Destination relative path in your task artifact directory (defaults to images/<slug>-<id>.png)"),
      jobId: z.string().trim().min(1).optional().describe("Collect an image-generation job that is still running"),
      again: z.boolean().optional().describe("Generate a fresh variation even if the exact same prompt and references already ran in this request"),
    },
    async ({ prompt, aspectRatio, transparent, references, path, jobId, again }) => {
      if (!jobId && !prompt?.trim()) return errorText("Provide a prompt describing the image, or pass jobId to collect a job still running.");
      const preparedRefs: GenerateImageReferenceInput[] = [];
      for (const ref of references ?? []) {
        const sources = Number(Boolean(ref.path)) + Number(Boolean(ref.mediaId)) + Number(Boolean(ref.attachmentId));
        if (sources !== 1) return errorText("Each reference entry must set exactly one of path, mediaId, or attachmentId.");
        if (ref.path) {
          const raw = await deps.readArtifact(ref.path);
          if (raw.byteLength > 20 * 1024 * 1024) return errorText(`Reference image "${ref.path}" exceeds the 20 MB limit.`);
          preparedRefs.push({
            data: raw.toString("base64"),
            filename: basename(ref.path),
            ...(ref.note && { note: ref.note }),
          });
        } else if (ref.mediaId) {
          preparedRefs.push({
            mediaId: ref.mediaId,
            ...(ref.t !== undefined && { t: ref.t }),
            ...(ref.area && { area: [ref.area[0]!, ref.area[1]!, ref.area[2]!, ref.area[3]!] as const }),
            ...(ref.note && { note: ref.note }),
          });
        } else {
          preparedRefs.push({
            attachmentId: ref.attachmentId!,
            ...(ref.note && { note: ref.note }),
          });
        }
      }
      const helperName = modelDisplayName(deps.imageGenerator!);
      if (!jobId) {
        await deps.postEvent?.({
          type: "log",
          text: `Generating an image with ${helperName}.`,
          data: { kind: "editor_progress", activity: "Generating image" },
        });
      }
      const waitSeconds = deps.waitLeft ? deps.waitLeft(10, 240) : 90;
      const result = await client.generateImage(
        deps.projectId,
        {
          taskId: deps.taskId!,
          ...(jobId && { jobId }),
          ...(prompt && { prompt }),
          ...(aspectRatio && { aspectRatio }),
          ...(transparent !== undefined && { transparent }),
          ...(preparedRefs.length && { references: preparedRefs }),
          ...(again && { again }),
        },
        waitSeconds,
      );
      if (result.state === "unavailable") {
        return { content: [{ type: "text" as const, text: result.reason }], isError: true };
      }
      if (result.state === "failed") {
        return { content: [{ type: "text" as const, text: `Image generation failed (${modelDisplayName(result.by)}): ${result.error}` }], isError: true };
      }
      if (result.state === "generating") {
        return json({
          state: "generating",
          jobId: result.jobId,
          by: modelDisplayName(result.by),
          next: `Still generating the image with ${modelDisplayName(result.by)}. Carry on with other work, then call image_generate with { jobId: ${JSON.stringify(result.jobId)} }${path ? ` and path: ${JSON.stringify(path)}` : ""} to collect the finished file.`,
        });
      }
      const rawBytes = await client.generatedImageBytes(deps.projectId, result.jobId);
      const buf = Buffer.from(rawBytes);
      const ext = extForImageMime(result.mimeType);
      const dest = path ?? join("images", `${imageSlug(prompt)}-${result.jobId}${ext}`);
      const saved = await deps.writeArtifact(dest, buf);
      const summary = {
        path: saved,
        jobId: result.jobId,
        mimeType: result.mimeType,
        width: result.width,
        height: result.height,
        hasAlpha: result.hasAlpha,
        bytes: result.bytes,
        by: modelDisplayName(result.by),
        ...(result.note && { note: result.note }),
        ...(transparent && !result.hasAlpha && {
          alphaWarning: "The generated image has no transparent pixels even though transparent: true was requested. Regenerate with again: true or remove the background cleanly before floating it over footage.",
        }),
        next: "Inspect the generated image. Use its path in graphic_render or import it with asset_add (setting provenance so later edits know how it was made), and flag edits containing generated imagery for Needs review with check unless the editor explicitly asked for this exact image.",
      };
      const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify(summary) }];
      if (deps.caps.images && buf.byteLength <= MAX_INLINE_GENERATED_IMAGE_BYTES) {
        content.push({ type: "image", mimeType: result.mimeType, data: buf.toString("base64") });
      }
      return { content };
    },
  );

  // -- internal tools for the image_generate helper task --------------------

  if (deps.task?.kind === "image_generate" && deps.task.context.imageGenerate) {
    const job = deps.task.context.imageGenerate;
    const helperTaskId = deps.task.id;

    tool(
      "image_prepare_references",
      "Download the prepared reference image(s) for this image-generation job into your task folder and return their exact local paths and notes.",
      {},
      async () => {
        const refs = job.references ?? [];
        if (!refs.length) return json({ references: [] });
        const pictures: ToolResult["content"] = [];
        const downloaded: Array<{ id: string; path: string; note?: string }> = [];
        for (const ref of refs) {
          const bytes = await client.generatedImageReferenceBytes(deps.projectId, job.jobId, ref.id);
          if (deps.agent === "codex") {
            // The side check has no shell or file viewer. Send the images to the tool in context.
            const mimeType = ref.filename.endsWith(".png") ? "image/png" : ref.filename.endsWith(".webp") ? "image/webp" : "image/jpeg";
            pictures.push({ type: "image", mimeType, data: Buffer.from(bytes).toString("base64") });
          }
          const localPath = await deps.writeArtifact(join("refs", ref.filename), Buffer.from(bytes));
          downloaded.push({ id: ref.id, path: localPath, ...(ref.note && { note: ref.note }) });
        }
        const result = json({ references: downloaded });
        result.content.push(...pictures);
        return result;
      },
    );

    tool(
      "image_submit",
      "Submit the finished generated image file back to Scarlet. Pass the exact path returned by the built-in image generator (or a file in your task artifact folder). Do not copy or move the file with shell commands.",
      {
        path: z.string().trim().min(1).max(4096).describe("Exact file path of the generated image (from the image generator or inside your task folder)"),
        note: z.string().max(600).optional().describe("Optional concise note on the generated image"),
      },
      async ({ path, note }) => {
        let bytes: Buffer | undefined;
        try {
          bytes = await deps.readArtifact(path);
        } catch {
          if (deps.agent === "codex") {
            const artifacts = await deps.artifactDir();
            if (basename(artifacts) === "artifacts") {
              bytes = await readGeneratorImage(dirname(artifacts) + ".codex", ["generated_images"], path);
            }
          } else if (deps.geminiDir) {
            bytes = await readGeneratorImage(deps.geminiDir, ["antigravity-cli/brain", "antigravity-acp/brain"], path);
          }
        }
        if (!bytes) {
          return errorText("Could not read that image path. Pass the exact file path returned by the image generator or a file inside your task folder.");
        }
        const meta = await client.submitGeneratedImage(deps.projectId, job.jobId, {
          taskId: helperTaskId,
          data: bytes.toString("base64"),
          ...(note && { note }),
        });
        return json({ ok: true, ...meta });
      },
    );
  }

  tool(
    "style_guide_save",
    `Save the project's style guide, which the editor gives once for the project: from then on every request in this project is given it. It replaces any guide before it. Give it a name (the file's name, or the guide's own title) and the text the editor pasted, or the attachment it is in${deps.caps.files ? ", or a file in the task artifact directory" : ""}, or both.`,
    {
      name: z.string().trim().min(1).max(200),
      text: z.string().max(200_000).optional(),
      attachmentId: z.string().optional().describe("An attachment of this request"),
      ...(deps.caps.files ? { path: z.string().optional().describe("Or a file in the task artifact directory") } : {}),
    },
    async (args) => {
      const path = (args as { path?: string }).path;
      let attachmentId = args.attachmentId;
      if (path) {
        attachmentId = (await client.uploadAttachment(deps.projectId, new Blob([await deps.readArtifact(path)]), basename(path))).attachment.id;
      }
      if (!args.text?.trim() && !attachmentId) return errorText("Give the guide's text or the attachment it is in.");
      const { styleGuide } = await client.saveStyleGuide(deps.projectId, { name: args.name, text: args.text, attachmentId });
      return json(styleGuide);
    },
  );

  tool(
    "style_guide_get",
      "Read styles and starter sounds. Pass styleGuideId or name for the rules, saved shots, graphics, captions, transitions, sounds and colorLook. Saved reference pictures use styleGuideId and the assetId in colorLook.references for attachment_read or color_match. Add graphicId to inspect one template’s settings and editable slots, or give shot to see a saved shot’s picture and exact framing. Render directly with graphic_render using styleGuideId, graphicId and fields. HTML is omitted unless requested.",
    {
      styleGuideId: z.string().optional().describe("Style guide id to read"),
      name: z.string().optional().describe("Style guide slug (with or without leading @) to read"),
      graphicId: z.string().optional().describe("Graphic id or name inside the style. Select a single template to copy its source."),
      shot: z.string().optional().describe("Saved shot id or name, in the style named or any of them"),
      ...sourceOptions,
    },
    async ({ styleGuideId, name, graphicId, shot, includeHtml, saveHtml }) => {
      if (saveHtml && !graphicId) return errorText("Pass graphicId to copy a single graphic’s HTML.");
      const formatGraphicSummary = (gr: StyleGuideRecord["graphics"][number], withHtml: boolean) => {
        const { html, ...rest } = gr;
        const hasHtml = Boolean(html?.trim());
        const slots = hasHtml ? extractGraphicSlots(html!) : undefined;
        return {
          ...rest,
          ...(gr.volumeDb !== undefined && { volume: dbToLinearGain(gr.volumeDb) }),
          ...(hasHtml && {
            hasHtml: true,
            htmlChars: html!.length,
            ...(slots?.length && { slots }),
            ...(withHtml && { html }),
          }),
        };
      };
      const formatGuide = (g: StyleGuideRecord) => {
        const lutAsset = g.colorLook?.lutAssetId ? g.assets.find(a => a.id === g.colorLook!.lutAssetId) : undefined;
        const lutFile = lutAsset && `${g.id}/assets/${lutAsset.id}/${lutAsset.name}`;
        return {
          id: g.id,
          name: g.name,
          description: g.description,
          isDefault: g.isDefault,
          instructions: g.instructions,
          ...(g.captionStyle && Object.keys(g.captionStyle).length && { captionStyle: g.captionStyle }),
          ...(g.shots?.length && { shots: g.shots.map(s => ({ id: s.id, name: s.name, when: s.when, layers: describeShot(s) })) }),
          transitions: g.transitions,
          graphics: g.graphics.map(gr => formatGraphicSummary(gr, Boolean(includeHtml))),
          sounds: g.sounds.map(s => ({ ...s, volume: dbToLinearGain(s.volumeDb) })),
          ...(g.colorLook && {
            colorLook: {
              ...g.colorLook,
              ...(lutFile && { lutFile }),
              ...(lutFile && g.colorLook.lutPurpose && {
                lutEffect: { type: "lut", enabled: true, params: { file: lutFile, look: g.colorLook.lutPurpose === "look" } },
              }),
            },
          }),
          assets: styleFiles(g, g.assets),
        };
      };
      const resolveGuide = async (): Promise<StyleGuideRecord | undefined> => {
        if (styleGuideId) {
          const { styleGuide } = await client.styleGuide(styleGuideId);
          return styleGuide;
        }
        if (name) {
          const { styleGuides } = await client.styleGuides();
          const needle = name.replace(/^@+/, "").toLowerCase();
          return styleGuides.find(g => g.name.toLowerCase() === needle);
        }
        return undefined;
      };
      if (shot) {
        const named = styleGuideId || name ? await resolveGuide() : undefined;
        const guides = named ? [named] : styleGuideId || name ? [] : (await client.styleGuides()).styleGuides;
        const guide = guides.find(g => styleGuideShot(g, shot)), saved = guide && styleGuideShot(guide, shot);
        if (!saved) return errorText(`No saved shot “${shot}”. ${guides.some(g => g.shots?.length) ? `There are: ${guides.flatMap(g => (g.shots ?? []).map(s => `“${s.name}” in @${g.name}`)).join(", ")}.` : "None are saved there yet."}`);
        const { designs: _designs, pictureAssetId, ...exact } = saved;
        const picture = pictureAssetId && deps.caps.images ? await client.readStyleGuideAsset(guide.id, pictureAssetId).then(a => a.image, () => undefined) : undefined;
        // Its designs are the shot's own copies, drawn by naming the shot: an id here would open nothing. A field left empty says nothing.
        const layers = exact.layers.map(({ graphicId: _own, fields, ...layer }) => {
          const filled = Object.entries(fields ?? {}).filter(([, value]) => value !== "");
          return { ...layer, ...(filled.length && { fields: Object.fromEntries(filled) }) };
        });
        const { content } = json({ styleGuideId: guide.id, styleGuideName: guide.name, shot: { ...exact, layers } });
        return { content: [...content, ...(picture ? [{ type: "image" as const, mimeType: picture.mime, data: picture.data }] : [])] };
      }
      if (graphicId && !styleGuideId && !name) {
        return errorText("Pass styleGuideId or name alongside graphicId.");
      }
      if (styleGuideId || name) {
        const found = await resolveGuide();
        if (!found) return errorText(`No style guide named "@${(name ?? styleGuideId ?? "").replace(/^@+/, "").toLowerCase()}" was found.`);
        if (graphicId) {
          const needle = graphicId.trim().toLowerCase();
          const gr = found.graphics.find(item => item.id === graphicId.trim())
            ?? found.graphics.find(item => item.name.toLowerCase() === needle);
          if (!gr) {
            const known = found.graphics.map(item => `${item.id} ("${item.name}")`).join(", ");
            return errorText(`No graphic "${graphicId}" was found in @${found.name}.${known ? ` Available: ${known}.` : ""}`);
          }
          if (saveHtml && !gr.html?.trim()) return errorText("This style graphic has no HTML source to copy.");
          return json({
            styleGuideId: found.id,
            styleGuideName: found.name,
            graphic: {
              ...formatGraphicSummary(gr, Boolean(includeHtml)),
              ...(saveHtml === true && gr.html && { htmlPath: await sourceFile(gr.html) }),
            },
          });
        }
        return json({ styleGuide: formatGuide(found), builtInSounds: BUILT_IN_STYLE_SOUNDS.map(({ waveform: _w, ...s }) => s) });
      }
      const { styleGuides } = await client.styleGuides();
      return json({
        styleGuides: styleGuides.map(g => ({
          id: g.id,
          name: g.name,
          description: g.description,
          isDefault: g.isDefault,
          hasCaptionStyle: Boolean(g.captionStyle && Object.keys(g.captionStyle).length),
          transitionsCount: g.transitions.length,
          graphicsCount: g.graphics.length,
          ...(g.shots?.length && { shots: g.shots.map(s => s.name) }),
          soundsCount: g.sounds.length,
          hasColorLook: Boolean(g.colorLook),
        })),
        builtInSounds: BUILT_IN_STYLE_SOUNDS.map(({ waveform: _w, ...s }) => s),
      });
    },
  );

  const builtInSlugs = BUILT_IN_STYLE_SOUNDS.map(s => s.id).join(", ");
  tool(
    "style_guide_sound_import",
    `Import a sound effect from a style guide (either a saved sound entry or attached audio asset) or a built-in starter sound (${builtInSlugs}) into this project's media library so it can be placed on an audio track with timeline_propose (addClip). Deduplicates automatically if the same sound is already in the project. Returns mediaId, duration, volumeDb, linear volume (ready for addClip.volume), and usageRule.`,
    {
      styleGuideId: z.string().optional().describe("Style guide id owning the sound or audio asset"),
      soundId: z.string().optional().describe("Sound entry id from the style guide's sounds list (or builtin:<slug>)"),
      builtInId: z.string().optional().describe(`Built-in starter sound slug (${builtInSlugs})`),
      assetId: z.string().optional().describe("Custom audio asset id attached to styleGuideId"),
    },
    async (args) => {
      const normalized = args.soundId?.startsWith("builtin:") && !args.builtInId
        ? { ...args, builtInId: args.soundId.slice("builtin:".length), soundId: undefined }
        : args;
      const parsed = ImportStyleGuideSoundRequest.safeParse(normalized);
      if (!parsed.success) return errorText("Provide builtInId, or styleGuideId with soundId or assetId.");
      const res = await client.importStyleGuideSound(deps.projectId, parsed.data);
      return json({
        mediaId: res.media.id,
        name: res.name,
        duration: res.duration ?? res.media.duration,
        volumeDb: res.volumeDb,
        volume: res.volume,
        usageRule: res.usageRule,
      });
    },
  );

  tool(
    "style_guide_media_import",
    "Import a reusable graphic, sting, overlay, intro/outro clip, static HTML graphic (editableText false), or sound effect from a style guide (or a built-in starter sound) into this project's media library so it can be placed on the timeline with timeline_propose (addClip). Deduplicates automatically if the same file or static HTML graphic is already in the project. For a sting transition, place the returned mediaId on a video track above the join (centered over the cut; its own audio plays at the returned volume unless muted). For an editable HTML graphic whose words change per video (editableText true), instantiate it directly with graphic_render(styleGuideId, graphicId, fields) instead of copying its HTML. Returns mediaId, mediaKind, graphicKind, name, duration, width, height, hasAlpha, hasAudio, volumeDb, volume, placement, and usageRule.",
    {
      styleGuideId: z.string().optional().describe("Style guide id owning the graphic, sound, or attached asset"),
      graphicId: z.string().optional().describe("Graphic entry id from the style guide's graphics list"),
      soundId: z.string().optional().describe("Sound entry id from the style guide's sounds list (or builtin:<slug>)"),
      builtInId: z.string().optional().describe(`Built-in starter sound slug (${builtInSlugs})`),
      assetId: z.string().optional().describe("Attached image, video, or audio asset id on styleGuideId"),
    },
    async (args) => {
      const normalized = args.soundId?.startsWith("builtin:") && !args.builtInId
        ? { ...args, builtInId: args.soundId.slice("builtin:".length), soundId: undefined }
        : args;
      const parsed = ImportStyleGuideMediaRequest.safeParse(normalized);
      if (!parsed.success) return errorText("Provide builtInId, or styleGuideId with graphicId, soundId, or assetId.");
      const res = await client.importStyleGuideMedia(deps.projectId, parsed.data);
      return json({
        mediaId: res.media.id,
        mediaKind: res.media.kind,
        ...(res.graphicKind && { graphicKind: res.graphicKind }),
        name: res.name,
        ...(res.duration !== undefined && { duration: res.duration }),
        ...(res.width !== undefined && { width: res.width }),
        ...(res.height !== undefined && { height: res.height }),
        ...(res.hasAlpha !== undefined && { hasAlpha: res.hasAlpha }),
        ...(res.hasAudio !== undefined && { hasAudio: res.hasAudio }),
        ...(res.volumeDb !== undefined && { volumeDb: res.volumeDb }),
        ...(res.volume !== undefined && { volume: res.volume }),
        ...(res.placement && { placement: res.placement }),
        usageRule: res.usageRule,
      });
    },
  );

  tool(
    "attachment_read",
    `Read a file the editor attached to a request in this project (attachmentId), a file attached to a library style guide (styleGuideId + assetId), or with styleGuide the project's style guide. Text comes back as text; ${deps.caps.images ? "a picture comes back as the picture, a PDF as pictures of its pages (pages, up to 8 a call; default the first 6) with pageCount when the file says it, and a video clip comes back with probed details and a preview frame" : "a picture or a PDF comes back as its name, size and path only"}. A sound file comes back with its probed duration and path, and a font file comes back as its path for an @font-face rule. To place an attached image, sound, or video clip onto the timeline, import it into project media with asset_add(attachmentId).`,
    {
      attachmentId: z.string().optional(),
      styleGuide: z.boolean().optional(),
      styleGuideId: z.string().optional().describe("Library style guide id containing assetId"),
      assetId: z.string().optional().describe("Asset id inside a library style guide"),
      pages: z.array(z.number().int().positive()).max(8).optional().describe("PDF pages to read, from 1"),
    },
    async ({ attachmentId, styleGuide, styleGuideId, assetId, pages }) => {
      const targetGuideId = styleGuideId ?? (assetId ? deps.task?.context.styleGuideId : undefined);
      const readingStyleAsset = Boolean(assetId && targetGuideId);
      const modes = Number(Boolean(attachmentId)) + Number(Boolean(styleGuide)) + Number(readingStyleAsset);
      if (modes !== 1) return errorText("Name an attachmentId, styleGuide, or styleGuideId + assetId.");
      const requestedPages = deps.caps.images ? pages : [];
      const doc = readingStyleAsset
        ? await client.readStyleGuideAsset(targetGuideId!, assetId!, requestedPages)
        : await client.readDocument(deps.projectId, {
            attachmentId,
            styleGuide,
            ...(deps.caps.images && pages && { pages }),
            ...(!deps.caps.images && { pages: [] }),
          });
      const { text: body, pages: shots, image, ...about } = doc;
      const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify({ ...about, ...(shots && deps.caps.images && { pagesShown: shots.map(p => p.page) }) }) }];
      if (body !== undefined) content.push({ type: "text", text: body });
      if (deps.caps.images && image) content.push({ type: "image", mimeType: image.mime, data: image.data });
      if (deps.caps.images) for (const shot of shots ?? []) content.push({ type: "image", mimeType: "image/jpeg", data: shot.jpeg });
      return { content };
    },
  );

  // -- library style guide authoring (only inside style_guide_edit tasks) ---

  const editingGuide = deps.task && deps.task.id === deps.taskId && (!deps.agent || deps.task.agent === deps.agent)
    ? styleGuideEditTarget(deps.task, deps.projectId)
    : undefined;
  if (deps.task && editingGuide) {
    const taskId = deps.task.id;
    tool(
      "style_guide_update",
      "Save updates to this style guide: its one-line description, visual graphics rules (instructions), optional structured captionStyle, preferred transitions (built-in types or type \"sting\" linked to a graphicId, with optional paired soundId), reusable graphics (uploaded stings, overlays/corner bugs, intros, outros via assetId, or HTML motion graphics via html and editableText), sound effects (built-in starters or attached audio assets with volumeDb and usageRule), and/or saved camera colorLook (adjustments and/or attached .cube/.3dl lutAssetId). Omitted sections stay as they are; pass colorLook: null to clear the saved color look. " +
        "transitions, graphics and sounds each replace the whole list: include the items to keep beside your changes, each with a short stable id (such as tr_push, gfx_sting or sfx_whoosh). For existing graphics you are keeping unchanged, you may omit html and Scarlet preserves their saved HTML. A graphic is a file attached to this guide (assetId, with kind \"graphic\" | \"overlay\" | \"sting\" | \"intro\" | \"outro\", optional placement and volumeDb) or complete HTML/CSS (html, with editableText true when words change per video — mark editable text elements with data-slot=\"name\" and multi-line containers with data-slot-lines=\"name\" so Scarlet can fill them server-side without redrawing). A sound is a built-in starter (source \"builtin\", builtInId) or an audio file attached to this guide (source \"asset\", assetId); a transition pairs a sound by soundId (\"builtin:<slug>\" or a saved sound's id) or plays a sting by setting type \"sting\" and graphicId. A look file attached to this guide goes in colorLook as lutAssetId, with lutName and lutPurpose (look after camera conversion, conversion if the file itself converts Log). colorLook replaces the whole section. Keep its wanted fields, including grade and references (up to 8 attached JPEG or PNG assetIds with optional labels). captionStyle is what captions_generate applies for this guide, so a guide that sets the look of captions fills it in.",
      { ...TaskStyleGuideDraft.shape, ...StyleGuideShotEdits.shape },
      async ({ description, instructions, captionStyle, transitions, graphics, sounds, colorLook, shots, removeShotIds }) => {
        if ([description, instructions, captionStyle, transitions, graphics, sounds, colorLook, shots, removeShotIds].every(field => field === undefined)) {
          return errorText("Provide at least one field to update (description, instructions, captionStyle, transitions, graphics, sounds, colorLook, shots, or removeShotIds).");
        }
        const { styleGuide } = await client.saveTaskStyleGuideEdit(deps.projectId, taskId, {
          styleGuideId: editingGuide.styleGuideId,
          hostId: editingGuide.hostId,
          ...(description !== undefined && { description }),
          ...(instructions !== undefined && { instructions }),
          ...(captionStyle !== undefined && { captionStyle }),
          ...(transitions !== undefined && { transitions }),
          ...(graphics !== undefined && { graphics }),
          ...(sounds !== undefined && { sounds }),
          ...(colorLook !== undefined && { colorLook }),
          ...(shots && { shots }),
          ...(removeShotIds && { removeShotIds }),
        });
        return json({
          styleGuideId: styleGuide.id,
          name: styleGuide.name,
          description: styleGuide.description,
          ...(styleGuide.captionStyle && { captionStyle: styleGuide.captionStyle }),
          transitionsCount: styleGuide.transitions.length,
          graphicsCount: styleGuide.graphics.length,
          soundsCount: styleGuide.sounds.length,
          hasColorLook: Boolean(styleGuide.colorLook),
          ...(styleGuide.shots?.length && { shots: styleGuide.shots.map(s => s.name) }),
        });
      },
    );

    tool(
      "style_guide_preview_render",
      "Draw a 16:9 visual style sheet preview (default 1920x1080) from a complete HTML/CSS page and save it as this style guide's live preview, showing the look in action (such as a chapter title, a callout box, a lower third and a caption sample). Link attached fonts and logos by their exact absolute paths from the prompt. When a font fails to load, the preview is not saved and the previous one stays: the result names missingFonts and lists installedFonts. Use an installed font, or, when the editor asked for the font, ask them with task_question whether they will attach its file.",
      {
        html: z.string().min(1).max(512 * 1024).describe("Complete HTML document for the 16:9 style sheet preview"),
        width: z.number().int().positive().max(3840).optional().describe("Default 1920"),
        height: z.number().int().positive().max(2160).optional().describe("Default 1080"),
        at: z.number().nonnegative().max(60).optional().describe("Seconds into any animation to capture; default 0.5"),
      },
      async ({ html, width, height, at }) => {
        const res = await client.renderStyleGuidePreview(editingGuide.styleGuideId, { html, width, height, at });
        const summary = {
          saved: !res.missingFonts.length,
          width: res.width,
          height: res.height,
          ...(res.styleGuide?.preview && { updatedAt: res.styleGuide.preview.updatedAt }),
          ...(res.missingFonts.length && {
            missingFonts: res.missingFonts,
            ...(res.installedFonts && { installedFonts: res.installedFonts }),
            next: "Preview not updated. Use an installed font or ask the editor for the custom font file.",
          }),
          ...(res.problems.length && { problems: res.problems }),
        };
        const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify(summary) }];
        if (deps.caps.images && res.jpeg) content.push({ type: "image", mimeType: "image/jpeg", data: res.jpeg });
        return { content };
      },
    );

    tool(
      "style_guide_preview_get",
      "Read this style guide's current preview HTML (and preview picture when supported) so you can revise it without losing elements the editor already likes.",
      {},
      async () => {
        const src = await client.styleGuidePreviewSource(editingGuide.styleGuideId);
        const content: ToolResult["content"] = [
          { type: "text", text: JSON.stringify({ width: src.width, height: src.height, updatedAt: src.updatedAt }) },
          { type: "text", text: src.html },
        ];
        if (deps.caps.images && src.jpeg) content.push({ type: "image", mimeType: "image/jpeg", data: src.jpeg });
        return { content };
      },
    );

    tool(
      "style_guide_preview_backdrop",
      "Manage the real background footage (image or looping video clip) shown behind graphics, transitions, and color look previews on this style's design stage. " +
        "Use action=\"list_videos\" to see existing Scarlet projects and their videos. " +
        "Use action=\"set\" to set the design preview background from an existing project video (pass projectId and/or mediaId, or omit both to grab from the most recent project video), or from an image/video attached to this style (pass assetId), optionally specifying time (seconds) and mode (\"video\" or \"image\"). " +
        "Use action=\"clear\" to reset back to the default studio backdrop.",
      {
        action: z.enum(["list_videos", "set", "clear"]).describe("list_videos: list existing project videos; set: set custom preview footage; clear: reset to default studio backdrop"),
        projectId: z.string().min(1).optional().describe("Existing project id when action is \"set\" (optional; defaults to most recent project with video)"),
        mediaId: z.string().min(1).optional().describe("Existing project media id when action is \"set\""),
        assetId: z.string().min(1).optional().describe("Image or video asset id attached to this style guide when action is \"set\""),
        time: z.number().nonnegative().max(86400).optional().describe("Start time in seconds for a video clip or frame"),
        mode: z.enum(["video", "image"]).optional().describe("\"video\" for a looping preview clip (default for videos) or \"image\" for a still frame"),
      },
      async ({ action, projectId, mediaId, assetId, time, mode }) => {
        if (action === "list_videos") {
          const { projects } = await client.styleGuidePreviewSources();
          return json({ projects });
        }
        const { styleGuide } = await client.saveTaskStyleGuidePreviewBackdrop(deps.projectId, taskId, {
          styleGuideId: editingGuide.styleGuideId,
          hostId: editingGuide.hostId,
          action,
          ...(projectId && { projectId }),
          ...(mediaId && { mediaId }),
          ...(assetId && { assetId }),
          ...(time !== undefined && { time }),
          ...(mode && { mode }),
        });
        return json({
          styleGuideId: styleGuide.id,
          previewBackdrop: styleGuide.previewBackdrop ?? null,
        });
      },
    );
  }
}
