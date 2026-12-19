import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, extname } from "node:path";
import { promisify } from "node:util";
import { forbidden } from "../errors.js";
import { VIDEO_EXTENSIONS } from "./folderMedia.js";
import { approveImmichFolder, validImmichPath, type ImmichFolder } from "./immichOriginal.js";
import { isInsideDir, samePathKey } from "./videoFolderScan.js";

type Table = { platform: "darwin" | "linux"; text: string };
type ReadMounts = () => Promise<Table | undefined>;
type Drive = { root: string; share: string; identity: string };
type Mapping = { drive: Drive; serverFolder: string; paths: Set<string>; revision: string };
const mapping = Symbol("mount mapping");
// Only the random id, local volume label and candidate count belong in the picker.
export type ImmichMount = Readonly<{ id: string; label: string; count: number; [mapping]: Mapping }>;

const systemMounts: ReadMounts = async () => {
  const platform = process.platform;
  if (platform === "darwin") {
    const { stdout } = await promisify(execFile)("/sbin/mount", ["-t", "smbfs,nfs"], { timeout: 3_000, maxBuffer: 512 * 1024 });
    return { platform, text: stdout };
  }
  if (platform === "linux") return { platform, text: await readFile("/proc/self/mountinfo", "utf8") };
};

const digest = (s: string) => createHash("sha256").update(s).digest("hex");

// Keep the source (which may contain SMB credentials) and mount options out of every result and error.
function parseDrive(line: string, platform: Table["platform"]): Drive | undefined {
  let source: string, root: string, type: string;
  if (platform === "darwin") {
    const match = /^(.+) on (\/.+) \((smbfs|nfs)(?:, [^)]*)?\)$/.exec(line);
    if (!match || match[1]!.includes(" on ")) return;
    source = match[1]!;
    root = match[2]!;
    type = match[3]!;
  } else {
    // mountinfo escapes whitespace and backslashes as octal. Ignore bind mounts of subdirectories.
    const [left, right] = line.split(" - ");
    const fields = left?.split(" ");
    const [fs, remote] = right?.split(" ") ?? [];
    if (!fields?.[4] || fields[3] !== "/" || !fs || !remote || !/^(cifs|smb3|nfs|nfs4)$/.test(fs)) return;
    source = remote.replaceAll("\\040", " ");
    root = fields[4].replaceAll("\\040", " ");
    type = fs;
  }
  if (!root.startsWith("/") || !validImmichPath(root) || /[@\ufffd]/.test(root)) return;
  let share = type.startsWith("nfs")
    ? /^(?:\[[^\]]+\]|[^/:]+):\/(?:[^/]+\/)*([^/]+)$/.exec(source)?.[1]
    : /^\/\/[^/]+\/([^/]+)$/.exec(source)?.[1];
  if (!share) return;
  if (type === "smbfs") {
    try { share = decodeURIComponent(share); } catch { return; }
  }
  if (share.includes("/") || !validImmichPath(share)) return;
  return { root, share, identity: digest(line) };
}

function overlaps(root: string, library: string) {
  const a = samePathKey(root.normalize());
  const b = samePathKey(library.normalize());
  return isInsideDir(a, b) || isInsideDir(b, a);
}

// Align one entire share name and retain every component below it. The one supported container
// alias is Immich's own data root, limited to its two original-media trees on an "immich" share.
function matchPath(drives: Drive[], path: string) {
  const folders = path.split("/").slice(0, -1);
  if (folders.length > 64) return;
  const managed = /^(\/data|upload)\/(?:library|upload)\//.exec(path)?.[1];
  let match: { drive: Drive; serverFolder: string } | undefined;
  for (const drive of drives) {
    const index = folders.indexOf(drive.share);
    const alias = drive.share.toLowerCase() === "immich" && managed;
    if (index < 0 && !alias) continue;
    if (match || index !== folders.lastIndexOf(drive.share) || (index >= 0 && alias)) return;
    match = { drive, serverFolder: alias || folders.slice(0, index + 1).join("/") };
  }
  return match;
}

/** Reading the system mount table does not require opening, listing or probing a mounted folder. */
export async function suggestImmichMounts(
  videos: readonly { originalPath?: string; checksum?: string }[], libraryRoot: string, readMounts: ReadMounts = systemMounts,
): Promise<ImmichMount[]> {
  const table = await readMounts().catch(() => undefined);
  if (!table) return [];
  const drives = table.text.split("\n").map(line => parseDrive(line, table.platform)).filter(d => d !== undefined);
  const revision = digest(table.text);
  // A local volume label is all the editor sees. Never offer two interpretations of that label.
  const labelKey = (drive: Drive) => basename(drive.root).normalize().toLowerCase();
  const groups = new Map<string, Mapping | null>();
  const labels = new Set<string>();
  for (const drive of drives) {
    const key = labelKey(drive);
    if (labels.has(key)) groups.set(key, null);
    labels.add(key);
  }
  for (const { originalPath: path, checksum } of videos) {
    if (!path || !checksum || !/^[A-Za-z0-9+/]{27}=$/.test(checksum) ||
        !validImmichPath(path) || !VIDEO_EXTENSIONS.has(extname(path).toLowerCase())) continue;
    const match = matchPath(drives, path);
    if (!match || overlaps(match.drive.root, libraryRoot)) continue;
    const key = labelKey(match.drive);
    const group = groups.get(key);
    if (group === null) continue;
    if (!group) groups.set(key, { ...match, paths: new Set([path]), revision });
    else if (group.serverFolder === match.serverFolder) group.paths.add(path);
    else groups.set(key, null);
  }
  return [...groups.values()].filter(group => group !== null).map(group => ({
    id: randomUUID(), label: basename(group.drive.root), count: group.paths.size, [mapping]: group,
  }));
}

export async function approveImmichMount(
  mount: ImmichMount, libraryRoot: string, readMounts: ReadMounts = systemMounts,
): Promise<ImmichFolder> {
  const { drive, serverFolder, paths, revision } = mount[mapping];
  const checkTable = async () => {
    const table = await readMounts().catch(() => undefined);
    if (!table || revision !== digest(table.text)) throw forbidden("Network drives changed. Refresh the album.");
  };
  await checkTable();
  const library = await realpath(libraryRoot).catch(() => undefined);
  if (!library || overlaps(drive.root, library)) throw forbidden("This drive overlaps Scarlet’s library.");
  const folder = await approveImmichFolder(drive.root, serverFolder);
  await checkTable();
  return { ...folder, mount: { identity: drive.identity, paths } };
}

/** Approval lasts for one connection. Recompute the unambiguous paths for each new album. */
export async function reuseImmichMount(
  folder: ImmichFolder, mount: ImmichMount, libraryRoot: string, readMounts: ReadMounts = systemMounts,
): Promise<ImmichFolder | undefined> {
  const { drive, serverFolder } = mount[mapping];
  if (folder.mount?.identity !== drive.identity || folder.root !== drive.root || folder.serverFolder !== serverFolder) return;
  const refreshed = await approveImmichMount(mount, libraryRoot, readMounts).catch(() => undefined);
  if (refreshed?.dev === folder.dev && refreshed.ino === folder.ino) return refreshed;
}
