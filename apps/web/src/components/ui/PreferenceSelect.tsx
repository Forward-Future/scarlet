import { PageCovered } from "../../lib/pageVisibility";
import { Fragment, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { isComposing, mediaPlaying } from "../../lib/hotkeys";
import { Icon } from "./primitives";

/**
 * `status` is a quiet trailing mark beside the label (such as a connected dot), kept out of the leading icon column
 * so every row aligns; `detail` is a second, dimmer line under the label; `tag` is a word at the row's right, such as
 * "Now"; `divider` draws a quiet hairline above the row; a new `group` starts a heading over the rows that share it,
 * such as a day.
 */
type Choice<T> = {
  value: T;
  label: string;
  icon?: ReactNode;
  status?: ReactNode;
  detail?: string;
  tag?: ReactNode;
  divider?: boolean;
  group?: string;
};

/** Where the list can be seen: inside the open dialog or the element that is full screen, which draw over the page. */
function layerOf(trigger: HTMLElement | null) {
  const full = document.fullscreenElement;
  return trigger?.closest("dialog") ?? (full?.contains(trigger) ? full : document.body);
}

function searchText(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

/**
 * `title` is what the field says on hover, such as its whole value where a narrow place cuts it short. `more` ends a
 * long list that shows only its latest choices: picking it shows the rest and leaves the list open.
 */
export function PreferenceSelect<const T extends string | number>({ id, label, options, value, onChange, onClose, disabled, compact, valueLabel, valueIcon, className, title, more, searchable, menuClassName, attachedTo }: {
  id?: string; label?: string; options: Choice<T>[]; value: T; onChange(value: NoInfer<T>): void; onClose?(): void;
  disabled?: boolean; compact?: boolean; valueLabel?: string; valueIcon?: ReactNode; className?: string; title?: string; more?: { label: string; onPick(): void };
  searchable?: boolean;
  menuClassName?: string;
  /** Join the menu to the full face of a compound control, including when only its chevron opens it. */
  attachedTo?: RefObject<HTMLElement | null>;
}) {
  const generatedId = useId();
  const triggerId = id ?? generatedId;
  const list = triggerId + "-choices";
  const [active, setActive] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const trigger = useRef<HTMLButtonElement | HTMLInputElement>(null);
  const panel = useRef<HTMLUListElement>(null);
  const needle = searchable ? searchText(query) : "";
  const visibleOptions = needle ? options.filter(option => searchText(option.label).includes(needle)) : options;
  const visibleMore = needle ? undefined : more;
  const selected = visibleOptions.findIndex(option => option.value === value);
  const initialIndex = Math.max(0, selected);
  const covered = useContext(PageCovered);
  const unavailable = covered || disabled || options.length === 0;
  const open = active !== null && !unavailable;
  // The rows the keys step through: every choice, then `more` when there is one.
  const last = visibleOptions.length - (visibleMore ? 0 : 1);
  const index = Math.min(active ?? 0, last);

  function dismiss() {
    setActive(null);
    setQuery("");
  }

  useEffect(() => { if (unavailable) dismiss(); }, [unavailable]);

  function choose(i: number) {
    if (visibleMore && i === visibleOptions.length) return visibleMore.onPick();
    const option = visibleOptions[i];
    if (option && option.value !== value && !trigger.current?.matches(":disabled")) onChange(option.value);
    dismiss();
    onClose?.();
  }

  // Escape scrolling panes, while staying inside the top layer the field is in.
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = attachedTo?.current ?? trigger.current!;
    const gap = attachedTo ? 0 : 4;
    const menu = panel.current!;
    function place() {
      const box = anchor.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - 8;
      const above = box.top - 8;
      menu.style.minWidth = Math.min(box.width, window.innerWidth - 16) + "px";
      const heightLimit = searchable ? 320 : Infinity;
      const upwards = Math.min(menu.scrollHeight + 2, heightLimit) > below && above > below;
      menu.style.maxHeight = Math.max(0, Math.min(upwards ? above : below, heightLimit)) + "px";
      menu.style.top = (upwards ? box.top - menu.offsetHeight - gap : box.bottom + gap) + "px";
      menu.style.left = Math.max(8, Math.min(box.left, window.innerWidth - menu.offsetWidth - 8)) + "px";
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    observer.observe(menu);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, searchable, visibleOptions.length, attachedTo]);

  useLayoutEffect(() => {
    if (open) document.getElementById(list + "-" + index)?.scrollIntoView({ block: "nearest" });
  }, [open, index, query]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (e: PointerEvent) => {
      if (!trigger.current?.contains(e.target as Node) && !panel.current?.contains(e.target as Node)) dismiss();
    };
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [open]);

  const current = options.find(option => option.value === value);
  const shownLabel = valueLabel ?? current?.label ?? value;
  const shownIcon = valueIcon !== undefined ? valueIcon : current?.icon;
  const triggerClass = [compact ? "preference-select compact" : "preference-select", className].filter(Boolean).join(" ");
  function onKeyDown(e: KeyboardEvent) {
    if (e.defaultPrevented || isComposing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (searchable && (e.key === " " || e.key === "Home" || e.key === "End")) return;
    // While something plays, Space pauses it, as it does from any button that keeps focus.
    if (e.key === " " && !open && mediaPlaying()) return;
    switch (e.key) {
      case "ArrowDown": setActive(open ? Math.max(0, Math.min(last, index + 1)) : initialIndex); break;
      case "ArrowUp": setActive(open ? Math.max(0, index - 1) : initialIndex); break;
      case "Home": setActive(0); break;
      case "End": setActive(last); break;
      case "Enter": case " ":
        if (!open) setActive(initialIndex);
        else if (index >= 0) choose(index);
        break;
      case "Escape": if (!open) return; dismiss(); onClose?.(); break;
      default: {
        if (searchable || e.key.length !== 1) return;
        const match = options.findIndex(option => option.label.toLowerCase().startsWith(e.key.toLowerCase()));
        if (match < 0) return;
        // On the closed field a letter only opens the list on its match: it never changes the value by itself.
        setActive(match);
      }
    }
    e.preventDefault();
    e.stopPropagation();
  }
  const control = {
    role: "combobox", id: triggerId, "aria-label": label, title, disabled: unavailable,
    "aria-expanded": open, "aria-controls": open ? list : undefined,
    "aria-activedescendant": open && index >= 0 ? list + "-" + index : undefined,
    ref: (node: HTMLButtonElement | HTMLInputElement | null) => { trigger.current = node; },
    onBlur: dismiss, onKeyDown,
  };

  return <>
    {searchable ? (
      <div className="relative">
        <input {...control} type="text" className={`${triggerClass} preference-select-search`} aria-autocomplete="list" autoComplete="off" spellCheck={false}
          placeholder={String(shownLabel)} value={query} onClick={() => { if (!open) setActive(initialIndex); }}
          onChange={e => { setQuery(e.currentTarget.value); setActive(0); }} />
        <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-muted" aria-hidden="true">
          <Icon name="search" size={13} />
        </span>
      </div>
    ) : <button {...control} type="button" className={triggerClass}
      onMouseDown={e => e.preventDefault()}
      onClick={e => {
        e.currentTarget.focus();
        setActive(open ? null : initialIndex);
        if (open) onClose?.();
      }}>
      <span className="preference-select-value">
        {shownIcon && <span className="preference-select-icon">{shownIcon}</span>}
        <span className="truncate">{shownLabel}</span>
        {current?.status}
      </span>
      <span className={open ? "-rotate-90" : "rotate-90"}><Icon name="chevron" size={12} /></span>
    </button>}
    {open && createPortal(<ul ref={panel} role="listbox" id={list} aria-labelledby={triggerId} data-shortcut-overlay className={menuClassName ? `preference-options ${menuClassName}` : "preference-options"}
      onMouseDown={e => e.preventDefault()}>
      {visibleOptions.map((option, i) => <Fragment key={option.value}>
        {option.divider && i > 0 && <li role="presentation" className="preference-divider" onMouseDown={e => e.preventDefault()} />}
        {option.group && option.group !== visibleOptions[i - 1]?.group && <li role="presentation" className="preference-group" onMouseDown={e => e.preventDefault()}>{option.group}</li>}
        <li id={list + "-" + i} role="option" aria-selected={i === selected} data-detailed={option.detail ? "" : undefined}
          data-active={i === index} onPointerMove={() => setActive(i)} onMouseDown={e => e.preventDefault()} onClick={() => choose(i)}>
          {option.icon && <span className="preference-option-icon">{option.icon}</span>}
          {option.detail ? (
            <span className="preference-option-text">
              <span className="preference-option-title">
                <span className="preference-option-label">{option.label}</span>
                {option.status}
              </span>
              <span className="preference-option-detail">{option.detail}</span>
            </span>
          ) : (
            <span className="preference-option-main">
              <span className="preference-option-label">{option.label}</span>
              {option.status}
            </span>
          )}
          {option.tag && <span className="preference-option-tag">{option.tag}</span>}
          {i === selected && <span className="preference-option-check"><Icon name="check" size={14} /></span>}
        </li>
      </Fragment>)}
      {visibleMore && <li id={list + "-" + visibleOptions.length} role="option" aria-selected={false} className="preference-more" data-active={index === visibleOptions.length}
        onPointerMove={() => setActive(visibleOptions.length)} onMouseDown={e => e.preventDefault()} onClick={() => choose(visibleOptions.length)}>{visibleMore.label}</li>}
      {last < 0 && <li role="presentation" className="px-2 py-1.5 text-muted"><span role="status">No matches</span></li>}
    </ul>, layerOf(trigger.current))}
  </>;
}
