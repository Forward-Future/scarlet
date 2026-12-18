import { AsyncLocalStorage } from "node:async_hooks";

/** Set on what another of the editor's computers asks for (links.ts). It only takes permissions away, so it needs no proof. */
export const PEER_HEADER = "x-scarlet-peer";
/** Set on requests from an approved peer with a different Tailscale owner. Only takes permissions away, so it needs no proof. */
export const EXTERNAL_PEER_HEADER = "x-scarlet-external-peer";

const asking = new AsyncLocalStorage<{ linked: boolean }>();

/** Whether this was asked for on another of the editor's computers: by that computer, or by a run of a request sent from it. */
export const fromLinkedComputer = () => asking.getStore()?.linked ?? false;

export async function askedFrom<T>(linked: boolean, run: () => Promise<T>): Promise<T> {
  const caller = { linked };
  // What the request leaves running, such as a queue it woke, then works for everyone.
  try { return await asking.run(caller, run); } finally { caller.linked = false; }
}

export const peerFileName = (path: string) => path.split(/[\\/]/).pop() ?? "";

/**
 * Fields that say where a file is, and those that say why something didn't work. A `reason` isn't one: it is what a
 * model or the editor wrote about a cut, and a linked window sends a cut's back when the editor moves the cut.
 */
const PLACES = new Set(["path", "savedPath", "source", "lutPath"]);
const WHY = /(?:error|issue|failed|unavailable|unmeasured|problems)$/i;
const ABSOLUTE = /^(?:file:\/\/|~?[\\/]|[a-z]:[\\/])/i;
/**
 * The folders of a full path in a sentence, or all of it when no file's name ends it. Folders can hold spaces and
 * apostrophes, so a path runs to the last slash on its line, or to the closing quote when it follows an opening one.
 * Web addresses, the engine's own and fractions aren't paths.
 */
const FOLDERS = /(?<![\w./\\<-])(?<!:(?=\/\/))(?!\/api\/)(?:file:\/\/|[a-z]\\*:(?=[\\/])|~?(?=[\\/]{1,2}[^\s\\/]+[\\/]))(?:(?<=["“`](?:file:\/\/|[a-z]\\*:|~)?)[^\n"”`]*|[^\n]*)[\\/](?:(?=[^\\/\n"”`]*\.\w)|([^'"”`\n]*?)(?=['"”`\n]|[.,:;)](?:\s|$)|$))/gi;

function withoutFolders(value: unknown): unknown {
  if (typeof value === "string") return value.replace(FOLDERS, (_, folder?: string) => folder === undefined ? "" : "…");
  if (Array.isArray(value)) return value.map(withoutFolders);
  return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutFolders(v)])) : value;
}

/**
 * A linked editor plays media by id and never needs this computer's folders. A path field keeps its file's name (also
 * used to recognize file extensions), and what went wrong keeps its reason. What the editor or a model wrote stays as
 * it is. Never change stored assets.
 */
export function peerMediaValue(key: string, value: unknown): unknown {
  // FFmpeg's own output, for a run on this computer.
  if (key === "errorDetail") return undefined;
  if (WHY.test(key)) return withoutFolders(value);
  if (typeof value === "string") return PLACES.has(key) && ABSOLUTE.test(value) ? peerFileName(value) : value;
  if (!value || typeof value !== "object" || !("type" in value) || typeof value.type !== "string") return value;
  // What a model says in the chat. Its messages have no kind, and its progress notes have this one.
  const kind = "data" in value ? (value.data as { kind?: unknown } | undefined)?.kind : undefined;
  if (value.type === "log" && (!kind || kind === "editor_progress")) return value;
  // A step of a run, a failure in the activity and the notification about one say it in their own fields. No window
  // shows an activity or a notification, so the words the editor or a model wrote in those aren't told apart.
  if (["tool", "log", "error"].includes(value.type) && "text" in value) {
    return { ...value, text: withoutFolders(value.text), ...("data" in value && { data: withoutFolders(value.data) }) };
  }
  if (value.type.endsWith(".failed") && "summary" in value) return { ...value, summary: withoutFolders(value.summary) };
  if (value.type === "notification" && "body" in value) return { ...value, body: withoutFolders(value.body) };
  return value;
}

/** Replies outside the workspace API go directly to a peer. */
export function peerJson(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, peerMediaValue), { status, headers: { "content-type": "application/json" } });
}
