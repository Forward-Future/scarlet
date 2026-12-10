import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { appendFile, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAsset, isSea } from "node:sea";
import { parseEnv, promisify } from "node:util";
import { findOnPath } from "@scarlet/agent";
import { ElevenLabsBatchModel, type ElevenLabsTranscriptionSetup } from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { restrictWindowsAccess } from "../privateStorage.js";

const run = promisify(execFile);
const PACKAGE = "@elevenlabs/cli@1.17.1";
const credentialFile = (ctx: Ctx) => join(ctx.paths.root, "elevenlabs.env");
type AccountAction = "connect" | "disconnect";
const pending = new WeakMap<Ctx, { action: AccountAction; promise: Promise<void> }>();
const connectionSignals = new WeakMap<Ctx, AbortController>();
const catalogSchema = z.object({
  models: ElevenLabsBatchModel.array().min(1).max(32),
  defaultModel: ElevenLabsBatchModel.shape.id,
  familyLabel: z.string().max(40).optional(),
  liveModel: ElevenLabsBatchModel.shape.id,
}).refine(({ models, defaultModel }) => models.some(model => model.id === defaultModel));

function preparedCatalog() {
  const file = "elevenlabs-transcription.json";
  try {
    const source = isSea() ? getAsset(file, "utf8")
      : readFileSync(new URL("../../build/" + file, import.meta.url), "utf8");
    return catalogSchema.parse(JSON.parse(source));
  } catch { return undefined; }
}

const catalog = preparedCatalog();

function savedCredential(path: string) {
  // The sign-in helper installs each credential by rename. Read its key and metadata from the same file.
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const env = parseEnv(readFileSync(fd, "utf8"));
    const suffix = env.SCARLET_ELEVENLABS_WORKSPACE_SUFFIX;
    return {
      key: env.ELEVENLABS_API_KEY?.trim() || undefined,
      session: env.SCARLET_ELEVENLABS_SESSION,
      workspaceName: suffix && /^[a-zA-Z0-9_-]{6}$/.test(suffix) ? `Workspace …${suffix}` : undefined,
      browserConnectedAt: Math.trunc(fstatSync(fd).mtimeMs),
    };
  } catch (error) {
    // Only an absent file means the editor intended to use the environment credential.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { key: undefined };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function elevenLabsCredential(ctx: Ctx) {
  const saved = savedCredential(credentialFile(ctx));
  const key = saved ? saved.key : ctx.env.elevenLabsKey;
  const source = !key ? "disconnected" : saved ? "browser" : "environment";
  // A library-local reference can survive restarts without saving the credential in projects or tasks.
  // A new browser sign-in retires old work even when the helper returns the same key.
  const workspaceRevision = key && createHmac("sha256", key)
    .update(JSON.stringify(["elevenlabs:v1", ctx.paths.root, source, saved?.session])).digest("hex");
  return { key, source, workspaceRevision, workspaceName: saved?.workspaceName, browserConnectedAt: saved?.browserConnectedAt } as const;
}

export function elevenLabsWorkspaceRevision(ctx: Ctx) {
  return elevenLabsCredential(ctx).workspaceRevision;
}

/** The onboard command returns no workspace name. Save just enough of the workspace ID to distinguish sign-ins. */
async function workspaceSuffix(key: string, shutdown: AbortSignal) {
  try {
    const response = await fetch("https://api.elevenlabs.io/v1/user", {
      headers: { "xi-api-key": key }, redirect: "error", signal: AbortSignal.any([shutdown, AbortSignal.timeout(3000)]),
    });
    if (!response.ok) return;
    const id = z.object({ workspace_id: z.string().regex(/^[a-zA-Z0-9_-]{7,128}$/) }).safeParse(await response.json()).data?.workspace_id;
    if (id && id !== key) return id.slice(-6);
  } catch { /* Many restricted keys cannot read profile information. Sign-in still works. */ }
}

export function liveDictationModel(config: NodeJS.ProcessEnv) {
  return ElevenLabsBatchModel.shape.id.safeParse(config.ELEVENLABS_LIVE_DICTATION_MODEL?.trim()).data ?? catalog?.liveModel;
}

export function elevenLabsBatchModels(config: NodeJS.ProcessEnv) {
  const fallback = config.ELEVENLABS_TRANSCRIPTION_MODEL?.trim();
  const defaultModel = ElevenLabsBatchModel.shape.id.safeParse(fallback).data;
  let models: ElevenLabsBatchModel[] = [];
  if (config.ELEVENLABS_TRANSCRIPTION_MODELS) {
    try {
      models = ElevenLabsBatchModel.array().max(32).parse(JSON.parse(config.ELEVENLABS_TRANSCRIPTION_MODELS));
      models = [...new Map(models.map(model => [model.id, model])).values()];
    } catch { /* An invalid optional list leaves the single configured model available. */ }
  }
  if (defaultModel && !models.some(model => model.id === defaultModel)) {
    models.unshift({ id: defaultModel, label: defaultModel });
  }
  const familyLabel = config.ELEVENLABS_TRANSCRIPTION_FAMILY?.trim().slice(0, 40) || undefined;
  if (!models.length && catalog) {
    return { models: catalog.models, familyLabel: familyLabel ?? catalog.familyLabel, defaultModel: catalog.defaultModel };
  }
  return { models, familyLabel, defaultModel: defaultModel ?? models[0]?.id };
}

