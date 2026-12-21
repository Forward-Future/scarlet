import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { keyboardFocused } from "../../lib/focusRing";
import { usePopupState } from "../../lib/pageVisibility";
import { usePopoverDismiss } from "../../lib/uiHooks";

export interface NoticeSection {
  title: string;
  body: string;
  stat?: string;
  critical?: boolean;
}

/** Keep the warning in one toolbar slot and show its details without moving the edits. */
export function HeaderNotice({ className, label, heading, subtitle, advice = [], sections, footer, critical, icon, children }: {
  className: string;
  label: string;
  heading: string;
  subtitle?: string;
  advice?: string | readonly string[];
  sections?: readonly NoticeSection[];
  footer?: string;
  critical?: boolean;
  icon: ReactNode;
  children?: ReactNode;
}) {
  const lines = typeof advice === "string" ? [advice] : advice;
  const stacked = !!sections?.length;
  const sectionLines = stacked ? sections.map(s => `${s.title}${s.stat ? ` (${s.stat})` : ""}: ${s.body}`) : [];
  const summary = stacked
    ? [[heading, subtitle].filter(Boolean).join(" · "), ...sectionLines, footer].filter(Boolean).join("\n")
    : [heading, subtitle, ...lines].filter(Boolean).join("\n");
  const description = stacked
    ? [[heading, subtitle].filter(Boolean).join(", "), ...sectionLines, footer].filter(Boolean).join(". ")
    : [label === heading ? undefined : heading, subtitle, lines.join(" ")].filter(Boolean).join(". ");
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = usePopupState(false);
  const [focused, setFocused] = usePopupState(false);
  const skipNextFocus = useRef(false);
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => {
    skipNextFocus.current = true;
    setOpen(false);
    setHovered(false);
    setFocused(false);
    queueMicrotask(() => { skipNextFocus.current = false; });
  };
  usePopoverDismiss(open, control, trigger, close);
  useLayoutEffect(() => { if (open) panel.current?.focus({ preventScroll: true }); }, [open]);

  const preview = !open && (hovered || focused);
  const showPanel = open || preview;
  const content = stacked ? <>
    <div className="header-notice-top">
      <span>{heading}</span>
      {subtitle && <span>{subtitle}</span>}
    </div>
    {sections.map(section => <section key={section.title} className="header-notice-section">
      <div className="header-notice-section-head">
        <strong>{section.title}</strong>
        {section.stat && <span className={`header-notice-stat${section.critical ? " is-critical" : ""}`}>{section.stat}</span>}
      </div>
      <p>{section.body}</p>
    </section>)}
    {footer && <p className="header-notice-foot">{footer}</p>}
    {open && children}
  </> : <>
    <strong>{heading}</strong>
    {subtitle && <span className="header-notice-meta">{subtitle}</span>}
    {lines.map(line => <p key={line}>{line}</p>)}
    {open && children}
  </>;

  return <div ref={control} className={`header-notice ${className}`}>
    <button ref={trigger} type="button" className="btn-icon" aria-label={label}
      title={showPanel ? undefined : summary} aria-description={description}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onPointerEnter={e => { if (e.pointerType !== "touch") setHovered(true); }}
      onPointerLeave={() => setHovered(false)}
      onFocus={e => {
        if (skipNextFocus.current) { skipNextFocus.current = false; return; }
        if (keyboardFocused(e.currentTarget)) setFocused(true);
      }}
      onBlur={() => setFocused(false)}
      onKeyDown={e => {
        if (preview && e.key === "Escape") {
          setHovered(false);
          setFocused(false);
        }
      }}
      onClick={() => {
        if (open) close();
        else { setHovered(false); setFocused(false); setOpen(true); }
      }}>
      {icon}
    </button>
    <span className="sr-only" role={critical ? "alert" : "status"}>{summary}</span>
    {open && <div ref={panel} id={id} className="header-notice-panel" role="dialog" aria-label={label}
      tabIndex={-1} data-escape-owner>{content}</div>}
    {preview && <div className="header-notice-panel is-preview" aria-hidden>{content}</div>}
  </div>;
}
