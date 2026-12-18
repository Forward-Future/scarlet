import { rememberMediaFolders } from "./mediaFolderIndex";
import { requireVideoTools } from "../../lib/videoTools";
import { create } from "zustand";
import { importLinkFilename, ScarletApiError, type ProjectSummary } from "@scarlet/shared";
import { isProjectReference, type MediaAsset } from "@scarlet/timeline";
import { appLog } from "../../lib/appLog";
import { activeDevice, api, clientForDevice, engineUnavailable, errorMessage, localRequest } from "../../lib/client";
import { expandDroppedPaths, limitedFolderMessage } from "../../lib/expandMediaPaths";
import { canResumeFirstClip, matchAddedClip, resumeFirstClip, type FormatMatch } from "../../lib/firstClipFormat";
import { fileBaseName } from "../../lib/format";
import { changeFileSend } from "../../lib/linkedDevices";
import { addPendingImports, isLink, linkedDestinations, markImportStarted, pendingImports, projectsWithPendingImports, removePendingImport, removePendingImports, retryInterruptedImport, type PendingImport } from "../../lib/pendingImports";
import { projectNotFound, refusedFiles } from "../../lib/requestError";
import { importLocalFile } from "../../lib/upload";
import { addProjectReferences } from "../../pages/projectReferencesApi";
import { useProjectStore } from "../../stores/project";

export interface ImportError {
  id: number;
  name: string;
  error: string;
  /** Matching the project's format to its footage failed, not a file: `name` is no file's. */
  formatOnly?: boolean;
}

/**
 * What the workspace says while Media is closed: the file that didn't come in, or the first and how many more. A failed
 * import never became one of the project's files, so nothing else there names it. Media's list has each one's reason.
 */
export function importProblem(items: readonly ImportError[]): string | undefined {
  const files = items.filter(item => !item.formatOnly);
  if (!files[0]) return items.length ? "Couldn’t match the project’s format to your footage" : undefined;
  return `Couldn’t add ${files[0].name}${files.length > 1 ? ` and ${files.length - 1} more` : ""}`;
}

let seq = 1;

export interface LocalImport {
  projectId: string;
  name: string;
  path: string;
  /** Its place among everything asked for since the queue was last empty, and how many that is: more can join while it waits. */
  position: number;
  total: number;
  checked?: number;
  cancelDownload?: () => void;
}

/**
 * What a source is called while it's added. A link's last part is its name when that reads as a file's, which is
 * how the engine names it; any other link, such as one to Google Drive, goes by the link itself.
 */
export function filename(source: string) {
  if (!isLink(source)) return fileBaseName(source);
  return importLinkFilename(source)?.name ?? source;
}

interface ProjectImports {
  items: ImportError[];
  localImport: LocalImport | null;
  pending: number;
  /** Imports ended since the queue was last empty. */
  ended: number;
}

const empty: ProjectImports = { items: [], localImport: null, pending: 0, ended: 0 };
const useImports = create<Record<string, ProjectImports>>(() => ({}));
const queues = new Map<string, Promise<void>>();
// A lost engine stops every batch queued for that project until a fresh read can resume it.
const disconnected = new Map<string, number>();
/** Imports this session is already working through, so reopening a project doesn't queue them twice. */
const queued = new Set<string>();
// A copy of a project can have the same id on another computer, so both go by the computer as well.
const importKey = (projectId: string, device = activeDevice) => device ? JSON.stringify([device, projectId]) : projectId;
const queueKey = (projectId: string, source: string, device = activeDevice) => JSON.stringify([device, projectId, source]);
const engineOf = (device: string) => device === activeDevice ? api : clientForDevice(device);
/**
 * Files that couldn't be added while the window was on another computer, where nothing can show why. They stay saved,
 * and are tried again once it is back on the computer whose project they are for.
 */
const unseen = new Set<string>();
const leftAlone = (key: string, device: string) => queued.has(key) || (device !== activeDevice && unseen.has(key));
/** Take a file on, unless this session is at it already. */
function reserve(key: string, device: string) {
  if (leftAlone(key, device)) return false;
  queued.add(key);
  unseen.delete(key);
  return true;
}

