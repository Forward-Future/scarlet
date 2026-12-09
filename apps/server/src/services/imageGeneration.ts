import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { logConversionOf, resolveMediaFileAsync } from "@scarlet/render";
import {
  chooseImageGenerator,
  inspectSelectedModels,
  isHandOff,
  isProjectEditTask,
  type AgentId,
  type GenerateImageReferenceInput,
  type GenerateImageRequest,
  type ImageGenerateResult,
  type Listener,
  type SubmittedImageMeta,
  type Task,
} from "@scarlet/shared";
import { newId } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest, notFound } from "../errors.js";
import { waitFor } from "../events.js";
import { taskFailureReason } from "../telemetry/failureReason.js";
import { findAttachment } from "./graphics.js";
import { inspectImageBytes } from "./imageInspect.js";
import { computerNameForModelStatus, hostsWithOnline, recordHelperUnavailable } from "./modelValidation.js";
import { runAttemptIds, runRoot } from "./runAttempts.js";
import { ASSISTANT_UNAVAILABLE_REASONS, FINISHED_TASK, cancelTask, createTask } from "./tasks.js";

/** How long since a host's last heartbeat it still counts as online (`ONLINE_WINDOW_MS` in routes/hosts.ts). */
const HOST_ONLINE_MS = 90_000;
const SAFE_ID = /^[a-zA-Z0-9_-]+$/;
export const MAX_REFERENCE_IMAGES = 4;
export const MAX_REFERENCE_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024;

interface StoredResultMeta extends SubmittedImageMeta {
  outputFile: string;
}

interface StoredRefManifest {
  id: string;
  filename: string;
  mimeType: string;
  note?: string;
}

function onlineAgents(ctx: Ctx) {
  return ctx.repos.hosts.select()
    .filter(h => h.lastSeenAt && Date.now() - Date.parse(h.lastSeenAt) < HOST_ONLINE_MS)
    .flatMap(h => h.agents);
}

function named(agents: ReturnType<typeof onlineAgents>, by: Listener | undefined): Listener | undefined {
  if (!by) return undefined;
  const label = by.model ? agents.find(a => a.id === by.agent && a.modelLabels?.[by.model!])?.modelLabels?.[by.model] : undefined;
  return label ? { ...by, label } : by;
}

function canRequestImageGeneration(task: Task): boolean {
  return isProjectEditTask(task) || isHandOff(task);
}

/** The helper configured for image generation when online and enabled, else undefined. */
export function imageGeneratorFor(ctx: Ctx, task: Task): Listener | undefined {
  if (!canRequestImageGeneration(task)) return undefined;
  const agents = onlineAgents(ctx);
  return named(agents, chooseImageGenerator(agents, ctx.settings().imageGeneration));
}

function imageGeneratorUnavailableReason(ctx: Ctx, asker: Task): string {
  const setting = ctx.settings().imageGeneration;
  if (setting === "off") return "The editor turned image generation off.";
  const hosts = hostsWithOnline(ctx);
  const computerName = computerNameForModelStatus(ctx, asker.context.fromLinkedComputer);
  const report = inspectSelectedModels({
    hosts,
    main: { agent: asker.agent, ...(asker.model && { model: asker.model }) },
    settings: ctx.settings(),
    computerName,
  });
  const issue = [...report.explicitHelperIssues, ...report.autoHelperWarnings].find(i => i.role === "imageGeneration");
  if (issue) return issue.message;
  return "No image-generation helper is signed in on this computer.";
}

