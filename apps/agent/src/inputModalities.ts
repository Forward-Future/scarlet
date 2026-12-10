/** Ignore unfamiliar metadata without dropping the rest of the catalog entry. */
export function inputModalities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const inputs = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const kind = item.trim().toLowerCase();
    if (kind === "text" || kind === "image" || kind === "audio" || kind === "video") inputs.add(kind);
  }
  return inputs.size ? [...inputs] : undefined;
}
