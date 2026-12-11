export const OPEN_SETTINGS_BINDING = "Mod+,";
export const REPORT_PROBLEM_BINDING = "Mod+Shift+B";

/** True on macOS browsers and webviews. */
export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent.includes("Macintosh");
}

/** Split a canonical binding into its modifier names and main key, keeping "+" intact as a key. */
export function parseBinding(binding: string): { mods: string[]; main: string } {
  if (binding.endsWith("+")) return { mods: binding.slice(0, -1).split("+").filter(Boolean), main: "+" };
  const mods = binding.split("+");
  return { mods, main: mods.pop()! };
}

/** Split a canonical binding ("Mod+Shift+L") into OS-friendly keycap labels (["⌘", "⇧", "L"] or ["Ctrl", "Shift", "L"]). */
export function bindingTokens(binding: string | null | undefined, mac = isMacPlatform()): string[] {
  if (!binding) return [];
  const { mods, main } = parseBinding(binding);
  return [...mods, main].map(part => {
    if (part === "Mod") return mac ? "⌘" : "Ctrl";
    if (part === "Alt") return mac ? "⌥" : "Alt";
    if (part === "Shift") return mac ? "⇧" : "Shift";
    if (part === "ArrowLeft") return "←";
    if (part === "ArrowRight") return "→";
    if (part === "ArrowUp") return "↑";
    if (part === "ArrowDown") return "↓";
    if (part === "Escape") return "Esc";
    if (part === "-") return "−";
    return part;
  });
}

/** Compact single-key / short label for review pills (`data-key` and tooltip). */
export function shortKeyLabel(binding: string | null | undefined, mac = isMacPlatform()): string {
  if (!binding) return "";
  if (binding === "Shift+L" && !mac) return "Shift L";
  return bindingTokens(binding, mac).join(mac ? "" : "+");
}