function unavailableFromPriorFailure(ctx: Ctx, asker: Task, helper: Listener, fallback: string): string | undefined {
  const attempts = runAttemptIds(asker.projectId, runRoot(asker));
  const recent = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'image_generate' AND json_extract(json, '$.context.checksTaskId') IN (${attempts.sql}) AND agent = ? AND state IN ('done', 'failed')`,
    [asker.projectId, ...attempts.params, helper.agent],
    "created_at DESC, rowid DESC",
  );
  const latest = recent[0];
  if (!latest || latest.state !== "failed") return undefined;
  const reason = taskFailureReason(latest);
  if (!ASSISTANT_UNAVAILABLE_REASONS.has(reason)) return undefined;
  if (reason === "model_unavailable" && latest.model && helper.model && latest.model !== helper.model) return undefined;
  return latest.error?.trim() || fallback;
}

function jobDir(ctx: Ctx, projectId: string, jobId: string): string {
  if (!SAFE_ID.test(jobId)) throw badRequest("bad_job", "Invalid image generation job id.");
  return join(ctx.paths.generatedImages(projectId), jobId);
}

async function readResultMeta(ctx: Ctx, projectId: string, jobId: string): Promise<StoredResultMeta | undefined> {
  try {
    const raw = await readFile(join(jobDir(ctx, projectId, jobId), "result.json"), "utf8");
    const parsed = JSON.parse(raw) as StoredResultMeta;
    if (!parsed || typeof parsed.outputFile !== "string" || !parsed.width || !parsed.height) return undefined;
    const output = join(jobDir(ctx, projectId, jobId), parsed.outputFile);
    const info = await stat(output).catch(() => null);
    if (!info?.isFile()) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function resolveReferenceBytes(
  ctx: Ctx,
  projectId: string,
  ref: GenerateImageReferenceInput,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; mimeType: string; ext: ".png" | ".jpg" | ".webp"; note?: string }> {
  const note = typeof ref.note === "string" && ref.note.trim() ? ref.note.trim().slice(0, 400) : undefined;
  if ("data" in ref) {
    const raw = Buffer.from(ref.data, "base64");
    if (!raw.length || raw.length > MAX_REFERENCE_IMAGE_BYTES) {
      throw badRequest("bad_reference", `Reference images can be up to ${MAX_REFERENCE_IMAGE_BYTES / 1024 / 1024} MB.`);
    }
    const info = inspectImageBytes(raw);
    if (!info) throw badRequest("bad_reference", "Reference images must be PNG, JPEG, or WebP.");
    return { bytes: raw, mimeType: info.mimeType, ext: info.ext, ...(note && { note }) };
  }
  if ("attachmentId" in ref) {
    const found = await findAttachment(ctx, projectId, ref.attachmentId);
    if (!found) throw badRequest("unknown_attachment", `Attachment ${ref.attachmentId} was not found in this project.`);
    const st = await stat(found.path).catch(() => null);
    if (!st?.isFile() || st.size > MAX_REFERENCE_IMAGE_BYTES) {
      throw badRequest("bad_reference", `Reference attachments can be up to ${MAX_REFERENCE_IMAGE_BYTES / 1024 / 1024} MB.`);
    }
    const raw = await readFile(found.path, { signal });
    const info = inspectImageBytes(raw);
    if (!info) throw badRequest("bad_reference", `Attachment "${found.attachment.name}" is not a PNG, JPEG, or WebP image.`);
    return { bytes: raw, mimeType: info.mimeType, ext: info.ext, ...(note && { note }) };
  }
  const media = ctx.repos.projects.getMedia(ref.mediaId);
  if (!media || media.projectId !== projectId) {
    throw badRequest("invalid_media", `Media ${ref.mediaId} is not in this project.`);
  }
  if (media.kind !== "video" && media.kind !== "image") {
    throw badRequest("invalid_media", `Media ${ref.mediaId} has no picture to use as a reference.`);
  }
  const file = await resolveMediaFileAsync(ctx.paths.media(projectId), media);
  if (!file) throw notFound("source file");
  const area = ref.area
    ? [ref.area[0] / 100, ref.area[1] / 100, ref.area[2] / 100, ref.area[3] / 100] as [number, number, number, number]
    : undefined;
  if (media.kind === "image" && !area) {
    const st = await stat(file).catch(() => null);
    if (st?.isFile() && st.size <= MAX_REFERENCE_IMAGE_BYTES) {
      const raw = await readFile(file, { signal });
      const info = inspectImageBytes(raw);
      if (info) return { bytes: raw, mimeType: info.mimeType, ext: info.ext, ...(note && { note }) };
    }
  }
  const still = media.kind === "image";
  const t = still ? 0 : Math.max(0, ref.t ?? 0);
  const log = still ? undefined : logConversionOf(media.color);
  const extracted = await ctx.render.extractFrame(file, t, {
    width: Math.min(2048, media.width || 1920),
    format: "png",
    signal,
    area,
    fps: media.fps,
    hdr: media.color?.hdr,
    sdrLook: media.color?.sdrLook,
    log,
    still,
  });
  const bytes = Buffer.isBuffer(extracted) ? extracted : Buffer.from(extracted);
  const info = inspectImageBytes(bytes);
  if (!info) throw badRequest("bad_reference", `Could not extract a reference frame from ${ref.mediaId}.`);
  return { bytes, mimeType: info.mimeType, ext: info.ext, ...(note && { note }) };
}

function hashRequest(
  prompt: string,
  aspectRatio: string | undefined,
  transparent: boolean | undefined,
  refs: ReadonlyArray<{ sha256: string; note?: string }>,
): string {
  const h = createHash("sha256");
  h.update(JSON.stringify({ prompt: prompt.trim(), aspectRatio: aspectRatio ?? "", transparent: Boolean(transparent), refs }));
  return h.digest("hex");
}

function mixOf(asker: Task): { branch?: string; branchId?: string } {
  return { ...(asker.context.branch && { branch: asker.context.branch }), ...(asker.context.branchId && { branchId: asker.context.branchId }) };
}

/**
 * Generate or edit an image for a running request through the configured image-generation helper,
 * waiting up to `waitMs` for the finished image. Repeated calls for the same request reuse an
 * active or completed generation unless `again` is true; passing `jobId` waits on that job.
 */
export async function generateImageFor(
  ctx: Ctx,
  askerId: string,
  ask: GenerateImageRequest,
  waitMs: number,
  again = false,
  signal?: AbortSignal,
): Promise<ImageGenerateResult> {
  const asker = ctx.repos.tasks.get(askerId);
  if (!asker || !canRequestImageGeneration(asker)) {
    throw badRequest("invalid_task", "Only an editing or style request can generate images.");
  }
  const attempts = runAttemptIds(asker.projectId, runRoot(asker));
  const earlier = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'image_generate' AND json_extract(json, '$.context.checksTaskId') IN (${attempts.sql})`,
    [asker.projectId, ...attempts.params],
    "created_at DESC, rowid DESC",
  ).filter(t => t.context.imageGenerate && t.state !== "cancelled");

  let jobTask: Task | undefined;
  let generator: Listener | undefined;

  if (ask.jobId) {
    jobTask = earlier.find(t => t.context.imageGenerate?.jobId === ask.jobId);
    if (!jobTask) throw notFound("image generation job");
  } else {
    const prompt = ask.prompt?.trim();
    if (!prompt) throw badRequest("bad_request", "Provide a prompt describing the image to generate, or pass jobId to check an existing job.");
    if (prompt.length > 4000) throw badRequest("bad_request", "Keep the image prompt under 4,000 characters.");
    const rawRefs = ask.references ?? [];
    if (rawRefs.length > MAX_REFERENCE_IMAGES) {
      throw badRequest("bad_request", `Pass at most ${MAX_REFERENCE_IMAGES} reference images.`);
    }

    generator = imageGeneratorFor(ctx, asker);
    if (!generator) {
      const reason = imageGeneratorUnavailableReason(ctx, asker);
      if (ctx.settings().imageGeneration !== "off") recordHelperUnavailable(ctx, asker, "imageGeneration", reason);
      return { state: "unavailable", reason };
    }

    const preparedRefs: Array<{ bytes: Buffer; mimeType: string; ext: ".png" | ".jpg" | ".webp"; sha256: string; note?: string }> = [];
    for (const ref of rawRefs) {
      const resolved = await resolveReferenceBytes(ctx, asker.projectId, ref, signal);
      const sha256 = createHash("sha256").update(resolved.bytes).digest("hex");
      preparedRefs.push({ ...resolved, sha256 });
    }
    const reqHash = hashRequest(
      prompt,
      ask.aspectRatio,
      ask.transparent,
      preparedRefs.map(r => ({ sha256: r.sha256, ...(r.note && { note: r.note }) })),
    );

    // Reuse an in-flight or already-delivered generation for the same request unless `again` asks for a fresh take.
    for (const candidate of earlier) {
      if (candidate.context.imageGenerate?.requestHash !== reqHash) continue;
      if (again && FINISHED_TASK.has(candidate.state)) continue;
      if (candidate.state === "failed") continue;
      if (candidate.state === "done") {
        const meta = await readResultMeta(ctx, asker.projectId, candidate.context.imageGenerate.jobId);
        if (!meta) continue;
      }
      jobTask = candidate;
      break;
    }

    if (!jobTask) {
      const blocked = unavailableFromPriorFailure(ctx, asker, generator, "The image-generation helper isn't available right now.");
      if (blocked) {
        recordHelperUnavailable(ctx, asker, "imageGeneration", blocked);
        return { state: "unavailable", reason: blocked };
      }

      const jobId = newId("img");
      const dir = jobDir(ctx, asker.projectId, jobId);
      const refsDir = join(dir, "refs");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const manifest: StoredRefManifest[] = [];
      if (preparedRefs.length) {
        await mkdir(refsDir, { recursive: true, mode: 0o700 });
        for (let i = 0; i < preparedRefs.length; i++) {
          const item = preparedRefs[i]!;
          const refId = `ref_${i + 1}`;
          const filename = `${refId}${item.ext}`;
          await writeFile(join(refsDir, filename), item.bytes, { mode: 0o600 });
          manifest.push({ id: refId, filename, mimeType: item.mimeType, ...(item.note && { note: item.note }) });
        }
        await writeFile(join(dir, "refs.json"), JSON.stringify(manifest), { mode: 0o600 });
      }

      jobTask = createTask(ctx, {
        projectId: asker.projectId,
        kind: "image_generate",
        agent: generator.agent as AgentId,
        model: generator.model,
        instruction: `Generate image: ${prompt.slice(0, 120)}`,
        context: {
          checksTaskId: asker.id,
          ...mixOf(asker),
          imageGenerate: {
            jobId,
            prompt,
            ...(ask.aspectRatio && { aspectRatio: ask.aspectRatio }),
            ...(ask.transparent && { transparent: true }),
            requestHash: reqHash,
            ...(manifest.length && {
              references: manifest.map(({ id, filename, note }) => ({ id, filename, ...(note && { note }) })),
            }),
          },
        },
        createdBy: asker.createdBy,
      });
      ctx.log(`[image] ${asker.id}: ${generator.agent}${generator.model ? `/${generator.model}` : ""} generates ${jobId} as ${jobTask.id}`);
    }
  }

  const activeJobId = jobTask.context.imageGenerate!.jobId;
  const by: Listener = named(onlineAgents(ctx), { agent: jobTask.agent, ...(jobTask.model && { model: jobTask.model }) })!;
  const deadline = Date.now() + waitMs;

  for (;;) {
    const current = ctx.repos.tasks.get(jobTask.id);
    if (!current || current.state === "cancelled") {
      if (generator) {
        const blocked = unavailableFromPriorFailure(ctx, asker, generator, "The image-generation helper isn't available right now.");
        if (blocked) {
          recordHelperUnavailable(ctx, asker, "imageGeneration", blocked);
          return { state: "unavailable", reason: blocked };
        }
      }
      return { state: "failed", error: "Image generation was stopped.", by };
    }
    if (current.state === "failed") {
      if (ASSISTANT_UNAVAILABLE_REASONS.has(taskFailureReason(current))) {
        const reason = current.error?.trim() || "The image-generation helper isn't available right now.";
        recordHelperUnavailable(ctx, asker, "imageGeneration", reason);
        return { state: "unavailable", reason };
      }
      return { state: "failed", error: current.error ?? "The image-generation helper couldn't finish.", by };
    }
    if (current.state === "done") {
      const meta = await readResultMeta(ctx, asker.projectId, activeJobId);
      if (!meta) {
        const reason = current.summary?.trim();
        return {
          state: "failed",
          error: reason && !/^done\.?$/i.test(reason) ? reason : "The image-generation helper finished without submitting an image.",
          by,
        };
      }
      return {
        state: "generated",
        jobId: activeJobId,
        mimeType: meta.mimeType,
        width: meta.width,
        height: meta.height,
        hasAlpha: meta.hasAlpha,
        bytes: meta.bytes,
        ...(meta.note && { note: meta.note }),
        by,
      };
    }
    if (current.state === "queued" && !imageGeneratorFor(ctx, asker)) {
      cancelTask(ctx, current);
      const reason = imageGeneratorUnavailableReason(ctx, asker);
      recordHelperUnavailable(ctx, asker, "imageGeneration", reason);
      return { state: "unavailable", reason };
    }
    if (FINISHED_TASK.has(current.state) || signal?.aborted || Date.now() >= deadline) {
      return { state: "generating", jobId: activeJobId, by };
    }
    await waitFor(
      ctx.bus,
      "ws",
      Math.min(500, deadline - Date.now()),
      e => (e.type === "task.updated" && e.task.id === jobTask!.id) || e.type === "host.updated",
      signal,
    );
  }
}

