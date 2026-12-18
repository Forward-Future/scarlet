import { activeDevice } from "../../lib/client";
import { isDesktop } from "../../lib/desktop";
import { useProblemReport } from "../../lib/problemReportStore";
import { OPEN_SETTINGS_BINDING, REPORT_PROBLEM_BINDING, shortKeyLabel } from "../../stores/shortcuts";
import { cachedComputer } from "../../lib/linkedDevices";
import { ComputerIcon, ConnectedDot } from "../../components/ui/ComputerIcon";
import { useContext, type Dispatch, type SetStateAction } from "react";
import { Link } from "react-router-dom";
import { UpdateShortcut, useUpdateMenu } from "../../components/shell/UpdateButton";
import { ProjectDeskContext } from "../../components/shell/ProjectDeskContext";
import { useConnectionNotice } from "../../components/shell/StatusIndicators";
import { Dropdown, MenuItem } from "../../components/shell/WorkspaceNavigation";
import { InterfaceZoomMenu } from "../../components/shell/InterfaceZoomSettings";
import { AgentChip } from "../../components/agent/AgentChip";
import { CachingMenuItem, MediaButton } from "../../components/media/MediaMenuItems";
import { ExportMenuItem, useExportStatus, useExportWarning } from "../../components/review/ExportMenuItem";
import { Icon } from "../../components/ui/primitives";
import { ProgressLine } from "../../components/ui/ProgressLine";
import { player } from "../../lib/player";
import { plural } from "../../lib/format";
import { useSkillConflict } from "../../stores/skills";
import { useUiStore } from "../../stores/ui";
import { HeaderNotice } from "./HeaderNotice";
import { ComputerProblems } from "./ComputerProblems";
import { ProjectUsageButton } from "./ProjectUsageButton";
import type { Panel } from "./types";

interface SimpleHeaderProps {
  projectName: string;
  importing: number;
  /** The files that didn't import, in a few words. */
  importProblem?: string;
  threadInput: "answer" | "reply" | undefined;
  /** What the menu is marked for from Learnings, said on its button. */
  menuSays: string;
  toLearn: number;
  transcript: boolean;
  escClosesTranscript: boolean;
  setTranscript: Dispatch<SetStateAction<boolean>>;
  setPanel: Dispatch<SetStateAction<Panel>>;
  openLearnings: () => void;
  /** The video has edits and nothing waits on the editor or on Scarlet: Export is the next step. */
  exportReady: boolean;
  onOpenUsageRequest?: (requestId: string, branch: string) => boolean | void;
  backToEdits?: () => void;
}

/**
 * The chat header keeps the model picker, Media and ⋯ together. A ready update also has a shortcut beside ⋯.
 */
export function SimpleHeader(props: SimpleHeaderProps) {
  const desk = useContext(ProjectDeskContext);
  // The window moves by its headings: on macOS there is no title bar of its own (lib/titleBar.ts).
  return <header className="simple-header" data-tauri-drag-region="deep">
    {props.backToEdits
      ? <button type="button" className="btn-icon simple-back simple-back-labeled conversation-back" onClick={props.backToEdits} title="Back to Edits (Esc)" aria-label="Back to Edits">
          <span className="rotate-180 inline-flex"><Icon name="arrow" size={16} /></span>
          <span className="simple-back-label">Edits</span>
        </button>
      : <Link to="/" className="btn-icon simple-back" onClick={() => { desk?.leavingForLibrary(); player.pause(); }} title="Projects" aria-label="Projects">
          <span className="rotate-180 inline-flex"><Icon name="arrow" size={16} /></span></Link>}
    {/* Model and Media mark their own buttons; Export and Learnings bubble onto ⋯ while the menu is closed. */}
    <div className="simple-tools">
      <ConnectionTool />
      <ComputerProblems />
      <ProjectUsageButton onOpenRequest={props.onOpenUsageRequest} />
      <AgentChip modelScope="project" variant="header" direction="down" threadInput={props.threadInput} />
      <MediaButton importing={props.importing} importProblem={props.importProblem} onOpen={() => props.setPanel(p => p === "media" ? null : "media")} />
      <MoreMenu {...props} />
    </div>
  </header>;
}

function ConnectionTool() {
  const notice = useConnectionNotice();
  if (!notice) return null;
  const { reconnecting, message, detail, reconnect } = notice;
  return <HeaderNotice className={`simple-connection ${reconnecting ? "is-connecting" : "is-offline"}`}
    label={message} heading={message} advice={reconnecting ? detail : "Your work is saved."} icon={<Icon name="sync" size={17} />}>
    {reconnect}
  </HeaderNotice>;
}

function MenuShortcut({ label }: { label: string }) {
  return <span className="menu-value pl-0! text-[11px]" aria-hidden>{label}</span>;
}

