import type { ReactNode } from "react";
import { Dropdown, MENU_ITEM_CLASS } from "../shell/WorkspaceNavigation";
import { Icon } from "../ui/primitives";
import { blurOnPointerClick, useHotkeys } from "../../lib/hotkeys";
import { inFullScreen } from "../../pages/simple/types";
import { ariaKeyShortcut, matchesBinding, shortKeyLabel, useShortcutsStore } from "../../stores/shortcuts";

/**
 * The same decisions and shortcuts for every edit: Revise (R), and Apply (A), Keep (K), or Done (D).
 * A leading Add is the only primary button. For a pending to-do, Revise and Done go in the menu after Reject.
 * An edit with a linked to-do still needs its own Keep, so it keeps the regular controls.
 */
export function ReviewActions({ lead, beside, reject, approve, revise, disabled, approvalDisabled, approveLabel = "Apply", approveKey = "A", reviseLabel = "Revise", reviseKey = "R" }: {
  lead?: ReactNode; beside?: ReactNode; reject?: ReactNode; approve?: () => void; revise?: () => void; disabled?: boolean; approvalDisabled?: boolean;
  approveLabel?: string; approveKey?: string; reviseLabel?: string; reviseKey?: string;
}) {
  const keepBinding = useShortcutsStore(s => s.bindings.keep);
  const reviseBinding = useShortcutsStore(s => s.bindings.revise);
  const applyBinding = useShortcutsStore(s => s.bindings.applySuggestion);
  const doneBinding = useShortcutsStore(s => s.bindings.markDone);
  const isKeep = approveLabel === "Keep" || approveLabel.startsWith("Keep ");
  const isApply = approveLabel === "Apply" || approveLabel === "Applying…";
  const isDone = approveLabel === "Done";
  const effectiveApprove = isKeep ? keepBinding : isApply ? applyBinding : isDone ? doneBinding : approveKey;
  const effectiveRevise = reviseLabel === "Revise" || reviseLabel === "Reply" ? reviseBinding : reviseKey;
  const shownApprove = shortKeyLabel(effectiveApprove);
  const shownRevise = shortKeyLabel(effectiveRevise);
  function handleShortcut(event: KeyboardEvent, closeMenu?: () => void) {
    if (disabled || event.repeat || event.defaultPrevented) return;
    // Full screen hides the card, so only Revise (which leaves full screen for the message box) acts there.
    const action = matchesBinding(event, effectiveRevise) ? revise
      : !approvalDisabled && matchesBinding(event, effectiveApprove) && !inFullScreen() ? approve : undefined;
    if (action) { event.preventDefault(); closeMenu?.(); action(); }
  }
  useHotkeys(handleShortcut);

  if (isDone && lead && revise && approve) {
    return <>
      <div className="review-actions">{lead}</div>
      {reject}
      <Dropdown label="More to-do actions" align="right" floating above width={156}
        button={<span className="btn-icon" title="More to-do actions"><Icon name="more" /></span>}>
        {close => <div role="none" onKeyDown={e => handleShortcut(e.nativeEvent, close)}>
          <button type="button" role="menuitem" className={MENU_ITEM_CLASS} data-log-control="revise-edit"
            aria-keyshortcuts={ariaKeyShortcut(effectiveRevise)} disabled={disabled} onClick={() => { close(); revise(); }}>
            {reviseLabel}{shownRevise && <span className="menu-value text-[11px]" aria-hidden>{shownRevise}</span>}
          </button>
          <button type="button" role="menuitem" className={MENU_ITEM_CLASS} data-log-control="mark-done"
            aria-keyshortcuts={ariaKeyShortcut(effectiveApprove)} disabled={disabled || approvalDisabled} onClick={() => { close(); approve(); }}>
            {approveLabel}{shownApprove && <span className="menu-value text-[11px]" aria-hidden>{shownApprove}</span>}
          </button>
        </div>}
      </Dropdown>
    </>;
  }
  return <><div className="review-actions">
    {lead}
    {revise && <button type="button" className="btn-ghost" data-key={shownRevise || undefined} data-log-control="revise-edit" aria-keyshortcuts={ariaKeyShortcut(effectiveRevise)} title={shownRevise ? `${reviseLabel} (${shownRevise})` : reviseLabel} disabled={disabled} onClick={e => {
      if (reviseLabel !== "Revise") blurOnPointerClick(e);
      revise();
    }}>{reviseLabel}</button>}
    {beside}
    {approve && <button type="button" className={lead ? "btn-ghost" : "btn-primary"} data-key={shownApprove || undefined} data-log-control={isKeep ? "keep-edit" : approveLabel === "Done" ? "mark-done" : "apply-edit"} aria-keyshortcuts={ariaKeyShortcut(effectiveApprove)} title={shownApprove ? `${approveLabel} (${shownApprove})` : approveLabel}
      disabled={disabled || approvalDisabled} onClick={e => {
        // The button stays for the next edit. Clicked, it lets go of the focus (WebView2 leaves it there), or Space
        // would press it again while the video is paused. Pressed by keyboard, it keeps it.
        blurOnPointerClick(e);
        approve();
      }}>{approveLabel}</button>}
  </div>{reject}</>;
}
