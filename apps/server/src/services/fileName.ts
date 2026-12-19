/** What a file name can't hold on some system: path separators, control characters and the ones Windows reserves. */
const UNSAFE = /[\u0000-\u001f\\/:*?"<>|]+/g;

/** A name with each run of characters a file name can't hold put as `replacement`. */
export function safeFileName(name: string, replacement = " "): string {
  return name.replace(UNSAFE, replacement);
}

/** Controls and marks that reorder text, which could disguise a file's name. */
const HIDDEN = /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
/** Names Windows keeps for devices, whatever extension follows them. */
const DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?=\s*(?:\.|$))/i;

/** Whether `name` collides with a Windows reserved device name. */
export function isWindowsReservedFileName(name: string): boolean {
  return DEVICE.test(name);
}
/** The longest file name Linux takes, in UTF-8 bytes. Windows and macOS take at least as many characters. */
const NAME_BYTES = 255;

function shorten(name: string, bytes: number) {
  const characters = [...name];
  while (Buffer.byteLength(characters.join("")) > bytes) characters.pop();
  return characters.join("").trimEnd();
}

/**
 * An .mp4 name for each mix from a template such as `{project} - {mix}`, valid on Windows, macOS and Linux. Names that
 * a case-insensitive disk would take for the same file get " (2)" and on. Undefined for a template that names a folder
 * or another placeholder.
 */
export function exportFileNames(template: string, project: string, mixes: readonly string[]): string[] | undefined {
  const pattern = template.trim().replace(/\.mp4$/i, "");
  if (!pattern || /[\\/]/.test(pattern) || [...pattern.matchAll(/\{([^{}]*)\}/g)].some(([, name]) => name !== "project" && name !== "mix")) return undefined;
  const taken = new Set<string>();
  return mixes.map(mix => {
    // Filled in one pass, so a project named "{mix}" stays that.
    const filled = pattern.replace(/\{(project|mix)\}/g, (_, name) => name === "mix" ? mix : project);
    const name = safeFileName(filled.normalize("NFC").replace(HIDDEN, "")).replace(/\s+/g, " ").replace(/^[\s.]+|[\s.]+$/g, "").replace(DEVICE, "$&_") || "video";
    for (let n = 1; ; n++) {
      const end = (n > 1 ? ` (${n})` : "") + ".mp4";
      const file = shorten(name, NAME_BYTES - Buffer.byteLength(end)) + end;
      const same = file.toLowerCase().normalize("NFC");
      if (taken.has(same)) continue;
      taken.add(same);
      return file;
    }
  });
}
