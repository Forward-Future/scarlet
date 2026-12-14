/** Documents the editor can keep in Media and attach to a message without opening them as footage. */
export function isProjectReference(path: string) {
  return !/^https?:\/\//i.test(path) && /\.(pdf|docx|md|txt|svg)$/i.test(path);
}
