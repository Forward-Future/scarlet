import { createContext, useContext, useState } from "react";

/** Inert prevents focus and clicks, but not listeners installed on the window. */
export const PageCovered = createContext(false);

/** Popups can live outside the editor in a portal, and own window-level keys.
 * Dismiss just the transient control when its page goes behind another page. */
export function usePopupState<T>(closed: T) {
  const covered = useContext(PageCovered);
  const [value, setValue] = useState(closed);
  if (covered && !Object.is(value, closed)) setValue(closed);
  return [value, setValue] as const;
}
