import { useEffect, useState } from "react";
import { Icon } from "../../components/ui/primitives";
import { activeDevice } from "../../lib/client";
import { fmtBytes } from "../../lib/format";
import { cachedComputer } from "../../lib/linkedDevices";
import { isRunningTranscriptionTask } from "../../lib/transcriptionProgress";
import { useProjectStore } from "../../stores/project";
import { HeaderNotice } from "./HeaderNotice";

/** A different project or computer starts with its own readings and a closed panel. */
export function ComputerProblems() {
  const id = useProjectStore(s => s.current?.id);
  return <ComputerPressure key={`${activeDevice ?? "local"}/${id}`} />;
}

function ComputerPressure() {
  const resources = useProjectStore(s => s.current?.resources);
  const waiting = useProjectStore(s => !!s.current?.resources && !s.current.project.mediaPaused && s.current.tasks.some(task =>
    isRunningTranscriptionTask(task) && !!task.progress?.blockedBy));
  const { disk, memory } = resources ?? {};
  // Smooth only the indicator. Admission, progress and thumbnail retries use every reading.
  const [low, setLow] = useState(false);
  useEffect(() => {
    if (memory === "critical") {
      setLow(true);
      return;
    }
    if (!!memory === low) return;
    const timer = setTimeout(() => setLow(!!memory), memory ? 8_000 : 15_000);
    return () => clearTimeout(timer);
  }, [memory, low]);
  const showMemory = low || memory === "critical";
  if (!showMemory && !disk) return null;
  const label = disk ? showMemory ? "Low disk space and memory" : "Low disk space" : "Low memory";
  const computer = activeDevice ? cachedComputer(activeDevice).name : "this computer";
  const heading = `${label} on ${computer}${disk ? ` · ${fmtBytes(disk.freeBytes)} free` : ""}`;
  const critical = disk?.level === "critical" || memory === "critical";
  const steps: string[] = [];
  if (disk) {
    // Round up so following the advice frees enough space to cross the engine's actual threshold.
    const step = 256 * 1024 ** 2;
    const needed = Math.ceil((disk.criticalBytes - disk.freeBytes) / step) * step;
    steps.push(needed > 0 ? `Free up at least ${fmtBytes(needed)} on the library drive.` : "Free up space on the library drive to avoid delays.");
  }
  if (showMemory) steps.push("Close unused apps to free up memory.");
  if (critical) steps.push(waiting ? "Transcription will resume automatically." : "Waiting jobs resume automatically.");
  return <HeaderNotice className={`computer-problems${critical ? " is-critical" : ""}`} label="Computer problems"
    heading={heading} advice={steps.join(" ")} critical={critical} icon={<Icon name="warning" size={16} />} />;
}
