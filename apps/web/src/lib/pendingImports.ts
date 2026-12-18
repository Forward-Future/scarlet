import { activeDevice } from "./client";
import { appLog, errorName } from "./appLog";
import { MediaAsset, MediaFolderPath } from "@scarlet/timeline";

/**
 * Imports the editor asked for that haven't finished, kept on this computer so a quit doesn't drop the files
 * still waiting or the one being copied. `source` is an absolute path or an http(s) link. `setsFormat` marks a
 * new project's first files, whose first video gives the project its format. `started` says whether its copy had
 * begun: only such a file can have reached the project before a quit. An entry saved by an older Scarlet has none.
 * `importId` is the file's identity, given as it is chosen: the engine adds a file sent again under it only once.
 */
export interface PendingImport { folder?: string; projectId: string; source: string; at: string; setsFormat?: boolean; started?: boolean; importId?: string; interrupted?: boolean;
  /** How often the engine went away under this file's copy. One saved by an older Scarlet as interrupted has 1. */
  interruptions?: number;
  /** Destination linked computer id when queued via remote FileSends while the local engine was unavailable. */
  destination?: string }

/**
 * How often a copy is begun again after the engine went away under it. Quitting Scarlet is one such time, and so is
 * every restart of the engine, so one is too few: a second quit during the same long copy dropped the file unsaid.
 * A file that takes the engine down every time still stops here.
 */
const INTERRUPTIONS = 5;

const KEY = "scarlet.imports.v1";
/** The files for each computer's projects are a list of their own: a copy of a project has the same id on both. */
const storageKey = (device: string) => KEY + (device ? "." + device : "");

let lastReadFailure: string | undefined;

function read(device: string): PendingImport[] {
  let failure: string | undefined;
  let valid: PendingImport[] = [];
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey(device)) ?? "[]");
    if (!Array.isArray(saved)) failure = "InvalidShape";
    else {
      valid = saved.filter((i): i is PendingImport =>
        !!i && typeof i.projectId === "string" && typeof i.source === "string" && typeof i.at === "string")
        // Only `true` marks a first file. An entry saved with anything else there is still an import to carry on with.
        .map(({ projectId, source, at, setsFormat, started, importId, interrupted, interruptions, destination, folder }) => ({ projectId, source, at,
          ...(folder && MediaFolderPath.safeParse(folder).success && { folder }),
          ...(setsFormat === true && { setsFormat }), ...(interrupted === true && { interrupted: true,
            interruptions: Number.isInteger(interruptions) && interruptions! > 0 ? interruptions : 1 }),
          ...(typeof started === "boolean" && { started }), ...(importId && MediaAsset.shape.importId.safeParse(importId).success && { importId }),
          ...(typeof destination === "string" && destination.trim() && { destination }) }));
      if (valid.length !== saved.length) failure = "InvalidEntry";
    }
  } catch (error) {
    failure = errorName(error);
  }
  if (failure && failure !== lastReadFailure) appLog("import", "queue-read-failed", { name: failure }, { level: "warn" });
  lastReadFailure = failure;
  return valid;
}

function write(list: PendingImport[], project: string, operation: string, device: string) {
  try {
    if (list.length) localStorage.setItem(storageKey(device), JSON.stringify(list));
    else localStorage.removeItem(storageKey(device));
  } catch (error) {
    appLog("import", "queue-persist-failed", { project, operation, count: list.length, name: errorName(error) }, { level: "warn" });
  }
}

/**
 * Save files for this computer, or for the linked one that is their `destination`, with their identities, so every try
 * and every open window sends the engine the same one. One request hands all of a linked computer's files over: made
 * again after its answer got lost, it can't add a file twice. Returns what is saved for the project, by source.
 */
export function addPendingImports(projectId: string, sources: string[], setsFormat = false, destination = "", folders?: Record<string, string>) {
  const list = read(destination);
  const at = new Date().toISOString();
  const saved = new Map(list.filter(i => i.projectId === projectId).map(i => [i.source, i]));
  for (const source of new Set(sources)) {
    let entry = saved.get(source);
    if (!entry) {
      entry = { projectId, source, at, started: false, ...(folders?.[source] && { folder: folders[source] }), ...(setsFormat && { setsFormat }) };
      saved.set(source, entry);
      list.push(entry);
    }
    // An older Scarlet gave a file its identity only as its copy began.
    entry.importId ??= crypto.randomUUID();
    if (destination) Object.assign(entry, { destination, started: true });
  }
  write(list, projectId, "enqueue", destination);
  return saved;
}

/** Its copy begins, so from here on the file can have reached the project before a quit. */
export function markImportStarted(projectId: string, source: string, device = activeDevice) {
  const list = read(device);
  const entry = list.find(i => i.projectId === projectId && i.source === source);
  if (entry && !entry.started) write(list.map(i => i === entry ? { ...i, started: true } : i), projectId, "start", device);
}

/** Keep an interrupted copy to begin again, including after Scarlet itself restarts, until it has been cut off too often. */
export function retryInterruptedImport(projectId: string, source: string, device = activeDevice) {
  const list = read(device);
  const entry = list.find(i => i.projectId === projectId && i.source === source);
  const interruptions = (entry?.interruptions ?? 0) + 1;
  const fields = { project: projectId, import: entry?.importId, interruptions };
  if (!entry || interruptions > INTERRUPTIONS) {
    appLog("import", "retry-exhausted", { ...fields, reason: entry ? "retry-limit" : "missing-entry" }, { level: "warn" });
    return false;
  }
  appLog("import", "interrupted", fields, { level: "warn" });
  write(list.map(i => i === entry ? { ...i, interrupted: true, interruptions } : i), projectId, "interrupt", device);
  return true;
}

export function removePendingImport(projectId: string, source: string, device = activeDevice) {
  removePendingImports(projectId, [source], { device });
}

/** Remove one batch in a single storage write. A first file still setting the format survives a failed save. */
export function removePendingImports(projectId: string, sources: Iterable<string>, { device = activeDevice, keepUnsettledFormat = false } = {}) {
  const done = new Set(sources);
  if (!done.size) return;
  const list = read(device);
  const left = list.filter(i => i.projectId !== projectId || !done.has(i.source) || (keepUnsettledFormat && i.setsFormat));
  if (left.length < list.length) write(left, projectId, "remove", device);
}

/** The project's format is settled, so the files still waiting leave it alone. */
export function clearSetsFormat(projectId: string, device = activeDevice) {
  const list = read(device);
  if (!list.some(i => i.projectId === projectId && i.setsFormat)) return;
  write(list.map(i => i.projectId === projectId ? { ...i, setsFormat: undefined } : i), projectId, "clear-format", device);
}

export function pendingImports(projectId: string, device = activeDevice) {
  return read(device).filter(i => i.projectId === projectId);
}

/** Every project with files still to import. */
export function projectsWithPendingImports(device = activeDevice) {
  return [...new Set(read(device).map(i => i.projectId))];
}

/** Every linked computer with files still to be handed over. */
export function linkedDestinations() {
  try {
    return Object.keys(localStorage).filter(key => key.startsWith(KEY + ".")).map(key => key.slice(KEY.length + 1));
  } catch { return []; /* Storage may be unavailable. */ }
}

export const isLink = (source: string) => /^https?:\/\//i.test(source);
