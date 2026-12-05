/** Escape both parsers: filter option values first, then the containing graph. */
export function escapeFilterPath(p: string): string {
  const value = p.replace(/[\\':]/g, "\\$&");
  return value.replace(/[\\'[\],;]/g, "\\$&");
}
