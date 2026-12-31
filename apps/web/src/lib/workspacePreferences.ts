import { desktop } from "./desktop";
import { flushSaves, trackSave } from "./pendingSaves";

// A release can open with a fresh webview storage area. Keep a local safety copy alongside
// native shortcuts, restricted to editor choices and drafts. Never copy the whole origin,
// temporary grants, paths queued for import, access tokens or commands waiting to run.
const exact = new Set([
  "captionFormat", "conversationsWidth", "exportQuality", "exportStarShown", "firstEditHint",
  "firstEditResultDismissed", "interfaceZoom", "lastPlace", "lastProject", "modelPicker.v1", "newProjectDevice", "playerMuted",
  "projectDeviceFilter", "projectTabs", "projectView", "reviewBarAssetColor", "reviewGraphics", "revisionNotices.v1",
  "sdrPreview", "showProjectTabs", "showReviewBar",
  "signInLater", "simpleTranscriptWidth", "skillSuggestionsDismissed", "speedUpRate",
]);
const scoped = [
  "conversations.", "doneOpen.v1/", "export.v1/", "learningRule.v1/", "learnMessage.v1/", "linkedExport.",
  "need-numbers.v1/", "openLists.v1:", "reviewHistory.v1/", "skillDraft.v1/", "skillMessage.v1/",
  "styleMessage.v1/", "timelineZoom.v1/", "versionPlaces.v1/", "youtubeDraft.v1/",
];
const marker = "scarlet.workspaceInitialized.v1";
function included(key: string) {
  if (!key.startsWith("scarlet.")) return false;
  const name = key.slice("scarlet.".length);
  return exact.has(name) || scoped.some(prefix => name.startsWith(prefix))
    || /^(?:drafts|draft\.(?:marks|tool|media|files)|rewording)\.v1(?:\.[a-f0-9-]{36})?(?::.+)?$/.test(name);
}

function snapshot() {
  const entries: Record<string, string> = {};
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key || !included(key)) continue;
    const value = localStorage.getItem(key);
    if (value !== null) entries[key] = value;
  }
  return entries;
}

/** Run before restoring the project address or importing any store that reads its initial value. */
export async function restoreWorkspacePreferences() {
  try {
    if (localStorage.getItem(marker)) return;
    // A profile from an older build is already authoritative. An intentionally cleared
    // draft must never reappear just because its key is absent in a returning window.
    if (!Object.keys(snapshot()).length) {
      const saved = await desktop.loadWorkspacePreferences();
      if (saved) for (const [key, value] of Object.entries(saved)) {
        if (included(key) && typeof value === "string" && localStorage.getItem(key) === null) {
          localStorage.setItem(key, value);
        }
      }
    }
    localStorage.setItem(marker, "1");
  } catch { /* An unreadable copy must never block the editor from opening. */ }
}

type Preferences = Record<string, string>;
let lastCopy: Preferences | undefined;

/** The native quit check polls while writes settle. Include any text changed while it was waiting. */
export function saveBeforeClosing(start: boolean) {
  if (start) lastCopy = undefined;
  const status = flushSaves(start);
  if (status !== "ready") return status;
  try {
    const next = snapshot();
    if (lastCopy && Object.keys(lastCopy).length === Object.keys(next).length
      && Object.keys(next).every(key => lastCopy![key] === next[key])) return "ready";
    lastCopy = next;
    trackSave(desktop.saveWorkspacePreferences(next));
    return "saving";
  } catch { return "failed"; }
}