function update(key: string, change: (state: ProjectImports) => Partial<ProjectImports>) {
  useImports.setState(state => {
    const previous = state[key] ?? empty;
    const project = { ...previous, ...change(previous) };
    // The file being added counts every import waiting behind it, also a link or files added after it began: until
    // their turn that count is the only place Media shows them.
    if (project.localImport) project.localImport = { ...project.localImport, position: project.ended + 1, total: project.ended + project.pending };
    const next = { ...state };
    if (project.pending || project.items.length) next[key] = project;
    else delete next[key];
    return next;
  }, true);
}

function dismiss(key: string, id: number) {
  update(key, state => ({ items: state.items.filter(item => item.id !== id) }));
}

function reportErrors(key: string, entries: Array<Omit<ImportError, "id">>) {
  if (!entries.length) return;
  update(key, state => ({
    items: [...state.items, ...entries.map(entry => ({ ...entry, id: seq++ }))],
  }));
}

/**
 * Hand local paths or links chosen inside a remote project to this computer's engine (`FileSends`) so they send in the
 * background with Pause/Cancel, speed, route, files-on-the-way announcements, and the full-screen sending view on a
 * fresh project — the same path as creating a project on another computer or dropping onto its card.
 */
async function sendRemotePaths(projectId: string, destination: string, paths: string[]) {
  const project = importKey(projectId, destination);
  // They stay saved until the engine answers, and a reconnect or a fresh read of the project carries on with what is saved.
  const unique = [...new Set(paths)].filter(source => reserve(queueKey(projectId, source, destination), destination));
  if (!unique.length) return;
  const saved = addPendingImports(projectId, unique, false, destination);
  appLog("import", "remote-send", { project: projectId, count: unique.length, links: unique.filter(isLink).length });
  update(project, state => ({ pending: state.pending + unique.length }));
  let refused = new Set<string>();
  try {
    await changeFileSend("POST", "", { destination, projectId, sources: unique, importIds: unique.map(source => saved.get(source)!.importId) });
    removePendingImports(projectId, unique, { device: destination });
  } catch (error) {
    if (engineUnavailable(error)) return;
    refused = refusedFiles(error, unique);
    if (destination === activeDevice) {
      removePendingImports(projectId, refused, { device: destination });
      reportErrors(project, [{ name: refused.size === 1 ? filename([...refused][0]!) : `${refused.size} files`, error: errorMessage(error) }]);
    } else for (const source of refused) unseen.add(queueKey(projectId, source, destination));
  } finally {
    for (const source of unique) queued.delete(queueKey(projectId, source, destination));
    update(project, state => ({ pending: Math.max(0, state.pending - unique.length) }));
  }
  // The engine takes none of them while one can't be read. The others are handed over again without it.
  if (refused.size) await sendRemotePaths(projectId, destination, unique.filter(source => !refused.has(source)));
}

/**
 * Each project's queue outlives its screen. Read one original at a time in selection order. `matchFormat` comes
 * with a new project's first files, which are remembered as such so a quit doesn't lose the match. The format
 * waits for all of them: a file stays saved after it arrives until the format is set, and one kept for another try
 * after the engine went away holds the format until a resume brings it in.
 */
