import { ConversationButton, editConversation, WorkingStep, useConversationListRef, type ConversationList } from "./Conversations";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ThreadEdit } from "@scarlet/shared";
import { showRequestInChat } from "../../components/review/TimelineWorking";
import { recordRevisionReceipt, useRevisionReceipt } from "../../lib/revisionNotices";
import { AimRow, AimWords } from "../../components/review/AimRow";
import { EditVersion, RejectedMark } from "../../components/review/ThreadEdits";
import { ChatRail } from "../../components/shell/ChatRail";
import { Icon } from "../../components/ui/primitives";
import { clock as clockLabel } from "../../lib/format";
import { keyboardFocused } from "../../lib/focusRing";
import { editKey, unkeepEdits } from "../../lib/keptEdits";
import { recordUndo } from "../../lib/undo";
import { isWorkingTask } from "../../lib/taskRun";
import { useArrivingRows, useLeavingRows } from "./lowRiskFold";
import { useProjectStore } from "../../stores/project";
import { doneInTimelineOrder, type RailSection, type RailStore, type SafeEditsSort, type UnifiedRailRow } from "./railStore";
import { letGo, type HoveredReviewRow, type Nest } from "./types";
import { WorkingElapsed } from "./WorkingElapsed";
import { WorkSpin } from "./WorkSpin";

/**
 * The column of edits between the chat and the video, for the whole video (the editor chose it on 2026-11-24, as
 * T3 Code lists its threads). Every section (Needs review, Low risk, Working, Done) is one unified list sorted by video
 * time — never stacked by chat request — and follow-up requests that modify the same edit combine into one row.
 */
/** The narrowest the edits column can be dragged to while keeping times, words, and amounts legible. */
export const REVIEW_RAIL_MIN = 220;
/**
 * Default width of the chat and of the edits column before the user drags either divider: the two start equal,
 * sharing the room the chat and the column used to take together, never under the chat's 320px.
 */
export const sideRailWidth = (available: number) => Math.round(Math.max(320, Math.min(400, available * 0.27)));
/** What Keep safe edits says it does, on hover and to screen readers. */
const doneLabel = (count: number) => count === 1 ? "Keep the safe edit" : `Keep all ${count} safe edits`;

const ROW_SELECTOR = "button.simple-edit, .simple-pass-list > li > button";
const TIP_DELAY_MS = 180;
const TIP_WARM_MS = 250;
const COUNT_BUMP_MS = 750;

const SECTION_LABELS: Record<RailSection, string> = {
  you: "Edits that need you",
  low: "Safe edits",
  working: "With Scarlet",
  done: "Decided",
};

interface RowTooltip {
  row: HTMLButtonElement;
  text: string;
  meta?: string;
  detail?: string;
  left: number;
  top?: number;
  bottom?: number;
}

function tooltipFor(row: HTMLButtonElement): RowTooltip | null {
  const words = row.querySelector<HTMLElement>(".simple-edit-words, .simple-pass-words");
  const text = (row.dataset.rowTip ?? words?.textContent ?? "").trim();
  if (!text) return null;
  const baseMeta = row.dataset.rowMeta?.trim() || undefined;
  const elapsed = row.querySelector(".review-work-elapsed-time")?.textContent?.trim() || undefined;
  const meta = [baseMeta, elapsed].filter(Boolean).join(" · ") || undefined;
  const detail = row.querySelector(".review-work-step")?.textContent?.trim() || row.dataset.rowDetail?.trim() || undefined;
  const rowRect = row.getBoundingClientRect();
  const anchorRect = (words ?? row).getBoundingClientRect();
  const left = Math.max(8, Math.round(anchorRect.left));
  const below = rowRect.top < 76;
  return {
    row,
    text,
    meta: meta && meta !== text ? meta : undefined,
    detail: detail && detail !== text && detail !== meta ? detail : undefined,
    left,
    ...(below ? { top: Math.round(rowRect.bottom + 6) } : { bottom: Math.round(window.innerHeight - rowRect.top + 6) }),
  };
}

function InterruptedConversation({ projectId, notice, label, opened, asks, open }: {
  projectId: string; notice: NonNullable<Nest["interruption"]>; label: string; opened: boolean; asks: boolean;
  open(id: string, button: HTMLButtonElement): void;
}) {
  const receipt = useRevisionReceipt(projectId, notice.taskId);
  const requested = useRef(false);
  useEffect(() => {
    if (!opened || !requested.current) return;
    requested.current = false;
    showRequestInChat(notice.root);
    recordRevisionReceipt(projectId, notice.taskId, { read: true });
  }, [opened, projectId, notice.root, notice.taskId]);
  const reason = receipt?.read ? (asks ? "Needs your answer" : undefined)
    : receipt?.conflict ? "Couldn’t undo" : "Request interrupted";
  return <button type="button" data-undo-notice={!receipt?.read || undefined}
    title={reason ? `${reason} · Open conversation` : "Open conversation"}
    aria-label={`Open conversation for ${label}${reason ? ", " + reason : ""}`}
    aria-controls="conversation-panel" aria-expanded={opened}
    onClick={event => { requested.current = true; open(notice.threadId, event.currentTarget); }}>
    <Icon name="chat" size={15} />
  </button>;
}

