import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** The active player's transport owns the comparison. Narrow players keep it beside the review actions. */
export const ReviewTransportContext = createContext<HTMLElement | null>(null);

export function ReviewTransport({ children }: { children: ReactNode }) {
  const host = useContext(ReviewTransportContext);
  const controls = <span className="edit-card-side">{children}</span>;
  return host ? createPortal(controls, host) : controls;
}
