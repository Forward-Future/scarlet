import type { MediaAsset, Project } from "@scarlet/timeline";

export function indexMediaFolders(project: Project, media: MediaAsset[]) {
  const folders = new Map<string, number>();
  const add = (folder: string, count: number) => {
    let path = "";
    for (const name of folder.split("/")) {
      path = path ? path + "/" + name : name;
      folders.set(path, (folders.get(path) ?? 0) + count);
    }
  };
  for (const folder of project.mediaFolders ?? []) add(folder, 0);
  for (const file of media) if (file.folder) add(file.folder, 1);
  for (const ref of project.referenceFiles ?? []) if (ref.folder) add(ref.folder, 1);
  return [...folders].map(([path, count]) => {
    const last = path.lastIndexOf("/");
    return { path, count, name: path.slice(last + 1), parent: last < 0 ? "" : path.slice(0, last) };
  }).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}
export type MediaFolder = ReturnType<typeof indexMediaFolders>[number];

// A suggested watch is only a shortcut to a confirmation. Keep the dropped source local to this window.
// If two dropped folders share a name, ask the editor to pick the location instead of guessing.
const sources = new Map<string, string | null>();
export function rememberMediaFolders(projectId: string, destinations: Record<string, string>) {
  for (const [file, folder] of Object.entries(destinations)) {
    if (!folder || /^https?:\/\//i.test(file)) continue;
    let dir = file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")));
    const parts = folder.split("/");
    while (dir && parts.length) {
      const boundary = Math.max(dir.lastIndexOf("/"), dir.lastIndexOf("\\"));
      if (dir.slice(boundary + 1) !== parts.at(-1)) break;
      const key = JSON.stringify([projectId, parts.join("/")]);
      sources.set(key, !sources.has(key) || sources.get(key) === dir ? dir : null);
      parts.pop();
      dir = dir.slice(0, boundary);
    }
  }
}
export function sourceFolder(projectId: string, folder: string) {
  return sources.get(JSON.stringify([projectId, folder])) ?? undefined;
}
