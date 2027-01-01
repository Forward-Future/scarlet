/** Read a JSON object stored under `key` in localStorage, falling back to `{}` when missing, invalid, or non-object. */
export function readStoredObject<T extends Record<string, unknown>>(key: string): T {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as T : {} as T;
  } catch { return {} as T; }
}
