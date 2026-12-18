import { isProjectReference } from "@scarlet/timeline";
import type { DeviceIdentity, LinkedDevicesView, ProjectSummary } from "@scarlet/shared";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { clientForDevice, errorMessage } from "../../lib/client";
import { setTrashMove, useLibraryTrash } from "../../stores/libraryTrash";
import { useProjectStore } from "../../stores/project";
import { closeTrashedTab, tabKey } from "../../stores/projectTabs";
import { peerStatus } from "../../lib/deviceScope";
import { changeFileSend, removeCachedProject } from "../../lib/linkedDevices";
import { expandDroppedPaths, folderMessage, limitedFolderMessage } from "../../lib/expandMediaPaths";
import { refusedFiles } from "../../lib/requestError";

export type LibraryProject = ProjectSummary & { device?: DeviceIdentity; offline?: boolean; reconnecting?: boolean };
export const libraryKey = (p: LibraryProject) => tabKey(p.id, p.device?.id);

export async function trashLibraryProjects(projects: LibraryProject[]) {
  // Reserve the entire selection before waiting for the first computer to answer.
  const moves = new Map(useLibraryTrash.getState().moves);
  const targets = projects.filter(p => {
    const key = libraryKey(p);
    const move = moves.get(key);
    if (move === "moving" || move === "moved") return false;
    moves.set(key, "moving");
    return true;
  });
  if (targets.length) useLibraryTrash.setState({ moves });
  const trashed: Pick<LibraryProject, "id" | "name" | "device">[] = [];
  const failed = new Set<string>();
  for (const p of targets) {
    const key = libraryKey(p);
    try {
      if (p.device) await clientForDevice(p.device.id).deleteProject(p.id);
      else await useProjectStore.getState().deleteProject(p.id);
    } catch (e) {
      // Another window may have moved it first. Only count it as moved if this computer confirms it.
      const missing = e instanceof ScarletApiError && e.status === 404;
      const alreadyTrashed = missing && await clientForDevice(p.device?.id).trash()
        .then(r => r.projects.some(item => item.id === p.id)).catch(() => false);
      if (!alreadyTrashed) {
        setTrashMove(key, { error: `${p.name}: ${missing ? "This project is no longer available." : errorMessage(e)}` });
        failed.add(key);
        continue;
      }
      if (!p.device) void useProjectStore.getState().loadList();
    }
    if (p.device) removeCachedProject(p.device.id, p.id);
    closeTrashedTab(key);
    trashed.push({ id: p.id, name: p.name, device: p.device });
    setTrashMove(key, "moved");
  }
  if (trashed.length) window.dispatchEvent(new Event("scarlet:file-sends"));
  return { trashed, failed };
}

/** The library and sample offer the same destinations, including during startup. */
export function projectComputers(view: LinkedDevicesView | null) {
  const peerDevices = (view?.peers ?? []).filter(d => d.id !== view?.device.id);
  const homes: DeviceIdentity[] = view?.state === "on" && peerDevices.length
    ? [view.device, ...peerDevices.filter(p => peerStatus(p) === "online")] : [];
  const connecting = peerDevices.length > 0 && homes.length <= 1
    && ((view?.state === "starting" && !view.error) || peerDevices.some(p => peerStatus(p) === "reconnecting"));
  return { peerDevices, homes, here: view?.device, connecting };
}

/** An id for each file this computer's engine hasn't answered for yet. */
const handingOver = new Map<string, string>();

/** The engine may have queued files whose answer got lost, so asking again sends the same ids, and no second copy. */
async function handOver(device: string, project: string, sources: string[]) {
  const keys = sources.map(source => JSON.stringify([device, project, source]));
  for (const key of keys) if (!handingOver.has(key)) handingOver.set(key, crypto.randomUUID());
  await changeFileSend("POST", "", { destination: device, projectId: project, sources, importIds: keys.map(key => handingOver.get(key)) });
  for (const key of keys) handingOver.delete(key);
}

/**
 * Hand files to this computer's engine, which sends them to the other one while the window carries on. It takes none
 * while one can't be read: New project stays open for the editor to choose again, and a drop sends the others alone.
 */
export async function addDeviceFiles(device:string,project:string,paths:string[],sendOthers=false) {
  const { files, emptyFolders, limitedFolders } = await expandDroppedPaths(paths);
  const said = folderMessage({ emptyFolders, limitedFolders });
  if (!files.length && said) throw new Error(said);
  const sources = files.filter(file => !isProjectReference(file));
  const unreadable: string[] = [];
  for (let left = sources; left.length;) {
    try {
      await handOver(device, project, left);
      break;
    } catch (error) {
      const refused = refusedFiles(error, left);
      if (!sendOthers || refused.size === left.length) throw error;
      unreadable.push(errorMessage(error));
      left = left.filter(source => !refused.has(source));
    }
  }
  const references = sources.length < files.length ? "Add reference files on the computer that holds the project." : "";
  return [...unreadable, references, limitedFolderMessage(limitedFolders)].filter(Boolean).join(" ");
}
