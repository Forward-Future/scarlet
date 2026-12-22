import { useEffect, useState } from "react";
import { Icon } from "../../components/ui/primitives";
import { activeDevice } from "../../lib/client";
import { fmtBytes, plural } from "../../lib/format";
import { cachedComputer } from "../../lib/linkedDevices";
import { isRunningTranscriptionTask } from "../../lib/transcriptionProgress";
import { useProjectStore } from "../../stores/project";
import { HeaderNotice, type NoticeSection } from "./HeaderNotice";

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

  const memoryActive = showMemory && !!memory;
  const memoryRecovered = showMemory && !memory;
  const overloaded = !!(processor || graphics);
  const freedHelpers = memoryActive && !!releasedIdleHelpers;
  const limiting = overloaded || (memoryActive && !releasedIdleHelpers);
  // Closing other apps is no help while Scarlet is the one filling the processor.
  const ownWork = (processor?.scarletPercent ?? 0) >= 50;
  const sharedCloseApps = !memoryActive && !!processor && !ownWork && !!graphics;
  const critical = disk?.level === "critical" || memory === "critical";
  const computer = activeDevice ? cachedComputer(activeDevice).name : "This computer";
  const resumeLine = waiting ? "Transcription will resume automatically." : "Waiting jobs will resume automatically.";

  const memoryBreakdown = memoryActive && memoryUsage ? (() => {
    const { scarletBytes, totalBytes } = memoryUsage;
    const percent = Math.round(100 * scarletBytes / totalBytes);
    const total = memorySize(totalBytes);
    const share = percent ? `${percent}% of ${total}` : `under 1% of ${total}`;
    return { used: memorySize(scarletBytes), share };
  })() : undefined;
  const memoryShare = memoryBreakdown && `about ${memoryBreakdown.used} (${memoryBreakdown.share})`;
  const memoryShareFull = memoryBreakdown && `about ${memoryBreakdown.used} of memory (${memoryBreakdown.share})`;
  const processorShare = processor?.scarletPercent !== undefined
    ? processor.scarletPercent ? `about ${processor.scarletPercent}%` : "under 5%"
    : undefined;

  const diskAdvice = disk ? (() => {
    // Round up so following the advice frees enough space to cross the engine's actual threshold.
    const step = 256 * 1024 ** 2;
    const needed = Math.ceil((disk.criticalBytes - disk.freeBytes) / step) * step;
    return needed > 0
      ? `Free up at least ${fmtBytes(needed)} on the library drive.`
      : "Free up space on the library drive to avoid delays.";
  })() : undefined;

  const activeCount = Number(!!disk) + Number(memoryActive) + Number(!!processor) + Number(!!graphics);
  const className = `computer-problems${critical ? " is-critical" : ""}`;
  const icon = <Icon name="warning" size={16} />;

  if (activeCount >= 2) {
    const sections: NoticeSection[] = [];
    if (disk && diskAdvice) {
      sections.push({
        title: "Low disk space",
        stat: `${fmtBytes(disk.freeBytes)} free`,
        critical: disk.level === "critical",
        body: diskAdvice,
      });
    }
    if (memoryActive) {
      const parts: string[] = [];
      if (memoryShare && freedHelpers) parts.push(`Scarlet is using ${memoryShare} and closed idle helpers to free memory.`);
      else if (memoryShare) parts.push(`Scarlet is using ${memoryShare}.`);
      else if (freedHelpers) parts.push("Scarlet closed idle helpers to free memory.");
      parts.push("Close unused apps if memory stays low.");
      sections.push({
        title: "Low memory",
        stat: memory === "critical" ? "Critical" : undefined,
        critical: memory === "critical",
        body: parts.join(" "),
      });
    }
    if (processor) {
      const parts: string[] = [];
      if (processorShare) {
        parts.push(ownWork
          ? `Scarlet is using ${processorShare} of it.`
          : `Other apps are using most of it. Scarlet is only using ${processorShare}.`);
      }
      if (ownWork) parts.push("Clears on its own once current work finishes.");
      else if (!memoryActive && !sharedCloseApps) parts.push("Close unused apps if things feel slow.");
      if (!parts.length) parts.push("Running near full capacity.");
      sections.push({ title: "Processor overloaded", body: parts.join(" ") });
    }
    if (graphics) {
      const body = !memoryActive && !processor ? "Close unused apps if things feel slow." : "Running near full capacity.";
      sections.push({ title: "Graphics chip overloaded", body });
    }
    const footer: string[] = [];
    if (memoryRecovered) footer.push("Memory is back to normal.");
    if (limiting) footer.push("Background tasks are slowed down.");
    if (sharedCloseApps) footer.push("Close unused apps if things feel slow.");
    if (critical) footer.push(resumeLine);
    return <HeaderNotice className={className} label="Computer problems" heading={computer}
      subtitle={plural(sections.length, "issue")} sections={sections} footer={footer.join(" ") || undefined}
      critical={critical} icon={icon} />;
  }

  let heading = "Memory is back to normal";
  let subtitle = computer;
  const advice: string[] = [];
  if (disk && diskAdvice) {
    heading = "Low disk space";
    subtitle = `${computer} · ${fmtBytes(disk.freeBytes)} free`;
    if (memoryRecovered) advice.push("Memory is back to normal.");
    advice.push(diskAdvice);
    if (critical) advice.push(resumeLine);
  } else if (memoryActive) {
    heading = "Low memory";
    if (memory === "critical") subtitle = `${computer} · Critical`;
    if (memoryShareFull && freedHelpers) advice.push(`Scarlet is using ${memoryShareFull} and closed idle helpers to free memory.`);
    else if (memoryShareFull) advice.push(`Scarlet is using ${memoryShareFull} and slowing down background tasks.`);
    else if (freedHelpers) advice.push("Scarlet closed idle helpers to free memory.");
    else advice.push("Scarlet is slowing down background tasks for now.");
    advice.push("Close unused apps if memory stays low.");
    if (critical) advice.push(resumeLine);
  } else if (processor) {
    heading = "Processor overloaded";
    if (processorShare && !ownWork) {
      advice.push(`Other apps are using most of the processor. Scarlet is only using ${processorShare}.`);
      if (memoryRecovered) advice.push("Memory is back to normal.");
      advice.push("Background tasks are slowed down. Close unused apps if things feel slow.");
    } else {
      advice.push(processorShare
        ? `Scarlet is using ${processorShare} of the processor and slowing down background tasks.`
        : "Scarlet is slowing down background tasks for now.");
      if (memoryRecovered) advice.push("Memory is back to normal.");
      advice.push(ownWork ? "This clears on its own once current work finishes." : "Close unused apps if things feel slow.");
    }
  } else if (graphics) {
    heading = "Graphics chip overloaded";
    advice.push("Scarlet is slowing down background tasks for now.");
    if (memoryRecovered) advice.push("Memory is back to normal.");
    advice.push("Close unused apps if things feel slow.");
  } else {
    advice.push("This warning will clear shortly.");
  }

  return <HeaderNotice className={className} label="Computer problems" heading={heading}
    subtitle={subtitle} advice={advice} critical={critical} icon={icon} />;
}
