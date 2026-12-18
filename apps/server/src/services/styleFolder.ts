/**
 * A style names its own files by where they are: a graphic's page links the logo, the captions name the font. That path
 * is another one on every computer and holds the account's name. So text that is sent has a placeholder for the folder
 * styles are kept in, and text that comes in has this library's.
 */

/** Where the styles' folder goes in text a kit or a style file carries: the maker's own path never leaves their computer. */
const STYLES = "{scarlet-styles}";

/** How a path or a file URL starts. `//` starts an address on the web. */
const ROOT = String.raw`(?:file:\/{2,3}[^\\/\s"'<>]*|[a-z]:|~)?(?!\/\/)(?=[\\/])`;
/** What can come before one. */
const EDGE = String.raw`[\s"'\`“‘„«(\[{<=>:,;|*@–—→•]`;
/**
 * The styles' folder of any library, where one of its styles follows. A style from a linked computer, or made before the
 * library moved, still names its files where they were then. A folder's name can have spaces, so the path starts at the
 * last place one can.
 */
const ANY_STYLES = new RegExp(String.raw`(?<=^|${EDGE})${ROOT}(?:(?!${EDGE}(?:${ROOT}|\/\/))[^"\`<>\n])*?[\\/]{1,2}style-guides(?=[\\/]{1,2}sg_[a-z\d])`, "gi");

export function eachText<T>(value: T, change: (text: string) => string): T {
  if (typeof value === "string") return change(value) as T;
  if (Array.isArray(value)) return value.map(item => eachText(item, change)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, eachText(item, change)])) as T;
  return value;
}

/** A text to send, with the placeholder however it spells the folder. */
export const portableText = (folder: string) => (text: string) => {
  // Most text names no file of a style, and a picture written into a page is long.
  if (!text.includes("style-guides")) return text;
  const slashes = folder.replaceAll("\\", "/");
  return text
    // After a letter it's the end of a longer path: a server's /data/style-guides is how a Mac's ends too.
    .replaceAll(folder, (own, at: number) => /[a-z\d]/i.test(text[at - 1] ?? "") ? own : STYLES)
    .replace(ANY_STYLES, path => /^file:/i.test(path) ? `file://${STYLES}` : STYLES)
    // This library's own goes wherever else it stands, also with no style after it.
    .replaceAll(slashes, STYLES).replaceAll(encodeURI(slashes), STYLES)
    // A Windows path goes on with a backslash. In any other, one escapes a character of the file's name.
    .replace(/\{scarlet-styles\}\\[\\/\w-]*[\\/]/g, path => path.replaceAll("\\", "/"));
};

/** A character that would end a link, as its escape. */
const escaped = (c: string) => `%${c.charCodeAt(0).toString(16)}`;

/**
 * Such a text in this library. A file URL and a link without quotes can't hold a space, so they get the folder with
 * escapes. A link in quotes gets it as it is, except for a quote that would end it.
 */
export const localText = (folder: string) => (text: string) => {
  if (!text.includes(STYLES)) return text;
  const link = encodeURI(folder.replaceAll("\\", "/")).replace(/[?#'()]/g, escaped);
  // file:///Users/…, file:///C:/… and, for a folder on a Windows server, file://server/…
  // A link without quotes names that one so too: //server would be an address on the web.
  const server = link.startsWith("//"), url = `file:${server ? "" : link.startsWith("/") ? "//" : "///"}${link}`;
  return text
    .replaceAll(`file://${STYLES}`, () => url)
    .replace(/(\b(?:src|href)\s*=\s*|url\(\s*)(["']?)\{scarlet-styles\}/gi, (_, lead: string, quote: string) =>
      lead + quote + (quote ? folder.replaceAll(quote, escaped) : server ? url : link))
    .replaceAll(STYLES, () => folder);
};

/** Such a text with a style's files under the ids they have here. `fileId` says which, or nothing for one that isn't here. */
export const renameFiles = (text: string, styleId: string, fileId: (id: string) => string | undefined) =>
  text.replace(/(\{scarlet-styles\}\/+)[\w-]+(\/+assets\/+)([\w-]+)(?=\/)/g, (path, styles: string, assets: string, id: string) => {
    const file = fileId(id);
    return file ? styles + styleId + assets + file : path;
  });
