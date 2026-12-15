/**
 * The files a page for graphic_render names. The page is drawn from a folder of its own, so each file it names in the
 * task's artifact folder is sent with it, under the address the page will ask for.
 */
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

/** Where a page finds the files it named by their whole address in the task's artifact folder. */
export const TASK_FILES = "task-files";

const FILE_TYPES = "png|jpe?g|webp|gif|svg|avif|woff2?|ttf|otf";

/**
 * The files a page links to by a path relative to it, each once, as a browser reads the link: percent-decoded, and as
 * written when it isn't valid percent-encoding. Links with a scheme and absolute paths are left out.
 */
export function relativeLinks(html: string): string[] {
  const links = new Set<string>();
  for (const match of html.matchAll(/(?:\b(?:src|href)\s*=\s*|url\(\s*)(?:"([^"]*)"|'([^']*)'|([^"')\s>]+))/gi)) {
    const link = asRead(match[1] ?? match[2] ?? match[3] ?? "");
    if (link) links.add(link);
  }
  return [...links];
}

/** Quoted local file names inside inline scripts (e.g. `"shot.png"`), bundled only when the file exists on disk. */
function scriptAssetLinks(html: string): string[] {
  const links = new Set<string>();
  for (const match of html.matchAll(/(?:"([^"\r\n<>]{1,400})"|'([^'\r\n<>]{1,400})'|`([^`\r\n<>]{1,400})`)/g)) {
    const link = asRead(match[1] ?? match[2] ?? match[3] ?? "");
    if (link && new RegExp(`\\.(?:${FILE_TYPES})$`, "i").test(link)) links.add(link);
  }
  return [...links];
}

function asRead(written: string): string | undefined {
  let link = written.trim().split(/[?#]/, 1)[0]!;
  if (!link) return undefined;
  try { link = decodeURIComponent(link); } catch { /* A stray % is part of the file's name. */ }
  return /^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("/") || link.startsWith("\\") ? undefined : link;
}

/** `text` with the task folder's own address, however it is spelled, replaced by the folder its files are sent in. */
export function fromTaskFolder(text: string, folders: readonly string[]): string {
  const spelled = new Set(folders.flatMap(folder => {
    const slashes = folder.replace(/\\/g, "/");
    return [pathToFileURL(folder).href, `file://${slashes.startsWith("/") ? "" : "/"}${slashes}`, folder.replace(/\\/g, "\\\\"), folder, slashes];
  }));
  // The longest first, so a file address is taken whole.
  const any = [...spelled].sort((a, b) => b.length - a.length).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return text.replace(new RegExp(`(?:${any})(?=[/\\\\"'\`)\\s?#]|$)`, "g"), TASK_FILES);
}

/**
 * Every file of the task's artifact folder that `html` names, as the page will ask for it and where it is. `folder` is
 * where the page itself is, inside the artifact folder. A script can keep the folder and the name apart
 * (`FOLDER + "shot.png"`), so each name is also looked for in every folder the page spells.
 */
export function namedFiles(html: string, artifactDir: string, folder = "."): Array<{ name: string; path: string }> {
  const named = new Map<string, string>();
  const add = (name: string) => {
    const link = name.replace(/\\/g, "/");
    const path = link === TASK_FILES || link.startsWith(`${TASK_FILES}/`) ? link.slice(TASK_FILES.length + 1) : posix.join(folder.replace(/\\/g, "/"), link);
    if (path && !path.startsWith("../") && !named.has(link) && existsSync(join(artifactDir, path))) named.set(link, path);
  };
  for (const link of [...relativeLinks(html), ...scriptAssetLinks(html)]) add(link);
  const folders = new Set<string>();
  for (const match of html.matchAll(/["'`]([^"'`\r\n<>]{1,400})["'`]|["'`]([^"'`\r\n<>${}]{1,400})\$\{/g)) {
    const spelled = asRead(match[1] ?? match[2] ?? "")?.replace(/\\/g, "/");
    if (spelled && (spelled.endsWith("/") || spelled.startsWith(TASK_FILES)) && !new RegExp(`\\.(?:${FILE_TYPES})$`, "i").test(spelled)) folders.add(spelled);
  }
  if (folders.size) {
    // From the start of each run of a name's letters, and no longer than a name is: a picture written into the page is one
    // run of hundreds of thousands, and looked at from each letter in turn it held every tool up for minutes.
    const letter = "[^\"'`\\s<>(){}$=,;:?#]";
    const names = new Set([...html.matchAll(new RegExp(`(?<!${letter})${letter}{1,400}\\.(?:${FILE_TYPES})\\b`, "gi"))].map(match => match[0].replace(/^[/\\]+/, "")));
    for (const name of [...names, ...scriptAssetLinks(html)]) for (const each of folders) add(posix.join(each, name));
  }
  return [...named].map(([name, path]) => ({ name, path }));
}
