// Use immutable provider sources for the recording contract and recommendations.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../build/elevenlabs-transcription.json", import.meta.url));
const sourceDir = fileURLToPath(new URL("../build/elevenlabs-sources/", import.meta.url));
// The CLI's published release supplies the recording request contract. The provider's
// transcription guide supplies the recommendation order and the intended uses.
const recordingSource = {
  repository: "elevenlabs/cli",
  revision: "ead96c88e9463d2993fecdb68d0d3d807c0874d5",
  path: "cli/elevenlabs/openapi0.json",
  sha256: "b922d24897b7db3ee0fd5c3abafb54fb1806c706ca98c8efaf54ad600e926e1e",
};
const guideSource = {
  repository: "elevenlabs/skills",
  revision: "19f67eb4da5a6f66466f2f57baf01909d137241f",
  path: "speech-to-text/SKILL.md",
  sha256: "e35f7188c0a2ecd34327b68cff46ef6c58f45712f728ac3b3fadb93aa750e476",
};
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;

function referencedSchema(document, ref) {
  const prefix = "#/components/schemas/";
  if (!ref?.startsWith(prefix)) return undefined;
  return document.components?.schemas?.[ref.slice(prefix.length)];
}

function recordingContract(openapi) {
  const schema = openapi.paths?.["/v1/speech-to-text"]?.post?.requestBody?.content?.["multipart/form-data"]?.schema;
  return (schema?.$ref ? referencedSchema(openapi, schema.$ref) : schema)?.properties;
}

function displayName(id) {
  return id.split(/[_-]+/).filter(Boolean)
    .map(word => /^v\d+$/i.test(word) ? word.toLowerCase() : word[0].toUpperCase() + word.slice(1)).join(" ");
}

export function readCatalog(openapi, guide, realtimeIds) {
  const recording = recordingContract(openapi);
  const recordingIds = recording?.model_id?.enum ?? recording?.model_id?.examples;
  if (!Array.isArray(recordingIds) || !recordingIds.length || recordingIds.length > 32
    || !recordingIds.every(id => typeof id === "string" && idPattern.test(id))
    || !Array.isArray(realtimeIds) || !realtimeIds.length || !realtimeIds.every(id => typeof id === "string" && idPattern.test(id))) {
    throw new Error("Couldn’t read the ElevenLabs transcription contracts");
  }

  const summary = guide.match(/^## Models[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? "";
  const choices = [...summary.matchAll(/^\|\s*`([\w-]+)`\s*\|[^|\r\n]*\|([^|\r\n]+)\|/gm)];
  const descriptions = new Map(choices.map(([, id, bestFor]) => [id, bestFor.trim().slice(0, 200)]));
  const ranked = ids => [...descriptions.keys()].find(id => ids.includes(id));
  const defaultModel = ranked(recordingIds) ?? recording.model_id.default;
  const liveModel = ranked(realtimeIds);
  if (!recordingIds.includes(defaultModel) || !liveModel) throw new Error("Couldn’t identify recommended ElevenLabs transcription choices");

  // The request schema names the choices that support each optional parameter.
  const supports = (field, id) => (recording[field]?.description?.match(/[\w-]+/g) ?? []).includes(id);
  const models = [...new Set([defaultModel, ...recordingIds])].map(id => ({
    id,
    label: displayName(id) || id,
    description: descriptions.get(id),
    numberFormat: supports("numbers_format", id),
    languageHints: supports("secondary_language_codes", id),
  }));
  const family = models[0].label.split(" ")[0];
  const familyLabel = family.length <= 40 && models.every(({ label }) => label.startsWith(family + " ")) ? family : undefined;
  return { models, defaultModel, familyLabel, liveModel };
}

async function writeAtomically(path, data) {
  await mkdir(dirname(path), { recursive: true });
  const staged = path + "." + randomUUID();
  try {
    await writeFile(staged, data, { flag: "wx" });
    await rename(staged, path);
  } finally {
    await rm(staged, { force: true });
  }
}

function defaultSharedCacheDir() {
  if (process.platform === "darwin") return join(homedir(), "Library/Caches/scarlet/elevenlabs-sources");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"), "scarlet/Cache/elevenlabs-sources");
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "scarlet/elevenlabs-sources");
}

