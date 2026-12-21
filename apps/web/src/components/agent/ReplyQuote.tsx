import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { isComposing, isInEditableElement } from "../../lib/hotkeys";
import { SELECTABLE } from "../../lib/selection";
import { matchesBinding, shortKeyLabel } from "../../stores/shortcuts";
import { useUiStore } from "../../stores/ui";
import { TimestampText } from "../ui/Linked";
import { Icon } from "../ui/primitives";
import "./replyQuote.css";

const shortcut = "Mod+L";
type SelectedReply = { text: string; left: number; top: number };

/** Whether a selection that ends past `reply` takes in any words after it that can be selected. */
function picksWordsAfter(reply: Element, range: Range) {
  const walk = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    if (reply.contains(node) || !range.intersectsNode(node) || !node.parentElement?.closest(SELECTABLE)) continue;
    const picked = node === range.endContainer ? node.textContent!.slice(0, range.endOffset) : node.textContent!;
    if (picked.trim()) return true;
  }
  return false;
}

function selectedReply(input: HTMLTextAreaElement | null, threadId: string): SelectedReply | undefined {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0).cloneRange();
  const start = range.startContainer;
  const reply = (start instanceof Element ? start : start.parentElement)?.closest(
    ".from-scarlet .said, .req-say.said:not(.is-yours)",
  );
  if (!reply || reply.closest("[hidden], [inert]")) return;
  let text = selection.toString().trim();
  if (!reply.contains(range.endContainer)) {
    // A triple-click ends where the next words that can be selected begin, with none of them picked.
    if (picksWordsAfter(reply, range)) return;
    range.setEnd(reply, reply.childNodes.length);
    text = range.toString().trim();
  }
  // Other conversations stay mounted, including while their project is covered.
  const turn = reply.closest<HTMLElement>(".simple-turn");
  const chat = reply.closest(".simple-chat");
  if (turn?.dataset.thread !== threadId || !chat || chat.closest(".simple-thread") !== input?.closest(".simple-thread")) return;
  if (!text) return;
  const rect = range.getBoundingClientRect();
  const box = chat.getBoundingClientRect();
  if (rect.bottom < box.top || rect.top > box.bottom) return;
  const left = Math.min(box.right - 70, Math.max(box.left + 70, rect.left + rect.width / 2));
  // The action is anchored by its bottom edge. Use the nearest end of the whole reply
  // so a selection on the first line leaves the next line readable, and vice versa.
  const paragraph = reply.getBoundingClientRect();
  const height = 34, gap = 6;
  const above = paragraph.top - gap, below = paragraph.bottom + gap + height;
  const before = rect.top - paragraph.top, after = paragraph.bottom - rect.bottom;
  const fitsAbove = above - height >= box.top && before <= height * 2;
  const fitsBelow = below <= box.bottom && after <= height * 2;
  let top: number;
  // A short reply often has room below but opens immediately under the editor’s own words.
  const previous = reply.closest(".simple-msg")?.previousElementSibling;
  const clearAbove = !previous || previous.getBoundingClientRect().bottom <= above - height;
  if (fitsAbove && (!fitsBelow || (clearAbove && before <= after))) top = above;
  else if (fitsBelow) top = below;
  // In the middle of a long reply, stay by the selection rather than several screens away.
  else if (rect.bottom + gap + height <= box.bottom) top = rect.bottom + gap + height;
  else top = Math.max(box.top + height, rect.top - gap);
  return { text, left, top };
}

export function ReplyQuote({ input, threadId, quote }: {
  input: RefObject<HTMLTextAreaElement | null>; threadId: string; quote?: string;
}) {
  const [selection, setSelection] = useState<SelectedReply>();
  const choose = (text?: string) => {
    setSelection(undefined);
    document.getSelection()?.removeAllRanges();
    useUiStore.setState({ replyQuote: text });
    input.current?.focus();
  };
  useEffect(() => {
    // While the mouse is still picking words the action stays away: under the pointer, it would end the selection short.
    let picking = false;
    const update = () => setSelection(picking ? undefined : selectedReply(input.current, threadId));
    const press = (event: PointerEvent) => {
      if (event.button === 0 && !(event.target instanceof Element && event.target.closest("[data-quote-selection]"))) picking = true;
    };
    const release = () => {
      if (!picking) return;
      picking = false;
      update();
    };
    // A release the page never hears of, as after dragging a scroll bar, shows in the next move.
    const move = (event: PointerEvent) => { if (!event.buttons) release(); };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isComposing(event) || isInEditableElement(event.target)) return;
      if (event.key !== "Escape" && !matchesBinding(event, shortcut)) return;
      const picked = selectedReply(input.current, threadId);
      if (!picked || document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        document.getSelection()?.removeAllRanges();
        setSelection(undefined);
      } else choose(picked.text);
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", update);
    document.addEventListener("scroll", update, true);
    return () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", update);
      document.removeEventListener("scroll", update, true);
    };
  }, [input, threadId]);

  return <>
    {selection && createPortal(
      <button type="button" className="reply-quote-action" data-quote-selection="" data-escape-owner=""
        style={{ left: selection.left, top: selection.top }} aria-label="Quote" aria-keyshortcuts="Meta+L Control+L"
        onMouseDown={event => event.preventDefault()} onClick={() => choose(selection.text)}>
        <Icon name="reply" size={15} />Quote<kbd>{shortKeyLabel(shortcut)}</kbd>
      </button>, document.body)}
    {quote && <div className="reply-quote" data-log-private>
      <div><span>Scarlet</span><p><TimestampText text={quote} /></p></div>
      <button type="button" title="Remove quote" aria-label="Remove quote" onClick={() => choose()}>
        <Icon name="x" size={14} />
      </button>
    </div>}
  </>;
}
