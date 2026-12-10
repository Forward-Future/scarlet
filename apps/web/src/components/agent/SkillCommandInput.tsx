import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import type { SavedLut, StyleGuideRecord } from "@scarlet/shared";
import type { MessageTimestamp } from "../../lib/messageTimestamps";
import { errorMessage } from "../../lib/client";
import { isComposing } from "../../lib/hotkeys";
import { lutMention, useLutsStore } from "../../stores/luts";
import { matchesBinding, useShortcutsStore } from "../../stores/shortcuts";
import { skillCommands, useSkillsStore, type SkillCommand } from "../../stores/skills";
import { styleGuideCommands, useStyleGuidesStore } from "../../stores/styleGuides";
import { Icon } from "../ui/primitives";
import { useTokenList } from "./useTokenList";

export interface PromptHint { text: string; dismiss(): void }

interface Props {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  skills: SkillCommand[];
  id: string;
  placeholder: string;
  suggestion?: PromptHint;
  timestamps?: MessageTimestamp[];
  onTimestamp?(time: number): void;
  onChange(value: string): void;
  onSubmit(): void;
  /** No list opens: a skill's own page has no skills to pick. */
  plain?: boolean;
  /** Bumped when an external control inserts `/` or `@` and wants the picker open at the current caret. */
  openListTick?: number;
  disabled?: boolean;
  ariaLabel?: string;
}

/**
 * The message box's text, with the list that opens over it as the editor types: `/` lists the editing skills and,
 * under them, the LUTs the editor saved, which go into the message by name. What
 * follows the sign filters the list, ↑ ↓ light a row, Enter or Tab puts its name in the box and Esc puts the list away.
 */
