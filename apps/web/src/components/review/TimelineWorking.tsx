import { useRef } from "react";
import type { Task } from "@scarlet/shared";
import { blurOnPointerClick } from "../../lib/hotkeys";
import { ProgressLine } from "../ui/ProgressLine";
import { Icon } from "../ui/primitives";
import { StepMark } from "./RunBundle";

/** The working video's playback preview has its own place beside the zoom controls. */
export function TimelineRenderProgress({ progress = 0 }: { progress?: number }) {
  const percent = progress > 0 ? Math.min(99, Math.floor(progress * 100)) : undefined;
  return <span className="timeline-render" role="progressbar" aria-label="Rendering timeline" aria-valuenow={percent}
    title="Rendering the timeline for smoother playback">
    <Icon name="monitor" size={13} />
    <span className="timeline-render-label">Rendering timeline</span>
    {percent !== undefined && <span className="timeline-render-percent">{percent}%</span>}
    <ProgressLine progress={percent === undefined ? undefined : percent / 100} />
  </span>;
}

const FLASH_MS = 1200;
const flashTimers = new WeakMap<HTMLElement, number>();

/**
 * The chat or edits-rail row for a request: its own line of what it is doing, not one of a request drawn inside it, or
 * its bubble while it waits its turn.
 */
function chatRowOf(taskId: string): { scroll: HTMLElement; flash: HTMLElement } | undefined {
  const escaped = CSS.escape(taskId);
  const run = document.querySelector<HTMLElement>(`#conversation-panel:not([hidden]) .conversation-turn:not([hidden]) :is([data-run="${escaped}"], [data-queued="${escaped}"])`)
    ?? document.querySelector<HTMLElement>(`#simple-chat :is([data-run="${escaped}"], [data-queued="${escaped}"])`)
    ?? document.querySelector<HTMLElement>(`.review-rail [data-run="${escaped}"]`);
  if (!run) return;
  // In the edits rail, a revision inside a folded Working section lights that section's header instead.
  const foldedSection = run.closest<HTMLElement>(".review-sec-body[hidden]");
  if (foldedSection?.previousElementSibling instanceof HTMLElement) {
    return { scroll: foldedSection.previousElementSibling, flash: foldedSection.previousElementSibling };
  }
  const now = [...run.querySelectorAll<HTMLElement>(".req-now")].find(row => row.closest("[data-run]") === run);
  return { scroll: now ?? run, flash: now ?? run };
}

/** Bring a request into the middle of the chat and light it for a moment. `runId` is its first attempt's. */
export function showRequestInChat(runId: string) {
  const row = chatRowOf(runId);
  if (!row) return;
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  row.scroll.scrollIntoView?.({ block: "center", behavior: still ? "auto" : "smooth" });
  const prev = flashTimers.get(row.flash);
  if (prev !== undefined) window.clearTimeout(prev);
  row.flash.removeAttribute("data-flash");
  void row.flash.offsetWidth;
  row.flash.setAttribute("data-flash", "");
  flashTimers.set(row.flash, window.setTimeout(() => {
    row.flash.removeAttribute("data-flash");
    flashTimers.delete(row.flash);
  }, FLASH_MS));
}

/**
 * Under the timeline, beside the clock, while Scarlet is at work on the video: the chat's turning ring and
 * "Scarlet is editing". A press brings that request into the middle of the chat and lights it for a moment;
 * with several at work, each press goes on to the next.
 */
export function TimelineWorking({ tasks, rootOf = task => task.resumeRootId ?? task.id, onShow }: { tasks: readonly Task[]; onShow?(runId: string): void;
  /** The request an attempt belongs to, by its first attempt (`requestRoots`): the chat names a request's block for it. */
  rootOf?(task: Task): string;
}) {
  const next = useRef(0);
  if (!tasks.length) return null;
  const show = () => {
    const task = tasks[next.current % tasks.length]!;
    next.current += 1;
    // After a pause, a restart or a retry Scarlet works under a later attempt, and the block keeps its first one's name.
    const id = rootOf(task);
    if (onShow) {
      onShow(id);
      requestAnimationFrame(() => showRequestInChat(id));
    } else showRequestInChat(id);
  };
  return <button type="button" className="timeline-working" title="Show in the chat"
    aria-label="Scarlet is editing. Show in the chat" onClick={e => { blurOnPointerClick(e); show(); }}>
    <StepMark state="working" />
    <span className="timeline-working-text">Scarlet is editing</span>
  </button>;
}
