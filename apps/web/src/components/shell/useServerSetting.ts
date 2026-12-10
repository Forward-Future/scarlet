import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ServerSettings } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi, sameComputer } from "../../lib/computerApi";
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
  const [value, setValue] = useState<ServerSettings[K] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Prefer the most recent choice over earlier reads and writes still on their way.
  const latest = useRef(0);
  useEffect(() => {
    let current = true;
    const suggestions = key === "promptSuggestions" ? readPromptSuggestions() : undefined;
    const whenAsked = latest.current;
    void computerApi().settings().then(r => {
      if (!current || whenAsked !== latest.current) return;
      setValue(r.settings[key]);
      suggestions?.(r.settings.promptSuggestions);
      applySetting(key, r.settings);
    }).catch(e => { if (current) setError(errorMessage(e)); });
    return () => { current = false; };
  }, [key, revision]);
  const choose = async (next: ServerSettings[K]) => {
    const previous = value;
    const turn = ++latest.current;
    const current = sameComputer();
    setValue(next);
    setError("");
    setBusy(true);
    try {
      const update: Partial<ServerSettings> = {};
      update[key] = next;
      const savedSettings = (await computerApi().updateSettings(update)).settings;
      const saved = savedSettings[key];
      if (turn === latest.current && current()) {
        if (key === "promptSuggestions") setPromptSuggestions(savedSettings.promptSuggestions);
        applySetting(key, savedSettings);
        setValue(saved);
      }
      return true;
    } catch (e) {
      if (turn === latest.current) {
        setValue(previous);
        setError(errorMessage(e));
      }
      return false;
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  };
  return { value, busy, error, choose };
}
