import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useClippedExpand } from "../../lib/uiHooks";

/** The line over the message box, while the box talks to the cut or edit that's open. */
export const AimHostContext = createContext<HTMLElement | null>(null);

/**
 * The row that's open draws its number and its words on the message box's line too (the editor chose this on
 * 2026-11-24, in place of "Edit 5:10"): the box names the edit as its list does, with the same number as its dot.
 */
export function AimRow({ on, children }: { on: boolean; children: ReactNode }) {
  const host = useContext(AimHostContext);
  return on && host ? createPortal(<span className="composer-aim-rowcopy">{children}</span>, host) : null;
}

/**
 * The open row's words on the message box's line. They keep to one line; longer ones say themselves whole on hover, open
 * in full on a click and fold again on the next. The press leaves the cursor in the message being written.
 */
export function AimWords({ text }: { text: string }) {
  const { ref, open, opens, toggle } = useClippedExpand<HTMLSpanElement>(text);
  return <button type="button" className="composer-aim-words" disabled={!opens} aria-expanded={opens ? open : undefined}
    title={opens && !open ? text : undefined} onMouseDown={e => e.preventDefault()}
    onClick={e => { e.stopPropagation(); toggle(); }}><span ref={ref}>{text}</span></button>;
}