function ReviewPoster({ src, chat, kept }: { src?: string; chat?: boolean; kept?: boolean }) {
  const [failed, setFailed] = useState<string>();
  return <span className="review-poster" aria-hidden="true">
    <Icon name={chat ? "chat" : "film"} size={19} />
    {src && failed !== src && <img src={src} loading="lazy" alt=""
      onLoad={e => { e.currentTarget.dataset.loaded = ""; }}
      onError={() => setFailed(src)} />}
    {kept && <span className="review-poster-kept"><Icon name="check" size={22} /></span>}
  </span>;
}

export function ReviewRail({ conversations, projectId, store, open, onOpen, lowSort, onLowSort, selected, spotlightRows, quietWorking = false, onDoneLow, onStopWorking, onHover, compact = false, reserve = 0, hidden = false }: {
  projectId: string;
  conversations?: ConversationList;
  store: RailStore;
  open: { working: boolean; done: boolean; low?: boolean };
  onOpen(section: "working" | "done" | "low", open: boolean): void;
  /** Sort order for Safe edits ("time" default: pure timeline order; "request": newest request first). */
  lowSort?: SafeEditsSort;
  onLowSort?(sort: SafeEditsSort): void;
  /** What is open on the card, so its row is kept in view. */
  selected?: string;
  /** Rows highlighted after clicking a multi-edit chat reply pill. */
  spotlightRows?: ReadonlySet<string>;
  /** The open edit's row in Working has been lit a moment: it stops standing out, and the edit stays open. */
  quietWorking?: boolean;
  /** Keep all confident edits at once. */
  onDoneLow?(): void;
  /** Stop active edits or remove queued edits for one row in Working. */
  onStopWorking?(taskIds: readonly string[], queuedOnly?: boolean): void;
  /** Light the timeline's marker while hovering a row. */
  onHover?(time?: number, target?: HoveredReviewRow): void;
  compact?: boolean;
  /** Out of sight while Notes mode is on: it keeps its place and state for the way back. */
  hidden?: boolean;
  /** Extra horizontal room to keep free beyond the player's minimum (e.g. an open Transcript column). */
  reserve?: number;
}) {
  // A row pressed in Working stays lit: the editor chose it there.
  const [pressedInWorking, setPressedInWorking] = useState<string>();
  useEffect(() => { if (!quietWorking) setPressedInWorking(undefined); }, [quietWorking]);
  useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  store.setLowOpen(!conversations && !!open.low);
  const doneOpen = open.done;
  store.setDoneOpen(doneOpen);
  if (lowSort !== undefined) store.setLowSort(lowSort, false);
  const activeLowSort = lowSort ?? store.getLowSort();
  const paused = useProjectStore(s => s.current?.id === projectId ? !!s.current.project.editingPaused : false);
  const { host, remember } = useConversationListRef(conversations?.selected, conversations?.rows);
  const openConversation = (id: string, button: HTMLButtonElement, row?: UnifiedRailRow) => {
    remember(button);
    conversations?.open(id, row);
  };
  useLeavingRows(host);
  useArrivingRows(host);
  const tipEl = useRef<HTMLDivElement>(null);
  const tipId = useId();
  const [tip, setTip] = useState<RowTooltip | null>(null);
  const [tipLeft, setTipLeft] = useState<number | null>(null);
  const view = store.view();
  const { optional, pastHour, display } = view;
  const sections = display.sections;
  const conversationRows = (section: "you" | "working" | "done") => conversations?.rows
    .filter(r => r.section === section && (r.answer || !sections.you.some(edit => edit.threadId === r.thread.id && edit.asks)))
    .map(r => {
      // A request with no edit row of its own says what Scarlet is on, as every other row in Working does.
      const active = section === "working" ? r.thread.active : undefined;
      const busy = section === "working" && (!active || isWorkingTask(active.state));
      const work = section === "working" ? <>
        {busy && <WorkSpin className="review-work-spin" />}
        <WorkingElapsed taskIds={active ? [active.id] : undefined} tasks={r.thread.tasks}
          change={active ? undefined : r.thread.latest} since={active ? undefined : (r.thread.updatedAt || r.thread.createdAt)}
          paused={paused} active={open.working && !hidden} trailingDot />
        <span className="review-work-step">{active && busy
          ? <WorkingStep task={active} thread={r.thread} callTime={conversations.callTime} />
          : busy ? "Working…" : paused ? "Paused" : "Queued"}</span>
      </> : undefined;
      return <ConversationButton key={r.thread.id} thread={r.thread} status={r.status} answer={section === "you" ? r.answer : undefined} answerTime={r.answerTime}
        work={work} selected={conversations.selectedRow ? undefined : conversations.selected} open={openConversation} />;
    }) ?? [];
  const reviewQuestions = conversationRows("you"), doneQuestions = conversationRows("done");
  const workingConversations = conversationRows("working");
  const working = display.working + workingConversations.length;
  const combined = !!conversations;
  // WebKit does not anchor scroll position when a new answer arrives above
  // the edit being read. Compensate only when the first edit was scrolled past.
  const previousTop = useRef<{ offset: number; count: number }>(undefined);
  useLayoutEffect(() => {
    if (hidden) return;
    const scroll = host.current?.querySelector<HTMLElement>(".review-rail-scroll");
    const first = scroll?.querySelector<HTMLElement>(".review-rail-list > .simple-edits");
    const was = previousTop.current;
    if (!combined || !scroll || !first) {
      previousTop.current = undefined;
      return;
    }
    const offset = first.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    if (was && was.count !== reviewQuestions.length && scroll.scrollTop > 0 && scroll.scrollTop >= was.offset) {
      scroll.scrollTop += offset - was.offset;
    }
    previousTop.current = { offset, count: reviewQuestions.length };
  }, [combined, reviewQuestions.length, sections.you.length, hidden]);
  const need = view.need + reviewQuestions.length;
  // Applied and kept edits both count once. Keeping one only changes its status.
  const done = display.done + doneQuestions.length + (combined ? sections.low.length : 0);
  const hasYouRows = sections.you.length > 0 || reviewQuestions.length > 0;
  const showConfident = optional > 0 || sections.low.length > 0;
  // Sorting belongs to Safe edits. Its visibility and the fold are independent of the chosen order.
  const showSortToggle = !combined && new Set(sections.low.map(r => r.latestThreadOrder)).size > 1;
  const chooseLowSort = (next: SafeEditsSort) => {
    if (onLowSort) onLowSort(next);
    else store.setLowSort(next);
  };
  // Safe edits start folded under their heading; a press on it (or opening one of them) unfolds them.
  const lowShown = showConfident && !!open.low;
  const sepLeaving = showConfident && optional === 0 && sections.low.every(r => !!r.leaving);
  const nothing = need + sections.you.length + optional + sections.low.length + working + done === 0;

  // Subtle count tick when a revision moves into Working without expanding it.
  const [workingBump, setWorkingBump] = useState<{ seq: number; prev: number; active: boolean }>({ seq: 0, prev: 0, active: false });
  const workingRef = useRef<{ projectId: string; seen: boolean; count: number }>({ projectId, seen: false, count: working });
  const bumpSeq = useRef(0);
  const bumpTimer = useRef<number>(0);
  useEffect(() => () => clearTimeout(bumpTimer.current), []);
  useLayoutEffect(() => {
    const prev = workingRef.current;
    if (prev.projectId !== projectId) {
      prev.projectId = projectId;
      prev.seen = false;
      prev.count = working;
      clearTimeout(bumpTimer.current);
      setWorkingBump(cur => cur.active ? { ...cur, active: false } : cur);
      return;
    }
    if (nothing) {
      prev.seen = false;
      prev.count = working;
      return;
    }
    if (!prev.seen) {
      prev.seen = true;
      prev.count = working;
      return;
    }
    if (working > prev.count) {
      const from = prev.count;
      const seq = ++bumpSeq.current;
      setWorkingBump({ seq, prev: from, active: true });
      clearTimeout(bumpTimer.current);
      bumpTimer.current = window.setTimeout(() => {
        setWorkingBump(cur => cur.seq === seq ? { ...cur, active: false } : cur);
      }, COUNT_BUMP_MS);
    } else if (working < prev.count) {
      clearTimeout(bumpTimer.current);
      setWorkingBump(cur => cur.active ? { ...cur, active: false } : cur);
    }
    prev.count = working;
  }, [projectId, nothing, working]);

  const openRowKey = view.findOpen()?.key;
  // The row of the cut or edit that's open stays in view as Keep, ↑ ↓, or a chat reply jump reveals it.
  useEffect(() => {
    if (selected && openRowKey) host.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [selected, openRowKey, open.working, open.done, open.low]);

  // Show Scarlet's own dark floating tooltip with the full line on hover or keyboard focus of any edit row.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let showTimer = 0, coolTimer = 0;
    let activeRow: HTMLButtonElement | null = null;
    let warm = false;
    const clearTimers = () => { clearTimeout(showTimer); clearTimeout(coolTimer); showTimer = 0; coolTimer = 0; };
    const hide = (cool = false) => {
      clearTimeout(showTimer); showTimer = 0;
      activeRow = null;
      setTip(null);
      if (cool && warm) {
        clearTimeout(coolTimer);
        coolTimer = window.setTimeout(() => { warm = false; }, TIP_WARM_MS);
      } else if (!cool) {
        clearTimeout(coolTimer); coolTimer = 0;
        warm = false;
      }
    };
    const showRow = (row: HTMLButtonElement, immediate: boolean) => {
      const next = tooltipFor(row);
      if (!next) { hide(true); return; }
      clearTimeout(coolTimer); coolTimer = 0;
      if (activeRow === row && showTimer) return;
      activeRow = row;
      clearTimeout(showTimer); showTimer = 0;
      if (immediate || warm) {
        warm = true;
        setTip(next);
      } else {
        showTimer = window.setTimeout(() => {
          showTimer = 0;
          if (activeRow !== row || !row.isConnected) return;
          warm = true;
          setTip(tooltipFor(row));
        }, TIP_DELAY_MS);
      }
    };
    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const target = e.target instanceof Element ? e.target : null;
      const row = target?.closest<HTMLButtonElement>(ROW_SELECTOR) ?? null;
      if (!row || !el.contains(row)) { hide(true); return; }
      // Let inner controls with their own hover title (such as version/cost info or "+ N edits") keep their hover.
      const titled = target?.closest<HTMLElement>("[title]");
      if (titled && titled !== row && row.contains(titled) && titled.title) { hide(true); return; }
      showRow(row, false);
    };
    const onPointerLeave = () => hide(true);
    const onDismiss = () => hide(false);
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const row = target?.closest<HTMLButtonElement>(ROW_SELECTOR) ?? null;
      if (row && el.contains(row) && keyboardFocused(row)) showRow(row, true);
    };
    const onFocusOut = () => hide(false);
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") hide(false); };
    el.addEventListener("pointerover", onPointerOver);
    el.addEventListener("pointerleave", onPointerLeave);
    el.addEventListener("pointerdown", onDismiss, true);
    el.addEventListener("scroll", onDismiss, true);
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
    el.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("blur", onDismiss);
    return () => {
      clearTimers();
      el.removeEventListener("pointerover", onPointerOver);
      el.removeEventListener("pointerleave", onPointerLeave);
      el.removeEventListener("pointerdown", onDismiss, true);
      el.removeEventListener("scroll", onDismiss, true);
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", onFocusOut);
      el.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("blur", onDismiss);
    };
  }, []);

  // Never leave a floating tooltip orphaned if its row unmounts (e.g. via K shortcut or live update).
  useEffect(() => {
    setTip(cur => (cur && (nothing || !cur.row.isConnected) ? null : cur));
  }, [nothing, need, optional, working, done, open.working, open.done, open.low]);

  // A long step or elapsed time may be clipped or faded while hovering Stop. Keep the tooltip current while the pointer stays put.
  const tipRow = tip?.row;
  useEffect(() => {
    const workingRow = tipRow?.closest('.review-sec-body[aria-label="Working"]') ? tipRow : null;
    const step = tipRow?.querySelector(".review-work-step");
    const target = workingRow ?? step;
    if (!tipRow || !target) return;
    const watch = new MutationObserver(() => setTip(cur => cur?.row === tipRow ? tooltipFor(tipRow) : cur));
    watch.observe(target, { childList: true, characterData: true, subtree: true });
    return () => watch.disconnect();
  }, [tipRow]);

  // Tie aria-describedby to the hovered/focused row while the tooltip is open, and clamp its horizontal edge in view.
  useLayoutEffect(() => {
    if (!tip) { setTipLeft(null); return; }
    const row = tip.row;
    const prev = row.getAttribute("aria-describedby");
    row.setAttribute("aria-describedby", tipId);
    const width = tipEl.current?.getBoundingClientRect().width ?? 0;
    const maxLeft = Math.max(8, window.innerWidth - width - 12);
    setTipLeft(Math.min(tip.left, maxLeft));
    return () => {
      if (prev === null) row.removeAttribute("aria-describedby");
      else row.setAttribute("aria-describedby", prev);
    };
  }, [tip, tipId]);

  const unkeepRow = (row: UnifiedRailRow) => {
    onHover?.();
    if (row.unkeepCall) { row.unkeepCall(); return; }
    const byThread = new Map<string, Omit<ThreadEdit, "at">[]>();
    for (const member of row.members) {
      if (!member.canUnkeep) continue;
      const list = byThread.get(member.threadId);
      if (list) {
        if (!list.some(e => editKey(e) === editKey(member.edit))) list.push(member.edit);
      } else {
        byThread.set(member.threadId, [member.edit]);
      }
    }
    const parts = [...byThread.entries()].map(([threadId, refs]) => ({ threadId, refs }));
    if (!parts.length) return;
    for (const part of parts) unkeepEdits(projectId, part.threadId, part.refs);
    const [first, ...rest] = parts;
    recordUndo({
      kind: "unkeep",
      word: "Unkeep",
      projectId,
      threadId: first!.threadId,
      refs: first!.refs,
      ...(rest.length > 0 && { extraParts: rest }),
      name: row.label,
    });
  };

  const renderSectionList = (key: RailSection) => {
    const rows = combined && key === "done" ? doneInTimelineOrder(sections) : sections[key];
    if (!rows.length) return null;
    const listClass = pastHour ? "simple-pass-list simple-edits has-hours" : "simple-pass-list simple-edits";
    const freshRow = (rowKey: string) => {
      const latest = store.view();
      return latest.display.findByKey(rowKey) ?? latest.findByKey(rowKey);
    };
    const showRequestDividers = key === "low" && showSortToggle && activeLowSort === "request";
    const expanded = key === "you" || (key === "low" ? lowShown : key === "done" ? doneOpen : open.working);
    return <ol className={listClass} aria-label={combined && key === "done" ? "Completed edits" : SECTION_LABELS[key]}>
      {rows.map((row, idx) => {
        const showRequestSep = showRequestDividers
          && (idx === 0 || rows[idx - 1]!.latestThreadOrder !== row.latestThreadOrder);
        const requestHeading = row.requestLabel?.trim() || "Edits";
        const leaving = !!row.leaving;
        const arriving = !!row.arriving;
        const lingerKind = row.lingerFrom
          ? (row.place === "working" ? "working" : (row.decided || row.rejected || row.skipped) ? "done" : undefined)
          : undefined;
        const workingState = row.pending && !row.asks ? (row.busy ? "busy" : "pending") : undefined;
        const spinning = workingState === "busy" || (lingerKind === "working" && workingState === "pending" && !paused);
        const canUnkeepRow = key === "done" && !leaving && !row.pending && !row.rejected && !row.skipped && !row.isMarker
          && (!!row.unkeepCall || row.members.some(m => m.canUnkeep));
        const canStopRow = key === "working" && !leaving && !!onStopWorking && !!row.workingTaskIds?.length;
        const value = row.decision ?? row.value;
        const rowTime = row.placeLabel ?? clockLabel(row.displayAt);
        const needTime = row.needs || row.asks;
        const lead = <span className={needTime ? "edit-row-time simple-pass-time is-need" : "edit-row-time simple-pass-time"}>{rowTime}</span>;
        const tipText = row.tipText ?? row.label;
        const tipMeta = row.tipMeta && row.tipMeta !== tipText ? row.tipMeta : undefined;
        const tipDetail = row.tipDetail && row.tipDetail !== tipText && row.tipDetail !== tipMeta ? row.tipDetail : undefined;
        const moment = row.moment;
        const applied = combined && key === "done" && row.place === "optional";
        const unkeepTip = combined && !row.hadCheck && !row.isCall ? "Undo Keep" : row.unkeepTip ?? "Move back to Needs review";
        const statusWord = key === "working" ? (row.workingStatus ?? row.word) : row.word;
        const ariaLabel = row.ariaLabel ?? (moment
          ? `${rowTime} ${row.label}, ${moment.more.replace("+ ", "and ")}`
          : row.rejected ? `${rowTime} ${row.label}, rejected`
          : `${rowTime}: ${row.label}${statusWord ? `, ${statusWord.replace(/…$/, "").toLowerCase()}` : row.decided ? (row.isMarker ? ", done" : ", kept") : needTime ? ", needs you" : ""}`);
        const inlineWork = !!conversations && key === "working";
        const thread = conversations?.threadForRow(row);
        const notice = row.nests.find(n => n.interruption)?.interruption;
        const request = inlineWork && !row.open ? thread : undefined;
        const activeTask = row.busy && thread?.tasks.find(t => row.workingTaskIds?.includes(t.id) && isWorkingTask(t.state));
        const current = conversations?.selected ? !conversations.selectedRow && request?.id === conversations.selected : row.on;
        const kept = row.decided && !row.skipped && !row.rejected && !row.needs;
        const detail = row.skipped ? "Skipped" : row.rejected ? "Rejected" : applied ? "Applied"
          : kept ? row.decision ?? (row.isMarker ? "Done" : "Kept") : statusWord ?? value;
        // Folded lists can contain hundreds of edits. Only the open edit still needs a picture in the composer.
        const picture = conversations && (expanded || row.on) && !row.placeLabel
          ? conversations.thumbnail(row.displayAt) : undefined;
        const poster = conversations && <ReviewPoster src={picture} chat={request && request.tasks.length > 1}
          kept={kept && lingerKind === "done"} />;
        const itemClass = [leaving && "is-leaving", arriving && "is-arriving", canUnkeepRow && "has-unkeep", canStopRow && "has-stop"].filter(Boolean).join(" ") || undefined;
        const spotlight = !spotlightRows ? undefined : spotlightRows.has(row.key) ? "match" : "dim";
        return <Fragment key={row.key}>
          {showRequestSep && <li className="review-request-sep" role="presentation"><span title={requestHeading}>{requestHeading}</span></li>}
          <li className={itemClass}
            data-revision-key={combined ? row.key : undefined}
            data-run={key === "working" ? row.workingRunId : undefined}
            data-lingering={lingerKind}
            data-working={workingState}
            data-paused={workingState === "pending" && paused ? "" : undefined}
            data-spotlight={spotlight}>
          <button type="button"
            className={["simple-edit", poster && "with-poster", current && !(quietWorking && row.section === "working" && pressedInWorking !== row.key) && "is-on", row.rejected && "is-rejected", row.asks && "is-asking", row.isAskingCurrent && "is-asking-current", !row.on && !row.rejected && row.decided && "is-decided"].filter(Boolean).join(" ")}
            aria-current={current || undefined}
            data-log-control={row.logControl}
            data-log-label={row.logLabel}
            disabled={!request && !row.open && !row.showInChat}
            data-row-tip={tipText}
            data-row-meta={tipMeta}
            data-row-detail={tipDetail}
            aria-label={inlineWork ? undefined : applied ? `${ariaLabel}, applied` : ariaLabel}
            onClick={request ? event => openConversation(request.id, event.currentTarget) : letGo(() => {
              const fresh = freshRow(row.key);
              if (fresh?.open) conversations?.close();
              if (!fresh?.open) return fresh?.showInChat?.();
              if (row.section === "working") setPressedInWorking(row.key);
              fresh.open();
            })}
            onPointerEnter={() => onHover?.(row.mark, row.hover)}
            onPointerLeave={() => onHover?.()}>
            {poster || lead}
            <span className="simple-pass-label">
              {!poster && (row.rejected || row.skipped) && <RejectedMark />}
              {!poster && kept && <span className="simple-pass-tick" aria-label="Decided"><Icon name="check" size={10} /></span>}
              {spinning && key !== "working" && <WorkSpin className="simple-pass-spin" />}
              <span className="simple-pass-words simple-edit-words">{request ? editConversation(request).title : row.label}
                {inlineWork ? <small className="review-work-line">
                  {!request && <span className="review-poster-time">{rowTime}</span>}
                  {row.busy && <WorkSpin className="review-work-spin" />}
                  <WorkingElapsed taskIds={row.workingTaskIds} runId={row.workingRunId} tasks={thread?.tasks}
                    change={!row.workingTaskIds?.length ? thread?.latest : undefined} since={row.workingSince}
                    paused={paused} active={expanded && !hidden} trailingDot />
                  <span className="review-work-step">{activeTask && thread
                    ? <WorkingStep task={activeTask} thread={thread} callTime={conversations.callTime} />
                    : row.decision ?? statusWord ?? (row.busy ? "Working…" : paused ? "Paused" : "Queued")}</span>
                </small> : poster && <small className="review-poster-meta">
                  <span className={needTime ? "review-poster-time is-need" : "review-poster-time"}>{rowTime}</span>
                  {detail && detail !== "Edit" && <> · {detail}</>}
                </small>}
              </span>
              {row.version > 0 && <EditVersion n={row.version} hover={row.spent} />}
              {row.fresh && <small className="edit-version is-new">New</small>}
              {moment && <span className="simple-pass-more" aria-expanded={moment.unfolded} title={moment.unfolded ? "Hide its edits" : "Show its edits"}
                onClick={e => { e.stopPropagation(); freshRow(row.key)?.moment?.toggle(); }}>{moment.more}</span>}
            </span>
            {!poster && !statusWord && value && <span className={`simple-edit-value simple-pass-value${row.busy && key !== "working" ? " working-text" : ""}${key === "working" && row.busy ? " has-spin" : ""}`} title={row.spent}>
              {key === "working" && row.busy && <WorkSpin className="review-work-spin" />}
              {key === "working" && <WorkingElapsed taskIds={row.workingTaskIds} runId={row.workingRunId} since={row.workingSince} paused={paused} active={expanded && !hidden} trailingDot />}
              {row.busy && key === "working" ? <span className="working-text">{value}</span> : value}
            </span>}
            {!poster && !statusWord && !value && key === "working" && row.busy && <span className="simple-edit-check simple-pass-check is-kept has-spin" title={row.spent}>
              <WorkSpin className="review-work-spin" />
              <WorkingElapsed taskIds={row.workingTaskIds} runId={row.workingRunId} since={row.workingSince} paused={paused} active={expanded && !hidden} />
            </span>}
            {!poster && statusWord && <span className={`simple-edit-check simple-pass-check${row.revised || row.asks ? "" : " is-kept"}${row.busy && key !== "working" ? " working-text" : ""}${key === "working" && row.busy ? " has-spin" : ""}`} title={row.spent}>
              {key === "working" && row.busy && <WorkSpin className="review-work-spin" />}
              {key === "working" && <WorkingElapsed taskIds={row.workingTaskIds} runId={row.workingRunId} since={row.workingSince} paused={paused} active={expanded && !hidden} trailingDot />}
              {key === "working" ? <span className={row.busy ? "working-text" : "review-work-status"}>{statusWord}</span> : statusWord}
            </span>}
            {poster && (request || !thread) && <Icon name="chevron" size={12} />}
          </button>
          {thread && !request && <span className="edit-conversation" data-attention={row.asks ? "" : undefined}>
            {notice ? <InterruptedConversation projectId={projectId} notice={notice} label={row.label}
              opened={conversations?.selectedRow === row.key} asks={!!row.asks}
              open={(id, button) => openConversation(id, button, freshRow(row.key) ?? row)} />
              : <button type="button" title={row.asks ? "Open conversation · Needs your answer" : "Open conversation"}
              aria-label={`Open conversation for ${row.label}${row.asks ? ", needs your answer" : ""}`}
              aria-controls="conversation-panel" aria-expanded={conversations?.selectedRow === row.key}
              onClick={event => openConversation(thread.id, event.currentTarget, freshRow(row.key) ?? row)}>
              <Icon name="chat" size={15} />
            </button>}
          </span>}
          {canStopRow && <span className="simple-row-stop"
            onPointerEnter={() => onHover?.(row.mark, row.hover)} onPointerLeave={() => onHover?.()}>
            <button type="button" className="simple-stop" data-log-control="stop-working-edit"
              aria-label={row.busy ? `Stop ${row.label}` : `Remove ${row.label} from queue`}
              title={row.busy ? "Stop this edit" : "Remove from queue"}
              onClick={letGo(() => {
                onHover?.();
                const fresh = freshRow(row.key);
                const ids = fresh?.workingTaskIds ?? row.workingTaskIds;
                if (ids?.length) onStopWorking!(ids, !row.busy);
              })}>{row.busy ? "Stop" : "Remove"}</button>
          </span>}
          {canUnkeepRow && <span className="simple-row-unkeep"
            onPointerEnter={() => onHover?.(row.mark, row.hover)} onPointerLeave={() => onHover?.()}>
            <button type="button" className="simple-unkeep" data-log-control="unkeep-edit"
              aria-label={`Unkeep ${row.label}`} title={unkeepTip}
              onClick={letGo(() => { const fresh = freshRow(row.key); if (fresh) unkeepRow(fresh); })}>Unkeep</button>
          </span>}
          <AimRow on={row.on}>{poster}{lead}<AimWords text={row.label} />{row.version > 0 && <EditVersion n={row.version} />}</AimRow>
          {row.nests.map(nest => nest.node)}
          {moment?.unfolded && <ol className="simple-pass-list is-moment" aria-label="Edits in this moment">
            {moment.subRows.map(m => <li key={m.key} className={m.unkeep ? "has-unkeep" : undefined} data-working={m.busy && !m.asks ? "busy" : undefined}>
              <button type="button" className={m.on ? "is-on" : m.decided ? "is-decided" : undefined} aria-current={m.on || undefined}
                data-log-control="open-pass-item" data-log-label="Edit in a moment" disabled={!m.open}
                data-row-tip={m.label} data-row-meta={m.tipMeta}
                data-row-detail={m.tipDetail ?? (m.title && m.title !== m.label ? m.title : undefined)}
                onClick={letGo(() => { const fresh = freshRow(row.key)?.moment?.subRows.find(s => s.key === m.key); fresh?.open?.(); })}
                onPointerEnter={() => onHover?.(m.mark, m.hover)} onPointerLeave={() => onHover?.()}>
                <span className="simple-pass-label">
                  {m.decided && !m.needs && <span className="simple-pass-tick" aria-label="Decided"><Icon name="check" size={10} /></span>}
                  {m.busy && !m.asks && <WorkSpin className="simple-pass-spin" />}
                  <span className="simple-pass-words simple-edit-words">{m.label}</span>
                  {m.version > 0 && <EditVersion n={m.version} hover={m.spent} />}
                </span>
                {m.value && !m.word && <span className={m.busy ? "simple-pass-value working-text" : "simple-pass-value"} title={m.spent}>{m.value}</span>}
                {m.word && <span className={`simple-pass-check${m.revised || m.asks ? "" : " is-kept"}${m.busy ? " working-text" : ""}`} title={m.spent}>{m.word}</span>}
              </button>
              {m.unkeep && <span className="simple-row-unkeep"
                onPointerEnter={() => onHover?.(m.mark, m.hover)} onPointerLeave={() => onHover?.()}>
                <button type="button" className="simple-unkeep" data-log-control="unkeep-edit"
                  aria-label={`Unkeep ${m.label}`} title={m.unkeepTip ?? "Unkeep"}
                  onClick={letGo(() => { const fresh = freshRow(row.key)?.moment?.subRows.find(s => s.key === m.key); fresh?.unkeep?.(); })}>Unkeep</button>
              </span>}
              {m.nests?.map(nest => nest.node)}
            </li>)}
          </ol>}
        </li>
        </Fragment>;
      })}
    </ol>;
  };

  const sectionLabel = (name: string, count: number, bump?: typeof workingBump) => <>
    <span>{name}</span>
    <b key={bump?.seq ?? 0} className={bump?.active ? "review-sec-count is-bumped" : "review-sec-count"} data-prev={bump?.active ? String(bump.prev) : undefined}>
      <span className="review-sec-num">{count}</span>
    </b>
  </>;

  const sortToggle = showSortToggle && <div className="review-sort-seg" role="group" aria-label="Sort safe edits" data-tauri-drag-region="false">
    <button type="button" className={activeLowSort === "time" ? "is-active" : undefined} aria-pressed={activeLowSort === "time"}
      title="Order safe edits by video time" onClick={letGo(() => chooseLowSort("time"))}>By time</button>
    <button type="button" className={activeLowSort === "request" ? "is-active" : undefined} aria-pressed={activeLowSort === "request"}
      title="Group safe edits newest request first" onClick={letGo(() => chooseLowSort("request"))}>By request</button>
  </div>;
  const safeLabel = optional ? `${optional} safe ${optional === 1 ? "edit" : "edits"}` : "Safe edits";
  const keepSafe = onDoneLow && optional > 0 && <button type="button" className="review-head-keep"
    title={doneLabel(optional)} aria-label={doneLabel(optional)} onClick={letGo(onDoneLow)}>
    <Icon name="check" size={12} /><span>Keep {safeLabel}</span>
  </button>;
  const safeList = !combined && <>
    {showConfident && <div className={["review-tier-sep", need === 0 && !hasYouRows && "is-first", sepLeaving && "is-leaving"].filter(Boolean).join(" ")}>
      <button type="button" className="review-tier-label review-tier-toggle" aria-expanded={lowShown} aria-controls={`${tipId}-low`}
        onClick={letGo(() => onOpen("low", !open.low))}><span>{optional > 0 ? `Safe edits (${optional})` : "Safe edits"}</span><Icon name="chevron" size={10} /></button>
      {keepSafe}
    </div>}
    <div id={`${tipId}-low`} className="review-low-body" role="group" aria-label="Safe edits" hidden={!lowShown}>
      {renderSectionList("low")}
    </div>
  </>;
  const section = (name: "Working" | "Done", key: "working" | "done", count: number) => {
    const shown = (key === "done" ? doneOpen : open.working) && count > 0;
    return <>
      <button type="button" className={count ? "review-sec" : "review-sec is-none"} aria-expanded={shown} disabled={!count}
        onClick={letGo(() => onOpen(key, !shown))}>
        {sectionLabel(name, count, key === "working" && !(combined && shown) ? workingBump : undefined)}
        {count > 0 && <Icon name="chevron" size={10} />}
      </button>
      <div className="review-sec-body" role="group" aria-label={name} hidden={!shown}>
        {key === "done" ? doneQuestions : workingConversations}
        {renderSectionList(key)}
      </div>
    </>;
  };
  const contents = <>
    {conversations ? <>
      <h2 className={need ? "review-sec" : "review-sec is-none"} data-tauri-drag-region="deep">
        {sectionLabel("Needs review", need)}
      </h2>
    </> : <header className="review-rail-head" data-tauri-drag-region="deep">
      <h2>
        <span>Needs review</span>
        {need > 0 && <span className="review-rail-count" title={`${need} ${need === 1 ? "needs" : "need"} you`}>{need}</span>}
      </h2>
      {sortToggle}
    </header>}
    <div className="review-rail-scroll">
      <div className="review-rail-list" role="group" aria-label="Needs review">
        {reviewQuestions}
        {renderSectionList("you")}
        {safeList}
        {!hasYouRows && (combined || !showConfident) && (
          working > 0 || nothing
            ? <p className="simple-review-empty">{nothing ? "Edits Scarlet makes show up here." : "Nothing waits on you."}</p>
            : <p className="review-rail-end">That’s everything for now</p>
        )}
      </div>
    </div>
    <div className="review-rail-foot">
      {section("Working", "working", working)}
      {section("Done", "done", done)}
    </div>
    {tip && !nothing && <div ref={tipEl} id={tipId} role="tooltip" className="review-rail-tip"
      style={{ left: tipLeft ?? tip.left, ...(tip.top !== undefined ? { top: tip.top } : { bottom: tip.bottom }) }}>
      <span className="review-rail-tip-title">{tip.text}</span>
      {tip.meta && <span className="review-rail-tip-meta">{tip.meta}</span>}
      {tip.detail && <span className="review-rail-tip-detail">{tip.detail}</span>}
    </div>}
  </>;
  if (conversations) return <aside ref={host} id="simple-review-rail" className="review-rail" aria-label="Edit lists" hidden={hidden}>{contents}</aside>;
  return <ChatRail compact={compact} railRef={host} id="simple-review-rail" className="review-rail" label="Edit lists"
    side="left" resizes="edits" storageKey="scarlet.simpleReviewWidth" initialWidth={sideRailWidth}
    minWidth={REVIEW_RAIL_MIN} beside="simple-chat" reserve={reserve} hidden={hidden}>
    {contents}
  </ChatRail>;
}
