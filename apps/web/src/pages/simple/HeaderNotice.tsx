import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { usePopoverDismiss } from "../../lib/uiHooks";

/** Keep the warning in one toolbar slot and show its details without moving the edits. */
export function HeaderNotice({ className, label, heading, advice, critical, icon, children }: {
  className: string; label: string; heading: string; advice: string; critical?: boolean; icon: ReactNode; children?: ReactNode;
}) {
  const summary = `${heading}\n${advice}`;
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  usePopoverDismiss(open, control, trigger, () => setOpen(false));
  useLayoutEffect(() => { if (open) panel.current?.focus({ preventScroll: true }); }, [open]);

  return <div ref={control} className={`header-notice ${className}`}>
    <button ref={trigger} type="button" className="btn-icon" aria-label={label}
      title={open ? undefined : summary} aria-description={label === heading ? advice : `${heading}. ${advice}`}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(v => !v)}>
      {icon}
    </button>
    <span className="sr-only" role={critical ? "alert" : "status"}>{summary}</span>
    {open && <div ref={panel} id={id} className="header-notice-panel" role="dialog" aria-label={label}
      tabIndex={-1} data-escape-owner>
      <strong>{heading}</strong>
      <p>{advice}</p>
      {children}
    </div>}
  </div>;
}
