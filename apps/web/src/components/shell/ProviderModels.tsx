import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { AgentId } from "@scarlet/shared";
import { activeDevice } from "../../lib/client";
import { cachedComputer } from "../../lib/linkedDevices";
import { refreshLinkedProjectCatalog, useLinkedProjectCatalog } from "../../stores/computerScope";
import { AGENT_LABEL, onlineAgents, useHostsStore } from "../../stores/hosts";
import { modelChoices, modelSearchText, useModelPreferences, visibleModelChoices, type ModelChoice } from "../../stores/modelPicker";
import { useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { FavoriteButton } from "../agent/FavoriteButton";
import { ProviderIcon } from "../agent/ModelProviders";
import { Icon, InlineError, Loading, SectionTitle, Toggle } from "../ui/primitives";

/** A provider with more models than this gets a filter, Hide all, and its hidden models under their own heading. */
const LONG_LIST = 8;

interface ScrollCue {
  canScrollUp: boolean;
  canScrollDown: boolean;
  activeBelow: number;
  hiddenBelow: number;
}

const EMPTY_SCROLL_CUE: ScrollCue = {
  canScrollUp: false,
  canScrollDown: false,
  activeBelow: 0,
  hiddenBelow: 0,
};

function formatScrollCue(activeBelow: number, hiddenBelow: number, totalHidden: number): string {
  const totalBelow = activeBelow + hiddenBelow;
  if (totalBelow > 0) {
    if (activeBelow > 0 && hiddenBelow > 0) {
      return `${totalBelow} more ${totalBelow === 1 ? "model" : "models"} below · ${hiddenBelow} hidden`;
    }
    if (hiddenBelow > 0) {
      const someHiddenVisible = hiddenBelow < totalHidden;
      return `${hiddenBelow}${someHiddenVisible ? " more" : ""} hidden ${hiddenBelow === 1 ? "model" : "models"} below`;
    }
    return `${activeBelow} more ${activeBelow === 1 ? "model" : "models"} below`;
  }
  if (totalHidden > 0) {
    return `${totalHidden} hidden ${totalHidden === 1 ? "model" : "models"} below`;
  }
  return "More models below";
}

/** How many of a provider's models the selector shows, and the way to its list. */
export function ModelsShownButton({ id, catalog, shown, open, onToggle }: {
  id: string; catalog: ModelChoice[]; shown: ReadonlySet<ModelChoice>; open: boolean; onToggle(): void;
}) {
  const count = catalog.filter(m => shown.has(m)).length;
  const total = catalog.length;
  return (
    <button type="button" className="btn-quiet" aria-expanded={open} aria-controls={open ? id : undefined} onClick={onToggle}>
      {count === total ? count : `${count} of ${total}`} {total === 1 ? "model" : "models"} shown
      <span className={`inline-flex transition-transform ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={11} /></span>
    </button>
  );
}

/** One provider's models: which the selector shows, and which are favorites. */
export function ProviderModels({ id, provider, catalog, shown }: {
  id: string; provider: AgentId; catalog: ModelChoice[]; shown: ReadonlySet<ModelChoice>;
}) {
  const { favorites, setVisible } = useModelPreferences();
  const [search, setSearch] = useState("");
  const [scrollCue, setScrollCue] = useState<ScrollCue>(EMPTY_SCROLL_CUE);
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const long = catalog.length > LONG_LIST;
  const query = long ? modelSearchText(search) : "";
  const visible = catalog.filter(m => shown.has(m)).length;
  const matches = catalog.filter(m => !query || modelSearchText(`${m.label} ${m.model ?? ""}`).includes(query));
  const hiddenRows = matches.filter(m => !shown.has(m));
  // A short list keeps the provider's order, so a row stays put when it is switched off.
  const sections: { label?: string; count?: number; rows: ModelChoice[] }[] = !long ? [{ rows: matches }] : [
    { label: "Favorites", rows: matches.filter(m => shown.has(m) && favorites.includes(m.key)) },
    { label: "Models", rows: matches.filter(m => shown.has(m) && !favorites.includes(m.key)) },
    { label: "Hidden", count: hiddenRows.length, rows: hiddenRows },
  ].filter(section => section.rows.length > 0);

  const measureScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) {
      setScrollCue(prev => (prev === EMPTY_SCROLL_CUE ? prev : EMPTY_SCROLL_CUE));
      return;
    }
    const canScrollUp = el.scrollTop > 2;
    const canScrollDown = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    let activeBelow = 0;
    let hiddenBelow = 0;
    if (canScrollDown) {
      const box = el.getBoundingClientRect();
      if (box.height > 0) {
        for (const row of el.querySelectorAll<HTMLLIElement>("li[data-model-state]")) {
          const rect = row.getBoundingClientRect();
          if (rect.height > 0 && rect.bottom > box.bottom + 4) {
            if (row.dataset.modelState === "hidden") hiddenBelow++;
            else activeBelow++;
          }
        }
      }
    }
    setScrollCue(prev =>
      prev.canScrollUp === canScrollUp &&
      prev.canScrollDown === canScrollDown &&
      prev.activeBelow === activeBelow &&
      prev.hiddenBelow === hiddenBelow
        ? prev
        : { canScrollUp, canScrollDown, activeBelow, hiddenBelow },
    );
  }, []);

  useLayoutEffect(() => {
    measureScroll();
  }, [measureScroll, search, matches.length, shown, favorites]);

  useEffect(() => {
    const list = listRef.current;
    const content = contentRef.current;
    if (!list) return;
    window.addEventListener("resize", measureScroll);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measureScroll) : null;
    observer?.observe(list);
    if (content) observer?.observe(content);
    return () => {
      window.removeEventListener("resize", measureScroll);
      observer?.disconnect();
    };
  }, [measureScroll, matches.length]);

  const scrollBehavior = (): ScrollBehavior =>
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

  /** Scroll the list to the top `to` picks for it, then measure what is left below. */
  const scrollList = (to: (el: HTMLDivElement) => number) => {
    const el = listRef.current;
    if (!el) return;
    const top = to(el);
    if (typeof el.scrollTo === "function") el.scrollTo({ top, behavior: scrollBehavior() });
    else el.scrollTop = top;
    measureScroll();
  };

  const scrollMore = () => scrollList(el => {
    const step = Math.max(Math.round(el.clientHeight * 0.8), 160);
    return Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + step);
  });

  const scrollToTop = () => scrollList(() => 0);

  const scrollCueLabel = formatScrollCue(scrollCue.activeBelow, scrollCue.hiddenBelow, hiddenRows.length);

  return (
    <div id={id} className="mt-2 pl-7" role="group" aria-label={`${AGENT_LABEL[provider]} models`}>
      {long && (
        <div className="flex flex-wrap items-center gap-2 pb-2">
          <label className="field flex min-w-32 flex-1 items-center gap-2 text-muted">
            <Icon name="search" />
            <input type="search" className="min-w-0 flex-1 bg-transparent text-fg outline-none" aria-label="Filter models" placeholder={`Filter ${AGENT_LABEL[provider]} models…`} value={search} onChange={e => setSearch(e.target.value)} />
          </label>
          <button type="button" className="btn-quiet -mr-3" aria-label={`${visible ? "Hide" : "Show"} all ${AGENT_LABEL[provider]} models`} onClick={() => setVisible(catalog.map(m => m.key), visible === 0)}>{visible ? "Hide all" : "Show all"}</button>
        </div>
      )}
      {!visible && !query && <p className="pb-2 text-[13px] text-muted">Turn on the models you want to see in the model selector.</p>}
      {!matches.length && <p className="py-4 text-[13px] text-muted">No matching models.</p>}
      {matches.length > 0 && <>
        <div className={`relative${long ? " -mr-[15px]" : ""}`}>
          <div ref={listRef} onScroll={measureScroll} className={long ? "model-list-scroll max-h-[46vh] overflow-y-auto pr-[15px]" : undefined}>
            <div ref={contentRef} data-log-private>
              {sections.map((section, index) => (
                <section key={section.label ?? "all"} className={index > 0 ? "mt-2" : undefined}>
                  {section.label && <h4 className="eyebrow flex items-center gap-1 border-b border-line py-2">
                    <span>{section.label}</span>
                    {section.count != null && <span className="tnum">· {section.count}</span>}
                  </h4>}
                  <ul className={`divide-y divide-line/60${section.label ? "" : " border-t border-line/60"}`}>
                    {section.rows.map(m => {
                      const on = shown.has(m);
                      // The ID tells two models with one name apart, and is noise beside any other.
                      const twin = catalog.some(other => other !== m && other.label === m.label);
                      return (
                        <li key={m.key} data-model-state={on ? "active" : "hidden"} className="flex items-center gap-2 py-1">
                          <FavoriteButton choice={m} />
                          <div className="flex min-w-0 flex-1 items-baseline gap-2" title={m.model}>
                            <span className={`truncate text-[13px] ${on ? "text-fg" : "text-dim"}`}>{m.label}</span>
                            {twin && m.model && <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-dim">{m.model}</span>}
                          </div>
                          <Toggle checked={on} label={`Show ${AGENT_LABEL[m.agent]} · ${m.label} in selector`} onChange={v => setVisible([m.key], v)} />
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
          </div>
          {scrollCue.canScrollUp && (
            <div aria-hidden className="pointer-events-none absolute left-0 right-[15px] top-0 h-5 bg-gradient-to-b from-panel to-transparent" />
          )}
          {scrollCue.canScrollDown && (
            <div aria-hidden className="pointer-events-none absolute left-0 right-[15px] bottom-0 h-8 bg-gradient-to-t from-panel via-panel/80 to-transparent" />
          )}
        </div>
        {(scrollCue.canScrollDown || scrollCue.canScrollUp) && (
          <div className="mt-1 border-t border-line/70 pt-2">
            <button
              type="button"
              onClick={scrollCue.canScrollDown ? scrollMore : scrollToTop}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-bg/50 px-3 py-1.5 text-xs text-muted transition-colors hover:bg-raised hover:text-fg"
            >
              <span className={scrollCue.canScrollDown ? "inline-flex" : "inline-flex rotate-180"}>
                <Icon name="down" size={12} />
              </span>
              <span>{scrollCue.canScrollDown ? scrollCueLabel : "Back to top"}</span>
            </button>
          </div>
        )}
      </>}
    </div>
  );
}

/**
 * The models of a project open from a linked computer, which can differ from this computer's. These rows
 * only show and hide: accounts are managed in the card above.
 */
export function LinkedModels() {
  const { hosts, status, error } = useLinkedProjectCatalog();
  const { customOpenaiModels, customClaudeModels, customGeminiModels } = useHostsStore();
  const prefs = useModelPreferences();
  const appModel = useUiStore(s => s.agent);
  const projectModel = useProjectStore(s => s.current?.project.chatModel);
  const [opened, setOpened] = useState<AgentId>();
  useEffect(() => {
    void refreshLinkedProjectCatalog();
    window.addEventListener("scarlet:reconnected", refreshLinkedProjectCatalog);
    return () => window.removeEventListener("scarlet:reconnected", refreshLinkedProjectCatalog);
  }, []);
  const computer = cachedComputer(activeDevice).name;
  const choices = modelChoices(onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels));
  const shown = new Set(visibleModelChoices(choices, projectModel ?? appModel, prefs));
  const providers = [...new Set(choices.map(m => m.agent))];
  let body: ReactNode = null;
  if (providers.length) {
    body = <ul className="divide-y divide-line/60" aria-label={`Models on ${computer}`}>
      {providers.map(provider => {
        const catalog = choices.filter(m => m.agent === provider);
        const id = `linked-models-${provider}`;
        return <li key={provider} className="py-2.5" data-linked-provider={provider}>
          <div className="flex items-center gap-3">
            <ProviderIcon id={provider} size={16} />
            <span className="min-w-0 flex-1 text-[13px]">{AGENT_LABEL[provider]}</span>
            <ModelsShownButton id={id} catalog={catalog} shown={shown} open={opened === provider}
              onToggle={() => setOpened(opened === provider ? undefined : provider)} />
          </div>
          {opened === provider && <ProviderModels id={id} provider={provider} catalog={catalog} shown={shown} />}
        </li>;
      })}
    </ul>;
  } else if (status === "loading") body = <Loading label="Reading models…" />;
  else if (!error) body = <p className="text-[13px] text-muted">No models available on {computer}.</p>;
  return (
    <section className="card p-5" id="linked-models" aria-labelledby="linked-models-heading" data-log-private>
      <SectionTitle><span id="linked-models-heading">Models on {computer}</span></SectionTitle>
      <p className="mb-2 text-[13px] text-muted">This project runs on {computer}. Choose which models its selector shows.</p>
      {body}
      {error && <InlineError>Couldn’t refresh models on {computer}. {error}</InlineError>}
    </section>
  );
}
