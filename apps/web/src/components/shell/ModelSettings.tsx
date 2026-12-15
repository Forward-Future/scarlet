import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RECOMMENDED_MODELS, type AgentId } from "@scarlet/shared";
import { activeDevice, IS_MOCK } from "../../lib/client";
import { showsThisComputer } from "../../lib/computerApi";
import { isDesktop } from "../../lib/desktop";
import { ModelProviders } from "../agent/ModelProviders";
import { Link } from "react-router-dom";
import { ModelRefreshButton, ModelRefreshFeedback, useModelRefresh } from "../agent/ModelRefresh";
import { ModelSelectorPicker } from "../agent/ModelSelectorPicker";
import { useModelSelection } from "../agent/useModelSelection";
import { cachedComputer } from "../../lib/linkedDevices";
import { refreshLinkedProjectCatalog, useLinkedProjectCatalog } from "../../stores/computerScope";
import { useProjectStore } from "../../stores/project";
import { AGENT_LABEL, onlineAgents, useHostsStore } from "../../stores/hosts";
import { hiddenModelChoices, modelChoices, modelSearchText, newProjectModel, OPT_IN_PROVIDERS, useModelPreferences, visibleModelChoices, type ModelChoice } from "../../stores/modelPicker";
import { useUiStore } from "../../stores/ui";
import { FavoriteButton } from "../agent/FavoriteButton";
import { AgentSignIn, canSignIn, SIGN_IN_ORDER, useLocalHost } from "./AgentSignIn";
import { Icon, Loading, SectionTitle, Toggle } from "../ui/primitives";
import { PreferenceSelect } from "../ui/PreferenceSelect";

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

// A quiet link, bright enough to tell from the muted sentence it ends.
const SIGN_IN_LINK = "font-medium text-fg underline decoration-transparent underline-offset-[3px] transition-colors hover:decoration-dim whitespace-nowrap";

/** Where sign-in is managed: the setup dialog's own step when there is one, otherwise Settings. */
export function ManageSignIn({ onSignIn }: { onSignIn?: () => void }) {
  return onSignIn
    ? <button className={SIGN_IN_LINK} onClick={onSignIn}>Manage sign-in</button>
    : <Link to="/settings#hosts" className={SIGN_IN_LINK}>Manage sign-in</Link>;
}

function CurrentProjectModel() {
  const name = useProjectStore(s => s.current?.project.name);
  const saving = useProjectStore(s => s.current?.savingModel);
  const linked = showsThisComputer();
  const catalog = useLinkedProjectCatalog();
  const { choices, agents, selected, effective, missing, pick, choose, saveError } =
    useModelSelection("project", linked ? catalog.hosts : undefined);
  const computer = cachedComputer(activeDevice).name;
  useEffect(() => {
    if (!linked) return;
    void refreshLinkedProjectCatalog();
    window.addEventListener("scarlet:reconnected", refreshLinkedProjectCatalog);
    return () => window.removeEventListener("scarlet:reconnected", refreshLinkedProjectCatalog);
  }, [linked]);
  if (name === undefined) return null;
  const hidden = missing && modelChoices(agents).find(m => m.agent === pick.agent && m.model === pick.model);
  const unavailable = missing ? {
    agent: pick.agent, model: pick.model, name: (hidden && hidden.label) || pick.model || AGENT_LABEL[pick.agent],
    status: hidden ? "hidden" : "unavailable",
  } : undefined;
  return <div className="mb-4 border-b border-line pb-4" data-log-private>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 flex-1 basis-44">
        <label className="text-[13px] font-medium text-fg" htmlFor="current-project-model">Current project model</label>
        {saving && <span role="status" className="ml-2 text-xs text-muted">Saving…</span>}
        <p className="mt-0.5 truncate text-xs text-muted" title={`${name} · ${computer}`}>{name} · {computer}</p>
      </div>
      <div className="task-model-pick w-60 max-w-full">
        <ModelSelectorPicker id="current-project-model" label="Current project model"
          choices={choices} agents={agents} value={selected?.key ?? ""} missing={unavailable}
          effort={effective?.effort} serviceTier={effective?.serviceTier}
          triggerLabel={!selected && !unavailable ? "Choose model" : undefined}
          emptyMessage={`No models available on ${computer}.`}
          onChange={({ model, effort, serviceTier }) => {
            const choice = choices.find(m => m.key === model);
            if (!choice) return;
            if (choice.key === selected?.key) choose({ effort, serviceTier });
            else choose({ agent: choice.agent, model: choice.model });
          }} />
      </div>
    </div>
    {saveError && <p role="alert" className="mt-1 text-xs text-warn">{saveError}</p>}
    {linked && catalog.error && <p role="alert" className="mt-1 text-xs text-warn">Couldn’t refresh models on {computer}. {catalog.error}</p>}
  </div>;
}

