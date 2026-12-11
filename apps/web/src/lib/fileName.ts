/** Last path segment across POSIX and Windows separators, falling back to the input string. */
export function fileBaseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

/** Show right-to-left names naturally. Expose direction overrides and line breaks that could disguise a path. */
export function visibleName(value: string) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}
