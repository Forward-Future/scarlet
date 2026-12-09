import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { useVisibilityRemount } from "../../lib/uiHooks";

type Tag = "span" | "div" | "p";

/**
 * Live status or step summary text that shimmers subtly while Scarlet is actively working,
 * and remounts cleanly when a hidden section or panel returns to view so WebKit resumes animating.
 */
export function WorkingText<T extends Tag = "span">({
  as,
  active = true,
  className,
  children,
  ...props
}: {
  as?: T;
  active?: boolean;
  className?: string;
  children: ReactNode;
} & Omit<ComponentPropsWithoutRef<T>, "as" | "className" | "children">) {
  const { take, ref } = useVisibilityRemount<HTMLElement>(active);
  const classes = [className, active && "working-text"].filter(Boolean).join(" ") || undefined;
  const Element = (as ?? "span") as Tag;
  return <Element
    key={active ? take : 0}
    ref={active ? (ref as never) : undefined}
    className={classes}
    {...(props as Record<string, unknown>)}
  >{children}</Element>;
}
