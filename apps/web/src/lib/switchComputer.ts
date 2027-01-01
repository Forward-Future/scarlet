import type { ProjectSummary } from "@scarlet/shared";
import { resumeAllImports } from "../components/media/importQueue";
import { showDraftsOf } from "../stores/draftParts";
import { useHostsStore } from "../stores/hosts";
import { useLearnStore } from "../stores/learn";
import { useLutsStore } from "../stores/luts";
import { showComputer } from "../stores/computerScope";
import { forgetPreviews } from "../stores/openingPreview";
import { useProjectStore } from "../stores/project";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { readPromptSuggestions, useUiStore } from "../stores/ui";
import { useYouTubeStore } from "../stores/youtube";
import { appLog } from "./appLog";
import { activeDevice, setActiveDevice } from "./client";
import { sameComputer } from "./computerApi";
import { moveRealtime } from "./realtime";
import { readSettings } from "./settingsSaves";

/** Read what the window shows of its computer: its settings, models, projects, skills and styles. */
export function loadComputer(active: () => boolean = () => true) {
  const current = sameComputer();
  const suggestions = readPromptSuggestions();
  void readSettings().then(({ settings, editorRequests, sampleThreadId }) => {
    if (!active() || !current()) return;
    const ui = useUiStore.getState();
    ui.setDefaultAgent(settings.defaultAgent);
    ui.setAlphaFeatures(settings.alphaFeatures ?? {});
    ui.setEditorUsage(editorRequests, sampleThreadId);
    suggestions(settings.promptSuggestions);
  }).catch(() => {
    if (active() && current()) useUiStore.setState({ alphaFeaturesLoaded: true });
  });
  void useHostsStore.getState().load();
  void useProjectStore.getState().loadList();
  void useStyleGuidesStore.getState().load();
  if (useSkillsStore.getState().status !== "idle") void useSkillsStore.getState().load();
  if (useLearnStore.getState().status !== "idle") void useLearnStore.getState().load();
  if (useLutsStore.getState().status !== "idle") void useLutsStore.getState().load();
  const yt = useYouTubeStore.getState();
  if (yt.loaded) void yt.loadStatus();
}

/** Pick up the exports and imports of the window's computer that a quit or a lost connection cut off. */
export function resumeWork() {
  void import("./exportJobs").then(jobs => jobs.resumeExports()).catch(() => undefined);
  void resumeAllImports().catch(() => undefined);
}

/** Which computer each project was opened from since the window loaded. This computer is "". */
const openedOn = new Map<string, string>();
export function noteOpened(id: string) { openedOn.set(id, activeDevice); }
/**
 * Whether this window has had another computer's copy of a project open. What the window keeps of a project goes by its
 * id alone, so the second copy opens in a window loaded again.
 */
export function openedElsewhere(id: string, device = "") {
  const seen = openedOn.get(id);
  return seen !== undefined && seen !== device;
}

type Library = { list: ProjectSummary[]; listStatus: ReturnType<typeof useProjectStore.getState>["listStatus"] };
const libraries = new Map<string, Library>();

function switchComputer(device: string) {
  const from = activeDevice;
  appLog("app", "computer", { linked: !!device });
  const { list, listStatus } = useProjectStore.getState();
  libraries.set(from, { list, listStatus });
  setActiveDevice(device);
  forgetPreviews();
  showComputer(from, device);
  showDraftsOf(device);
  useProjectStore.setState({ listError: null, ...(libraries.get(device) ?? { list: [], listStatus: "idle" }) });
  moveRealtime();
  loadComputer();
  resumeWork();
}

let next: string | undefined;
/**
 * The project on screen is closed and its saves are in, so the page about to open may be another computer's without
 * loading the window again. The router says when that page takes over: the computer changes with it, never before.
 */
export function readyForComputer(device: string) { next = device; }
/** Whether the page that took over could bring its computer with it. Any other page of another computer loads the window again. */
export function arriveOnComputer(device: string) {
  const ready = next === device;
  next = undefined;
  if (ready) switchComputer(device);
  return ready;
}
