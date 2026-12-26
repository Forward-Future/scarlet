import { createHash } from "node:crypto";
import { constants, existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { findOnPath } from "@scarlet/agent";
import { selectedLocalModel, type LocalModelStatus, type LocalTranscriptionModel, type ServerSettings } from "@scarlet/shared";
import { processIsAlive, type Ctx } from "../context.js";
import type { WhisperLanes } from "../services/audioWork.js";
import { crisperWorker } from "./crisperWorker.js";
import { usableFile } from "./runtimeFile.js";
import { bundledWhisperOnGpu } from "./whispercpp.js";

/** A `.building-venv` sentinel with no live PID older than this was abandoned by a crashed installer. */
const STALE_VENV_BUILD_MS = 2 * 60 * 60 * 1000;

function venvBuildInProgress(marker: string): boolean {
  if (!existsSync(marker)) return false;
  try {
    const text = readFileSync(marker, "utf8").trim();
    if (/^\d+$/.test(text)) return processIsAlive(Number(text));
    const info = statSync(marker);
    return Date.now() - info.mtimeMs < STALE_VENV_BUILD_MS;
  } catch {
    return false;
  }
}

type Settings = ServerSettings["transcription"];

function crisperPaths(root: string) {
  const dir = join(root, "models", "crisperwhisper");
  const windows = process.platform === "win32";
  return {
    binary: join(dir, "venv", ...(windows ? ["Scripts", "python.exe"] : ["bin", "python"])),
    script: join(dir, "crisper_cli.py"),
    model: join(dir, "model", "model.safetensors"),
    building: join(dir, ".building-venv"),
    legacyCli: join(dir, windows ? "crisper-cli.exe" : "crisper-cli"),
  };
}

function crisperInstallation(paths: ReturnType<typeof crisperPaths>) {
  // The installer builds the venv at its permanent path. Python appears before its dependencies are ready, so a build
  // that stopped partway isn't an installation.
  if (existsSync(paths.building)) return venvBuildInProgress(paths.building) ? "installing" : "missing";
  return usableFile(paths.binary, constants.X_OK) && usableFile(paths.script) && usableFile(paths.model) ? "ready" : "missing";
}

export function hasCrisperWhisper(root: string) {
  return crisperInstallation(crisperPaths(root)) === "ready";
}

export interface LocalRuntime {
  selected: LocalTranscriptionModel;
  active?: LocalTranscriptionModel;
  binary?: string;
  /** The preset's adapter runs in its own Python environment. */
  script?: string;
  model?: string;
  /** Legacy binary-only overrides use the bundled GGML weights. Explicit adapters may own their weights. */
  adapterOwnsModel?: boolean;
  separateWhisperLane?: WhisperLanes;
  gpuBinary?: string;
  gpuFallback?: string;
  /** The executable is the one Scarlet ships (`ctx.whisperCli`), not one the editor chose. */
  bundled?: boolean;
  reason?: string;
}

export function resolveLocalRuntime(ctx: Pick<Ctx, "paths" | "whisperCli" | "whisperCliBundled" | "whisperGpu" | "whisperGpuFallback" | "crisperAdapter">, settings: Settings): LocalRuntime {
  const paths = crisperPaths(ctx.paths.root);
  // A release without presets could still use the installer-provided launcher and weights.
  const legacyPreset = !settings.localModel && settings.whisperCppPath && settings.whisperModelPath &&
    resolve(settings.whisperCppPath) === resolve(paths.legacyCli) && resolve(settings.whisperModelPath) === resolve(paths.model);
  const existingCrisper = !settings.localModel && !settings.whisperCppPath && !settings.whisperModelPath && crisperInstallation(paths) !== "missing";
  const selected = legacyPreset || existingCrisper ? "crisperwhisper" : selectedLocalModel(settings);
  const installation = selected === "crisperwhisper" ? crisperInstallation(paths) : undefined;
  if (installation === "ready") {
    // The worker selects the device at runtime. Keep it in the shared audio lane since the aligner
    // can use the same GPU and a failed GPU run can continue on the CPU. A computer with room for two workers has room
    // for both. The adapter must be the app's own: one installed by hand may start afresh for each reading, outside the
    // two workers.
    return { selected, active: selected, binary: paths.binary, script: ctx.crisperAdapter ?? paths.script, model: paths.model,
      separateWhisperLane: crisperWorker.roomForTwo && !!ctx.crisperAdapter && "crisperwhisper" };
  }
  if (selected === "custom" && !settings.whisperCppPath && !settings.whisperModelPath) {
    return { selected, reason: "Choose a local model file or adapter executable in Advanced settings." };
  }
  const customBinary = selected === "custom" ? settings.whisperCppPath : undefined;
  const model = selected === "custom" ? settings.whisperModelPath : undefined;
  if ([customBinary, model].some(path => path && /^[a-z][a-z\d+.-]*:\/\//i.test(path))) {
    return { selected, reason: "Choose local files for the model and adapter." };
  }
  if (customBinary && process.platform === "win32" && /\.(cmd|bat)$/i.test(customBinary)) {
    return { selected, reason: "Choose a Windows executable (.exe) for the local adapter." };
  }
  const binary = customBinary || ctx.whisperCli || (model ? "whisper-cli" : undefined);
  const presetIssue = installation === "installing" ? "CrisperWhisper setup is in progress. " : installation === "missing" ? "CrisperWhisper is not installed. " : "";
  if (!binary) return { selected, reason: presetIssue + "The bundled Whisper runtime is unavailable." };
  const bundledBinary = !customBinary && binary === ctx.whisperCli && ctx.whisperCliBundled !== false;
  return { selected, active: selected === "custom" ? "custom" : "whispercpp", binary, model,
    adapterOwnsModel: settings.localModel === "custom" && !!customBinary && !model,
    separateWhisperLane: bundledBinary && bundledWhisperOnGpu(process.platform, process.arch, binary),
    gpuBinary: bundledBinary ? ctx.whisperGpu : undefined, gpuFallback: bundledBinary ? ctx.whisperGpuFallback : undefined,
    ...(bundledBinary && { bundled: true }),
    reason: presetIssue ? presetIssue + "Scarlet is using bundled Whisper." : undefined };
}

/**
 * What a preset's adapter script holds, when it is the copy a release brings: every update installs that file again, so
 * its times, and on some systems its folder, change while what it reads doesn't. Nothing for a script known by its file.
 */
export async function releaseAdapterHash(ctx: Pick<Ctx, "crisperAdapter">, script: string | undefined) {
  return script && script === ctx.crisperAdapter ? adapterReading(await readFile(script)) : undefined;
}

/**
 * The hash saved words are kept under. An adapter that reads faster but gives the same words and times names the one it
 * reads the same as, so a recording isn't read again for nothing. The line holds that adapter's hash, its hash with
 * Windows line endings (a Windows build's copy has them), and the hash of the file without the line: once anything else
 * in the file changes the line no longer counts, and what the adapter reads is its own until someone says otherwise.
 */
export function adapterReading(content: Buffer) {
  const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
  const text = content.toString("utf8"), unix = text.replaceAll("\r\n", "\n");
  const line = /^# scarlet-reads-as: ([0-9a-f]{64}) ([0-9a-f]{64}) ([0-9a-f]{64})\n/m.exec(unix);
  if (!line || sha(unix.replace(line[0], "")) !== line[3]) return sha(content);
  return text === unix ? line[1]! : line[2]!;
}

export async function resolvedBinary(binary: string) {
  return basename(binary) === binary ? await findOnPath(binary) : binary;
}

/** The bundled weights can be fetched on demand. A custom path has to be usable as selected. */
export async function localRuntimeIssue(runtime: LocalRuntime) {
  if (!runtime.binary) return runtime.reason;
  if (runtime.selected !== "custom") return;
  const binary = await resolvedBinary(runtime.binary);
  if (!binary || !usableFile(binary, constants.X_OK)) return "The local adapter executable is missing or cannot be run.";
  if (runtime.model && !usableFile(runtime.model)) return "The selected model file is missing, empty or unreadable.";
}

export async function localRuntimeStatus(ctx: Ctx): Promise<LocalModelStatus> {
  const runtime = resolveLocalRuntime(ctx, ctx.settings().transcription);
  const { selected, active, reason } = runtime;
  const issue = await localRuntimeIssue(runtime);
  if (issue) return { state: "missing", selected, fallback: false, reason: issue };
  const selection = { selected, active, reason, fallback: selected === "crisperwhisper" && active === "whispercpp" };
  const status: LocalModelStatus = runtime.model || runtime.adapterOwnsModel ? { state: "ready" } : await ctx.whisperModel.status();
  return { ...status, ...selection };
}
