import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ServerSettings } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { useHostsStore } from "../../stores/hosts";

/** Re-read the visible preferences after import or undo, keeping any unsaved text in place. */
export const SettingsRevision = createContext(0);

/**
 * One engine setting the same for every project, read when shown and saved as chosen. The choice shows at once and
 * goes back to what it was if the engine refuses it. `choose` says whether the engine kept it.
 */
export function useServerSetting<K extends keyof ServerSettings>(key: K) {
  const revision = useContext(SettingsRevision);
  const [value, setValue] = useState<ServerSettings[K] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void computerApi().settings().then(r => {
      if (!current) return;
      setValue(r.settings[key]);
      if (key === "listening" || key === "watching" || key === "imageGeneration" || key === "taskModels") {
        useHostsStore.getState().applyModelSettings(r.settings);
      }
    }).catch(e => { if (current) setError(errorMessage(e)); });
    return () => { current = false; };
  }, [key, revision]);
  // Two choices made one after the other are both on their way: the later one's answer is the one that shows, so the
  // earlier answer never puts back a list without what the later one added.
  const latest = useRef(0);
  const choose = async (next: ServerSettings[K]) => {
    const previous = value;
    const turn = ++latest.current;
    setValue(next);
    setError("");
    setBusy(true);
    try {
      const update: Partial<ServerSettings> = {};
      update[key] = next;
      const savedSettings = (await computerApi().updateSettings(update)).settings;
      const saved = savedSettings[key];
      if (key === "listening" || key === "watching" || key === "imageGeneration" || key === "taskModels") {
        useHostsStore.getState().applyModelSettings(savedSettings);
      }
      if (turn === latest.current) setValue(saved);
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
