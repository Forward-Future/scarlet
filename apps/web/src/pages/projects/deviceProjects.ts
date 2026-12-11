import type { DeviceIdentity, LinkedDevicesView, ProjectSummary } from "@scarlet/shared";
import { clientForDevice } from "../../lib/client";
import { useProjectStore } from "../../stores/project";
import { closeTrashedTab, tabKey } from "../../stores/projectTabs";
import { peerStatus } from "../../lib/deviceScope";
import { changeFileSend } from "../../lib/linkedDevices";
import { emptyFolderMessage, expandDroppedPaths } from "../../lib/expandMediaPaths";

export type LibraryProject = ProjectSummary & { device?: DeviceIdentity; offline?: boolean; reconnecting?: boolean };
export const libraryKey = (p: LibraryProject) => tabKey(p.id, p.device?.id);

export async function trashLibraryProject(project: LibraryProject) {
  if (project.device) await clientForDevice(project.device.id).deleteProject(project.id);
  else await useProjectStore.getState().deleteProject(project.id);
  closeTrashedTab(libraryKey(project));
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

/** Hand files to this computer's engine, which sends them to the other one while the window carries on. */
export async function addDeviceFiles(device:string,project:string,paths:string[]) {
  const { files, emptyFolders }=await expandDroppedPaths(paths);
  if (files.length) await changeFileSend("POST","",{destination:device,projectId:project,sources:files});
  if (!files.length && emptyFolders.length) throw new Error(emptyFolderMessage(emptyFolders));
}