export function SkillCommandInput({ inputRef, value, skills, id, placeholder, suggestion, timestamps, onTimestamp, onChange, onSubmit, plain, openListTick, disabled, ariaLabel }: Props) {
  const sendKey = useShortcutsStore(s => s.bindings.chatSend);
  const list = useTokenList(inputRef, value, onChange);
  const { caret, index } = list;
  const [, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const listId = useId();
  const activeRow = useRef<HTMLButtonElement>(null);
  const status = useSkillsStore(s => s.status);
  const load = useSkillsStore(s => s.load);
  const updateSkill = useSkillsStore(s => s.update);
  const [favError, setFavError] = useState("");
  const styleGuides = useStyleGuidesStore(s => s.styleGuides);
  const styleStatus = useStyleGuidesStore(s => s.status);
  const loadStyleGuides = useStyleGuidesStore(s => s.load);
  const luts = useLutsStore(s => s.luts);
  const lutStatus = useLutsStore(s => s.status);
  const loadLuts = useLutsStore(s => s.load);

  const skillToken = caret === null || plain ? undefined : skillCommands(value).find(t => t.start < caret && caret <= t.end);
  const styleToken = caret === null || plain || skillToken ? undefined : styleGuideCommands(value).find(t => t.start < caret && caret <= t.end);
  const mode: "skill" | "style" | null = skillToken ? "skill" : styleToken ? "style" : null;
  const token = skillToken ?? styleToken;
  const open = list.focused && !list.dismissed && !!token;
  const query = token && caret !== null ? value.slice(token.start + 1, caret).toLowerCase() : "";

  const skillMatches = open && mode === "skill"
    ? skills
      .filter(s => s.name.includes(query) || s.description.toLowerCase().includes(query))
      .sort((a, b) =>
        Number(!!query && b.name === query) - Number(!!query && a.name === query) ||
        // A name that starts with what was typed comes before a favorite that only mentions it: Enter picks the one typed.
        // A bare / starts every name, so the favorites stay on top.
        Number(b.name.startsWith(query)) - Number(a.name.startsWith(query)) ||
        Number(!!b.favorite) - Number(!!a.favorite) ||
        a.name.localeCompare(b.name)
      )
    : [];
  const styleMatches = open && mode === "style"
    ? styleGuides.filter(g => g.name.includes(query) || g.description.toLowerCase().includes(query))
      .sort((a, b) => Number(b.name.startsWith(query)) - Number(a.name.startsWith(query)) || Number(b.isDefault) - Number(a.isDefault))
    : [];
  // Saved LUTs sit under the skills in the same list: typing after / filters both, and the rows are stepped as one.
  const lutMatches = open && mode === "skill" ? luts.filter(l => l.name.toLowerCase().includes(query)) : [];
  const matchCount = mode === "style" ? styleMatches.length : skillMatches.length + lutMatches.length;
  const activeIndex = list.activeIndex(matchCount);
  const activeSkill: SkillCommand | undefined = mode === "skill" ? skillMatches[activeIndex] : undefined;
  const activeLut: SavedLut | undefined = mode === "skill" ? lutMatches[activeIndex - skillMatches.length] : undefined;
  const activeStyle: StyleGuideRecord | undefined = mode === "style" ? styleMatches[activeIndex] : undefined;
  const activeName = activeStyle?.name ?? activeSkill?.name;
  // When no style guides exist yet and the editor types bare "@", pre-highlight "+ Create a style guide"
  // so pressing Enter opens the style guide creator instead of doing nothing or sending bare "@".
  const defaultToCreate = mode === "style" && styleStatus === "ready" && matchCount === 0 && !query;
  const createSelected = index === "create" || defaultToCreate;
  const activeId = createSelected
    ? `${listId}-create-action`
    : activeLut ? `${listId}-lut-${activeLut.id}`
    : activeName ? `${listId}-${mode}-${activeName}` : undefined;

  useEffect(() => {
    if (!openListTick || !inputRef.current) return;
    list.focus(inputRef.current);
  }, [openListTick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (mode === "skill" && status === "idle") void load();
    if (mode === "skill" && lutStatus === "idle") void loadLuts();
    if (mode === "style" && styleStatus === "idle") void loadStyleGuides();
  }, [mode, status, load, styleStatus, loadStyleGuides, lutStatus, loadLuts]);
  useEffect(() => {
    if (!open || mode !== "skill") setFavError("");
  }, [open, mode]);
  useEffect(() => {
    activeRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  const chooseSkill = (row: SkillCommand) => list.replaceToken(token, "/" + row.name);
  const chooseLut = (row: SavedLut) => list.replaceToken(token, lutMention(row));
  const toggleFavorite = (skill: SkillCommand) => {
    setFavError("");
    void updateSkill(skill.id, { favorite: !skill.favorite }).catch(err => setFavError(`${skill.name}: ${errorMessage(err)}`));
  };
  const chooseStyle = (row: StyleGuideRecord) => list.replaceToken(token, "@" + row.name);

  const hint = suggestion?.text ?? placeholder;
  const acceptSuggestion = () => {
    if (suggestion && inputRef.current?.value === "") list.replaceToken({ start: 0, end: 0 }, suggestion.text, false);
  };

  function createAction() {
    list.close();
    if (mode === "style") {
      navigate("/settings/styles/new");
      return;
    }
    setSearch(previous => {
      const next = new URLSearchParams(previous);
      next.set("createSkill", "1");
      return next;
    }, { replace: true });
  }

  const overlay = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (overlay.current && inputRef.current) overlay.current.scrollTop = inputRef.current.scrollTop;
  }, [value, timestamps, inputRef]);
  const markedText: ReactNode[] = [];
  let end = 0;
  for (const stamp of timestamps ?? []) {
    markedText.push(<span key={`before-${stamp.start}`} aria-hidden="true">{value.slice(end, stamp.start)}</span>, <button key={stamp.start} type="button" className="composer-timestamp"
      aria-label={`Jump to ${stamp.text}`} title={`Jump to ${stamp.text}`}
      onMouseDown={e => e.preventDefault()} onClick={() => onTimestamp?.(stamp.time)}>{stamp.text}</button>);
    end = stamp.start + stamp.text.length;
  }

  return <>
    <div className="composer-message">
      <span aria-hidden="true">{value || hint}{"​"}</span>
      <textarea id={id} ref={inputRef} rows={1} className="placeholder:text-dim" disabled={disabled} aria-label={ariaLabel}
        placeholder={hint} data-log-label={suggestion ? "Message box" : undefined}
        aria-description={suggestion ? `Suggested message “${suggestion.text}” Press Tab to use it or Escape to dismiss it.` : plain ? undefined : "Type / to choose an editing skill, or @ to choose a style."}
        data-escape-owner={suggestion && list.focused ? "" : undefined}
        aria-autocomplete={suggestion ? "both" : "list"} aria-haspopup="listbox" aria-controls={open ? listId : undefined}
        aria-activedescendant={activeId} value={value}
        onScroll={e => { if (overlay.current) overlay.current.scrollTop = e.currentTarget.scrollTop; }}
        onSelect={e => { list.syncCaret(e.currentTarget); }}
        onFocus={e => list.focus(e.currentTarget)}
        onBlur={() => list.setFocused(false)}
        onCompositionStart={suggestion?.dismiss}
        onChange={e => {
          // WebKit can return the caret from a native dialog before the textarea receives another focus event.
          list.setFocused(document.activeElement === e.currentTarget);
          list.typed(e.currentTarget);
          onChange(e.target.value);
        }}
        onKeyDown={e => {
          if (e.defaultPrevented || isComposing(e)) return;
          if (suggestion && (e.key === "Tab" || e.key === "Escape") && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) {
              if (e.key === "Tab") acceptSuggestion();
              else suggestion.dismiss();
            }
            return;
          }
          if (open && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (list.navigate(e, matchCount)) return;
            // Enter still completes a suggestion. A complete or unmatched command follows the normal send shortcut.
            const exact = e.key === "Enter" && activeName === query && caret === token?.end;
            if ((e.key === "Enter" || e.key === "Tab") && !exact && (createSelected || activeSkill || activeLut || activeStyle)) {
              e.preventDefault();
              if (e.repeat) return;
              if (createSelected) createAction();
              else if (activeSkill) chooseSkill(activeSkill);
              else if (activeLut) chooseLut(activeLut);
              else if (activeStyle) chooseStyle(activeStyle);
              return;
            }
            if (e.key === "Enter" && !exact) {
              const retry = mode === "skill" ? status === "error" && load : styleStatus === "error" && loadStyleGuides;
              if (retry || caret !== token?.end) {
                e.preventDefault();
                if (retry && !e.repeat) void retry();
                return;
              }
            }
          }
          if (e.key === "Enter" && !e.shiftKey && (sendKey === "Enter" || matchesBinding(e, sendKey))) {
            e.preventDefault();
            // Held down, Enter is one press: its repeats don't send whatever the box shows next.
            if (!e.repeat) onSubmit();
          }
          if (e.key === "Escape") e.currentTarget.blur();
        }} />
      {markedText.length > 0 && <div ref={overlay} className="composer-timestamp-overlay">
        {markedText}<span aria-hidden="true">{value.slice(end)}{"​"}</span>
      </div>}
    </div>
    {suggestion && <button type="button" className="composer-prompt-tab" tabIndex={-1}
      aria-label="Use suggested prompt" title="Use suggested prompt (Tab)"
      onMouseDown={e => e.preventDefault()} onClick={acceptSuggestion}>Tab</button>}
    {open && mode === "skill" && <div className="composer-skills" role="listbox" id={listId} aria-label="Skills" data-shortcut-overlay>
      <div className="composer-skill-head">
        <div className="eyebrow">Skills</div>
        <button type="button" className="composer-skill-switch" tabIndex={-1}
          title="Switch to @ styles for captions, graphics, transitions, sounds, and color"
          onMouseDown={e => e.preventDefault()}
          onClick={() => list.replaceToken(token, "@", false)}>
          <span className="font-mono">@</span> Styles
        </button>
      </div>
      <div className="composer-skill-list">
        {skillMatches.map((skill, i) => {
          const prev = skillMatches[i - 1];
          const divider = !!prev?.favorite && !skill.favorite;
          return <Fragment key={skill.name}>
            {divider && <div className="composer-skill-divider" role="separator" />}
            <div className={`composer-skill-row${skill === activeSkill ? " is-active" : ""}`}>
              <button type="button" role="option" tabIndex={-1}
                id={`${listId}-skill-${skill.name}`} aria-selected={skill === activeSkill} ref={skill === activeSkill ? activeRow : undefined}
                className="composer-skill-pick"
                onMouseDown={e => e.preventDefault()} onClick={() => chooseSkill(skill)}>
                <span className="block truncate font-mono text-[12px]" title={`/${skill.name}`}>/{skill.name}</span>
                {skill.description && <span className="block truncate text-muted text-[12px]" title={skill.description}>{skill.description}</span>}
              </button>
              {!skill.alias && <button type="button" tabIndex={-1}
                className={`composer-skill-star shrink-0${skill.favorite ? " is-favorite" : ""}`}
                aria-label={skill.favorite ? `Unfavorite ${skill.name}` : `Favorite ${skill.name}`}
                aria-pressed={!!skill.favorite}
                title={skill.favorite ? "Remove from favorites" : "Favorite skill"}
                onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }}
                onClick={e => { e.stopPropagation(); toggleFavorite(skill); }}>
                <Icon name={skill.favorite ? "star-filled" : "star"} size={13} />
              </button>}
            </div>
          </Fragment>;
        })}
      </div>
      {lutMatches.length > 0 && <>
        {skillMatches.length > 0 && <div className="composer-skill-divider" role="separator" />}
        <div className="eyebrow px-2 pb-1">LUTs</div>
        <div className="composer-skill-list">
          {lutMatches.map(lut => <div key={lut.id} className={`composer-skill-row${lut === activeLut ? " is-active" : ""}`}>
            <button type="button" role="option" tabIndex={-1}
              id={`${listId}-lut-${lut.id}`} aria-selected={lut === activeLut} ref={lut === activeLut ? activeRow : undefined}
              className="composer-skill-pick" title={lut.fileName}
              onMouseDown={e => e.preventDefault()} onClick={() => chooseLut(lut)}>
              <span className="block truncate text-[12px]">{lut.name}</span>
            </button>
          </div>)}
        </div>
      </>}
      {!skillMatches.length && !lutMatches.length && <div role="status" className="px-2 py-1 text-muted text-[12px]">
        {status === "error" ? <>Couldn’t load skills. <button type="button" className="underline" onMouseDown={e => e.preventDefault()} onClick={() => void load()} title="Press Enter to retry">Retry</button></>
          : status !== "ready" ? "Loading skills…" : query ? "No matching skills." : "No skills turned on."}
      </div>}
      {favError && <div role="alert" className="px-2 py-1 text-bad text-[12px]">{favError}</div>}
      <div className="composer-skill-footer">
        <button type="button" role="option" tabIndex={-1} id={`${listId}-create-action`} aria-selected={index === "create"}
          onMouseDown={e => e.preventDefault()} onClick={createAction}>
          <Icon name="plus" size={14} /> Create a skill
        </button>
      </div>
    </div>}
    {open && mode === "style" && <div className="composer-skills" role="listbox" id={listId} aria-label="Styles" data-shortcut-overlay>
      <div className="composer-skill-head">
        <div className="eyebrow">Styles</div>
        {styleGuides.length > 0 && <button type="button" className="composer-skill-switch" tabIndex={-1}
          onMouseDown={e => e.preventDefault()}
          onClick={() => { list.close(); navigate("/settings/styles"); }}>
          Manage
        </button>}
      </div>
      <div className="composer-skill-list">
        {styleMatches.map(guide => <button key={guide.id} type="button" role="option" tabIndex={-1}
          id={`${listId}-style-${guide.name}`} aria-selected={guide === activeStyle} ref={guide === activeStyle ? activeRow : undefined}
          onMouseDown={e => e.preventDefault()} onClick={() => chooseStyle(guide)}>
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate font-mono text-[12px]" title={`@${guide.name}`}>@{guide.name}</span>
            {guide.isDefault && <span className="shrink-0 whitespace-nowrap text-[10.5px] text-dim">Default</span>}
          </span>
          {guide.description && <span className="block truncate text-muted text-[12px]" title={guide.description}>{guide.description}</span>}
        </button>)}
      </div>
      {!styleMatches.length && <div role="status" className="px-2 py-1 text-muted text-[12px]">
        {styleStatus === "error" ? <>Couldn’t load styles. <button type="button" className="underline" onMouseDown={e => e.preventDefault()} onClick={() => void loadStyleGuides()} title="Press Enter to retry">Retry</button></>
          : styleStatus !== "ready" ? "Loading styles…" : query ? "No matching styles." : "No styles yet. Set up captions, graphics, transitions, sounds, and color."}
      </div>}
      <div className="composer-skill-footer">
        <button type="button" role="option" tabIndex={-1} id={`${listId}-create-action`} aria-selected={createSelected}
          onMouseDown={e => e.preventDefault()} onClick={createAction}>
          <Icon name="plus" size={14} /> Create a style
        </button>
      </div>
    </div>}
  </>;
}
