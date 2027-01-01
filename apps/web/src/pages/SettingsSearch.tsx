import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ALPHA_FEATURES, IMAGE_GENERATORS } from "@scarlet/shared";
import { useHasImportFolders } from "../components/shell/MediaImportAccess";
import { Icon } from "../components/ui/primitives";
import { IS_MOCK } from "../lib/client";
import { isDesktop } from "../lib/desktop";
import { isComposing } from "../lib/hotkeys";
import { pressesLetter } from "../lib/keyLayout";
import { lastSettings } from "../lib/settingsSaves";
import { AGENT_LABEL } from "../stores/hosts";
import { GESTURE_KEYWORDS, isMacPlatform, SHORTCUT_ACTIONS, shortcutLabel, useShortcutsStore } from "../stores/shortcuts";
import type { SettingsTab } from "./SettingsPage";

type TranscriptionOptions = { speech: string; language: string };
type Entry = { label: string; target: string; keywords?: string; available?: boolean };
type Result = Entry & { tab: SettingsTab; rank: number };

const labelled = (id: string) => `[aria-labelledby="${id}-heading"]`;
const named = (label: string) => `[aria-label="${label}"]`;

// Only the open page is mounted. Search destinations and the words editors use for them,
// without opening the other pages, loading their data or inspecting private field values.
function entries(options: TranscriptionOptions, hasImportFolders: boolean, stepBackMs: number): Partial<Record<SettingsTab["id"], Entry[]>> {
  const desktop = isDesktop();
  const local = desktop && !IS_MOCK;
  return {
    general: [
      { label: "Interface zoom", target: labelled("interface-zoom"), keywords: "zoom in out reset display scale text size font larger smaller ui" },
      { label: "Project tabs and grid", target: labelled("project-tabs"), keywords: "multiple projects side by side preview" },
      { label: "Talking to you", target: labelled("talking-to-you"), keywords: "chat writing replies tone instructions" },
      { label: "Prompt suggestions", target: labelled("prompt-suggestions"), keywords: "suggest next message tab" },
      { label: "Checking with you", target: labelled("check-in"), keywords: "ask me check ins checkins less balanced more cuts needs review" },
      { label: "Learnings", target: labelled("learnings"), keywords: "offer rules skills decisions" },
      { label: "Review bar", target: labelled("review-bar"), keywords: "show hide scrubber timeline color graphics assets motion B-roll gray lavender sage sky unapproved edits cuts" },
      { label: "Import & Export", target: "#import-export", keywords: "share skills styles preferences kit history undo looks transitions LUTs" },
    ],
    models: [
      { label: "Default model for new projects", target: "#default-model", keywords: "model selector change effort speed" },
      { label: "Task models", target: labelled("task-models"), keywords: "built-in custom tasks editing tasks motion graphics add task saved configurations presets" },
      { label: "Hearing", target: labelled("hearing"), keywords: "audio sound listening" },
      { label: "Vision", target: labelled("vision"), keywords: "watch video" },
      { label: "Image generation", target: labelled("image-generation"), keywords: `generate images illustrations ${IMAGE_GENERATORS.map(g => g.label).join(" ")}` },
    ],
    accounts: [
      { label: "Models shown in the selector", target: "#hosts", keywords: "manage visible models show hide hidden favorites refresh models" },
    ],
    connections: [
      { label: "Stay awake when idle", target: "#linked-stay-awake", keywords: "sleep keep awake linked computers" },
    ],
    connectors: [
      { label: "ElevenLabs narration", target: named("ElevenLabs narration"), keywords: "voice text to speech generate API key MCP" },
      { label: "Google Drive", target: named("Google Drive"), keywords: "connect disconnect sign in import files footage linked computers" },
      { label: "Google Photos", target: named("Google Photos"), keywords: "connect disconnect sign in import photos videos clips footage picker" },
      { label: "YouTube", target: "#youtube-settings", keywords: "connect channel upload google sign in" },
    ],
    media: [
      { label: "Video tools (FFmpeg)", target: labelled("ffmpeg-setup"), keywords: "install playback", available: local },
      { label: "Speech transcription", target: labelled("transcription"), keywords: `transcribe captions dialogue voice notes preferred model file adapter executable live dictation label speakers diarization infer speaker names spelling hints other languages number format switch workspace ${options.speech}` },
      { label: "Imported footage", target: labelled("media-storage"), keywords: "storage adding files copy library leave in place link automatic" },
      { label: "Video folders", target: labelled("video-folders"), keywords: "add folder other computers shared transfers" },
      { label: "Import access", target: labelled("import-folder"), keywords: "folder permissions revoke", available: hasImportFolders },
      { label: "All media", target: labelled("all-media"), keywords: "files missing finder explorer projects" },
    ],
    tools: [{ label: "Editing tools", target: named("Editing tools"), keywords: "tool names" }],
    shortcuts: [
      { label: "Keyboard shortcuts", target: labelled("shortcuts-preset"), keywords: "hotkeys keys preset bindings reset playback review marking" },
      { label: "Timeline scrolling", target: labelled("shortcuts-scroll"), keywords: "zoom pan mouse wheel trackpad pinch" },
      ...SHORTCUT_ACTIONS.map(action => ({
        label: shortcutLabel(action.id, stepBackMs), target: `[data-shortcut-id="${action.id}"]`,
        keywords: action.scope === "gesture" ? `${GESTURE_KEYWORDS} ${action.detail}` : action.id === "chatSend" ? "enter return new line" : action.id === "stepBack" ? `jump back seconds ${action.what}` : undefined,
      })),
    ],
    usage: [
      { label: "Tokens", target: named("Token usage"), keywords: "activity breakdown projects" },
      { label: "Storage", target: named("Storage"), keywords: "disk space free cleanup rescan" },
      { label: "Library folder", target: named("Library folder"), keywords: "move change drive location projects", available: desktop },
      { label: "Cached files", target: named("Cached files"), keywords: "storage clear cache previews exports proxies" },
      { label: "Trash", target: named("Trash"), keywords: "empty deleted projects" },
      { label: "Developer caches", target: named("Developer caches"), keywords: "build test folders", available: import.meta.env.DEV },
    ],
    advanced: [
      { label: "Alpha features", target: "#alpha", keywords: ALPHA_FEATURES.map(f => f.name).join(" "), available: !!ALPHA_FEATURES.length },
      { label: "Share logs", target: named("Share logs"), keywords: "export support zip", available: local },
      { label: "Transcription language", target: "#transcription-language", keywords: `transcribe ${options.language}` },
      { label: "Rendering engine", target: "#rendering-engine", keywords: "ffmpeg scarlet renderer previews exports", available: !!lastSettings()?.scarletEngineAvailable },
      { label: "Hardware acceleration", target: "#hardware-acceleration", keywords: "gpu graphics render previews exports" },
      { label: "Faster HDR exports", target: "#faster-hdr-exports", keywords: "mac original quality hardware hevc videotoolbox", available: isMacPlatform() },
      { label: "Always preview in SDR", target: "#sdr-preview", keywords: "hdr playback player dynamic range automatic" },
      { label: "Requests at once", target: "#parallel", keywords: "parallel simultaneous concurrency", available: local },
      { label: "Diagnostics", target: "#desktop", keywords: "engine logs folder host MCP command" },
    ],
    updates: [
      { label: "What’s new", target: labelled("changelog"), keywords: "changelog release notes" },
    ],
    about: [
      { label: "Scarlet version", target: ".about-build", keywords: "commit" },
      { label: "Report a problem", target: labelled("report-problem"), keywords: "bug support feedback", available: desktop },
      { label: "Usage reports", target: labelled("telemetry"), keywords: "privacy analytics send usage telemetry tracking" },
      { label: "Credits", target: ".about-credits", keywords: "filler words" },
    ],
  };
}