export function ModelSettings({ onSignIn, projectOpen = false }: { onSignIn?: () => void; projectOpen?: boolean } = {}) {
  const { hosts, customOpenaiModels, customClaudeModels, customGeminiModels, status, error } = useHostsStore();
  const prefs = useModelPreferences();
  const appModel = useUiStore(s => s.agent);
  const { favorites, setVisible } = prefs;
  const [search, setSearch] = useState("");
  const [scrollCue, setScrollCue] = useState<ScrollCue>(EMPTY_SCROLL_CUE);
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const localRefresh = useModelRefresh();
  const linked = useLinkedProjectCatalog(s => projectOpen && showsThisComputer() ? s : undefined);
  const refresh = linked ? {
    ...localRefresh,
    busy: localRefresh.busy || linked.status === "loading",
    result: linked.error && localRefresh.result === "done" ? null : localRefresh.result,
    refresh: async () => { await Promise.all([localRefresh.refresh(), refreshLinkedProjectCatalog()]); },
  } : localRefresh;
  const [source, setSource] = useState<"project" | "local">("project");
  const projectCatalog = source === "project" ? linked : undefined;
  const projectModel = useProjectStore(s => projectOpen ? s.current?.project.chatModel : undefined);
  const localHost = useLocalHost();
  const remote = Boolean(projectCatalog) || (Boolean(activeDevice) && !showsThisComputer());
  const localAgents = isDesktop() && !IS_MOCK && !remote ? (localHost?.agents ?? []) : [];
  // Browsing the project's providers never changes which computer supplies the new-project default.
  const defaultAgents = onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels);
  const defaultChoices = modelChoices(defaultAgents);
  const defaultHidden = hiddenModelChoices(prefs, defaultChoices);
  const agents = projectCatalog
    ? onlineAgents(projectCatalog.hosts, customOpenaiModels, customClaudeModels, customGeminiModels) : defaultAgents;
  const choices = projectCatalog ? modelChoices(agents) : defaultChoices;
  const query = modelSearchText(search);
  const onlineProviders = agents.filter(a => choices.some(m => m.agent === a.id)).map(a => a.id);
  const disconnectedLocal = localAgents.filter(a => a.installed && canSignIn(a.id) && a.loggedIn === false && !onlineProviders.includes(a.id));
  const disconnectedIds = disconnectedLocal.map(a => a.id);
  const providers: AgentId[] = disconnectedLocal.length === 0
    ? onlineProviders
    : [
      ...SIGN_IN_ORDER.filter(id => onlineProviders.includes(id) || disconnectedIds.includes(id)),
      ...onlineProviders.filter(id => !canSignIn(id)),
    ];
  const active = providers.find(id => id === prefs.settingsProvider)
    ?? providers.find(id => id === prefs.defaultProjectModel?.agent)
    ?? providers[0];
  const activeDisconnected = disconnectedLocal.find(a => a.id === active);
  const catalog = choices.filter(m => m.agent === active);
  const projectVisible = projectOpen && (!linked || projectCatalog)
    ? new Set(visibleModelChoices(choices, projectModel ?? appModel, prefs)) : undefined;
  const isHidden = (choice: ModelChoice) => projectVisible ? !projectVisible.has(choice) : defaultHidden.has(choice);
  const startingModel = newProjectModel(appModel, defaultAgents, prefs);
  const defaultChoice = startingModel && defaultChoices.find(m => m.agent === startingModel.agent && m.model === startingModel.model);
  const selectable = defaultChoices.filter(m => !defaultHidden.has(m));
  const unavailable = Boolean(startingModel && (!defaultChoice || defaultHidden.has(defaultChoice)));
  const defaultKey = startingModel ? `${startingModel.agent}:${startingModel.model ?? ""}` : "";
  const defaultMissing = unavailable && startingModel && status !== "loading"
    ? {
      agent: startingModel.agent,
      model: startingModel.model,
      name: defaultChoice?.label ?? startingModel.model ?? AGENT_LABEL[startingModel.agent],
      status: defaultChoice ? "hidden" : "offline",
    }
    : undefined;
  const visible = catalog.filter(m => !isHidden(m)).length;
  const matches = catalog.filter(m => !query || modelSearchText(`${m.label} ${m.model ?? ""}`).includes(query));

  const favoriteRows = matches.filter(m => !isHidden(m) && favorites.includes(m.key));
  const activeRows = matches.filter(m => !isHidden(m) && !favorites.includes(m.key));
  const hiddenRows = matches.filter(m => isHidden(m));
  const sections: { id: "favorites" | "models" | "hidden"; label: string; count?: number; rows: ModelChoice[] }[] = [
    { id: "favorites" as const, label: "Favorites", rows: favoriteRows },
    { id: "models" as const, label: "Models", rows: activeRows },
    { id: "hidden" as const, label: "Hidden", count: hiddenRows.length, rows: hiddenRows },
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
    setSearch("");
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [active, source]);

  useLayoutEffect(() => {
    measureScroll();
  }, [measureScroll, active, source, search, matches.length, prefs.hidden, prefs.shown, favorites]);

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
  }, [measureScroll, active, matches.length]);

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
    <section id="model-selector" className="card p-5">
      <SectionTitle right={<span className="-mr-3"><ModelRefreshButton action={refresh} /></span>}>Model selector</SectionTitle>
      <ModelRefreshFeedback action={refresh} loadError={error} />
      {projectOpen && <CurrentProjectModel />}
      {(startingModel || selectable.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
          <label className="text-[13px] font-medium text-fg" htmlFor="default-project-model">Default model for new projects</label>
          <div className="task-model-pick w-60 max-w-full">
            <ModelSelectorPicker
              id="default-project-model"
              label="Default model for new projects"
              value={defaultKey}
              effort={startingModel?.effort}
              serviceTier={startingModel?.serviceTier}
              choices={selectable}
              agents={defaultAgents}
              missing={defaultMissing}
              emptyMessage="Show a model below to choose it here."
              onChange={({ model, effort, serviceTier }) => {
                const choice = selectable.find(m => m.key === model);
                if (!choice) return;
                prefs.setDefaultProjectModel({
                  agent: choice.agent,
                  ...(choice.model !== undefined ? { model: choice.model } : {}),
                  ...(effort ? { effort } : {}),
                  ...(serviceTier ? { serviceTier } : {}),
                });
              }}
            />
          </div>
        </div>
      )}
      {(linked || active) && <div className="mt-4 mb-1 flex flex-wrap items-center justify-between gap-2">
        <h3 className="eyebrow">Manage visible models</h3>
        {linked && <PreferenceSelect compact label="Show models from" value={source} onChange={setSource}
          options={[{ value: "project", label: cachedComputer(activeDevice).name }, { value: "local", label: "This computer" }]} />}
      </div>}
      {!choices.length && ((projectCatalog?.status ?? status) === "loading" ? <Loading label="Reading models…" /> :
        projectCatalog ? !projectCatalog.error && <p className="text-[13px] text-muted">No models available on {cachedComputer(activeDevice).name}.</p> :
        // Every model a signed-in agent offers is listed, so none at all means its list couldn't be read.
        agents.length ? <p className="mt-4 text-[13px] text-muted">Couldn’t read the model list. Refresh models to try again, and update Claude Code, Codex or Gemini if it still fails.</p> :
        !providers.length && <p className="mt-4 text-[13px] text-muted">Models appear when Claude Code, Codex or Gemini is online. <ManageSignIn onSignIn={onSignIn} /></p>)}
      {active && <div>
        <p className="mb-2 text-[13px] text-muted">Show or hide models here.{!projectOpen && " To switch models in a project, use the model picker above the chat."}</p>
        <ModelProviders providers={providers} active={active} warnProviders={disconnectedIds} onChange={prefs.setSettingsProvider} />
        {activeDisconnected ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-4" data-provider-disconnected={active}>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-fg">{AGENT_LABEL[active]} isn’t signed in</div>
              <p className="mt-0.5 text-[12px] text-muted">Sign in to use {AGENT_LABEL[active]} models in Scarlet.</p>
            </div>
            <AgentSignIn key={activeDisconnected.id} agent={activeDisconnected} />
          </div>
        ) : <>
        <div className="flex flex-wrap items-center gap-2 py-3">
          <label className="field flex min-w-32 flex-1 items-center gap-2 text-muted">
            <Icon name="search" />
            <input type="search" className="min-w-0 flex-1 bg-transparent text-fg outline-none" aria-label="Filter models" placeholder={`Filter ${AGENT_LABEL[active]} models…`} value={search} onChange={e => setSearch(e.target.value)} />
          </label>
          <span className="text-xs text-dim">{visible} of {catalog.length} shown</span>
          <button className="btn-quiet -mr-3" aria-label={`${visible ? "Hide" : "Show"} all ${AGENT_LABEL[active]} models`} onClick={() => setVisible(catalog.map(m => m.key), visible === 0)}>{visible ? "Hide all" : "Show all"}</button>
        </div>
        {(OPT_IN_PROVIDERS.includes(active) || Boolean(RECOMMENDED_MODELS[active])) && !visible && !query && <p className="pb-3 text-[13px] text-muted">{AGENT_LABEL[active]} offers {catalog.length} models. Turn on the models you want to see in the selector.</p>}
        {!matches.length && <p className="py-4 text-[13px] text-muted">No matching models.</p>}
        {matches.length > 0 && <>
          <div className="relative -mr-[15px]">
            <div
              ref={listRef}
              onScroll={measureScroll}
              className="model-list-scroll max-h-[46vh] overflow-y-auto pr-2"
            >
              <div ref={contentRef} data-log-private>
                {sections.map((section, index) => (
                  <section key={section.id} className={index > 0 ? "mt-2" : undefined}>
                    <h4 className="eyebrow flex items-center gap-1 border-b border-line py-2">
                      <span>{section.label}</span>
                      {section.count != null && <span className="tnum">· {section.count}</span>}
                    </h4>
                    <ul className="divide-y divide-line/60">
                      {section.rows.map((m) => {
                        const isHidden = section.id === "hidden";
                        return (
                          <li key={m.key} data-model-state={isHidden ? "hidden" : "active"} className="flex items-center gap-2 py-1">
                            <FavoriteButton choice={m} />
                            <div className="flex min-w-0 flex-1 items-baseline gap-2">
                              <span className={`truncate text-[13px] ${isHidden ? "text-dim" : "text-fg"}`}>{m.label}</span>
                              {m.model && m.model !== m.label && <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-dim">{m.model}</span>}
                            </div>
                            <Toggle checked={!isHidden} label={`Show ${AGENT_LABEL[m.agent]} · ${m.label} in selector`} onChange={(v) => setVisible([m.key], v)} />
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
        </>}
      </div>}
    </section>
  );
}
