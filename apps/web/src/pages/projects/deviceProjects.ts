import type { DeviceIdentity, ProjectSummary } from "@scarlet/shared";
import { clientForDevice } from "../../lib/client";
import { changeFileSend } from "../../lib/linkedDevices";
import { emptyFolderMessage, expandDroppedPaths } from "../../lib/expandMediaPaths";
import type { ImportSource } from "../../components/media/importQueue";

export type LibraryProject = ProjectSummary & { device?: DeviceIdentity; offline?: boolean; reconnecting?: boolean };
export const libraryKey = (p:LibraryProject) => (p.device?.id ?? "local") + "/" + p.id;

/** Hand files to this computer's engine, which sends them to the other one while the window carries on. */
export async function addDeviceFiles(device:string,project:string,sources:ImportSource[]) {
  const paths=sources.filter((s):s is string=>typeof s==="string");
  const { files, emptyFolders }=await expandDroppedPaths(paths);
  if (files.length) await changeFileSend("POST","",{destination:device,projectId:project,sources:files});
  // A file with no path on disk can only be sent by the window itself.
  for (const file of sources) if (typeof file!=="string") await clientForDevice(device).uploadMedia(project,file,file.name);
  if (!files.length && emptyFolders.length) throw new Error(emptyFolderMessage(emptyFolders));
}