async function fetchWithIdleTimeout(fetchSource, url, headers, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), timeoutMs);
  };
  reset();
  try {
    const response = await fetchSource(url, { headers, signal: controller.signal });
    if (!response.ok) throw new Error("HTTP " + response.status);
    reset();
    if (!response.body?.getReader) return Buffer.from(await response.arrayBuffer());
    const reader = response.body.getReader();
    const onAbort = () => { void reader.cancel(controller.signal.reason).catch(() => {}); };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const chunks = [];
      while (true) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) throw controller.signal.reason;
        if (done) break;
        chunks.push(Buffer.from(value));
        reset();
      }
      return Buffer.concat(chunks);
    } finally {
      controller.signal.removeEventListener("abort", onAbort);
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function readPinnedSource(source, { cacheDir, fetchSource = fetch, timeoutMs = 30_000 } = {}) {
  const { repository, revision, path, sha256 } = source;
  const targetCacheDir = cacheDir ?? sourceDir;
  const sharedCacheDir = cacheDir === undefined ? defaultSharedCacheDir() : undefined;
  const cacheFile = join(targetCacheDir, sha256);
  const sharedFile = sharedCacheDir ? join(sharedCacheDir, sha256) : undefined;
  const matches = bytes => createHash("sha256").update(bytes).digest("hex") === sha256;
  const cached = await readFile(cacheFile).catch(() => undefined);
  if (cached && matches(cached)) return cached.toString("utf8");
  if (sharedFile) {
    const shared = await readFile(sharedFile).catch(() => undefined);
    if (shared && matches(shared)) {
      await writeAtomically(cacheFile, shared);
      return shared.toString("utf8");
    }
  }

  const endpoints = [
    ["https://raw.githubusercontent.com/" + repository + "/" + revision + "/" + path],
    ["https://api.github.com/repos/" + repository + "/contents/" + path + "?ref=" + revision,
      { Accept: "application/vnd.github.raw+json" }],
  ];
  const errors = [];
  for (const [url, headers] of endpoints) {
    let bytes;
    try {
      bytes = await fetchWithIdleTimeout(fetchSource, url, headers, timeoutMs);
      if (!matches(bytes)) throw new Error("SHA-256 mismatch");
    } catch (error) {
      errors.push(new Error(url + ": " + error.message));
      continue;
    }
    await writeAtomically(cacheFile, bytes);
    if (sharedFile) await writeAtomically(sharedFile, bytes).catch(() => {});
    return bytes.toString("utf8");
  }
  throw new AggregateError(errors, "Couldn’t retrieve the pinned ElevenLabs source " + path);
}

export async function prepareElevenLabsCatalog({ timeoutMs = 30_000 } = {}) {
  const [openapi, guide, { ElevenLabs }] = await Promise.all([
    readPinnedSource(recordingSource, { timeoutMs }),
    readPinnedSource(guideSource, { timeoutMs }),
    import("@elevenlabs/elevenlabs-js"),
  ]);
  const realtimeIds = Object.values(ElevenLabs.v1SpeechToTextRealtime?.TextToDialogueModelId ?? {});
  const catalog = readCatalog(JSON.parse(openapi), guide, realtimeIds);
  await writeAtomically(file, JSON.stringify(catalog));
  return file;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const optional = process.argv.includes("--optional");
  try {
    await prepareElevenLabsCatalog(optional ? { timeoutMs: 5000 } : {});
  } catch (error) {
    if (!optional) throw error;
    console.warn("[elevenlabs] Couldn’t prepare the transcription catalog for development:", error.message);
  }
}
