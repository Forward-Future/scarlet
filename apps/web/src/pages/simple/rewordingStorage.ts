import { appLog, errorName } from "../../lib/appLog";
import { draftStorageKey, readDraftValue, saveDraftValue } from "../../stores/draftParts";

// Said once a session each: the words are saved as they are typed.
const warned = new Set<string>();
function warnOnce(event: "draft-not-saved" | "draft-unreadable", err: unknown) {
  if (warned.has(event)) return;
  warned.add(event);
  appLog("error", event, { kind: "rewording", name: errorName(err) }, { level: "warn" });
}

/** A queued request and its words as they stand in the box. `left`: the editor closed its conversation with them in it. */
export type Rewording = { id: string; text: string; left?: boolean };

/** Each project keeps its own: rewording a request in one project leaves the words kept for another as they are. */
const legacyRewordingKey = () => draftStorageKey("scarlet.rewording.v1");
const rewordingKey = (projectId: string) => `${legacyRewordingKey()}:${projectId}`;
function readRewording(key: string, projectId: string): Rewording | undefined {
  const saved = JSON.parse(readDraftValue(key) ?? "null") as { projectId?: unknown; id?: unknown; text?: unknown; left?: unknown } | null;
  return saved && saved.projectId === projectId && typeof saved.id === "string" && typeof saved.text === "string"
    ? { id: saved.id, text: saved.text, left: saved.left === true } : undefined;
}
/** The queued request whose words were in the message box when the project was last on screen, with those words. */
export function savedRewording(projectId: string): Rewording | undefined {
  try {
    // Words kept before each project had its own slot are in the one slot all projects shared.
    return readRewording(rewordingKey(projectId), projectId) ?? readRewording(legacyRewordingKey(), projectId);
  } catch (err) {
    warnOnce("draft-unreadable", err);
    return undefined;
  }
}
export function saveRewording(projectId: string, rewording: Rewording | undefined) {
  try {
    saveDraftValue(rewordingKey(projectId), rewording ? JSON.stringify({ projectId, ...rewording }) : null);
    // The shared slot is this project's no longer: its words are in the project's own now, or done with.
    if (readRewording(legacyRewordingKey(), projectId)) saveDraftValue(legacyRewordingKey(), null);
  } catch (err) { warnOnce("draft-not-saved", err); /* Without storage the words last for this session only. */ }
}