export function enqueueImports(projectId: string, sources: string[], matchFormat?: FormatMatch, folders: Record<string, string> = {}, device = activeDevice) {
  if (!sources.length) return Promise.resolve();
  const project = importKey(projectId, device);
  const reference = (source: string) => !isLink(source) && isProjectReference(source);
  if (device) {
    const docs = sources.filter(reference);
    if (docs.length) reportErrors(project, docs.map(path => ({ name: filename(path), error: "Add reference files on the computer that holds the project." })));
    return sendRemotePaths(projectId, device, sources.filter(source => !reference(source)));
  }
  // Asked as each file ends: a tab can take the window to another computer and back while they wait.
  const onScreen = () => device === activeDevice;
  const arrived = new Set<string>(), retrying: string[] = [];
  sources = sources.filter(source => reserve(queueKey(projectId, source, device), device));
  if (!sources.length) return queues.get(project) ?? Promise.resolve();
  // Files by path are remembered until each is in the project, so a quit picks up where it stopped.
  const destinations = { ...folders };
  for (const entry of pendingImports(projectId, device)) if (entry.folder) destinations[entry.source] = entry.folder;
  rememberMediaFolders(projectId, destinations);
  const saved = addPendingImports(projectId, sources, !!matchFormat, undefined, destinations);
  appLog("import", "queued", { project: projectId, count: sources.length, links: sources.filter(isLink).length, first: !!matchFormat });
  update(project, state => ({ pending: state.pending + sources.length }));
  // Reserve the batch before waiting so a project reopen or a second drop cannot enqueue it twice.
  const footage = sources.filter(source => !reference(source));
  const ready = footage.length ? requireVideoTools() : Promise.resolve(true);
  const remaining = [...sources.filter(reference), ...footage];
  const job = (queues.get(project) ?? Promise.resolve()).then(async () => {
    const proceed = await ready;
    while (remaining.length) {
      const source = remaining.shift()!;
      const id = seq++;
      const name = filename(source);
      const download = isLink(source) ? new AbortController() : undefined;
      let keepPending = proceed && disconnected.has(project);
      let failedUnseen = false;
      let expandedCount = 0;
      let wasDirectory = false;
      const fail = (error: string) => {
        if (onScreen()) reportErrors(project, [{ name, error }]);
        else {
          failedUnseen = true;
          unseen.add(queueKey(projectId, source, device));
        }
      };
      try {
        if (!proceed || keepPending) continue;
        // The engine leaves the format to the batch's match, or to another batch's still waiting.
        const deferFormat = !!matchFormat || pendingImports(projectId, device).some(i => i.setsFormat);
        const current: LocalImport = { projectId, name, path: source, position: 1, total: 1 };
        if (download) current.cancelDownload = () => {
          removePendingImport(projectId, source, device);
          download.abort();
          // A download the engine took up again after a restart doesn't end with this window's request.
          void localRequest("DELETE", `/projects/${encodeURIComponent(projectId)}/media/import/${importId}`).catch(() => {});
        };
        update(project, () => ({ localImport: current }));
        const folder = destinations[source];
        if (reference(source)) {
          await addProjectReferences(projectId, [source], folder ?? "");
          continue;
        }
        // Not read from the list again: another window may have finished the file and taken it off.
        const { importId } = saved.get(source)!;
        markImportStarted(projectId, source, device);
        const media = await importLocalFile(projectId, source, checked => update(project, () => ({ localImport: { ...current, checked } })), importId, deferFormat, download?.signal, ...(folder ? [folder] : []));
        if (download) update(project, state => ({ localImport: state.localImport && {
          ...state.localImport, checked: 1, cancelDownload: undefined,
        } }));
        if (onScreen()) useProjectStore.getState().upsertMedia(projectId, media);
        matchFormat?.add(media);
        if (matchFormat) arrived.add(source);
      } catch (error) {
        if (download?.signal.aborted) continue;
        // If a folder path reached the import route directly (e.g. resumed from an older session), expand it in place.
        if (error instanceof ScarletApiError && error.code === "path_is_directory") {
          wasDirectory = true;
          try {
            const expanded = await expandDroppedPaths([source]);
            const fresh = expanded.files.filter(file => file !== source && reserve(queueKey(projectId, file, device), device));
            if (fresh.length) {
              for (const file of fresh) {
                destinations[file] = [destinations[source], expanded.fileFolders?.[file]].filter(Boolean).join("/");
              }
              for (const [file, entry] of addPendingImports(projectId, fresh, !!matchFormat, undefined, destinations)) saved.set(file, entry);
              remaining.unshift(...fresh);
              expandedCount = fresh.length;
            } else if (expanded.emptyFolders.length) {
              fail(`No supported files found in “${name}”.`);
            } else if (expanded.folders === 0) {
              fail(errorMessage(error));
            }
            // What the folder did give is on its way, so it isn't kept for another try as a failed one is.
            if (onScreen()) reportErrors(project, expanded.limitedFolders.map(folder => ({ name: folder.name, error: limitedFolderMessage([folder]) })));
          } catch (expandError) {
            fail(errorMessage(expandError));
          }
          continue;
        }
        if (engineUnavailable(error)) {
          disconnected.set(project, id);
          keepPending = retryInterruptedImport(projectId, source, device);
        }
        if (keepPending) continue;
        if (!(error instanceof DOMException && error.name === "AbortError")) fail(errorMessage(error));
      } finally {
        if (keepPending) retrying.push(source);
        // A first file that arrived stays saved until the format is set, so a quit before then still sets it.
        else if (!failedUnseen && !arrived.has(source)) removePendingImport(projectId, source, device);
        queued.delete(queueKey(projectId, source, device));
        update(project, state => {
          const nextPending = state.pending - 1 + expandedCount;
          return {
            pending: nextPending,
            ended: nextPending > 0 ? state.ended + (wasDirectory ? 0 : 1) : 0,
            localImport: null,
          };
        });
      }
    }
    if (!matchFormat || retrying.length) return;
    let keepArrived = false;
    try {
      await matchFormat.settle();
    } catch (error) {
      if (engineUnavailable(error) || pendingImports(projectId, device).some(i => i.setsFormat)) {
        keepArrived = true;
      } else {
        reportErrors(project, [{ name: "Project format", error: errorMessage(error), formatOnly: true }]);
      }
    } finally {
      if (!keepArrived) removePendingImports(projectId, arrived, { device, keepUnsettledFormat: true });
    }
  }).finally(() => {
    if (queues.get(project) === job) queues.delete(project);
  });
  queues.set(project, job);
  return job;
}