/**
 * Isolated so ticking export progress only re-renders the ⋯ button (and menu rows when open), never the chat, Media
 * button, or video player.
 */
function MoreMenu({ projectName, menuSays, toLearn, transcript, escClosesTranscript, setTranscript, setPanel, openLearnings, exportReady }: SimpleHeaderProps) {
  const exportStatus = useExportStatus();
  const exportWarning = useExportWarning();

  const skillConflict = useSkillConflict();

  const updates = useUpdateMenu();
  // Downloads and ready updates share the shortcut beside ⋯. Errors also flag ⋯.
  const updateWarning = updates.tone === "warn" ? updates.error : undefined;
  const warnings = [menuSays, exportWarning, skillConflict, updateWarning].filter(Boolean) as string[];
  const needsYou = warnings.length > 0;
  const activity = [exportStatus.running ? exportStatus.description ?? exportStatus.status : undefined].filter(Boolean) as string[];
  const summary = [...warnings, ...activity].join(". ") || undefined;
  const showLine = exportStatus.running;
  const computer = activeDevice && cachedComputer(activeDevice);
  const connected = useUiStore(s => s.wsStatus === "open");
  const lineProgress = exportStatus.progress;
  const transcriptShortcut = escClosesTranscript ? shortKeyLabel("Escape") : undefined;
  const settingsShortcut = shortKeyLabel(OPEN_SETTINGS_BINDING);
  const reportShortcut = isDesktop() ? shortKeyLabel(REPORT_PROBLEM_BINDING) : undefined;

  const menu = <Dropdown label="More" align="right" width={240} description={summary}
    button={<span className={`btn-icon simple-more${needsYou ? " needs-you" : ""}`} title={summary || "More"}>
      <Icon name="more" />
      {showLine && <ProgressLine progress={lineProgress} />}
    </span>}>
    {close => <>
      {projectName && <>
        <div className="simple-menu-project" title={projectName}>{projectName}</div>
        {/* A project from a linked Mac says where it lives here, keeping the header's room for the model's name. */}
        {computer && <div className="simple-menu-device">
          <span className="shrink-0">On </span>
          <ComputerIcon device={computer} size={12} />
          <span className="min-w-0 truncate">{computer.name}</span>
          {connected && <ConnectedDot />}
        </div>}
        <div role="separator" className="my-1 border-t border-line" />
      </>}
      <CachingMenuItem close={close} />
      <ExportMenuItem ready={exportReady} onOpen={() => setPanel("export")} close={close} />
      <div role="separator" className="my-1 border-t border-line" />
      <MenuItem onClick={() => { close(); openLearnings(); }} title={toLearn ? `${plural(toLearn, "rule")} to review` : undefined}>
        <Icon name="bulb" />Learnings{toLearn > 0 && <span className="menu-dot" role="img" aria-label={`${plural(toLearn, "rule")} to review`} />}</MenuItem>
      <MenuItem onClick={() => { close(); setTranscript(v => !v); }} description={transcriptShortcut}>
        <Icon name="diff" />{transcript ? "Hide transcript" : "Transcript"}
        {transcriptShortcut && <MenuShortcut label={transcriptShortcut} />}
      </MenuItem>
      <MenuItem onClick={() => { close(); setPanel("transitions"); }}><Icon name="transitions" />Transitions</MenuItem>
      <div role="separator" className="my-1 border-t border-line" />
      <MenuItem onClick={() => { close(); useUiStore.getState().setProjectSettingsOpen(true); }}><Icon name="monitor" />Project settings</MenuItem>
      <MenuItem to={skillConflict ? "/settings/skills" : "/settings"} onClick={close} title={skillConflict} description={settingsShortcut}>
        <Icon name="settings" />App settings
        <MenuShortcut label={settingsShortcut} />
        {skillConflict && <span className="menu-dot" role="img" aria-label={skillConflict} />}
      </MenuItem>
      <InterfaceZoomMenu />
      <MenuItem to="/settings#updates" onClick={close} title={updates.title} description={updates.title}>
        <Icon name="update" />Updates
        {updates.menuValue && <span className={`menu-value${updates.tone === "ok" ? " is-ok" : updates.tone === "warn" ? " is-warn" : ""}`}>{updates.menuValue}</span>}
        {updates.tone === "ok" && <span className="menu-dot is-ok" role="img" aria-label={updates.title} />}
        {updates.tone === "warn" && <span className="menu-dot" role="img" aria-label={updates.title} />}
      </MenuItem>
      {reportShortcut && <MenuItem aria-label="Report a problem" description={reportShortcut}
        onClick={() => { close(); useProblemReport.getState().show(); }}>
        <Icon name="help" />Report a problem
        <MenuShortcut label={reportShortcut} />
      </MenuItem>}
    </>}
  </Dropdown>;

  return <>
    <UpdateShortcut updates={updates} workspace />
    {menu}
  </>;
}
