import type { Project } from "@scarlet/timeline";
import { activeDevice, localRequest } from "../lib/client";
import { trackSave } from "../lib/pendingSaves";
import { useProjectStore } from "../stores/project";

export { isProjectReference } from "@scarlet/timeline";

async function change(projectId: string, method: string, route: string, body?: unknown) {
  const { project } = await localRequest<{ project: Project }>(method, "/projects/" + encodeURIComponent(projectId) + route, body);
  if (!activeDevice && useProjectStore.getState().current?.id === projectId) {
    useProjectStore.getState().applyEvent({ type: "project.updated", projectId, project });
  }
}

/** The import queue takes only this computer's files for its own projects, also while a tab shows another computer's. */
export async function addProjectReferences(projectId: string, paths: string[], folder: string): Promise<void> {
  await trackSave((async () => {
    for (const path of paths) await change(projectId, "POST", "/references", { path, folder: folder || undefined });
  })());
}

export async function removeProjectReference(projectId: string, id: string) {
  if (activeDevice) throw new Error("Manage reference files on the computer that owns this project.");
  return trackSave(change(projectId, "DELETE", "/references/" + encodeURIComponent(id)));
}