/**
 * Carry on with the imports that were waiting or copying when Scarlet last closed. A file being copied that reached the
 * project just before the quit isn't added twice. A new project's first files still give it its format, so they
 * wait, still saved, until it is on screen to show whether it is still new.
 */
export function resumeImports(projectId: string, media: readonly MediaAsset[], device = activeDevice) {
  const project = importKey(projectId, device);
  disconnected.delete(project);
  // The read can come from the new engine before the old import rejects, or from the old engine
  // before it goes away. Only spend the retry once the engine answers after the failure.
  const running = queues.get(project);
  if (running) void running.then(async () => {
    const interrupted = disconnected.get(project);
    if (interrupted === undefined) return;
    const snapshot = await engineOf(device).media(projectId).catch(() => undefined);
    if (snapshot && disconnected.get(project) === interrupted) return resumeImports(projectId, snapshot.media, device);
  });
  const waiting = pendingImports(projectId, device).filter(i => !leftAlone(queueKey(projectId, i.source, device), device) &&
    (!i.setsFormat || (device === activeDevice && canResumeFirstClip(projectId))));
  // Only a file whose copy had begun can already be in the project. One still waiting its turn is imported, also when
  // a file of the same name from another folder arrived meanwhile.
  const added = (i: PendingImport) => {
    if (i.started === false) return;
    if (i.importId) return media.find(m => m.importId === i.importId);
    // Older queues recorded only the filename and when the file was chosen. A link that arrived before its name was
    // decoded is named as its address spells it.
    const link = isLink(i.source) ? importLinkFilename(i.source) : undefined;
    const name = link?.name ?? filename(i.source);
    return media.find(m => (m.name === name || m.name === link?.encoded) && (m.provenance?.createdAt ?? "") >= i.at);
  };
  const matchFormat = waiting.some(i => i.setsFormat) ? resumeFirstClip(projectId) : undefined;
  const jobs: Promise<void>[] = [];
  const first: string[] = [], later: string[] = [], arrivedFirst: string[] = [], completed: string[] = [];
  let legacy = 0;
  for (const entry of waiting) {
    const asset = added(entry);
    if (asset && !entry.importId) legacy++;
    if (!asset) {
      (entry.setsFormat ? first : later).push(entry.source);
    } else if (entry.setsFormat && matchFormat) {
      // It is in the project and counts with the rest. It stays saved until the format is set: a second quit can
      // interrupt that last step even when the file itself has arrived.
      matchFormat.add(asset);
      queued.add(queueKey(projectId, entry.source, device));
      arrivedFirst.push(entry.source);
    } else {
      completed.push(entry.source);
    }
  }
  removePendingImports(projectId, completed, { device });
  // Only a project's first files set its format. They were chosen before anything added later, so the saved order holds.
  if (waiting.length) appLog("import", "resume", { project: projectId, count: waiting.length, first: first.length,
    replay: first.length + later.length, matched: waiting.length - first.length - later.length, legacy });
  // With every first file already in, the format is set now; otherwise once the rest arrive.
  const firstJob = first.length || !matchFormat ? enqueueImports(projectId, first, matchFormat, {}, device) : matchFormat.settle();
  jobs.push(firstJob.finally(() => {
    removePendingImports(projectId, arrivedFirst, { device, keepUnsettledFormat: true });
    for (const source of arrivedFirst) queued.delete(queueKey(projectId, source, device));
  }), enqueueImports(projectId, later, undefined, {}, device));
  return Promise.all(jobs).then(() => undefined);
}

/** How long the Trash keeps a project. */
const TRASH_MS = 30 * 86_400_000;

