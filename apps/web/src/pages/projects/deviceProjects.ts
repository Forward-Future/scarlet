import type { DeviceIdentity, ProjectSummary } from "@scarlet/shared";
import { clientForDevice } from "../../lib/client";
import { expandDroppedPaths } from "../../lib/expandMediaPaths";
import type { ImportSource } from "../../components/media/importQueue";
import { isLink } from "../../lib/pendingImports";

export type LibraryProject = ProjectSummary & { device?: Pick<DeviceIdentity,"id"|"name">; offline?: boolean; reconnecting?: boolean };
export const libraryKey = (p:LibraryProject) => (p.device?.id ?? "local") + "/" + p.id;

export async function addDeviceFiles(device:string,project:string,sources:ImportSource[],onProgress?:(fraction:number)=>void) {
  const client=clientForDevice(device);
  const paths=sources.filter((s):s is string=>typeof s==="string");
  const all=[...(await expandDroppedPaths(paths)).files,...sources.filter(s=>typeof s!=="string")];
  for (const [i,file] of all.entries()) {
    if (typeof file === "string") await client.importMedia(project,{...(isLink(file)?{url:file}:{path:file}),importId:crypto.randomUUID()});
    else await client.uploadMedia(project,file,file.name);
    onProgress?.((i+1)/all.length);
  }
}

