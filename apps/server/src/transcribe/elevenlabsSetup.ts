import { execFile } from "node:child_process";
import { accessSync, chmodSync, constants, readFileSync, statSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAsset, isSea } from "node:sea";
import { parseEnv, promisify } from "node:util";
import { findOnPath } from "@scarlet/agent";
import { elevenLabsConnectionRevision, ElevenLabsBatchModel, type ElevenLabsTranscriptionSetup } from "@scarlet/shared";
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

function readKey(path: string): string | undefined {
  try { return parseEnv(readFileSync(path, "utf8")).ELEVENLABS_API_KEY?.trim() || undefined; }
  catch { return undefined; }
}

export function elevenLabsCredential(ctx: Ctx) {
  const saved = readKey(credentialFile(ctx));
  return saved ? { key: saved, source: "browser" as const }
    : { key: ctx.env.elevenLabsKey, source: ctx.env.elevenLabsKey ? "environment" as const : "disconnected" as const };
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
  const { source: connection } = elevenLabsCredential(ctx);
  const saved = connection === "browser" ? statSync(credentialFile(ctx), { throwIfNoEntry: false }) : undefined;
  const browserConnectedAt = saved && Math.trunc(saved.mtimeMs);
  const setup = { ...ctx.elevenLabsModels, connection, canSignIn, browserConnectedAt,
    liveDictationAvailable: canSignIn && connection !== "disconnected" && !!ctx.env.elevenLabsLiveModel };
  if (!setup.liveDictationAvailable) return setup;
  const { settings, revision } = ctx.repos.settings.transcriptionPolicy();
  return settings.provider === "elevenlabs" && settings.elevenLabs?.liveDictation
    ? { ...setup, liveDictationRevision: liveDictationRevision(revision, setup) }
    : setup;
}

export function liveDictationRevision(revision: number, setup: Pick<ElevenLabsTranscriptionSetup, "connection" | "browserConnectedAt">) {
  return `${revision}/${elevenLabsConnectionRevision(setup)}`;
}

export function connectElevenLabs(ctx: Ctx): Promise<void> {
  return queueAccountAction(ctx, "connect", () => authorize(ctx));
}

export function disconnectElevenLabs(ctx: Ctx): Promise<void> {
  return queueAccountAction(ctx, "disconnect", async () => {
    const file = credentialFile(ctx);
    const hadSavedSignIn = !!readKey(file);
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
    if (!readKey(target)) throw new Error("ElevenLabs didn’t authorize a workspace. Try again.");
    if (process.platform === "win32") restrictWindowsAccess(target, "File");
    else chmodSync(target, 0o600);
    // Keep any prior working key until the replacement is ready to use.
    await rename(target, credentialFile(ctx));
    notifyConnectionChanged(ctx);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
      .catch(() => ctx.log("[elevenlabs] Couldn’t remove a temporary sign-in folder."));
  }
}