/** Save the finished image uploaded by the `image_generate` helper task and verify its dimensions and alpha. */
export async function submitGeneratedImage(
  ctx: Ctx,
  projectId: string,
  jobId: string,
  taskId: string,
  bytes: Buffer,
  note?: string,
): Promise<SubmittedImageMeta> {
  if (!SAFE_ID.test(jobId)) throw badRequest("bad_job", "Invalid image generation job id.");
  const task = ctx.repos.tasks.get(taskId);
  if (!task || task.projectId !== projectId || task.kind !== "image_generate" || task.context.imageGenerate?.jobId !== jobId) {
    throw badRequest("invalid_task", "Only the active image-generation job may submit its result.");
  }
  if (!bytes.length || bytes.length > MAX_GENERATED_IMAGE_BYTES) {
    throw badRequest("bad_image", `Generated images must be between 1 byte and ${MAX_GENERATED_IMAGE_BYTES / 1024 / 1024} MB.`);
  }
  const info = inspectImageBytes(bytes);
  if (!info) throw badRequest("bad_image", "Submitted file is not a valid PNG, JPEG, or WebP image.");

  const dir = jobDir(ctx, projectId, jobId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const outputFile = `output${info.ext}`;
  const tmpOut = join(dir, `.${outputFile}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmpOut, bytes, { mode: 0o600 });
  await rename(tmpOut, join(dir, outputFile));

  const cleanNote = typeof note === "string" && note.trim() ? note.trim().slice(0, 600) : undefined;
  const meta: StoredResultMeta = {
    jobId,
    outputFile,
    mimeType: info.mimeType,
    width: info.width,
    height: info.height,
    hasAlpha: info.hasAlpha,
    bytes: bytes.length,
    ...(cleanNote && { note: cleanNote }),
  };
  const tmpMeta = join(dir, `.result.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmpMeta, JSON.stringify(meta), { mode: 0o600 });
  await rename(tmpMeta, join(dir, "result.json"));
  const { outputFile: _outputFile, ...publicMeta } = meta;
  return publicMeta;
}

/** Locate the stored output file for a finished image-generation job. */
export async function readGeneratedImage(
  ctx: Ctx,
  projectId: string,
  jobId: string,
): Promise<{ path: string; mimeType: string }> {
  const meta = await readResultMeta(ctx, projectId, jobId);
  if (!meta) throw notFound("generated image");
  return { path: join(jobDir(ctx, projectId, jobId), meta.outputFile), mimeType: meta.mimeType };
}

/** Locate one stored reference image for an image-generation job. */
export async function readGeneratedImageReference(
  ctx: Ctx,
  projectId: string,
  jobId: string,
  refId: string,
): Promise<{ path: string; mimeType: string; filename: string }> {
  if (!SAFE_ID.test(jobId) || !SAFE_ID.test(refId)) throw notFound("reference image");
  const dir = jobDir(ctx, projectId, jobId);
  let manifest: StoredRefManifest[];
  try {
    manifest = JSON.parse(await readFile(join(dir, "refs.json"), "utf8")) as StoredRefManifest[];
  } catch {
    throw notFound("reference image");
  }
  const entry = manifest.find(item => item.id === refId);
  if (!entry) throw notFound("reference image");
  const path = join(dir, "refs", entry.filename);
  const st = await stat(path).catch(() => null);
  if (!st?.isFile()) throw notFound("reference image");
  return { path, mimeType: entry.mimeType, filename: entry.filename };
}