export function bundledElevenLabsCli(config: NodeJS.ProcessEnv): string | undefined {
  const name = process.platform === "win32" ? "scarlet-elevenlabs.exe" : "scarlet-elevenlabs";
  const locations = [config.SCARLET_ELEVENLABS_CLI?.trim(), ...[config.SCARLET_BIN_DIR, dirname(process.execPath)]
    .flatMap(dir => dir ? [join(dir, name)] : [])];
  return locations.find(file => {
    if (!file) return false;
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size === 0) return false;
      if (process.platform !== "win32") accessSync(file, constants.X_OK);
      return true;
    } catch { return false; }
  });
}

export function selectedElevenLabsModel(ctx: Ctx, settings = ctx.settings().transcription) {
  return ctx.elevenLabsModels.models.find(model => model.id === (settings.elevenLabs?.modelId ?? ctx.elevenLabsModels.defaultModel));
}

export function elevenLabsSetup(ctx: Ctx, canSignIn: boolean): ElevenLabsTranscriptionSetup {
  const { source: connection, browserConnectedAt, workspaceRevision, workspaceName } = elevenLabsCredential(ctx);
  const setup = { ...ctx.elevenLabsModels, connection, canSignIn, browserConnectedAt,
    workspaceName: canSignIn ? workspaceName : undefined,
    liveDictationAvailable: canSignIn && connection !== "disconnected" && !!ctx.env.elevenLabsLiveModel };
  if (!setup.liveDictationAvailable) return setup;
  const { settings, revision } = ctx.repos.settings.liveDictationPolicy();
  return settings.provider === "elevenlabs" && settings.elevenLabs?.liveDictation
    ? { ...setup, liveDictationRevision: liveDictationRevision(revision, workspaceRevision) }
    : setup;
}

export function liveDictationRevision(revision: number, workspaceRevision?: string) {
  return `${revision}/${workspaceRevision ?? "disconnected"}`;
}

export function connectElevenLabs(ctx: Ctx): Promise<void> {
  return queueAccountAction(ctx, "connect", () => authorize(ctx));
}

export function disconnectElevenLabs(ctx: Ctx): Promise<void> {
  return queueAccountAction(ctx, "disconnect", async () => {
    const file = credentialFile(ctx);
    const hadSavedSignIn = !!savedCredential(file);
    await rm(file, { force: true });
    if (hadSavedSignIn) notifyConnectionChanged(ctx);
  });
}

export function elevenLabsConnectionSignal(ctx: Ctx): AbortSignal {
  let controller = connectionSignals.get(ctx);
  if (!controller) {
    controller = new AbortController();
    connectionSignals.set(ctx, controller);
  }
  return controller.signal;
}

function notifyConnectionChanged(ctx: Ctx) {
  const previous = connectionSignals.get(ctx);
  connectionSignals.delete(ctx);
  previous?.abort();
}

function queueAccountAction(ctx: Ctx, action: AccountAction, runAction: () => Promise<void>): Promise<void> {
  const active = pending.get(ctx);
  if (active?.action === action) return active.promise;
  const promise = (active ? active.promise.then(runAction, runAction) : runAction()).finally(() => {
    if (pending.get(ctx)?.promise === promise) pending.delete(ctx);
  });
  pending.set(ctx, { action, promise });
  return promise;
}

async function authorize(ctx: Ctx) {
  const directory = await mkdtemp(join(ctx.paths.root, ".elevenlabs-sign-in-"));
  const target = join(directory, "credential.env");
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toUpperCase() === "ELEVENLABS_API_KEY") delete env[name];
  const abort = ctx.shutdown;
  try {
    const bundled = bundledElevenLabsCli(ctx.options.env ?? process.env);
    const cli = bundled ?? await findOnPath(process.platform === "win32" ? "elevenlabs.exe" : "elevenlabs");
    const options = { cwd: directory, env, signal: abort, windowsHide: true, maxBuffer: 64 * 1024 };
    const supportsSetup = !!bundled || (cli && await run(cli, ["onboard", "init", "--help"], { ...options, timeout: 5000 })
      .then(() => true, () => false));
    const npx = !supportsSetup && process.platform !== "win32" ? await findOnPath("npx") : undefined;
    if (!supportsSetup && !npx) throw new Error("Install the current ElevenLabs CLI to sign in.");
    const args = ["onboard", "init", "--env-path", target, "--format", "json"];
    try {
      await run(supportsSetup ? cli! : npx!, supportsSetup ? args : ["--yes", PACKAGE, ...args],
        { ...options, timeout: 330_000 });
    } catch {
      throw new Error("ElevenLabs sign-in didn’t finish. Try again.");
    }
    abort.throwIfAborted();
    const key = savedCredential(target)?.key;
    if (!key) throw new Error("ElevenLabs didn’t authorize a workspace. Try again.");
    if (process.platform === "win32") restrictWindowsAccess(target, "File");
    else chmodSync(target, 0o600);
    const suffix = await workspaceSuffix(key, abort);
    await appendFile(target, `\nSCARLET_ELEVENLABS_SESSION=${randomUUID()}\n`
      + (suffix ? `SCARLET_ELEVENLABS_WORKSPACE_SUFFIX=${suffix}\n` : ""));
    abort.throwIfAborted();
    // Keep any prior working key until the replacement is ready to use.
    await rename(target, credentialFile(ctx));
    notifyConnectionChanged(ctx);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
      .catch(() => ctx.log("[elevenlabs] Couldn’t remove a temporary sign-in folder."));
  }
}
