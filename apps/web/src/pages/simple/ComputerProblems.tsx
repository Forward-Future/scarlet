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

function memorySize(bytes: number) {
  const gb = bytes / 1024 ** 3;
  return gb < 1 ? `${Math.max(1, Math.round(gb * 1024))} MB` : `${Number(gb.toFixed(1))} GB`;
}

function ComputerPressure() {
  const resources = useProjectStore(s => s.current?.resources);
  const waiting = useProjectStore(s => !!s.current?.resources && !s.current.project.mediaPaused && s.current.tasks.some(task =>
    isRunningTranscriptionTask(task) && !!task.progress?.blockedBy));
  // The engine reports a full processor or graphics chip only once it has lasted, so those two show as they come.
  const { disk, memory, memoryUsage, releasedIdleHelpers, processor, graphics } = resources ?? {};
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
  if (!showMemory && !disk && !processor && !graphics) return null;
  const overloaded = processor ? graphics ? "Processor and graphics chip overloaded" : "Processor overloaded"
    : graphics ? "Graphics chip overloaded" : undefined;
  const short = disk ? showMemory && memory ? "Low disk space and memory" : "Low disk space"
    : showMemory && memory ? "Low memory" : undefined;
  const label = [short, overloaded].filter(Boolean).join(" · ") || "Memory";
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
  if (showMemory && !memory) steps.push("Memory is back to normal.");
  if (showMemory && memory) {
    if (memoryUsage) {
      const { scarletBytes, totalBytes } = memoryUsage;
      const percent = Math.round(100 * scarletBytes / totalBytes);
      steps.push(`Scarlet uses about ${memorySize(scarletBytes)} of ${memorySize(totalBytes)} (${percent || "<1"}%).`);
    }
    if (releasedIdleHelpers) steps.push("Scarlet closed idle helpers to free memory.");
  }
  if (processor?.scarletPercent !== undefined) steps.push(`Scarlet uses about ${processor.scarletPercent || "<5"}% of the processor.`);
  if (overloaded || (showMemory && memory && !releasedIdleHelpers)) steps.push("Scarlet is limiting background work.");
  // Closing other apps is no help while Scarlet is the one filling the processor.
  const ownWork = (processor?.scarletPercent ?? 0) >= 50;
  if (showMemory && memory) steps.push("Close unused apps if memory stays low.");
  else if (overloaded) steps.push(ownWork ? "This clears as Scarlet finishes its current work." : "Close unused apps if things feel slow.");
  if (critical) steps.push(waiting ? "Transcription will resume automatically." : "Waiting jobs resume automatically.");
  return <HeaderNotice className={`computer-problems${critical ? " is-critical" : ""}`} label="Computer problems"
    heading={heading} advice={steps.join("\n")} critical={critical} icon={<Icon name="warning" size={16} />} />;
}