const sectionKeywords: Partial<Record<SettingsTab["id"], string>> = {
  accounts: `accounts sign in login switch account update all add provider API key endpoint ${Object.values(AGENT_LABEL).join(" ")}`,
  connections: "your other computers link devices tailscale network remote sync reconnect server ssh",
  tools: "new skill favorites enable disable",
  "style-guides": "default style import file new built in presets transitions graphics color LUTs",
  learn: "study videos",
  usage: "plan limits quota subscription",
  updates: "Scarlet check install download restart computers version",
};

const normalize = (text: string) => text.toLowerCase().replace(/['’]/g, "").replace(/&/g, " and ")
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function search(tabs: SettingsTab[], query: string, settings: ReturnType<typeof entries>) {
  const terms = query.split(" ");
  const results: Result[] = [];
  for (const tab of tabs) {
    const heading = normalize(tab.label);
    const section: Entry = { label: tab.label, target: ".settings-section-title", keywords: sectionKeywords[tab.id] };
    for (const item of [section, ...(settings[tab.id] ?? [])]) {
      if (item.available === false) continue;
      const name = normalize(item.label);
      const text = name + " " + normalize(item.keywords ?? "");
      // The section can qualify a match ("advanced language"), but shouldn't return every row on its own.
      if (!terms.some(word => text.includes(word)) || !terms.every(word => text.includes(word) || heading.includes(word))) continue;
      const rank = name === query ? 0 : name.includes(query) ? 1 : terms.every(word => name.includes(word)) ? 2 : 3;
      results.push({ ...item, tab, rank });
    }
  }
  return results.sort((a, b) => a.rank - b.rank);
}

export function SettingsSearch({ tabs, options, children }: {
  tabs: SettingsTab[];
  options: TranscriptionOptions;
  children: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const { key } = useLocation();
  // A blocked navigation keeps the search intact until the editor actually leaves.
  useEffect(() => { change(""); }, [key]);
  const hasImportFolders = useHasImportFolders();
  const stepBackMs = useShortcutsStore(s => s.stepBackMs);
  const searching = query.trim() !== "";
  const term = normalize(query);
  const results = term ? search(tabs, term, entries(options, hasImportFolders, stepBackMs)) : [];
  const active = Math.min(index, results.length - 1);

  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposing(event) || event.metaKey === event.ctrlKey || event.altKey || event.shiftKey ||
          !pressesLetter(event, "F") || document.querySelector('dialog[open], [role="dialog"], [role="menu"], [data-shortcut-overlay]')) return;
      event.preventDefault();
      field.current?.focus();
      field.current?.select();
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, []);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, term]);

  function change(value: string) {
    setQuery(value);
    setIndex(0);
  }
  function clear() {
    change("");
    field.current?.focus();
  }
  function open(result: Result) {
    void navigate(result.tab.to, { state: { settingsTarget: result.target } });
  }

  return <>
    <div className="settings-search" onKeyDown={e => {
      if (e.key === "Escape" && query && !isComposing(e.nativeEvent) && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        clear();
      }
    }}>
      <label htmlFor="settings-query"><Icon name="search" size={14} /></label>
      <input ref={field} id="settings-query" type="search" placeholder="Search settings" aria-label="Search settings"
        role="combobox" aria-autocomplete="list" aria-expanded={searching} aria-controls={searching ? "settings-results" : undefined}
        aria-activedescendant={active >= 0 ? `setting-${active}` : undefined} aria-keyshortcuts="Meta+F Control+F"
        value={query} onChange={e => change(e.target.value)}
        onKeyDown={e => {
          if (isComposing(e.nativeEvent) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
          if (results.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setIndex((active + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
          } else if (e.key === "Enter" && results[active]) {
            e.preventDefault();
            open(results[active]);
          }
        }} />
      {query ? <button type="button" aria-label="Clear search" title="Clear search" onClick={clear}>
        <Icon name="x" size={12} />
      </button> : <label htmlFor="settings-query" aria-hidden><kbd>{isMacPlatform() ? "⌘F" : "Ctrl F"}</kbd></label>}
    </div>
    {searching ? <>
      <div ref={list} role="listbox" id="settings-results" aria-label="Settings search results" className="settings-search-results">
        {results.map((result, i) => (
          <button key={result.tab.id + result.target + result.label} id={`setting-${i}`} type="button" role="option" tabIndex={-1}
            aria-selected={active === i} onMouseDown={e => e.preventDefault()} onClick={() => open(result)}>
            {result.label}
            {result.label !== result.tab.label && <small>{result.tab.label}</small>}
          </button>
        ))}
      </div>
      <div role="status" className={results.length ? "sr-only" : "settings-search-empty"}>
        {results.length ? `${results.length} ${results.length === 1 ? "result" : "results"}` : "No settings found"}
      </div>
    </> : children}
  </>;
}
