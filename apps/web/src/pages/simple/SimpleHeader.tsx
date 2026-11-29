import type { Dispatch, SetStateAction } from "react";
import { Link } from "react-router-dom";
import { ConnectionStatus } from "../../components/shell/StatusIndicators";
import { Dropdown, MenuItem } from "../../components/shell/WorkspaceNavigation";
import { AgentChip } from "../../components/agent/AgentChip";
import { CachingMenuItem, MediaMenuItem, useMediaSummary } from "../../components/media/MediaMenuItems";
import { ExportMenuItem, useExportStatus, useExportWarning } from "../../components/review/ExportMenuItem";
import { Icon } from "../../components/ui/primitives";
import { ProgressLine } from "../../components/ui/ProgressLine";
import { player } from "../../lib/player";
import { plural } from "../../lib/format";
import { useUiStore } from "../../stores/ui";
import type { Panel } from "./types";

interface SimpleHeaderProps {
  projectName: string;
  importing: number;
  importFailed: boolean;
  threadInput: "answer" | "reply" | undefined;
  /** What the menu is marked for from Learnings, said on its button. */
  menuSays: string;
  toLearn: number;
  transcript: boolean;
  setTranscript: Dispatch<SetStateAction<boolean>>;
  setPanel: (panel: Panel) => void;
  openLearnings: () => void;
  /** The video has edits and nothing waits on the editor or on Scarlet: Export is the next step. */
  exportReady: boolean;
}

/**
 * The chat's header: the way back to every project, the model selector, and the ⋯ menu (which holds the project name,
 * Media, Export, Learnings, Transcript and settings). Keeping the bar to those three gives the model name room even at
 * the chat's narrowest width beside macOS's overlay window buttons.
 */
export function SimpleHeader(props: SimpleHeaderProps) {
  // The window moves by its headings: on macOS there is no title bar of its own (lib/titleBar.ts).
  return <header className="simple-header" data-tauri-drag-region="deep">
    <Link to="/" className="btn-icon simple-back" onClick={() => player.pause()} title="Projects" aria-label="Projects">
      <span className="rotate-180 inline-flex"><Icon name="arrow" size={13} /></span></Link>
    <ConnectionStatus />
    {/* The model marks its own button; everything inside ⋯ (Media, Export, Learnings) bubbles its mark and active
        progress onto ⋯ while the menu is closed. */}
    <div className="simple-tools">
      <AgentChip variant="header" direction="down" threadInput={props.threadInput} />
      <MoreMenu {...props} />
    </div>
  </header>;
}

/**
 * Isolated so ticking export or cache progress only re-renders the ⋯ button (and menu rows when open), never the chat
 * or video player.
 */
function MoreMenu({ projectName, importing, importFailed, menuSays, toLearn, transcript, setTranscript, setPanel, openLearnings, exportReady }: SimpleHeaderProps) {
  const alphaTransitions = useUiStore(s => s.alphaFeatures.transitions);
  const media = useMediaSummary(importing, importFailed);
  const exportStatus = useExportStatus();
  const exportWarning = useExportWarning();

  const warnings = [menuSays, media.warning, exportWarning].filter(Boolean) as string[];
  const needsYou = warnings.length > 0;
  const activity = [
    exportStatus.running ? exportStatus.status : undefined,
    media.adding ?? media.caching.label,
    !media.caching.paused && media.transcribing.active ? "Transcription in progress" : undefined,
  ].filter(Boolean) as string[];
  const summary = [...warnings, ...activity].join(". ") || undefined;
  const showLine = Boolean(exportStatus.running || media.active);
  const lineProgress = exportStatus.running ? exportStatus.progress : media.progress;

  return <Dropdown label="More" align="right" width={240} description={summary}
    button={<span className={`btn-icon simple-more${needsYou ? " needs-you" : ""}`} title={summary || "More"}>
      <Icon name="more" />
      {showLine && <ProgressLine progress={lineProgress} />}
    </span>}>
    {close => <>
      {projectName && <>
        <div className="simple-menu-project" title={projectName}>{projectName}</div>
        <div role="separator" className="my-1 border-t border-line" />
      </>}
      <MediaMenuItem importing={importing} importFailed={importFailed} onOpen={() => setPanel("media")} close={close} />
      <CachingMenuItem close={close} />
      <ExportMenuItem ready={exportReady} onOpen={() => setPanel("export")} close={close} />
      <div role="separator" className="my-1 border-t border-line" />
      <MenuItem onClick={() => { close(); openLearnings(); }} title={toLearn ? `${plural(toLearn, "rule")} to review` : undefined}>
        <Icon name="bulb" />Learnings{toLearn > 0 && <span className="menu-dot" role="img" aria-label={`${plural(toLearn, "rule")} to review`} />}</MenuItem>
      <MenuItem onClick={() => { close(); setTranscript(v => !v); }}><Icon name="diff" />{transcript ? "Hide transcript" : "Transcript"}</MenuItem>
      {alphaTransitions && <MenuItem onClick={() => { close(); setPanel("transitions"); }}><Icon name="transitions" />Transitions</MenuItem>}
      <div role="separator" className="my-1 border-t border-line" />
      <MenuItem onClick={() => { close(); useUiStore.getState().setProjectSettingsOpen(true); }}><Icon name="monitor" />Project settings</MenuItem>
      <MenuItem to="/settings" onClick={close}><Icon name="settings" />App settings</MenuItem>
    </>}
  </Dropdown>;
}