/**
 * Let go of files waiting for a project that is gone for good, which every start would ask for again. One that can't be
 * found may still come back: from the Trash, or with its own library while the editor has another one open. So the Trash
 * has to answer without it, and the files to have waited longer than the Trash keeps a project.
 */
async function forgetImports(projectId: string, device: string) {
  const old = pendingImports(projectId, device).filter(i => !i.destination && Date.now() - Date.parse(i.at) > TRASH_MS);
  const trash = old.length ? await engineOf(device).trash().catch(() => undefined) : undefined;
  if (!trash || trash.projects.some(p => p.id === projectId)) return;
  removePendingImports(projectId, old.map(i => i.source), { device });
}

/**
 * Carry on the imports of every project, not only the one on screen: files dropped on a project's card, or left
 * copying when the editor moved to another project, would otherwise wait until that project happened to be opened.
 * This computer's go on while another's project is open, and files for another one are handed over from anywhere.
 */
export async function resumeAllImports() {
  for (const device of new Set([activeDevice, "", ...linkedDestinations()])) await resumeFor(device);
}

async function resumeFor(device: string) {
  for (const projectId of projectsWithPendingImports(device)) {
    const entries = pendingImports(projectId, device);
    const byDest = new Map<string, string[]>();
    let hasLocal = false;
    for (const entry of entries) {
      if (entry.destination) {
        const list = byDest.get(entry.destination) ?? [];
        list.push(entry.source);
        byDest.set(entry.destination, list);
      } else {
        hasLocal = true;
      }
    }
    for (const [destination, sources] of byDest) {
      void sendRemotePaths(projectId, destination, sources);
      // An older Scarlet saved them with this computer's own while Settings was open. They are with the others now.
      if (destination !== device) removePendingImports(projectId, sources, { device });
    }
    if (!hasLocal || (device && device !== activeDevice)) continue;
    // A project in the Trash can't be read. Its files wait, still saved, for it to be put back and opened.
    const read = await engineOf(device).media(projectId).catch((error: unknown) => ({ missing: projectNotFound(error, projectId) }));
    if ("media" in read) void resumeImports(projectId, read.media, device);
    else if (read.missing) await forgetImports(projectId, device);
  }
}

export function useImportCount(projectId: string) {
  return useImports(state => state[importKey(projectId)]?.pending ?? 0);
}

/**
 * Add files to a project. While it is still new, its first video gives it its format, as files chosen with a new
 * project do. The project on screen is read from the store; a card passes its summary.
 */
export function useUploader(projectId: string, summary?: ProjectSummary) {
  const { items, localImport } = useImports(state => state[importKey(projectId)] ?? empty);
  return {
    items, localImport,
    startPaths: async (paths: string[], opts?: { expand?: boolean; folder?: string }) => {
      if (!paths.length) return;
      // A tab can take the window to another project, or another computer's, while a folder is being read.
      const device = activeDevice, project = importKey(projectId, device), dropped = useProjectStore.getState().current;
      // Read as the files are added, so the match sees the project as it is then, or as it was when the editor left it.
      const matchFormat = () => {
        const shown = device === activeDevice ? useProjectStore.getState().current : null;
        const current = shown?.id === projectId ? shown : dropped;
        if (current?.id === projectId) return matchAddedClip(current.project, current.media.some(m => m.kind === "video"), device);
        // The poster is the project's first video. Older engines leave it out, so then any file counts.
        if (summary) return matchAddedClip(summary, summary.poster === undefined ? summary.mediaCount > 0 : !!summary.poster, device);
      };
      const place = (files: string[], nested?: Record<string, string>) => Object.fromEntries(files.map(file =>
        [file, [opts?.folder, nested?.[file]].filter(Boolean).join("/")]));
      if (opts?.expand === false) return enqueueImports(projectId, paths, matchFormat(), place(paths), device);
      try {
        const { files, emptyFolders, limitedFolders, fileFolders } = await expandDroppedPaths(paths);
        reportErrors(project, emptyFolders.map(folder => ({ name: folder.name, error: `No supported files found in “${folder.name}”.` })));
        reportErrors(project, limitedFolders.map(folder => ({ name: folder.name, error: limitedFolderMessage([folder]) })));
        if (files.length) await enqueueImports(projectId, files, matchFormat(), place(files, fileFolders), device);
      } catch (error) {
        reportErrors(project, [{ name: filename(paths[0]!), error: errorMessage(error) }]);
      }
    },
    dismiss: (id: number) => dismiss(importKey(projectId), id),
  };
}
