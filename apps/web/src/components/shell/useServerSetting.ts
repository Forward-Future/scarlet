import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ServerSettings } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { sameComputer } from "../../lib/computerApi";
import { lastSettings, readSettings, saveSettings } from "../../lib/settingsSaves";
import { useHostsStore } from "../../stores/hosts";
import { readPromptSuggestions, setPromptSuggestions } from "../../stores/ui";

/** Re-read the visible preferences after import or undo, keeping any unsaved text in place. */
export const SettingsRevision = createContext(0);

function applySetting(key: keyof ServerSettings, settings: ServerSettings) {
  if (key === "listening" || key === "watching" || key === "imageGeneration" || key === "taskModels") {
    useHostsStore.getState().applyModelSettings(settings);
  }
}

/**
 * One engine setting the same for every project, read when shown and saved as chosen. The choice shows at once and
 * goes back to what it was if the engine refuses it. `choose` says whether the engine kept it.
 */
export function useServerSetting<K extends keyof ServerSettings>(key: K) {
  const revision = useContext(SettingsRevision);
  const [value, setValue] = useState<ServerSettings[K] | null>(() => lastSettings()?.settings[key] ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The next read that works clears this one. Why a save failed stays until another choice.
  const [readError, setReadError] = useState("");
  // Prefer the most recent choice over earlier reads and writes still on their way.
  const latest = useRef(0);
  const confirmed = useRef<ServerSettings[K] | null>(value);
  useEffect(() => {
    let current = true;
    const suggestions = key === "promptSuggestions" ? readPromptSuggestions() : undefined;
    const whenAsked = latest.current;
    void readSettings().then(r => {
      if (!current || whenAsked !== latest.current) return;
      setReadError("");
      confirmed.current = r.settings[key];
      setValue(r.settings[key]);
      suggestions?.(r.settings.promptSuggestions);
      applySetting(key, r.settings);
    }).catch(e => { if (current && whenAsked === latest.current) setReadError(errorMessage(e)); });
    return () => { current = false; };
  }, [key, revision]);
  // A linked list may have changed since it was shown. Replay only the editor's operation on the latest list.
  const choose = async (next: ServerSettings[K], edit?: (current: ServerSettings[K]) => ServerSettings[K]) => {
    const turn = ++latest.current;
    const current = sameComputer();
    setValue(next);
    setError("");
    setReadError("");
    setBusy(true);
    try {
      const update: Partial<ServerSettings> = {};
      update[key] = next;
      const savedSettings = (await saveSettings(edit ? settings => ({ ...update, [key]: edit(settings[key]) }) : update)).settings;
      const saved = savedSettings[key];
      confirmed.current = saved;
      if (current()) {
        if (key === "promptSuggestions") setPromptSuggestions(savedSettings.promptSuggestions);
        applySetting(key, savedSettings);
        if (turn === latest.current) setValue(saved);
      }
      return true;
    } catch (e) {
      if (turn === latest.current) {
        setValue(confirmed.current);
        setError(errorMessage(e));
      }
      return false;
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  };
  // A single save can restore a group of settings. Older reads must not undo any part of it.
  const accept = (settings: ServerSettings) => {
    latest.current++;
    confirmed.current = settings[key];
    setValue(settings[key]);
    setError("");
    setReadError("");
    setBusy(false);
  };
  return { value, busy, error: error || readError, choose, accept };
}
