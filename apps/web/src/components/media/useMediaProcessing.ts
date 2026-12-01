import { useRef, useState } from "react";
import { isRunningTranscriptionTask } from "../../lib/transcriptionProgress";
import { isPreparingMedia } from "../../lib/upload";
import { useProjectStore } from "../../stores/project";
import { useSourceCaches } from "./sourceCaches";

export function useMediaProcessing() {
  const projectId = useProjectStore(s => s.current?.id);
  const paused = useProjectStore(s => !!s.current?.project.mediaPaused);
  const media = useProjectStore(s => s.current?.media);
  const tasks = useProjectStore(s => s.current?.tasks);
  const { caches } = useSourceCaches();
  const activeIds = new Set<string>();
  let hasAnonymousTranscription = false;
  for (const m of media ?? []) {
    if (isPreparingMedia(m)) activeIds.add(m.id);
    if (m.kind === "video") {
      const cache = caches.get(m.id);
      if (cache?.state === "caching" || cache?.queued) activeIds.add(m.id);
    }
  }
  for (const t of tasks ?? []) {
    if (!isRunningTranscriptionTask(t)) continue;
    if (t.context.mediaId) activeIds.add(t.context.mediaId);
    else hasAnonymousTranscription = true;
  }
  const activeCount = activeIds.size;
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = paused ? "Resume" : "Pause";
  const working = !paused && (activeCount > 0 || hasAnonymousTranscription);
  const available = paused || working || busy;

  async function toggle(): Promise<boolean> {
    if (!projectId || pending.current) return false;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await useProjectStore.getState().updateProject({ mediaPaused: !paused }, projectId);
      return true;
    } catch {
      setError(`Couldn’t ${label.toLowerCase()} media processing. Try again.`);
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  // `label` is the word inside Media, where the panel says what it is about; `description` says it whole, for a menu.
  return { label, description: `${label} media processing`, icon: paused ? "play" as const : "pause" as const, available, paused, working, activeCount, busy, error, toggle };
}
