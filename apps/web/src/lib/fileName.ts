/** Last path segment across POSIX and Windows separators, falling back to the input string. */
export function fileBaseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}
